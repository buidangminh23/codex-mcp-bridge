import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fleetSender, registerFleetSessionTools } from "../src/fleet-session-tools.mjs";
import { createFleetSessionRouter } from "../src/fleet-session-routing.mjs";
import { hash, senderIdentity, SessionReceipts } from "../src/fleet-session-protocol.mjs";
import { preflightFailure } from "../src/recipient-preflight.mjs";

const id = randomUUID();
const requestId = randomUUID();
const account = "1".repeat(64);
const verified = { status: "verified", mode: "prompting", cwd: process.cwd() };

function fixture(identify, router) {
  const tools = new Map();
  registerFleetSessionTools((name, definition, run) => tools.set(name, run), { identify, loadRouter: async () => router });
  return Object.fromEntries(tools);
}

test("each native provider addresses a different receiving provider using the verified sending session", async () => {
  for (const [agent, fields, receiver] of [
    ["claude", { sessionId: id, taskId: randomUUID(), pid: 21, processStart: "now", permissionMode: "default" }, "codex"],
    ["codex", { threadId: id, turnId: randomUUID() }, "antigravity"],
    ["antigravity", { id, surface: "desktop", projectId: randomUUID(), permissionFingerprint: "verified-policy" }, "claude"],
  ]) {
    const identity = { ...verified, ...fields };
    const { send_to_fleet_session } = fixture(() => fleetSender(agent, identity, account), {
      async sendFleetSession({ sender, checkSender, host, agent: target }) {
        await checkSender();
        assert.equal(sender.agent, agent);
        assert.equal(sender.id, id);
        assert.match(sender.account, /^[a-f0-9]{64}$/);
        assert.equal(host, "mac");
        assert.equal(target, receiver);
        return { requestId, status: "completed", output: "answer" };
      },
    });
    const result = await send_to_fleet_session({ requestId, host: "mac", agent: receiver, prompt: "Check", waitSec: 0,
      sender: { id: randomUUID() } });
    assert.equal(result.isError, undefined);
    assert.equal(result.structuredContent.output, "answer");
  }
});

test("pending work is polled through its original receipt without sending a second time", async () => {
  const identity = () => fleetSender("codex", { ...verified, threadId: id, turnId: id }, account);
  let sends = 0;
  let reads = 0;
  const tools = fixture(identity, {
    async sendFleetSession() { sends++; return { requestId, status: "running" }; },
    async readFleetSession(input) { reads++; assert.deepEqual(input.sender, identity().sender); return { requestId, status: "completed", output: "ok" }; },
  });
  assert.equal((await tools.send_to_fleet_session({ requestId, prompt: "hello", waitSec: 1 })).structuredContent.output, "ok");
  assert.equal(sends, 1);
  assert.equal(reads, 1);
});

test("a failed authorization check while polling a running send cannot authorize a second send", async () => {
  const identity = () => fleetSender("codex", { ...verified, threadId: id, turnId: id }, account);
  let sends = 0;
  const tools = fixture(identity, {
    async sendFleetSession() { sends++; return { requestId, status: "running" }; },
    async readFleetSession() { throw preflightFailure("BRIDGE_ACCOUNT_CHANGED", "The account changed"); },
  });
  const result = await tools.send_to_fleet_session({ requestId, prompt: "hello", waitSec: 1 });
  const diagnostic = result.structuredContent.diagnostic;
  assert.equal(diagnostic.code, "BRIDGE_ACCOUNT_CHANGED");
  assert.equal(diagnostic.deliveryState, "unknown");
  assert.equal(diagnostic.retrySafe, false);
  assert.equal(diagnostic.sent, null);
  assert.doesNotMatch(JSON.stringify(result), /No message was sent/);
  assert.equal(sends, 1);
});

test("a runtime change after dispatch withholds the output without repeating a stale preflight assurance", async () => {
  let changed = false;
  const tools = fixture(() => {
    if (changed) throw new Error("Routing configuration changed. No message was sent; reconnect first.");
    return fleetSender("codex", { ...verified, threadId: id, turnId: id }, account);
  }, {
    async sendFleetSession() { changed = true; return { requestId, status: "completed", output: "private reply" }; },
  });
  const result = await tools.send_to_fleet_session({ requestId, prompt: "hello", waitSec: 0 });
  assert.equal(result.structuredContent.diagnostic.retrySafe, false);
  assert.match(result.structuredContent.diagnostic.reason, /configuration changed/);
  assert.doesNotMatch(JSON.stringify(result), /No message was sent|private reply/);
});

test("sender cancellation is honored during verification and propagated through routing", async () => {
  const controller = new AbortController();
  const sender = () => fleetSender("codex", { ...verified, threadId: id, turnId: id }, account);
  const input = { requestId, prompt: "cancel", waitSec: 0 };
  let sends = 0;
  const router = { async sendFleetSession({ signal }) {
    assert.equal(signal, controller.signal);
    sends++;
    return { requestId, status: "running" };
  } };
  const allowed = fixture(sender, router);
  await allowed.send_to_fleet_session(input, { signal: controller.signal });
  const cancelled = fixture(() => { controller.abort(); return sender(); }, router);
  const result = await cancelled.send_to_fleet_session(input, { signal: controller.signal });
  assert.equal(result.structuredContent.diagnostic.code, "FLEET_SESSION_CANCELLED");
  assert.equal(result.structuredContent.diagnostic.deliveryState, "not_sent");
  assert.equal(sends, 1);
});

test("an in-flight sender change or unrelated receipt withholds the reply", async () => {
  for (const change of ["turn", "account", "receipt"]) {
    let turnId = id;
    let binding = account;
    const tools = fixture(() => fleetSender("codex", { ...verified, threadId: id, turnId }, binding), {
      async readFleetSession() {
        if (change === "turn") turnId = randomUUID();
        if (change === "account") binding = "3".repeat(64);
        return { requestId: change === "receipt" ? randomUUID() : requestId, status: "completed", output: "private reply" };
      },
    });
    const response = await tools.read_fleet_session_delivery({ requestId, waitSec: 0 });
    assert.equal(response.isError, true);
    assert.doesNotMatch(JSON.stringify(response), /private reply/);
    assert.equal(response.structuredContent.diagnostic.code, change === "receipt" ? "FLEET_RECEIPT_INVALID" : "FLEET_SENDER_CHANGED");
  }
});

test("a secondary Antigravity workspace change withholds an in-flight fleet reply", async () => {
  const identity = { ...verified, id, surface: "desktop", projectId: randomUUID(), permissionFingerprint: "policy", workspaceFingerprint: "first" };
  const tools = fixture(() => fleetSender("antigravity", identity), {
    async readFleetSession() {
      identity.workspaceFingerprint = "second";
      return { requestId, status: "completed", output: "previous workspace reply" };
    },
  });
  const response = await tools.read_fleet_session_delivery({ requestId, waitSec: 0 });
  assert.equal(response.isError, true);
  assert.equal(response.structuredContent.diagnostic.code, "FLEET_SENDER_CHANGED");
  assert.doesNotMatch(JSON.stringify(response), /previous workspace reply/);
});

test("the same Codex chat can recover its receipt in a new turn, unknown caller permissions block sending", () => {
  const identity = { ...verified, threadId: id, turnId: randomUUID() };
  const first = fleetSender("codex", identity, account);
  const next = fleetSender("codex", { ...identity, turnId: randomUUID() }, account);
  assert.deepEqual(first.sender, next.sender);
  assert.notDeepEqual(first.proof, next.proof);
  assert.throws(() => fleetSender("claude", { ...verified, sessionId: id, mode: null }, account), { code: "FLEET_SENDER_UNVERIFIED" });
  assert.throws(() => fleetSender("codex", identity, undefined), { code: "FLEET_SENDER_UNVERIFIED" });
  assert.throws(() => fleetSender("antigravity", { ...verified, id }, undefined), { code: "FLEET_SENDER_UNVERIFIED" });
});

test("send_to_fleet_session checks prompt length including handoff header at sender and documents limit", async () => {
  const definitions = new Map();
  const handlers = new Map();
  let routed = 0;
  registerFleetSessionTools((name, definition, run) => { definitions.set(name, definition); handlers.set(name, run); }, {
    identify: () => fleetSender("codex", { ...verified, threadId: id, turnId: id }, account),
    loadRouter: async () => ({ async sendFleetSession() { routed++; return { requestId, status: "completed", output: "ok" }; } }),
  });
  assert.match(definitions.get("send_to_fleet_session").description, /30000/);
  assert.match(definitions.get("send_to_fleet_session").description, /header/i);
  const response = await handlers.get("send_to_fleet_session")({ requestId, agent: "antigravity", sessionId: id, prompt: "a".repeat(29990), waitSec: 0 });
  assert.equal(response.isError, true);
  assert.equal(response.structuredContent.diagnostic.code, "FLEET_SESSION_INPUT");
  assert.equal(response.structuredContent.diagnostic.deliveryState, "not_sent");
  assert.equal(routed, 0);

  let readCalls = 0;
  const retryHandlers = new Map();
  registerFleetSessionTools((name, _def, run) => retryHandlers.set(name, run), {
    identify: () => fleetSender("codex", { ...verified, threadId: id, turnId: id }, account),
    loadRouter: async () => ({
      async sendFleetSession() { assert.fail("Must not resend when a receipt already exists"); },
      async readFleetSession() { readCalls += 1; return { requestId, status: "completed", output: "pre-upgrade answer" }; },
    }),
  });
  const retried = await retryHandlers.get("send_to_fleet_session")({ requestId, agent: "antigravity", sessionId: id, prompt: "a".repeat(29990), waitSec: 0 });
  assert.equal(retried.isError, undefined);
  assert.equal(retried.structuredContent.output, "pre-upgrade answer");
  assert.equal(readCalls, 1);

  const upperId = randomUUID().toUpperCase();
  assert.equal(definitions.get("send_to_fleet_session").inputSchema.requestId.parse(upperId), upperId.toLowerCase());
  assert.equal(definitions.get("read_fleet_session_delivery").inputSchema.requestId.parse(upperId), upperId.toLowerCase());
});

test("over-long prompt reusing requestId checks send digest and lowercased IDs match pre-upgrade uppercase SQLite receipts", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fleet-tools-digest-case-"));
  const cwd = fs.realpathSync.native(dir);
  const receiptDir = fs.mkdtempSync(path.join(os.tmpdir(), "fleet-tools-db-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  t.after(() => fs.rmSync(receiptDir, { recursive: true, force: true }));
  const targetSessionId = randomUUID();
  const callerIdentity = { ...verified, cwd, threadId: id, turnId: id };
  const built = fleetSender("codex", callerIdentity, account);
  const repo = "origin/test";
  const hostObj = { id: "mac", sshHost: "mac-ssh", cwd: "/remote/project", platform: "darwin" };
  const target = { agent: "antigravity", id: targetSessionId, accountFingerprint: "a".repeat(64), taskId: "proj-1" };
  const owner = hash([senderIdentity(built.sender), repo]);

  const shortReqId = randomUUID();
  const longReqId = randomUUID();
  const upperPreUpgradeId = randomUUID().toUpperCase();
  const longPrompt = "x".repeat(29990);
  const seed = new SessionReceipts("source", receiptDir);
  seed.reserve(shortReqId, owner, hash([owner, "short original prompt", "mac", "antigravity", targetSessionId]), { host: hostObj, target });
  seed.update(shortReqId, "completed", { requestId: shortReqId, host: "mac", target: { agent: "antigravity", id: targetSessionId }, status: "completed", output: "short answer" });
  seed.reserve(longReqId, owner, hash([owner, longPrompt, "mac", "antigravity", targetSessionId]), { host: hostObj, target });
  seed.update(longReqId, "completed", { requestId: longReqId, host: "mac", target: { agent: "antigravity", id: targetSessionId }, status: "completed", output: "long pre-upgrade answer" });
  seed.reserve(upperPreUpgradeId, owner, hash([owner, "pre-upgrade uppercase prompt", "mac", "antigravity", targetSessionId]), { host: hostObj, target });
  seed.update(upperPreUpgradeId, "completed", { requestId: upperPreUpgradeId, host: "mac", target: { agent: "antigravity", id: targetSessionId }, status: "completed", output: "uppercase answer" });
  seed.close();

  let contacts = 0;
  const router = createFleetSessionRouter({
    config: () => ({ hosts: [hostObj] }),
    authorize: () => cwd,
    identify: () => repo,
    contact: async () => { contacts += 1; throw new Error("must not contact remote"); },
    receipts: () => new SessionReceipts("source", receiptDir),
    env: {},
  });
  const handlers = new Map();
  registerFleetSessionTools((name, _def, run) => handlers.set(name, run), {
    identify: () => built,
    loadRouter: async () => ({ sendFleetSession: router.send, readFleetSession: router.read }),
  });

  const mismatchedLong = await handlers.get("send_to_fleet_session")({
    requestId: shortReqId, host: "mac", agent: "antigravity", sessionId: targetSessionId, prompt: longPrompt, waitSec: 0,
  });
  assert.equal(mismatchedLong.isError, true);
  assert.equal(mismatchedLong.structuredContent.diagnostic.code, "FLEET_SESSION_OWNER");
  assert.equal(mismatchedLong.structuredContent.diagnostic.retrySafe, false);
  const mismatchedBytes = await handlers.get("send_to_fleet_session")({
    requestId: shortReqId, host: "mac", agent: "antigravity", sessionId: targetSessionId, prompt: "漢".repeat(22000), waitSec: 0,
  });
  assert.equal(mismatchedBytes.structuredContent.diagnostic.code, "FLEET_SESSION_OWNER");
  assert.equal(mismatchedBytes.structuredContent.diagnostic.retrySafe, false);

  const matchedLong = await handlers.get("send_to_fleet_session")({
    requestId: longReqId, host: "mac", agent: "antigravity", sessionId: targetSessionId, prompt: longPrompt, waitSec: 0,
  });
  assert.equal(matchedLong.isError, undefined);
  assert.equal(matchedLong.structuredContent.output, "long pre-upgrade answer");

  const readUpperLower = await handlers.get("read_fleet_session_delivery")({ requestId: upperPreUpgradeId.toLowerCase(), waitSec: 0 });
  assert.equal(readUpperLower.isError, undefined);
  assert.equal(readUpperLower.structuredContent.output, "uppercase answer");

  const retryUpperLower = await handlers.get("send_to_fleet_session")({
    requestId: upperPreUpgradeId.toLowerCase(), host: "mac", agent: "antigravity", sessionId: targetSessionId, prompt: "pre-upgrade uppercase prompt", waitSec: 0,
  });
  assert.equal(retryUpperLower.isError, undefined);
  assert.equal(retryUpperLower.structuredContent.output, "uppercase answer");
  assert.equal(contacts, 0);
});
