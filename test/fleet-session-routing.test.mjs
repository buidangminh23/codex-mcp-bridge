import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { createFleetSessionRouter, sessionHostConfiguration } from "../src/fleet-session-routing.mjs";
import { recheckProjectScope } from "../src/project-scope.mjs";
import { handleFleetSessionRequest } from "../src/fleet-session-receiver.mjs";
import { SessionReceipts } from "../src/fleet-session-protocol.mjs";
import { fleetSshArgs } from "../src/fleet-host.mjs";

const gib = 1024 ** 3;
const cwd = process.cwd();
const origin = "example.org/operator/project";
const agents = ["codex","claude","antigravity"];
const target = agent => ({ agent, id: randomUUID(), accountFingerprint: "a".repeat(64), taskId: randomUUID(), status: "idle" });
const source = agent => ({ agent, id: randomUUID(), account: "b".repeat(64), mode: "bypass", host: "pc", cwd });
const scoped = { authorize: input => { assert.equal(input, cwd); return input; }, identify: () => origin, capture: () => ({}), recheck: () => {}, env: {} };

test("old session memory settings no longer affect host configuration", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fleet-config-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const sessionMinFreeGiB of [undefined, 0, 128]) {
    fs.writeFileSync(path.join(dir, "bridge-remote-hosts.json"), JSON.stringify({ version: 1, hosts: {}, sessionMinFreeGiB }), { mode: 0o600 });
    assert.deepEqual(sessionHostConfiguration(cwd, { env: { CODEX_HOME: dir } }), { hosts: [] });
  }
});

test("registered worktrees inherit their checkout's mapping, exact mappings win, and independent clones are excluded", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fleet-mapping-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const project = path.join(dir, "project"), worktree = path.join(dir, "linked"), clone = path.join(dir, "clone");
  const env = { CODEX_HOME: dir };
  const git = (...args) => execFileSync("git", args, { cwd: dir, stdio: "pipe", windowsHide: true });
  git("init", project);
  git("-C", project, "-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "--allow-empty", "-m", "fixture");
  git("-C", project, "remote", "add", "origin", "https://example.org/operator/project");
  git("-C", project, "worktree", "add", "--detach", worktree, "HEAD");
  git("clone", "--local", project, clone);
  git("-C", clone, "remote", "set-url", "origin", "https://example.org/operator/project");
  const host = { platform: "darwin", sshHost: "mac", localCwd: project, remoteCwd: "/projects/main" };
  const config = hosts => fs.writeFileSync(path.join(dir, "bridge-remote-hosts.json"), JSON.stringify({ version: 1, hosts }), { mode: 0o600 });
  config({ mac: host });
  assert.deepEqual(sessionHostConfiguration(clone, { env }).hosts, []);
  const [inherited] = sessionHostConfiguration(worktree, { env }).hosts;
  assert.equal(inherited.id, "mac");
  assert.equal(inherited.sourceScope.recipient.path, fs.realpathSync.native(project));
  config({ mac: host, feature: { ...host, localCwd: worktree, remoteCwd: "/projects/feature" } });
  assert.deepEqual(sessionHostConfiguration(worktree, { env }).hosts.map(h => [h.id,h.cwd]), [["feature","/projects/feature"]]);
  git("-C", project, "worktree", "remove", worktree);
  git("-C", project, "worktree", "add", "--detach", worktree, "HEAD");
  assert.throws(() => recheckProjectScope(inherited.sourceScope), { code: "PROJECT_SCOPE_CHANGED" });
});

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fleet-sessions-"));
  const sourceStore = new SessionReceipts("source", dir);
  const remoteStore = new SessionReceipts("receiver", dir);
  const session = db => Object.assign(Object.create(db), { close() {} });
  t.after(() => {
    sourceStore.close();
    remoteStore.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const hosts = [{ id: "mac", cwd, sshHost: "mac", platform: "darwin" }, { id: "office", cwd, sshHost: "office", platform: "win32" }];
  const rows = Object.fromEntries(agents.map(agent => [agent, target(agent)]));
  const settings = { hosts };
  const state = { mem: { mac: 4 * gib, office: gib / 2 }, delay: null, lost: false, sends: [], checks: [], reads: [], rows, settings, sourceStore, frames: [], probes: [] };
  const adapters = {
    listSessionTargets: async () => ({ sessions: Object.values(rows) }),
    dispatchSession: async input => {
      input.check();
      input.onPrepared({ turn: input.requestId });
      state.sends.push([input.sender.agent, input.target.agent, input.requestId]);
      state.onDispatch?.();
      if (state.delay) await state.delay;
      return { status: "running" };
    },
    readSessionReply: async input => {
      assert.equal(input.receipt.turn, input.requestId);
      state.reads.push(input.requestId);
      return state.delay ? { status: "running" } : { status: "completed", output: state.output ?? "receipt " + input.requestId };
    },
  };
  state.receive = (host, frame) => handleFleetSessionRequest(frame, { ...scoped, adapters, receipts: () => session(remoteStore),
    freeBytes: () => {
      state.probes.push(host.id);
      const value = state.mem[host.id];
      if (value instanceof Error) throw value;
      return value;
    } });
  state.contact = async (host, frame) => {
    state.checks.push([host.id, frame.action]);
    state.frames.push(frame);
    if (frame.action === "send") state.beforeSend?.();
    const result = await (state.peer ?? state.receive)(host, frame);
    if (frame.action === "send" && state.lost) throw Error("SSH reply lost");
    return result;
  };
  state.router = createFleetSessionRouter({ ...scoped, config: () => settings, contact: state.contact, receipts: () => session(sourceStore) });
  return state;
}

test("every native sender can address every native destination and only that source can read the returned result", async t => {
  const f = fixture(t);
  f.mem = { mac: 0, office: 0 };
  for (const from of agents) for (const to of agents) {
    const args = { sender: source(from), checkSender: () => {}, requestId: randomUUID(), prompt: "read-only sample", agent: to };
    const result = await f.router.send(args);
    assert.equal(result.status, "running");
    assert.deepEqual(result.target, { agent: to, id: f.rows[to].id });
    assert.equal(result.host, "mac");
    await assert.rejects(f.router.read({ ...args, sender: { ...args.sender, id: randomUUID() } }), { code: "FLEET_SESSION_OWNER" });
    const done = await f.router.read(args);
    assert.equal(done.output, "receipt " + args.requestId);
    assert.deepEqual(await f.router.send(args), done);
  }
  assert.equal(f.sends.length, 9);
  assert.equal(f.reads.length, 9);
});

test("an ambiguous SSH result pins the destination and a duplicate only reads the original receipt", async t => {
  const f = fixture(t);
  const args = { sender: source("claude"), checkSender: () => {}, requestId: randomUUID(), prompt: "hostname", agent: "codex" };
  f.lost = true;
  assert.equal((await f.router.send(args)).status, "uncertain");
  f.mem = { office: 8 * gib, mac: 0 };
  const result = await f.router.send(args);
  assert.equal(result.status, "completed");
  assert.equal(result.host, "mac");
  assert.equal(f.sends.length, 1);
  await assert.rejects(f.router.send({ ...args,prompt: "different" }), { code: "FLEET_SESSION_OWNER" });
  f.settings.hosts[0] = { ...f.settings.hosts[0], sshHost: "reassigned" };
  await assert.rejects(f.router.read(args), { code: "FLEET_SESSION_CONFIG" });
});

test("concurrent requests competing for a single idle session produce one native write", async t => {
  const f = fixture(t);
  let release;
  f.delay = new Promise(resolve => { release = resolve; });
  const started = new Promise(resolve => { f.onDispatch = resolve; });
  const args = { sender: source("codex"), checkSender: () => {}, requestId: randomUUID(), prompt: "read-only", agent: "claude" };
  const first = f.router.send(args);
  try {
    await Promise.race([first, started]);
    assert.equal(f.sends.length, 1);
    await assert.rejects(f.router.send({ ...args, requestId: randomUUID() }), { code: "FLEET_SESSION_UNAVAILABLE" });
    assert.equal(f.sends.length, 1);
  } finally { release(); await first; }
});

test("a pinned low-memory computer receives messages without probing RAM or sending a threshold", async t => {
  const f = fixture(t);
  f.mem.office = 0;
  f.settings.minFreeBytes = 2 * gib;
  const args = { sender: source("codex"), checkSender: () => {}, requestId: randomUUID(), prompt: "ping", host: "office", agent: "antigravity", sessionId: f.rows.antigravity.id };
  assert.equal((await f.router.send(args)).status, "running");
  assert.equal((await f.router.read(args)).status, "completed");
  assert.deepEqual(f.probes, []);
  assert.equal(f.frames.some(frame => Object.hasOwn(frame, "minFreeBytes")), false);
  const { route } = f.sourceStore.db.prepare("SELECT route FROM deliveries WHERE id=?").get(args.requestId);
  assert.equal(Object.hasOwn(JSON.parse(route), "minFreeBytes"), false);
  assert.equal(f.sends.length, 1);
});

test("auto routing accepts zero and unavailable RAM, and uses valid samples only to rank hosts", async t => {
  const f = fixture(t);
  const send = async () => {
    const args = { sender: source("claude"), checkSender: () => {}, requestId: randomUUID(), prompt: "ping", agent: "codex" };
    const receipt = await f.router.send(args);
    assert.equal(receipt.status, "running");
    assert.equal((await f.router.read(args)).status, "completed");
    return receipt.host;
  };
  f.mem = { mac: 0, office: 1 };
  assert.equal(await send(), "office");
  f.mem = { mac: 0, office: 0 };
  assert.equal(await send(), "mac");
  f.mem = { mac: new Error("memory counters unavailable"), office: undefined };
  assert.equal(await send(), "mac");
  assert.equal(f.frames.some(frame => Object.hasOwn(frame, "minFreeBytes")), false);
  assert.equal(f.sends.length, 3);
});

test("a legacy sender's RAM threshold is ignored through native preparation", async t => {
  const f = fixture(t);
  const host = f.settings.hosts[0];
  const frame = { version: 1, nonce: randomUUID(), cwd, repository: origin, sender: source("claude") };
  const inspection = await f.receive(host, { ...frame, action: "inspect" });
  assert.equal(inspection.freeBytes, f.mem.mac);
  f.mem.mac = 0;
  const send = { ...frame, action: "send", target: f.rows.codex, requestId: randomUUID(), prompt: "ping", minFreeBytes: 2 * gib };
  assert.equal((await f.receive(host, send)).status, "running");
  assert.equal((await f.receive(host, send)).status, "completed");
  assert.deepEqual(f.probes, ["mac"]);
  assert.equal(f.sends.length, 1);
});

test("a legacy receiver still gets its required v1 field and a pending old route is read without resending", async t => {
  const f = fixture(t);
  f.peer = async (host, frame) => {
    if (frame.action === "inspect") return { freeBytes: 1, targets: [f.rows.claude] };
    if (frame.action === "send" && frame.minFreeBytes !== 1) throw Error("legacy receiver requires a positive threshold");
    return f.receive(host, frame);
  };
  const args = { sender: source("codex"), checkSender: () => {}, requestId: randomUUID(), prompt: "ping", host: "mac", agent: "claude" };
  assert.equal((await f.router.send(args)).status, "running");
  f.sourceStore.db.prepare("UPDATE deliveries SET route=json_set(route,'$.minFreeBytes',?) WHERE id=?").run(2 * gib, args.requestId);
  assert.equal((await f.router.send(args)).status, "completed");
  assert.deepEqual(f.frames.map(frame => frame.action), ["inspect", "send", "read"]);
  assert.equal(f.sends.length, 1);

  f.peer = async (host, frame) => {
    if (frame.action === "inspect") return { freeBytes: 0, targets: [f.rows.claude] };
    throw Object.assign(new Error("Legacy receiver declined before dispatch"), { code: "FLEET_SESSION_MEMORY" });
  };
  const refused = { ...args, requestId: randomUUID() };
  const failure = await f.router.send(refused);
  assert.equal(failure.status, "failed");
  assert.deepEqual(await f.router.send(refused), failure);
  assert.deepEqual(f.frames.slice(3).map(frame => frame.action), ["inspect", "send"]);
  assert.equal(f.sends.length, 1);
});

test("requested session and source checks are applied before dispatch regardless of memory", async t => {
  const f = fixture(t);
  const args = { sender: source("codex"), checkSender: () => {}, requestId: randomUUID(), prompt: "read-only", agent: "claude" };
  f.mem = { mac: 0, office: 0 };
  await assert.rejects(f.router.send({ ...args, sessionId: f.rows.claude.id }), { code: "FLEET_SESSION_AMBIGUOUS" });
  await assert.rejects(f.router.send({ ...args, sessionId: randomUUID() }), error => {
    assert.equal(error.code, "FLEET_SESSION_UNAVAILABLE");
    assert.doesNotMatch(error.message, /RAM|GiB|floor/);
    return true;
  });
  let verified = 0;
  await assert.rejects(f.router.send({ ...args, checkSender() { if (++verified === 2) throw Error("changed"); } }), /changed/);
  assert.equal(f.sends.length, 0);
  const windows = fleetSshArgs(f.settings.hosts[1], "fleet-session-host").at(-1);
  assert.match(windows, /^powershell\.exe -NoProfile -NonInteractive -EncodedCommand [\w+/=]+$/);
  const script = Buffer.from(windows.split(" ").at(-1), "base64").toString("utf16le");
  assert.match(script, /& node \$userCli fleet-session-host/);
  assert.match(script, /else \{ & worker-relay\.cmd fleet-session-host \}/);
  assert.throws(() => fleetSshArgs(f.settings.hosts[1], "unknown"));
});

test("a native project binding changed after discovery blocks writing into a replacement session", async t => {
  const f = fixture(t);
  f.rows.codex.scopeFingerprint = "1".repeat(64);
  f.beforeSend = () => { f.rows.codex.scopeFingerprint = "2".repeat(64); };
  const args = { sender: source("claude"), checkSender: () => {}, requestId: randomUUID(), prompt: "read-only", agent: "codex" };
  const declined = await f.router.send(args);
  assert.equal(declined.status, "failed");
  assert.equal(f.sends.length, 0);
  assert.deepEqual(await f.router.read(args), declined);
});

test("an idle target is released by exact completion evidence after its first caller stops polling", async t => {
  const f = fixture(t);
  const a = { sender: source("codex"), checkSender: () => {}, requestId: randomUUID(), prompt: "first", host: "mac", agent: "claude" };
  assert.equal((await f.router.send(a)).status, "running");
  f.output = "a".repeat(300 * 1024);
  const b = { ...a, sender: source("antigravity"), requestId: randomUUID(), prompt: "second" };
  const next = await f.router.send(b);
  assert.equal(next.status, "running");
  assert.equal(next.output, undefined);
  assert.equal(f.sends.length, 2);
  assert.ok(f.reads.includes(a.requestId));
  const answer = await f.router.read(a);
  assert.equal(answer.status, "completed");
  assert.match(answer.output, /truncated at 240 KiB/);
});
