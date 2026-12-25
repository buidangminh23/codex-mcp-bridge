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
      if (state.assertAccounts) return state.assertAccounts(identity);
      if (Object.hasOwn(identity, "codex")) assert.equal(identity.codex, accounts.codex.fingerprint);
      if (Object.hasOwn(identity, "claude")) assert.equal(identity.claude, accounts.claude.fingerprint);
      if (state.accountChanged) throw new Error("Account changed");
    },
    listSessions: () => { state.onListSessions?.(); return state.sessions; },
    listTasks: (account) => state.listTasks?.(account) ?? state.tasks ?? [],
    openTask: async () => assert.fail("must not open an app or chat to load a relay"),
    readContext: (session, account) => state.readContext ? state.readContext(session, account) : desktop,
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

test("list supports target all, searchTerm, status filters and partial provider availability", async (t) => {
  const f = fixture(t);
  f.thread.status = { type: "idle", activeFlags: [] };
  f.state.sessions[0].activity = "idle";
  const all = await f.backend.list({ target: "all", sender: f.sender, beforeSend: f.beforeSend });
  assert.equal(all.length, 2);
  assert.equal(all.some((r) => r.target === "codex" && r.conversationId === f.thread.id && r.ready === true), true);
  assert.equal(all.some((r) => r.target === "claude" && r.conversationId === f.session.sessionId && r.ready === true && r.compatible === true), true);
  const filtered = await f.backend.list({ target: "all", sender: f.sender, searchTerm: "Codex", status: "ready", limit: 1 });
  assert.equal(filtered.length, 1);
  assert.equal(filtered[0].target, "codex");
  f.accounts.claude = { status: "unavailable", fingerprint: null, reason: "signed out" };
  const codexOnly = await f.backend.list({ target: "all", sender: f.sender });
  assert.equal(codexOnly.partial, true);
  assert.equal(codexOnly.items.length, 1);
  assert.equal(codexOnly.items[0].target, "codex");
  assert.equal(codexOnly.unavailable[0].source, "claude");
  assert.equal(codexOnly.unavailable[0].code, "BRIDGE_ACCOUNT_UNVERIFIED");
});

test("Codex send binds watermark, observes correlated replies across reload, and supports create + turn inspection", async (t) => {
  const cwd = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "antigravity-codex-obs-")));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const id = crypto.randomUUID();
  const sender = { provider: "antigravity", id, conversationId: id, cwd, mode: "bypass", permissionFingerprint: "f".repeat(64) };
  const accounts = { codex: { status: "verified", fingerprint: "a".repeat(64) }, claude: { status: "verified", fingerprint: "b".repeat(64) } };
  const project = { projectId: "p1", projectKind: "local", hostId: "local", path: cwd };
  const threadId = crypto.randomUUID();
  const createdThreadId = crypto.randomUUID();
  const turnId = crypto.randomUUID();
  const createdTurnId = crypto.randomUUID();
  const threads = [{ id: threadId, kind: "codex", hostId: "local", projectId: "p1", cwd, title: "Existing", status: { type: "idle", activeFlags: [] } }];
  let creationReceiptStatus = "missing";
  const makeRelay = () => ({
    async requestDesktop(name, args, options) {
      await options.beforeSend();
      if (name === "list_projects") return { result: { projects: [project] } };
      if (name === "list_threads") return { result: { threads, pinnedThreads: [] } };
      if (name === "read_thread") {
        const found = threads.find((item) => item.id === args.threadId);
        return { executorThreadId: "exec-1", result: { thread: found, turns: [{ id: found?.id === createdThreadId ? createdTurnId : turnId }] } };
      }
      if (name === "send_message_to_thread") return { result: { success: true } };
      if (name === "get_creation_receipt") {
        return { executorThreadId: "exec-1", result: creationReceiptStatus === "missing" ? { status: "missing" } : { status: "completed", result: { threadId: createdThreadId, hostId: "local", status: "accepted" } } };
      }
      if (name === "create_thread") {
        creationReceiptStatus = "completed";
        threads.push({ id: createdThreadId, kind: "codex", hostId: "local", projectId: "p1", cwd, title: args.title, status: { type: "idle", activeFlags: [] } });
        return { result: { threadId: createdThreadId } };
      }
      throw new Error(`Unexpected ${name}`);
    },
  });
  const opts = {
    env: {},
    readAccounts: () => accounts,
    assertAccounts() {},
    listSessions: () => [],
    listTasks: () => [],
    captureWatermark: ({ threadId: tid }) => ({ status: "available", threadId: tid, size: 10, prefixSha256: "0".repeat(64) }),
    observeDispatch: (binding) => ({ status: "completed", threadId: binding.threadId, turnId, text: "Codex correlated answer", source: "codex_desktop_rollout", replySha256: "1".repeat(64), assistantItems: [{ id: "a1", text: "Codex correlated answer" }] }),
    observeCreation: (binding) => ({ status: "completed", threadId: binding.threadId, turnId: createdTurnId, text: "Codex created answer", source: "codex_desktop_rollout", replySha256: "2".repeat(64), assistantItems: [{ id: "a2", text: "Codex created answer" }] }),
    inspectTurn: ({ threadId: tid, turnId: trn }) => ({ status: "completed", threadId: tid, turnId: trn, text: "Specific turn text", assistantItems: [{ id: "a3", text: "Specific turn text" }] }),
    relay: makeRelay(),
  };
  const backend = createAntigravityOutboundTargets(opts);
  const reqId = crypto.randomUUID();
  const sent = await backend.send({ target: "codex", threadId, requestId: reqId, cwd, prompt: "Check", sender, beforeSend: async () => sender });
  assert.equal(sent.codexTracked, true);

  await backend.quiesce();
  const exported = backend.exportReloadState();
  const restored = createAntigravityOutboundTargets(opts);
  restored.restoreReloadState(exported);
  await restored.activate();
  t.after(() => restored.close());

  const reply = await restored.read({ target: "codex", threadId, requestId: reqId, cwd, sender });
  assert.equal(reply.status, "reply_received");
  assert.equal(reply.reply, "Codex correlated answer");

  const inspected = await restored.read({ target: "codex", threadId, turnId, cwd, sender });
  assert.equal(inspected.text, "Specific turn text");

  const createReqId = crypto.randomUUID();
  const created = await restored.create({ target: "codex", requestId: createReqId, cwd, prompt: "New work", name: "Created task", sender, beforeSend: async () => sender });
  assert.equal(created.threadId, createdThreadId);
  assert.equal(created.newTask, true);
  const createReply = await restored.read({ target: "codex", threadId: createdThreadId, requestId: createReqId, cwd, sender });
  assert.equal(createReply.status, "reply_received");
  assert.equal(createReply.reply, "Codex created answer");
});

test("durable Codex observations and Claude transcript recovery survive full process restart", async (t) => {
  const cwd = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "antigravity-crash-recover-")));
  const obsDir = path.join(cwd, "obs");
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const id = crypto.randomUUID();
  const sender = { provider: "antigravity", id, conversationId: id, cwd, mode: "bypass", permissionFingerprint: "f".repeat(64) };
  const accounts = { codex: { status: "verified", fingerprint: "a".repeat(64) }, claude: { status: "verified", fingerprint: "b".repeat(64) } };
  const project = { projectId: "p1", projectKind: "local", hostId: "local", path: cwd };
  const threadId = crypto.randomUUID();
  const turnId = crypto.randomUUID();
  const claudeSessionId = crypto.randomUUID();
  const claudeTaskId = `local_${crypto.randomUUID()}`;
  const msgId = crypto.randomUUID();
  const relay = {
    async requestDesktop(name, args, options) {
      await options.beforeSend();
      if (name === "list_projects") return { result: { projects: [project] } };
      if (name === "list_threads") return { result: { threads: [{ id: threadId, kind: "codex", hostId: "local", projectId: "p1", cwd, title: "T", status: { type: "idle", activeFlags: [] } }], pinnedThreads: [] } };
      if (name === "read_thread") return { executorThreadId: "exec-1", result: { thread: { id: threadId, kind: "codex", hostId: "local", projectId: "p1", cwd, title: "T", status: { type: "idle", activeFlags: [] } }, turns: [{ id: turnId }] } };
      if (name === "send_message_to_thread") return { result: { success: true } };
      throw new Error(`Unexpected ${name}`);
    },
  };
  const shared = {
    env: {},
    observationDirectory: obsDir,
    readAccounts: () => accounts,
    assertAccounts() {},
    listSessions: () => [],
    listTasks: () => [{ taskId: claudeTaskId, fileTaskId: claudeTaskId, cliSessionId: claudeSessionId, cwd, title: "Dormant Claude", isArchived: false }],
    readClaudeTranscript: () => ({ messages: [{ role: "assistant", text: "previous dormant answer" }] }),
    readClaudeOutcome: (sid, _cwd, mid) => sid === claudeSessionId && mid === msgId ? { status: "reply_received", reply: { inReplyTo: msgId, text: "recovered after crash" } } : { status: "missing" },
    captureWatermark: ({ threadId: tid }) => ({ status: "available", threadId: tid, size: 10, prefixSha256: "0".repeat(64) }),
    observeDispatch: (binding) => ({ status: "completed", threadId: binding.threadId, turnId, text: "Codex survived restart", source: "codex_desktop_rollout", replySha256: "1".repeat(64), assistantItems: [{ id: "a1", text: "Codex survived restart" }] }),
    relay,
  };
  const first = createAntigravityOutboundTargets(shared);
  const reqId = crypto.randomUUID();
  await first.send({ target: "codex", threadId, requestId: reqId, cwd, prompt: "Persist me", sender, beforeSend: async () => sender });
  await first.close();

  const restarted = createAntigravityOutboundTargets(shared);
  t.after(() => restarted.close());
  const codexReply = await restarted.read({ target: "codex", threadId, requestId: reqId, cwd, sender });
  assert.equal(codexReply.status, "reply_received");
  assert.equal(codexReply.reply, "Codex survived restart");

  const claudeRecovered = await restarted.read({ target: "claude", msgId, sessionId: claudeSessionId, cwd, sender });
  assert.equal(claudeRecovered.status, "reply_received");
  assert.equal(claudeRecovered.reply, "recovered after crash");
  assert.equal(claudeRecovered.source, "transcript-recovery");

  await assert.rejects(
    restarted.read({ target: "claude", msgId, sessionId: crypto.randomUUID(), cwd, sender }),
    { code: "ANTIGRAVITY_NATIVE_RECEIPT_UNAVAILABLE" },
  );

  const dormantHistory = await restarted.read({ target: "claude", sessionId: claudeSessionId, taskId: claudeTaskId, includeTranscript: true, cwd, sender });
  assert.equal(dormantHistory.status, "dormant");
  assert.equal(dormantHistory.messages[0].text, "previous dormant answer");

  const probe = await restarted.readiness({ sender });
  assert.equal(probe.accounts.codex, "verified");
  assert.equal(probe.codex.ready, 1);
  assert.equal(probe.claude.dormant, 1);
});

test("create supports starting a new Claude Desktop session and delivering the initial prompt", async (t) => {
  const cwd = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "antigravity-create-claude-")));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const id = crypto.randomUUID();
  const sender = { provider: "antigravity", id, conversationId: id, cwd, mode: "prompting", permissionFingerprint: "f".repeat(64) };
  const accounts = { codex: { status: "verified", fingerprint: "a".repeat(64) }, claude: { status: "verified", fingerprint: "b".repeat(64) } };
  const newSessionId = crypto.randomUUID();
  const newTaskId = `local_${crypto.randomUUID()}`;
  const msgId = crypto.randomUUID();
  let prepared = false;
  const peer = {
    async start() {},
    async sendAndWait(_socket, _text, options) {
      await options.beforeSend();
      await options.onPrepared?.(msgId);
      return { msgId, delivery: { status: "sent_unconfirmed" } };
    },
    readDelivery(mid) { return { msgId: mid, status: "reply_received", reply: "new claude session answer" }; },
    stop() {},
    closed: Promise.resolve(),
  };
  const backend = createAntigravityOutboundTargets({
    env: {},
    readAccounts: () => accounts,
    assertAccounts() {},
    readInbound: () => ({ value: null, source: null }),
    peerFactory: () => peer,
    prepareClaudeStart: async () => ({
      session: { sessionId: newSessionId, socket: "new-socket", cwd, desktop: { taskId: newTaskId, permissionClass: "prompting", permissionMode: "default" } },
      assertReady() {},
      onPrepared: async () => { prepared = true; },
      onUnsent: async () => {},
    }),
  });
  t.after(() => backend.close());
  const created = await backend.create({ target: "claude", requestId: crypto.randomUUID(), cwd, prompt: "Start fresh Claude task", sender, beforeSend: async () => sender });
  assert.equal(prepared, true);
  assert.equal(created.newTask, true);
  assert.equal(created.sessionId, newSessionId);
  assert.equal(created.taskId, newTaskId);
  assert.equal(created.msgId, msgId);
  const reply = await backend.read({ target: "claude", msgId, sender });
  assert.equal(reply.reply, "new claude session answer");
});

test("persistCodexReceipt prunes expired observation files and stale temporary files", async (t) => {
  const f = fixture(t);
  const obsDir = fs.mkdtempSync(path.join(os.tmpdir(), "antigravity-obs-prune-"));
  t.after(() => fs.rmSync(obsDir, { recursive: true, force: true }));
  const baseTime = 1_800_000_000_000;
  let clock = baseTime;
  const oldJson = path.join(obsDir, `${crypto.randomUUID()}.json`);
  const recentJson = path.join(obsDir, `${crypto.randomUUID()}.json`);
  const oldTmp = path.join(obsDir, `${crypto.randomUUID()}.json.stale.tmp`);
  fs.writeFileSync(oldJson, "{}");
  fs.writeFileSync(recentJson, "{}");
  fs.writeFileSync(oldTmp, "{}");
  const thirtyOneDaysAgo = new Date(baseTime - 31 * 24 * 60 * 60 * 1000);
  const twoDaysAgo = new Date(baseTime - 2 * 24 * 60 * 60 * 1000);
  fs.utimesSync(oldJson, thirtyOneDaysAgo, thirtyOneDaysAgo);
  fs.utimesSync(recentJson, twoDaysAgo, twoDaysAgo);
  fs.utimesSync(oldTmp, twoDaysAgo, twoDaysAgo);

  const backend = createAntigravityOutboundTargets({
    env: {},
    observationDirectory: obsDir,
    now: () => clock,
    readAccounts: () => f.accounts,
    assertAccounts() {},
    captureWatermark: () => ({ status: "available" }),
    relay: {
      async requestDesktop(name, args, options) {
        await options.beforeSend();
        if (name === "list_projects") return { result: { projects: [f.project] } };
        if (name === "list_threads") return { result: { threads: [f.thread], pinnedThreads: [] } };
        if (name === "read_thread") return { executorThreadId: "exec-1", result: { thread: { ...f.thread, status: { type: "idle", activeFlags: [] } }, turns: [{ id: "t1" }] } };
        if (name === "send_message_to_thread") return { result: { success: true } };
        throw new Error(`Unexpected ${name}`);
      },
    },
  });
  t.after(() => backend.close());
  const reqId = crypto.randomUUID();
  const sent = await backend.send({ target: "codex", threadId: f.thread.id, requestId: reqId, cwd: f.cwd, prompt: "Trigger prune", sender: f.sender, beforeSend: f.beforeSend });
  assert.equal(sent.conversationId, f.thread.id);
  assert.equal(fs.existsSync(oldJson), false);
  assert.equal(fs.existsSync(oldTmp), false);
  assert.equal(fs.existsSync(recentJson), true);
  assert.equal(fs.existsSync(path.join(obsDir, `${reqId}.json`)), true);
});

test("D3: busy, waiting, and unknown-activity Claude sessions are excluded from ready and idle filters and readiness ready counts", async (t) => {
  const f = fixture(t);
  const list = (status) => f.backend.list({ target: "claude", sender: f.sender, status });

  assert.equal((await list("all"))[0].state, "unknown");
  assert.equal((await list("all"))[0].ready, false);
  assert.equal((await list("ready")).length, 0);
  assert.equal((await list("idle")).length, 0);
  assert.equal((await list("busy")).length, 0);

  f.state.sessions[0].activity = "starting";
  assert.equal((await list("all"))[0].state, "unknown");
  assert.equal((await list("ready")).length, 0);
  assert.equal((await list("idle")).length, 0);

  f.state.sessions[0].activity = "busy";
  assert.equal((await list("busy")).length, 1);
  assert.equal((await list("ready")).length, 0);
  assert.equal((await list("idle")).length, 0);
  const busyReadiness = await f.backend.readiness({ sender: f.sender });
  assert.deepEqual({ idle: (await list("idle")).length, ready: busyReadiness.claude.ready }, { idle: 0, ready: 0 });

  f.state.sessions[0].activity = "waiting";
  assert.equal((await list("all"))[0].state, "waiting");
  assert.equal((await list("busy")).length, 1);
  assert.equal((await list("ready")).length, 0);

  f.state.sessions[0].activity = "idle";
  assert.equal((await list("idle")).length, 1);
  assert.equal((await list("ready")).length, 1);
  assert.equal((await f.backend.readiness({ sender: f.sender })).claude.ready, 1);

  f.desktop.permissionClass = "bypass";
  assert.equal((await list("idle")).length, 1);
  assert.equal((await list("ready")).length, 0);
  const mismatchReadiness = await f.backend.readiness({ sender: f.sender });
  assert.equal(mismatchReadiness.claude.ready, 0);
  assert.equal(mismatchReadiness.claude.compatible, 0);
});

test("D4: listing all targets surfaces partial provider failures with diagnostic code and reason and rejects naming all failures when every provider fails", async (t) => {
  const f = fixture(t);
  f.state.sessions[0].activity = "idle";
  f.state.projects = [];
  const partialCodexDown = await f.backend.list({ target: "all", sender: f.sender });
  assert.equal(partialCodexDown.partial, true);
  assert.equal(partialCodexDown.items.length, 1);
  assert.equal(partialCodexDown.items[0].target, "claude");
  assert.equal(partialCodexDown.unavailable.length, 1);
  assert.equal(partialCodexDown.unavailable[0].source, "codex");
  assert.match(partialCodexDown.unavailable[0].code, /^[A-Z][A-Z0-9_]+$/);
  assert.match(partialCodexDown.unavailable[0].reason, /project/i);

  f.accounts.claude = { status: "unavailable", fingerprint: null, reason: "Claude signed out" };
  await assert.rejects(
    f.backend.list({ target: "all", sender: f.sender }),
    (error) => /codex/i.test(error.message) && /claude/i.test(error.message) && Array.isArray(error.unavailable) && error.unavailable.length === 2,
  );
});

test("S1: failed observation persistence on Codex send fails closed before dispatch and on Codex create reports non-durable tracking", async (t) => {
  const f = fixture(t);
  const obsDir = fs.mkdtempSync(path.join(os.tmpdir(), "antigravity-obs-fail-"));
  t.after(() => fs.rmSync(obsDir, { recursive: true, force: true }));
  const sendReqId = crypto.randomUUID();
  fs.mkdirSync(path.join(obsDir, `${sendReqId}.json`));
  let dispatched = 0;
  const backend = createAntigravityOutboundTargets({
    env: {},
    observationDirectory: obsDir,
    readAccounts: () => f.accounts,
    assertAccounts() {},
    captureWatermark: () => ({ status: "available" }),
    relay: {
      async requestDesktop(name, args, options) {
        await options.beforeSend?.();
        if (name === "list_projects") return { result: { projects: [f.project] } };
        if (name === "list_threads") return { result: { threads: [f.thread], pinnedThreads: [] } };
        if (name === "read_thread") return { executorThreadId: "exec-1", result: { thread: { ...f.thread, status: { type: "idle", activeFlags: [] } }, turns: [{ id: "t1" }] } };
        if (name === "send_message_to_thread") { dispatched++; return { result: { success: true } }; }
        if (name === "get_creation_receipt") return { executorThreadId: "exec-1", result: { status: "completed", result: { threadId: f.thread.id, hostId: "local", firstTurn: { status: "accepted" } } } };
        throw new Error(`Unexpected ${name}`);
      },
    },
  });
  t.after(() => backend.close());
  await assert.rejects(
    backend.send({ target: "codex", threadId: f.thread.id, requestId: sendReqId, cwd: f.cwd, prompt: "Must not dispatch without durable observation", sender: f.sender, beforeSend: f.beforeSend }),
    (error) => error.deliveryState === "not_sent" && error.code === "ANTIGRAVITY_OBSERVATION_PERSIST_FAILED",
  );
  assert.equal(dispatched, 0);

  const createReqId = crypto.randomUUID();
  fs.mkdirSync(path.join(obsDir, `${createReqId}.json`));
  const created = await backend.create({ target: "codex", requestId: createReqId, cwd: f.cwd, prompt: "Created thread with blocked observation write", sender: f.sender, beforeSend: f.beforeSend });
  assert.equal(created.codexObservationDurable, false);
  assert.equal(created.replyObservation.code, "ANTIGRAVITY_OBSERVATION_PERSIST_FAILED");
});

test("Claude sessions of a second signed-in account are listed, read and sent to with their own account", async (t) => {
  const f = fixture(t);
  const second = { status: "verified", fingerprint: "c".repeat(64) };
  const other = { ...f.state.sessions[0], sessionId: crypto.randomUUID(), pid: 902, socket: "second-socket" };
  const contexts = new Map([
    [f.state.sessions[0].sessionId, { account: f.accounts.claude, value: f.desktop }],
    [other.sessionId, { account: second, value: { ...f.desktop, taskId: crypto.randomUUID(), title: "Second account", accountFingerprint: second.fingerprint } }],
  ]);
  f.accounts.claudeProfiles = [f.accounts.claude, second];
  f.state.sessions.push(other);
  f.state.readContext = (session, account) => {
    const entry = contexts.get(session.sessionId);
    return entry.account.fingerprint === account.fingerprint ? entry.value : { status: "missing" };
  };
  f.state.assertAccounts = (identity) => assert.ok([f.accounts.claude.fingerprint, second.fingerprint].includes(identity.claude));
  const rows = await f.backend.list({ target: "claude", sender: f.sender });
  assert.deepEqual(rows.map((row) => row.title).sort(), ["Fixture Claude", "Second account"]);
  const { taskId } = contexts.get(other.sessionId).value;
  const sent = await f.backend.send({ target: "claude", sessionId: other.sessionId, taskId, cwd: f.cwd, prompt: "hello", sender: f.sender, beforeSend: async () => f.sender });
  assert.deepEqual(sent.accountContext, { claude: second.fingerprint, codex: f.accounts.codex.fingerprint });
  assert.equal(f.state.peerCalls[0].socket, "second-socket");
  assert.equal((await f.backend.read({ target: "claude", sessionId: other.sessionId, taskId, sender: f.sender })).title, "Second account");
  await assert.rejects(f.backend.send({ target: "claude", sessionId: other.sessionId, taskId: f.desktop.taskId, cwd: f.cwd, prompt: "hello", sender: f.sender, beforeSend: async () => f.sender }), /identity or current account does not match/);
  assert.equal(f.state.peerCalls.length, 1);
});

test("a dormant task is attributed to the account that saved it", async (t) => {
  const f = fixture(t);
  const second = { status: "verified", fingerprint: "c".repeat(64) };
  const taskId = `local_${crypto.randomUUID()}`;
  const task = { taskId, fileTaskId: taskId, isArchived: false, cliSessionId: crypto.randomUUID(), cwd: f.cwd, title: "Saved elsewhere" };
  f.accounts.claudeProfiles = [f.accounts.claude, second];
  f.state.assertAccounts = () => {};
  f.state.listTasks = (account) => account.fingerprint === second.fingerprint ? [task] : [];
  assert.equal((await f.backend.read({ target: "claude", sessionId: task.cliSessionId, taskId, sender: f.sender })).title, "Saved elsewhere");
  assert.equal((await f.backend.list({ target: "claude", sender: f.sender, status: "dormant" })).length, 1);
});

test("multi-account Claude listing and readiness apply activity states across all profiles and isolate a failing account without hiding others", async (t) => {
  const f = fixture(t);
  const primary = f.accounts.claude;
  const second = { status: "verified", fingerprint: "c".repeat(64) };
  const idleSession = { ...f.state.sessions[0], sessionId: crypto.randomUUID(), pid: 902, socket: "second-idle", activity: "idle" };
  const busySession = { ...f.state.sessions[0], sessionId: crypto.randomUUID(), pid: 903, socket: "second-busy", activity: "busy" };
  const unknownSession = { ...f.state.sessions[0], sessionId: crypto.randomUUID(), pid: 904, socket: "second-unknown" };
  const contexts = new Map([
    [idleSession.sessionId, { ...f.desktop, taskId: crypto.randomUUID(), title: "Second idle", accountFingerprint: second.fingerprint }],
    [busySession.sessionId, { ...f.desktop, taskId: crypto.randomUUID(), title: "Second busy", accountFingerprint: second.fingerprint }],
    [unknownSession.sessionId, { ...f.desktop, taskId: crypto.randomUUID(), title: "Second unknown", accountFingerprint: second.fingerprint }],
  ]);
  f.accounts.claudeProfiles = [primary, second];
  f.state.sessions = [idleSession, busySession, unknownSession];
  f.state.readContext = (session, account) => {
    if (account.fingerprint !== second.fingerprint) return { status: "missing" };
    return contexts.get(session.sessionId) ?? { status: "missing" };
  };
  f.state.assertAccounts = (identity) => {
    if (Object.hasOwn(identity, "codex")) assert.equal(identity.codex, f.accounts.codex.fingerprint);
    if (Object.hasOwn(identity, "claude")) assert.ok([primary.fingerprint, second.fingerprint].includes(identity.claude));
  };
  f.state.listTasks = (account) => {
    if (account.fingerprint === primary.fingerprint) throw new Error("Primary task store unreadable");
    return [];
  };

  const claudeOnly = await f.backend.list({ target: "claude", sender: f.sender });
  assert.equal(claudeOnly.partial, true);
  assert.equal(claudeOnly.unavailable.length, 1);
  assert.equal(claudeOnly.unavailable[0].source, "claude");
  assert.match(claudeOnly.unavailable[0].reason, /unreadable/i);
  const byTitle = new Map(claudeOnly.items.map((row) => [row.title, row]));
  assert.equal(byTitle.get("Second idle").state, "idle");
  assert.equal(byTitle.get("Second idle").ready, true);
  assert.equal(byTitle.get("Second busy").state, "running");
  assert.equal(byTitle.get("Second busy").ready, false);
  assert.equal(byTitle.get("Second unknown").state, "unknown");
  assert.equal(byTitle.get("Second unknown").ready, false);

  const allTargets = await f.backend.list({ target: "all", sender: f.sender });
  assert.equal(allTargets.partial, true);
  assert.equal(allTargets.unavailable.length, 1);
  assert.equal(allTargets.unavailable[0].source, "claude");
  assert.equal(allTargets.items.some((row) => row.target === "codex"), true);
  assert.equal(allTargets.items.filter((row) => row.target === "claude").length, 3);

  const probe = await f.backend.readiness({ sender: f.sender });
  assert.equal(probe.accounts.claude, "verified");
  assert.equal(probe.claude.available, true);
  assert.equal(probe.claude.partial, true);
  assert.equal(probe.claude.total, 3);
  assert.equal(probe.claude.idle, 1);
  assert.equal(probe.claude.busy, 1);
  assert.equal(probe.claude.ready, 1);
  assert.equal(probe.claude.compatible, 3);
  assert.equal(probe.claude.unavailable.length, 1);

  f.accounts.claude = { status: "unavailable", fingerprint: null, reason: "Primary signed out" };
  f.state.listTasks = () => [];
  const secondaryOnly = await f.backend.list({ target: "claude", sender: f.sender });
  assert.equal(Array.isArray(secondaryOnly), true);
  assert.equal(secondaryOnly.length, 3);
  const secondaryProbe = await f.backend.readiness({ sender: f.sender });
  assert.equal(secondaryProbe.accounts.claude, "verified");
  assert.equal(secondaryProbe.claude.ready, 1);
});

test("signing out of Codex leaves Claude tasks listed, ready and sendable without Codex account", async (t) => {
  const f = fixture(t);
  f.session.activity = "idle";
  f.accounts.codex = { status: "unavailable", reason: "signed out" };
  f.state.assertAccounts = (identity) => assert.deepEqual(identity, { claude: f.accounts.claude.fingerprint });
  const all = await f.backend.list({ sender: f.sender, beforeSend: f.beforeSend });
  assert.equal(all.partial, true);
  assert.deepEqual(all.items.map((row) => row.sessionId), [f.session.sessionId]);
  assert.deepEqual(all.unavailable.map((row) => row.source), ["codex"]);
  assert.equal(all.unavailable[0].code, "BRIDGE_ACCOUNT_UNVERIFIED");
  const claude = await f.backend.list({ target: "claude", sender: f.sender, beforeSend: f.beforeSend });
  assert.deepEqual(claude.map((row) => row.sessionId), [f.session.sessionId]);
  const probe = await f.backend.readiness({ sender: f.sender, beforeSend: f.beforeSend });
  assert.equal(probe.codex.available, false);
  assert.equal(probe.claude.available, true);
  assert.equal(probe.claude.ready, 1);
  assert.equal(probe.claude.sendBlocked, undefined);
  const delivered = await f.claudeSend();
  assert.equal(delivered.target, "claude");
  assert.deepEqual(delivered.accountContext, { claude: f.accounts.claude.fingerprint });
  assert.equal(f.state.peerCalls.length, 1);
});

test("unverified Claude readiness reports available false with code and reason without sendBlocked and REFERENCE.md matches items 19-21", async (t) => {
  const f = fixture(t);
  f.accounts.claude = { status: "unavailable", fingerprint: null, reason: "Claude signed out" };
  f.accounts.claudeProfiles = [];
  const probe = await f.backend.readiness({ sender: f.sender, beforeSend: f.beforeSend });
  assert.equal(probe.claude.available, false);
  assert.equal(probe.claude.code, "BRIDGE_ACCOUNT_UNVERIFIED");
  assert.match(probe.claude.reason, /Claude account is unavailable/i);
  assert.equal(Object.hasOwn(probe.claude, "sendBlocked"), false);

  const targetsSrc = fs.readFileSync(new URL("../src/antigravity-outbound-targets.mjs", import.meta.url), "utf8");
  assert.doesNotMatch(targetsSrc, /sendBlocked/);

  const refDoc = fs.readFileSync(new URL("../REFERENCE.md", import.meta.url), "utf8");
  assert.doesNotMatch(refDoc, /readiness\.claude\.sendBlocked/);
  assert.match(refDoc, /available:\s*false.*code.*reason/i);
  assert.match(refDoc, /modelRequested/);
  assert.match(refDoc, /flash/i);
  assert.match(refDoc, /omit `model` when it is `null`/i);
  assert.match(refDoc, /exited CLI session previously started by the same sender/i);
});
