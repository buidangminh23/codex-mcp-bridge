import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createSessionDestinations } from "../src/fleet-session-destination.mjs";
import { handleFleetSessionRequest } from "../src/fleet-session-receiver.mjs";
import { hash, SessionReceipts, targetSlot } from "../src/fleet-session-protocol.mjs";
import { listFleetSessions } from "../src/fleet-sessions.mjs";
import { NativeDesktopRelay } from "../src/native-relay.mjs";
import { readTranscriptOutcome } from "../src/peer-protocol.mjs";

const digest = value => createHash("sha256").update(value).digest("hex");
const providers = ["codex", "claude", "antigravity"];

function isolatedEnv(t, key, value) {
  const original = process.env[key];
  process.env[key] = value;
  t.after(() => {
    if (original === undefined) delete process.env[key];
    else process.env[key] = original;
  });
}

function fixture(t, overrides = {}) {
  const cwd = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "fleet-recipient-")));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const controls = { busy: false, account: "recipient", writes: [], prepared: [], rotate: false, substitute: false, nativeCwd: cwd };
  const taskId = randomUUID(), executor = randomUUID(), instanceId = randomUUID(), turn = randomUUID();
  let sidecarReceipt, peerMessage;
  const account = () => ({ status: "verified", fingerprint: digest(controls.account) });
  const status = () => controls.activity ?? (controls.busy ? "active" : "idle");
  const thread = () => ({ id: taskId, cwd: controls.nativeCwd, kind: "codex", hostId: "local", projectId: "project", title: "Existing task",
    status: { type: status(), activeFlags: controls.waiting ? [controls.waiting] : [] } });
  const agRow = () => ({ conversationId: taskId, projectId: "project", cwd: controls.nativeCwd, surface: "desktop",
    status: controls.waiting ?? controls.activity ?? (controls.busy ? "busy" : "CASCADE_RUN_STATUS_IDLE"), title: "Existing task" });
  function wrote(text) {
    assert.equal(controls.prepared.length, 1);
    controls.writes.push(text);
    if (controls.failAfterWrite) throw Object.assign(new Error("The connection closed"), { deliveryState: "unknown" });
  }
  const api = createSessionDestinations({
    accounts: () => ({ codex: account(), claude: account() }),
    codex: { async requestDesktop(op, args, opts) {
      await opts.beforeSend();
      let result;
      if (op === "list_projects") result = { projects: [{ projectId: "project", hostId: "local", projectKind: "local", path: controls.savedCwd || controls.nativeCwd }] };
      if (op === "list_threads") result = { pinnedThreads: [], threads: [thread()] };
      if (op === "read_thread") {
        const row = thread();
        if (controls.readFlag) row.status.activeFlags.push(controls.readFlag);
        result = { thread: row, turns: controls.turnId ? [{ id: controls.turnId, status: controls.turnStatus }] : [] };
      }
      if (op === "send_message_to_thread") { wrote(args.prompt); result = { threadId: taskId, status: "accepted" }; }
      return { result, executorThreadId: executor };
    } },
    watermark: ({ expectedCwd }) => { assert.equal(expectedCwd, controls.nativeCwd); return { status: "available" }; },
    observe: ({ expectedCwd, previousTurnId }) => {
      assert.equal(expectedCwd, controls.nativeCwd);
      const text = controls.codexText ?? "native response";
      return { status: "completed", threadId: taskId, turnId: previousTurnId ?? turn, text, ...(previousTurnId ? { responseScope: "same_turn_final" } : {}),
        replySha256: digest(controls.substitute ? "another" : text.replace(/\r\n?/g, "\n").normalize("NFC")) };
    },
    claudeAccount: account,
    claudeProfiles: () => [],
    claudeSessions: () => [{ sessionId: taskId, entrypoint: "claude-desktop", alive: true, pid: 11, processStart: "native-process", socket: controls.socket ?? "native-socket", cwd: controls.nativeCwd, activity: controls.waiting ?? status() }],
    claudeContext: () => ({ status: "matched", accountFingerprint: account().fingerprint, taskId: "local_" + taskId, cwd: controls.nativeCwd, title: "Existing task", permissionClass: "bypass" }),
    assertProcess() {}, inbound: directory => { assert.equal(directory, controls.nativeCwd); return { value: controls.inbound ?? "accept" }; },
    peer: () => ({
      start() {}, stop() {},
      async sendAndWait(socket, text, options) {
        assert.equal(options.transcriptSession.sessionId, taskId);
        assert.equal(options.allowConcurrentReplies, true);
        assert.equal(options.accountContext.claude, account().fingerprint);
        const msgId = randomUUID();
        await options.onPrepared(msgId, controls.deliveryProof);
        try { await options.beforeSend(); } catch (error) { error.sent = false; throw error; }
        wrote(text);
        peerMessage = msgId;
        return { msgId, ...(controls.delivery && options.timeoutMs >= 1000 ? { delivery: controls.delivery } : {}) };
      },
    }),
    now: () => Date.now() + (controls.elapsed ?? 0),
    claudeReply: (id, directory, msgId) => {
      assert.equal(directory, controls.nativeCwd);
      if (controls.silent) return controls.arrived ? null : { status: "missing" };
      if (controls.apiError) return { status: "interrupted", reasonCode: "CLAUDE_RECIPIENT_API_ERROR", inReplyTo: msgId, reason: "Claude stopped with an API error" };
      return { status: "reply_received", reply: { inReplyTo: controls.substitute ? randomUUID() : peerMessage, text: "native response", absorbed: controls.absorbed } };
    },
    antigravity: async request => {
      if (request.operation === "fleet-status") return { instanceId: controls.rotate ? randomUUID() : instanceId };
      assert.equal(request.instanceId, instanceId);
      if (request.operation === "list") return [agRow()];
      if (request.operation === "read") return agRow();
      if (request.operation === "send") {
        assert.equal(request.expectedProjectId, "project");
        if (controls.waiting) throw Object.assign(new Error("Conversation is awaiting input"), { deliveryState: "not_sent" });
        wrote(request.prompt);
        assert.equal(request.cwd, controls.nativeCwd);
        sidecarReceipt = { requestId: request.requestId, conversationId: taskId, cwd: controls.nativeCwd, sender: request.sender, status: controls.sidecarStatus ?? "accepted" };
        return sidecarReceipt;
      }
      if (controls.sidecarFailure) return { ...sidecarReceipt, ...controls.sidecarFailure };
      return { ...sidecarReceipt, status: "reply_received", result: { reply: "native response" }, replyObservation: { status: "reply_received", replySha256: digest(controls.substitute ? "another" : "native response") } };
    },
    ...overrides,
  });
  async function inputFor(source, destination) {
    const { sessions } = await api.listSessionTargets(cwd);
    const target = sessions.find(item => item.agent === destination);
    assert.equal(target.id, taskId);
    return { cwd, target, requestId: randomUUID(), prompt: "Read the current platform.", sender: { agent: source, id: randomUUID(), mode: "bypass", host: "test-pc", account: digest("source-account") },
      check() {}, onPrepared: binding => controls.prepared.push(binding) };
  }
  return { api, controls, cwd, inputFor };
}

test("a Claude API error ends the handoff with its reason", async t => {
  const { api, controls, inputFor } = fixture(t);
  controls.apiError = true;
  const input = await inputFor("codex", "claude");
  const sent = await api.dispatchSession(input);
  assert.deepEqual(await api.readSessionReply({ ...input, receipt: sent.adapterReceipt }), { status: "failed", output: "Claude stopped with an API error" });
});

test("a message the receiving Claude session turned away ends the handoff", async t => {
  const { api, controls, inputFor } = fixture(t);
  for (const status of ["refused", "denied", "expired", "dropped"]) {
    controls.prepared.length = 0;
    controls.delivery = { status, reason: status === "denied" ? "The user declined it" : "" };
    const sent = await api.dispatchSession(await inputFor("codex", "claude"));
    assert.equal(sent.status, "failed", status);
    assert.equal(sent.output, status === "denied" ? "The user declined it" : `Claude reported this message as ${status}`);
  }
  controls.prepared.length = 0;
  controls.delivery = { status: "delivered", reason: "" };
  assert.equal((await api.dispatchSession(await inputFor("codex", "claude"))).status, "running");
});

test("a Claude message that never reached an idle session stops counting as running", async t => {
  const { api, controls, inputFor } = fixture(t);
  const input = await inputFor("codex", "claude");
  const sent = await api.dispatchSession(input);
  const status = async () => (await api.readSessionReply({ ...input, receipt: sent.adapterReceipt })).status;
  controls.silent = true;
  assert.equal(await status(), "running");
  const { sentAt, ...older } = sent.adapterReceipt;
  assert.equal(typeof sentAt, "number");
  assert.equal((await api.readSessionReply({ ...input, receipt: older })).status, "uncertain");
  controls.elapsed = 61000;
  assert.equal(await status(), "uncertain");
  controls.busy = true;
  assert.equal(await status(), "running");
  Object.assign(controls, { busy: false, arrived: true });
  assert.equal(await status(), "running");
  const legacy = { ...input, receipt: older, reservedAt: sentAt };
  assert.equal((await api.readSessionReply(legacy)).status, "running");
  controls.elapsed = 1800001;
  assert.equal((await api.readSessionReply(legacy)).status, "uncertain");
});

async function claudeReceiver(t, overrides) {
  const { cwd, api, controls, inputFor } = fixture(t, overrides);
  isolatedEnv(t, "CLAUDE_CONFIG_DIR", cwd);
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const input = await inputFor("codex", "claude");
  const { sender, target, requestId, prompt } = input;
  sender.cwd = cwd;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fleet-claude-receipts-"));
  const store = new SessionReceipts("receiver", dir);
  t.after(() => { store.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const adapters = { ...api, dispatchSession: args => api.dispatchSession({ ...args, onPrepared(receipt) {
    args.onPrepared(receipt);
    input.onPrepared(receipt);
  } }) };
  const request = (action, changes = {}) => handleFleetSessionRequest({
    version: 1, nonce: randomUUID(), cwd, repository: "origin/repo", action, agent: "claude",
    sender, target, requestId, prompt, includeFreeBytes: false, ...changes,
  }, { authorize: () => cwd, identify: () => "origin/repo", adapters, receipts: () => Object.assign(Object.create(store), { close() {} }), env: {} });
  return { cwd, request, input, controls, adapters };
}

test("a late verified Claude transcript unlocks only a distinct follow-up from the original Fleet sender", async t => {
  const deliveryProof = digest("verified peer message");
  let answer;
  const { request, controls, input, adapters } = await claudeReceiver(t, {
    claudeReply(id, cwd, msgId, options) {
      assert.equal(id, input.target.id);
      assert.equal(cwd, input.cwd);
      assert.equal(msgId, controls.prepared[0].msgId);
      assert.deepEqual(options, { reportMissing: true, deliveryProof, targetSocket: "native-socket" });
      return answer;
    },
  });
  Object.assign(controls, { busy: true, deliveryProof });
  const other = { ...input.sender, id: randomUUID() };
  const inspect = sender => request("inspect", { sender, sessionId: input.target.id });
  const initial = await request("send");
  assert.equal(initial.status, "running");
  assert.equal((await inspect(input.sender)).targets.length, 0);
  await assert.rejects(request("read", { sender: other }), { code: "FLEET_SESSION_OWNER" });
  const msgId = controls.prepared[0].msgId;
  const verified = { status: "delivered", source: "transcript", inReplyTo: msgId };
  for (answer of [{ ...verified, source: "peer" }, { ...verified, inReplyTo: randomUUID() }]) {
    assert.deepEqual(await request("read"), initial);
    assert.equal((await inspect(input.sender)).targets.length, 0);
  }
  const gate = Promise.withResolvers();
  const started = Promise.withResolvers();
  const read = adapters.readSessionReply;
  adapters.readSessionReply = async args => {
    const stale = await read(args);
    started.resolve();
    await gate.promise;
    return stale;
  };
  const stale = request("read");
  try {
    await Promise.race([started.promise, stale]);
    adapters.readSessionReply = read;
    answer = verified;
    const refreshed = await request("read");
    assert.deepEqual(refreshed, initial);
    assert.doesNotMatch(JSON.stringify(refreshed), new RegExp(deliveryProof + "|native-socket|adapterReceipt|confirmed"));
  } finally { gate.resolve(); await stale; }
  assert.equal((await inspect(input.sender)).targets.length, 1);
  assert.equal((await inspect(other)).targets.length, 0);
  assert.equal((await request("inspect")).targets.length, 0);
  await assert.rejects(request("send", { sender: other, requestId: randomUUID(), prompt: "different" }), { code: "FLEET_SESSION_BUSY" });
  await assert.rejects(request("send", { requestId: randomUUID() }), { code: "FLEET_SESSION_BUSY" });
  assert.equal(controls.writes.length, 1);
  controls.prepared.length = 0;
  assert.equal((await request("send", { requestId: randomUUID(), prompt: "distinct follow-up" })).status, "running");
  assert.equal(controls.writes.length, 2);
});

for (const scenario of ["held", "unconfirmed write", "legacy", "invalid proof"]) {
  test("late Claude transcript confirmation stays disabled for " + scenario, async t => {
    const { request, controls, input } = await claudeReceiver(t, {
      claudeReply(id, cwd, msgId, options) {
        assert.deepEqual(options, { reportMissing: true });
        return { status: "delivered", source: "transcript", inReplyTo: msgId };
      },
    });
    controls.busy = true;
    if (scenario !== "legacy") controls.deliveryProof = scenario === "invalid proof" ? "invalid" : digest("message");
    if (scenario === "held") controls.delivery = { status: "held" };
    if (scenario === "unconfirmed write") controls.failAfterWrite = true;
    assert.equal((await request("send")).status, controls.failAfterWrite ? "uncertain" : "running");
    for (let i = 0; i < 2; i++) {
      assert.equal((await request("read")).status, "running");
      assert.equal((await request("inspect", { sessionId: input.target.id })).targets.length, 0);
    }
    assert.equal(controls.writes.length, 1);
  });
}

for (const inspectFirst of [false, true]) {
  test("a late Claude acknowledgement is checked automatically before " + (inspectFirst ? "named inspection" : "a direct Fleet follow-up"), async t => {
    let arrived = false;
    let observed = 0;
    let originalId;
    const { request, controls, input } = await claudeReceiver(t, {
      claudeReply(id, cwd, msgId, options) {
        if (msgId !== (originalId ?? controls.prepared[0].msgId)) return null;
        assert.equal(options.deliveryProof, controls.deliveryProof);
        observed++;
        return arrived ? { status: "delivered", source: "transcript", inReplyTo: msgId } : null;
      },
    });
    Object.assign(controls, { busy: true, deliveryProof: digest("late") });
    assert.equal((await request("send")).status, "running");
    originalId = controls.prepared[0].msgId;
    controls.prepared.length = 0;
    const before = observed;
    const other = { ...input.sender, id: randomUUID() };
    const inspect = sender => request("inspect", { sender, sessionId: input.target.id });
    arrived = true;
    assert.equal((await inspect(other)).targets.length, 0);
    assert.equal((await request("inspect")).targets.length, 0);
    assert.equal(observed, before);
    if (inspectFirst) assert.equal((await inspect(input.sender)).targets.length, 1);
    const next = { requestId: randomUUID(), prompt: "update while busy" };
    assert.equal((await request("send", next)).status, "running");
    assert.equal((await request("send", next)).status, "running");
    assert.equal(controls.writes.length, 2);
    assert.equal(observed, before + 1);
    assert.equal((await request("read")).status, "running");
    assert.equal(observed, before + 2);
  });
}

test("a late Claude proof respects waiting flags, process socket continuity and idle reply expiry", async t => {
  let changed = false;
  let replied = false;
  const { request, controls, input } = await claudeReceiver(t, {
    claudeReply(id, cwd, msgId) {
      if (changed) controls.socket = "replaced";
      return replied ? { status: "reply_received", reply: { inReplyTo: msgId, text: "final answer" } }
        : { status: "delivered", source: "transcript", inReplyTo: msgId };
    },
  });
  Object.assign(controls, { busy: true, deliveryProof: digest("message") });
  await request("send");
  controls.waiting = "waitingOnApproval";
  assert.equal((await request("read")).status, "running");
  const visible = async () => (await request("inspect", { sessionId: input.target.id })).targets.length;
  assert.equal(await visible(), 0);
  controls.waiting = null;
  changed = true;
  await assert.rejects(request("read"), /socket changed/);
  changed = false;
  await assert.rejects(request("read"), /socket changed/);
  assert.equal(await visible(), 0);
  controls.socket = "native-socket";
  controls.busy = false;
  t.mock.timers.tick(1800001);
  assert.equal((await request("read")).status, "uncertain");
  replied = true;
  const completed = await request("read");
  assert.equal(completed.status, "completed");
  assert.equal(completed.output, "final answer");
  assert.doesNotMatch(JSON.stringify(completed), /deliveryProof|targetSocket|native-socket/);
  assert.equal(controls.writes.length, 1);
});

test("a delivered but unanswered message cannot occupy an idle Claude slot forever or cause a second write", async t => {
  const { request, controls } = await claudeReceiver(t);
  assert.equal((await request("send")).status, "running");
  Object.assign(controls, { silent: true, arrived: true });
  t.mock.timers.tick(1800000);
  assert.equal((await request("read")).status, "running");
  controls.busy = true;
  t.mock.timers.tick(1);
  assert.equal((await request("read")).status, "running");
  controls.busy = false;
  const stalled = await request("read");
  assert.equal(stalled.status, "uncertain");
  assert.match(stalled.output, /no verified reply/i);
  assert.equal((await request("inspect")).targets.length, 0);
  t.mock.timers.tick(121000);
  assert.equal((await request("inspect")).targets.length, 1);
  t.mock.timers.tick(86400000);
  assert.equal((await request("send")).status, "uncertain");
  controls.silent = false;
  const late = await request("read");
  assert.equal(late.status, "completed");
  assert.equal(late.output, "native response");
  assert.equal(controls.writes.length, 1);
});

test("an idle Claude session with an absent or unreadable transcript releases its slot and recovers a late reply without another write", async t => {
  const { cwd, controls, input, request } = await claudeReceiver(t, { claudeReply: readTranscriptOutcome });
  const read = () => request("read");
  const visible = async () => (await request("inspect")).targets.length;
  assert.equal((await request("send")).status, "running");
  const [receipt] = controls.prepared;
  const directory = path.join(cwd, "projects", cwd.replace(/[^a-zA-Z0-9]/g, "-"));
  const file = path.join(directory, input.target.id + ".jsonl");
  assert.equal((await read()).status, "running");
  t.mock.timers.tick(61000);
  const missing = await read();
  assert.equal(missing.status, "uncertain");
  assert.match(missing.output, /missing/i);
  assert.equal(await visible(), 0);
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(file, "");
  const resolved = fs.realpathSync.native(file);
  const original = fs.openSync;
  const blocked = t.mock.method(fs, "openSync", (candidate, ...args) => {
    if (candidate === resolved) throw Object.assign(new Error("File is locked"), { code: "EACCES" });
    return original(candidate, ...args);
  });
  const unreadable = await read();
  assert.ok(blocked.mock.calls.some(call => call.arguments[0] === resolved));
  assert.equal(unreadable.status, "uncertain");
  assert.match(unreadable.output, /unreadable/i);
  controls.busy = true;
  assert.equal((await read()).status, "running");
  controls.busy = false;
  t.mock.timers.tick(121000);
  assert.equal(await visible(), 1);
  blocked.mock.restore();
  fs.writeFileSync(file, JSON.stringify({ uuid: receipt.msgId, message: { role: "user", content: "work" } }) + "\n");
  assert.equal((await read()).status, "running");
  fs.appendFileSync(file, JSON.stringify({ uuid: randomUUID(), parentUuid: receipt.msgId,
    message: { role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: "late" }] } }) + "\n");
  const late = await read();
  assert.equal(late.status, "completed");
  assert.equal(late.output, "late");
  assert.equal(controls.writes.length, 1);
});

test("Codex inventory and handoffs only require Codex while old receipts keep their original account checks", async t => {
  const verified = name => ({ status: "verified", fingerprint: digest(name) });
  const accounts = { codex: verified("primary"), claude: { status: "signed_out" } };
  const { cwd, api, controls, inputFor } = fixture(t, { accounts: () => accounts });
  const inventory = await api.listSessionTargets(cwd, { agents: ["codex"] });
  assert.equal(inventory.note, undefined);
  assert.equal(inventory.sessions.length, 1);
  const input = await inputFor("antigravity", "codex");
  const { adapterReceipt: receipt } = await api.dispatchSession(input);
  assert.deepEqual(receipt.accountContext, { codex: accounts.codex.fingerprint });
  const read = (binding = receipt) => api.readSessionReply({ ...input, receipt: binding });
  assert.equal((await read()).status, "completed");
  accounts.claude = verified("old");
  const legacy = { ...receipt, accountContext: { ...receipt.accountContext, claude: accounts.claude.fingerprint } };
  assert.equal((await read(legacy)).status, "completed");
  accounts.claude = verified("other");
  await assert.rejects(read(legacy), /account/i);
  assert.equal((await read()).status, "completed");
  accounts.claude = { status: "signed_out" };
  await assert.rejects(read(legacy), /account/i);
  accounts.codex = verified("switched");
  await assert.rejects(read(), /account/i);
  assert.equal(controls.writes.length, 1);
});

test("the Fleet dashboard lists local Codex threads when Claude is signed out", async t => {
  const { cwd } = fixture(t);
  isolatedEnv(t, "CODEX_HOME", cwd);
  isolatedEnv(t, "CLAUDE_DESKTOP_USER_DATA", path.join(cwd, "empty"));
  const claims = Buffer.from(JSON.stringify({ sub: "user" })).toString("base64url");
  fs.writeFileSync(path.join(cwd, "auth.json"), JSON.stringify({ auth_mode: "chatgpt", tokens: { account_id: "account", id_token: "a." + claims + ".c" } }));
  const thread = { kind: "codex", hostId: "local", id: randomUUID(), title: "Task", status: "idle", cwd };
  t.mock.method(NativeDesktopRelay.prototype, "requestDesktop", async (operation, args, options) => {
    assert.equal(operation, "list_threads");
    assert.deepEqual(options.accountContext, { codex: digest(JSON.stringify(["codex", "account", "user"])) });
    await options.beforeSend();
    return { result: { threads: [thread], pinnedThreads: [] } };
  });
  const inventory = await listFleetSessions(cwd, { claude: () => ({ rows: [] }), antigravity: () => [] });
  assert.deepEqual(inventory.sessions.map(row => row.id), [thread.id]);
});

test("a Codex reply keeps its text when it has CRLF line ends or decomposed letters", async t => {
  const { api, controls, inputFor } = fixture(t);
  controls.codexText = "line one\r\nTie\u0302\u0301ng";
  const input = await inputFor("claude", "codex");
  const sent = await api.dispatchSession(input);
  assert.deepEqual(await api.readSessionReply({ ...input, receipt: sent.adapterReceipt }), { status: "completed", output: controls.codexText });
});

for (const destination of providers) {
  test(`a handoff to ${destination} says whether its native write started`, async t => {
    const { api, controls, inputFor } = fixture(t);
    const input = await inputFor("claude", destination);
    const prepared = input.onPrepared;
    await assert.rejects(api.dispatchSession({ ...input, onPrepared: binding => { prepared(binding); controls.waiting = "waitingOnUserInput"; } }), error => error.nativeWriteStarted === false);
    assert.equal(controls.prepared.length, 1);
    assert.equal(controls.writes.length, 0);
    Object.assign(controls, { waiting: null, prepared: [], failAfterWrite: true });
    await assert.rejects(api.dispatchSession({ ...input, requestId: randomUUID(), onPrepared: binding => controls.prepared.push(binding) }), error => error.nativeWriteStarted === undefined);
    assert.equal(controls.writes.length, 1);
    Object.assign(controls, { prepared: [], failAfterWrite: false });
    const changed = () => { if (controls.writes.length > 1) throw new Error("The project grant changed"); };
    const late = api.dispatchSession({ ...input, requestId: randomUUID(), check: changed, onPrepared: binding => controls.prepared.push(binding) });
    await assert.rejects(late, error => error.nativeWriteStarted === undefined);
    assert.equal(controls.writes.length, 2);
  });
}

test("a failed Antigravity delivery carries its reason", async t => {
  const { api, controls, inputFor } = fixture(t);
  const input = await inputFor("claude", "antigravity");
  const sent = await api.dispatchSession(input);
  const read = { ...input, receipt: sent.adapterReceipt };
  controls.sidecarFailure = { status: "failed", reason: "Conversation is busy" };
  assert.deepEqual(await api.readSessionReply(read), { status: "failed", output: "Conversation is busy" });
  controls.sidecarFailure = { status: "refused" };
  assert.deepEqual(await api.readSessionReply(read), { status: "failed", output: "Antigravity did not complete this delivery" });
});

test("an Antigravity reply the bridge stops observing ends as a final uncertain outcome", async t => {
  const { api, controls, inputFor } = fixture(t);
  const input = await inputFor("claude", "antigravity");
  const sent = await api.dispatchSession(input);
  const read = { ...input, receipt: sent.adapterReceipt };
  for (const code of ["ANTIGRAVITY_REPLY_AMBIGUOUS", "ANTIGRAVITY_REPLY_INTERLEAVED", "ANTIGRAVITY_TRANSCRIPT_REPLACED"]) {
    controls.sidecarFailure = { status: "accepted", replyObservation: { status: "ambiguous", code } };
    const result = await api.readSessionReply(read);
    assert.equal(result.status, "uncertain", code);
    assert.equal(result.final, true, code);
    assert.equal(result.releaseSlot, true, code);
    assert.ok(result.output.includes(code));
  }
  for (const code of ["ANTIGRAVITY_TURN_ENDED_WITHOUT_REPLY", "ANTIGRAVITY_REPLY_SCOPE_CHANGED"]) {
    controls.sidecarFailure = { status: "unknown", replyObservation: { status: "unavailable", code } };
    const result = await api.readSessionReply(read);
    assert.equal(result.status, "uncertain", code);
    assert.equal(result.final, undefined, code);
    assert.equal(result.releaseSlot, true, code);
    assert.doesNotMatch(result.output, /accepted this delivery/i);
  }
  controls.sidecarFailure = { status: "accepted", replyObservation: { status: "pending", code: "ANTIGRAVITY_REPLY_NOT_OBSERVED" } };
  assert.deepEqual(await api.readSessionReply(read), { status: "running" });
});

test("Antigravity replies stay readable after a sidecar restart, share one deadline, accept legacy v2.15.2 target fingerprints, and isolate provider listing", async t => {
  const cwd = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "fleet-ag-restart-")));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const conversationId = randomUUID();
  let currentInstance = randomUUID();
  let savedReceipt;
  let clock = 1_000_000;
  const timeouts = [];
  const row = () => ({ conversationId, projectId: "project", cwd, surface: "desktop", status: "CASCADE_RUN_STATUS_IDLE", title: "Existing task" });
  const api = createSessionDestinations({
    now: () => clock,
    antigravity: async (request, options) => {
      timeouts.push([request.operation, options?.timeoutMs]);
      if (request.operation === "fleet-status") { clock += 2000; return { instanceId: currentInstance }; }
      assert.equal(request.instanceId, currentInstance);
      if (request.operation === "list") return [row()];
      if (request.operation === "read") { clock += 4000; return row(); }
      if (request.operation === "send") {
        savedReceipt = { requestId: request.requestId.toLowerCase(), conversationId, cwd, sender: request.sender, status: "accepted" };
        return savedReceipt;
      }
      return { ...savedReceipt, status: "reply_received", result: { reply: "after restart" }, replyObservation: { status: "reply_received", replySha256: digest("after restart") } };
    },
  });
  const { sessions } = await api.listSessionTargets(cwd, { agents: ["antigravity"] });
  const target = sessions.find(item => item.agent === "antigravity");
  const input = { cwd, target, requestId: randomUUID().toUpperCase(), prompt: "Check restart.", sender: { agent: "claude", id: randomUUID(), mode: "bypass", host: "test-pc", account: digest("source") }, check() {}, onPrepared() {} };
  timeouts.length = 0;
  const sent = await api.dispatchSession(input);
  assert.equal(sent.status, "running");
  const sendPhase = timeouts.slice(-3);
  assert.deepEqual(sendPhase, [["fleet-status", 5000], ["read", 28000], ["send", 24000]]);
  currentInstance = randomUUID();
  const after = (await api.listSessionTargets(cwd, { agents: ["antigravity"] })).sessions.find(item => item.agent === "antigravity");
  assert.equal(after.accountFingerprint, target.accountFingerprint);
  assert.deepEqual(await api.readSessionReply({ ...input, receipt: sent.adapterReceipt }), { status: "completed", output: "after restart" });

  const legacyTarget = { ...target, accountFingerprint: createHash("sha256").update(JSON.stringify([randomUUID(), "project"])).digest("hex") };
  assert.deepEqual(await api.readSessionReply({ ...input, target: legacyTarget, receipt: sent.adapterReceipt }), { status: "completed", output: "after restart" });
  await assert.rejects(api.readSessionReply({ ...input, requestId: randomUUID(), receipt: sent.adapterReceipt }), /another delivery/);

  timeouts.length = 0;
  await api.listSessionTargets(cwd, { agents: ["claude"] });
  assert.deepEqual(timeouts, []);
});

test("receiver shares one sub-45s deadline across every call of a send and passes requested agent on inspect", async t => {
  const cwd = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "fleet-receiver-budget-")));
  const receiptDir = fs.mkdtempSync(path.join(os.tmpdir(), "fleet-receiver-db-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  t.after(() => fs.rmSync(receiptDir, { recursive: true, force: true }));
  const conversationId = randomUUID();
  const instanceId = randomUUID();
  let clock = 1_000_000;
  let sendCalls = 0;
  const seenOps = [];
  const row = () => ({ conversationId, projectId: "project", cwd, surface: "desktop", status: "CASCADE_RUN_STATUS_IDLE", title: "Slow sidecar" });
  const adapters = createSessionDestinations({
    now: () => clock,
    antigravity: async (request, options) => {
      const duration = request.operation === "fleet-status" ? 2000
        : request.operation === "list" ? 14000
        : request.operation === "read" ? 8000
        : request.operation === "send" ? 3000 : 1000;
      seenOps.push([request.operation, options?.timeoutMs, clock - 1_000_000]);
      if (options?.timeoutMs !== undefined && duration > options.timeoutMs) {
        clock += options.timeoutMs;
        throw Object.assign(new Error("Antigravity sidecar did not reply"), { code: "ANTIGRAVITY_IPC_TIMEOUT", deliveryState: "unknown" });
      }
      clock += duration;
      if (request.operation === "fleet-status") return { instanceId };
      if (request.operation === "list") return [row()];
      if (request.operation === "read") return row();
      if (request.operation === "send") { sendCalls += 1; return { requestId: request.requestId, conversationId, cwd, sender: request.sender, status: "accepted" }; }
      return null;
    },
  });
  const sender = { agent: "claude", id: randomUUID(), mode: "bypass", host: "test-pc", account: digest("source"), cwd };
  const target = {
    agent: "antigravity",
    id: conversationId,
    accountFingerprint: createHash("sha256").update(JSON.stringify(["antigravity", "project"])).digest("hex"),
    taskId: "project",
  };
  const sendOutcome = await handleFleetSessionRequest({
    version: 1, nonce: randomUUID(), action: "send", cwd, repository: "origin/repo", sender, target, requestId: randomUUID(), prompt: "Timed work",
  }, {
    authorize: () => cwd,
    identify: () => "origin/repo",
    adapters,
    now: () => clock,
    receipts: () => new SessionReceipts("receiver", receiptDir),
    env: {},
  });
  assert.equal(sendOutcome.status, "failed");
  assert.equal(sendCalls, 0);
  assert.ok(clock - 1_000_000 <= 35000, `elapsed ${clock - 1_000_000}ms exceeded 35000ms`);
  assert.ok(seenOps.length >= 4);
  const storeAfterFail = new SessionReceipts("receiver", receiptDir);
  assert.equal(storeAfterFail.occupied().size, 0);
  storeAfterFail.close();

  clock = 2_000_000;
  const sendTimeoutAdapters = createSessionDestinations({
    now: () => clock,
    antigravity: async (request) => {
      if (request.operation === "fleet-status") return { instanceId };
      if (request.operation === "list") return [row()];
      if (request.operation === "read") return row();
      if (request.operation === "send") {
        throw Object.assign(new Error("Antigravity sidecar did not reply"), { code: "ANTIGRAVITY_IPC_TIMEOUT", deliveryState: "unknown" });
      }
      return null;
    },
  });
  const uncertainSend = await handleFleetSessionRequest({
    version: 1, nonce: randomUUID(), action: "send", cwd, repository: "origin/repo", sender, target, requestId: randomUUID(), prompt: "Timeout during send",
  }, {
    authorize: () => cwd,
    identify: () => "origin/repo",
    adapters: sendTimeoutAdapters,
    now: () => clock,
    receipts: () => new SessionReceipts("receiver", receiptDir),
    env: {},
  });
  assert.equal(uncertainSend.status, "uncertain");

  let inspectArgs = null;
  const inspected = await handleFleetSessionRequest({
    version: 1, nonce: randomUUID(), action: "inspect", cwd, repository: "origin/repo", sender, agent: "antigravity", sessionId: conversationId,
  }, {
    authorize: () => cwd,
    identify: () => "origin/repo",
    adapters: {
      async listSessionTargets(_cwd, opts) {
        inspectArgs = opts;
        return { sessions: [] };
      },
    },
    receipts: () => new SessionReceipts("receiver", receiptDir),
    env: {},
  });
  assert.deepEqual(inspectArgs.agents, ["antigravity"]);
  assert.equal(typeof inspectArgs.deadline, "number");
  assert.deepEqual(inspected.targets, []);
});

test("Antigravity adapter compares requestId case-insensitively on send and read", async t => {
  const cwd = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "fleet-ag-case-")));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const conversationId = randomUUID();
  const instanceId = randomUUID();
  const upperId = randomUUID().toUpperCase();
  const lowerId = upperId.toLowerCase();
  let savedReceipt;
  const row = () => ({ conversationId, projectId: "project", cwd, surface: "desktop", status: "CASCADE_RUN_STATUS_IDLE", title: "Case task" });
  const api = createSessionDestinations({
    antigravity: async (request) => {
      if (request.operation === "fleet-status") return { instanceId };
      if (request.operation === "list") return [row()];
      if (request.operation === "read") return row();
      if (request.operation === "send") {
        savedReceipt = { requestId: lowerId, conversationId, cwd, sender: request.sender, status: "accepted" };
        return savedReceipt;
      }
      return { ...savedReceipt, status: "reply_received", result: { reply: "uppercase id reply" }, replyObservation: { status: "reply_received", replySha256: digest("uppercase id reply") } };
    },
  });
  const target = (await api.listSessionTargets(cwd, { agents: ["antigravity"] })).sessions[0];
  const input = { cwd, target, requestId: upperId, prompt: "Uppercase legacy id", sender: { agent: "claude", id: randomUUID(), mode: "bypass", host: "test-pc", account: digest("source") }, check() {}, onPrepared() {} };
  const sent = await api.dispatchSession(input);
  assert.equal(sent.status, "running");
  assert.deepEqual(await api.readSessionReply({ ...input, receipt: sent.adapterReceipt }), { status: "completed", output: "uppercase id reply" });
});

test("Codex adapter honors shared receiver deadline and keeps post-write expiry uncertain", async t => {
  const cwd = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "fleet-codex-budget-")));
  const receiptDir = fs.mkdtempSync(path.join(os.tmpdir(), "fleet-codex-db-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  t.after(() => fs.rmSync(receiptDir, { recursive: true, force: true }));
  const threadId = randomUUID();
  const executor = randomUUID();
  const accountFp = digest("codex-acct");
  const sender = { agent: "claude", id: randomUUID(), mode: "bypass", host: "test-pc", account: digest("source"), cwd };
  const target = { agent: "codex", id: threadId, accountFingerprint: accountFp, taskId: "project" };
  let clock = 1_000_000;
  let nativeSends = 0;
  const timeouts = [];
  const makeAdapters = (failAfterWrite) => createSessionDestinations({
    now: () => clock,
    accounts: () => ({ codex: { status: "verified", fingerprint: accountFp }, claude: { status: "verified", fingerprint: accountFp } }),
    watermark: () => ({ status: "available" }),
    codex: {
      async requestDesktop(op, _args, opts) {
        timeouts.push([op, opts.timeoutMs]);
        const cost = failAfterWrite ? 1000 : 5000;
        if (op === "send_message_to_thread") {
          await opts.beforeSend();
          nativeSends += 1;
          clock += opts.timeoutMs + 100;
          throw Object.assign(new Error("Timed out after write"), { code: "RELAY_TIMEOUT", deliveryState: "unknown" });
        }
        await opts.beforeSend();
        if (cost > opts.timeoutMs) {
          clock += opts.timeoutMs;
          throw Object.assign(new Error("Pre-send timed out"), { code: "RELAY_TIMEOUT", deliveryState: "unknown" });
        }
        clock += cost;
        if (op === "list_projects") return { result: { projects: [{ projectId: "project", hostId: "local", projectKind: "local", path: cwd }] } };
        if (op === "list_threads") return { executorThreadId: executor, result: { pinnedThreads: [], threads: [{ id: threadId, cwd, kind: "codex", hostId: "local", projectId: "project", title: "Task", status: { type: "idle" } }] } };
        if (op === "read_thread") return { executorThreadId: executor, result: { thread: { id: threadId, cwd, kind: "codex", hostId: "local", projectId: "project", title: "Task", status: { type: "idle" } }, turns: [] } };
        throw new Error(`Unexpected ${op}`);
      },
    },
  });
  const preSendExpired = await handleFleetSessionRequest({
    version: 1, nonce: randomUUID(), action: "send", cwd, repository: "origin/repo", sender, target, requestId: randomUUID(), prompt: "Slow codex",
  }, { authorize: () => cwd, identify: () => "origin/repo", adapters: makeAdapters(false), now: () => clock, receipts: () => new SessionReceipts("receiver", receiptDir), env: {} });
  assert.equal(preSendExpired.status, "failed");
  assert.equal(nativeSends, 0);
  assert.ok(clock - 1_000_000 <= 35000);
  assert.ok(timeouts.some(([, ms]) => ms < 8000));

  clock = 2_000_000;
  const postWriteExpired = await handleFleetSessionRequest({
    version: 1, nonce: randomUUID(), action: "send", cwd, repository: "origin/repo", sender, target, requestId: randomUUID(), prompt: "Post write timeout",
  }, { authorize: () => cwd, identify: () => "origin/repo", adapters: makeAdapters(true), now: () => clock, receipts: () => new SessionReceipts("receiver", receiptDir), env: {} });
  assert.equal(postWriteExpired.status, "uncertain");
  assert.equal(nativeSends, 1);
});

test("exhausted inspect budget does not count an active slot as unreadable", async t => {
  const cwd = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "fleet-observe-budget-")));
  const receiptDir = fs.mkdtempSync(path.join(os.tmpdir(), "fleet-observe-db-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  t.after(() => fs.rmSync(receiptDir, { recursive: true, force: true }));
  const conversationId = randomUUID();
  const sender = { agent: "claude", id: randomUUID(), mode: "bypass", host: "test-pc", account: digest("source"), cwd };
  const target = { agent: "antigravity", id: conversationId, accountFingerprint: digest("ag"), taskId: "project" };
  const slot = targetSlot(cwd, target);
  const reqId = randomUUID();
  const owner = hash([sender, "origin/repo", cwd, target]);
  const seed = new SessionReceipts("receiver", receiptDir);
  seed.reserve(reqId, owner, hash([owner, "in-flight"]), { target, sender, cwd, repository: "origin/repo" }, slot);
  seed.update(reqId, "running", { adapterReceipt: { sender } });
  seed.close();

  let clock = 1_000_000;
  let readCalls = 0;
  const slowListAdapters = {
    async listSessionTargets() {
      clock += 36000;
      return { sessions: [{ ...target, status: "idle", title: "Live slot" }] };
    },
    async readSessionReply() {
      readCalls += 1;
      throw Object.assign(new Error("Budget exceeded"), { code: "FLEET_SESSION_BUDGET_EXCEEDED" });
    },
  };
  const inspected = await handleFleetSessionRequest({
    version: 1, nonce: randomUUID(), action: "inspect", cwd, repository: "origin/repo", sender,
  }, { authorize: () => cwd, identify: () => "origin/repo", adapters: slowListAdapters, now: () => clock, receipts: () => new SessionReceipts("receiver", receiptDir), env: {} });
  assert.equal(readCalls, 0);
  assert.deepEqual(inspected.targets, []);
  const checkStore = new SessionReceipts("receiver", receiptDir);
  assert.equal(checkStore.occupied().has(slot), true);
  assert.equal(checkStore.db.prepare("SELECT COUNT(*) AS c FROM unreadable").get().c, 0);
  checkStore.close();
});

for (const source of providers) {
  for (const destination of providers) {
    test(source + " sends to the exact " + destination + " session and observes its own native reply", async t => {
      const { api, controls, inputFor } = fixture(t);
      const input = await inputFor(source, destination);
      const sent = await api.dispatchSession(input);
      assert.equal(sent.status, "running");
      assert.deepEqual(controls.prepared[0], sent.adapterReceipt);
      assert.equal(controls.writes.length, 1);
      assert.ok(controls.writes[0].includes("From " + source + " on test-pc"));
      assert.ok(controls.writes[0].includes(input.sender.id));
      const read = { ...input, receipt: sent.adapterReceipt };
      assert.deepEqual(await api.readSessionReply(read), { status: "completed", output: "native response" });
      controls.substitute = true;
      const unbound = await api.readSessionReply(read);
      assert.notEqual(unbound.status, "completed");
      assert.equal(unbound.output, undefined);
      assert.equal(controls.writes.length, 1);
    });
  }
}

for (const source of providers) {
  for (const destination of providers) {
    test(source + " can follow up on a running " + destination + " session without confusing its reply", async t => {
      const { api, controls, inputFor } = fixture(t);
      Object.assign(controls, { busy: true, turnId: randomUUID(), absorbed: true, delivery: { status: "delivered" } });
      const input = await inputFor(source, destination);
      assert.equal(input.target.status, "running");
      const sent = await api.dispatchSession(input);
      assert.equal(sent.status, "running");
      assert.equal(sent.confirmed, true);
      assert.equal(controls.writes.length, 1);
      assert.ok(controls.writes[0].includes(input.requestId));
      if (destination === "codex") assert.equal(sent.adapterReceipt.previousTurnId, controls.turnId);
      const read = { ...input, receipt: sent.adapterReceipt };
      const scope = destination === "codex" ? { responseScope: "same_turn_final" } : destination === "claude" ? { replyAbsorbed: true } : {};
      assert.deepEqual(await api.readSessionReply(read), { status: "completed", output: "native response", ...scope });
      controls.substitute = true;
      const wrong = await api.readSessionReply(read);
      assert.notEqual(wrong.status, "completed");
      assert.equal(wrong.output, undefined);
      assert.equal(controls.writes.length, 1);
    });
  }
}

test("a new Codex turn after preparation prevents delivery against the stale watermark", async t => {
  const { api, controls, inputFor } = fixture(t);
  Object.assign(controls, { busy: true, turnId: randomUUID() });
  const input = await inputFor("antigravity", "codex");
  await assert.rejects(api.dispatchSession({ ...input, onPrepared: () => { controls.turnId = randomUUID(); } }),
    { nativeWriteStarted: false, deliveryState: "not_sent" });
  assert.deepEqual(controls.writes, []);
});

test("the native activity variants agree on running sessions and waiting flags", async t => {
  const { api, controls, inputFor, cwd } = fixture(t);
  for (const activity of ["busy", "running", "working", "in_progress"]) {
    controls.activity = activity;
    for (const provider of ["claude", "codex"]) assert.equal((await inputFor("antigravity", provider)).target.status, "running");
  }
  controls.activity = "CASCADE_RUN_STATUS_RUNNING";
  assert.equal((await inputFor("claude", "antigravity")).target.status, "running");
  const waiting = await listFleetSessions(cwd, {
    codex: async () => ({ rows: [{ id: randomUUID(), cwd, kind: "codex", hostId: "local", status: { type: "active", activeFlags: ["waiting_for_approval"] } }] }),
    claude: async () => ({ rows: [{ id: randomUUID(), cwd, activity: "waitingOnUserInput" }] }),
    antigravity: async () => [],
  });
  assert.deepEqual(waiting.sessions.map(row => row.status), ["waiting", "waiting"]);
});

test("the final native read and Claude inbound check can veto a running handoff even when the listing still says active", async t => {
  for (const [provider, change] of [["codex", { readFlag: "waiting-for-approval" }], ["codex", { turnStatus: "waitingOnUserInput" }], ["claude", { inbound: "hold" }]]) {
    const { api, controls, inputFor } = fixture(t);
    Object.assign(controls, { busy: true, turnId: randomUUID() });
    const input = await inputFor("antigravity", provider);
    await assert.rejects(api.dispatchSession({ ...input, onPrepared: binding => { input.onPrepared(binding); Object.assign(controls, change); } }),
      { nativeWriteStarted: false, deliveryState: "not_sent" });
    assert.equal(controls.prepared.length, 1);
    assert.deepEqual(controls.writes, []);
  }
});

test("only positive native acknowledgements confirm a running delivery for follow-ups", async t => {
  const { api, controls, inputFor } = fixture(t);
  Object.assign(controls, { busy: true, delivery: { status: "held" }, sidecarStatus: "pending" });
  for (const provider of ["claude", "antigravity"]) {
    controls.prepared.length = 0;
    const sent = await api.dispatchSession(await inputFor("codex", provider));
    assert.notEqual(sent.confirmed, true);
  }
  assert.equal(controls.writes.length, 2);
});

for (const provider of providers) {
  test(provider + " accepts an idle session that starts working during preparation", async t => {
    const { api, controls, inputFor } = fixture(t);
    const input = await inputFor("claude", provider);
    const sent = await api.dispatchSession({ ...input, onPrepared: binding => { input.onPrepared(binding); controls.busy = true; } });
    assert.equal(sent.status, "running");
    assert.equal(controls.writes.length, 1);
  });

  test(provider + " refuses an unverified, waiting or replaced native recipient", async t => {
    const { api, controls, inputFor } = fixture(t);
    const input = await inputFor("claude", provider);
    controls.busy = true;
    for (const status of ["waitingOnUserInput", "waitingOnApproval"]) {
      controls.waiting = status;
      await assert.rejects(api.dispatchSession(input), /waiting/);
    }
    Object.assign(controls, { waiting: null, activity: "unknown" });
    await assert.rejects(api.dispatchSession(input));
    assert.deepEqual(controls.prepared, []);
    controls.activity = null;
    controls.account = "changed";
    controls.rotate = true;
    await assert.rejects(api.dispatchSession(input));
    assert.deepEqual(controls.writes, []);
  });
}

test("Codex enforces the remote sender permission class before preparing a delivery", async t => {
  const { api, controls, inputFor } = fixture(t);
  const input = await inputFor("claude", "codex");
  input.sender.mode = "prompting";
  await assert.rejects(api.dispatchSession(input), /full-access/);
  assert.deepEqual(controls.prepared, []);
});

test("discovery excludes recipients that would refuse this sender's verified permission mode", async t => {
  const { api, controls, inputFor } = fixture(t);
  const { cwd, sender } = await inputFor("claude", "claude");
  sender.mode = "prompting";
  controls.inbound = "hold";
  const list = await api.listSessionTargets(cwd, { sender });
  assert.deepEqual(list.sessions.map(row => row.agent), ["antigravity"]);
  controls.inbound = "accept";
  assert.deepEqual((await api.listSessionTargets(cwd, { sender })).sessions.map(row => row.agent), ["claude", "antigravity"]);
});

test("native destinations stay bound to the registered worktree and its exact saved Codex project", async t => {
  const { api, controls, cwd, inputFor } = fixture(t);
  const git = (...args) => execFileSync("git", ["-C", cwd, ...args], { stdio: "pipe", windowsHide: true });
  git("init");
  git("-c", "user.name=fixture", "-c", "user.email=fixture@example.test", "commit", "--allow-empty", "-m", "initial");
  git("remote", "add", "origin", "https://example.test/fixture/repo.git");
  const linked = path.join(cwd, "registered");
  git("worktree", "add", "--detach", linked);
  controls.nativeCwd = linked;
  controls.savedCwd = cwd;
  assert.deepEqual((await api.listSessionTargets(cwd)).sessions.map(row => row.agent), ["claude", "antigravity"]);
  controls.savedCwd = linked;
  const reads = [];
  for (const provider of providers) {
    controls.prepared.length = 0;
    const input = await inputFor("claude", provider);
    const result = await api.dispatchSession(input);
    assert.equal(result.adapterReceipt.projectScope.recipient.path, linked);
    const read = { ...input, receipt: result.adapterReceipt };
    assert.equal((await api.readSessionReply(read)).output, "native response");
    reads.push(read);
  }
  const clone = path.join(cwd, "other-checkout");
  git("clone", "--local", ".", clone);
  git("-C", clone, "remote", "set-url", "origin", "https://example.test/fixture/repo.git");
  controls.nativeCwd = clone;
  controls.savedCwd = clone;
  assert.deepEqual((await api.listSessionTargets(cwd)).sessions, []);
  controls.nativeCwd = linked;
  controls.savedCwd = linked;
  fs.renameSync(path.join(linked, ".git"), path.join(linked, ".git-detached"));
  assert.deepEqual((await api.listSessionTargets(cwd)).sessions, []);
  for (const read of reads) await assert.rejects(api.readSessionReply(read));
  assert.equal(controls.writes.length, 3);
});
