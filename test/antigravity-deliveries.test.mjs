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

test("requestId case is normalized to lowercase across file, read and dispatch", async (t) => {
  const { store, request, directory } = fixture(t);
  const lower = crypto.randomUUID().toLowerCase();
  const upper = lower.toUpperCase();
  let calls = 0;
  const first = await store.dispatch({ ...request, requestId: lower }, async () => { calls++; return { status: "SUCCESS", response: "ok" }; });
  assert.equal(first.requestId, lower);
  await delay(10);
  assert.equal(store.file(upper), store.file(lower));
  const readUpper = store.read(upper);
  assert.equal(readUpper.requestId, lower);
  assert.equal(readUpper.status, "completed");
  const retried = await new AntigravityDeliveries(directory).dispatch({ ...request, requestId: upper }, async () => { calls++; return { status: "SUCCESS", response: "resent" }; });
  assert.equal(retried.requestId, lower);
  assert.equal(calls, 1);
});

test("legacy uppercase filenames retain one owner during retries and refresh", async (t) => {
  const { directory, request, store } = fixture(t);
  const { requestId, ...identity } = request;
  const uppercase = requestId.toUpperCase();
  const file = path.join(directory, `${uppercase}.json`);
  const digest = crypto.createHash("sha256").update(JSON.stringify(identity)).digest("hex");
  fs.writeFileSync(file, JSON.stringify({ ...identity, digest, requestId: uppercase, status: "accepted" }));
  assert.equal(store.file(requestId), file);
  const retried = await store.dispatch(request, () => assert.fail("Legacy delivery was resent"));
  assert.equal(retried.requestId, requestId);
  assert.equal(retried.status, "accepted");
  await store.refresh(requestId, (record) => ({ ...record, status: "completed" }));
  assert.equal(store.read(uppercase).status, "completed");
  assert.equal(store.list().length, 1);
  assert.equal(store.some((record) => record.requestId === requestId), true);
  assert.deepEqual(fs.readdirSync(directory), [`${uppercase}.json`]);
  fs.linkSync(file, path.join(directory, "linked.json"));
  await assert.rejects(store.dispatch(request, () => assert.fail("Linked delivery was resent")), /Invalid delivery record/);
});

test("ambiguous case variants cannot dispatch or expose a receipt", async (t) => {
  const { directory, request, store } = fixture(t);
  const original = fs.readdirSync;
  t.mock.method(fs, "readdirSync", (dir, options) => {
    if (dir !== directory || !options?.withFileTypes) return original(dir, options);
    return [request.requestId, request.requestId.toUpperCase()].map((id) => ({ name: `${id}.json`, isFile: () => true }));
  });
  await assert.rejects(store.dispatch(request, () => assert.fail("Ambiguous delivery was resent")), /ambiguous delivery/);
  assert.throws(() => store.read(request.requestId), /ambiguous delivery/);
  assert.deepEqual(store.list(), []);
});

test("large escaped replies retain every alias and oversized writes preserve the previous receipt", async (t) => {
  const { directory, request, store } = fixture(t);
  const reply = "\u0001".repeat(1024 * 1024);
  const record = { requestId: request.requestId, status: "reply_received", surface: "claude", reply, response: reply, result: { reply, response: reply } };
  store.write(record);
  assert.deepEqual(new AntigravityDeliveries(directory).read(request.requestId), record);
  assert.throws(() => store.write({ ...record, large: "x".repeat(9 * 1024 * 1024) }), /storage limit/);
  assert.deepEqual(store.read(request.requestId), record);
});

test("denied, expired, dropped and interrupted outcomes retain their status, code and reason", async (t) => {
  const { store, request } = fixture(t);
  for (const status of ["denied", "expired", "dropped", "interrupted"]) {
    const req = { ...request, requestId: crypto.randomUUID(), surface: "claude", sender: { provider: "antigravity", id: crypto.randomUUID() } };
    await store.dispatch(req, async () => ({ status, msgId: crypto.randomUUID(), completed: false }));
    await delay(10);
    const saved = store.read(req.requestId);
    assert.equal(saved.status, status);
    assert.equal(saved.diagnostic.code, `CLAUDE_${status.toUpperCase()}`);
    assert.match(saved.reason, new RegExp(status));
  }
});

test("age-based pruning removes expired terminal receipts while keeping non-terminal receipts and the newest CLI receipt per conversation", async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "antigravity-deliveries-prune-"));
  fs.chmodSync(directory, 0o700);
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const nowMs = Date.now();
  const store = new AntigravityDeliveries(directory, { now: () => nowMs });
  const writeAged = (record, ageMs) => {
    const file = store.file(record.requestId);
    fs.writeFileSync(file, JSON.stringify(record), { mode: 0o600 });
    const mtime = new Date(nowMs - ageMs);
    fs.utimesSync(file, mtime, mtime);
    return file;
  };
  const oldMs = 31 * 24 * 60 * 60 * 1000;
  const recentMs = 1 * 24 * 60 * 60 * 1000;
  const base = { digest: "a".repeat(64), cwd: directory, sender: { provider: "codex", id: "sender" } };
  const cliConv = crypto.randomUUID();

  const oldDesktopTerminal = writeAged({ ...base, requestId: crypto.randomUUID(), surface: "desktop", status: "reply_received", createdAt: new Date(nowMs - oldMs).toISOString() }, oldMs);
  const oldDesktopPending = writeAged({ ...base, requestId: crypto.randomUUID(), surface: "desktop", status: "accepted", createdAt: new Date(nowMs - oldMs).toISOString() }, oldMs);
  const recentDesktopTerminal = writeAged({ ...base, requestId: crypto.randomUUID(), surface: "desktop", status: "completed", createdAt: new Date(nowMs - recentMs).toISOString() }, recentMs);
  const oldCliEarlier = writeAged({ ...base, requestId: crypto.randomUUID(), surface: "cli", conversationId: cliConv, status: "completed", createdAt: new Date(nowMs - oldMs - 5000).toISOString() }, oldMs);
  const oldCliNewest = writeAged({ ...base, requestId: crypto.randomUUID(), surface: "cli", conversationId: cliConv, status: "completed", createdAt: new Date(nowMs - oldMs).toISOString() }, oldMs);
  const staleTmp = path.join(directory, `${crypto.randomUUID()}.json.${crypto.randomUUID()}.tmp`);
  fs.writeFileSync(staleTmp, "{}");
  const tmpMtime = new Date(nowMs - 2 * 24 * 60 * 60 * 1000);
  fs.utimesSync(staleTmp, tmpMtime, tmpMtime);

  const trigger = { ...base, requestId: crypto.randomUUID(), surface: "desktop", status: "completed", createdAt: new Date(nowMs).toISOString() };
  store.write(trigger);

  assert.equal(fs.existsSync(oldDesktopTerminal), false);
  assert.equal(fs.existsSync(staleTmp), false);
  assert.equal(fs.existsSync(oldDesktopPending), true);
  assert.equal(fs.existsSync(recentDesktopTerminal), true);
  assert.equal(fs.existsSync(oldCliEarlier), false);
  assert.equal(fs.existsSync(oldCliNewest), true);
});
