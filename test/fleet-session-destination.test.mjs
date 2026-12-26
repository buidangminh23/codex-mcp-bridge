import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createSessionDestinations } from "../src/fleet-session-destination.mjs";
import { handleFleetSessionRequest } from "../src/fleet-session-receiver.mjs";
import { SessionReceipts } from "../src/fleet-session-protocol.mjs";

const digest = value => createHash("sha256").update(value).digest("hex");
const providers = ["codex", "claude", "antigravity"];

function fixture(t) {
  const cwd = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "fleet-recipient-")));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const controls = { busy: false, account: "recipient", writes: [], prepared: [], rotate: false, substitute: false, nativeCwd: cwd };
  const taskId = randomUUID(), executor = randomUUID(), instanceId = randomUUID(), turn = randomUUID();
  let sidecarReceipt, peerMessage;
  const account = () => ({ status: "verified", fingerprint: digest(controls.account) });
  const status = () => controls.busy ? "active" : "idle";
  const thread = () => ({ id: taskId, cwd: controls.nativeCwd, kind: "codex", hostId: "local", projectId: "project", title: "Existing task", status: { type: status() } });
  const agRow = () => ({ conversationId: taskId, projectId: "project", cwd: controls.nativeCwd, surface: "desktop", status: controls.busy ? "busy" : "CASCADE_RUN_STATUS_IDLE", title: "Existing task" });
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
      if (op === "read_thread") result = { thread: thread(), turns: [] };
      if (op === "send_message_to_thread") { wrote(args.prompt); result = { threadId: taskId, status: "accepted" }; }
      return { result, executorThreadId: executor };
    } },
    watermark: ({ expectedCwd }) => { assert.equal(expectedCwd, controls.nativeCwd); return { status: "available" }; },
    observe: ({ expectedCwd }) => { assert.equal(expectedCwd, controls.nativeCwd); return { status: "completed", threadId: taskId, turnId: turn, text: controls.codexText ?? "native response", replySha256: digest(controls.substitute ? "another" : (controls.codexText ?? "native response").replace(/\r\n?/g, "\n").normalize("NFC")) }; },
    claudeAccount: account,
    claudeSessions: () => [{ sessionId: taskId, entrypoint: "claude-desktop", alive: true, pid: 11, processStart: "native-process", socket: "native-socket", cwd: controls.nativeCwd, activity: status() }],
    claudeContext: () => ({ status: "matched", accountFingerprint: account().fingerprint, taskId: "local_" + taskId, cwd: controls.nativeCwd, title: "Existing task", permissionClass: "bypass" }),
    assertProcess() {}, inbound: directory => { assert.equal(directory, controls.nativeCwd); return { value: controls.inbound ?? "accept" }; },
    peer: () => ({
      start() {}, stop() {},
      async sendAndWait(socket, text, options) {
        const msgId = randomUUID();
        await options.onPrepared(msgId);
        try { await options.beforeSend(); } catch (error) { error.sent = false; throw error; }
        wrote(text);
        peerMessage = msgId;
        return { msgId, ...(controls.delivery && options.timeoutMs >= 1000 ? { delivery: controls.delivery } : {}) };
      },
    }),
    now: () => Date.now() + (controls.elapsed ?? 0),
    claudeReply: (id, directory, msgId) => { assert.equal(directory, controls.nativeCwd); if (controls.silent) return controls.arrived ? null : { status: "missing" }; if (controls.apiError) return { status: "interrupted", reasonCode: "CLAUDE_RECIPIENT_API_ERROR", inReplyTo: msgId, reason: "Claude stopped with an API error" }; return { status: "reply_received", reply: { inReplyTo: controls.substitute ? randomUUID() : peerMessage, text: "native response" } }; },
    antigravity: async request => {
      if (request.operation === "fleet-status") return { instanceId: controls.rotate ? randomUUID() : instanceId };
      assert.equal(request.instanceId, instanceId);
      if (request.operation === "list") return [agRow()];
      if (request.operation === "read") return agRow();
      if (request.operation === "send") {
        assert.equal(request.expectedProjectId, "project");
        if (controls.busy) throw Object.assign(new Error("Conversation is busy"), { deliveryState: "not_sent" });
        wrote(request.prompt);
        assert.equal(request.cwd, controls.nativeCwd);
        sidecarReceipt = { requestId: request.requestId, conversationId: taskId, cwd: controls.nativeCwd, sender: request.sender, status: "pending" };
        return sidecarReceipt;
      }
      if (controls.sidecarFailure) return { ...sidecarReceipt, ...controls.sidecarFailure };
      return { ...sidecarReceipt, status: "reply_received", result: { reply: "native response" }, replyObservation: { status: "reply_received", replySha256: digest(controls.substitute ? "another" : "native response") } };
    },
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
    await assert.rejects(api.dispatchSession({ ...input, onPrepared: binding => { prepared(binding); controls.busy = true; } }), error => error.nativeWriteStarted === false);
    assert.equal(controls.prepared.length, 1);
    assert.equal(controls.writes.length, 0);
    Object.assign(controls, { busy: false, prepared: [], failAfterWrite: true });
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
      seenOps.push([request.operation, options?.timeoutMs, clock - 1_000_000]);
      if (request.operation === "fleet-status") { clock += 2000; return { instanceId }; }
      if (request.operation === "list") { clock += 14000; return [row()]; }
      if (request.operation === "read") { clock += 8000; return row(); }
      if (request.operation === "send") { sendCalls += 1; clock += 3000; return { requestId: request.requestId, conversationId, cwd, sender: request.sender, status: "accepted" }; }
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
  assert.ok(clock - 1_000_000 < 45000, `elapsed ${clock - 1_000_000}ms exceeded 45000ms`);
  assert.ok(seenOps.length >= 4);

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

for (const provider of providers) {
  test(provider + " refuses a busy or replaced native recipient", async t => {
    const { api, controls, inputFor } = fixture(t);
    const input = await inputFor("claude", provider);
    controls.busy = true;
    await assert.rejects(api.dispatchSession(input), /busy/);
    controls.busy = false;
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
