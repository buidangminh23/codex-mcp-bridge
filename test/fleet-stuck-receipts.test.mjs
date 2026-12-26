import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { it } from "node:test";

import { createFleetQueue } from "../src/fleet-queue.mjs";
import { relayFailure } from "../src/background-relay-config.mjs";
import { hash, SessionReceipts, targetSlot } from "../src/fleet-session-protocol.mjs";
import { handleFleetSessionRequest } from "../src/fleet-session-receiver.mjs";
import { VSCodeIpc } from "../src/vscode-ipc.mjs";

const fingerprint = "a".repeat(64);

function receiver(t, readSessionReply, dispatchError) {
  const cwd = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "bridge-stuck-")));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const directory = path.join(cwd, "receipts");
  const row = { agent: "claude", id: randomUUID(), accountFingerprint: fingerprint, taskId: "local_x", scopeFingerprint: "b".repeat(64), status: "idle", title: "t" };
  const adapters = {
    listSessionTargets: async () => ({ sessions: [row] }),
    dispatchSession: async ({ onPrepared }) => { const receipt = { msgId: randomUUID() }; await onPrepared(receipt); if (dispatchError) throw dispatchError; return { status: "running", adapterReceipt: receipt }; },
    readSessionReply,
  };
  const options = { authorize: (value) => value, identify: () => "repo", capture: () => ({}), recheck() {}, adapters, receipts: () => new SessionReceipts("receiver", directory), env: {} };
  const sender = { agent: "codex", id: randomUUID(), host: "source", account: fingerprint, cwd, mode: "bypass" };
  const request = (input) => handleFleetSessionRequest({ version: 1, nonce: randomUUID(), cwd, repository: "repo", sender, ...input }, options);
  const { status, title, ...target } = row;
  const age = (milliseconds) => {
    const store = new SessionReceipts("receiver", directory);
    try { store.db.prepare("UPDATE recovery SET checked=checked-?").run(milliseconds); store.db.prepare("UPDATE unreadable SET since=since-?").run(milliseconds); }
    finally { store.close(); }
  };
  const strand = () => {
    const store = new SessionReceipts("receiver", directory);
    const id = randomUUID();
    try { store.reserve(id, hash([sender, "repo", cwd, target]), "d", { target, sender, cwd, repository: "repo", receiverPid: process.pid, reservedAt: Date.now() - 660000 }, targetSlot(cwd, target)); }
    finally { store.close(); }
  };
  return { age, strand, options, inspect: async () => (await request({ action: "inspect", includeFreeBytes: false })).targets.length,
    send: (requestId = randomUUID()) => request({ action: "send", target, requestId, prompt: "hello" }),
    read: (requestId) => request({ action: "read", target, requestId }) };
}

for (const [name, reply] of [["throws", async () => { throw new Error("The receiving process changed"); }], ["is uncertain", async () => ({ status: "uncertain" })]]) {
  it(`frees an idle session once its earlier reply stays unreadable (${name})`, async (t) => {
    const f = receiver(t, reply);
    const first = randomUUID();
    assert.equal((await f.send(first)).status, "running");
    assert.equal(await f.inspect(), 0);
    f.age(60000);
    assert.equal(await f.inspect(), 0);
    f.age(120000);
    assert.equal(await f.inspect(), 1);
    assert.equal((await f.send()).status, "running");
    assert.notEqual((await f.read(first).catch(() => ({ status: "unreadable" }))).status, "failed");
  });
}

it("keeps a live destination reserved when idle checks exhaust the inspection deadline", async t => {
  let time = 0;
  let reads = 0;
  const f = receiver(t, async ({ deadline }) => {
    reads++;
    if (reads === 1) throw relayFailure("FLEET_SESSION_BUDGET_EXCEEDED", "Inspection timed out");
    if (reads === 2) { time = deadline; throw new Error("Timed out"); }
    if (reads === 3) { time = deadline; return { status: "uncertain" }; }
    return { status: "completed", output: "verified" };
  });
  f.options.now = () => time;
  const id = randomUUID();
  await f.send(id);
  for (let index = 0; index < 3; index++) {
    assert.equal(await f.inspect(), 0);
    f.age(180000);
  }
  const list = f.options.adapters.listSessionTargets;
  f.options.adapters.listSessionTargets = async (...args) => { time = args[1].deadline; return list(...args); };
  assert.equal(await f.inspect(), 0);
  assert.equal(reads, 3);
  f.options.adapters.listSessionTargets = list;
  await assert.rejects(f.send(), { code: "FLEET_SESSION_BUSY" });
  assert.equal((await f.read(id)).output, "verified");
  assert.equal(await f.inspect(), 1);
});

it("frees the session at once when the destination reports a final uncertain outcome", async (t) => {
  let settled = false;
  let reads = 0;
  const f = receiver(t, async () => {
    reads += 1;
    return settled ? { status: "uncertain", output: "Reply cannot be confirmed", final: true } : { status: "running" };
  });
  const requestId = randomUUID();
  assert.equal((await f.send(requestId)).status, "running");
  assert.equal(await f.inspect(), 0);
  settled = true;
  const read = await f.read(requestId);
  assert.deepEqual([read.status, read.output], ["uncertain", "Reply cannot be confirmed"]);
  assert.equal(await f.inspect(), 1);
  const again = await f.read(requestId);
  assert.deepEqual([again.status, again.output], ["uncertain", "Reply cannot be confirmed"]);
  assert.equal(reads, 2);
});

it("releases the slot on a recoverable stop code while still recovering a later reply on explicit read", async (t) => {
  let phase = "running";
  const f = receiver(t, async () => {
    if (phase === "running") return { status: "running" };
    if (phase === "stopped") return { status: "uncertain", output: "Could not be confirmed", releaseSlot: true };
    return { status: "completed", output: "late reply arrived" };
  });
  const requestId = randomUUID();
  assert.equal((await f.send(requestId)).status, "running");
  assert.equal(await f.inspect(), 0);
  phase = "stopped";
  assert.equal((await f.read(requestId)).status, "uncertain");
  assert.equal(await f.inspect(), 1);
  phase = "completed";
  assert.deepEqual(await f.read(requestId), { requestId, host: undefined, target: { agent: "claude", id: (await f.read(requestId)).target.id }, status: "completed", output: "late reply arrived" });
});

it("ends a handoff that never started and frees its session", async (t) => {
  const f = receiver(t, async () => ({ status: "running" }), Object.assign(new Error("Session changed"), { deliveryState: "not_sent", nativeWriteStarted: false }));
  const requestId = randomUUID();
  const sent = await f.send(requestId);
  assert.deepEqual([sent.status, sent.output], ["failed", "Nothing was sent. Session changed"]);
  assert.equal((await f.read(requestId)).status, "failed");
  assert.equal(await f.inspect(), 1);
});

it("keeps an unknown outcome when a handoff fails after its write may have started", async (t) => {
  const f = receiver(t, async () => ({ status: "uncertain" }), Object.assign(new Error("Project changed"), { deliveryState: "not_sent" }));
  assert.equal((await f.send()).status, "uncertain");
  assert.equal(await f.inspect(), 0);
});

it("frees a session whose receiver died even when its process ID is in use again", async (t) => {
  const f = receiver(t, async () => ({ status: "running" }));
  f.strand();
  assert.equal(await f.inspect(), 1);
});

it("keeps a session reserved while its reply is still readable", async (t) => {
  const f = receiver(t, async ({ receipt }) => ({ status: "running", adapterReceipt: receipt }));
  await f.send();
  for (let index = 0; index < 3; index += 1) { assert.equal(await f.inspect(), 0); f.age(600000); }
});

function queue(send, read) {
  let saved = null;
  const client = { probe: async () => ({ hostname: "h", platform: "linux", freeBytes: 5e9, totalBytes: 8e9, agents: ["codex"], revision: null, clean: null }), send, read };
  const instance = createFleetQueue({ hosts: [{ id: "local", cwd: "/p" }], client, load: () => saved, save: (state) => { saved = structuredClone(state); } });
  const { id } = instance.submit({ title: "t", agent: "codex", steps: ["a"] });
  return { instance, id, reload: () => createFleetQueue({ hosts: [{ id: "local", cwd: "/p" }], client, load: () => saved, save() {} }) };
}

it("retries a fleet step that a draining relay did not accept", async () => {
  let sends = 0;
  const f = queue(async (_host, job) => {
    if (++sends === 1) throw relayFailure("WORKER_RELAY_DRAINING", "Updating", "not_sent");
    return { requestId: job.id, agent: "codex", status: "completed", output: "ok" };
  });
  await f.instance.tick();
  assert.equal(f.instance.snapshot().jobs[0].status, "queued");
  assert.equal(f.reload().snapshot().jobs[0].status, "queued");
  await f.instance.tick();
  assert.equal(f.instance.snapshot().jobs[0].status, "completed");
  assert.equal(sends, 2);
});

it("lets an unconfirmable fleet job be dismissed without resending it", async () => {
  let sends = 0;
  const f = queue(async (_host, job) => { sends += 1; return { requestId: job.id, agent: "codex", status: "unknown", output: "" }; });
  await f.instance.tick();
  assert.equal(f.instance.snapshot().jobs[0].status, "uncertain");
  assert.equal(f.instance.prune().removed, 0);
  f.instance.remove(f.id);
  await f.instance.tick();
  assert.equal(f.instance.snapshot().jobs.length, 0);
  assert.equal(sends, 1);
});

it("closes the VS Code connection when it never answers", async () => {
  const socketPath = process.platform === "win32" ? `\\\\.\\pipe\\bridge-vscode-${randomUUID()}` : path.join(os.tmpdir(), `bridge-${randomUUID().slice(0, 8)}.sock`);
  const server = net.createServer((socket) => socket.on("error", () => {}).resume());
  await new Promise((resolve) => server.listen(socketPath, resolve));
  try {
    const ipc = new VSCodeIpc({ socketPath, timeoutMs: 50 });
    await assert.rejects(ipc.connect(), /timed out/);
    assert.equal(ipc.socket.destroyed, true);
  } finally { await new Promise((resolve) => server.close(resolve)); }
});
