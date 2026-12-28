import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createAntigravityOutboundBridge } from "../src/antigravity-outbound-bridge.mjs";
import { AntigravityDeliveries } from "../src/antigravity-deliveries.mjs";
import { preflightFailure } from "../src/recipient-preflight.mjs";

const claudeContext = { claude: "c".repeat(64) };
const fixtureAccounts = () => ({ codex: { status: "verified", fingerprint: "a".repeat(64) }, claude: { status: "verified", fingerprint: claudeContext.claude } });

async function fixture(t, outcomes = {}) {
  const directory = outcomes.directory ?? fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "antigravity-outbound-")));
  const identity = outcomes.identity ?? { status: "verified", provider: "antigravity", id: crypto.randomUUID(), cwd: directory, mode: "bypass", permissionFingerprint: "initial" };
  let current = identity;
  const calls = [];
  let beforeDispatch;
  const lifecycle = { activated: 0, quiesced: 0, restored: null };
  const targets = {
    list: async (request) => { await request.beforeSend(); calls.push(request); return [{ conversationId: "fixture-task" }]; },
    send: async (request) => { await beforeDispatch?.(); await request.beforeSend(); calls.push(request); return outcomes.send ? outcomes.send(request) : { status: "accepted", conversationId: request.conversationId }; },
    read: async (request) => { await request.beforeSend(); calls.push(request); return outcomes.read ? outcomes.read(request) : { status: "idle" }; },
    reloadReason: () => null,
    quiesce: async () => { lifecycle.quiesced++; },
    exportReloadState: () => ({ receiptIds: ["fixture"] }),
    restoreReloadState: (state) => { lifecycle.restored = state; },
    activate: async () => { lifecycle.activated++; },
    close: async () => {},
  };
  const bridge = createAntigravityOutboundBridge({ readAccounts: outcomes.readAccounts ?? fixtureAccounts, targets, resolveSender: async () => structuredClone(current), deliveries: new AntigravityDeliveries(path.join(directory, "receipts")), rootPolicy: { assert() {} }, env: { HOME: directory, USERPROFILE: directory, AGENT_RELAY_DIRECTORY: path.join(directory, "background-relay"), CODEX_BRIDGE_WORKER: "1", CODEX_BRIDGE_STAGED: outcomes.staged ? "1" : "0" }, channel: { send() {}, on() {} } });
  const client = new Client({ name: "test", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await bridge.server.connect(a);
  await client.connect(b);
  t.after(async () => { await client.close(); await bridge.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  const call = async (name, args = {}) => {
    const response = await client.callTool({ name, arguments: args });
    return { ...JSON.parse(response.content[0].text), isError: response.isError, structuredContent: response.structuredContent, reports: response.content.slice(1).map((item) => item.text).join("\n") };
  };
  const request = { target: "codex", conversationId: crypto.randomUUID(), requestId: crypto.randomUUID(), cwd: directory, prompt: "Fixture only" };
  return { client, call, targets, request, identity, directory, calls, bridge, lifecycle, change: (value) => { current = value; }, beforeDispatch: (value) => { beforeDispatch = value; } };
}

test("outbound MCP advertises native tools and rejects missing caller before target access", async (t) => {
  const f = await fixture(t);
  assert.deepEqual((await f.client.listTools()).tools.map((x) => x.name).sort(), ["plan_work", "agent_bridge_status", "list_agent_tasks", "create_agent_task", "send_to_agent_task", "read_agent_delivery", "list_agent_deliveries", "read_agent_task", "worker_status", "list_workers", "send_to_worker", "read_worker_delivery", "send_to_fleet_session", "read_fleet_session_delivery"].sort());
  f.change({ status: "unverified", reason: "Missing native metadata" });
  const status = await f.call("agent_bridge_status");
  assert.equal(status.isError, true);
  assert.equal(status.structuredContent.diagnostic.code, "ANTIGRAVITY_SENDER_UNVERIFIED");
  assert.equal(status.structuredContent.diagnostic.deliveryState, "not_applicable");
  assert.match(f.client.getInstructions(), /Never use Computer Use, open an old chat/);
  assert.match(f.client.getInstructions(), /separate background CLI workers/);
  assert.match(f.client.getInstructions(), /Never replay an uncertain native send through a worker/);
  for (const [name, args] of [["list_agent_tasks", { target: "codex" }], ["send_to_agent_task", f.request], ["read_agent_delivery", { requestId: f.request.requestId }], ["read_agent_task", { target: "codex", conversationId: f.request.conversationId }]]) {
    assert.equal((await f.call(name, args)).isError, true);
  }
  assert.deepEqual(f.calls, []);
});

test("advertised Desktop targets work for discovery, reads and sends with the same receipts as their short names", async (t) => {
  const f = await fixture(t);
  const { targets } = await f.call("agent_bridge_status");
  assert.deepEqual(targets, ["codex-desktop", "claude-desktop"]);
  const tools = (await f.client.listTools()).tools;
  for (const name of ["list_agent_tasks", "read_agent_task", "send_to_agent_task"]) {
    const allowed = tools.find((tool) => tool.name === name).inputSchema.properties.target.enum;
    for (const target of [...targets, "codex", "claude"]) assert.ok(allowed.includes(target), name + " must accept " + target);
  }
  for (const target of targets) {
    const provider = target === "codex-desktop" ? "codex" : "claude";
    const idField = provider === "codex" ? "threadId" : "sessionId";
    const request = { ...f.request, target, requestId: crypto.randomUUID() };
    const firstCall = f.calls.length;
    assert.equal((await f.call("list_agent_tasks", { target }))[0].conversationId, "fixture-task");
    assert.equal((await f.call("read_agent_task", { target, conversationId: request.conversationId })).status, "idle");
    await f.call("send_to_agent_task", request);
    await new Promise(setImmediate);
    const receipt = await f.call("read_agent_delivery", { requestId: request.requestId });
    assert.equal(receipt.status, "accepted");
    assert.equal(receipt.surface, provider);
    const retry = await f.call("send_to_agent_task", { ...request, target: provider });
    assert.equal(retry.status, "accepted");
    const calls = f.calls.slice(firstCall);
    assert.deepEqual(calls.map((call) => call.target), [provider, provider, provider]);
    assert.equal(calls[1][idField], request.conversationId);
    assert.equal(calls[2][idField], request.conversationId);
  }
});

test("background tools use the fixture environment instead of the live service configuration", async (t) => {
  const f = await fixture(t);
  const result = await f.client.callTool({ name: "worker_status", arguments: {} });
  assert.equal(result.isError, true);
  assert.equal(result.structuredContent.diagnostic.code, "WORKER_RELAY_NOT_CONFIGURED");
  assert.deepEqual(f.calls, []);
  assert.equal(fs.existsSync(path.join(f.directory, "background-relay")), false);
});

test("outbound delivery is idempotent, preserves authorship, and scopes receipt ownership", async (t) => {
  const f = await fixture(t);
  await f.call("send_to_agent_task", f.request);
  await new Promise(setImmediate);
  const receipt = await f.call("read_agent_delivery", { requestId: f.request.requestId });
  assert.equal(receipt.status, "accepted");
  assert.match(f.calls[0].prompt, /^\[From Antigravity Desktop/);
  assert.equal(f.calls[0].threadId, f.request.conversationId);
  await f.call("send_to_agent_task", f.request);
  assert.equal(f.calls.length, 1);
  assert.equal((await f.call("send_to_agent_task", { ...f.request, prompt: "Changed" })).isError, true);
  f.change({ ...f.identity, id: crypto.randomUUID() });
  assert.match((await f.call("read_agent_delivery", { requestId: f.request.requestId })).error, /does not belong/);
});

test("outbound receipt publication keeps automatic retries on the original task without replay", async (t) => {
  const f = await fixture(t);
  const { requestId, conversationId, ...args } = f.request;
  await f.call("send_to_agent_task", f.request);
  await new Promise(setImmediate);
  const file = path.join(f.directory, "receipts", `${requestId}.json`);
  const saved = fs.readFileSync(file);
  const open = fs.openSync;
  let publish = false;
  let changeSender = false;
  t.mock.method(fs, "openSync", (target, ...rest) => {
    const descriptor = open(target, ...rest);
    if (publish && target === file) {
      publish = false;
      queueMicrotask(() => {
        fs.writeFileSync(file, saved);
        if (changeSender) f.change({ ...f.identity, id: crypto.randomUUID() });
      });
    }
    return descriptor;
  });
  for (const [tool, input] of [["read_agent_delivery", { requestId }], ["send_to_agent_task", { requestId, ...args }]]) {
    fs.writeFileSync(file, saved.subarray(0, 12));
    publish = true;
    const receipt = await f.call(tool, input);
    assert.equal(publish, false);
    assert.equal(receipt.status, "accepted");
    assert.equal(receipt.conversationId, conversationId);
  }
  changeSender = true;
  for (const [tool, input] of [["read_agent_delivery", { requestId }], ["send_to_agent_task", { requestId, ...args }], ["send_to_agent_task", f.request]]) {
    f.change(f.identity);
    fs.writeFileSync(file, "");
    publish = true;
    const denied = await f.call(tool, input);
    assert.equal(denied.isError, true);
    assert.equal(denied.structuredContent.diagnostic.code, "ANTIGRAVITY_SENDER_CHANGED");
    assert.equal(denied.structuredContent.diagnostic.retrySafe, false);
  }
  f.change(f.identity);
  fs.writeFileSync(file, '{"private":"sensitive fragment');
  const failed = await f.call("send_to_agent_task", { requestId, ...args });
  assert.equal(failed.structuredContent.diagnostic.code, "ANTIGRAVITY_RECEIPT_INVALID");
  assert.equal(failed.structuredContent.diagnostic.deliveryState, "unknown");
  assert.equal(failed.structuredContent.diagnostic.retrySafe, false);
  assert.doesNotMatch(JSON.stringify(failed), /sensitive fragment/);
  assert.equal(f.calls.length, 1);
});

test("Claude replies stay bound to the original account across retries, previews and account changes", async (t) => {
  for (const tool of ["send_to_agent_task"]) {
    await t.test(tool, async (t) => {
      const accounts = fixtureAccounts();
      const original = accounts.claude;
      let sends = 0;
      const send = (request) => {
        sends++;
        return {
          status: "sent_unconfirmed", msgId: crypto.randomUUID(), conversationId: request.conversationId ?? crypto.randomUUID(),
          accountContext: { claude: original.fingerprint, codex: accounts.codex.fingerprint },
        };
      };
      const f = await fixture(t, { readAccounts: () => accounts, send, read: () => ({ status: "reply_received", reply: "PRIVATE_CLAUDE_REPLY" }) });
      f.targets.create = send;
      const { conversationId, ...request } = f.request;
      const args = { ...request, target: "claude", ...(tool === "send_to_agent_task" ? { conversationId } : {}) };
      const read = () => f.call("read_agent_delivery", { requestId: args.requestId });
      const list = () => f.call("list_agent_deliveries", { target: "claude" });
      await f.call(tool, args);
      await new Promise(setImmediate);
      assert.equal((await read()).reply, "PRIVATE_CLAUDE_REPLY");
      accounts.codex = { status: "unavailable" };
      assert.equal((await f.call(tool, args)).reply, "PRIVATE_CLAUDE_REPLY");
      assert.equal((await list())[0].replyPreview, "PRIVATE_CLAUDE_REPLY");
      accounts.claude = { status: "verified", fingerprint: "d".repeat(64) };
      const hidden = await list();
      assert.equal(hidden[0].requestId, args.requestId);
      assert.doesNotMatch(JSON.stringify(hidden), /PRIVATE_CLAUDE_REPLY/);
      for (const denied of [await read(), await f.call(tool, args), await f.call(tool, { ...args, waitSec: 0 }), await f.call(tool, { ...args, waitSec: 1 })]) {
        assert.equal(denied.code, "BRIDGE_ACCOUNT_CHANGED");
        assert.doesNotMatch(JSON.stringify(denied), /PRIVATE_CLAUDE_REPLY/);
      }
      accounts.claudeProfiles = [original];
      assert.equal((await read()).reply, "PRIVATE_CLAUDE_REPLY");
      assert.equal((await f.call(tool, args)).reply, "PRIVATE_CLAUDE_REPLY");
      assert.equal(sends, 1);
    });
  }
});

test("outbound summaries keep compacted native reply previews and reject conflicting account evidence", async (t) => {
  const f = await fixture(t);
  const store = new AntigravityDeliveries(path.join(f.directory, "receipts"));
  const reply = "a".repeat(199) + "\u{1F600}" + "private".repeat(8192);
  const accountFingerprint = fixtureAccounts().codex.fingerprint;
  const record = {
    requestId: crypto.randomUUID(), surface: "codex", account: "default", accountFingerprint,
    status: "reply_received", operation: "create_agent_task", cwd: f.directory, sender: { provider: "antigravity", id: f.identity.id },
    reply, response: reply, reason: "original reason", createdAt: "2026-12-24T09:00:00Z", finishedAt: "2026-12-24T09:01:00Z",
    result: { reply, response: reply, assistantItems: [{ text: reply }], accountContext: { codex: accountFingerprint } },
  };
  store.write(record);
  const listed = (await f.call("list_agent_deliveries"))[0];
  assert.deepEqual(listed, {
    requestId: record.requestId, target: "codex", account: "default", accountFingerprint, status: record.status, conversationId: null,
    operation: record.operation, createdAt: record.createdAt, finishedAt: record.finishedAt, hasReply: true, replyPreview: reply.slice(0, 200), reason: record.reason,
  });
  assert.deepEqual(store.read(record.requestId), record);
  store.write({ ...record, result: { ...record.result, accountContext: { codex: "b".repeat(64) } } });
  const hidden = (await f.call("list_agent_deliveries"))[0];
  assert.equal(hidden.replyPreview, undefined);
  assert.equal(hidden.reason, undefined);
  assert.equal(hidden.accountFingerprint, accountFingerprint);
});

test("Claude receipts without account evidence cannot return a reply or recover one from a different account", async (t) => {
  const f = await fixture(t);
  const store = new AntigravityDeliveries(path.join(f.directory, "receipts"));
  for (const result of [{ reply: "PRIVATE_UNBOUND_REPLY" }, { msgId: crypto.randomUUID() }]) {
    const requestId = crypto.randomUUID();
    store.write({
      requestId, digest: "e".repeat(64), status: result.reply ? "reply_received" : "sent_unconfirmed",
      surface: "claude", cwd: f.directory, sender: { provider: "antigravity", id: f.identity.id }, result,
    });
    const denied = await f.call("read_agent_delivery", { requestId });
    assert.equal(denied.code, "BRIDGE_ACCOUNT_CHANGED");
    assert.doesNotMatch(JSON.stringify(denied), /PRIVATE_UNBOUND_REPLY/);
  }
  assert.doesNotMatch(JSON.stringify(await f.call("list_agent_deliveries")), /PRIVATE_UNBOUND_REPLY/);
  assert.equal(f.calls.length, 0);
});

test("outbound rejects cross-project and changing native permissions before delivery", async (t) => {
  const f = await fixture(t);
  assert.equal((await f.call("send_to_agent_task", { ...f.request, cwd: os.tmpdir() })).isError, true);
  assert.deepEqual(f.calls, []);
  f.beforeDispatch(() => f.change({ ...f.identity, permissionFingerprint: "changed" }));
  await f.call("send_to_agent_task", f.request);
  await new Promise(setImmediate);
  f.change(f.identity);
  const receipt = await f.call("read_agent_delivery", { requestId: f.request.requestId });
  assert.equal(receipt.status, "failed");
  assert.equal(receipt.isError, true);
  assert.equal(receipt.structuredContent.diagnostic.code, "ANTIGRAVITY_SENDER_CHANGED");
  assert.equal(receipt.structuredContent.diagnostic.deliveryState, "not_sent");
  assert.equal(receipt.structuredContent.diagnostic.sent, false);
  assert.deepEqual(receipt.structuredContent.diagnostic.causeCodes, receipt.diagnostic.causeCodes);
  assert.match(receipt.reports, /Bridge diagnostic/);
  assert.match(receipt.reason, /permissions changed/);
  const repeated = await f.call("send_to_agent_task", f.request);
  assert.equal(repeated.isError, true);
  assert.equal(repeated.structuredContent.diagnostic.reportId, receipt.structuredContent.diagnostic.reportId);
  assert.deepEqual(f.calls, []);
});

test("outbound receipt recovery preserves durable state only for an unavailable native receipt", async (t) => {
  const msgId = crypto.randomUUID();
  const f = await fixture(t, {
    send: () => ({ status: "sent_unconfirmed", msgId, accountContext: claudeContext }),
    read: () => { throw Object.assign(new Error("The native receipt is unavailable in this bridge process"), { code: "ANTIGRAVITY_NATIVE_RECEIPT_UNAVAILABLE" }); },
  });
  const request = { ...f.request, target: "claude" };
  await f.call("send_to_agent_task", request);
  await new Promise(setImmediate);
  const receipt = await f.call("read_agent_delivery", { requestId: request.requestId });
  assert.equal(receipt.isError, true);
  assert.equal(receipt.requestId, request.requestId);
  assert.equal(receipt.status, "sent_unconfirmed");
  assert.equal(receipt.result.msgId, msgId);
  assert.equal(receipt.result.completed, false);
  assert.equal(receipt.nativeReceipt, null);
  assert.match(receipt.recovery, /do not resend/);
  assert.match(receipt.receiptError, /unavailable/);
  assert.equal(receipt.structuredContent.diagnostic.code, "ANTIGRAVITY_NATIVE_RECEIPT_UNAVAILABLE");
  assert.equal(receipt.structuredContent.diagnostic.deliveryState, "not_applicable");
  assert.equal(receipt.structuredContent.diagnostic.ids.msgId, msgId);
  assert.equal(f.calls[1].msgId, msgId);
  await f.call("send_to_agent_task", request);
  assert.equal(f.calls.filter((call) => call.prompt).length, 1);
});

test("uncertain outbound failures remain reportable and are never resent or disclosed to another sender", async (t) => {
  const f = await fixture(t, {
    send: () => { throw Object.assign(new Error("Native send failed; token=PRIVATE_TOKEN; https://private.example/path"), { code: "EPIPE", phase: "dispatch", deliveryState: "unknown", stdout: "PRIVATE_STDOUT" }); },
  });
  f.request.prompt = "PRIVATE_PROMPT";
  await f.call("send_to_agent_task", f.request);
  await new Promise(setImmediate);
  const receipt = await f.call("read_agent_delivery", { requestId: f.request.requestId });
  assert.equal(receipt.isError, true);
  assert.equal(receipt.status, "unknown");
  assert.equal(receipt.structuredContent.diagnostic.code, "EPIPE");
  assert.equal(receipt.structuredContent.diagnostic.deliveryState, "unknown");
  assert.equal(receipt.structuredContent.diagnostic.sent, null);
  assert.equal(receipt.structuredContent.diagnostic.retrySafe, false);
  assert.equal(receipt.structuredContent.diagnostic.ids.requestId, f.request.requestId);
  assert.equal(receipt.structuredContent.diagnostic.ids.conversationId, f.request.conversationId);
  assert.doesNotMatch(receipt.reports + JSON.stringify(receipt.structuredContent), /PRIVATE_|private\.example/);
  const repeated = await f.call("send_to_agent_task", f.request);
  assert.equal(repeated.isError, true);
  assert.equal(repeated.structuredContent.diagnostic.reportId, receipt.structuredContent.diagnostic.reportId);
  assert.equal(f.calls.filter((call) => call.prompt).length, 1);
  f.change({ ...f.identity, id: crypto.randomUUID() });
  const denied = await f.call("read_agent_delivery", { requestId: f.request.requestId });
  assert.equal(denied.isError, true);
  assert.equal(denied.structuredContent.diagnostic.code, "ANTIGRAVITY_RECEIPT_OWNER_MISMATCH");
  assert.notEqual(denied.structuredContent.diagnostic.reportId, receipt.structuredContent.diagnostic.reportId);
  assert.equal(denied.diagnostic, undefined);
  assert.equal(denied.result, undefined);
});

test("outbound receipt reads propagate native ownership and account errors without recovery", async (t) => {
  for (const [message, code] of [
    ["Native receipt does not belong to this Antigravity conversation", "ANTIGRAVITY_RECEIPT_OWNER_MISMATCH"],
    ["Claude account identity changed", "BRIDGE_ACCOUNT_IDENTITY_CHANGED"],
    ["The native receipt is unavailable in this bridge process", undefined],
  ]) {
    await t.test(message + (code ? ` (${code})` : " (untyped)"), async (t) => {
      const f = await fixture(t, {
        send: () => ({ status: "sent_unconfirmed", msgId: crypto.randomUUID(), accountContext: claudeContext }),
        read: () => { throw Object.assign(new Error(message), { code }); },
      });
      await f.call("send_to_agent_task", { ...f.request, target: "claude" });
      await new Promise(setImmediate);
      const receipt = await f.call("read_agent_delivery", { requestId: f.request.requestId });
      assert.equal(receipt.isError, true);
      assert.equal(receipt.error, message);
      assert.equal(receipt.recovery, undefined);
      assert.equal(receipt.nativeReceipt, undefined);
      assert.equal(receipt.result, undefined);
    });
  }
});

test("outbound reload waits for dispatch, transfers state and reads durable receipts without replay", async (t) => {
  let finish;
  const previous = await fixture(t, { send: () => new Promise((resolve) => { finish = resolve; }) });
  await previous.call("send_to_agent_task", previous.request);
  await new Promise(setImmediate);
  assert.equal(previous.bridge.reload.inspect().reloadable, false);
  await assert.rejects(previous.bridge.reload.control("quiesce"), /deliveries are still active/);
  finish({ status: "accepted" });
  await new Promise(setImmediate);
  const { state } = await previous.bridge.reload.control("quiesce");
  assert.equal(previous.lifecycle.quiesced, 1);
  const blocked = await previous.call("send_to_agent_task", { ...previous.request, requestId: crypto.randomUUID() });
  assert.equal(blocked.isError, true);
  assert.match(blocked.error, /quiesced/);
  assert.equal(blocked.structuredContent.diagnostic.deliveryState, "not_sent");
  const background = await previous.client.callTool({ name: "worker_status", arguments: {} });
  assert.equal(background.isError, true);
  assert.match(background.content[0].text, /quiesced/);
  assert.equal(background.structuredContent.diagnostic.code, "MCP_WORKER_QUIESCED");
  const next = await fixture(t, { directory: previous.directory, identity: previous.identity, staged: true });
  assert.equal((await next.call("agent_bridge_status")).isError, true);
  await assert.rejects(next.bridge.reload.control("restore", { ...state, payload: { ...state.payload, directory: os.tmpdir() } }), /directory changed/);
  await next.bridge.reload.control("restore", state);
  assert.deepEqual(next.lifecycle.restored, { receiptIds: ["fixture"] });
  assert.equal(next.lifecycle.activated, 0);
  await next.bridge.reload.control("activate");
  assert.equal(next.lifecycle.activated, 1);
  const receipt = await next.call("read_agent_delivery", { requestId: previous.request.requestId });
  assert.equal(receipt.status, "accepted");
  assert.equal((await next.call("send_to_agent_task", previous.request)).status, "accepted");
  assert.equal(previous.calls.length, 1);
  assert.deepEqual(next.calls, []);
  await previous.bridge.reload.control("resume");
  assert.equal(previous.lifecycle.activated, 1);
});

test("automatic routing requires a verified checkout even when a task reports ready", async (t) => {
  const f = await fixture(t);
  f.targets.list = async () => [{ target: "codex", conversationId: crypto.randomUUID(), ready: true }];
  const { conversationId, ...request } = f.request;
  const rejected = await f.call("send_to_agent_task", request);
  assert.equal(rejected.code, "ANTIGRAVITY_RECIPIENT_MISSING");
  assert.equal(f.calls.length, 0);
});

test("a completed Codex turn with no reply settles polling and remains completed on reread", async (t) => {
  let reads = 0;
  const f = await fixture(t, {
    send: () => ({ status: "accepted", codexTracked: true }),
    read: () => { reads++; return { status: "completed", completed: true, replyObservation: { status: "completed_no_reply" } }; },
  });
  const sent = await f.call("send_to_agent_task", { ...f.request, waitSec: 3 });
  const recovered = await f.call("read_agent_delivery", { requestId: f.request.requestId });
  for (const result of [sent, recovered]) {
    assert.equal(result.status, "completed");
    assert.equal(result.result.completed, true);
    assert.equal(result.result.replyObservation.status, "completed_no_reply");
    assert.equal(result.reply, undefined);
    assert.equal(result.response, undefined);
  }
  assert.equal(reads, 1);
  const list = await f.call("list_agent_deliveries", { status: "completed" });
  assert.equal(list[0].hasReply, false);
});

test("a large Codex reply remains readable across polling, restart, listing and retry", async (t) => {
  const assistantItems = [{ id: "a1", text: "x".repeat(450000) }, { id: "a2", text: "y".repeat(450000) }];
  const reply = assistantItems.map((item) => item.text).join("\n\n");
  const f = await fixture(t, {
    send: () => ({ status: "accepted", codexTracked: true }),
    read: () => ({ status: "reply_received", completed: true, response: reply, reply, assistantItems }),
  });
  const sent = await f.call("send_to_agent_task", { ...f.request, waitSec: 3 });
  const store = new AntigravityDeliveries(path.join(f.directory, "receipts"));
  const requestId = f.request.requestId;
  assert.ok(fs.statSync(store.file(requestId)).size < 1024 * 1024);
  const read = await f.call("read_agent_delivery", { requestId });
  const retried = await f.call("send_to_agent_task", f.request);
  for (const saved of [sent, read, retried, store.read(requestId)]) {
    assert.equal(saved.status, "reply_received");
    assert.equal(saved.reply, reply);
    assert.equal(saved.response, reply);
    assert.equal(saved.result.reply, reply);
    assert.equal(saved.result.response, reply);
    assert.deepEqual(saved.result.assistantItems, assistantItems);
  }
  assert.equal((await f.call("list_agent_deliveries"))[0].hasReply, true);
  assert.equal(f.calls.filter(({ prompt }) => prompt).length, 1);
});

test("outbound auto-routing, create_agent_task, and waitSec reply elevation work for Codex and Claude", async (t) => {
  const f = await fixture(t);
  const codexId = crypto.randomUUID();
  const claudeId = crypto.randomUUID();
  const claudeMsgId = crypto.randomUUID();
  const createdId = crypto.randomUUID();
  let codexReads = 0;
  let claudeReads = 0;

  const customTargets = {
    list: async () => [
      { target: "codex", threadId: codexId, conversationId: codexId, cwd: f.directory, title: "Codex A", ready: true, compatible: true },
      { target: "claude", sessionId: claudeId, conversationId: claudeId, taskId: "local_1", cwd: f.directory, title: "Claude A", status: "ready", ready: true, compatible: true },
    ],
    send: async (req) => {
      assert.equal(req.automatic, true);
      return req.target === "codex"
        ? { status: "accepted", threadId: req.threadId, codexTracked: true }
        : { status: "sent_unconfirmed", sessionId: req.sessionId, msgId: claudeMsgId, accountContext: claudeContext };
    },
    create: async (req) => ({ target: "codex", threadId: createdId, conversationId: createdId, turnId: crypto.randomUUID(), cwd: req.cwd, title: req.name ?? "New", status: "accepted", completed: false, newTask: true, codexTracked: true }),
    read: async (req) => {
      if (req.target === "codex" && req.requestId) {
        codexReads++;
        return codexReads >= 2
          ? { target: "codex", threadId: req.threadId ?? createdId, status: "reply_received", completed: true, response: "codex waited reply", reply: "codex waited reply" }
          : { target: "codex", threadId: req.threadId ?? createdId, status: "accepted", completed: false, replyObservation: { status: "pending" } };
      }
      if (req.target === "claude" && req.msgId) {
        claudeReads++;
        return claudeReads >= 2
          ? { msgId: claudeMsgId, status: "reply_received", reply: "claude waited reply" }
          : { msgId: claudeMsgId, status: "sent_unconfirmed" };
      }
      return { status: "idle" };
    },
    close: async () => {},
    reloadReason: () => null,
    quiesce: async () => {},
    exportReloadState: () => ({}),
    restoreReloadState: () => {},
    activate: async () => {},
  };
  const b2 = createAntigravityOutboundBridge({ readAccounts: fixtureAccounts, targets: customTargets, resolveSender: async () => structuredClone(f.identity), deliveries: new AntigravityDeliveries(path.join(f.directory, "r2")), rootPolicy: { assert() {} }, env: { HOME: f.directory, USERPROFILE: f.directory }, channel: { send() {}, on() {} } });
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
  const c2 = new Client({ name: "t2", version: "1" });
  const [tA, tB] = InMemoryTransport.createLinkedPair();
  await b2.server.connect(tA);
  await c2.connect(tB);
  t.after(async () => { await c2.close(); await b2.close(); });
  const call2 = async (name, args = {}) => {
    const res = await c2.callTool({ name, arguments: args });
    return { ...JSON.parse(res.content[0].text), isError: res.isError };
  };

  codexReads = 0;
  const sentCodex = await call2("send_to_agent_task", { target: "codex", requestId: crypto.randomUUID(), cwd: f.directory, prompt: "Auto codex", waitSec: 3 });
  assert.equal(sentCodex.conversationId, codexId);
  assert.equal(sentCodex.status, "reply_received");
  assert.equal(sentCodex.reply, "codex waited reply");

  claudeReads = 0;
  const sentClaude = await call2("send_to_agent_task", { target: "claude", requestId: crypto.randomUUID(), cwd: f.directory, prompt: "Auto claude", waitSec: 3 });
  assert.equal(sentClaude.conversationId, claudeId);
  assert.equal(sentClaude.status, "reply_received");
  assert.equal(sentClaude.reply, "claude waited reply");

  codexReads = 0;
  const createReqId = crypto.randomUUID();
  const created = await call2("create_agent_task", { target: "codex-desktop", requestId: createReqId, cwd: f.directory, prompt: "Build feature", name: "Feature task", waitSec: 3 });
  assert.equal(created.status, "reply_received");
  assert.equal(created.reply, "codex waited reply");
  assert.equal((await call2("read_agent_delivery", { requestId: createReqId })).status, "reply_received");

  const deliveriesList = await c2.callTool({ name: "list_agent_deliveries", arguments: { limit: 10 } });
  const parsedList = JSON.parse(deliveriesList.content[0].text);
  assert.equal(parsedList.length, 3);
  assert.equal(parsedList.every((row) => row.status === "reply_received" && row.hasReply === true), true);

  customTargets.readiness = async () => ({ accounts: { codex: "verified", claude: "verified" }, codex: { available: true, total: 1, ready: 1, canCreate: true }, claude: { available: true, total: 1, ready: 1, compatible: 1, dormant: 0 } });
  const readyStatus = await call2("agent_bridge_status", { checkReadiness: true });
  assert.equal(readyStatus.readiness.codex.ready, 1);
  assert.equal(readyStatus.readiness.claude.compatible, 1);
  assert.deepEqual(readyStatus.creatableTargets, ["codex-desktop"]);
});

for (const target of ["codex", "claude"]) {
  test(`automatic ${target} delivery prefers idle, accepts one running task and pins retries to the original`, async (t) => {
    const f = await fixture(t);
    const busy = { target, conversationId: crypto.randomUUID(), cwd: f.directory, state: "running", ready: false, compatible: true, ...(target === "claude" ? { taskId: "local_busy" } : {}) };
    const idle = { ...busy, conversationId: crypto.randomUUID(), state: "idle", ready: true, ...(target === "claude" ? { taskId: "local_idle" } : {}) };
    const waiting = { ...busy, conversationId: crypto.randomUUID(), state: "waiting" };
    const incompatible = { ...busy, conversationId: crypto.randomUUID(), compatible: false };
    const rows = [busy, waiting, incompatible];
    f.targets.list = async () => rows;
    const send = (id) => f.call("send_to_agent_task", { target, cwd: f.directory, requestId: id, prompt: "Current work" });
    const requestId = crypto.randomUUID();
    assert.equal((await send(requestId)).conversationId, busy.conversationId);
    await new Promise(setImmediate);
    rows.push(idle);
    assert.equal((await send(requestId.toUpperCase())).conversationId, busy.conversationId);
    assert.equal((await send(crypto.randomUUID())).conversationId, idle.conversationId);
    await new Promise(setImmediate);
    assert.deepEqual(f.calls.map(({ conversationId, automatic, taskId }) => [conversationId, automatic, taskId]), [
      [busy.conversationId, true, busy.taskId],
      [idle.conversationId, true, idle.taskId],
    ]);
    rows.pop();
    rows.push({ ...busy, conversationId: crypto.randomUUID() });
    assert.equal((await send(crypto.randomUUID())).code, "ANTIGRAVITY_RECIPIENT_AMBIGUOUS");
    rows.pop();
    rows.shift();
    assert.equal((await send(crypto.randomUUID())).code, "ANTIGRAVITY_RECIPIENT_MISSING");
    assert.equal(f.calls.length, 2);
  });
}

test("a Claude turn that absorbed a message remains marked on subsequent delivery reads", async (t) => {
  const msgId = crypto.randomUUID();
  const f = await fixture(t, {
    send: () => ({ msgId, status: "sent_unconfirmed", accountContext: claudeContext, deliveredWhileBusy: true }),
    read: () => ({ msgId, status: "reply_received", reply: "Closing text", replyAbsorbed: true }),
  });
  const request = { ...f.request, target: "claude", waitSec: 2 };
  const first = await f.call("send_to_agent_task", request);
  const later = await f.call("read_agent_delivery", { requestId: request.requestId });
  for (const record of [first, later]) {
    assert.equal(record.status, "reply_received");
    assert.equal(record.reply, "Closing text");
    assert.equal(record.result.deliveredWhileBusy, true);
    assert.equal(record.result.replyAbsorbed, true);
  }
  assert.equal(f.calls.filter(({ prompt }) => prompt).length, 1);
});

test("auto-routed send retries remain idempotent after recipient turns busy and terminal API errors preserve exact diagnostic codes", async (t) => {
  const f = await fixture(t);
  const codexId = crypto.randomUUID();
  const claudeId = crypto.randomUUID();
  const apiErrMsgId = crypto.randomUUID();
  let codexReady = true;
  let sends = 0;
  const customTargets = {
    list: async () => [
      { target: "codex", threadId: codexId, conversationId: codexId, cwd: f.directory, title: "Codex Single", ready: codexReady, compatible: true },
      { target: "claude", sessionId: claudeId, conversationId: claudeId, taskId: "local_err", cwd: f.directory, title: "Claude Err", status: "ready", ready: true, compatible: true },
    ],
    send: async (req) => {
      sends++;
      if (req.target === "codex") {
        codexReady = false;
        return { status: "accepted", threadId: req.threadId, conversationId: req.threadId, codexTracked: false };
      }
      return { status: "sent_unconfirmed", sessionId: req.sessionId, conversationId: req.sessionId, msgId: apiErrMsgId, accountContext: claudeContext };
    },
    read: async (req) => {
      if (req.target === "claude" && req.msgId === apiErrMsgId) {
        return { msgId: apiErrMsgId, status: "sent_unconfirmed", reasonCode: "CLAUDE_RECIPIENT_API_ERROR", reason: "You've hit your 5-hour limit" };
      }
      return { status: "idle" };
    },
    close: async () => {},
    reloadReason: () => null,
    quiesce: async () => {},
    exportReloadState: () => ({}),
    restoreReloadState: () => {},
    activate: async () => {},
  };
  const b = createAntigravityOutboundBridge({ readAccounts: fixtureAccounts, targets: customTargets, resolveSender: async () => structuredClone(f.identity), deliveries: new AntigravityDeliveries(path.join(f.directory, "r3")), rootPolicy: { assert() {} }, env: { HOME: f.directory, USERPROFILE: f.directory }, channel: { send() {}, on() {} } });
  const c = new Client({ name: "t3", version: "1" });
  const [tA, tB] = InMemoryTransport.createLinkedPair();
  await b.server.connect(tA);
  await c.connect(tB);
  t.after(async () => { await c.close(); await b.close(); });
  const call = async (name, args = {}) => {
    const res = await c.callTool({ name, arguments: args });
    return { ...JSON.parse(res.content[0].text), isError: res.isError, structuredContent: res.structuredContent };
  };

  const autoReqId = crypto.randomUUID();
  await call("send_to_agent_task", { target: "codex", requestId: autoReqId, cwd: f.directory, prompt: "Run once", waitSec: 1 });
  assert.equal(codexReady, false);
  assert.equal(sends, 1);

  const retryWithoutId = await call("send_to_agent_task", { target: "codex", requestId: autoReqId, cwd: f.directory, prompt: "Run once" });
  assert.equal(retryWithoutId.isError, undefined);
  assert.equal(retryWithoutId.status, "accepted");
  assert.equal(retryWithoutId.conversationId, codexId);

  const retryWithId = await call("send_to_agent_task", { target: "codex", conversationId: codexId, requestId: autoReqId, cwd: f.directory, prompt: "Run once" });
  assert.equal(retryWithId.isError, undefined);
  assert.equal(retryWithId.status, "accepted");
  assert.equal(sends, 1);

  const errReqId = crypto.randomUUID();
  await call("send_to_agent_task", { target: "claude", requestId: errReqId, cwd: f.directory, prompt: "Hit quota" });
  await new Promise(setImmediate);
  const firstErrRead = await call("read_agent_delivery", { requestId: errReqId });
  assert.equal(firstErrRead.isError, true);
  assert.equal(firstErrRead.structuredContent.diagnostic.code, "CLAUDE_RECIPIENT_API_ERROR");
  assert.equal(firstErrRead.structuredContent.diagnostic.deliveryState, "unknown");
  assert.equal(firstErrRead.structuredContent.diagnostic.retrySafe, false);

  const secondErrRead = await call("read_agent_delivery", { requestId: errReqId });
  assert.equal(secondErrRead.isError, true);
  assert.equal(secondErrRead.structuredContent.diagnostic.code, "CLAUDE_RECIPIENT_API_ERROR");
  assert.equal(secondErrRead.structuredContent.diagnostic.deliveryState, "unknown");

  const claudeRetryWithoutId = await call("send_to_agent_task", { target: "claude", requestId: errReqId, cwd: f.directory, prompt: "Hit quota" });
  assert.equal(claudeRetryWithoutId.isError, true);
  assert.equal(claudeRetryWithoutId.structuredContent.diagnostic.code, "CLAUDE_RECIPIENT_API_ERROR");
  assert.equal(claudeRetryWithoutId.conversationId, claudeId);
});

test("S2 and D3/D4 MCP: missing Codex observation receipt preserves delivery record and auto-routing rejects unknown-activity tasks", async (t) => {
  const f = await fixture(t, {
    send: (req) => ({ status: "accepted", threadId: req.threadId, conversationId: req.conversationId, codexTracked: true }),
    read: () => { throw Object.assign(new Error("The native Codex observation receipt is unavailable in this bridge process"), { code: "ANTIGRAVITY_NATIVE_RECEIPT_UNAVAILABLE" }); },
  });
  await f.call("send_to_agent_task", f.request);
  await new Promise(setImmediate);
  const receipt = await f.call("read_agent_delivery", { requestId: f.request.requestId });
  assert.equal(receipt.isError, true);
  assert.equal(receipt.requestId, f.request.requestId);
  assert.equal(receipt.status, "accepted");
  assert.equal(receipt.conversationId, f.request.conversationId);
  assert.equal(receipt.nativeReceipt, null);
  assert.match(receipt.recovery, /do not resend/i);
  assert.equal(receipt.structuredContent.diagnostic.code, "ANTIGRAVITY_NATIVE_RECEIPT_UNAVAILABLE");
  assert.equal(receipt.structuredContent.diagnostic.deliveryState, "not_applicable");
  assert.equal(receipt.structuredContent.diagnostic.retrySafe, false);

  const customTargets = {
    list: async (req) => {
      await req.beforeSend();
      if (req.target === "all") {
        return { partial: true, items: [{ target: "claude", conversationId: crypto.randomUUID(), cwd: f.directory, state: "unknown", ready: false, compatible: true }], unavailable: [{ source: "codex", code: "CODEX_PROJECT_UNMATCHED", reason: "Sender project must match saved project" }] };
      }
      return [{ target: "claude", conversationId: crypto.randomUUID(), cwd: f.directory, state: "unknown", status: "connected", compatible: true }];
    },
    send: async () => assert.fail("Must not auto-route to session without ready: true"),
    read: async () => ({ status: "idle" }),
    close: async () => {},
    reloadReason: () => null,
    quiesce: async () => {},
    exportReloadState: () => ({}),
    restoreReloadState: () => {},
    activate: async () => {},
  };
  const b = createAntigravityOutboundBridge({ readAccounts: fixtureAccounts, targets: customTargets, resolveSender: async () => structuredClone(f.identity), deliveries: new AntigravityDeliveries(path.join(f.directory, "s2-d3")), rootPolicy: { assert() {} }, env: { HOME: f.directory, USERPROFILE: f.directory }, channel: { send() {}, on() {} } });
  const c = new Client({ name: "s2-d3", version: "1" });
  const [tA, tB] = InMemoryTransport.createLinkedPair();
  await b.server.connect(tA);
  await c.connect(tB);
  t.after(async () => { await c.close(); await b.close(); });
  const listed = await c.callTool({ name: "list_agent_tasks", arguments: {} });
  const parsedListed = JSON.parse(listed.content[0].text);
  assert.equal(parsedListed.partial, true);
  assert.equal(parsedListed.unavailable[0].source, "codex");

  const unreadySend = await c.callTool({ name: "send_to_agent_task", arguments: { target: "claude", requestId: crypto.randomUUID(), cwd: f.directory, prompt: "Auto route check" } });
  assert.equal(unreadySend.isError, true);
  assert.equal(unreadySend.structuredContent.diagnostic.code, "ANTIGRAVITY_RECIPIENT_MISSING");
});

test("a Codex delivery with an unknown outcome is resolved from its observation after a rejected send or a crash", async (t) => {
  const reply = { target: "codex", status: "reply_received", completed: true, response: "CODEX REPLY", reply: "CODEX REPLY" };
  let reads = 0;
  const f = await fixture(t, {
    send: () => { throw Object.assign(new Error("Relay response was lost"), { code: "EPIPE", phase: "dispatch", deliveryState: "unknown" }); },
    read: () => ++reads < 2 ? { target: "codex", status: "accepted", completed: false, replyObservation: { status: "pending" } } : reply,
  });
  const sent = await f.call("send_to_agent_task", { ...f.request, waitSec: 5 });
  assert.equal(sent.status, "reply_received");
  assert.equal(sent.reply, "CODEX REPLY");
  assert.equal(sent.isError, undefined);
  assert.equal(sent.diagnostic, undefined);
  assert.equal(reads, 2);
  const observed = f.calls.at(-1);
  assert.equal(observed.requestId, f.request.requestId);
  assert.equal(observed.threadId, f.request.conversationId);
  assert.equal(f.calls.filter((call) => call.prompt).length, 1);
  assert.equal((await f.call("read_agent_delivery", { requestId: f.request.requestId })).status, "reply_received");
  assert.equal(reads, 2);

  const orphan = crypto.randomUUID();
  fs.writeFileSync(path.join(f.directory, "receipts", orphan + ".json"), JSON.stringify({ requestId: orphan, digest: "d".repeat(64), status: "pending", operation: "send_to_agent_task", cwd: f.directory, sender: { provider: "antigravity", id: f.identity.id }, conversationId: f.request.conversationId, surface: "codex", createdAt: new Date().toISOString() }));
  const recovered = await f.call("read_agent_delivery", { requestId: orphan });
  assert.equal(recovered.status, "reply_received");
  assert.equal(recovered.reply, "CODEX REPLY");
  assert.equal((await f.call("list_agent_deliveries", { status: "reply_received" })).isError, undefined);
});

test("an unknown Codex delivery without a stored observation keeps its original diagnostic and does not wait", async (t) => {
  const f = await fixture(t, {
    send: () => { throw Object.assign(new Error("Relay response was lost"), { code: "EPIPE", phase: "dispatch", deliveryState: "unknown" }); },
    read: () => { throw Object.assign(new Error("The native Codex observation receipt is unavailable in this bridge process"), { code: "ANTIGRAVITY_NATIVE_RECEIPT_UNAVAILABLE" }); },
  });
  const started = Date.now();
  const receipt = await f.call("send_to_agent_task", { ...f.request, waitSec: 30 });
  assert.ok(Date.now() - started < 15000);
  assert.equal(receipt.isError, true);
  assert.equal(receipt.status, "unknown");
  assert.equal(receipt.structuredContent.diagnostic.code, "EPIPE");
  assert.equal(receipt.structuredContent.diagnostic.deliveryState, "unknown");
  assert.equal(receipt.replyObservation.status, "unavailable");
  assert.equal(receipt.replyObservation.code, "ANTIGRAVITY_NATIVE_RECEIPT_UNAVAILABLE");
});

test("auto-routing refuses a partial listing and names each unavailable source", async (t) => {
  const f = await fixture(t);
  const ready = { target: "claude", conversationId: crypto.randomUUID(), taskId: "local_1", cwd: f.directory, state: "idle", ready: true, compatible: true };
  for (const items of [[ready], []]) {
    f.targets.list = async () => ({ partial: true, items, unavailable: [{ source: "claude", code: "CLAUDE_ACCOUNT_UNREADABLE", reason: "Second account could not be checked" }] });
    const sent = await f.call("send_to_agent_task", { target: "claude", requestId: crypto.randomUUID(), cwd: f.directory, prompt: "Auto route", waitSec: 1 });
    assert.equal(sent.isError, true);
    assert.equal(sent.structuredContent.diagnostic.code, "ANTIGRAVITY_RECIPIENT_UNVERIFIED");
    assert.equal(sent.structuredContent.diagnostic.deliveryState, "not_sent");
    assert.match(sent.error, /claude \(CLAUDE_ACCOUNT_UNREADABLE\): Second account could not be checked/);
    assert.match(sent.error, /exact conversationId/);
  }
  assert.deepEqual(f.calls, []);
  const exact = await f.call("send_to_agent_task", { target: "claude", conversationId: ready.conversationId, taskId: ready.taskId, requestId: crypto.randomUUID(), cwd: f.directory, prompt: "Exact" });
  assert.equal(exact.isError, undefined);
});

test("a failure while waiting after dispatch never reports the sent message as not sent", async (t) => {
  const notSent = (message, code) => Object.assign(new Error(message + " No message was sent."), { code, deliveryState: "not_sent", sent: false, preflight: { status: "blocked", code, reason: message, sent: false } });
  for (const target of ["codex", "claude"]) {
    for (const [name, code, fail] of [
      ["sender verification", "ANTIGRAVITY_SENDER_UNVERIFIED", (f) => { f.change({ status: "unverified", reason: "Process inspection timed out" }); }],
      ["sender permissions", "ANTIGRAVITY_SENDER_CHANGED", (f) => { f.change({ ...f.identity, permissionFingerprint: "changed" }); }],
      ["receipt read", "NATIVE_RELAY_UNREACHABLE", () => { throw notSent("Relay is unreachable.", "NATIVE_RELAY_UNREACHABLE"); }],
      ["nested diagnostic", "NATIVE_RELAY_UNREACHABLE", () => { throw Object.assign(new Error("Relay is unreachable."), { diagnostic: { schemaVersion: 1, code: "NATIVE_RELAY_UNREACHABLE", deliveryState: "not_sent", reason: "Relay is unreachable." } }); }],
    ]) {
      for (const tool of target === "codex" ? ["send_to_agent_task", "create_agent_task"] : ["send_to_agent_task"]) {
        await t.test(target + " " + tool + " " + name, async (t) => {
          let f;
          let sends = 0;
          const outcome = () => { sends++; return target === "codex" ? { status: "accepted", codexTracked: true } : { status: "sent_unconfirmed", msgId: crypto.randomUUID(), accountContext: claudeContext }; };
          f = await fixture(t, { send: outcome, read: () => { fail(f); return { status: target === "codex" ? "accepted" : "sent_unconfirmed" }; } });
          f.targets.create = async () => outcome();
          const { conversationId, ...creation } = f.request;
          const sent = await f.call(tool, { ...(tool === "send_to_agent_task" ? f.request : creation), target, waitSec: 5 });
          assert.equal(sends, 1);
          assert.equal(sent.isError, true);
          assert.equal(sent.deliveryState, "unknown");
          const { diagnostic } = sent.structuredContent;
          assert.equal(diagnostic.code, code);
          assert.equal(diagnostic.phase, "receipt");
          assert.equal(diagnostic.deliveryState, "unknown");
          assert.equal(diagnostic.sent, null);
          assert.equal(diagnostic.retrySafe, false);
          assert.equal(diagnostic.ids.requestId, f.request.requestId);
          assert.doesNotMatch(sent.error + sent.reports, /No message was sent/);
        });
      }
    }
  }
});

test("outbound MCP allows cross-worktree sends and delivery reads while keeping auto-selection and create_agent_task in sender exact directory", async (t) => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "antigravity-out-mcp-wt-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }));
  const git = (cwd, ...args) => {
    const inherited = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")));
    const env = { ...inherited, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: path.join(root, ".empty-gitconfig"), GIT_TERMINAL_PROMPT: "0" };
    return execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=", ...args], { cwd, env, encoding: "utf8", stdio: "pipe", timeout: 30000 }).trim();
  };
  const main = path.join(root, "repo");
  fs.mkdirSync(main, { recursive: true });
  git(main, "init", "--quiet", "--initial-branch=main");
  fs.writeFileSync(path.join(main, "README.md"), "mcp wt\n");
  git(main, "add", "--", "README.md");
  git(main, "commit", "--quiet", "-m", "init");
  const wtAPath = path.join(main, ".claude", "worktrees", "alpha");
  fs.mkdirSync(path.dirname(wtAPath), { recursive: true });
  git(main, "worktree", "add", "--quiet", "--detach", wtAPath, "HEAD");
  const wtA = fs.realpathSync.native(wtAPath);
  const unrelated = path.join(root, "unrelated");
  fs.mkdirSync(unrelated, { recursive: true });
  git(unrelated, "init", "--quiet", "--initial-branch=main");
  fs.writeFileSync(path.join(unrelated, "README.md"), "other\n");
  git(unrelated, "add", "--", "README.md");
  git(unrelated, "commit", "--quiet", "-m", "init");

  const mainCodexId = crypto.randomUUID();
  const wtACodexId = crypto.randomUUID();
  let wtAReady = false;
  const f = await fixture(t, {
    directory: wtA,
    send: (req) => ({ target: req.target, conversationId: req.conversationId, threadId: req.threadId, cwd: main, status: "accepted", completed: false, codexTracked: false }),
  });
  f.targets.list = async (req) => {
    await req.beforeSend();
    return [
      { target: "codex", threadId: mainCodexId, conversationId: mainCodexId, cwd: main, title: "Main Ready", state: "idle", ready: true, compatible: true },
      ...(wtAReady ? [{ target: "codex", threadId: wtACodexId, conversationId: wtACodexId, cwd: wtA, title: "WtA Ready", state: "idle", ready: true, compatible: true }] : []),
    ];
  };
  f.targets.create = async (req) => {
    await req.beforeSend();
    return { target: req.target, conversationId: crypto.randomUUID(), cwd: req.cwd, status: "accepted", completed: false, newTask: true };
  };

  const reqId = crypto.randomUUID();
  const sentToMain = await f.call("send_to_agent_task", { target: "codex", conversationId: mainCodexId, requestId: reqId, cwd: main, prompt: "Cross-worktree send" });
  assert.equal(sentToMain.isError, undefined, JSON.stringify(sentToMain));
  await new Promise(setImmediate);
  const receipt = await f.call("read_agent_delivery", { requestId: reqId });
  assert.equal(receipt.isError, undefined, JSON.stringify(receipt));
  assert.equal(receipt.status, "accepted");
  assert.equal(receipt.cwd, main);

  const deliveries = await f.call("list_agent_deliveries", {});
  assert.equal(deliveries.isError, undefined, JSON.stringify(deliveries));
  assert.equal(deliveries[0].requestId, reqId);

  const readMain = await f.call("read_agent_task", { target: "codex", conversationId: mainCodexId });
  assert.equal(readMain.isError, undefined, JSON.stringify(readMain));

  const autoMissing = await f.call("send_to_agent_task", { target: "codex", requestId: crypto.randomUUID(), cwd: wtA, prompt: "Auto must stay in sender directory" });
  assert.equal(autoMissing.isError, true);
  assert.equal(autoMissing.structuredContent.diagnostic.code, "ANTIGRAVITY_RECIPIENT_MISSING");
  assert.equal(autoMissing.structuredContent.diagnostic.deliveryState, "not_sent");

  wtAReady = true;
  const autoPicked = await f.call("send_to_agent_task", { target: "codex", requestId: crypto.randomUUID(), cwd: wtA, prompt: "Auto picks only sender exact directory" });
  assert.equal(autoPicked.isError, undefined, JSON.stringify(autoPicked));
  assert.equal(autoPicked.conversationId, wtACodexId);

  const createInOtherWt = await f.call("create_agent_task", { target: "codex", requestId: crypto.randomUUID(), cwd: main, prompt: "Create must stay in sender directory" });
  assert.equal(createInOtherWt.isError, true);
  assert.equal(createInOtherWt.structuredContent.diagnostic.deliveryState, "not_sent");

  const unrelatedSend = await f.call("send_to_agent_task", { target: "codex", conversationId: mainCodexId, requestId: crypto.randomUUID(), cwd: unrelated, prompt: "Must fail" });
  assert.equal(unrelatedSend.isError, true);
  assert.equal(unrelatedSend.structuredContent.diagnostic.deliveryState, "not_sent");

  f.change({ ...f.identity, id: crypto.randomUUID(), cwd: main });
  const foreignReceipt = await f.call("read_agent_delivery", { requestId: reqId });
  assert.equal(foreignReceipt.isError, true);
  assert.equal(foreignReceipt.structuredContent.diagnostic.code, "ANTIGRAVITY_RECEIPT_OWNER_MISMATCH");
});

test("create_agent_task refuses a Claude destination without a receipt", async (t) => {
  const f = await fixture(t);
  f.targets.create = async () => assert.fail("must not create");
  const { properties } = (await f.client.listTools()).tools.find((tool) => tool.name === "create_agent_task").inputSchema;
  assert.match(properties.target.description, /Defaults to codex.*Claude sessions cannot be created/);
  for (const target of ["claude", "claude-desktop"]) {
    const requestId = crypto.randomUUID();
    const refused = await f.call("create_agent_task", { target, requestId, cwd: f.directory, prompt: "Fixture only" });
    assert.equal(refused.isError, true);
    assert.equal(refused.code, "CLAUDE_DESKTOP_START_UNAVAILABLE");
    assert.equal(refused.deliveryState, "not_sent");
    assert.equal(fs.existsSync(path.join(f.directory, "receipts", `${requestId}.json`)), false);
  }
});

test("the outbound bridge starts when launched through a linked directory", (t) => {
  const directory = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "antigravity-linked-")));
  const alias = path.join(directory, "src");
  fs.symlinkSync(path.resolve(import.meta.dirname, "../src"), alias, "junction");
  t.after(() => { fs.unlinkSync(alias); fs.rmdirSync(directory); });
  const output = execFileSync(process.execPath, [path.join(alias, "antigravity-outbound-bridge.mjs"), "--version"], { encoding: "utf8", input: "", windowsHide: true });
  assert.match(output, /\d+\.\d+\.\d+/);
});

test("list_agent_deliveries accepts all stored terminal statuses and isolates Codex account digests", async (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "antigravity-outbound-acct-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const identity = { status: "verified", provider: "antigravity", id: crypto.randomUUID(), cwd: dir, mode: "bypass", permissionFingerprint: "initial" };
  const sharedDeliveries = new AntigravityDeliveries(path.join(dir, "outbound-deliveries"));
  const mkBridge = async (codexHome, fingerprint) => {
    const targets = {
      list: async () => [],
      create: async (req) => ({ target: "codex", threadId: crypto.randomUUID(), conversationId: crypto.randomUUID(), cwd: req.cwd, status: "accepted", completed: false, codexTracked: true, accountContext: { codex: fingerprint } }),
      send: async (req) => ({ status: "accepted", conversationId: req.conversationId, accountContext: { codex: fingerprint } }),
      read: async () => ({ status: "idle" }),
      close: async () => {},
    };
    const bridge = createAntigravityOutboundBridge({
      targets,
      resolveSender: async () => identity,
      deliveries: sharedDeliveries,
      rootPolicy: { assert() {} },
      readAccounts: () => ({ codex: { status: "verified", fingerprint }, claude: { status: "unavailable", fingerprint: null } }),
      env: { HOME: dir, USERPROFILE: dir, CODEX_HOME: codexHome, AGENT_RELAY_DIRECTORY: path.join(dir, "relay"), CODEX_BRIDGE_WORKER: "1", CODEX_BRIDGE_STAGED: "0" },
      channel: { send() {}, on() {} },
    });
    const client = new Client({ name: "test", version: "1" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await bridge.server.connect(a);
    await client.connect(b);
    t.after(async () => { await client.close(); await bridge.close(); });
    return async (name, args = {}) => {
      const response = await client.callTool({ name, arguments: args });
      return { body: JSON.parse(response.content[0].text), isError: response.isError };
    };
  };
  const callMain = await mkBridge(path.join(dir, ".codex"), "1".repeat(64));
  const callAcc2 = await mkBridge(path.join(dir, ".codex-acc2"), "2".repeat(64));
  const sharedReqId = crypto.randomUUID();
  const first = await callMain("create_agent_task", { target: "codex", requestId: sharedReqId, cwd: dir, prompt: "Same payload" });
  assert.equal(first.isError, undefined);
  await new Promise(setImmediate);
  const conflict = await callAcc2("create_agent_task", { target: "codex", requestId: sharedReqId, cwd: dir, prompt: "Same payload" });
  assert.equal(conflict.isError, true);
  assert.equal(conflict.body.code, "ANTIGRAVITY_REQUEST_ID_CONFLICT");
  assert.equal(conflict.body.deliveryState, "unknown");

  const secondReqId = crypto.randomUUID();
  const second = await callAcc2("create_agent_task", { target: "codex", requestId: secondReqId, cwd: dir, prompt: "Second account task" });
  assert.equal(second.isError, undefined);
  await new Promise(setImmediate);
  const listed = await callMain("list_agent_deliveries", { limit: 10 });
  assert.equal(listed.isError, undefined);
  const byId = new Map(listed.body.map((row) => [row.requestId, row]));
  assert.equal(byId.get(sharedReqId).account, "default");
  assert.equal(byId.get(sharedReqId).accountFingerprint, "1".repeat(64));
  assert.equal(byId.get(secondReqId).account, "acc2");
  assert.equal(byId.get(secondReqId).accountFingerprint, "2".repeat(64));

  for (const status of ["refused", "held", "denied", "expired", "dropped", "interrupted"]) {
    const res = await callMain("list_agent_deliveries", { status });
    assert.equal(res.isError, undefined, status);
    assert.deepEqual(res.body, []);
  }
  const upperId = crypto.randomUUID().toUpperCase();
  const upperCreate = await callMain("create_agent_task", { target: "codex", requestId: upperId, cwd: dir, prompt: "Upper UUID" });
  assert.equal(upperCreate.isError, undefined);
  assert.equal(upperCreate.body.requestId, upperId.toLowerCase());
  const readBack = await callMain("read_agent_delivery", { requestId: upperId });
  assert.equal(readBack.isError, undefined);
  assert.equal(readBack.body.requestId, upperId.toLowerCase());
});

test("outbound prompt schemas document the 65536 UTF-8 byte limit alongside the 30000 character cap", async (t) => {
  const f = await fixture(t);
  const tools = (await f.client.listTools()).tools;
  for (const name of ["create_agent_task", "send_to_agent_task"]) {
    const promptSchema = tools.find((tool) => tool.name === name).inputSchema.properties.prompt;
    assert.equal(promptSchema.maxLength, 30000, name);
    assert.match(promptSchema.description ?? "", /65536.*UTF-8 bytes/i, name);
  }
});

test("outbound waitSec polling rechecks sender after reading the transcript and withholds replies when sender changes mid-read", async (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "antigravity-outbound-poll-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let currentIdentity = { status: "verified", provider: "antigravity", id: crypto.randomUUID(), cwd: dir, mode: "bypass", permissionFingerprint: "initial" };
  let readAttempts = 0;
  const msgId = crypto.randomUUID();
  const targets = {
    send: async (req) => ({ status: "sent_unconfirmed", conversationId: req.conversationId, msgId, accountContext: claudeContext }),
    read: async (req) => {
      await req.beforeSend();
      readAttempts += 1;
      if (readAttempts >= 3) {
        currentIdentity = { ...currentIdentity, permissionFingerprint: "changed-mid-read" };
        await req.beforeSend();
        return { msgId, status: "reply_received", reply: "PRIVATE_MID_READ_REPLY" };
      }
      await req.beforeSend();
      return { msgId, status: "sent_unconfirmed" };
    },
    close: async () => {},
  };
  const bridge = createAntigravityOutboundBridge({
    targets,
    readAccounts: fixtureAccounts,
    resolveSender: async () => structuredClone(currentIdentity),
    deliveries: new AntigravityDeliveries(path.join(dir, "receipts")),
    rootPolicy: { assert() {} },
    env: { HOME: dir, USERPROFILE: dir, AGENT_RELAY_DIRECTORY: path.join(dir, "relay"), CODEX_BRIDGE_WORKER: "1", CODEX_BRIDGE_STAGED: "0" },
    channel: { send() {}, on() {} },
  });
  const client = new Client({ name: "test", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await bridge.server.connect(a);
  await client.connect(b);
  t.after(async () => { await client.close(); await bridge.close(); });
  const reqId = crypto.randomUUID();
  await client.callTool({ name: "send_to_agent_task", arguments: { target: "claude", conversationId: crypto.randomUUID(), requestId: reqId, cwd: dir, prompt: "hello" } });
  await new Promise(setImmediate);
  readAttempts = 0;
  const waited = await client.callTool({ name: "read_agent_delivery", arguments: { requestId: reqId, waitSec: 5 } });
  assert.equal(waited.isError, true);
  const body = JSON.parse(waited.content[0].text);
  assert.equal(body.code, "ANTIGRAVITY_SENDER_CHANGED");
  assert.doesNotMatch(JSON.stringify(waited), /PRIVATE_MID_READ_REPLY/);

  currentIdentity = { status: "verified", provider: "antigravity", id: crypto.randomUUID(), cwd: dir, mode: "bypass", permissionFingerprint: "steady" };
  let normalAttempts = 0;
  let unavailableMode = null;
  const targets2 = {
    send: async (req) => req.target === "codex"
      ? { status: "accepted", conversationId: req.conversationId, codexTracked: true }
      : { status: "sent_unconfirmed", conversationId: req.conversationId, msgId, accountContext: claudeContext },
    read: async (req) => {
      if (unavailableMode === req.target) {
        currentIdentity = { ...currentIdentity, permissionFingerprint: `changed-in-${req.target}-catch` };
        throw Object.assign(new Error("Native receipt unavailable"), { code: "ANTIGRAVITY_NATIVE_RECEIPT_UNAVAILABLE" });
      }
      await req.beforeSend();
      normalAttempts += 1;
      if (normalAttempts >= 3) return { msgId, status: "reply_received", reply: "polled reply" };
      return { msgId, status: "sent_unconfirmed" };
    },
    close: async () => {},
  };
  const bridge2 = createAntigravityOutboundBridge({
    targets: targets2,
    readAccounts: fixtureAccounts,
    resolveSender: async () => structuredClone(currentIdentity),
    deliveries: new AntigravityDeliveries(path.join(dir, "receipts-2")),
    rootPolicy: { assert() {} },
    env: { HOME: dir, USERPROFILE: dir, AGENT_RELAY_DIRECTORY: path.join(dir, "relay-2"), CODEX_BRIDGE_WORKER: "1", CODEX_BRIDGE_STAGED: "0" },
    channel: { send() {}, on() {} },
  });
  const client2 = new Client({ name: "test-2", version: "1" });
  const [a2, b2] = InMemoryTransport.createLinkedPair();
  await bridge2.server.connect(a2);
  await client2.connect(b2);
  t.after(async () => { await client2.close(); await bridge2.close(); });

  const normalReqId = crypto.randomUUID();
  await client2.callTool({ name: "send_to_agent_task", arguments: { target: "claude", conversationId: crypto.randomUUID(), requestId: normalReqId, cwd: dir, prompt: "poll normally" } });
  await new Promise(setImmediate);
  normalAttempts = 0;
  const normalReply = await client2.callTool({ name: "read_agent_delivery", arguments: { requestId: normalReqId, waitSec: 5 } });
  assert.equal(normalReply.isError, undefined, JSON.stringify(normalReply));
  assert.equal(JSON.parse(normalReply.content[0].text).reply, "polled reply");
  assert.ok(normalAttempts >= 3);

  const claudeCatchId = crypto.randomUUID();
  await client2.callTool({ name: "send_to_agent_task", arguments: { target: "claude", conversationId: crypto.randomUUID(), requestId: claudeCatchId, cwd: dir, prompt: "claude catch recheck" } });
  await new Promise(setImmediate);
  unavailableMode = "claude";
  const claudeCatch = await client2.callTool({ name: "read_agent_delivery", arguments: { requestId: claudeCatchId, waitSec: 0 } });
  assert.equal(claudeCatch.isError, true);
  assert.equal(JSON.parse(claudeCatch.content[0].text).code, "ANTIGRAVITY_SENDER_CHANGED");

  currentIdentity = { ...currentIdentity, permissionFingerprint: "steady-codex" };
  unavailableMode = null;
  const codexCatchId = crypto.randomUUID();
  await client2.callTool({ name: "send_to_agent_task", arguments: { target: "codex", conversationId: crypto.randomUUID(), requestId: codexCatchId, cwd: dir, prompt: "codex catch recheck" } });
  await new Promise(setImmediate);
  unavailableMode = "codex";
  const codexCatch = await client2.callTool({ name: "read_agent_delivery", arguments: { requestId: codexCatchId, waitSec: 0 } });
  assert.equal(codexCatch.isError, true);
  assert.equal(JSON.parse(codexCatch.content[0].text).code, "ANTIGRAVITY_SENDER_CHANGED");
});

test("legacy Codex retries require a matching sender and verified account while Claude stays independent", async (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "antigravity-outbound-compat-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const identity = { status: "verified", provider: "antigravity", id: crypto.randomUUID(), cwd: dir, mode: "bypass", permissionFingerprint: "initial" };
  const deliveries = new AntigravityDeliveries(path.join(dir, "outbound-deliveries"));
  let codexAccount = { status: "verified", fingerprint: "1".repeat(64) };
  let claudeAccount = { status: "verified", fingerprint: "a".repeat(64) };
  let creates = 0;
  let sends = 0;
  const targets = {
    list: async () => [],
    create: async (req) => { creates++; return { target: "codex", threadId: crypto.randomUUID(), conversationId: crypto.randomUUID(), cwd: req.cwd, status: "accepted", completed: false, codexTracked: true, accountContext: { codex: "1".repeat(64) } }; },
    send: async (req) => { sends++; return { status: "accepted", conversationId: req.conversationId, accountContext: { codex: codexAccount.fingerprint } }; },
    read: async (req) => ({ msgId: req.msgId, status: "reply_received", reply: "legacy claude reply" }),
    close: async () => {},
  };
  const bridge = createAntigravityOutboundBridge({
    targets,
    resolveSender: async () => identity,
    deliveries,
    rootPolicy: { assert() {} },
    readAccounts: () => ({ codex: codexAccount, claude: claudeAccount, claudeProfiles: [] }),
    env: { HOME: dir, USERPROFILE: dir, CODEX_HOME: path.join(dir, ".codex"), AGENT_RELAY_DIRECTORY: path.join(dir, "relay"), CODEX_BRIDGE_WORKER: "1", CODEX_BRIDGE_STAGED: "0" },
    channel: { send() {}, on() {} },
  });
  const client = new Client({ name: "test", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await bridge.server.connect(a);
  await client.connect(b);
  t.after(async () => { await client.close(); await bridge.close(); });
  const call = async (name, args = {}) => {
    const response = await client.callTool({ name, arguments: args });
    return { body: JSON.parse(response.content[0].text), isError: response.isError };
  };

  const legacyCreateId = crypto.randomUUID();
  const legacyCreatePrompt = `[From Antigravity Desktop · ${path.basename(dir)} · Authorized new task handoff]\n[Source conversation: ${identity.id}]\n\nLegacy create`;
  const legacyCreateDigest = crypto.createHash("sha256").update(JSON.stringify({
    target: "codex", cwd: dir, surface: "codex", sender: { provider: "antigravity", id: identity.id }, prompt: legacyCreatePrompt, operation: "create_agent_task",
  })).digest("hex");
  deliveries.write({
    requestId: legacyCreateId, digest: legacyCreateDigest, status: "accepted", operation: "create_agent_task",
    cwd: dir, sender: { provider: "antigravity", id: identity.id }, conversationId: crypto.randomUUID(), surface: "codex",
    createdAt: new Date().toISOString(), result: { status: "accepted", completed: false, accountContext: { codex: "1".repeat(64) } },
  });
  const retriedLegacyCreate = await call("create_agent_task", { target: "codex", requestId: legacyCreateId, cwd: dir, prompt: "Legacy create" });
  assert.equal(retriedLegacyCreate.isError, undefined, JSON.stringify(retriedLegacyCreate));
  assert.equal(retriedLegacyCreate.body.status, "accepted");
  assert.equal(creates, 0);
  const acceptedLegacy = deliveries.read(legacyCreateId);
  deliveries.write({ ...acceptedLegacy, status: "reply_received", reply: "PRIVATE_LEGACY_REPLY" });

  const transientId = crypto.randomUUID();
  const created = await call("create_agent_task", { target: "codex", requestId: transientId, cwd: dir, prompt: "Transient account check" });
  assert.equal(created.isError, undefined);
  await new Promise(setImmediate);
  codexAccount = { status: "unavailable", fingerprint: null };
  const retriedUnavailable = await call("create_agent_task", { target: "codex", requestId: transientId, cwd: dir, prompt: "Transient account check" });
  assert.equal(retriedUnavailable.isError, true);
  assert.equal(retriedUnavailable.body.code, "ANTIGRAVITY_REQUEST_ID_CONFLICT");
  assert.equal(creates, 1);

  codexAccount = { status: "verified", fingerprint: "2".repeat(64) };
  const switchedConflict = await call("create_agent_task", { target: "codex", requestId: transientId, cwd: dir, prompt: "Transient account check" });
  assert.equal(switchedConflict.isError, true);
  assert.equal(switchedConflict.body.code, "ANTIGRAVITY_REQUEST_ID_CONFLICT");
  assert.equal(switchedConflict.body.deliveryState, "unknown");
  const legacyConflict = await call("create_agent_task", { target: "codex", requestId: legacyCreateId, cwd: dir, prompt: "Legacy create" });
  assert.equal(legacyConflict.body.code, "ANTIGRAVITY_REQUEST_ID_CONFLICT");
  const withheld = await call("read_agent_delivery", { requestId: legacyCreateId });
  assert.equal(withheld.body.code, "ANTIGRAVITY_RECEIPT_OWNER_MISMATCH");
  const privateList = await call("list_agent_deliveries");
  assert.doesNotMatch(JSON.stringify([legacyConflict, withheld, privateList]), /PRIVATE_LEGACY_REPLY/);
  assert.equal(creates, 1);

  const convId = crypto.randomUUID();
  const sendId = crypto.randomUUID();
  const legacySendPrompt = `[From Antigravity Desktop · ${path.basename(dir)} · Authorized task handoff]\n[Source conversation: ${identity.id}]\n\nLegacy send`;
  const legacySendDigest = crypto.createHash("sha256").update(JSON.stringify({
    target: "codex", conversationId: convId, cwd: dir, surface: "codex", sender: { provider: "antigravity", id: identity.id }, prompt: legacySendPrompt,
  })).digest("hex");
  deliveries.write({
    requestId: sendId, digest: legacySendDigest, status: "accepted", operation: "send_to_agent_task",
    cwd: dir, sender: { provider: "antigravity", id: identity.id }, conversationId: convId, surface: "codex",
    createdAt: new Date().toISOString(), result: { status: "accepted", completed: false },
  });
  const sendArgs = { target: "codex", conversationId: convId, requestId: sendId, cwd: dir, prompt: "Legacy send" };
  const legacy = deliveries.read(sendId);
  const unverified = await call("send_to_agent_task", sendArgs);
  assert.equal(unverified.body.code, "ANTIGRAVITY_REQUEST_ID_CONFLICT");
  assert.equal((await call("read_agent_delivery", { requestId: sendId })).body.code, "ANTIGRAVITY_RECEIPT_OWNER_MISMATCH");
  legacy.result.accountContext = { codex: codexAccount.fingerprint };
  deliveries.write({ ...legacy, sender: { provider: "antigravity", id: crypto.randomUUID() } });
  assert.equal((await call("send_to_agent_task", sendArgs)).body.code, "ANTIGRAVITY_REQUEST_ID_CONFLICT");
  deliveries.write(legacy);
  const retriedSend = await call("send_to_agent_task", sendArgs);
  assert.equal(retriedSend.isError, undefined, JSON.stringify(retriedSend));
  codexAccount = { status: "verified", fingerprint: "3".repeat(64) };
  assert.equal((await call("send_to_agent_task", sendArgs)).body.code, "ANTIGRAVITY_REQUEST_ID_CONFLICT");
  assert.equal(sends, 0);
  const newArgs = { ...sendArgs, requestId: crypto.randomUUID() };
  await call("send_to_agent_task", newArgs);
  await new Promise(setImmediate);
  codexAccount = { status: "verified", fingerprint: "4".repeat(64) };
  assert.equal((await call("send_to_agent_task", newArgs)).body.code, "ANTIGRAVITY_REQUEST_ID_CONFLICT");
  assert.equal(sends, 1);

  const legacyClaudeId = crypto.randomUUID();
  deliveries.write({
    requestId: legacyClaudeId, digest: "c".repeat(64), status: "sent_unconfirmed", operation: "send_to_agent_task",
    cwd: dir, sender: { provider: "antigravity", id: identity.id }, conversationId: crypto.randomUUID(), surface: "claude",
    createdAt: new Date().toISOString(), result: { status: "sent_unconfirmed", msgId: "msg-legacy", accountContext: { claude: "a".repeat(64), codex: "1".repeat(64) } },
  });
  const claudeRead = await call("read_agent_delivery", { requestId: legacyClaudeId });
  assert.equal(claudeRead.isError, undefined, JSON.stringify(claudeRead));
  assert.equal(claudeRead.body.reply, "legacy claude reply");

  const prunedId = crypto.randomUUID();
  const unverifiedId = crypto.randomUUID();
  const aged = new Date(Date.now() - 35 * 24 * 60 * 60 * 1000);
  for (const requestId of [prunedId, unverifiedId]) {
    const accountContext = requestId === prunedId ? { codex: codexAccount.fingerprint } : undefined;
    deliveries.write({
      requestId, digest: "d".repeat(64), status: "reply_received", operation: "send_to_agent_task",
      cwd: dir, sender: { provider: "antigravity", id: identity.id }, conversationId: convId, surface: "codex",
      createdAt: aged.toISOString(),
      result: { status: "reply_received", completed: true, reply: "old reply", accountContext },
    });
    fs.utimesSync(deliveries.file(requestId), aged, aged);
  }
  deliveries.prune(Date.now(), { force: true });
  assert.equal(fs.existsSync(deliveries.file(prunedId)), false);
  assert.equal(fs.existsSync(deliveries.file(unverifiedId)), false);
  const prunedRead = await call("read_agent_delivery", { requestId: prunedId });
  assert.equal(prunedRead.isError, undefined, JSON.stringify(prunedRead));
  assert.equal(prunedRead.body.status, "reply_received");
  assert.equal(prunedRead.body.pruned, true);
  assert.doesNotMatch(JSON.stringify(prunedRead), /old reply/);
  assert.equal((await call("read_agent_delivery", { requestId: unverifiedId })).body.code, "ANTIGRAVITY_RECEIPT_OWNER_MISMATCH");
  codexAccount = { status: "verified", fingerprint: "5".repeat(64) };
  assert.equal((await call("read_agent_delivery", { requestId: prunedId })).body.code, "ANTIGRAVITY_RECEIPT_OWNER_MISMATCH");

  const sendsBeforeRetry = sends;
  const claudeAutoId = crypto.randomUUID();
  const claudeAutoConv = crypto.randomUUID();
  const claudeAutoTask = `local_${crypto.randomUUID()}`;
  const claudeAutoPrompt = `[From Antigravity Desktop · ${path.basename(dir)} · Authorized task handoff]\n[Source conversation: ${identity.id}]\n\nPruned Claude auto-target`;
  const claudeAutoDigest = crypto.createHash("sha256").update(JSON.stringify({
    target: "claude", conversationId: claudeAutoConv, taskId: claudeAutoTask, cwd: dir, surface: "claude",
    sender: { provider: "antigravity", id: identity.id }, prompt: claudeAutoPrompt,
  })).digest("hex");
  deliveries.write({
    requestId: claudeAutoId, digest: claudeAutoDigest, status: "reply_received", operation: "send_to_agent_task",
    cwd: dir, sender: { provider: "antigravity", id: identity.id }, conversationId: claudeAutoConv, taskId: claudeAutoTask,
    surface: "claude", createdAt: new Date(Date.now() - 35 * 24 * 60 * 60 * 1000).toISOString(),
    result: { status: "reply_received", completed: true, taskId: claudeAutoTask },
  });
  fs.utimesSync(deliveries.file(claudeAutoId), aged, aged);
  deliveries.prune(Date.now(), { force: true });
  assert.equal(fs.existsSync(deliveries.file(claudeAutoId)), false);
  const retriedPrunedClaude = await call("send_to_agent_task", { target: "claude", requestId: claudeAutoId, cwd: dir, prompt: "Pruned Claude auto-target" });
  assert.equal(retriedPrunedClaude.isError, undefined, JSON.stringify(retriedPrunedClaude));
  assert.equal(retriedPrunedClaude.body.pruned, true);
  assert.equal(retriedPrunedClaude.body.status, "reply_received");
  assert.equal(sends, sendsBeforeRetry);
});
