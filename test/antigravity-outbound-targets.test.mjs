import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createAntigravityOutboundTargets } from "../src/antigravity-outbound-targets.mjs";

function fixture(t) {
  const cwd = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "antigravity-outbound-")));
  const other = path.join(cwd, "other");
  fs.mkdirSync(other);
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const id = crypto.randomUUID();
  const sender = { provider: "antigravity", id, conversationId: id, cwd, mode: "prompting", permissionFingerprint: "f".repeat(64) };
  const accounts = { codex: { status: "verified", fingerprint: "a".repeat(64) }, claude: { status: "verified", fingerprint: "b".repeat(64) } };
  const project = { projectId: "fixture-project", projectKind: "local", hostId: "local", path: cwd };
  const thread = { id: crypto.randomUUID(), kind: "codex", hostId: "local", projectId: project.projectId, cwd, title: "Fixture Codex" };
  const session = { sessionId: crypto.randomUUID(), pid: 901, processStart: "fixture-start", socket: "fixture-socket", alive: true, entrypoint: "claude-desktop", cwd };
  const desktop = { status: "matched", taskId: crypto.randomUUID(), title: "Fixture Claude", cwd, accountFingerprint: accounts.claude.fingerprint, permissionClass: "prompting", permissionMode: "default" };
  const inbound = { value: null, source: null };
  const state = { projects: [project], threads: [thread], sessions: [session], readThread: null, beforeNative: null, afterNative: null, beforePeer: null, accountChanged: false, peerCalls: [], nativeCalls: [], peerStarted: 0, peerSettings: null, stopped: false };
  const peerMessages = new Map();
  const peer = {
    async start() { state.peerStarted++; },
    async sendAndWait(socket, text, options) {
      await state.beforePeer?.();
      await options.beforeSend();
      state.peerCalls.push({ socket, text, options });
      peerMessages.set("fixture-message", { targetSocket: socket, sentAt: 1, reply: { text: "fixture reply", inReplyTo: "fixture-message" } });
      if (state.peerError) throw state.peerError;
      await state.afterPeer?.();
      return { msgId: "fixture-message" };
    },
    readDelivery(msgId) { return { msgId, status: "reply_received", reply: "fixture reply" }; },
    reloadReason() { return state.peerBusy ?? null; },
    async quiesce() { if (state.peerBusy) throw new Error(state.peerBusy); state.quiesced = true; },
    exportReloadState() { return { name: "fixture-peer", messageSequence: 0, inbox: [], sentMessages: [...peerMessages], deliveryReceipts: [] }; },
    restoreReloadState(value) { state.restoredPeer = structuredClone(value); for (const [id, record] of value.sentMessages) peerMessages.set(id, record); },
    async resume() { state.resumed = true; },
    stop() { state.stopped = true; },
    closed: Promise.resolve(),
  };
  const backend = createAntigravityOutboundTargets({
    env: {},
    readAccounts: () => accounts,
    assertAccounts(identity) {
      assert.equal(identity.codex, accounts.codex.fingerprint);
      if (Object.hasOwn(identity, "claude")) assert.equal(identity.claude, accounts.claude.fingerprint);
      if (state.accountChanged) throw new Error("Account changed");
    },
    listSessions: () => { state.onListSessions?.(); return state.sessions; },
    listTasks: () => state.tasks ?? [],
    openTask: async () => assert.fail("must not open an app or chat to load a relay"),
    readContext: () => desktop,
    readInbound: () => inbound,
    assertProcess(candidate) { assert.equal(candidate.processStart, "fixture-start"); },
    peerFactory(settings) { state.peerSettings = settings; return peer; },
    relay: {
      async requestDesktop(name, args, options) {
        if (name === "send_message_to_thread") await state.beforeNative?.();
        await options.beforeSend();
        state.nativeCalls.push({ name, args, options });
        let result;
        if (name === "list_projects") result = { projects: state.projects };
        else if (name === "list_threads") result = { threads: state.threads, pinnedThreads: [] };
        else if (name === "read_thread") {
          const record = state.threads.find((row) => row.id === args.threadId);
          const native = record ? { ...record, status: { type: "idle", activeFlags: [] } } : null;
          if (native) delete native.projectId;
          result = { thread: state.readThread ? state.readThread(native) : native, turns: [{ text: "fixture turn" }] };
        }
        else if (name === "send_message_to_thread") { result = { success: true }; await state.afterNative?.(); }
        else assert.fail(`Unexpected operation ${name}`);
        return { result };
      },
    },
  });
  t.after(() => backend.close());
  const beforeSend = async () => sender;
  const codexSend = (overrides = {}) => backend.send({ target: "codex", threadId: thread.id, cwd, prompt: "Fixture work", sender, beforeSend, ...overrides });
  const claudeSend = (overrides = {}) => backend.send({ target: "claude", sessionId: session.sessionId, taskId: desktop.taskId, cwd, prompt: "Fixture work", sender, beforeSend, ...overrides });
  return { cwd, other, sender, accounts, project, thread, session, desktop, inbound, state, backend, beforeSend, codexSend, claudeSend };
}

test("Codex list and read use current-account native saved-project metadata", async (t) => {
  const f = fixture(t);
  const listed = await f.backend.list({ target: "codex", sender: f.sender, beforeSend: f.beforeSend });
  assert.equal(listed.length, 1);
  assert.equal(listed[0].threadId, f.thread.id);
  const read = await f.backend.read({ target: "codex", threadId: f.thread.id, cwd: f.cwd, sender: f.sender });
  assert.equal(read.result.turns[0].text, "fixture turn");
  assert.equal(read.result.thread.projectId, undefined);
  assert.deepEqual(read.result.thread.status, { type: "idle", activeFlags: [] });
  for (const call of f.state.nativeCalls) assert.deepEqual(call.options.accountContext, { codex: "a".repeat(64) });
  assert.equal(f.state.nativeCalls.some((call) => call.name === "send_message_to_thread"), false);
});

test("Codex native read omissions require matching inventory and reject contradictory metadata", async (t) => {
  for (const mutate of [
    (f) => { f.state.readThread = (thread) => ({ ...thread, projectId: "another-project" }); },
    (f) => { f.state.readThread = (thread) => ({ ...thread, cwd: f.other }); },
    (f) => { f.state.readThread = (thread) => ({ ...thread, hostId: "remote" }); },
    (f) => { f.state.threads = []; },
  ]) {
    const f = fixture(t);
    mutate(f);
    await assert.rejects(f.codexSend());
    assert.equal(f.state.nativeCalls.some((call) => call.name === "send_message_to_thread"), false);
  }
});

test("Codex sends only to the exact existing task and retains native settings", async (t) => {
  const f = fixture(t);
  const receipt = await f.codexSend();
  assert.equal(receipt.status, "accepted");
  assert.equal(receipt.completed, false);
  assert.deepEqual(receipt.accountContext, { codex: f.accounts.codex.fingerprint });
  const sends = f.state.nativeCalls.filter((call) => call.name === "send_message_to_thread");
  assert.equal(sends.length, 1);
  assert.deepEqual(Object.keys(sends[0].args).sort(), ["prompt", "threadId"]);
  assert.match(sends[0].args.prompt, /Agent handoff from Antigravity conversation/);
  assert.equal(f.state.nativeCalls.some((call) => call.name === "create_thread"), false);
});

test("Codex rejects mismatched project, missing assignment, remote task and ambiguous saved projects", async (t) => {
  for (const mutate of [
    (f) => { f.thread.cwd = f.other; },
    (f) => { delete f.thread.projectId; },
    (f) => { f.thread.hostId = "remote"; },
    (f) => { f.state.projects.push({ ...f.project, projectId: "duplicate" }); },
  ]) {
    const f = fixture(t);
    mutate(f);
    await assert.rejects(f.codexSend());
    assert.equal(f.state.nativeCalls.some((call) => call.name === "send_message_to_thread"), false);
  }
});

test("native final preflight detects moved Codex tasks and changed accounts", async (t) => {
  for (const mutate of [(f) => { f.thread.cwd = f.other; }, (f) => { f.state.accountChanged = true; }]) {
    const f = fixture(t);
    f.state.beforeNative = () => mutate(f);
    await assert.rejects(f.codexSend());
    assert.equal(f.state.nativeCalls.some((call) => call.name === "send_message_to_thread"), false);
  }
});

test("post-send account change leaves Codex delivery unknown", async (t) => {
  const f = fixture(t);
  f.state.afterNative = () => { f.state.accountChanged = true; };
  await assert.rejects(f.codexSend(), { deliveryState: "unknown", accountContext: { codex: f.accounts.codex.fingerprint } });
  assert.equal(f.state.nativeCalls.filter((call) => call.name === "send_message_to_thread").length, 1);
});

test("Codex targets work without a signed-in Claude Desktop account (issue #226)", async (t) => {
  const f = fixture(t);
  f.accounts.claude = { status: "unavailable", fingerprint: null, reason: "Claude Desktop account state is unavailable" };
  const listed = await f.backend.list({ target: "codex", sender: f.sender, beforeSend: f.beforeSend });
  assert.equal(listed[0].threadId, f.thread.id);
  const read = await f.backend.read({ target: "codex", threadId: f.thread.id, cwd: f.cwd, sender: f.sender });
  assert.equal(read.result.turns[0].text, "fixture turn");
  const receipt = await f.codexSend();
  assert.equal(receipt.status, "accepted");
  assert.deepEqual(receipt.accountContext, { codex: f.accounts.codex.fingerprint });
  await assert.rejects(f.backend.list({ target: "claude", sender: f.sender }), (error) => error.preflight?.code === "BRIDGE_ACCOUNT_UNVERIFIED" && /Claude account is unavailable/.test(error.message));
});

test("Codex targets still require a verified Codex account", async (t) => {
  const f = fixture(t);
  f.accounts.codex = { status: "unavailable", fingerprint: null, reason: "Codex signed out" };
  await assert.rejects(f.backend.list({ target: "codex", sender: f.sender }), (error) => error.preflight?.code === "BRIDGE_ACCOUNT_UNVERIFIED" && /Codex account is unavailable/.test(error.message));
  assert.equal(f.state.nativeCalls.length, 0);
});

test("Claude list and read expose only exact native Desktop metadata", async (t) => {
  const f = fixture(t);
  const listed = await f.backend.list({ target: "claude", sender: f.sender });
  assert.equal(listed[0].sessionId, f.session.sessionId);
  assert.equal(listed[0].taskId, f.desktop.taskId);
  const read = await f.backend.read({ target: "claude", sessionId: f.session.sessionId, taskId: f.desktop.taskId, sender: f.sender });
  assert.equal(read.title, "Fixture Claude");
  assert.equal(read.socket, undefined);
  assert.equal(read.transcript, undefined);
  assert.equal(f.state.peerStarted, 0);
});

test("Claude uses Antigravity peer identity, native sender mode and no Codex reply forwarding", async (t) => {
  const f = fixture(t);
  const receipt = await f.claudeSend();
  assert.equal(receipt.status, "sent_unconfirmed");
  assert.equal(receipt.msgId, "fixture-message");
  assert.deepEqual(receipt.accountContext, { codex: f.accounts.codex.fingerprint, claude: f.accounts.claude.fingerprint });
  assert.match(f.state.peerSettings.name, /^antigravity-/);
  const call = f.state.peerCalls[0];
  assert.equal(call.options.permissionMode, "prompting");
  assert.equal(call.options.replyThreadId, undefined);
  assert.equal(call.options.timeoutMs, 0);
  assert.equal(call.options.transcriptSession.sessionId, f.session.sessionId);
  const read = await f.backend.read({ target: "claude", msgId: receipt.msgId, sender: f.sender });
  assert.equal(read.reply, "fixture reply");
});

function dormantTask(f) {
  f.desktop.taskId = `local_${crypto.randomUUID()}`;
  const task = { taskId: f.desktop.taskId, fileTaskId: f.desktop.taskId, cliSessionId: f.session.sessionId, cwd: f.cwd, title: "Saved Claude task", isArchived: false };
  f.state.tasks = [task];
  f.state.sessions = [];
  return task;
}

test("dormant Claude discovery and reads do not start the app or send work", async (t) => {
  const f = fixture(t);
  dormantTask(f);
  const rows = await f.backend.list({ target: "claude", sender: f.sender });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].status, "dormant");
  assert.equal(rows[0].recoverable, false);
  assert.equal(rows[0].code, "CLAUDE_SESSION_NOT_READY");
  const read = await f.backend.read({ target: "claude", sessionId: f.session.sessionId, taskId: f.desktop.taskId, sender: f.sender });
  assert.equal(read.status, "dormant");
  assert.equal(f.state.opened, undefined);
  assert.equal(f.state.peerCalls.length, 0);
});

test("Claude delivery rediscovers an endpoint that became available without opening a task", async (t) => {
  const f = fixture(t);
  const task = dormantTask(f);
  const resumed = { ...f.session, sessionId: crypto.randomUUID(), pid: 902, socket: "resumed-socket" };
  let inspections = 0;
  f.state.onListSessions = () => { if (++inspections === 3) f.state.sessions = [resumed]; };
  const receipt = await f.claudeSend();
  assert.equal(f.state.opened, undefined);
  assert.equal(receipt.sessionId, resumed.sessionId);
  assert.equal(f.state.peerCalls.length, 1);
  assert.equal(f.state.peerCalls[0].socket, resumed.socket);
  assert.equal(f.state.peerCalls[0].options.transcriptSession.sessionId, resumed.sessionId);
});

test("dormant recovery rejects stale identity, archived, foreign and duplicate tasks before opening", async (t) => {
  for (const mutate of [
    (f, task) => { task.cliSessionId = crypto.randomUUID(); },
    (f, task) => { task.isArchived = true; },
    (f, task) => { task.cwd = f.other; },
    (f, task) => { f.state.tasks.push({ ...task }); },
    (f) => { f.state.accountChanged = true; },
  ]) {
    const f = fixture(t);
    const task = dormantTask(f);
    mutate(f, task);
    await assert.rejects(f.claudeSend());
    assert.equal(f.state.opened, undefined);
    assert.equal(f.state.peerCalls.length, 0);
  }
});

test("silent endpoint rediscovery preserves native permission and account checks", async (t) => {
  for (const mutate of [
    (f) => { f.inbound.value = "hold"; },
    (f) => { f.desktop.permissionClass = "bypass"; },
    (f) => { f.state.accountChanged = true; },
    (f) => { f.state.tasks[0].isArchived = true; },
  ]) {
    const f = fixture(t);
    dormantTask(f);
    let inspections = 0;
    f.state.onListSessions = () => { if (++inspections === 3) { f.state.sessions = [f.session]; mutate(f); } };
    await assert.rejects(f.claudeSend());
    assert.equal(f.state.opened, undefined);
    assert.equal(f.state.peerCalls.length, 0);
  }
});

test("dormant recovery reports no delivery when the native session does not reconnect", async (t) => {
  const f = fixture(t);
  dormantTask(f);
  await assert.rejects(f.claudeSend(), { code: "CLAUDE_SESSION_NOT_READY", deliveryState: "not_sent" });
  assert.equal(f.state.peerCalls.length, 0);
  assert.equal(f.state.peerStarted, 0);
});

test("Claude blocks native inbound hold/refuse and cross-class delivery without changing policy", async (t) => {
  for (const mutate of [
    (f) => { f.inbound.value = "hold"; },
    (f) => { f.inbound.value = "refuse"; },
    (f) => { f.desktop.permissionClass = "bypass"; },
  ]) {
    const f = fixture(t);
    mutate(f);
    await assert.rejects(f.claudeSend());
    assert.equal(f.state.peerStarted, 0);
    assert.equal(f.state.peerCalls.length, 0);
  }
});

test("Claude rejects CLI sessions, wrong task IDs, foreign accounts and duplicate sessions", async (t) => {
  for (const mutate of [
    (f) => { f.session.entrypoint = "cli"; },
    (f) => { f.desktop.accountFingerprint = "c".repeat(64); },
    (f) => { f.state.sessions.push({ ...f.session }); },
  ]) {
    const f = fixture(t);
    mutate(f);
    await assert.rejects(f.claudeSend());
    assert.equal(f.state.peerCalls.length, 0);
  }
  const f = fixture(t);
  await assert.rejects(f.claudeSend({ taskId: "wrong-task" }));
  assert.equal(f.state.peerCalls.length, 0);
});

test("Claude final preflight checks process, socket, sender permission and inbound changes", async (t) => {
  for (const mutate of [
    (f) => { f.state.sessions = [{ ...f.session, socket: "new-socket" }]; },
    (f) => { f.state.sessions = [{ ...f.session, processStart: "new-process" }]; },
    (f) => { f.sender.permissionFingerprint = "changed"; },
    (f) => { f.inbound.value = "hold"; },
  ]) {
    const f = fixture(t);
    f.state.beforePeer = () => mutate(f);
    await assert.rejects(f.claudeSend());
    assert.equal(f.state.peerCalls.length, 0);
  }
});

test("outbound mutations require live sender revalidation and exact caller directory", async (t) => {
  const f = fixture(t);
  await assert.rejects(f.codexSend({ beforeSend: undefined }), /revalidation/);
  await assert.rejects(f.claudeSend({ cwd: f.other }), /must match/);
  await assert.rejects(f.codexSend({ sender: { ...f.sender, provider: "claude" } }), /Verified Antigravity/);
  await assert.rejects(f.codexSend({ sender: { ...f.sender, mode: "default" } }), /permission evidence/);
  assert.equal(f.state.nativeCalls.length, 0);
  assert.equal(f.state.peerCalls.length, 0);
});

test("Claude receipts cannot leak into another Antigravity conversation", async (t) => {
  const f = fixture(t);
  await f.claudeSend();
  const id = crypto.randomUUID();
  await assert.rejects(f.backend.read({ target: "claude", msgId: "fixture-message", sender: { ...f.sender, id, conversationId: id } }), (error) => {
    assert.match(error.message, /does not belong/);
    assert.notEqual(error.code, "ANTIGRAVITY_NATIVE_RECEIPT_UNAVAILABLE");
    return true;
  });
  await f.backend.close();
  assert.equal(f.state.stopped, true);
  await assert.rejects(f.backend.list({ target: "claude", sender: f.sender }), /closed/);
});

test("only missing native receipts allow the persisted receipt fallback", async (t) => {
  const f = fixture(t);
  await assert.rejects(f.backend.read({ target: "claude", msgId: "missing-message", sender: f.sender }), { code: "ANTIGRAVITY_NATIVE_RECEIPT_UNAVAILABLE" });
  await f.claudeSend();
  f.state.accountChanged = true;
  for (const msgId of ["fixture-message", "missing-message"]) {
    await assert.rejects(f.backend.read({ target: "claude", msgId, sender: f.sender }), (error) => {
      assert.match(error.message, /Account changed/);
      assert.notEqual(error.code, "ANTIGRAVITY_NATIVE_RECEIPT_UNAVAILABLE");
      return true;
    });
  }
});

test("uncertain Claude delivery retains original account binding and native message ID", async (t) => {
  for (const mutate of [
    (f) => { f.state.peerError = Object.assign(new Error("Native connection lost"), { deliveryUncertain: true, msgId: "fixture-message" }); },
    (f) => { f.state.afterPeer = () => { f.state.accountChanged = true; }; },
  ]) {
    const f = fixture(t);
    mutate(f);
    await assert.rejects(f.claudeSend(), {
      deliveryState: "unknown",
      msgId: "fixture-message",
      accountContext: { codex: f.accounts.codex.fingerprint, claude: f.accounts.claude.fingerprint },
    });
  }
});

test("a pending Claude receipt cannot be rebound to a different Antigravity sender", async (t) => {
  const f = fixture(t);
  await f.claudeSend();
  f.state.peerError = Object.assign(new Error("Earlier message awaits a reply"), { code: "PEER_REPLY_PENDING", sent: false, msgId: "fixture-message" });
  const id = crypto.randomUUID();
  const otherSender = { ...f.sender, id, conversationId: id };
  await assert.rejects(f.claudeSend({ sender: otherSender, beforeSend: async () => otherSender }), { code: "PEER_REPLY_PENDING", deliveryState: "not_sent" });
  const receipt = await f.backend.read({ target: "claude", msgId: "fixture-message", sender: f.sender });
  assert.equal(receipt.reply, "fixture reply");
  await assert.rejects(f.backend.read({ target: "claude", msgId: "fixture-message", sender: otherSender }), /does not belong/);
});

test("quiescent target reload preserves native receipts, sender scope and account binding without resending", async (t) => {
  const previous = fixture(t);
  await previous.claudeSend();
  previous.state.peerBusy = "An original Claude reply is pending";
  assert.match(previous.backend.reloadReason(), /pending/);
  await assert.rejects(previous.backend.quiesce(), /pending/);
  previous.state.peerBusy = null;
  await previous.backend.quiesce();
  await assert.rejects(previous.codexSend(), /quiesced/);
  const state = previous.backend.exportReloadState();
  assert.deepEqual(state.receipts[0][1].sender, previous.sender);
  assert.deepEqual(state.receipts[0][1].accountContext, { codex: previous.accounts.codex.fingerprint, claude: previous.accounts.claude.fingerprint });
  const next = fixture(t);
  next.backend.restoreReloadState(state);
  assert.equal(next.state.peerStarted, 0);
  assert.equal(next.state.resumed, undefined);
  await next.backend.activate();
  assert.equal(next.state.resumed, true);
  assert.deepEqual(next.state.restoredPeer, state.peer.state);
  const receipt = await next.backend.read({ target: "claude", msgId: "fixture-message", sender: previous.sender });
  assert.equal(receipt.reply, "fixture reply");
  const id = crypto.randomUUID();
  await assert.rejects(next.backend.read({ target: "claude", msgId: "fixture-message", sender: { ...previous.sender, id, conversationId: id } }), /does not belong/);
  next.state.accountChanged = true;
  await assert.rejects(next.backend.read({ target: "claude", msgId: "fixture-message", sender: previous.sender }), /Account changed/);
  assert.equal(next.state.peerCalls.length, 0);
  assert.equal(next.state.nativeCalls.length, 0);
  assert.equal(previous.state.peerCalls.length, 1);
  assert.throws(() => next.backend.restoreReloadState(state), /empty targets/);
  await previous.backend.activate();
  assert.equal(previous.state.resumed, true);
});

test("target reload rejects missing or mismatched receipt ownership before starting a peer", async (t) => {
  const previous = fixture(t);
  await previous.claudeSend();
  await previous.backend.quiesce();
  const exported = previous.backend.exportReloadState();
  for (const mutate of [
    (state) => { state.receipts[0][1].sender.provider = "claude"; },
    (state) => { state.receipts[0][1].cwd = previous.other; },
    (state) => { state.receipts[0][1].accountContext = {}; },
    (state) => { state.receipts.push(state.receipts[0]); },
    (state) => { state.peer = null; },
    (state) => { state.peer.state.sentMessages[0][0] = "foreign"; },
  ]) {
    const next = fixture(t);
    const state = structuredClone(exported);
    mutate(state);
    assert.throws(() => next.backend.restoreReloadState(state));
    assert.equal(next.state.peerStarted, 0);
    assert.equal(next.state.peerCalls.length, 0);
  }
});
