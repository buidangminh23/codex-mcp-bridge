import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { AntigravityDeliveries } from "../src/antigravity-deliveries.mjs";

function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "antigravity-deliveries-"));
  fs.chmodSync(directory, 0o700);
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const store = new AntigravityDeliveries(directory);
  const request = { requestId: crypto.randomUUID(), cwd: directory, prompt: "hello", surface: "cli", sender: { provider: "codex", id: "sender" } };
  return { directory, store, request };
}

test("duplicate pending requests execute once and completed receipts survive restart", async (t) => {
  const { store, request, directory } = fixture(t);
  let calls = 0;
  let finish;
  const operation = () => { calls++; return new Promise((resolve) => { finish = resolve; }); };
  assert.equal((await store.dispatch(request, operation)).status, "pending");
  assert.equal((await store.dispatch(request, operation)).status, "pending");
  assert.equal(calls, 1);
  finish({ conversation_id: crypto.randomUUID(), status: "SUCCESS", response: "done" });
  await delay(10);
  assert.equal(new AntigravityDeliveries(directory).read(request.requestId).status, "completed");
  assert.equal((await store.dispatch(request, operation)).status, "completed");
  assert.equal(calls, 1);
});

test("reused request identity cannot change prompt or sender", async (t) => {
  const { store, request } = fixture(t);
  await store.dispatch(request, async () => ({}));
  await delay(10);
  await assert.rejects(store.dispatch({ ...request, prompt: "different" }, async () => ({})), /different delivery/);
  await assert.rejects(store.dispatch({ ...request, sender: { provider: "claude", id: "other" } }, async () => ({})), /different delivery/);
});

test("restart with pending receipt stays unknown and never resends", async (t) => {
  const { store, request, directory } = fixture(t);
  let finish;
  await store.dispatch(request, () => new Promise((resolve) => { finish = resolve; }));
  const restarted = new AntigravityDeliveries(directory);
  let called = false;
  assert.equal((await restarted.dispatch(request, () => { called = true; })).status, "unknown");
  assert.equal(restarted.read(request.requestId).diagnostic.code, "ANTIGRAVITY_WORKER_UNAVAILABLE");
  assert.equal(restarted.read(request.requestId).diagnostic.deliveryState, "unknown");
  assert.equal(called, false);
  finish({});
  await delay(10);
});

test("native acceptance is distinct from completion and timeout remains unknown", async (t) => {
  const { store, request } = fixture(t);
  await store.dispatch(request, async () => ({ status: "accepted", completed: false }));
  await delay(10);
  assert.equal(store.read(request.requestId).status, "accepted");
  const next = { ...request, requestId: crypto.randomUUID() };
  await store.dispatch(next, async () => { throw Object.assign(new Error("timeout"), { deliveryState: "unknown" }); });
  await delay(10);
  assert.equal(store.read(next.requestId).status, "unknown");
});

test("path traversal never reaches receipt files", (t) => {
  const { store } = fixture(t);
  assert.throws(() => store.read("../foreign"), /UUID/);
});

test("native identity survives uncertain startup delivery and preflight failure is definite", async (t) => {
  const { store, request, directory } = fixture(t);
  const conversationId = crypto.randomUUID();
  await store.dispatch(request, async () => {
    store.identify(request.requestId, conversationId);
    throw Object.assign(new Error("lost reply"), { deliveryState: "unknown" });
  });
  await delay(10);
  const receipt = new AntigravityDeliveries(directory).read(request.requestId);
  assert.equal(receipt.conversationId, conversationId);
  assert.equal(receipt.status, "unknown");
  const failed = { ...request, requestId: crypto.randomUUID() };
  await store.dispatch(failed, async () => { throw Object.assign(new Error("not initialized"), { deliveryState: "not-sent" }); });
  await delay(10);
  assert.equal(store.read(failed.requestId).status, "failed");
});

test("native permission failures remain failed results rather than success", async (t) => {
  const { store, request } = fixture(t);
  await store.dispatch(request, async () => ({ status: "PERMISSION_DENIED", response: "", error: "Review required" }));
  await delay(10);
  assert.equal(store.read(request.requestId).status, "failed");
  assert.equal(store.read(request.requestId).result.status, "PERMISSION_DENIED");
  assert.equal(store.read(request.requestId).diagnostic.code, "PERMISSION_DENIED");
});

test("receipt reads reject hard-linked records", async (t) => {
  const { store, request, directory } = fixture(t);
  await store.dispatch(request, async () => ({ status: "SUCCESS", response: "done" }));
  await delay(10);
  const file = store.file(request.requestId);
  fs.linkSync(file, path.join(directory, "duplicate.json"));
  assert.throws(() => store.read(request.requestId), /Invalid delivery record/);
});

test("receipt reads reject a replacement between opening and inspection", async (t) => {
  const { store, request, directory } = fixture(t);
  await store.dispatch(request, async () => ({ status: "SUCCESS", response: "done" }));
  await delay(10);
  const file = store.file(request.requestId);
  const original = fs.lstatSync;
  let replaced = false;
  t.mock.method(fs, "lstatSync", (...args) => {
    if (args[0] === file && !replaced) {
      replaced = true;
      fs.renameSync(file, path.join(directory, "previous.json"));
      fs.writeFileSync(file, "{}");
    }
    return original(...args);
  });
  assert.throws(() => store.read(request.requestId), /changed before reading/);
});

test("unconfirmed, held and refused native deliveries retain their status after restart", async (t) => {
  const { store, request, directory } = fixture(t);
  for (const status of ["sent_unconfirmed", "held", "refused"]) {
    const next = { ...request, requestId: crypto.randomUUID(), surface: "claude", sender: { provider: "antigravity", id: crypto.randomUUID() } };
    const msgId = crypto.randomUUID();
    let calls = 0;
    await store.dispatch(next, async () => {
      calls++;
      return { status, msgId, completed: false };
    });
    await delay(10);
    const restarted = new AntigravityDeliveries(directory);
    const receipt = restarted.read(next.requestId);
    assert.equal(receipt.status, status);
    assert.deepEqual(receipt.result, { status, msgId, completed: false });
    assert.notEqual(receipt.status, "accepted");
    assert.notEqual(receipt.status, "completed");
    const repeated = await restarted.dispatch(next, async () => { calls++; return { status: "accepted" }; });
    assert.equal(repeated.status, status);
    assert.equal(calls, 1);
  }
});

test("uncertain Claude delivery persists the native message ID without resending", async (t) => {
  const { store, request, directory } = fixture(t);
  const next = { ...request, surface: "claude", conversationId: crypto.randomUUID(), sender: { provider: "antigravity", id: crypto.randomUUID() } };
  const msgId = crypto.randomUUID();
  await store.dispatch(next, async () => {
    throw Object.assign(new Error("Connection lost after dispatch"), { deliveryState: "unknown", msgId });
  });
  await delay(10);
  const restarted = new AntigravityDeliveries(directory);
  const receipt = restarted.read(next.requestId);
  assert.equal(receipt.status, "unknown");
  assert.equal(receipt.conversationId, next.conversationId);
  assert.deepEqual(receipt.result, { msgId, completed: false });
  assert.equal(receipt.reason, "Connection lost after dispatch");
  const retried = await restarted.dispatch(next, async () => assert.fail("Uncertain delivery was sent again"));
  assert.deepEqual(retried.result, { msgId, completed: false });
});

test("invalid native message IDs are not persisted as recovery handles", async (t) => {
  const { store, request } = fixture(t);
  await store.dispatch(request, async () => {
    throw Object.assign(new Error("Invalid native response"), { deliveryState: "unknown", msgId: "../../foreign" });
  });
  await delay(10);
  const receipt = store.read(request.requestId);
  assert.equal(receipt.status, "unknown");
  assert.equal(receipt.result, undefined);
  assert.equal(receipt.diagnostic.ids.msgId, undefined);
});

test("durable failure diagnostics preserve codes and IDs while excluding private request data", async (t) => {
  const { store, request, directory } = fixture(t);
  const msgId = crypto.randomUUID();
  const conversationId = crypto.randomUUID();
  const next = { ...request, conversationId, prompt: "PRIVATE_PROMPT" };
  await store.dispatch(next, async () => {
    throw Object.assign(new Error("Native connection failed; token=PRIVATE_TOKEN; C:\\private\\file", { cause: Object.assign(new Error("PRIVATE_CAUSE"), { code: "ECONNRESET" }) }), {
      code: "ANTIGRAVITY_NATIVE_FAILED", phase: "dispatch", deliveryState: "unknown", msgId, stdout: "PRIVATE_STDOUT", stderr: "PRIVATE_STDERR",
    });
  }, { component: "agent-bridge", operation: "send_to_agent_task" });
  await delay(10);
  const original = store.read(next.requestId);
  const restarted = new AntigravityDeliveries(directory);
  const receipt = restarted.read(next.requestId);
  assert.deepEqual(receipt.diagnostic, original.diagnostic);
  assert.equal(receipt.status, "unknown");
  assert.equal(receipt.diagnostic.code, "ANTIGRAVITY_NATIVE_FAILED");
  assert.deepEqual(receipt.diagnostic.causeCodes, ["ECONNRESET"]);
  assert.equal(receipt.diagnostic.operation, "send_to_agent_task");
  assert.equal(receipt.diagnostic.ids.requestId, next.requestId);
  assert.equal(receipt.diagnostic.ids.conversationId, conversationId);
  assert.equal(receipt.diagnostic.ids.msgId, msgId);
  assert.equal(receipt.diagnostic.retrySafe, false);
  assert.doesNotMatch(JSON.stringify(receipt.diagnostic), /PRIVATE_|C:\\\\private/i);
  assert.doesNotMatch(fs.readFileSync(store.file(next.requestId), "utf8"), /PRIVATE_/);
  const repeated = await restarted.dispatch(next, () => assert.fail("Unknown delivery must not be sent again"));
  assert.equal(repeated.diagnostic.reportId, original.diagnostic.reportId);
});

test("native reply boundaries survive uncertain dispatch and exclude arbitrary private fields", async (t) => {
  const { store, request, directory } = fixture(t);
  const boundary = { version: 1, status: "ready", trajectoryId: crypto.randomUUID(), beforeStepIndex: 7, promptSha256: "a".repeat(64), projectId: "project", private: "PRIVATE_PROMPT" };
  await store.dispatch(request, async () => {
    store.captureObservation(request.requestId, boundary);
    throw Object.assign(new Error("Lost native acknowledgement"), { deliveryState: "unknown" });
  });
  await delay(10);
  const receipt = new AntigravityDeliveries(directory).read(request.requestId);
  assert.equal(receipt.status, "unknown");
  assert.equal(receipt.nativeObservation.beforeStepIndex, 7);
  assert.equal(receipt.nativeObservation.trajectoryId, boundary.trajectoryId);
  assert.doesNotMatch(JSON.stringify(receipt), /PRIVATE_/);
  assert.throws(() => store.captureObservation(request.requestId, boundary), /inactive/);
});

test("native reply observation persists exact replies across restart without dispatching again", async (t) => {
  const { store, request, directory } = fixture(t);
  await store.dispatch(request, async () => ({ status: "accepted", completed: false }));
  await delay(10);
  const observe = (record) => ({ ...record, status: "reply_received", result: { status: "reply_received", completed: true, response: "correlated reply" } });
  assert.equal((await store.refresh(request.requestId, observe)).status, "reply_received");
  const restarted = new AntigravityDeliveries(directory);
  assert.equal(restarted.read(request.requestId).result.response, "correlated reply");
  const repeated = await restarted.dispatch(request, () => assert.fail("Original delivery must never be resent"));
  assert.equal(repeated.status, "reply_received");
});

test("receipt observation rejects scope changes and never overwrites a concurrent result", async (t) => {
  const { store, request } = fixture(t);
  await store.dispatch(request, async () => ({ status: "accepted", completed: false }));
  await delay(10);
  for (const change of [{ requestId: crypto.randomUUID() }, { digest: "0".repeat(64) }, { cwd: "other" }, { conversationId: "other" }, { sender: { provider: "claude", id: "other" } }]) {
    await assert.rejects(store.refresh(request.requestId, (record) => ({ ...record, ...change, status: "reply_received" })), /identity/);
  }
  const result = await store.refresh(request.requestId, (record) => {
    store.write({ ...record, status: "refused" });
    return { ...record, status: "reply_received" };
  });
  assert.equal(result.status, "refused");
  assert.equal(store.read(request.requestId).status, "refused");
});

test("refresh recovers reply_received from an orphaned pending receipt after restart and strips stale unknown diagnostics", async (t) => {
  const { store, request, directory } = fixture(t);
  let release;
  await store.dispatch({ ...request, taskId: "local_task_1" }, () => new Promise((resolve) => { release = resolve; }));
  const restarted = new AntigravityDeliveries(directory);
  const before = restarted.read(request.requestId);
  assert.equal(before.status, "unknown");
  assert.equal(before.taskId, "local_task_1");
  assert.equal(before.diagnostic.code, "ANTIGRAVITY_WORKER_UNAVAILABLE");
  const refreshed = await restarted.refresh(request.requestId, (record) => ({
    ...record,
    status: "reply_received",
    result: { status: "reply_received", completed: true, response: "recovered after crash", reply: "recovered after crash" },
  }));
  assert.equal(refreshed.status, "reply_received");
  assert.equal(refreshed.reason, undefined);
  assert.equal(refreshed.diagnostic, undefined);
  assert.equal(refreshed.taskId, "local_task_1");
  const persisted = new AntigravityDeliveries(directory).read(request.requestId);
  assert.equal(persisted.status, "reply_received");
  assert.equal(persisted.reason, undefined);
  assert.equal(persisted.diagnostic, undefined);
  assert.equal(persisted.result.reply, "recovered after crash");
  release({});
});

test("E2: list surfaces unreadable or replaced delivery directories instead of returning an empty array", (t) => {
  const { store, directory } = fixture(t);
  const filePath = path.join(directory, "not-a-directory");
  fs.writeFileSync(filePath, "not a directory");
  store.directory = filePath;
  assert.throws(() => store.list(), /directory|ENOTDIR/i);
  store.directory = path.join(directory, "missing-subdir");
  assert.deepEqual(store.list(), []);
});

test("a definite not-sent failure runs again only for its listed code and unchanged payload", async (t) => {
  const { store, request, directory } = fixture(t);
  const retry = { retryCodes: ["FIXTURE_PENDING"] };
  let calls = 0;
  const fail = (details) => async () => { calls++; throw Object.assign(new Error("fixture"), { code: "FIXTURE_PENDING", deliveryState: "not_sent", ...details }); };
  await store.dispatch(request, fail(), {}, retry);
  await delay(10);
  const first = store.read(request.requestId);
  assert.equal(first.status, "failed");
  assert.equal((await store.dispatch(request, fail())).status, "failed");
  await assert.rejects(store.dispatch({ ...request, prompt: "different" }, fail(), {}, retry), { code: "ANTIGRAVITY_REQUEST_ID_CONFLICT" });
  assert.equal(calls, 1);
  const other = new AntigravityDeliveries(directory);
  let finish;
  const succeed = () => { calls++; return new Promise((resolve) => { finish = resolve; }); };
  const outcomes = await Promise.allSettled([store.dispatch(request, succeed, {}, retry), other.dispatch(request, succeed, {}, retry)]);
  assert.equal(outcomes[0].value.status, "pending");
  assert.equal(outcomes[1].value.status, "unknown");
  assert.equal(calls, 2);
  finish({ status: "accepted" });
  await delay(10);
  const settled = other.read(request.requestId);
  assert.equal(settled.status, "accepted");
  assert.equal(settled.createdAt, first.createdAt);
  assert.equal(settled.diagnostic, undefined);
  assert.equal((await other.dispatch(request, succeed, {}, retry)).status, "accepted");
  assert.equal(calls, 2);
  for (const details of [{ deliveryState: "unknown" }, { code: "FIXTURE_OTHER" }, { msgId: crypto.randomUUID() }]) {
    const next = { ...request, requestId: crypto.randomUUID() };
    calls = 0;
    await store.dispatch(next, fail(details), {}, retry);
    await delay(10);
    await store.dispatch(next, fail(details), {}, retry);
    assert.equal(calls, 1);
  }
});

test("a retry already claimed by another process never runs the operation", async (t) => {
  const { store, request, directory } = fixture(t);
  const retry = { retryCodes: ["FIXTURE_PENDING"] };
  await store.dispatch(request, async () => { throw Object.assign(new Error("fixture"), { code: "FIXTURE_PENDING", deliveryState: "not_sent" }); }, {}, retry);
  await delay(10);
  fs.writeFileSync(path.join(directory, `${request.requestId}.json.retry`), "");
  await assert.rejects(store.dispatch(request, async () => assert.fail("must not run"), {}, retry), { code: "ANTIGRAVITY_DELIVERY_IN_PROGRESS" });
  assert.equal(store.read(request.requestId).status, "failed");
});

test("a retry lock left by a dead process is cleared before the retry runs", async (t) => {
  const { store, request, directory } = fixture(t);
  const retry = { retryCodes: ["FIXTURE_PENDING"] };
  await store.dispatch(request, async () => { throw Object.assign(new Error("fixture"), { code: "FIXTURE_PENDING", deliveryState: "not_sent" }); }, {}, retry);
  await delay(10);
  const lock = path.join(directory, `${request.requestId}.json.retry`);
  fs.writeFileSync(lock, "");
  const old = new Date(Date.now() - 60_000);
  fs.utimesSync(lock, old, old);
  let runs = 0;
  await store.dispatch(request, async () => { runs += 1; return { status: "accepted" }; }, {}, retry);
  await delay(10);
  assert.equal(runs, 1);
  assert.equal(store.read(request.requestId).status, "accepted");
  assert.equal(fs.existsSync(lock), false);
});
