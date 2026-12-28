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

for (const surface of ["desktop", "cli", "claude", "codex"]) {
  test(`an incomplete ${surface} reservation settles once for senders and readers`, async (t) => {
    const { store, request, directory } = fixture(t);
    const other = new AntigravityDeliveries(directory);
    const outbound = surface === "claude" || surface === "codex";
    const input = {
      ...request, surface, conversationId: crypto.randomUUID(),
      ...(outbound ? { target: surface, sender: { provider: "antigravity", id: crypto.randomUUID() } } : {}),
      ...(surface === "codex" ? { account: "primary", accountFingerprint: "original" } : {}),
    };
    const write = fs.writeFileSync;
    let sends = 0;
    let unexpected = 0;
    const duplicate = () => { unexpected++; };
    let inspecting;
    t.mock.method(fs, "writeFileSync", (file, body, ...options) => {
      if (typeof file !== "number" || inspecting) return write(file, body, ...options);
      const repeated = { ...input, requestId: input.requestId.toUpperCase() };
      const empty = other.dispatch(repeated, duplicate);
      write(file, body.slice(0, 12), ...options);
      inspecting = Promise.allSettled([
        empty,
        other.dispatch(repeated, duplicate),
        other.dispatch({ ...repeated, prompt: "different" }, duplicate),
        other.dispatch({ ...repeated, sender: { ...input.sender, id: "other" } }, duplicate),
        other.refresh(repeated.requestId, (record) => record),
        ...(surface === "codex" ? [other.dispatch({ ...repeated, accountFingerprint: "another" }, duplicate)] : []),
      ]);
      write(file, body.slice(12), ...options);
    });
    await store.dispatch(input, async () => {
      sends++;
      return { status: "accepted", conversationId: input.conversationId, deliveredWhileBusy: true };
    });
    const outcomes = await inspecting;
    for (const index of [0, 1, 4]) {
      assert.equal(outcomes[index].status, "fulfilled", outcomes[index].reason?.message);
      assert.equal(outcomes[index].value.requestId, input.requestId);
      assert.equal(outcomes[index].value.status, "accepted");
      assert.equal(outcomes[index].value.result.deliveredWhileBusy, true);
    }
    for (const index of surface === "codex" ? [2, 3, 5] : [2, 3]) {
      assert.equal(outcomes[index].reason?.code, "ANTIGRAVITY_REQUEST_ID_CONFLICT");
    }
    assert.equal(sends, 1);
    assert.equal(unexpected, 0);
  });
}

test("an unreadable or disappearing reservation never becomes permission to send", async (t) => {
  const { store, request } = fixture(t);
  const file = store.file(request.requestId);
  const blocked = { code: "ANTIGRAVITY_RECEIPT_INVALID", phase: "receipt", deliveryState: "unknown", retrySafe: false };
  const invalid = '{"private":"sensitive fragment';
  fs.writeFileSync(file, invalid);
  let sends = 0;
  const send = () => store.dispatch(request, () => { sends++; });
  assert.throws(() => store.read(request.requestId), blocked);
  const inspect = store.readStable(request.requestId);
  await Promise.all([assert.rejects(send(), blocked), assert.rejects(inspect, (error) => {
    assert.equal(error.code, blocked.code);
    assert.doesNotMatch(error.message, /sensitive fragment/);
    return true;
  })]);
  assert.equal(fs.readFileSync(file, "utf8"), invalid);
  const pending = send();
  fs.unlinkSync(file);
  await assert.rejects(pending, blocked);
  assert.equal(sends, 0);
  assert.equal(fs.existsSync(file), false);
});

test("reading a reservation while it settles cannot restart an otherwise retryable failure", async (t) => {
  const { store, request } = fixture(t);
  const options = { retryCodes: ["FIXTURE_PENDING"] };
  const file = store.file(request.requestId);
  await store.dispatch(request, async () => {
    throw Object.assign(new Error("fixture"), { code: options.retryCodes[0], deliveryState: "not_sent" });
  });
  await new Promise(setImmediate);
  const original = fs.readFileSync(file);
  fs.writeFileSync(file, "");
  let calls = 0;
  const duplicate = store.dispatch(request, () => { calls++; }, {}, options);
  fs.writeFileSync(file, original);
  assert.equal((await duplicate).status, "failed");
  assert.equal(calls, 0);
  assert.deepEqual(fs.readFileSync(file), original);
});

test("losing an exclusive reservation reads the winner and still verifies the full request", async (t) => {
  const { store, request, directory } = fixture(t);
  const other = new AntigravityDeliveries(directory);
  const open = fs.openSync;
  let expected;
  let winner;
  let sends = 0;
  t.mock.method(fs, "openSync", (file, flags, ...args) => {
    if (flags === "wx" && file === expected) {
      expected = undefined;
      winner = store.dispatch(request, () => { sends++; return { status: "accepted" }; });
    }
    return open(file, flags, ...args);
  });
  for (const changed of [false, true]) {
    request.requestId = crypto.randomUUID();
    expected = store.file(request.requestId);
    const attempt = other.dispatch({ ...request, prompt: changed ? "other" : request.prompt }, () => { sends++; });
    if (changed) await assert.rejects(attempt, { code: "ANTIGRAVITY_REQUEST_ID_CONFLICT" });
    else {
      const reused = await attempt;
      assert.equal(reused.requestId, request.requestId);
      assert.ok(["accepted", "unknown"].includes(reused.status));
    }
    await winner;
    await new Promise(setImmediate);
    assert.equal(other.read(request.requestId).status, "accepted");
  }
  assert.equal(sends, 2);
});

test("a receipt that grows during a read is rechecked without sending again", async (t) => {
  const { store, request } = fixture(t);
  await store.dispatch(request, () => ({ status: "accepted" }));
  await new Promise(setImmediate);
  const file = store.file(request.requestId);
  const body = fs.readFileSync(file);
  fs.writeFileSync(file, body.subarray(0, 8));
  const read = fs.readSync;
  let changed = false;
  t.mock.method(fs, "readSync", (...args) => {
    const bytes = read(...args);
    if (!changed && args[1].length === 9 && bytes === 8) {
      changed = true;
      fs.appendFileSync(file, body.subarray(8));
    }
    return bytes;
  });
  let calls = 0;
  assert.equal((await store.dispatch(request, () => { calls++; })).status, "accepted");
  assert.equal(changed, true);
  assert.equal(calls, 0);
});

test("a queued CLI turn can proceed only after a successful durable result", async (t) => {
  const { store, request } = fixture(t);
  for (const outcome of ["success", "error", "timeout", "replaced"]) {
    const turn = { ...request, requestId: crypto.randomUUID(), conversationId: crypto.randomUUID() };
    const release = Promise.withResolvers();
    const next = { ...turn, requestId: crypto.randomUUID(), prompt: "follow up" };
    await store.dispatch(turn, async ({ beginTurn }) => {
      const recheck = await beginTurn(turn.conversationId);
      await release.promise;
      if (outcome === "timeout") throw Object.assign(new Error("Timeout"), { code: "TURN_TIMEOUT", deliveryState: "unknown" });
      if (outcome === "replaced") {
        store.write({ ...store.read(turn.requestId), status: "failed", reason: "replacement" });
      }
      recheck();
      return { status: outcome === "error" ? "ERROR" : "SUCCESS", conversation_id: turn.conversationId, response: "answer" };
    });
    let observed;
    await store.dispatch(next, async ({ beginTurn }) => {
      await beginTurn(next.conversationId);
      observed = store.read(turn.requestId).status;
      return { status: "SUCCESS", conversation_id: next.conversationId, response: "next answer" };
    });
    assert.equal(store.turnCount(turn.conversationId), 2);
    release.resolve();
    await new Promise(setImmediate);
    assert.equal(observed, outcome === "success" ? "completed" : undefined);
    assert.equal(store.read(next.requestId).status, outcome === "success" ? "completed" : "failed");
    assert.equal(store.turnCount(turn.conversationId), 0);
    assert.equal(store.active.has(turn.requestId), false);
    if (outcome === "replaced") assert.equal(store.read(turn.requestId).reason, "replacement");
  }
});

test("queued turns expire independently without releasing a live writer or skipping its receipt", async (t) => {
  const { store, request } = fixture(t);
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  for (const confirmed of [true, false]) {
    const conversationId = crypto.randomUUID();
    const release = Promise.withResolvers();
    const writes = [];
    const enqueue = async (prompt, timeout = 1000) => {
      const req = { ...request, conversationId, requestId: crypto.randomUUID(), prompt };
      await store.dispatch(req, async ({ beginTurn }) => {
        await beginTurn(conversationId, timeout);
        writes.push(prompt);
        if (prompt === "first") await release.promise;
        return { conversation_id: conversationId, status: confirmed ? "SUCCESS" : "ERROR", response: "answer" };
      });
      return () => store.read(req.requestId);
    };
    await enqueue("first");
    const short = await enqueue("short", 10);
    const long = await enqueue("long");
    const medium = await enqueue("medium", 15);
    t.mock.timers.tick(10);
    await new Promise(setImmediate);
    assert.equal(short().diagnostic.code, "ANTIGRAVITY_QUEUE_TIMEOUT");
    assert.equal(short().diagnostic.deliveryState, "not_sent");
    assert.equal(medium().status, "pending");
    assert.equal(store.turnCount(conversationId), 3);
    t.mock.timers.tick(5);
    await new Promise(setImmediate);
    assert.equal(medium().diagnostic.code, "ANTIGRAVITY_QUEUE_TIMEOUT");
    assert.equal(store.turnCount(conversationId), 2);
    const tail = await enqueue("tail");
    assert.deepEqual(writes, ["first"]);
    release.resolve();
    await new Promise(setImmediate);
    assert.deepEqual(writes, confirmed ? ["first", "long", "tail"] : ["first"]);
    for (const read of [long, tail]) assert.equal(read().status, confirmed ? "completed" : "failed");
    assert.equal(store.turnCount(conversationId), 0);
  }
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

test("late CLI results settle only the matching timeout, including before the rejection is persisted", async (t) => {
  const { store, request, directory } = fixture(t);
  for (const timing of ["immediate", "later", "failure"]) {
    const conversationId = crypto.randomUUID();
    const turn = { ...request, requestId: crypto.randomUUID(), conversationId };
    const result = { conversation_id: conversationId, status: timing === "failure" ? "ERROR" : "SUCCESS", response: "late answer" };
    let recover;
    await store.dispatch(turn, async (options) => {
      recover = options?.onLateResult;
      if (timing === "immediate") recover?.(result);
      throw Object.assign(new Error("Timeout"), { code: "TURN_TIMEOUT", deliveryState: "unknown" });
    });
    await new Promise(setImmediate);
    if (timing !== "immediate") {
      const unknown = store.read(turn.requestId);
      assert.equal(unknown.status, "unknown");
      assert.equal(unknown.diagnostic.retrySafe, false);
      recover?.(result);
      await new Promise(setImmediate);
    }
    const saved = new AntigravityDeliveries(directory).read(turn.requestId);
    assert.equal(saved.status, timing === "failure" ? "failed" : "completed");
    assert.deepEqual(saved.result, result);
    if (timing !== "failure") {
      assert.equal(saved.reason, undefined);
      assert.equal(saved.diagnostic, undefined);
    } else {
      assert.equal(saved.diagnostic.code, "ERROR");
      assert.equal(saved.diagnostic.retrySafe, false);
    }
    recover({ ...result, response: "second reply" });
    await new Promise(setImmediate);
    assert.deepEqual(await store.dispatch(turn, () => assert.fail("Replayed a completed turn")), saved);
  }
});

test("late CLI results never overwrite a replacement receipt or unrelated delivery", async (t) => {
  const { store, request } = fixture(t);
  for (const change of ["sender", "digest", "session", "result", "other-error", "removed", "mismatched-result"]) {
    const conversationId = crypto.randomUUID();
    const turn = { ...request, requestId: crypto.randomUUID(), conversationId };
    let recover;
    await store.dispatch(turn, async (options) => {
      recover = options?.onLateResult;
      throw Object.assign(new Error("Timeout"), { code: change === "other-error" ? "PROCESS_EXIT" : "TURN_TIMEOUT", deliveryState: "unknown" });
    });
    await new Promise(setImmediate);
    assert.equal(typeof recover, "function");
    const saved = store.read(turn.requestId);
    if (change === "sender") store.write({ ...saved, sender: { ...saved.sender, id: "different" } });
    if (change === "digest") store.write({ ...saved, digest: "a".repeat(64) });
    if (change === "session") store.write({ ...saved, conversationId: crypto.randomUUID() });
    if (change === "result") store.write({ ...saved, status: "completed", result: { response: "already final" } });
    if (change === "removed") fs.unlinkSync(store.file(turn.requestId));
    const before = store.read(turn.requestId);
    recover({ conversation_id: change === "mismatched-result" ? crypto.randomUUID() : conversationId, status: "SUCCESS", response: "private" });
    await new Promise(setImmediate);
    assert.deepEqual(store.read(turn.requestId), before);
  }
});

test("a CLI timeout and an immediate late answer cannot reclaim another sender's pending receipt", async (t) => {
  const { store, request } = fixture(t);
  const conversationId = crypto.randomUUID();
  const turn = { ...request, conversationId };
  let replacement;
  await store.dispatch(turn, async ({ onLateResult }) => {
    replacement = { ...store.read(turn.requestId), sender: { ...turn.sender, id: "another-owner" } };
    store.write(replacement);
    onLateResult({ conversation_id: conversationId, status: "SUCCESS", response: "private" });
    throw Object.assign(new Error("Timeout"), { code: "TURN_TIMEOUT", deliveryState: "unknown" });
  });
  await new Promise(setImmediate);
  assert.equal(store.active.size, 0);
  assert.deepEqual(JSON.parse(fs.readFileSync(store.file(turn.requestId), "utf8")), replacement);
  store.write({ ...replacement, status: "completed", result: { response: "other owner's answer" } });
  await assert.rejects(store.dispatch(turn, () => assert.fail("Replayed a different sender's turn")), {
    code: "ANTIGRAVITY_REQUEST_ID_CONFLICT", deliveryState: "unknown",
  });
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

test("list selects the newest matching deliveries with stable timestamps and a bounded limit", (t) => {
  const { directory, request, store } = fixture(t);
  for (let index = 0; index < 113; index++) {
    const requestId = crypto.randomUUID();
    const record = {
      ...request, requestId, status: index % 4 ? "completed" : "failed",
      createdAt: new Date(Date.UTC(2026, 4, 1 + index % 7)).toISOString(),
      result: { response: String(index) },
    };
    fs.writeFileSync(path.join(directory, `${requestId}.json`), JSON.stringify(record));
  }
  const scanned = [];
  const filter = (record) => { scanned.push(record); return record.status === "completed"; };
  const selected = store.list({ limit: 16, filter, project: (record) => {
    assert.equal(record.status, "completed");
    return record.requestId;
  } });
  assert.equal(scanned.length, 113);
  const sorted = scanned.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  assert.deepEqual(selected, sorted.filter((record) => record.status === "completed").slice(0, 16).map((record) => record.requestId));
  for (const limit of [0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, "2", null, undefined]) {
    assert.deepEqual(store.list({ limit }), sorted.slice(0, 20));
  }
  assert.deepEqual(store.list({ limit: 1 }), sorted.slice(0, 1));
  assert.deepEqual(store.list({ limit: 200 }), sorted.slice(0, 100));
});

test("list projects full compacted replies without changing default fields or durable reads", (t) => {
  const { request, store } = fixture(t);
  const text = "reply".repeat(8192);
  const record = {
    ...request, status: "reply_received", createdAt: new Date().toISOString(), taskId: "local-task",
    reply: text, response: text, result: { reply: text, response: text, assistantItems: [{ text }], accountContext: { codex: "account" } },
  };
  store.write(record);
  assert.deepEqual(store.list({ project: (entry) => {
    assert.deepEqual(entry, record);
    return { taskId: entry.taskId, preview: entry.result.reply.slice(0, 20) };
  } }), [{ taskId: record.taskId, preview: text.slice(0, 20) }]);
  assert.deepEqual(store.list(), [record]);
  assert.deepEqual(store.read(request.requestId), record);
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
  const old = new Date(Date.now() - 61_000);
  fs.utimesSync(lock, old, old);
  let runs = 0;
  await store.dispatch(request, async () => { runs += 1; return { status: "accepted" }; }, {}, retry);
  await delay(10);
  assert.equal(runs, 1);
  assert.equal(store.read(request.requestId).status, "accepted");
  assert.equal(fs.existsSync(lock), false);
});

test("a live retry owner prevents pruning and a pruned failure cannot restart a handshake", async (t) => {
  const { store, request } = fixture(t);
  const options = { retryCodes: ["CLAUDE_DESKTOP_HANDSHAKE_PENDING"] };
  const { file } = expiredReceipt(store, request, {
    status: "failed", diagnostic: { code: options.retryCodes[0], deliveryState: "not_sent" },
  });
  const lock = `${file}.retry`;
  const owner = JSON.stringify({ pid: process.pid, token: crypto.randomUUID() });
  fs.writeFileSync(lock, owner);
  const stale = new Date(Date.now() - 11 * 60000);
  fs.utimesSync(lock, stale, stale);
  const retry = () => store.dispatch(request, () => assert.fail("Unsafe handshake retry"), {}, options);
  store.prune(Date.now(), { force: true });
  assert.equal(fs.existsSync(store.tombstoneFile(request.requestId)), false);
  await assert.rejects(retry(), { code: "ANTIGRAVITY_DELIVERY_IN_PROGRESS", deliveryState: "unknown" });
  assert.equal(fs.readFileSync(lock, "utf8"), owner);
  fs.unlinkSync(lock);
  store.prune(Date.now(), { force: true });
  assert.equal(fs.existsSync(file), false);
  assert.equal((await retry()).pruned, true);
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
  const { file } = expiredReceipt(store, request);
  const original = fs.readdirSync;
  t.mock.method(fs, "readdirSync", (dir, options) => {
    if (dir !== directory || !options?.withFileTypes) return original(dir, options);
    return [request.requestId, request.requestId.toUpperCase()].map((id) => ({ name: `${id}.json`, isFile: () => true }));
  });
  await assert.rejects(store.dispatch(request, () => assert.fail("Ambiguous delivery was resent")), /ambiguous delivery/);
  assert.throws(() => store.read(request.requestId), /ambiguous delivery/);
  assert.deepEqual(store.list(), []);
  store.prune(Date.now(), { force: true });
  assert.equal(fs.existsSync(file), true);
  assert.equal(fs.existsSync(store.tombstoneFile(request.requestId)), false);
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

  const oldDesktopId = path.basename(oldDesktopTerminal, ".json");
  const tombstone = store.read(oldDesktopId);
  assert.equal(tombstone?.pruned, true);
  assert.equal(tombstone?.status, "reply_received");
  assert.equal(tombstone?.requestId, oldDesktopId);
  assert.equal(tombstone?.digest, base.digest);
  assert.equal(store.list({ limit: 100 }).some((item) => item.requestId === oldDesktopId), false);
});

test("case-sensitive filesystems find pre-existing uppercase delivery receipts without resending", async (t) => {
  const { store, request, directory } = fixture(t);
  const upperId = crypto.randomUUID().toUpperCase();
  const lowerId = upperId.toLowerCase();
  const { requestId: _ignored, ...identity } = { ...request, requestId: lowerId };
  const digest = crypto.createHash("sha256").update(JSON.stringify(identity)).digest("hex");
  const upperFile = path.join(directory, `${upperId}.json`);
  fs.writeFileSync(upperFile, JSON.stringify({
    requestId: upperId, digest, status: "completed", operation: "send",
    cwd: request.cwd, sender: request.sender, conversationId: request.conversationId, surface: request.surface,
    createdAt: new Date().toISOString(),
  }), { mode: 0o600 });

  const originalOpenSync = fs.openSync;
  t.mock.method(fs, "openSync", function (target, ...rest) {
    if (typeof target === "string" && path.dirname(target) === directory) {
      const exact = fs.readdirSync(directory).includes(path.basename(target));
      if (!exact) throw Object.assign(new Error(`ENOENT: ${target}`), { code: "ENOENT" });
    }
    return originalOpenSync.call(fs, target, ...rest);
  });

  const found = store.read(lowerId);
  assert.equal(found?.status, "completed");
  assert.equal(found?.requestId, lowerId);

  let dispatched = 0;
  const retried = await store.dispatch({ ...request, requestId: lowerId }, async () => {
    dispatched += 1;
    return { status: "SUCCESS" };
  });
  assert.equal(dispatched, 0);
  assert.equal(retried.status, "completed");
  store.prune(Date.now() + 31 * 86400000, { force: true });
  assert.equal(fs.existsSync(upperFile), false);
  const replay = await new AntigravityDeliveries(directory).dispatch({ ...request, requestId: upperId }, () => assert.fail("Legacy request was resent"));
  assert.equal(replay.requestId, lowerId);
  assert.equal(replay.pruned, true);
});

test("pruned receipts still block duplicate dispatches and conflicting payloads", async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "antigravity-deliveries-tombstone-"));
  fs.chmodSync(directory, 0o700);
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  let clock = 1_800_000_000_000;
  const store = new AntigravityDeliveries(directory, { now: () => clock });
  const req = {
    requestId: crypto.randomUUID(),
    cwd: directory,
    sender: { provider: "antigravity", id: crypto.randomUUID() },
    conversationId: crypto.randomUUID(),
    surface: "codex",
    prompt: "Original pruned prompt",
  };
  let sends = 0;
  await store.dispatch(req, async () => { sends += 1; return { status: "reply_received", reply: "done" }; });
  await delay(10);
  assert.equal(sends, 1);

  const oldDate = new Date(clock - 31 * 24 * 60 * 60 * 1000);
  fs.utimesSync(store.file(req.requestId), oldDate, oldDate);
  clock += 2 * 60 * 60 * 1000;
  store.prune(clock, { force: true });
  assert.equal(fs.existsSync(store.file(req.requestId)), false);

  const replay = await store.dispatch(req, async () => { sends += 1; return { status: "reply_received" }; });
  assert.equal(sends, 1);
  assert.equal(replay.pruned, true);
  assert.equal(replay.status, "reply_received");

  await assert.rejects(
    store.dispatch({ ...req, prompt: "Different prompt reusing pruned requestId" }, async () => { sends += 1; return { status: "reply_received" }; }),
    (error) => error.code === "ANTIGRAVITY_REQUEST_ID_CONFLICT" && error.deliveryState === "unknown",
  );
  assert.equal(sends, 1);

  fs.writeFileSync(store.tombstoneFile(req.requestId), "{truncated");
  await assert.rejects(
    store.dispatch(req, async () => { sends += 1; return { status: "reply_received" }; }),
    (error) => error.code === "ANTIGRAVITY_TOMBSTONE_INVALID" && error.deliveryState === "unknown",
  );
  assert.equal(sends, 1);
});

function expiredReceipt(store, request, overrides = {}) {
  const { requestId, ...identity } = request;
  const digest = crypto.createHash("sha256").update(JSON.stringify(identity)).digest("hex");
  const file = store.file(requestId);
  const record = { ...identity, requestId, digest, status: "completed", operation: "send", ...overrides };
  fs.writeFileSync(file, JSON.stringify(record), { mode: 0o600 });
  const aged = new Date(Date.now() - 31 * 86400000);
  fs.utimesSync(file, aged, aged);
  return { file, record };
}

test("pruned legacy Codex requests retain native account and operation evidence without reply data", async (t) => {
  const { store, directory, request } = fixture(t);
  const sender = { provider: "antigravity", id: crypto.randomUUID() };
  const fingerprint = "f".repeat(64);
  const legacy = { ...request, target: "codex", surface: "codex", sender, conversationId: crypto.randomUUID(), taskId: "local-task" };
  const options = { operation: "send_to_agent_task" };
  const native = { accountContext: { codex: fingerprint }, reply: "private" };
  expiredReceipt(store, legacy, { ...options, status: "reply_received", result: native });
  const modern = { ...legacy, requestId: crypto.randomUUID(), account: "default", accountFingerprint: fingerprint };
  const { requestId: modernId, account, accountFingerprint, ...base } = modern;
  const baseDigest = crypto.createHash("sha256").update(JSON.stringify(base)).digest("hex");
  expiredReceipt(store, modern, { ...options, baseDigest, status: "reply_received", result: native });
  const unknown = { ...legacy, requestId: crypto.randomUUID() };
  expiredReceipt(store, unknown, { ...options, status: "reply_received", result: { reply: "private" } });
  store.prune(Date.now(), { force: true });
  const restarted = new AntigravityDeliveries(directory);
  const retry = (req, accountFingerprint = fingerprint) => restarted.dispatch({ ...req, account: "default", accountFingerprint }, () => assert.fail("Replayed delivery"), options);
  const receipt = await retry(legacy);
  assert.equal(receipt.pruned, true);
  assert.equal(receipt.operation, options.operation);
  assert.equal(receipt.taskId, legacy.taskId);
  assert.deepEqual(receipt.result, { accountContext: native.accountContext });
  assert.doesNotMatch(JSON.stringify(receipt), /private|hello/);
  const bound = await retry(modern);
  assert.equal(bound.requestId, modernId);
  assert.equal(bound.account, account);
  assert.equal(bound.accountFingerprint, accountFingerprint);
  assert.equal(bound.baseDigest, baseDigest);
  await assert.rejects(retry(modern, "e".repeat(64)), { code: "ANTIGRAVITY_REQUEST_ID_CONFLICT", deliveryState: "unknown" });
  await assert.rejects(retry(legacy, "e".repeat(64)), { code: "ANTIGRAVITY_REQUEST_ID_CONFLICT", deliveryState: "unknown" });
  await assert.rejects(retry(unknown), { code: "ANTIGRAVITY_REQUEST_ID_CONFLICT", deliveryState: "unknown" });
  await assert.rejects(retry({ ...legacy, sender: { ...sender, id: crypto.randomUUID() } }), { code: "ANTIGRAVITY_REQUEST_ID_CONFLICT" });
  assert.deepEqual(restarted.list(), []);
  assert.equal(restarted.some(() => true), false);
  assert.deepEqual(await restarted.refresh(legacy.requestId, () => assert.fail("Pruned receipt was observed")), receipt);
  const { operation, taskId, ...indexed } = receipt;
  fs.writeFileSync(path.join(directory, "pruned-index.json"), JSON.stringify({ [legacy.requestId]: indexed }));
  fs.unlinkSync(store.tombstoneFile(legacy.requestId));
  assert.deepEqual(await retry(legacy), indexed);
  await assert.rejects(retry(legacy, "e".repeat(64)), { code: "ANTIGRAVITY_REQUEST_ID_CONFLICT", deliveryState: "unknown" });
});

test("a failed or incomplete tombstone write never removes the full receipt or a different tombstone", async (t) => {
  const { store, directory, request } = fixture(t);
  const other = { ...request, requestId: crypto.randomUUID() };
  const { file } = expiredReceipt(store, request);
  const second = expiredReceipt(store, other);
  const write = fs.writeFileSync;
  const original = t.mock.method(fs, "writeFileSync", (target, bytes, options) => {
    if (path.basename(target) === path.basename(file)) throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
    return write(target, bytes, options);
  });
  store.prune(Date.now(), { force: true });
  original.mock.restore();
  assert.equal(fs.existsSync(file), true);
  assert.equal(fs.existsSync(second.file), false);
  const truncated = t.mock.method(fs, "writeFileSync", (target, bytes, options) => write(target, bytes.slice(0, 5), options));
  store.prune(Date.now(), { force: true });
  truncated.mock.restore();
  const restarted = new AntigravityDeliveries(directory);
  assert.equal(fs.existsSync(file), true);
  assert.equal((await restarted.dispatch(request, () => assert.fail("Replayed first request"))).status, "completed");
  assert.equal((await restarted.dispatch(other, () => assert.fail("Replayed second request"))).pruned, true);
});

test("pruning checks the original identity again after publishing the tombstone", (t) => {
  const { store, directory, request } = fixture(t);
  const { file, record } = expiredReceipt(store, request);
  const write = fs.writeFileSync;
  t.mock.method(fs, "writeFileSync", (target, data, options) => {
    write(target, data, options);
    fs.renameSync(file, path.join(directory, "previous.json"));
    write(file, JSON.stringify({ ...record, status: "accepted" }));
  });
  store.prune(Date.now(), { force: true });
  assert.equal(store.read(request.requestId).status, "accepted");
});

test("a concurrent tombstone published just before acquiring the request prevents a second send", async (t) => {
  const { store, directory, request } = fixture(t);
  const { file } = expiredReceipt(store, request);
  store.prune(Date.now(), { force: true });
  const archive = store.tombstoneFile(request.requestId);
  const staged = path.join(directory, "pending-publication");
  fs.renameSync(archive, staged);
  const open = fs.openSync;
  let published = false;
  t.mock.method(fs, "openSync", (target, flags, ...args) => {
    if (target === file && flags === "wx") {
      fs.renameSync(staged, archive);
      published = true;
    }
    return open(target, flags, ...args);
  });
  let calls = 0;
  await assert.rejects(store.dispatch(request, () => { calls++; }), { code: "ANTIGRAVITY_DELIVERY_IN_PROGRESS" });
  assert.equal(calls, 0);
  assert.equal(published, true);
  assert.equal(fs.existsSync(file), false);
  assert.equal(store.read(request.requestId).pruned, true);
});

test("corrupt or ambiguous evidence cannot replay a pruned request and tombstone reads never enumerate the archive", async (t) => {
  const { store, directory, request } = fixture(t);
  expiredReceipt(store, request);
  store.prune(Date.now(), { force: true });
  const file = store.tombstoneFile(request.requestId);
  const pruned = path.dirname(file);
  const valid = fs.readFileSync(file, "utf8");
  const original = fs.readdirSync;
  t.mock.method(fs, "readdirSync", (dir, ...args) => {
    assert.notEqual(dir, pruned);
    return original(dir, ...args);
  });
  const retry = () => store.dispatch(request, () => assert.fail("Replayed pruned request"));
  assert.equal((await retry()).pruned, true);
  for (const invalid of [valid + valid, " ".repeat(65536) + valid, JSON.stringify({ ...JSON.parse(valid), reply: "private" }),
    JSON.stringify({ ...JSON.parse(valid), requestId: crypto.randomUUID() }), JSON.stringify({ ...JSON.parse(valid), status: "pending" })]) {
    fs.writeFileSync(file, invalid);
    await assert.rejects(retry(), { code: "ANTIGRAVITY_TOMBSTONE_INVALID", deliveryState: "unknown" });
    assert.equal(fs.existsSync(store.file(request.requestId)), false);
  }
  fs.writeFileSync(file, valid);
  fs.linkSync(file, path.join(directory, "copy"));
  await assert.rejects(retry(), { code: "ANTIGRAVITY_TOMBSTONE_INVALID", deliveryState: "unknown" });
});

test("a failed migration leaves the old pruned index intact and refuses retries when unreadable or oversized", async (t) => {
  const { store, directory, request } = fixture(t);
  const { requestId, ...identity } = request;
  const digest = crypto.createHash("sha256").update(JSON.stringify(identity)).digest("hex");
  const old = { requestId, digest, status: "completed", surface: request.surface, cwd: directory, sender: request.sender, pruned: true, prunedAt: new Date().toISOString() };
  const index = path.join(directory, "pruned-index.json");
  const content = JSON.stringify({ [requestId]: old });
  fs.writeFileSync(index, content);
  const retry = () => store.dispatch(request, () => assert.fail("Replayed legacy request"));
  assert.deepEqual(await retry(), old);
  expiredReceipt(store, { ...request, requestId: crypto.randomUUID() });
  const write = fs.writeFileSync;
  const blocked = t.mock.method(fs, "writeFileSync", (file, ...args) => {
    if (file === store.tombstoneFile(requestId)) throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
    return write(file, ...args);
  });
  store.prune(Date.now(), { force: true });
  blocked.mock.restore();
  assert.equal(fs.readFileSync(index, "utf8"), content);
  assert.deepEqual(await retry(), old);
  const invalid = { code: "ANTIGRAVITY_TOMBSTONE_INVALID", deliveryState: "unknown" };
  fs.writeFileSync(index, JSON.stringify({ [requestId]: old, [requestId.toUpperCase()]: old }));
  await assert.rejects(retry(), invalid);
  fs.writeFileSync(index, "{");
  await assert.rejects(retry(), invalid);
  fs.truncateSync(index, 16 * 1024 * 1024 + 1);
  await assert.rejects(retry(), invalid);
  assert.equal(fs.existsSync(store.file(requestId)), false);
});

test("both per-request archive layouts preserve task identity and reject conflicting owners", async (t) => {
  const { store, request, directory } = fixture(t);
  const taskId = "native-task";
  const metadata = { model: "fixture", effort: "high", title: "Reviewed task" };
  const { file } = expiredReceipt(store, request, { ...metadata, result: { taskId, reply: "private" } });
  store.prune(Date.now(), { force: true });
  assert.equal(fs.existsSync(file), false);
  const archive = path.join(directory, "tombstones", path.basename(file));
  assert.equal(store.tombstoneFile(request.requestId.toUpperCase()), archive);
  const saved = JSON.parse(fs.readFileSync(archive, "utf8"));
  assert.equal(saved.taskId, taskId);
  assert.equal(saved.result, undefined);
  for (const [key, value] of Object.entries(metadata)) assert.equal(saved[key], value);
  const previous = path.join(directory, "pruned", path.basename(file));
  fs.mkdirSync(path.dirname(previous), { mode: 0o700 });
  fs.renameSync(archive, previous);
  const retry = () => new AntigravityDeliveries(directory).dispatch(request, () => assert.fail("Replayed old archive"));
  assert.deepEqual(await retry(), saved);
  fs.writeFileSync(archive, JSON.stringify({ ...saved, sender: { ...saved.sender, id: "other" } }));
  await assert.rejects(retry(), { code: "ANTIGRAVITY_TOMBSTONE_INVALID", deliveryState: "unknown" });
  fs.writeFileSync(archive, JSON.stringify({ ...saved, prunedAt: new Date(0).toISOString() }));
  assert.equal((await retry()).taskId, taskId);
  fs.writeFileSync(previous, "{");
  await assert.rejects(retry(), { code: "ANTIGRAVITY_TOMBSTONE_INVALID", deliveryState: "unknown" });
});

test("legacy migration preserves a replacement index and tolerates a matching first copy on the next pass", async (t) => {
  const { store, request, directory } = fixture(t);
  const { requestId, ...identity } = request;
  const digest = crypto.createHash("sha256").update(JSON.stringify(identity)).digest("hex");
  const old = { requestId: requestId.toUpperCase(), digest, status: "completed", surface: request.surface, cwd: directory, sender: request.sender, pruned: true };
  const added = { ...old, requestId: crypto.randomUUID() };
  const index = path.join(directory, "pruned-index.json");
  fs.writeFileSync(index, JSON.stringify({ [old.requestId]: old }));
  const write = fs.writeFileSync;
  const concurrent = t.mock.method(fs, "writeFileSync", (target, ...args) => {
    write(target, ...args);
    if (target !== store.tombstoneFile(requestId)) return;
    fs.renameSync(index, path.join(directory, "old-index"));
    write(index, JSON.stringify({ [old.requestId]: old, [added.requestId]: added }));
  });
  store.prune(Date.now(), { force: true });
  concurrent.mock.restore();
  assert.equal(fs.existsSync(index), true);
  assert.equal(store.read(requestId).requestId, requestId);
  assert.equal(store.read(added.requestId).pruned, true);
  store.prune(Date.now(), { force: true });
  assert.equal(fs.existsSync(index), false);
  for (const id of [requestId, added.requestId]) {
    const receipt = await store.dispatch({ ...request, requestId: id }, () => assert.fail("Replayed migrated receipt"));
    assert.equal(receipt.requestId, id);
    assert.equal(receipt.pruned, true);
  }
});

test("per-request tombstones survive concurrent pruning and migrate legacy pruned-index.json without failing open", async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "antigravity-deliveries-tombstone-migrate-"));
  fs.chmodSync(directory, 0o700);
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const nowMs = 1_800_000_000_000;
  const oldDate = new Date(nowMs - 31 * 24 * 60 * 60 * 1000);
  const storeA = new AntigravityDeliveries(directory, { now: () => nowMs });
  const storeB = new AntigravityDeliveries(directory, { now: () => nowMs });

  const idA = crypto.randomUUID();
  const idB = crypto.randomUUID();
  const legacyId = crypto.randomUUID();
  const reqA = { requestId: idA, cwd: directory, sender: { provider: "antigravity", id: crypto.randomUUID() }, conversationId: crypto.randomUUID(), surface: "claude", taskId: "local_task_a", prompt: "A" };
  const reqB = { requestId: idB, cwd: directory, sender: { provider: "antigravity", id: crypto.randomUUID() }, conversationId: crypto.randomUUID(), surface: "claude", taskId: "local_task_b", prompt: "B" };
  const { requestId: _l, ...legacyIdentity } = { ...reqA, requestId: legacyId, prompt: "Legacy" };
  const legacyDigest = crypto.createHash("sha256").update(JSON.stringify(legacyIdentity)).digest("hex");
  const legacyIndexFile = path.join(directory, "pruned-index.json");
  fs.writeFileSync(legacyIndexFile, "{truncated-legacy");
  await assert.rejects(
    storeA.dispatch({ ...reqA, requestId: legacyId, prompt: "Legacy" }, async () => assert.fail("Corrupt legacy index must fail closed")),
    (error) => error.code === "ANTIGRAVITY_TOMBSTONE_INVALID" && error.deliveryState === "unknown",
  );

  fs.writeFileSync(legacyIndexFile, JSON.stringify({
    [legacyId]: { requestId: legacyId, digest: legacyDigest, status: "reply_received", surface: "claude", cwd: directory, sender: reqA.sender, conversationId: reqA.conversationId, taskId: reqA.taskId, pruned: true },
  }));

  await storeA.dispatch(reqA, async () => ({ status: "reply_received", taskId: reqA.taskId }));
  await storeB.dispatch(reqB, async () => ({ status: "reply_received", taskId: reqB.taskId }));
  await delay(10);
  fs.utimesSync(storeA.file(idA), oldDate, oldDate);
  fs.utimesSync(storeB.file(idB), oldDate, oldDate);

  const write = fs.writeFileSync;
  let interleaved = false;
  t.mock.method(fs, "writeFileSync", (file, ...args) => {
    const result = write(file, ...args);
    if (!interleaved && (file === storeA.tombstoneFile(idA) || file === storeA.tombstoneFile(idB))) {
      interleaved = true;
      storeB.prune(nowMs, { force: true });
    }
    return result;
  });
  storeA.prune(nowMs, { force: true });
  assert.equal(interleaved, true);

  assert.equal(fs.existsSync(legacyIndexFile), false);
  assert.equal(fs.existsSync(storeA.tombstoneFile(legacyId)), true);
  assert.equal(fs.existsSync(storeA.tombstoneFile(idA)), true);
  assert.equal(fs.existsSync(storeA.tombstoneFile(idB)), true);
  assert.equal(storeA.read(idA)?.taskId, "local_task_a");
  assert.equal(storeA.read(idB)?.taskId, "local_task_b");
  assert.equal(storeA.read(legacyId)?.status, "reply_received");
  for (const request of [reqA, reqB]) {
    assert.equal((await storeB.dispatch(request, async () => assert.fail("Already pruned"))).pruned, true);
  }
});
