import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createAntigravityOutboundTargets } from "../src/antigravity-outbound-targets.mjs";
import { NativeRelayError } from "../src/native-relay.mjs";
import { PeerEndpoint } from "../src/peer-protocol.mjs";
import { bridgeDiagnostic } from "../src/recipient-preflight.mjs";
import { readCodexNativeCreationResponse } from "../src/codex-native-response.mjs";

function fixture(t, { observationDirectory, captureWatermark, observeDispatch } = {}) {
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
    observationDirectory,
    captureWatermark,
    observeDispatch,
    readAccounts: () => accounts,
    assertAccounts(identity) {
      if (state.assertAccounts) return state.assertAccounts(identity);
      if (Object.hasOwn(identity, "codex")) assert.equal(identity.codex, accounts.codex.fingerprint);
      if (Object.hasOwn(identity, "claude")) assert.equal(identity.claude, accounts.claude.fingerprint);
      if (state.accountChanged) throw new Error("Account changed");
    },
    listSessions: ({ includeActivity } = {}) => {
      state.onListSessions?.();
      return includeActivity ? state.sessions : state.sessions.map(({ activity, ...session }) => session);
    },
    listTasks: (account) => state.listTasks?.(account) ?? state.tasks ?? [],
    openTask: async () => assert.fail("must not open an app or chat to load a relay"),
    readContext: (session, account) => state.readContext ? state.readContext(session, account) : desktop,
    readInbound: () => inbound,
    assertProcess(candidate) { assert.equal(candidate.processStart, "fixture-start"); },
    peerFactory(settings) { state.peerSettings = settings; return state.peer ?? peer; },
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
          result = { thread: state.readThread ? state.readThread(native) : native, turns: [{ id: state.turnId, text: "fixture turn" }] };
        }
        else if (name === "send_message_to_thread") { result = state.nativeResult ? state.nativeResult(args) : { threadId: args.threadId, success: true }; await state.afterNative?.(); }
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

test("unconfirmed Codex responses retain the original thread and never claim acceptance", async (t) => {
  const f = fixture(t);
  const threadId = f.thread.id;
  const outcomes = [
    null, {}, { success: true }, { threadId: crypto.randomUUID(), status: "accepted" },
    { threadId, success: false }, { threadId, isError: true }, { threadId, status: "failed" },
    { threadId, status: "outcome-unknown" }, { threadId, firstTurn: { status: "waitingOnApproval" } },
  ];
  for (const outcome of outcomes) {
    f.state.nativeResult = () => outcome;
    await assert.rejects(f.codexSend({ requestId: crypto.randomUUID() }), {
      code: "CODEX_SEND_UNCONFIRMED", deliveryState: "unknown", conversationId: threadId,
      accountContext: { codex: f.accounts.codex.fingerprint },
    });
  }
  assert.equal(f.state.nativeCalls.filter((call) => call.name === "send_message_to_thread").length, outcomes.length);
});

test("automatic and explicit sends accept running sessions and keep the native reply binding", async (t) => {
  const turnId = crypto.randomUUID();
  let binding;
  const f = fixture(t, {
    captureWatermark: ({ threadId }) => ({ status: "available", threadId, size: 100 }),
    observeDispatch: (request) => {
      binding = request;
      return { status: "completed", turnId, responseScope: "same_turn_final", text: "Closing text" };
    },
  });
  f.state.turnId = turnId;
  f.thread.status = { type: "active", activeFlags: [] };
  f.state.readThread = (thread) => ({ ...thread, status: f.thread.status });
  f.session.activity = "busy";
  for (const automatic of [true, false]) {
    const requestId = crypto.randomUUID();
    const sent = await f.codexSend({ automatic, requestId });
    assert.equal(sent.deliveredWhileBusy, true);
    assert.equal(sent.completed, false);
    const read = await f.backend.read({ target: "codex", requestId, threadId: f.thread.id, sender: f.sender });
    assert.equal(read.responseScope, "same_turn_final");
    assert.equal(read.turnId, turnId);
    assert.equal(binding.previousTurnId, turnId);
    assert.equal(binding.prompt, f.state.nativeCalls.filter(({ name }) => name === "send_message_to_thread").at(-1).args.prompt);
    assert.equal(binding.watermark.size, 100);
    const claude = await f.claudeSend({ automatic, requestId: crypto.randomUUID() });
    assert.equal(claude.deliveredWhileBusy, true);
    const { options } = f.state.peerCalls.at(-1);
    assert.equal(options.allowConcurrentReplies, true);
    assert.equal(options.transcriptSession.desktop.taskId, f.desktop.taskId);
    assert.equal(options.transcriptSession.socket, f.session.socket);
  }
  assert.equal(f.state.nativeCalls.filter(({ name }) => name === "send_message_to_thread").length, 2);
  assert.equal(f.state.peerCalls.length, 2);
  await f.claudeSend();
  assert.notEqual(f.state.peerCalls.at(-1).options.allowConcurrentReplies, true);
});

test("a verified Antigravity handoff can follow a delivered Claude message while its answer is pending", async (t) => {
  const f = fixture(t);
  f.session.activity = "working";
  f.desktop.taskId = "local_" + crypto.randomUUID();
  f.desktop.cwd = f.cwd + path.sep;
  const peer = f.state.peer = new PeerEndpoint({ cwd: f.cwd, signalExit: false });
  peer.transcriptPollingPaused = true;
  t.mock.method(peer, "start", async () => {});
  const sent = [];
  t.mock.method(peer, "send", async (socket, text, { msgId, beforeSend }) => {
    await beforeSend();
    sent.push({ socket, msgId, text });
    return msgId;
  });
  const send = (prompt) => f.claudeSend({ requestId: crypto.randomUUID(), prompt });
  const first = await send("first");
  peer.deliveryReceipts.set(first.msgId, { status: "held", fromSocket: f.session.socket });
  await assert.rejects(send("held"), (error) => error.code === "PEER_REPLY_PENDING" && error.msgId === undefined && error.deliveryState === "not_sent");
  peer.deliveryReceipts.set(first.msgId, { status: "delivered", fromSocket: f.session.socket });
  const second = await send("second");
  assert.notEqual(first.msgId, second.msgId);
  assert.deepEqual(sent.map(({ msgId }) => msgId), [first.msgId, second.msgId]);
  assert.equal(peer.unconfirmedReplies.get(f.session.socket), 2);
  assert.equal((await f.backend.read({ target: "claude", msgId: first.msgId, sender: f.sender })).pending, true);
});

test("a selected idle target can become busy before the native write", async (t) => {
  const f = fixture(t);
  f.thread.status = "idle";
  f.session.activity = "idle";
  f.state.beforeNative = () => { f.state.readThread = (thread) => ({ ...thread, status: "active" }); };
  f.state.beforePeer = () => { f.session.activity = "working"; };
  assert.equal((await f.codexSend({ automatic: true })).deliveredWhileBusy, true);
  assert.equal((await f.claudeSend({ automatic: true })).deliveredWhileBusy, true);
  assert.equal(f.state.nativeCalls.filter(({ name }) => name === "send_message_to_thread").length, 1);
  assert.equal(f.state.peerCalls.length, 1);
});

test("running targets awaiting approval or user input stay readable but cannot receive new work", async (t) => {
  const f = fixture(t);
  f.thread.status = "active";
  f.session.activity = "running";
  for (const automatic of [true, false]) {
    for (const flag of ["waitingOnApproval", "waitingOnUserInput"]) {
      f.state.readThread = null;
      f.session.activity = "busy";
      f.state.beforeNative = () => { f.state.readThread = (thread) => ({ ...thread, status: { type: "active", activeFlags: [flag] } }); };
      f.state.beforePeer = () => { f.session.activity = flag; };
      for (const stage of ["final recheck", "initial check"]) {
        await assert.rejects(f.codexSend({ automatic }), { deliveryState: "not_sent" }, stage);
        await assert.rejects(f.claudeSend({ automatic }), { deliveryState: "not_sent" }, stage);
      }
      const read = await f.backend.read({ target: "codex", threadId: f.thread.id, sender: f.sender });
      assert.equal(read.threadStatus, "waiting");
      const session = await f.backend.read({ target: "claude", sessionId: f.session.sessionId, sender: f.sender });
      assert.equal(session.taskId, f.desktop.taskId);
    }
  }
  assert.equal(f.state.nativeCalls.some(({ name }) => name === "send_message_to_thread"), false);
  assert.equal(f.state.peerCalls.length, 0);
});

test("automatic sends refuse an unknown or waiting session before native delivery", async (t) => {
  const f = fixture(t);
  f.thread.status = "idle";
  f.session.activity = "idle";
  f.state.beforeNative = () => { f.state.readThread = (thread) => ({ ...thread, status: "unknown" }); };
  f.state.beforePeer = () => { f.session.activity = "waiting"; };
  await assert.rejects(f.codexSend({ automatic: true }), { deliveryState: "not_sent" });
  await assert.rejects(f.claudeSend({ automatic: true }), { deliveryState: "not_sent" });
  f.state.beforeNative = null;
  f.state.readThread = null;
  f.thread.status = "unknown";
  await assert.rejects(f.codexSend({ automatic: true }), { deliveryState: "not_sent" });
  assert.equal(f.state.nativeCalls.some(({ name }) => name === "send_message_to_thread"), false);
  assert.equal(f.state.peerCalls.length, 0);
  f.thread.status = "idle";
  f.state.beforePeer = null;
  f.session.activity = "idle";
  assert.equal((await f.codexSend({ automatic: true })).status, "accepted");
  assert.equal((await f.claudeSend({ automatic: true })).status, "sent_unconfirmed");
});

test("creating in an unsaved Codex project rechecks trust synchronously inside the configured home", async (t) => {
  const f = fixture(t);
  const env = { HOME: f.other, USERPROFILE: f.other, CODEX_HOME: path.join(f.other, ".codex") };
  const config = path.join(env.CODEX_HOME, "config.toml");
  let opened = false;
  let outcome = { threadId: f.thread.id, hostId: "local", firstTurn: { status: "accepted" } };
  const backend = createAntigravityOutboundTargets({
    env, readAccounts: () => f.accounts, pause: async () => {},
    openCodexProject: async (cwd, options) => {
      assert.equal(cwd, f.cwd);
      await options.beforeOpen();
      assert.match(fs.readFileSync(config, "utf8"), /trust_level\s*=\s*"trusted"/);
      opened = true;
    },
    relay: {
      async requestDesktop(name, args, options) {
        await options.beforeSend();
        if (name === "list_projects") return { result: { projects: opened ? [f.project] : [] } };
        if (name === "get_creation_receipt") return { result: { status: "completed", result: outcome } };
        if (name === "read_thread") return { result: { thread: f.thread, turns: [{ id: crypto.randomUUID() }] } };
        assert.fail(`Unexpected ${name}`);
      },
    },
  });
  t.after(() => backend.close());
  const create = () => backend.create({ target: "codex", requestId: crypto.randomUUID(), cwd: f.cwd, prompt: "Create a task", sender: f.sender, beforeSend: f.beforeSend });
  assert.equal((await create()).status, "accepted");
  assert.equal(opened, true);
  for (const failure of [{ status: "failed" }, { success: false }, { firstTurn: { status: "failed" } }]) {
    outcome = { threadId: f.thread.id, hostId: "local", ...failure };
    await assert.rejects(create(), { deliveryState: "unknown" });
  }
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
  assert.deepEqual(receipt.accountContext, { claude: f.accounts.claude.fingerprint });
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
      accountContext: { claude: f.accounts.claude.fingerprint },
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
  assert.deepEqual(state.receipts[0][1].accountContext, { claude: previous.accounts.claude.fingerprint });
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
      if (name === "send_message_to_thread") return { result: { threadId: args.threadId, success: true } };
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
  const noReply = ({ threadId }) => ({ status: "completed_no_reply", threadId, turnId, text: "", assistantItems: [] });
  await restored.quiesce();
  const empty = createAntigravityOutboundTargets({ ...opts, observeCreation: noReply, observeDispatch: noReply });
  empty.restoreReloadState(restored.exportReloadState());
  await empty.activate();
  t.after(() => empty.close());
  for (const [requestId, id] of [[reqId, threadId], [createReqId, createdThreadId]]) {
    const result = await empty.read({ target: "codex", threadId: id, requestId, cwd, sender });
    assert.equal(result.status, "completed");
    assert.equal(result.completed, true);
    assert.equal(result.replyObservation.status, "completed_no_reply");
    assert.equal(result.reply, undefined);
    assert.equal(result.response, undefined);
  }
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
      if (name === "send_message_to_thread") return { result: { threadId: args.threadId, success: true } };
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
    readClaudeOutcome: (sid, _cwd, mid) => sid === claudeSessionId && mid === msgId ? { status: "reply_received", reply: { inReplyTo: msgId, text: "recovered after crash", absorbed: true } } : { status: "missing" },
    captureWatermark: ({ threadId: tid }) => ({ status: "available", threadId: tid, size: 10, prefixSha256: "0".repeat(64) }),
    observeDispatch: (binding) => ({ status: "completed", threadId: binding.threadId, turnId, text: "Codex survived restart", source: "codex_desktop_rollout", replySha256: "1".repeat(64), assistantItems: [{ id: "a1", text: "Codex survived restart" }] }),
    relay,
  };
  const first = createAntigravityOutboundTargets(shared);
  const reqId = crypto.randomUUID();
  await first.send({ target: "codex", threadId, requestId: reqId, cwd, prompt: "Persist me", sender, beforeSend: async () => sender });
  await first.close();
  fs.renameSync(path.join(obsDir, `${reqId}.json`), path.join(obsDir, `${reqId.toUpperCase()}.json`));

  const restarted = createAntigravityOutboundTargets(shared);
  t.after(() => restarted.close());
  await assert.rejects(restarted.read({ target: "codex", threadId: crypto.randomUUID(), requestId: reqId, cwd, sender }), /does not belong/);
  const codexReply = await restarted.read({ target: "codex", threadId, requestId: reqId, cwd, sender });
  assert.equal(codexReply.status, "reply_received");
  assert.equal(codexReply.reply, "Codex survived restart");

  const claudeRecovered = await restarted.read({ target: "claude", msgId, sessionId: claudeSessionId, cwd, sender });
  assert.equal(claudeRecovered.status, "reply_received");
  assert.equal(claudeRecovered.reply, "recovered after crash");
  assert.equal(claudeRecovered.source, "transcript-recovery");
  assert.equal(claudeRecovered.replyAbsorbed, true);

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

test("create refuses a Claude destination before reading accounts or starting a peer", async (t) => {
  const f = fixture(t);
  await assert.rejects(f.backend.create({ target: "claude", requestId: crypto.randomUUID(), cwd: f.cwd, prompt: "Fixture work", sender: f.sender, beforeSend: f.beforeSend }), /session that is already open/);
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
        if (name === "send_message_to_thread") return { result: { threadId: args.threadId, success: true } };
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
        if (name === "send_message_to_thread") { dispatched++; return { result: { threadId: args.threadId, success: true } }; }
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
  assert.deepEqual(sent.accountContext, { claude: second.fingerprint });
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
  assert.match(refDoc, /exited CLI session previously started by the same sender/i);
});

function gitExec(cwd, ...args) {
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")));
  const env = { ...inherited, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: path.join(cwd, ".empty-gitconfig"), GIT_TERMINAL_PROMPT: "0" };
  return execFileSync("git", [
    "-c", "user.name=Outbound Tests",
    "-c", "user.email=outbound-tests@example.invalid",
    "-c", "commit.gpgsign=false",
    "-c", "core.hooksPath=",
    ...args,
  ], { cwd, env, encoding: "utf8", stdio: "pipe", timeout: 30000 }).trim();
}

function createOutboundWorktrees(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "antigravity-out-wt-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }));
  const initRepo = (dir) => {
    fs.mkdirSync(dir, { recursive: true });
    gitExec(dir, "init", "--quiet", "--initial-branch=main");
    fs.writeFileSync(path.join(dir, "README.md"), "outbound fixture\n");
    gitExec(dir, "add", "--", "README.md");
    gitExec(dir, "commit", "--quiet", "-m", "init");
    return fs.realpathSync.native(dir);
  };
  const main = initRepo(path.join(root, "repo"));
  const wtAPath = path.join(main, ".claude", "worktrees", "alpha");
  fs.mkdirSync(path.dirname(wtAPath), { recursive: true });
  gitExec(main, "worktree", "add", "--quiet", "--detach", wtAPath, "HEAD");
  const wtA = fs.realpathSync.native(wtAPath);
  const wtBPath = path.join(root, "sibling-beta");
  gitExec(main, "worktree", "add", "--quiet", "--detach", wtBPath, "HEAD");
  const wtB = fs.realpathSync.native(wtBPath);
  const unrelated = initRepo(path.join(root, "unrelated"));
  const nested = initRepo(path.join(main, "nested-repo"));
  const subdir = path.join(main, "subdir");
  fs.mkdirSync(subdir, { recursive: true });
  const tampered = path.join(root, "tampered-wt");
  fs.mkdirSync(tampered, { recursive: true });
  const fakeGitDir = path.join(root, "fake-gitdir");
  fs.mkdirSync(fakeGitDir, { recursive: true });
  fs.writeFileSync(path.join(fakeGitDir, "HEAD"), "ref: refs/heads/main\n");
  fs.writeFileSync(path.join(fakeGitDir, "commondir"), `${path.join(main, ".git")}\n`);
  fs.writeFileSync(path.join(fakeGitDir, "gitdir"), `${path.join(tampered, ".git")}\n`);
  fs.writeFileSync(path.join(tampered, ".git"), `gitdir: ${fakeGitDir}\n`);
  const plain = path.join(root, "plain-non-git");
  fs.mkdirSync(plain, { recursive: true });
  return { root, main, wtA, wtB, unrelated, nested, subdir, tampered, plain };
}

test("outbound targets reach Codex and Claude across main checkout and sibling worktrees using recipient real directories", async (t) => {
  const topo = createOutboundWorktrees(t);
  const obsDir = path.join(topo.root, "codex-obs");
  const senderId = crypto.randomUUID();
  const senderWtA = { provider: "antigravity", id: senderId, conversationId: senderId, cwd: topo.wtA, mode: "bypass", permissionFingerprint: "f".repeat(64) };
  const senderMainId = crypto.randomUUID();
  const senderMain = { provider: "antigravity", id: senderMainId, conversationId: senderMainId, cwd: topo.main, mode: "bypass", permissionFingerprint: "e".repeat(64) };
  const accounts = { codex: { status: "verified", fingerprint: "a".repeat(64) }, claude: { status: "verified", fingerprint: "b".repeat(64) } };
  const projects = [{ projectId: "proj-main", projectKind: "local", hostId: "local", path: topo.main }];
  const threadMain = { id: crypto.randomUUID(), kind: "codex", hostId: "local", projectId: "proj-main", cwd: topo.main, title: "Codex Main", status: { type: "idle", activeFlags: [] } };
  const threadWtB = { id: crypto.randomUUID(), kind: "codex", hostId: "local", projectId: "proj-main", cwd: topo.wtB, title: "Codex Sibling B", status: { type: "idle", activeFlags: [] } };
  const threadOther = { id: crypto.randomUUID(), kind: "codex", hostId: "local", projectId: "proj-other", cwd: topo.unrelated, title: "Codex Unrelated", status: { type: "idle", activeFlags: [] } };
  const threadMissingProj = { id: crypto.randomUUID(), kind: "codex", hostId: "local", cwd: topo.wtB, title: "Codex No ProjectId", status: { type: "idle", activeFlags: [] } };
  const threadMissingDir = { id: crypto.randomUUID(), kind: "codex", hostId: "local", projectId: "proj-main", cwd: path.join(topo.root, "nonexistent"), title: "Unverifiable Codex", status: { type: "idle", activeFlags: [] } };
  const threads = [threadMain, threadWtB, threadOther, threadMissingProj, threadMissingDir];

  const claudeMain = { sessionId: crypto.randomUUID(), pid: 910, processStart: "s-main", socket: "sock-main", alive: true, entrypoint: "claude-desktop", cwd: topo.main, activity: "idle" };
  const claudeWtB = { sessionId: crypto.randomUUID(), pid: 911, processStart: "s-wtb", socket: "sock-wtb", alive: true, entrypoint: "claude-desktop", cwd: topo.wtB, activity: "idle" };
  const claudeWtA = { sessionId: crypto.randomUUID(), pid: 912, processStart: "s-wta", socket: "sock-wta", alive: true, entrypoint: "claude-desktop", cwd: topo.wtA, activity: "idle" };
  const claudeUnrelated = { sessionId: crypto.randomUUID(), pid: 913, processStart: "s-other", socket: "sock-other", alive: true, entrypoint: "claude-desktop", cwd: topo.unrelated, activity: "idle" };
  const taskMainId = `local_${crypto.randomUUID()}`;
  const taskWtBId = `local_${crypto.randomUUID()}`;
  const taskWtAId = `local_${crypto.randomUUID()}`;
  const taskOtherId = `local_${crypto.randomUUID()}`;
  const claudeContexts = new Map([
    [claudeMain.sessionId, { status: "matched", taskId: taskMainId, title: "Claude Main", cwd: topo.main, accountFingerprint: accounts.claude.fingerprint, permissionClass: "bypass", permissionMode: "bypassPermissions" }],
    [claudeWtB.sessionId, { status: "matched", taskId: taskWtBId, title: "Claude Sibling B", cwd: topo.wtB, accountFingerprint: accounts.claude.fingerprint, permissionClass: "bypass", permissionMode: "bypassPermissions" }],
    [claudeWtA.sessionId, { status: "matched", taskId: taskWtAId, title: "Claude Worktree A", cwd: topo.wtA, accountFingerprint: accounts.claude.fingerprint, permissionClass: "bypass", permissionMode: "bypassPermissions" }],
    [claudeUnrelated.sessionId, { status: "matched", taskId: taskOtherId, title: "Claude Unrelated", cwd: topo.unrelated, accountFingerprint: accounts.claude.fingerprint, permissionClass: "bypass", permissionMode: "bypassPermissions" }],
  ]);

  const observedCwds = [];
  const inspectedCwds = [];
  const transcriptCwds = [];
  const outcomeCwds = [];
  const peerCalls = [];
  let msgSeq = 0;
  const peer = {
    async start() {},
    async sendAndWait(socket, text, options) {
      await options.beforeSend();
      const msgId = `msg-${++msgSeq}`;
      peerCalls.push({ socket, text, options, msgId });
      return { msgId, delivery: { status: "sent_unconfirmed" } };
    },
    readDelivery(msgId) { return { msgId, status: "reply_received", reply: `reply for ${msgId}` }; },
    reloadReason: () => null,
    async quiesce() {},
    exportReloadState() { return { name: "p", messageSequence: msgSeq, inbox: [], sentMessages: peerCalls.map((c) => [c.msgId, { targetSocket: c.socket, sentAt: 1 }]), deliveryReceipts: [] }; },
    restoreReloadState() {},
    async resume() {},
    stop() {},
    closed: Promise.resolve(),
  };

  const makeOptions = () => ({
    env: {},
    observationDirectory: obsDir,
    readAccounts: () => accounts,
    assertAccounts() {},
    listSessions: () => [claudeMain, claudeWtB, claudeWtA, claudeUnrelated],
    listTasks: () => [],
    readContext: (session) => claudeContexts.get(session.sessionId) ?? { status: "missing" },
    readInbound: () => ({ value: null, source: null }),
    assertProcess() {},
    peerFactory: () => peer,
    captureWatermark: ({ threadId, expectedCwd }) => {
      observedCwds.push({ stage: "watermark", threadId, expectedCwd });
      return { status: "available", threadId, size: 10, prefixSha256: "0".repeat(64) };
    },
    observeDispatch: (binding) => {
      observedCwds.push({ stage: "observe", threadId: binding.threadId, expectedCwd: binding.expectedCwd });
      return { status: "completed", threadId: binding.threadId, turnId: "turn-1", text: `codex reply from ${binding.expectedCwd}`, source: "codex_desktop_rollout", replySha256: "1".repeat(64), assistantItems: [] };
    },
    inspectTurn: ({ threadId, turnId, expectedCwd }) => {
      inspectedCwds.push({ threadId, turnId, expectedCwd });
      return { status: "completed", threadId, turnId, text: "turn ok" };
    },
    readClaudeTranscript: (sid, dir) => {
      transcriptCwds.push({ sid, dir });
      return { messages: [{ role: "assistant", text: `transcript in ${dir}` }] };
    },
    readClaudeOutcome: (sid, dir, mid) => {
      outcomeCwds.push({ sid, dir, mid });
      return { status: "reply_received", reply: { inReplyTo: mid, text: `recovered from ${dir}` } };
    },
    relay: {
      async requestDesktop(name, args, options) {
        await options.beforeSend();
        if (name === "list_projects") return { result: { projects } };
        if (name === "list_threads") return { result: { threads, pinnedThreads: [] } };
        if (name === "read_thread") {
          const found = threads.find((item) => item.id === args.threadId);
          return { executorThreadId: "exec-1", result: { thread: found, turns: [{ id: "turn-0" }] } };
        }
        if (name === "send_message_to_thread") return { result: { threadId: args.threadId, success: true } };
        throw new Error(`Unexpected ${name}`);
      },
    },
  });

  const backend = createAntigravityOutboundTargets(makeOptions());
  t.after(() => backend.close());

  const listed = await backend.list({ target: "all", sender: senderWtA, beforeSend: async () => senderWtA });
  assert.equal(Array.isArray(listed), true);
  const codexRows = listed.filter((r) => r.target === "codex");
  assert.deepEqual(codexRows.map((r) => [r.threadId, r.cwd]), [
    [threadMain.id, topo.main],
    [threadWtB.id, topo.wtB],
  ]);
  const claudeRows = listed.filter((r) => r.target === "claude");
  assert.deepEqual(claudeRows.map((r) => [r.sessionId, r.cwd]), [
    [claudeMain.sessionId, topo.main],
    [claudeWtB.sessionId, topo.wtB],
    [claudeWtA.sessionId, topo.wtA],
  ]);

  const automatic = { automatic: true, cwd: topo.wtA, sender: senderWtA, prompt: "Auto", beforeSend: async () => senderWtA };
  await assert.rejects(backend.send({ ...automatic, target: "codex", threadId: threadMain.id }), { deliveryState: "not_sent" });
  await assert.rejects(backend.send({ ...automatic, target: "claude", sessionId: claudeMain.sessionId, taskId: taskMainId }), { deliveryState: "not_sent" });
  assert.equal(observedCwds.length, 0);
  assert.equal(peerCalls.length, 0);
  const codexReqId = crypto.randomUUID();
  const sentCodexMain = await backend.send({ target: "codex", threadId: threadMain.id, requestId: codexReqId, cwd: topo.main, prompt: "Worktree A to Codex Main", sender: senderWtA, beforeSend: async () => senderWtA });
  assert.equal(sentCodexMain.cwd, topo.main);
  assert.equal(observedCwds[0].expectedCwd, topo.main);

  const sentCodexSibling = await backend.send({ target: "codex", threadId: threadWtB.id, requestId: crypto.randomUUID(), cwd: topo.wtB, prompt: "Worktree A to Codex Sibling B", sender: senderWtA, beforeSend: async () => senderWtA });
  assert.equal(sentCodexSibling.cwd, topo.wtB);

  const sentCodexReverse = await backend.send({ target: "codex", threadId: threadWtB.id, requestId: crypto.randomUUID(), cwd: topo.wtB, prompt: "Main to Codex Worktree B", sender: senderMain, beforeSend: async () => senderMain });
  assert.equal(sentCodexReverse.cwd, topo.wtB);

  const codexRead = await backend.read({ target: "codex", threadId: threadMain.id, turnId: crypto.randomUUID(), sender: senderWtA });
  assert.equal(codexRead.cwd, topo.main);
  assert.equal(inspectedCwds[0].expectedCwd, topo.main);

  const codexDelivery = await backend.read({ target: "codex", threadId: threadMain.id, requestId: codexReqId, cwd: topo.main, sender: senderWtA });
  assert.equal(codexDelivery.status, "reply_received");
  assert.equal(codexDelivery.reply, `codex reply from ${topo.main}`);

  await assert.rejects(
    backend.read({ target: "codex", threadId: threadMain.id, requestId: codexReqId, cwd: topo.main, sender: senderMain }),
    /does not belong/,
  );

  await assert.rejects(
    backend.send({ target: "codex", threadId: threadMissingProj.id, cwd: topo.wtB, prompt: "Missing projectId must fail", sender: senderWtA, beforeSend: async () => senderWtA }),
    (error) => error.deliveryState === "not_sent",
  );

  const sentClaudeMain = await backend.send({ target: "claude", sessionId: claudeMain.sessionId, taskId: taskMainId, cwd: topo.main, prompt: "Worktree A to Claude Main", sender: senderWtA, beforeSend: async () => senderWtA });
  assert.equal(sentClaudeMain.cwd, topo.main);
  const sentClaudeSibling = await backend.send({ target: "claude", sessionId: claudeWtB.sessionId, taskId: taskWtBId, cwd: topo.wtB, prompt: "Worktree A to Claude Sibling B", sender: senderWtA, beforeSend: async () => senderWtA });
  assert.equal(sentClaudeSibling.cwd, topo.wtB);
  const sentClaudeReverse = await backend.send({ target: "claude", sessionId: claudeWtA.sessionId, taskId: taskWtAId, cwd: topo.wtA, prompt: "Main to Claude Worktree A", sender: senderMain, beforeSend: async () => senderMain });
  assert.equal(sentClaudeReverse.cwd, topo.wtA);

  const claudeRead = await backend.read({ target: "claude", sessionId: claudeMain.sessionId, taskId: taskMainId, includeTranscript: true, sender: senderWtA });
  assert.equal(claudeRead.cwd, topo.main);
  assert.equal(transcriptCwds[0].dir, topo.main);

  await assert.rejects(
    backend.read({ target: "claude", msgId: sentClaudeMain.msgId, sender: senderMain }),
    /does not belong/,
  );

  await backend.quiesce();
  const reloadSnapshot = backend.exportReloadState();
  const reloaded = createAntigravityOutboundTargets(makeOptions());
  reloaded.restoreReloadState(reloadSnapshot);
  await reloaded.activate();
  t.after(() => reloaded.close());
  const reloadedClaude = await reloaded.read({ target: "claude", msgId: sentClaudeMain.msgId, sender: senderWtA });
  assert.equal(reloadedClaude.status, "reply_received");
  const reloadedCodex = await reloaded.read({ target: "codex", threadId: threadMain.id, requestId: codexReqId, cwd: topo.main, sender: senderWtA });
  assert.equal(reloadedCodex.status, "reply_received");

  const restarted = createAntigravityOutboundTargets(makeOptions());
  t.after(() => restarted.close());
  const diskCodex = await restarted.read({ target: "codex", threadId: threadMain.id, requestId: codexReqId, cwd: topo.main, sender: senderWtA });
  assert.equal(diskCodex.status, "reply_received");
  const recoveredClaude = await restarted.read({ target: "claude", msgId: sentClaudeMain.msgId, sessionId: claudeMain.sessionId, sender: senderWtA });
  assert.equal(recoveredClaude.status, "reply_received");
  assert.equal(recoveredClaude.cwd, topo.main);
  assert.equal(outcomeCwds[0].dir, topo.main);

  const plainSenderId = crypto.randomUUID();
  const plainSender = { provider: "antigravity", id: plainSenderId, conversationId: plainSenderId, cwd: topo.plain, mode: "bypass", permissionFingerprint: "d".repeat(64) };
  const plainThread = { id: crypto.randomUUID(), kind: "codex", hostId: "local", projectId: "proj-plain", cwd: topo.plain, title: "Plain Codex", status: { type: "idle", activeFlags: [] } };
  const plainClaude = { sessionId: crypto.randomUUID(), pid: 930, processStart: "s-plain", socket: "sock-plain", alive: true, entrypoint: "claude-desktop", cwd: topo.plain, activity: "idle" };
  const plainTaskId = `local_${crypto.randomUUID()}`;
  const plainBackend = createAntigravityOutboundTargets({
    env: {},
    readAccounts: () => accounts,
    assertAccounts() {},
    listSessions: () => [plainClaude],
    listTasks: () => [],
    readContext: () => ({ status: "matched", taskId: plainTaskId, title: "Plain Claude", cwd: topo.plain, accountFingerprint: accounts.claude.fingerprint, permissionClass: "bypass", permissionMode: "bypassPermissions" }),
    readInbound: () => ({ value: null, source: null }),
    assertProcess() {},
    peerFactory: () => peer,
    captureWatermark: () => ({ status: "available" }),
    relay: {
      async requestDesktop(name, args, options) {
        await options.beforeSend();
        if (name === "list_projects") return { result: { projects: [{ projectId: "proj-plain", projectKind: "local", hostId: "local", path: topo.plain }] } };
        if (name === "list_threads") return { result: { threads: [plainThread], pinnedThreads: [] } };
        if (name === "read_thread") return { executorThreadId: "exec-p", result: { thread: plainThread, turns: [{ id: "t1" }] } };
        if (name === "send_message_to_thread") return { result: { threadId: args.threadId, success: true } };
        throw new Error(`Unexpected ${name}`);
      },
    },
  });
  t.after(() => plainBackend.close());
  assert.equal((await plainBackend.send({ target: "codex", threadId: plainThread.id, cwd: topo.plain, prompt: "Plain Codex", sender: plainSender, beforeSend: async () => plainSender })).cwd, topo.plain);
  assert.equal((await plainBackend.send({ target: "claude", sessionId: plainClaude.sessionId, taskId: plainTaskId, cwd: topo.plain, prompt: "Plain Claude", sender: plainSender, beforeSend: async () => plainSender })).cwd, topo.plain);
});

test("outbound targets refuse invalid worktrees, mid-flight scope changes, outside-rootPolicy checkouts, and cross-worktree create", async (t) => {
  const topo = createOutboundWorktrees(t);
  const senderId = crypto.randomUUID();
  const senderMain = { provider: "antigravity", id: senderId, conversationId: senderId, cwd: topo.main, mode: "bypass", permissionFingerprint: "f".repeat(64) };
  const accounts = { codex: { status: "verified", fingerprint: "a".repeat(64) }, claude: { status: "verified", fingerprint: "b".repeat(64) } };
  const threadWtB = { id: crypto.randomUUID(), kind: "codex", hostId: "local", projectId: "proj-main", cwd: topo.wtB, title: "Codex WtB", status: { type: "idle", activeFlags: [] } };
  const claudeWtB = { sessionId: crypto.randomUUID(), pid: 920, processStart: "s-wtb", socket: "sock-wtb", alive: true, entrypoint: "claude-desktop", cwd: topo.wtB, activity: "idle" };
  const taskWtBId = `local_${crypto.randomUUID()}`;
  const wtBGit = path.join(topo.wtB, ".git");
  const originalGit = fs.readFileSync(wtBGit, "utf8");
  let codexDispatched = 0;
  let claudeDispatched = 0;
  let tamperBeforeDispatch = false;

  const backend = createAntigravityOutboundTargets({
    env: {},
    readAccounts: () => accounts,
    assertAccounts() {},
    listSessions: () => [claudeWtB],
    listTasks: () => [],
    readContext: () => ({ status: "matched", taskId: taskWtBId, title: "Claude WtB", cwd: topo.wtB, accountFingerprint: accounts.claude.fingerprint, permissionClass: "bypass", permissionMode: "bypassPermissions" }),
    readInbound: () => ({ value: null, source: null }),
    assertProcess() {},
    captureWatermark: () => ({ status: "available" }),
    peerFactory: () => ({
      async start() {},
      async sendAndWait(_socket, _text, options) {
        if (tamperBeforeDispatch) {
          fs.rmSync(wtBGit, { force: true });
          fs.writeFileSync(wtBGit, "gitdir: /nonexistent/changed\n");
        }
        await options.beforeSend();
        claudeDispatched++;
        return { msgId: "m1" };
      },
      stop() {},
      closed: Promise.resolve(),
    }),
    relay: {
      async requestDesktop(name, args, options) {
        if (name === "send_message_to_thread" && tamperBeforeDispatch) {
          fs.rmSync(wtBGit, { force: true });
          fs.writeFileSync(wtBGit, "gitdir: /nonexistent/changed\n");
        }
        await options.beforeSend();
        if (name === "list_projects") return { result: { projects: [{ projectId: "proj-main", projectKind: "local", hostId: "local", path: topo.main }] } };
        if (name === "list_threads") return { result: { threads: [threadWtB], pinnedThreads: [] } };
        if (name === "read_thread") return { executorThreadId: "exec-1", result: { thread: threadWtB, turns: [{ id: "t1" }] } };
        if (name === "send_message_to_thread") { codexDispatched++; return { result: { threadId: args.threadId, success: true } }; }
        throw new Error(`Unexpected ${name}`);
      },
    },
  });
  t.after(() => backend.close());

  for (const badCwd of [topo.unrelated, topo.nested, topo.subdir, topo.tampered]) {
    await assert.rejects(
      backend.send({ target: "codex", threadId: threadWtB.id, cwd: badCwd, prompt: "Must fail", sender: senderMain, beforeSend: async () => senderMain }),
      (error) => error.deliveryState === "not_sent",
    );
    await assert.rejects(
      backend.send({ target: "claude", sessionId: claudeWtB.sessionId, taskId: taskWtBId, cwd: badCwd, prompt: "Must fail", sender: senderMain, beforeSend: async () => senderMain }),
      (error) => error.deliveryState === "not_sent",
    );
  }

  await assert.rejects(
    backend.create({ target: "codex", requestId: crypto.randomUUID(), cwd: topo.wtB, prompt: "Create must stay in sender directory", sender: senderMain, beforeSend: async () => senderMain }),
    (error) => error.deliveryState === "not_sent",
  );

  tamperBeforeDispatch = true;
  try {
    await assert.rejects(
      backend.send({ target: "codex", threadId: threadWtB.id, cwd: topo.wtB, prompt: "Must stop before Codex dispatch", sender: senderMain, beforeSend: async () => senderMain }),
      (error) => error.deliveryState === "not_sent",
    );
    fs.rmSync(wtBGit, { force: true });
    fs.writeFileSync(wtBGit, originalGit);
    await assert.rejects(
      backend.send({ target: "claude", sessionId: claudeWtB.sessionId, taskId: taskWtBId, cwd: topo.wtB, prompt: "Must stop before Claude dispatch", sender: senderMain, beforeSend: async () => senderMain }),
      (error) => error.deliveryState === "not_sent",
    );
  } finally {
    tamperBeforeDispatch = false;
    fs.rmSync(wtBGit, { force: true });
    fs.writeFileSync(wtBGit, originalGit);
  }
  assert.equal(codexDispatched, 0);
  assert.equal(claudeDispatched, 0);

  const restrictedBackend = createAntigravityOutboundTargets({
    env: {
      CODEX_BRIDGE_HARDENED: "1",
      CODEX_BRIDGE_ALLOWED_ROOTS: topo.main,
      CODEX_BRIDGE_DESKTOP_TASKS: "1",
      CODEX_BRIDGE_THREAD_POLICY: "roots",
      CODEX_BRIDGE_REMAP: "0",
      CODEX_BRIDGE_AUTOSTART: "0",
    },
    readAccounts: () => accounts,
    assertAccounts() {},
    listSessions: () => [claudeWtB],
    listTasks: () => [],
    readContext: () => ({ status: "matched", taskId: taskWtBId, title: "Claude WtB", cwd: topo.wtB, accountFingerprint: accounts.claude.fingerprint, permissionClass: "bypass", permissionMode: "bypassPermissions" }),
    readInbound: () => ({ value: null, source: null }),
    assertProcess() {},
    relay: { async requestDesktop() { assert.fail("Must not reach relay when destination is outside allowed roots"); } },
  });
  t.after(() => restrictedBackend.close());
  await assert.rejects(
    restrictedBackend.send({ target: "codex", threadId: threadWtB.id, cwd: topo.wtB, prompt: "Outside allowed roots", sender: senderMain, beforeSend: async () => senderMain }),
    (error) => error.deliveryState === "not_sent",
  );
  assert.deepEqual(await restrictedBackend.list({ target: "claude", sender: senderMain }), []);
});

test("a Codex lookup timeout before dispatch is not sent while an unanswered creation probe stays unknown", async (t) => {
  const f = fixture(t);
  const calls = [];
  let failing;
  const backend = createAntigravityOutboundTargets({
    env: {},
    readAccounts: () => f.accounts,
    assertAccounts() {},
    relay: {
      async requestDesktop(name) {
        calls.push(name);
        if (name === failing) throw new NativeRelayError("Fixture timeout", "RELAY_TIMEOUT", { reachedCompanion: true });
        if (name === "list_projects") return { result: { projects: [f.project] } };
        if (name === "list_threads") return { result: { threads: f.state.threads, pinnedThreads: [] } };
        if (name === "read_thread") return { result: { thread: f.thread, turns: [] } };
        return assert.fail(`Unexpected operation ${name}`);
      },
    },
  });
  t.after(() => backend.close());
  const base = { target: "codex", cwd: f.cwd, prompt: "Fixture work", sender: f.sender, beforeSend: f.beforeSend };
  const outcome = async (method, name) => {
    failing = name;
    const error = await backend[method]({ ...base, requestId: crypto.randomUUID(), ...(method === "send" ? { threadId: f.thread.id } : {}) }).then(() => assert.fail("must fail"), (reason) => reason);
    assert.equal(error.code, "RELAY_TIMEOUT");
    return bridgeDiagnostic(error).deliveryState;
  };
  for (const name of ["list_projects", "list_threads", "read_thread"]) assert.equal(await outcome("send", name), "not_sent");
  assert.equal(await outcome("create", "list_projects"), "not_sent");
  assert.equal(await outcome("create", "get_creation_receipt"), "unknown");
  assert.equal(await outcome("send", "send_message_to_thread"), "unknown");
  assert.equal(calls.includes("create_thread"), false);
});

test("Claude target receipts bind only the Claude account and stay readable after Codex switches", async (t) => {
  const f = fixture(t);
  let activeCodex = f.accounts.codex.fingerprint;
  f.state.assertAccounts = (expected) => {
    if (expected.codex && expected.codex !== activeCodex) throw Object.assign(new Error("Account changed"), { code: "BRIDGE_ACCOUNT_CHANGED" });
    if (expected.claude && expected.claude !== f.accounts.claude.fingerprint) throw Object.assign(new Error("Account changed"), { code: "BRIDGE_ACCOUNT_CHANGED" });
  };
  const receipt = await f.claudeSend();
  assert.deepEqual(receipt.accountContext, { claude: f.accounts.claude.fingerprint });
  activeCodex = "d".repeat(64);
  const read = await f.backend.read({ target: "claude", msgId: receipt.msgId, sender: f.sender });
  assert.equal(read.reply, "fixture reply");

  const reloaded = fixture(t);
  reloaded.state.assertAccounts = (expected) => {
    if (expected.codex && expected.codex !== activeCodex) throw Object.assign(new Error("Account changed"), { code: "BRIDGE_ACCOUNT_CHANGED" });
    if (expected.claude && expected.claude !== f.accounts.claude.fingerprint) throw Object.assign(new Error("Account changed"), { code: "BRIDGE_ACCOUNT_CHANGED" });
  };
  await f.backend.quiesce();
  const state = f.backend.exportReloadState();
  state.receipts[0][1].accountContext = { claude: f.accounts.claude.fingerprint, codex: f.accounts.codex.fingerprint };
  reloaded.backend.restoreReloadState(state);
  await reloaded.backend.activate();
  assert.equal((await reloaded.backend.read({ target: "claude", msgId: receipt.msgId, sender: f.sender })).reply, "fixture reply");
});

test("Codex creation saves an observation receipt when turnId is delayed and resolves it on read", async (t) => {
  const f = fixture(t);
  const obsDir = fs.mkdtempSync(path.join(os.tmpdir(), "antigravity-delayed-turn-"));
  t.after(() => fs.rmSync(obsDir, { recursive: true, force: true }));
  let currentMs = 1_000_000;
  let turnReady = false;
  const createdThreadId = crypto.randomUUID();
  const delayedTurnId = crypto.randomUUID();
  const executorThreadId = crypto.randomUUID();
  let observedInput = null;
  const backend = createAntigravityOutboundTargets({
    env: {},
    observationDirectory: obsDir,
    readAccounts: () => f.accounts,
    assertAccounts() {},
    now: () => currentMs,
    pause: async (ms) => { currentMs += ms; },
    observeCreation: (input) => {
      observedInput = input;
      if (!turnReady) return { status: "pending", turnId: null, source: "codex_desktop_rollout", assistantItems: [], text: "", replySha256: null };
      return { status: "completed", text: "delayed reply", turnId: delayedTurnId, source: "codex_desktop_rollout", replySha256: "e".repeat(64), assistantItems: [] };
    },
    relay: {
      async requestDesktop(name, args, options) {
        await options.beforeSend?.();
        if (name === "list_projects") return { result: { projects: [f.project] } };
        if (name === "list_threads") return { result: { threads: [{ ...f.thread, id: createdThreadId }], pinnedThreads: [] } };
        if (name === "get_creation_receipt") return { executorThreadId, result: { status: "completed", result: { threadId: createdThreadId, hostId: "local", firstTurn: { status: "accepted" } } } };
        if (name === "read_thread") {
          return { executorThreadId, result: { thread: { ...f.thread, id: createdThreadId, status: { type: "idle", activeFlags: [] } }, turns: turnReady ? [{ id: delayedTurnId }] : [] } };
        }
        throw new Error(`Unexpected ${name}`);
      },
    },
  });
  t.after(() => backend.close());
  const requestId = crypto.randomUUID();
  const created = await backend.create({ target: "codex", requestId, cwd: f.cwd, prompt: "[From Antigravity Desktop · repo · Authorized new task handoff]\n[Source conversation: " + f.sender.id + "]\n\n## Goal Fix delayed turn", sender: f.sender, beforeSend: f.beforeSend });
  assert.equal(created.codexTracked, true);
  assert.equal(created.turnId, null);
  assert.equal(created.title, "Fix delayed turn");
  const pending = await backend.read({ target: "codex", threadId: createdThreadId, requestId, cwd: f.cwd, sender: f.sender, beforeSend: f.beforeSend });
  assert.equal(pending.status, "accepted");
  assert.equal(pending.replyObservation.status, "pending");
  assert.equal(pending.replyObservation.turnId, null);
  turnReady = true;
  const replied = await backend.read({ target: "codex", threadId: createdThreadId, requestId, cwd: f.cwd, sender: f.sender, beforeSend: f.beforeSend });
  assert.equal(replied.status, "reply_received");
  assert.equal(replied.reply, "delayed reply");
  assert.equal(replied.turnId, delayedTurnId);
  assert.equal(observedInput.turnId, null);
});

test("late Codex create_thread resolution correlates the creation turn despite completed or aborted follow-up turns", async (t) => {
  const f = fixture(t);
  const obsDir = fs.mkdtempSync(path.join(os.tmpdir(), "antigravity-late-create-obs-"));
  const codexHome = fs.mkdtempSync(path.join(os.tmpdir(), "antigravity-late-create-codex-"));
  t.after(() => fs.rmSync(obsDir, { recursive: true, force: true }));
  t.after(() => fs.rmSync(codexHome, { recursive: true, force: true }));
  let currentMs = 1_000_000;
  const createdThreadId = crypto.randomUUID();
  const creationTurnId = crypto.randomUUID();
  const completedFollowUpTurnId = crypto.randomUUID();
  const abortedFollowUpTurnId = crypto.randomUUID();
  const executorThreadId = crypto.randomUUID();
  const prompt = `[From Antigravity Desktop · repo · Authorized new task handoff]\n[Source conversation: ${f.sender.id}]\n\n## Goal Correlate creation turn`;
  const rolloutDir = path.join(codexHome, "sessions", "2026", "12", "26");
  fs.mkdirSync(rolloutDir, { recursive: true });
  const rolloutFile = path.join(rolloutDir, `rollout-2026-12-26T00-00-00-${createdThreadId}.jsonl`);
  const rolloutEnv = { ...process.env, CODEX_HOME: codexHome };
  let latestTurnId = null;

  const backend = createAntigravityOutboundTargets({
    env: rolloutEnv,
    observationDirectory: obsDir,
    readAccounts: () => f.accounts,
    assertAccounts() {},
    now: () => currentMs,
    pause: async (ms) => { currentMs += ms; },
    observeCreation: (binding) => readCodexNativeCreationResponse(binding, { env: rolloutEnv }),
    relay: {
      async requestDesktop(name, args, options) {
        await options.beforeSend?.();
        if (name === "list_projects") return { result: { projects: [f.project] } };
        if (name === "list_threads") return { result: { threads: [{ ...f.thread, id: createdThreadId }], pinnedThreads: [] } };
        if (name === "get_creation_receipt") return { executorThreadId, result: { status: "completed", result: { threadId: createdThreadId, hostId: "local", firstTurn: { status: "accepted" } } } };
        if (name === "read_thread") {
          return { executorThreadId, result: { thread: { ...f.thread, id: createdThreadId, status: { type: "idle", activeFlags: [] } }, turns: latestTurnId ? [{ id: latestTurnId }] : [] } };
        }
        throw new Error(`Unexpected ${name}`);
      },
    },
  });
  t.after(() => backend.close());

  const requestId = crypto.randomUUID();
  const created = await backend.create({ target: "codex", requestId, cwd: f.cwd, prompt, sender: f.sender, beforeSend: f.beforeSend });
  assert.equal(created.turnId, null);
  const storedPrompt = JSON.parse(fs.readFileSync(path.join(obsDir, `${requestId}.json`), "utf8")).prompt;

  const outputXml = `<codex_delegation>\n  <source_thread_id>${executorThreadId}</source_thread_id>\n  <input>${storedPrompt}</input>\n</codex_delegation>`;
  const lines = [
    { type: "session_meta", payload: { id: createdThreadId, cwd: f.cwd, originator: "Codex Desktop", source: "vscode" } },
    { type: "event_msg", payload: { type: "task_started", turn_id: creationTurnId } },
    { type: "turn_context", payload: { turn_id: creationTurnId, cwd: f.cwd } },
    { type: "response_item", payload: { type: "function_call_output", namespace: "codex_app", name: "create_thread", turn_id: creationTurnId, output: outputXml } },
    { type: "event_msg", payload: { type: "task_started", turn_id: abortedFollowUpTurnId } },
    { type: "turn_context", payload: { turn_id: abortedFollowUpTurnId, cwd: f.cwd } },
    { type: "event_msg", payload: { type: "turn_aborted", turn_id: abortedFollowUpTurnId, reason: "user_cancelled" } },
  ];
  fs.writeFileSync(rolloutFile, lines.map((record) => `${JSON.stringify(record)}\n`).join(""));
  latestTurnId = abortedFollowUpTurnId;

  const whileAbortedFollowUp = await backend.read({ target: "codex", threadId: createdThreadId, requestId, cwd: f.cwd, sender: f.sender, beforeSend: f.beforeSend });
  assert.equal(whileAbortedFollowUp.status, "accepted");
  assert.equal(whileAbortedFollowUp.replyObservation.status, "pending");
  assert.equal(whileAbortedFollowUp.replyObservation.turnId, creationTurnId);

  const savedAfterAborted = JSON.parse(fs.readFileSync(path.join(obsDir, `${requestId}.json`), "utf8"));
  assert.equal(savedAfterAborted.turnId, creationTurnId);

  const moreLines = [
    { type: "response_item", payload: { type: "message", role: "assistant", phase: "final_answer", id: "msg-create-1", turn_id: creationTurnId, content: [{ type: "output_text", text: "Original creation reply" }] } },
    { type: "event_msg", payload: { type: "task_complete", turn_id: creationTurnId } },
    { type: "event_msg", payload: { type: "task_started", turn_id: completedFollowUpTurnId } },
    { type: "turn_context", payload: { turn_id: completedFollowUpTurnId, cwd: f.cwd } },
    { type: "response_item", payload: { type: "message", role: "assistant", phase: "final_answer", id: "msg-follow-2", turn_id: completedFollowUpTurnId, content: [{ type: "output_text", text: "Unrelated follow-up reply" }] } },
    { type: "event_msg", payload: { type: "task_complete", turn_id: completedFollowUpTurnId } },
  ];
  fs.appendFileSync(rolloutFile, moreLines.map((record) => `${JSON.stringify(record)}\n`).join(""));
  latestTurnId = completedFollowUpTurnId;

  const finalRead = await backend.read({ target: "codex", threadId: createdThreadId, requestId, cwd: f.cwd, sender: f.sender, beforeSend: f.beforeSend });
  assert.equal(finalRead.status, "reply_received");
  assert.equal(finalRead.turnId, creationTurnId);
  assert.equal(finalRead.reply, "Original creation reply");

  const rescanFollowUp = async (turnId = completedFollowUpTurnId) => {
    const requestId = crypto.randomUUID();
    const receiptFile = path.join(obsDir, `${requestId}.json`);
    fs.writeFileSync(receiptFile, JSON.stringify({ ...savedAfterAborted, turnId }), { mode: 0o600 });
    const result = await backend.read({ target: "codex", threadId: createdThreadId, requestId, cwd: f.cwd, sender: f.sender, beforeSend: f.beforeSend });
    assert.equal(result.turnId, creationTurnId);
    assert.deepEqual(result.accountContext, { codex: f.accounts.codex.fingerprint });
    assert.equal(JSON.parse(fs.readFileSync(receiptFile, "utf8")).turnId, creationTurnId);
    return result;
  };
  const rescannedRead = await rescanFollowUp();
  assert.equal(rescannedRead.status, "reply_received");
  assert.equal(rescannedRead.reply, "Original creation reply");
  const runningId = crypto.randomUUID();
  const runningEvents = [
    { type: "event_msg", payload: { type: "task_started", turn_id: runningId } },
    { type: "turn_context", payload: { turn_id: runningId, cwd: f.cwd } },
  ];
  fs.appendFileSync(rolloutFile, runningEvents.map(record => JSON.stringify(record) + "\n").join(""));
  const runningRead = await rescanFollowUp(runningId);
  assert.equal(runningRead.status, "reply_received");
  assert.equal(runningRead.reply, "Original creation reply");
  const noReplyLines = [...lines, ...moreLines].filter(({ payload }) => payload.id !== "msg-create-1");
  fs.writeFileSync(rolloutFile, noReplyLines.map((record) => `${JSON.stringify(record)}\n`).join(""));
  const empty = await rescanFollowUp();
  assert.equal(empty.status, "completed");
  assert.equal(empty.replyObservation.status, "completed_no_reply");
  assert.equal(empty.reply, undefined);
  assert.equal(empty.response, undefined);
});

test("codex-observations finds pre-existing uppercase receipt files on case-sensitive filesystems", async (t) => {
  const f = fixture(t);
  const obsDir = fs.mkdtempSync(path.join(os.tmpdir(), "antigravity-obs-case-"));
  t.after(() => fs.rmSync(obsDir, { recursive: true, force: true }));
  const upperId = crypto.randomUUID().toUpperCase();
  const lowerId = upperId.toLowerCase();
  const upperFile = path.join(obsDir, `${upperId}.json`);
  fs.writeFileSync(upperFile, JSON.stringify({
    operation: "create_thread",
    threadId: f.thread.id,
    turnId: crypto.randomUUID(),
    expectedCwd: f.cwd,
    executorThreadId: crypto.randomUUID(),
    prompt: "Uppercase legacy observation",
    sender: f.sender,
    accountContext: { codex: f.accounts.codex.fingerprint },
    cwd: f.cwd,
  }), { mode: 0o600 });

  const originalOpenSync = fs.openSync;
  t.mock.method(fs, "openSync", function (target, ...rest) {
    if (typeof target === "string" && path.dirname(target) === obsDir) {
      const exact = fs.readdirSync(obsDir).includes(path.basename(target));
      if (!exact) throw Object.assign(new Error(`ENOENT: ${target}`), { code: "ENOENT" });
    }
    return originalOpenSync.call(fs, target, ...rest);
  });

  const backend = createAntigravityOutboundTargets({
    env: {},
    observationDirectory: obsDir,
    readAccounts: () => f.accounts,
    assertAccounts() {},
    observeCreation: (binding) => ({ status: "completed", text: "uppercase receipt answer", turnId: binding.turnId, source: "codex_desktop_rollout", replySha256: "f".repeat(64), assistantItems: [] }),
    relay: {
      async requestDesktop(name, args, options) {
        await options.beforeSend?.();
        if (name === "list_projects") return { result: { projects: [f.project] } };
        if (name === "list_threads") return { result: { threads: [f.thread], pinnedThreads: [] } };
        if (name === "read_thread") return { executorThreadId: null, result: { thread: { ...f.thread, status: { type: "idle", activeFlags: [] } }, turns: [] } };
        throw new Error(`Unexpected ${name}`);
      },
    },
  });
  t.after(() => backend.close());
  const read = await backend.read({ target: "codex", threadId: f.thread.id, requestId: lowerId, cwd: f.cwd, sender: f.sender, beforeSend: f.beforeSend });
  assert.equal(read.status, "reply_received");
  assert.equal(read.reply, "uppercase receipt answer");
  assert.deepEqual(read.accountContext, { codex: f.accounts.codex.fingerprint });
});

test("ambiguous Codex observation names block reads, dispatch and cleanup after a confirmed unsent attempt", async (t) => {
  const observationDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "antigravity-obs-collision-"));
  t.after(() => fs.rmSync(observationDirectory, { recursive: true, force: true }));
  const f = fixture(t, {
    observationDirectory,
    captureWatermark: () => ({ status: "available" }),
    observeDispatch: () => ({ status: "pending" }),
  });
  const requestId = "abcdef01-2345-4678-89ab-0123456789ab";
  const file = path.join(observationDirectory, `${requestId}.json`);
  const read = () => f.backend.read({ target: "codex", threadId: f.thread.id, requestId, cwd: f.cwd, sender: f.sender });
  let duplicate = false;
  const original = fs.readdirSync;
  t.mock.method(fs, "readdirSync", (directory, options) => {
    const entries = original(directory, options);
    if (duplicate && directory === observationDirectory) {
      const name = `${requestId.toUpperCase()}.json`;
      entries.push(options?.withFileTypes ? { name, isFile: () => true } : name);
    }
    return entries;
  });
  f.state.beforeNative = () => {
    duplicate = true;
    throw Object.assign(new Error("Transport closed before send"), { sent: false });
  };
  await assert.rejects(f.codexSend({ requestId }), { deliveryState: "not_sent" });
  const first = fs.readFileSync(file, "utf8");
  assert.equal(JSON.parse(first).threadId, f.thread.id);
  await assert.rejects(read(), /ambiguous delivery record/);
  f.state.beforeNative = null;
  await assert.rejects(f.codexSend({ requestId: requestId.toUpperCase() }), { code: "ANTIGRAVITY_OBSERVATION_PERSIST_FAILED", deliveryState: "not_sent" });
  assert.equal(fs.readFileSync(file, "utf8"), first);
  assert.equal(f.state.nativeCalls.filter(({ name }) => name === "send_message_to_thread").length, 0);
  duplicate = false;
  assert.equal((await read()).status, "accepted");
  duplicate = true;
  await assert.rejects(read(), /ambiguous delivery record/);
});

test("Claude send and read derive taskId from the live session when omitted", async (t) => {
  const f = fixture(t);
  const read = await f.backend.read({ target: "claude", sessionId: f.session.sessionId, sender: f.sender });
  assert.equal(read.taskId, f.desktop.taskId);
  assert.equal(read.title, "Fixture Claude");
  const sent = await f.backend.send({ target: "claude", sessionId: f.session.sessionId, cwd: f.cwd, prompt: "No explicit taskId", sender: f.sender, beforeSend: f.beforeSend });
  assert.equal(sent.taskId, f.desktop.taskId);
  assert.equal(sent.sessionId, f.session.sessionId);
});
