import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { privateRelayDirectory } from "../src/background-relay-config.mjs";
import { createFleetSessionRouter, sessionHostConfiguration } from "../src/fleet-session-routing.mjs";
import { registerFleetSessionTools } from "../src/fleet-session-tools.mjs";
import { recheckProjectScope } from "../src/project-scope.mjs";
import { runSessionCreator, windowsCreatorScript } from "../src/fleet-session-creator.mjs";
import { handleFleetSessionRequest } from "../src/fleet-session-receiver.mjs";
import { fail, hash, SessionReceipts, targetSlot } from "../src/fleet-session-protocol.mjs";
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
  let sourceStore = new SessionReceipts("source", dir);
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
      return { status: "running", confirmed: !state.unconfirmed };
    },
    readSessionReply: async input => {
      assert.equal(input.receipt.turn, input.requestId);
      state.reads.push(input.requestId);
      return state.delay ? { status: "running" } : { status: "completed", output: state.output ?? "receipt " + input.requestId };
    },
  };
  state.launches = [];
  state.adapters = adapters;
  state.creator = job => runSessionCreator(job, { ...scoped, adapters, cleanup: async () => {}, receipts: () => session(remoteStore) });
  state.remoteStore = remoteStore;
  state.receive = (host, frame) => handleFleetSessionRequest(frame, { ...scoped, adapters, launch: async job => { state.launches.push(job); await state.onLaunch?.(job); }, receipts: () => session(remoteStore),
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
  const router = () => createFleetSessionRouter({ ...scoped, config: () => settings, contact: state.contact, receipts: () => session(sourceStore) });
  state.router = router();
  state.restart = () => {
    sourceStore.close();
    sourceStore = new SessionReceipts("source", dir);
    state.sourceStore = sourceStore;
    state.router = router();
  };
  return state;
}

function toolsFor(state) {
  const sender = source("codex");
  const tools = {};
  registerFleetSessionTools((name, definition, call) => { tools[name] = call; }, {
    identify: () => ({ sender }),
    loadRouter: async () => ({ sendFleetSession: state.router.send, readFleetSession: state.router.read }),
  });
  return tools;
}

function assertUnconfirmed(response, requestId, code) {
  assert.equal(response.isError, true);
  const diagnostic = response.structuredContent.diagnostic;
  assert.equal(diagnostic?.code, code);
  assert.equal(diagnostic.ids.requestId, requestId);
  assert.equal(diagnostic.deliveryState, "unknown");
  assert.equal(diagnostic.phase, "delivery");
  assert.equal(diagnostic.sent, null);
  assert.equal(diagnostic.retrySafe, false);
  assert.match(diagnostic.nextAction, /original delivery receipt/i);
  assert.doesNotMatch(JSON.stringify(response), /unrelated output|No message was sent/);
}

test("every native sender can address every native destination and only that source can read the returned result", async t => {
  const f = fixture(t);
  f.mem = { mac: 0, office: 0 };
  for (const from of agents) for (const to of agents) {
    const args = { sender: source(from), checkSender: () => {}, requestId: randomUUID(), prompt: "read-only sample", host: "mac", agent: to, sessionId: f.rows[to].id };
    const result = await f.router.send(args);
    assert.equal(result.status, "running");
    assert.deepEqual(result.target, { agent: to, id: f.rows[to].id });
    assert.equal(result.host, "mac");
    await assert.rejects(f.router.read({ ...args, sender: { ...args.sender, id: randomUUID() } }), { code: "FLEET_SESSION_OWNER" });
    const done = await f.router.read(args);
    assert.equal(done.output, "receipt " + args.requestId);
    const { sessionLength, ...repeated } = await f.router.send(args);
    assert.equal(sessionLength, "unknown");
    assert.deepEqual({ ...repeated, sessionLength }, done);
  }
  assert.equal(f.sends.length, 9);
  assert.equal(f.reads.length, 9);
});

test("an explicit running target receives one handoff for each provider pair, including after a lost response", async t => {
  const f = fixture(t);
  for (const to of agents) f.rows[to].status = "running";
  f.adapters.readSessionReply = async ({ requestId, target, receipt }) => {
    assert.equal(receipt.turn, requestId);
    const scope = target.agent === "codex" ? { responseScope: "same_turn_final" } : target.agent === "claude" ? { replyAbsorbed: true } : {};
    return { status: "completed", output: requestId, ...scope };
  };
  for (const from of agents) for (const to of agents) {
    const args = newWork(to, { sender: source(from), sessionId: f.rows[to].id });
    f.lost = true;
    assert.equal((await f.router.send(args)).status, "uncertain");
    f.lost = false;
    f.restart();
    const done = await f.router.send(args);
    assert.equal(done.status, "completed");
    assert.equal(done.output, args.requestId);
    assert.equal(done.replyAbsorbed, to === "claude" ? true : undefined);
    assert.equal(done.responseScope, to === "codex" ? "same_turn_final" : undefined);
    assert.deepEqual(await f.router.read(args), done);
  }
  assert.equal(f.sends.length, 9);
  assert.equal(f.launches.length, 0);
});

test("only the original sender can follow up while its confirmed delivery awaits a reply", async t => {
  const f = fixture(t);
  const args = newWork("claude", { sender: source("codex"), sessionId: f.rows.claude.id });
  const next = { ...args, requestId: randomUUID(), prompt: "a separate clarification" };
  assert.equal((await f.router.send(args)).status, "running");
  f.rows.claude.status = "running";
  f.restart();
  for (const change of [{ id: randomUUID() }, { account: "f".repeat(64) }, { mode: "prompting" }, { host: "other" }]) {
    await assert.rejects(f.router.send({ ...next, sender: { ...args.sender, ...change } }), { code: "FLEET_SESSION_UNAVAILABLE" });
  }
  const duplicate = await f.router.send({ ...args, requestId: randomUUID() });
  assert.equal(duplicate.status, "failed");
  assert.equal(f.sends.length, 1);
  await assert.rejects(f.router.send({ ...next, requestId: args.requestId }), { code: "FLEET_SESSION_OWNER" });
  assert.equal((await f.router.send(next)).status, "running");
  assert.equal(f.remoteStore.occupied().size, 1);
  const second = await f.router.read(next);
  assert.equal(second.output, "receipt " + next.requestId);
  assert.equal(f.remoteStore.occupied().size, 1);
  assert.equal((await f.router.send(args)).output, "receipt " + args.requestId);
  assert.equal(f.remoteStore.occupied().size, 0);
  assert.deepEqual(await f.router.send(next), second);
  assert.equal(f.sends.length, 2);
});

test("running delivery checks serialize writes and never bypass unconfirmed receipts", async t => {
  const f = fixture(t);
  const args = newWork("antigravity", { sessionId: f.rows.antigravity.id });
  const follow = { ...args, requestId: randomUUID(), prompt: "something else" };
  f.rows.antigravity.status = "running";
  const gate = Promise.withResolvers();
  f.delay = gate.promise;
  f.unconfirmed = true;
  const started = Promise.withResolvers();
  f.onDispatch = started.resolve;
  const first = f.router.send(args);
  try {
    await Promise.race([started.promise, first]);
    await assert.rejects(f.router.send(follow), { code: "FLEET_SESSION_UNAVAILABLE" });
  } finally { gate.resolve(); await first; }
  f.restart();
  assert.equal((await f.router.read(args)).status, "running");
  await assert.rejects(f.router.send(follow), { code: "FLEET_SESSION_UNAVAILABLE" });
  assert.equal(f.sends.length, 1);
});

test("one of two competing follow-ups can reserve a confirmed running session and stale inspection cannot steal it", async t => {
  const f = fixture(t);
  const args = newWork("codex", { sessionId: f.rows.codex.id });
  const row = f.rows.codex;
  row.status = "running";
  assert.equal((await f.router.send(args)).status, "running");
  const send = (sender, prompt) => f.receive(f.settings.hosts[0], { version: 1, nonce: randomUUID(), cwd, repository: origin, sender,
    action: "send", target: row, requestId: randomUUID(), prompt });
  await assert.rejects(send({ ...args.sender, id: randomUUID() }, "not my task"), { code: "FLEET_SESSION_BUSY" });
  const gate = Promise.withResolvers();
  const started = Promise.withResolvers();
  f.delay = gate.promise;
  f.onDispatch = started.resolve;
  const next = send(args.sender, "follow-up A");
  try {
    await Promise.race([started.promise, next]);
    await assert.rejects(send(args.sender, "follow-up B"), { code: "FLEET_SESSION_BUSY" });
  } finally { gate.resolve(); await next; }
  assert.equal(f.sends.length, 2);
});

test("a rejected follow-up frees only its own reservation and leaves the first receipt readable", async t => {
  const f = fixture(t);
  const first = newWork("claude", { sender: source("codex"), sessionId: f.rows.claude.id });
  f.rows.claude.status = "running";
  assert.equal((await f.router.send(first)).status, "running");
  const dispatch = f.adapters.dispatchSession;
  f.adapters.dispatchSession = async input => {
    input.onPrepared({ turn: input.requestId });
    throw Object.assign(new Error("Approval required"), { nativeWriteStarted: false, deliveryState: "not_sent" });
  };
  const follow = { ...first, requestId: randomUUID(), prompt: "additional detail" };
  const declined = await f.router.send(follow);
  assert.equal(declined.status, "failed");
  f.adapters.dispatchSession = dispatch;
  assert.equal(f.remoteStore.occupied().size, 1);
  assert.deepEqual(await f.router.send(follow), declined);
  await assert.rejects(f.router.send({ ...follow, sender: source("codex"), requestId: randomUUID() }), { code: "FLEET_SESSION_UNAVAILABLE" });
  const accepted = { ...follow, requestId: randomUUID() };
  assert.equal((await f.router.send(accepted)).status, "running");
  assert.equal((await f.router.read(first)).output, "receipt " + first.requestId);
  assert.equal(f.remoteStore.occupied().size, 1);
  assert.equal((await f.router.read(accepted)).output, "receipt " + accepted.requestId);
  assert.equal(f.remoteStore.occupied().size, 0);
  assert.equal(f.sends.length, 2);
});

test("a running destination that starts waiting during the handoff never receives a write", async t => {
  const f = fixture(t);
  const args = newWork("codex", { sessionId: f.rows.codex.id });
  f.rows.codex.status = "running";
  f.beforeSend = () => { f.rows.codex.status = "waiting"; };
  const result = await f.router.send(args);
  assert.equal(result.status, "failed");
  assert.equal(f.sends.length, 0);
  for (const status of ["waiting", "unknown", "connected"]) {
    f.rows.codex.status = status;
    await assert.rejects(f.router.send({ ...args, requestId: randomUUID() }), { code: "FLEET_SESSION_UNAVAILABLE" });
  }
  assert.equal(f.launches.length, 0);
});

test("an ambiguous SSH result pins the destination and a duplicate only reads the original receipt", async t => {
  const f = fixture(t);
  const args = { sender: source("claude"), checkSender: () => {}, requestId: randomUUID(), prompt: "hostname", host: "mac", agent: "codex", sessionId: f.rows.codex.id };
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

test("lost and invalid acknowledgements never mark dispatched work safe to retry, even after restarting", async t => {
  const f = fixture(t);
  const created = creating(f);
  f.onLaunch = job => f.creator(job);
  const tools = toolsFor(f);
  for (const failure of ["request", "target", "status", "transport", "create", "storage"]) {
    const input = { requestId: randomUUID(), host: "mac", prompt: failure, waitSec: 0,
      ...failure === "create" ? { agent: "codex" } : { agent: "claude", sessionId: f.rows.claude.id } };
    const count = () => f.sends.length + created.length;
    const before = count();
    f.peer = async (host, frame) => {
      const result = await f.receive(host, frame);
      if (!["send", "create"].includes(frame.action)) return result;
      if (failure === "storage") {
        f.sourceStore.update = () => { throw fail("RECEIPT", "Cannot save the receipt"); };
        return result;
      }
      if (failure === "transport") throw fail("TRANSPORT", "SSH reply lost after dispatch");
      if (failure === "target") return { ...result, target: { ...result.target, id: randomUUID() } };
      if (failure === "status") return { ...result, status: "invalid" };
      return { ...result, requestId: randomUUID(), output: "unrelated output" };
    };
    const response = await tools.send_to_fleet_session(input);
    assert.equal(count(), before + 1, failure);
    assertUnconfirmed(response, input.requestId, failure === "transport" ? "FLEET_SESSION_TRANSPORT" : "FLEET_SESSION_RECEIPT");
    if (failure === "transport") assert.equal(response.structuredContent.status, "uncertain");
    if (failure === "request" || failure === "storage") f.restart();
    if (failure !== "storage") {
      const saved = f.sourceStore.lookup(input.requestId);
      assert.equal(saved.state, "uncertain");
      assert.equal(JSON.parse(saved.result).deliveryState, "unknown");
    }
    f.peer = async (host, frame) => {
      if (frame.action === "read") throw fail("MISSING", "The receiver cannot find this receipt");
      return f.receive(host, frame);
    };
    const checkpoint = f.frames.length;
    const missing = await tools.send_to_fleet_session(input);
    assert.deepEqual(f.frames.slice(checkpoint).map(frame => frame.action), ["read"], failure);
    assertUnconfirmed(missing, input.requestId, "FLEET_SESSION_MISSING");
    f.peer = null;
    const recovered = await tools.send_to_fleet_session(input);
    assert.equal(recovered.structuredContent.status, "completed");
    assert.equal(recovered.structuredContent.output, "receipt " + input.requestId);
    assert.equal(count(), before + 1, failure);
  }
});

test("a host change is safe to retry only before dispatch and an existing request ID keeps its delivery history", async t => {
  const f = fixture(t);
  const tools = toolsFor(f);
  const input = { requestId: randomUUID(), host: "mac", agent: "claude", sessionId: f.rows.claude.id, prompt: "work", waitSec: 0 };
  const original = f.settings.hosts[0];
  const changeHost = () => { f.settings.hosts[0] = { ...original, sshHost: "replacement" }; };
  f.peer = async (host, frame) => {
    const result = await f.receive(host, frame);
    if (frame.action === "inspect") changeHost();
    return result;
  };
  const preflight = (await tools.send_to_fleet_session(input)).structuredContent.diagnostic;
  assert.equal(preflight.code, "FLEET_SESSION_CONFIG");
  assert.equal(preflight.sent, false);
  assert.equal(preflight.retrySafe, true);
  assert.equal(f.sends.length, 0);
  f.settings.hosts[0] = original;
  f.peer = null;
  f.onDispatch = changeHost;
  assertUnconfirmed(await tools.send_to_fleet_session(input), input.requestId, "FLEET_SESSION_CONFIG");
  assert.equal(f.sends.length, 1);
  const contacted = f.frames.length;
  f.restart();
  assertUnconfirmed(await tools.send_to_fleet_session(input), input.requestId, "FLEET_SESSION_CONFIG");
  assertUnconfirmed(await tools.send_to_fleet_session({ ...input, prompt: "changed" }), input.requestId, "FLEET_SESSION_OWNER");
  assert.equal(f.frames.length, contacted);
  f.settings.hosts[0] = original;
  f.peer = async () => { throw fail("MISSING", "No remote receipt"); };
  assertUnconfirmed(await tools.send_to_fleet_session(input), input.requestId, "FLEET_SESSION_MISSING");
  assert.deepEqual(f.frames.slice(contacted).map(frame => frame.action), ["read"]);
  f.peer = async () => { throw Object.assign(new Error("The account changed. No message was sent."), { code: "BRIDGE_ACCOUNT_CHANGED" }); };
  assertUnconfirmed(await tools.send_to_fleet_session(input), input.requestId, "BRIDGE_ACCOUNT_CHANGED");
  f.peer = null;
  const recovered = await tools.read_fleet_session_delivery({ requestId: input.requestId, waitSec: 0 });
  assert.equal(recovered.structuredContent.status, "completed");
  assert.equal(f.sends.length, 1);
});

test("loss of both the SSH acknowledgement and the destination receipt cannot replay a native write", async t => {
  const f = fixture(t);
  const input = { requestId: randomUUID(), host: "mac", agent: "claude", sessionId: f.rows.claude.id, prompt: "work", waitSec: 0 };
  const tools = toolsFor(f);
  f.lost = true;
  assertUnconfirmed(await tools.send_to_fleet_session(input), input.requestId, "FLEET_SESSION_TRANSPORT");
  assert.equal(f.sends.length, 1);
  f.lost = false;
  f.restart();
  assert.equal(f.remoteStore.db.prepare("DELETE FROM deliveries WHERE id=?").run(input.requestId).changes, 1);
  for (let i = 0; i < 2; i++) {
    const result = await tools.send_to_fleet_session(input);
    assert.equal(f.sends.length, 1);
    assertUnconfirmed(result, input.requestId, "FLEET_SESSION_MISSING");
  }
});

test("a pending write and legacy outbox rows without proof of a failed write only permit receipt reads", async t => {
  const f = fixture(t);
  const input = { requestId: randomUUID(), host: "mac", agent: "claude", sessionId: f.rows.claude.id, prompt: "work", waitSec: 0 };
  const tools = toolsFor(f);
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  f.peer = async (host, frame) => {
    if (frame.action === "send" && f.frames.length === 2) {
      entered.resolve();
      await release.promise;
    }
    return f.receive(host, frame);
  };
  const first = tools.send_to_fleet_session(input);
  await entered.promise;
  try {
    assertUnconfirmed(await tools.send_to_fleet_session(input), input.requestId, "FLEET_SESSION_MISSING");
    assert.deepEqual(f.frames.map(frame => frame.action), ["inspect", "send", "read"]);
  } finally { release.resolve(); await first; }
  assert.equal(f.sends.length, 1);
  f.peer = async () => { throw fail("MISSING", "No destination receipt"); };
  const checkpoint = f.frames.length;
  for (const [state, result] of [["reserved", null], ["uncertain", { status: "uncertain", retryable: true, refusedAt: 1 }]]) {
    f.sourceStore.db.prepare("UPDATE deliveries SET state=?,result=? WHERE id=?").run(state, result && JSON.stringify(result), input.requestId);
    f.restart();
    const read = await tools.read_fleet_session_delivery({ requestId: input.requestId, waitSec: 0 });
    assert.equal(read.structuredContent.status, "uncertain");
    assertUnconfirmed(await tools.send_to_fleet_session(input), input.requestId, "FLEET_SESSION_MISSING");
  }
  assert.deepEqual(f.frames.slice(checkpoint).map(frame => frame.action), ["read", "read", "read", "read"]);
});

test("a retry sends the work once when SSH could not start before the first write", async t => {
  const f = fixture(t);
  const args = { sender: source("claude"), checkSender: () => {}, requestId: randomUUID(), prompt: "hostname", host: "mac", agent: "codex", sessionId: f.rows.codex.id };
  f.peer = async (host, frame) => { if (frame.action === "send") throw Object.assign(fail("TRANSPORT", "SSH did not start"), { nativeWriteStarted: false }); return f.receive(host, frame); };
  await assert.rejects(f.router.send(args), { code: "FLEET_SESSION_TRANSPORT", deliveryState: "not_sent", sent: false });
  assert.equal((await f.router.read(args)).status, "uncertain");
  assert.equal(f.sends.length, 0);
  f.restart();
  f.peer = null;
  f.delay = true;
  const both = await Promise.all([f.router.send(args), f.router.send(args)]);
  assert.ok(both.some(result => result.status === "running"));
  assert.equal((await f.router.send(args)).status, "running");
  assert.equal(f.frames.filter(frame => frame.action === "send").length, 2);
  assert.equal(f.sends.length, 1);
});

test("a delayed refusal cannot replace a delivery already confirmed by the destination", async t => {
  const f = fixture(t);
  const args = { sender: source("claude"), checkSender: () => {}, requestId: randomUUID(), prompt: "hostname", host: "mac", agent: "codex", sessionId: f.rows.codex.id };
  for (const receiverRechecks of [true, false]) {
    const request = { ...args, requestId: randomUUID() };
    const list = f.adapters.listSessionTargets;
    let release, arrived;
    const listing = new Promise(resolve => { arrived = resolve; });
    const gate = new Promise(resolve => { release = resolve; });
    let sends = 0;
    f.delay = true;
    f.peer = async (host, frame) => {
      if (frame.action !== "send" || sends++) return f.receive(host, frame);
      if (!receiverRechecks) { arrived(); await gate; throw Object.assign(new Error("busy"), { code: "FLEET_SESSION_BUSY" }); }
      f.adapters.listSessionTargets = async (...input) => { f.adapters.listSessionTargets = list; arrived(); await gate; const result = await list(...input); return { ...result, sessions: [] }; };
      return f.receive(host, frame);
    };
    const before = f.sends.length;
    const first = f.router.send(request);
    await listing;
    const frame = f.frames.at(-1);
    await f.receive(f.settings.hosts[0], { ...frame, nonce: randomUUID() });
    assert.equal((await f.router.send(request)).status, "running");
    release();
    assert.notEqual((await first).status, "failed");
    f.delay = false;
    assert.equal((await f.router.read(request)).status, "completed");
    assert.equal(f.sends.length, before + 1);
  }
});

test("a refused resend settles as failed once no earlier send can still arrive", async t => {
  const f = fixture(t);
  const args = { sender: source("claude"), checkSender: () => {}, requestId: randomUUID(), prompt: "hostname", host: "mac", agent: "codex", sessionId: f.rows.codex.id };
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  let sends = 0;
  f.peer = async (host, frame) => {
    if (frame.action === "send") throw Object.assign(fail(sends++ ? "BUSY" : "UNAVAILABLE", "not delivered"), { nativeWriteStarted: false });
    return f.receive(host, frame);
  };
  await assert.rejects(f.router.send(args), { code: "FLEET_SESSION_UNAVAILABLE", deliveryState: "not_sent" });
  assert.equal((await f.router.send(args)).status, "uncertain");
  assert.equal(sends, 2);
  assert.equal((await f.router.read(args)).status, "uncertain");
  t.mock.timers.tick(16 * 60 * 1000);
  const settled = await f.router.read(args);
  assert.equal(settled.status, "failed");
  assert.match(settled.output, /Nothing was sent/);
  assert.equal((await f.router.send(args)).status, "failed");
  assert.equal(sends, 2);
});

test("a retry does not resend work whose first attempt is too old to rule out", async t => {
  const f = fixture(t);
  const args = { sender: source("claude"), checkSender: () => {}, requestId: randomUUID(), prompt: "hostname", host: "mac", agent: "codex", sessionId: f.rows.codex.id };
  f.peer = async (host, frame) => { if (frame.action === "send") throw Object.assign(fail("TRANSPORT", "SSH did not start"), { nativeWriteStarted: false }); return f.receive(host, frame); };
  await assert.rejects(f.router.send(args), { deliveryState: "not_sent" });
  f.peer = null;
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 3 * 3600000 });
  assert.equal((await f.router.send(args)).status, "uncertain");
  assert.equal(f.sends.length, 0);
});

test("concurrent requests competing for a single idle session produce one native write", async t => {
  const f = fixture(t);
  let release;
  f.delay = new Promise(resolve => { release = resolve; });
  const started = new Promise(resolve => { f.onDispatch = resolve; });
  const args = { sender: source("codex"), checkSender: () => {}, requestId: randomUUID(), prompt: "read-only", host: "mac", agent: "claude", sessionId: f.rows.claude.id };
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
  const args = { sender: source("codex"), checkSender: () => {}, requestId: randomUUID(), prompt: "ping", host: "mac", agent: "claude", sessionId: f.rows.claude.id };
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
  await assert.rejects(f.router.send({ ...args, host: "mac", sessionId: f.rows.claude.id, checkSender() { if (++verified === 2) throw Error("changed"); } }), /changed/);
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
  const args = { sender: source("claude"), checkSender: () => {}, requestId: randomUUID(), prompt: "read-only", host: "mac", agent: "codex", sessionId: f.rows.codex.id };
  const declined = await f.router.send(args);
  assert.equal(declined.status, "failed");
  assert.equal(f.sends.length, 0);
  assert.deepEqual(await f.router.read(args), declined);
});

test("an idle target is released by exact completion evidence after its first caller stops polling", async t => {
  const f = fixture(t);
  const a = { sender: source("codex"), checkSender: () => {}, requestId: randomUUID(), prompt: "first", host: "mac", agent: "claude", sessionId: f.rows.claude.id };
  assert.equal((await f.router.send(a)).status, "running");
  f.output = "a" + "🚀".repeat(75 * 1024);
  const b = { ...a, sender: source("antigravity"), requestId: randomUUID(), prompt: "second" };
  const next = await f.router.send(b);
  assert.equal(next.status, "running");
  assert.equal(next.output, undefined);
  assert.equal(f.sends.length, 2);
  assert.ok(f.reads.includes(a.requestId));
  const answer = await f.router.read(a);
  assert.equal(answer.status, "completed");
  assert.match(answer.output, /truncated at 240 KiB/);
  assert.ok(!answer.output.includes("\ufffd"));
});

test("large escaped replies fit the persisted JSON receipt without losing the completion", async t => {
  const f = fixture(t);
  const args = newWork("codex", { sessionId: f.rows.codex.id });
  await f.router.send(args);
  f.output = ("ế" + "\u001b".repeat(8)).repeat(21500);
  const done = await f.router.read(args);
  assert.equal(done.status, "completed");
  assert.match(done.output, /truncated/);
  assert.ok(!done.output.includes("\ufffd"));
  assert.ok(f.output.startsWith(done.output.split("\n")[0]));
  assert.ok(Buffer.byteLength(f.remoteStore.lookup(args.requestId).result) <= 1024 * 1024);
  assert.deepEqual(await f.router.send(args), done);
  assert.equal(f.sends.length, 1);
});

const newWork = (agent = "codex", extra = {}) => ({ sender: source("claude"), checkSender: () => {}, requestId: randomUUID(), prompt: "independent work", host: "mac", agent, ...extra });

function creating(f) {
  const created = [];
  f.adapters.createSession = async input => {
    input.check();
    const made = { agent: input.agent, id: randomUUID(), accountFingerprint: "c".repeat(64), taskId: randomUUID() };
    created.push({ ...input, made });
    await f.beforeBind?.();
    input.onPrepared(made, { turn: input.requestId });
    await f.afterBind?.();
    return { status: "running", confirmed: true, adapterReceipt: { turn: input.requestId } };
  };
  return created;
}

test("independent work never enters an idle session and creates a Codex task", async t => {
  const f = fixture(t);
  const created = creating(f);
  f.onLaunch = job => f.creator(job);
  for (const agent of ["codex", undefined]) {
    const args = { ...newWork(), agent };
    const sent = await f.router.send(args);
    assert.equal(sent.newSession, true);
    assert.equal(sent.target.agent, "codex");
    const done = await f.router.read(args);
    assert.equal(done.status, "completed");
    assert.equal(done.target.id, created.at(-1).made.id);
    assert.equal(done.output, "receipt " + args.requestId);
    assert.deepEqual(await f.router.send(args), done);
    assert.notEqual(done.target.id, f.rows.codex.id);
  }
  assert.equal(created.length, 2);
  assert.equal(f.sends.length, 0);
  assert.equal(created[0].prompt, "independent work");
  assert.doesNotMatch(JSON.stringify(f.remoteStore.db.prepare("SELECT route FROM deliveries").all()), /independent work/);
});

test("an accepted creation can receive a follow-up before the first answer", async t => {
  const f = fixture(t);
  const created = creating(f);
  f.onLaunch = job => f.creator(job);
  const initial = newWork();
  const first = await f.router.send(initial);
  f.rows.codex = { ...created[0].made, status: "running" };
  const next = { ...initial, requestId: randomUUID(), prompt: "follow-up", sessionId: first.target.id };
  const second = await f.router.send(next);
  assert.equal(first.target.id, f.rows.codex.id);
  assert.equal(second.target.id, first.target.id);
  assert.equal(second.newSession, undefined);
  assert.equal(created.length, 1);
  assert.equal(f.sends.length, 1);
  assert.equal((await f.router.read(initial)).output, "receipt " + initial.requestId);
  assert.equal((await f.router.read(next)).output, "receipt " + next.requestId);
});

test("new work is refused before any contact when it is ambiguous, restricted or needs a Claude window", async t => {
  const f = fixture(t);
  const created = creating(f);
  for (const [change, code, message] of [
    [{ host: undefined }, "FLEET_SESSION_AMBIGUOUS", /mac, office/],
    [{ agent: "claude" }, "FLEET_SESSION_INPUT", /without typing/],
    [{ agent: "antigravity" }, "FLEET_SESSION_INPUT", /sessionId/],
    [{ sender: { ...source("claude"), mode: "prompting" } }, "FLEET_SESSION_SENDER", /full-access/],
  ]) await assert.rejects(f.router.send({ ...newWork(), ...change }), error => error.code === code && message.test(error.message));
  assert.equal(f.checks.length, 0);
  assert.equal(created.length, 0);
});

test("lost replies, retries and duplicate requests launch one creator", async t => {
  const f = fixture(t);
  const created = creating(f);
  const args = newWork();
  f.peer = async (host, frame) => {
    const result = await f.receive(host, frame);
    if (frame.action === "create" && !f.replied) { f.replied = true; throw Error("SSH reply lost"); }
    return result;
  };
  assert.equal((await f.router.send(args)).status, "uncertain");
  assert.equal((await f.router.send(args)).status, "running");
  assert.equal((await f.router.read(args)).target.id, null);
  await assert.rejects(f.router.send({ ...args, prompt: "changed" }), { code: "FLEET_SESSION_OWNER" });
  assert.equal(f.launches.length, 1);
  await Promise.all([f.creator(f.launches[0]), f.creator({ ...f.launches[0], token: randomUUID() })]);
  assert.equal(created.length, 1);
  assert.equal((await f.router.read(args)).status, "completed");
  await f.creator(f.launches[0]);
  assert.equal(created.length, 1);
});

test("a delayed unbound or conflicting response cannot replace the verified creation target", async t => {
  const f = fixture(t);
  const args = newWork();
  const pending = Promise.withResolvers(), release = Promise.withResolvers();
  const bound = randomUUID();
  let reported = bound;
  f.peer = async (host, frame) => {
    if (frame.action === "inspect") return f.receive(host, frame);
    if (frame.action === "create") {
      pending.resolve();
      await release.promise;
      return { requestId: frame.requestId, status: "running", target: { agent: "codex", id: null } };
    }
    return { requestId: frame.requestId, status: "running", target: { agent: "codex", id: reported } };
  };
  const slow = f.router.send(args);
  await pending.promise;
  const observed = await f.router.read(args);
  release.resolve();
  assert.equal(observed.target.id, bound);
  assert.deepEqual(await slow, observed);
  reported = randomUUID();
  await assert.rejects(f.router.read(args), { code: "FLEET_SESSION_RECEIPT", deliveryState: "unknown", sent: null });
  assert.equal(JSON.parse(f.sourceStore.lookup(args.requestId).result).target.id, bound);
});

test("a launcher timeout after the native write fence keeps the active creator and its receipt", async t => {
  const f = fixture(t);
  const args = newWork();
  const finish = Promise.withResolvers(), started = Promise.withResolvers();
  let worker;
  f.adapters.createSession = async input => {
    input.beforeWrite();
    started.resolve();
    await finish.promise;
    input.onPrepared(f.rows.codex, { turn: input.requestId });
    return { status: "running", adapterReceipt: { turn: input.requestId } };
  };
  f.onLaunch = async job => {
    worker = f.creator(job);
    await started.promise;
    throw new Error("Launcher timed out");
  };
  const receipt = await f.router.send(args);
  finish.resolve();
  await worker;
  assert.equal(receipt.status, "running");
  const done = await f.router.read(args);
  assert.equal(done.status, "completed");
  assert.equal(done.target.id, f.rows.codex.id);
  assert.equal(f.launches.length, 1);
});

test("a delayed native creation receipt can bind on explicit recovery without another write", async t => {
  const f = fixture(t);
  const args = newWork();
  let writes = 0;
  f.onLaunch = job => f.creator(job);
  f.adapters.createSession = async input => {
    if (!input.recoverOnly) {
      input.beforeWrite();
      writes++;
      throw Object.assign(new Error("Native receipt still pending"), { deliveryState: "unknown" });
    }
    assert.equal(input.prompt, args.prompt);
    input.onPrepared(f.rows.codex, { turn: input.requestId });
    return { status: "running", adapterReceipt: { turn: input.requestId } };
  };
  const first = await f.router.send(args);
  assert.equal(first.status, "uncertain");
  assert.equal(first.resumeRequired, true);
  assert.equal((await f.router.read(args)).resumeRequired, true);
  assert.equal(f.launches.length, 1);
  await assert.rejects(f.router.send({ ...args, prompt: "changed" }), { code: "FLEET_SESSION_OWNER" });
  const recovered = await f.router.send(args);
  assert.equal(recovered.target.id, f.rows.codex.id);
  assert.equal((await f.router.read(args)).status, "completed");
  assert.equal(f.remoteStore.creation(args.requestId).route.prompt, undefined);
  assert.equal(writes, 1);
  assert.equal(f.launches.length, 2);
});

test("exhausting native receipt lookups closes the uncertain creation without replay", async t => {
  const f = fixture(t);
  const args = newWork();
  let writes = 0;
  f.onLaunch = job => f.creator(job);
  f.adapters.createSession = async input => {
    if (!input.recoverOnly) { input.beforeWrite(); writes++; }
    throw Object.assign(new Error("No response from native relay"), { deliveryState: "unknown" });
  };
  for (let i = 0; i < 2; i++) assert.equal((await f.router.send(args)).resumeRequired, true);
  const last = await f.router.send(args);
  assert.equal(last.status, "uncertain");
  assert.equal(last.final, true);
  assert.equal(last.resumeRequired, undefined);
  assert.deepEqual(await f.router.send(args), last);
  assert.equal(f.launches.length, 3);
  assert.equal(writes, 1);
  assert.ok(f.remoteStore.creation(args.requestId).closedAt);
  assert.equal(f.remoteStore.creation(args.requestId).route.prompt, undefined);
});

test("a stopped creator resumes the same request and a bound session is never created twice", async t => {
  const f = fixture(t);
  const created = creating(f);
  const args = newWork();
  await f.router.send(args);
  f.remoteStore.db.prepare("UPDATE creators SET beat=1").run();
  const interrupted = await f.router.read(args);
  assert.equal(interrupted.status, "uncertain");
  assert.match(interrupted.output, /same requestId/);
  assert.equal(f.launches.length, 1);
  assert.equal((await f.router.send(args)).status, "running");
  assert.equal(f.launches.length, 2);
  assert.equal(f.launches[1].requestId, args.requestId);
  await f.creator(f.launches[0]);
  assert.equal(created.length, 0);
  f.afterBind = () => { throw Error("process stopped after binding"); };
  await f.creator(f.launches[1]);
  assert.equal(created.length, 1);
  const done = await f.router.read(args);
  assert.equal(done.status, "completed");
  assert.equal(f.launches.length, 2);
  const lost = newWork();
  await f.router.send(lost);
  for (let attempt = 0; attempt < 3; attempt += 1) {
    f.remoteStore.db.prepare("UPDATE creators SET beat=1").run();
    await f.router.send(lost);
  }
  assert.equal(f.launches.length, 5);
  assert.match((await f.router.read(lost)).output, /signed in to the desktop/);
});

test("a creation blocked before delivery fails with its cause and cannot be replayed", async t => {
  const f = fixture(t);
  f.adapters.createSession = async () => { throw Object.assign(new Error("Codex Desktop has no single saved local project (signed_out)."), { deliveryState: "not_sent" }); };
  f.onLaunch = job => f.creator(job);
  const args = newWork();
  const sent = await f.router.send(args);
  assert.equal(sent.status, "failed");
  assert.match(sent.output, /signed_out.*not delivered/);
  assert.equal((await f.router.send(args)).status, "failed");
  assert.equal(f.launches.length, 1);
  f.onLaunch = () => { throw Error("no desktop"); };
  assert.equal((await f.router.send(newWork())).status, "failed");
});

test("a resumed creation that fails stays uncertain, because the first attempt may have reached Codex", async t => {
  const f = fixture(t);
  creating(f);
  const args = newWork();
  await f.router.send(args);
  f.remoteStore.db.prepare("UPDATE creators SET beat=1").run();
  await f.router.send(args);
  f.adapters.createSession = async () => { throw new Error("relay timeout"); };
  await f.creator(f.launches[1]);
  const result = await f.router.read(args);
  assert.equal(result.status, "uncertain");
  assert.doesNotMatch(result.output, /not delivered/);
});

test("a failed replacement launcher does not claim that nothing reached Codex", async t => {
  const f = fixture(t);
  const args = newWork();
  await f.router.send(args);
  f.remoteStore.db.prepare("UPDATE creators SET beat=1").run();
  f.onLaunch = () => { throw new Error("replacement failed"); };
  const result = await f.router.send(args);
  assert.equal(f.launches.length, 2);
  assert.equal(result.status, "uncertain");
  assert.doesNotMatch(result.output, /not delivered|nothing was sent/i);
  assert.equal((await f.router.read(args)).status, "uncertain");
  assert.equal(f.launches.length, 2);
});

test("an expired lease after a native write permits receipt lookup only", async t => {
  const f = fixture(t);
  const args = newWork();
  await f.router.send(args);
  const original = f.launches[0];
  const store = f.remoteStore;
  store.markCreationAttempt(original.requestId, original.token);
  store.db.prepare("UPDATE creators SET beat=1").run();
  await f.router.send(args);
  const replacement = f.launches[1];
  assert.ok(replacement);
  assert.throws(() => store.markCreationAttempt(args.requestId, replacement.token), { code: "FLEET_SESSION_BUSY" });
  assert.throws(() => store.bindCreation(args.requestId, f.rows.codex, {}, original.token), { code: "FLEET_SESSION_BUSY" });
  let recoverOnly;
  f.adapters.createSession = async input => {
    recoverOnly = input.recoverOnly;
    throw new Error("No native receipt");
  };
  await f.creator(replacement);
  assert.equal(recoverOnly, true);
  assert.equal((await f.router.read(args)).status, "uncertain");
  assert.equal((await f.router.send(args)).status, "uncertain");
  assert.equal(f.launches.length, 2);
});

test("an expired creator cannot overwrite, bind or clear the replacement's request", async t => {
  const f = fixture(t);
  const args = newWork();
  await f.router.send(args);
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  f.adapters.createSession = async input => {
    entered.resolve();
    await release.promise;
    input.check();
  };
  const first = f.creator(f.launches[0]);
  await entered.promise;
  f.remoteStore.db.prepare("UPDATE creators SET beat=1").run();
  await f.router.send(args);
  release.resolve();
  await first;
  const row = f.remoteStore.creation(args.requestId);
  assert.equal(row.state, "reserved");
  assert.equal(row.route.prompt, args.prompt);
  assert.equal(f.remoteStore.creatorActive(args.requestId), true);
  const made = creating(f);
  await f.creator(f.launches[1]);
  assert.equal(made.length, 1);
  assert.equal((await f.router.read(args)).status, "completed");
});

test("a request finishing behind a thousand newer receipts retains its reply and cannot be replayed after pruning", async t => {
  const f = fixture(t);
  const args = newWork("codex", { sessionId: f.rows.codex.id });
  await f.router.send(args);
  for (const store of [f.sourceStore, f.remoteStore]) {
    store.db.exec("BEGIN");
    try {
      for (let i = 0; i < 1001; ++i) {
        const id = randomUUID();
        store.reserve(id, "other", "digest", {});
        store.update(id, "completed", { output: "other" });
      }
    } finally { store.db.exec("COMMIT"); }
  }
  const done = await f.router.read(args);
  assert.equal(done.status, "completed");
  assert.equal(done.output, "receipt " + args.requestId);
  assert.deepEqual(await f.router.send(args), done);
  f.sourceStore.prune(0);
  f.remoteStore.prune(0);
  await assert.rejects(f.router.send(args), { code: "FLEET_SESSION_EXPIRED", deliveryState: "unknown", sent: null });
  assert.equal(f.sends.length, 1);
});

test("a missing acknowledged receipt is never permission to replay an existing or new session", async t => {
  for (const create of [false, true]) {
    const f = fixture(t);
    const args = newWork("codex", create ? {} : { sessionId: f.rows.codex.id });
    assert.equal((await f.router.send(args)).status, "running");
    f.peer = async (host, frame) => {
      if (frame.action === "read") throw Object.assign(new Error("lost"), { code: "FLEET_SESSION_MISSING" });
      return f.receive(host, frame);
    };
    const start = f.frames.length;
    for (let i = 0; i < 2; i++) assert.equal((await f.router.send(args)).status, "uncertain");
    assert.deepEqual(f.frames.slice(start).map(frame => frame.action), ["read", "read"]);
    assert.equal(f.sends.length + f.launches.length, 1);
  }
});

test("a UUID changed only in case reads the same source and native receipts", async t => {
  const f = fixture(t);
  const args = newWork("claude", { sessionId: f.rows.claude.id, requestId: randomUUID().toUpperCase() });
  await f.router.send(args);
  const lower = args.requestId.toLowerCase();
  assert.equal(f.sends[0][2], lower);
  assert.equal((await f.router.read({ ...args, requestId: lower })).status, "completed");
  assert.equal((await f.router.send(args)).requestId, args.requestId);
  const frame = f.frames.find(frame => frame.action === "send");
  assert.equal((await f.receive(f.settings.hosts[0], { ...frame, requestId: args.requestId })).status, "completed");
  assert.equal(f.sends.length, 1);
  await assert.rejects(f.router.send({ ...args, requestId: lower, prompt: "changed" }), { code: "FLEET_SESSION_OWNER" });
});

test("legacy mixed-case IDs retain their native spelling and collisions fail closed", async t => {
  const f = fixture(t);
  const args = newWork("claude", { sessionId: f.rows.claude.id });
  await f.router.send(args);
  const upper = args.requestId.toUpperCase();
  for (const store of [f.sourceStore, f.remoteStore]) {
    store.db.prepare("UPDATE deliveries SET id=?,result=replace(result,?,?) WHERE id=?").run(upper, args.requestId, upper, args.requestId);
  }
  f.peer = async (host, frame) => ({ ...await f.receive(host, frame), requestId: frame.requestId.toLowerCase() });
  assert.equal((await f.router.read(args)).output, "receipt " + upper);
  assert.equal(f.frames.at(-1).requestId, upper);
  f.sourceStore.db.prepare("INSERT INTO deliveries(id,owner,digest,route,state) SELECT ?,owner,digest,route,'reserved' FROM deliveries WHERE id=?").run(args.requestId, upper);
  assert.throws(() => f.sourceStore.update(upper, "running", {}), { code: "FLEET_SESSION_COLLISION" });
  await assert.rejects(f.router.send(args), { code: "FLEET_SESSION_COLLISION", deliveryState: "unknown", sent: null });
  assert.equal(f.sends.length, 1);
});

test("an existing inbox upgrade preserves active slots, terminal outcomes and legacy creator IDs", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fleet-upgrade-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  privateRelayDirectory(dir);
  const file = path.join(dir, "inbox.db");
  fs.closeSync(fs.openSync(file, "wx", 0o600));
  const db = new DatabaseSync(file);
  const running = randomUUID().toUpperCase(), final = randomUUID(), creation = randomUUID().toUpperCase(), token = randomUUID();
  const row = target("codex");
  try {
    db.exec("CREATE TABLE deliveries (id TEXT PRIMARY KEY, owner TEXT NOT NULL, digest TEXT NOT NULL, route TEXT NOT NULL, destination TEXT, state TEXT NOT NULL, result TEXT); CREATE TABLE creators (id TEXT PRIMARY KEY, token TEXT, beat INTEGER NOT NULL, attempts INTEGER NOT NULL)");
    const insert = db.prepare("INSERT INTO deliveries VALUES(?,'owner','digest',?,?,?,?)");
    insert.run(running, JSON.stringify({ target: row }), hash([cwd, row]), "running", null);
    insert.run(final, "{}", hash([cwd, "other"]), "uncertain", JSON.stringify({ final: true, output: "original" }));
    insert.run(creation, JSON.stringify({ create: { agent: "codex" }, prompt: "original" }), null, "reserved", null);
    db.prepare("INSERT INTO creators VALUES(?,?,?,1)").run(creation, token, Date.now());
  } finally { db.close(); }
  const store = new SessionReceipts("receiver", dir);
  try {
    assert.equal(store.get(running.toLowerCase(), "owner").id, running);
    assert.equal(store.creation(creation.toLowerCase()).id, creation);
    assert.equal(store.creatorActive(creation.toLowerCase()), true);
    assert.equal(store.beat(creation.toLowerCase(), token), true);
    store.releaseCreation(creation.toLowerCase(), token);
    assert.equal(store.creatorActive(creation), false);
    assert.deepEqual([...store.occupied()], [targetSlot(cwd, row)]);
    assert.equal(store.update(final, "running", {}), false);
    assert.equal(store.get(final, "owner").result.output, "original");
    assert.throws(() => store.reserve(randomUUID(), "owner", "digest", { target: row }, targetSlot(cwd, row)), { code: "FLEET_SESSION_BUSY" });
  } finally { store.close(); }
});

test("session slots lock the native target across worktree mappings and legacy destination keys", async t => {
  const f = fixture(t);
  const target = f.rows.claude;
  const linked = path.join(cwd, "linked");
  const options = { ...scoped, authorize: value => value, adapters: f.adapters, receipts: () => Object.assign(Object.create(f.remoteStore), { close() {} }) };
  const request = location => ({ version: 1, nonce: randomUUID(), cwd: location, repository: origin, sender: source("codex"),
    action: "send", requestId: randomUUID(), target, prompt: "same native target" });
  const results = await Promise.allSettled([cwd, linked].map(location => handleFleetSessionRequest(request(location), options)));
  assert.equal(results.filter(row => row.status === "fulfilled").length, 1);
  assert.equal(results.find(row => row.status === "rejected").reason.code, "FLEET_SESSION_BUSY");
  assert.equal(targetSlot(cwd, target), targetSlot(linked, target));
  f.remoteStore.db.prepare("UPDATE deliveries SET destination=?").run(hash([cwd, target]));
  await assert.rejects(handleFleetSessionRequest(request(linked), options), { code: "FLEET_SESSION_BUSY" });
  assert.equal(f.sends.length, 1);
});

test("a delayed running observation cannot replace a final uncertain outcome in either store", async t => {
  const f = fixture(t);
  const args = newWork("antigravity", { sessionId: f.rows.antigravity.id });
  const first = Promise.withResolvers();
  const last = Promise.withResolvers();
  await f.router.send(args);
  let observations = 0;
  f.adapters.readSessionReply = async () => {
    if (observations++ === 0) {
      first.resolve();
      await last.promise;
      return { status: "running" };
    }
    return { status: "uncertain", final: true, output: "Ambiguous native reply" };
  };
  const slow = f.router.read(args);
  await first.promise;
  const final = await f.router.read(args);
  last.resolve();
  assert.equal(final.final, true);
  assert.deepEqual(await slow, final);
  assert.equal(f.remoteStore.occupied().size, 0);
  const count = f.frames.length;
  assert.deepEqual(await f.router.send(args), final);
  assert.equal(f.frames.length, count);
  assert.equal(observations, 2);
});

test("cancelling during inspection prevents both a native send and a new creator", async t => {
  for (const create of [false, true]) {
    const f = fixture(t);
    const controller = new AbortController();
    const args = newWork("codex", { signal: controller.signal, ...create ? {} : { sessionId: f.rows.codex.id } });
    f.peer = async (host, frame) => {
      const result = await f.receive(host, frame);
      if (frame.action === "inspect") controller.abort();
      return result;
    };
    await assert.rejects(f.router.send(args), { code: "FLEET_SESSION_CANCELLED", deliveryState: "not_sent" });
    assert.equal(f.sends.length + f.launches.length, 0);
    assert.equal(f.sourceStore.db.prepare("SELECT COUNT(*) AS n FROM deliveries").get().n, 0);
  }
});

test("an oversized prompt is refused before any contact and a finished receipt drops its prompt", async t => {
  const f = fixture(t);
  await assert.rejects(f.router.send(newWork("codex", { prompt: "漢".repeat(30000) })), error => error.code === "FLEET_SESSION_INPUT" && /Nothing was sent/.test(error.message));
  assert.equal(f.checks.length, 0);
  const store = f.remoteStore;
  const id = randomUUID();
  store.reserve(id, "owner", "digest", { target: {} });
  store.update(id, "completed", { output: "done", adapterReceipt: { threadId: "t", prompt: "private" } });
  assert.deepEqual(store.get(id, "owner").result, { output: "done", adapterReceipt: { threadId: "t" } });
  store.prune(0);
  assert.equal(store.get(id, "owner"), null);
});

test("related work continues its session until it is too long, and that choice survives retries", async t => {
  const f = fixture(t);
  const created = creating(f);
  f.onLaunch = job => f.creator(job);
  let length = { status: "within_limit" };
  f.adapters.sessionLength = () => length;
  const related = () => newWork("codex", { sessionId: f.rows.codex.id });
  const first = related();
  const sent = await f.router.send(first);
  assert.equal(sent.target.id, f.rows.codex.id);
  assert.equal(sent.sessionLength, "within_limit");
  length = { status: "too_long" };
  assert.equal((await f.router.send(first)).target.id, f.rows.codex.id);
  f.rows.codex.status = "running";
  await assert.rejects(f.router.send(related()), { code: "FLEET_SESSION_LENGTH" });
  f.rows.codex.status = "idle";
  assert.equal(created.length, 0);
  const next = related();
  const moved = await f.router.send(next);
  assert.equal(moved.newSession, true);
  assert.equal(moved.previousSessionId, f.rows.codex.id);
  assert.equal(moved.newSessionReason, "previous_session_too_long");
  assert.equal(created[0].previous.id, f.rows.codex.id);
  await assert.rejects(f.router.send(newWork("claude", { sessionId: f.rows.claude.id })), { code: "FLEET_SESSION_LENGTH" });
  length = { status: "within_limit" };
  assert.equal((await f.router.send(next)).target.id, created[0].made.id);
  assert.equal(f.sends.length, 1);
  await assert.rejects(f.router.send(newWork("codex", { sessionId: randomUUID() })), { code: "FLEET_SESSION_UNAVAILABLE" });
  assert.equal(created.length, 1);
});

test("an older receiver is asked to update before anything is created", async t => {
  const f = fixture(t);
  f.peer = async () => ({ targets: [f.rows.claude], requiresMinFreeBytes: false });
  await assert.rejects(f.router.send(newWork()), error => error.code === "FLEET_SESSION_VERSION" && /mac.*2\.9\.0.*Nothing was created/.test(error.message));
  assert.deepEqual(f.frames.map(frame => frame.action), ["inspect"]);
});

test("the Windows creator runs in the signed-in desktop session with fixed arguments", () => {
  const requestId = randomUUID(), token = randomUUID();
  const script = windowsCreatorScript(requestId, token, { node: "C:\\Program Files\\nodejs\\node.exe", script: "C:\\it's here\\worker-relay.mjs" });
  assert.match(script, /-LogonType Interactive -RunLevel Limited/);
  assert.match(script, /it''s here/);
  assert.ok(script.includes(`fleet-session-create --request-id ${requestId} --token ${token}`));
  assert.throws(() => windowsCreatorScript("x; calc", token));
});
