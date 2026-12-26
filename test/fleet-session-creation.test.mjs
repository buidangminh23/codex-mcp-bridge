import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createSessionDestinations } from "../src/fleet-session-destination.mjs";
import { creationRequestHash } from "../src/native-creation-receipts.mjs";

const digest = value => createHash("sha256").update(value).digest("hex");

function fixture(t) {
  const cwd = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "fleet-create-")));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const executor = randomUUID(), threadId = randomUUID(), turnId = randomUUID();
  const account = () => ({ status: "verified", fingerprint: digest("recipient") });
  const state = { cwd, threadId, turnId, saved: true, creations: [], opened: [], trusted: [], events: [], native: null, clock: 0, status: "idle", mode: "bypass" };
  const thread = () => ({ id: threadId, cwd, kind: "codex", hostId: "local", projectId: "project", title: "New", status: { type: state.status } });
  const api = createSessionDestinations({
    now: () => state.clock, pause: async ms => { state.clock += ms; },
    accounts: () => ({ codex: account(), claude: account() }),
    openProject: async (directory, { beforeOpen }) => { await beforeOpen(); state.opened.push(directory); state.saved = true; },
    trust: (directory, { app, recheck }) => { recheck(); state.trusted.push([directory, app]); },
    codex: { async requestDesktop(op, args, opts) {
      await opts.beforeSend();
      let result;
      if (op === "list_projects") result = { projects: state.saved ? [{ projectId: "project", hostId: "local", projectKind: "local", path: cwd }] : [] };
      if (op === "list_threads") result = { pinnedThreads: [], threads: state.native ? [thread()] : [] };
      if (op === "read_thread") result = { thread: thread(), turns: [{ id: turnId }] };
      if (op === "get_creation_receipt") {
        if (state.creations.length && state.probeFailures-- > 0) throw new Error("relay probe timeout");
        if (state.native) assert.equal(args.requestHash, creationRequestHash(state.creations[0].args));
        result = state.native ?? { status: "missing" };
      }
      if (op === "create_thread") {
        opts.beforeWrite?.();
        state.creations.push({ args, receipt: opts.creationReceiptId });
        state.native = { status: "completed", result: { threadId, hostId: "local", firstTurn: { status: "accepted" } } };
        if (state.timeout) throw new Error("relay timeout");
        result = state.native.result;
      }
      return { result, executorThreadId: executor };
    } },
    observeCreation: binding => { state.observed = binding; return state.reply ?? { status: "completed", threadId, turnId, text: "done", replySha256: digest("done") }; },
  });
  const input = agent => ({ cwd, agent, requestId: randomUUID(), prompt: "[From Claude · demo · check]\n\n## Goal\nReport the platform.",
    sender: { agent: "claude", id: randomUUID(), host: "pc", account: digest("sender"), mode: state.mode }, check() {},
    onPrepared: (target, receipt) => state.events.push(["bound", target, receipt]) });
  return { api, state, input };
}

test("a Codex task is created once at the saved project and its first turn is the reply", async t => {
  const { api, state, input } = fixture(t);
  const request = input("codex");
  state.timeout = true;
  request.previous = { id: randomUUID(), title: "Earlier work" };
  const sent = await api.createSession(request);
  assert.equal(sent.status, "running");
  assert.equal(state.creations.length, 1);
  assert.equal(state.creations[0].receipt, request.requestId);
  assert.deepEqual(state.creations[0].args.target, { type: "project", projectId: "project", environment: { type: "local" } });
  assert.equal(state.creations[0].args.title, "Report the platform.");
  assert.ok(state.creations[0].args.prompt.startsWith("[From claude on pc · session " + request.sender.id));
  assert.ok(state.creations[0].args.prompt.includes("Continues work from session " + request.previous.id + " (Earlier work)"));
  await api.createSession(request);
  assert.equal(state.creations.length, 1);
  const [, target] = state.events[0];
  const read = { ...request, target, receipt: sent.adapterReceipt };
  assert.deepEqual(await api.readSessionReply(read), { status: "completed", output: "done" });
  assert.equal(state.observed.turnId, state.turnId);
  state.status = "active";
  assert.deepEqual(await api.readSessionReply(read), { status: "running" });
  state.status = "idle";
  state.reply = { status: "unavailable", reason: "check=lifecycle_completion_count; count=0;" };
  assert.deepEqual(await api.readSessionReply(read), { status: "running" });
  state.reply = { status: "unavailable", reason: "another prompt" };
  assert.equal((await api.readSessionReply(read)).status, "uncertain");
});

test("a recovered native attempt reads its receipt even if it is missing and never recreates the task", async t => {
  const { api, state, input } = fixture(t);
  const request = input("codex");
  let writes = 0;
  request.beforeWrite = () => { writes++; };
  await api.createSession(request);
  request.recoverOnly = true;
  state.probeFailures = 1;
  assert.equal((await api.createSession(request)).status, "running");
  state.native = null;
  await assert.rejects(api.createSession(request), { deliveryState: "unknown" });
  assert.equal(writes, 1);
  assert.equal(state.creations.length, 1);
  state.saved = false;
  await assert.rejects(api.createSession(request), /saved local project/);
  assert.deepEqual(state.opened, []);
  assert.deepEqual(state.trusted, []);
  assert.equal(state.creations.length, 1);
});

test("a mapped checkout missing from Codex Desktop is trusted and registered before creation", async t => {
  const { api, state, input } = fixture(t);
  state.saved = false;
  await api.createSession(input("codex"));
  assert.deepEqual(state.opened, [state.cwd]);
  assert.deepEqual(state.trusted, [[state.cwd, "codex"]]);
  assert.equal(state.creations.length, 1);
});

test("Codex creation refuses a restricted sender and leaves an unconfirmed creation uncertain", async t => {
  const { api, state, input } = fixture(t);
  state.mode = "prompting";
  await assert.rejects(api.createSession(input("codex")), /full-access/);
  assert.equal(state.creations.length, 0);
  state.mode = "bypass";
  state.native = { status: "failed", error: { message: "native failure" } };
  const request = input("codex");
  await assert.rejects(createWithFailure(api, state, request), error => error.deliveryState === "unknown" && error.creationFinal === true && /native failure/.test(error.message));
});

test("a failed receipt check after dispatch never reports the task as undelivered", async t => {
  const recovered = fixture(t);
  recovered.state.probeFailures = 2;
  assert.equal((await recovered.api.createSession(recovered.input("codex"))).status, "running");
  assert.equal(recovered.state.creations.length, 1);
  const lost = fixture(t);
  lost.state.probeFailures = Infinity;
  await assert.rejects(lost.api.createSession(lost.input("codex")), error => error.deliveryState === "unknown" && /probe timeout/.test(error.message));
  assert.equal(lost.state.creations.length, 1);
});

async function createWithFailure(api, state, request) {
  const failure = state.native;
  state.native = null;
  Object.defineProperty(state, "native", { get: () => state.creations.length ? failure : null, set() {}, configurable: true });
  return api.createSession(request);
}

test("Claude sessions are never created by typing into the receiving window", async t => {
  const { api, state, input } = fixture(t);
  await assert.rejects(api.createSession(input("claude")), /only in Codex Desktop/);
  assert.deepEqual(state.events, []);
});
