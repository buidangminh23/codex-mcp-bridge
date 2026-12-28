import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { Worker } from "node:worker_threads";

import { acquireFileLock } from "../src/file-lock.mjs";
import { buildFrame } from "../src/peer-protocol.mjs";
import { bridgeDiagnostic } from "../src/recipient-preflight.mjs";
import { createQueuedDeliveryDrain, createQueuedDeliveryStore, publicQueueReceipt, QUEUE_LIMITS, QUEUE_STATES, queuedDeliveryEnabled, queuedDeliveryText } from "../src/queued-claude-delivery.mjs";

const ACCOUNT = "a".repeat(64);
const CODEX_ACCOUNT = "b".repeat(64);
const TASK = "local_00000000-0000-4000-8000-000000000001";
const SESSION = "11111111-1111-4111-8111-111111111111";

function harness(t, overrides = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "queued-delivery-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const clock = { now: 1_000_000 };
  const store = createQueuedDeliveryStore({ root: path.join(root, "queue"), now: () => clock.now });
  const state = { inbound: "accept", sends: [], stopped: 0, peers: 0, senderReads: 0, outcome: { status: "reply_received", reply: { text: "done" } }, codexAccount: CODEX_ACCOUNT, sendError: null, senderStatus: "verified", sessions: [{ pid: 42, sessionId: SESSION, alive: true, entrypoint: "claude-desktop", cwd: root, socket: "/tmp/peer.sock" }] };
  const makeDrain = () => createQueuedDeliveryDrain({
    store,
    readAccounts: () => ({ claude: { status: "verified", fingerprint: ACCOUNT }, codex: { status: "verified", fingerprint: state.codexAccount } }),
    readOutcome: () => state.outcome,
    now: () => clock.now,
    readSender: async () => (state.senderReads += 1, { status: state.senderStatus, pid: 42, sessionId: SESSION, taskId: TASK, cwd: root, accountFingerprint: ACCOUNT }),
    listSessions: () => state.sessions,
    readInbound: () => ({ value: state.inbound, source: "user" }),
    assertCwd: (session, expected) => { if (session.cwd !== expected) throw new Error("cwd mismatch"); },
    createPeer: () => (state.peers += 1, {
      socketPath: state.senderSocket,
      start: async () => {},
      stop: () => { state.stopped += 1; },
      send: async (socket, text, options) => {
        await options.beforeSend?.();
        if (state.sendError) throw state.sendError;
        state.sends.push({ socket, text, options });
        return options.msgId;
      },
    }),
    peerLingerMs: 0,
    ...overrides,
  });
  const enqueue = (message = "Queued brief", recipient = {}) => store.enqueue({
    message,
    sender: { threadId: "01a00000-0000-7000-8000-000000000001", turnId: "turn-1", cwd: root, accountFingerprint: CODEX_ACCOUNT },
    recipient: { taskId: TASK, title: "Target", cwd: root, accountFingerprint: ACCOUNT, ...recipient },
  });
  return { root, clock, store, state, drain: makeDrain(), makeDrain, enqueue };
}

test("queued delivery is off in hardened mode and through its opt-out", () => {
  assert.equal(queuedDeliveryEnabled({}), true);
  assert.equal(queuedDeliveryEnabled({ CLAUDE_BRIDGE_QUEUED_DELIVERY: "0" }), false);
  assert.equal(queuedDeliveryEnabled({ CODEX_BRIDGE_HARDENED: "1" }), false);
});

function deliveryInput(root, message = "A repeatable request") {
  return {
    message,
    sender: { threadId: "01a00000-0000-7000-8000-000000000001", turnId: "turn-1", cwd: root, accountFingerprint: CODEX_ACCOUNT },
    recipient: { taskId: TASK, title: "Target", cwd: root, accountFingerprint: ACCOUNT },
  };
}

test("existing Claude receipts remain readable while another writer owns the queue", t => {
  const { root, store } = harness(t);
  const direct = { ...deliveryInput(root), sessionId: SESSION, idempotencyKey: crypto.randomUUID() };
  const queued = deliveryInput(root, "Queued while closed");
  const first = store.reserveDirect(direct).entry;
  store.finishDirect(first, "sent_unconfirmed");
  const second = store.enqueue(queued).entry;
  const lock = acquireFileLock(path.join(store.root, "enqueue.lock"));
  try {
    for (const reserve of [store.reserveDirect, store.enqueue]) {
      for (const [input, expected] of [[direct, first], [{ ...direct, idempotencyKey: undefined }, first], [{ ...queued, sessionId: SESSION }, second]]) {
        const result = reserve(input);
        assert.equal(result.duplicate, true);
        assert.equal(result.entry.id, expected.id);
      }
      assert.throws(() => reserve({ ...direct, message: "different" }), { code: "CLAUDE_DELIVERY_CONFLICT" });
    }
    assert.equal(lock.held(), true);
    assert.equal(store.list().length, 2);
  } finally { lock.release(); }
});

test("a busy queue never reports a fresh attempt as safe to repeat before the writer finishes", t => {
  const { root, store } = harness(t);
  const direct = { ...deliveryInput(root), sessionId: SESSION, idempotencyKey: crypto.randomUUID() };
  fs.mkdirSync(store.root, { recursive: true, mode: 0o700 });
  const lock = acquireFileLock(path.join(store.root, "enqueue.lock"));
  try {
    assert.throws(() => store.reserveDirect(direct), error => {
      assert.equal(error.code, "CLAUDE_QUEUE_LOCKED");
      const diagnostic = bridgeDiagnostic(error);
      assert.equal(diagnostic.retrySafe, false);
      assert.equal(diagnostic.deliveryState, "unknown");
      assert.match(diagnostic.nextAction, /do not resend/i);
      return true;
    });
    assert.equal(lock.held(), true);
    assert.equal(store.list().length, 0);
  } finally { lock.release(); }
  assert.equal(store.reserveDirect(direct).duplicate, false);
  assert.equal(store.reserveDirect(direct).duplicate, true);
  assert.equal(store.list().length, 1);
});

test("read-only retries share direct and queued identity checks without reserving another message", t => {
  const { root, store, clock } = harness(t);
  const input = { ...deliveryInput(root), sessionId: SESSION, idempotencyKey: crypto.randomUUID() };
  const withoutPin = { ...input, recipient: { ...input.recipient, taskId: undefined } };
  const absent = path.join(root, "absent");
  assert.equal(createQueuedDeliveryStore({ root: absent }).findDuplicate(input), null);
  assert.equal(fs.existsSync(absent), false);
  const failed = store.reserveDirect(input).entry;
  store.finishDirect(failed, "send_failed");
  assert.equal(store.findDuplicate(input), null);
  const direct = store.reserveDirect(input).entry;
  store.finishDirect(direct, "sent_unconfirmed");
  const queued = store.enqueue({ ...input, message: "Queued", idempotencyKey: undefined }).entry;
  const snapshot = () => fs.readdirSync(store.root).sort().map(file => [file, fs.statSync(path.join(store.root, file)).mtimeMs]);
  const original = snapshot();
  assert.equal(store.findDuplicate({ ...input, idempotencyKey: input.idempotencyKey.toUpperCase() }).id, direct.id);
  assert.equal(store.findDuplicate(withoutPin).id, direct.id);
  const implicit = { ...withoutPin, idempotencyKey: undefined };
  assert.equal(store.findDuplicate(implicit).id, direct.id);
  assert.equal(store.findDuplicate({ ...implicit, message: "Fresh" }), null);
  assert.equal(store.findDuplicate({ ...implicit, recipient: { ...implicit.recipient, cwd: "other" } }), null);
  assert.equal(store.findDuplicate({ ...implicit, sender: { ...implicit.sender, threadId: crypto.randomUUID() } }), null);
  assert.equal(store.findDuplicate({ ...input, idempotencyKey: undefined }).id, direct.id);
  assert.equal(store.findDuplicate({ ...input, message: "Queued", idempotencyKey: undefined }).id, queued.id);
  assert.equal(store.findDuplicate({ ...input, idempotencyKey: crypto.randomUUID() }), null);
  for (const changes of [{ message: "Other" }, { recipient: { ...input.recipient, taskId: crypto.randomUUID() } },
    { sender: { ...input.sender, threadId: crypto.randomUUID() } }, { recipient: { ...input.recipient, cwd: "other" } }]) {
    assert.throws(() => store.findDuplicate({ ...input, ...changes }), { code: "CLAUDE_DELIVERY_CONFLICT" });
  }
  clock.now += 3600001;
  assert.equal(store.findDuplicate({ ...input, idempotencyKey: undefined }), null);
  assert.equal(store.findDuplicate(implicit), null);
  assert.equal(store.findDuplicate(input).id, direct.id);
  clock.now += 7 * 86400000;
  assert.equal(store.findDuplicate(input), null);
  assert.deepEqual(snapshot(), original);
  fs.writeFileSync(path.join(store.root, direct.id + ".json"), "{");
  assert.throws(() => store.findDuplicate(input), { code: "CLAUDE_DELIVERY_STORE_UNREADABLE" });
});

test("open and closed routes share the original receipt before, during and after a drain", async t => {
  const { root, store, drain, state, clock } = harness(t);
  const input = deliveryInput(root);
  const queued = store.enqueue(input).entry;
  const retry = () => createQueuedDeliveryStore({ root: store.root, now: () => clock.now }).reserveDirect({ ...input, sessionId: SESSION });
  assert.equal(retry().entry.id, queued.id);
  const claimed = store.claimNext(TASK, SESSION, () => true, () => false);
  assert.equal(retry().entry.id, queued.id);
  store.transition(claimed, "dispatching", { state: "queued", msgId: undefined });
  store.release(queued.id);
  await drain.tick();
  assert.equal(state.sends.length, 1);
  const repeated = store.reserveDirect({ ...input, sessionId: SESSION, sender: { ...input.sender, turnId: "turn-2" } });
  assert.equal(repeated.duplicate, true);
  assert.equal(repeated.entry.id, queued.id);
  assert.equal(store.list().length, 1);
});

test("a direct reservation is durable without storing the text or being eligible for draining", async t => {
  const { root, store, clock, drain, state } = harness(t);
  const input = { ...deliveryInput(root, "private direct-only content"), sessionId: SESSION };
  const other = createQueuedDeliveryStore({ root: store.root, now: () => clock.now });
  const first = store.reserveDirect(input);
  const id = first.entry.id;
  assert.equal(first.duplicate, false);
  assert.equal(first.entry.msgId, id);
  assert.equal(first.entry.direct, true);
  assert.equal(other.read(id).state, "dispatching");
  assert.equal(JSON.stringify(other.read(id)).includes(input.message), false);
  assert.equal(other.reserveDirect(input).entry.id, id);
  assert.equal(other.enqueue(input).entry.id, id);
  clock.now += 300001;
  await drain.tick();
  assert.equal(other.peek(id).state, "unknown");
  assert.equal(other.reserveDirect(input).entry.id, id);
  assert.equal(state.sends.length, 0);
  assert.deepEqual(store.pending(), []);
});

test("idempotency keys bind the original body, task, sender, accounts and directories across routes", t => {
  const { root, store, clock } = harness(t);
  const input = { ...deliveryInput(root), sessionId: SESSION, idempotencyKey: crypto.randomUUID() };
  const { entry } = store.reserveDirect(input);
  store.finishDirect(entry, "sent_unconfirmed");
  clock.now += 3600001;
  assert.equal(store.enqueue(input).entry.id, entry.id);
  assert.equal(store.reserveDirect({ ...input, sessionId: "reopened" }).entry.id, entry.id);
  for (const change of [
    { message: input.message + "!" },
    { sender: { ...input.sender, threadId: crypto.randomUUID() } },
    { recipient: { ...input.recipient, taskId: "local_" + crypto.randomUUID() } },
    ...["recipient", "sender"].flatMap(role => ["cwd", "accountFingerprint"].map(key => ({ [role]: { ...input[role], [key]: "other" } }))),
  ]) {
    assert.throws(() => store.reserveDirect({ ...input, ...change }), error => error.code === "CLAUDE_DELIVERY_CONFLICT" && !JSON.stringify(error).includes(entry.id));
    assert.throws(() => store.enqueue({ ...input, ...change }), { code: "CLAUDE_DELIVERY_CONFLICT" });
  }
  const next = store.reserveDirect({ ...input, idempotencyKey: crypto.randomUUID() });
  assert.notEqual(next.entry.id, entry.id);
  assert.equal(next.duplicate, false);
  assert.equal(store.reserveDirect({ ...input, idempotencyKey: undefined }).entry.id, next.entry.id);
});

test("only pre-write failures release a direct attempt, and uncertain attempts cannot be replayed", async t => {
  const { root, store, drain, state } = harness(t);
  const input = { ...deliveryInput(root), sessionId: SESSION, idempotencyKey: crypto.randomUUID() };
  const first = store.reserveDirect(input).entry;
  store.finishDirect(first, "send_failed");
  const retry = store.reserveDirect(input);
  assert.equal(retry.duplicate, false);
  assert.notEqual(first.id, retry.entry.id);
  store.finishDirect(retry.entry, "unknown");
  assert.equal(store.reserveDirect(input).entry.id, retry.entry.id);
  assert.equal(store.enqueue(input).entry.id, retry.entry.id);
  await drain.tick();
  assert.equal(state.sends.length, 0);
});

test("a clock adjustment cannot make a pre-write failure hide a later dispatch", t => {
  const { root, store, clock } = harness(t);
  const input = { ...deliveryInput(root), sessionId: SESSION, idempotencyKey: crypto.randomUUID() };
  const first = store.reserveDirect(input).entry;
  store.finishDirect(first, "send_failed");
  clock.now -= 5000;
  const second = store.reserveDirect(input).entry;
  store.finishDirect(second, "sent_unconfirmed");
  assert.equal(store.enqueue(input).entry.id, second.id);
  assert.equal(store.reserveDirect(input).entry.id, second.id);
  assert.equal(store.list().length, 2);
});

test("an independent direct receipt cannot stall a different queued message", async t => {
  const { root, store, drain, state, enqueue } = harness(t);
  const input = { ...deliveryInput(root), sessionId: SESSION };
  state.outcome = null;
  const direct = store.reserveDirect(input).entry;
  store.finishDirect(direct, "sent_unconfirmed");
  const queued = enqueue("A separate action").entry;
  await drain.tick();
  assert.equal(state.sends.length, 1);
  assert.equal(store.read(queued.id).state, "sent_unconfirmed");
  assert.equal(store.enqueue(input).entry.id, direct.id);
});

test("a transient directory lookup failure cannot admit a second copy", t => {
  const { root, store } = harness(t);
  const input = { ...deliveryInput(root), sessionId: SESSION };
  const first = store.reserveDirect(input);
  store.finishDirect(first.entry, "sent_unconfirmed");
  const lstat = fs.lstatSync;
  let checks = 0;
  const mock = t.mock.method(fs, "lstatSync", (file, ...args) => {
    if (file === store.root && ++checks === 2) throw Object.assign(new Error("temporarily locked"), { code: "EPERM" });
    return lstat(file, ...args);
  });
  assert.throws(() => store.reserveDirect(input), { code: "CLAUDE_DELIVERY_STORE_UNREADABLE" });
  mock.mock.restore();
  assert.equal(store.list().length, 1);
  assert.equal(store.reserveDirect(input).entry.id, first.entry.id);
});

for (const fault of ["digest", "timestamp", "changed_digest", "failed_flag", "key", "queued_body"]) {
  test(`a damaged Claude delivery cannot be admitted or dispatched again: ${fault}`, t => {
    const { root, store } = harness(t);
    const input = { ...deliveryInput(root), sessionId: SESSION, ...(fault === "key" ? { idempotencyKey: crypto.randomUUID() } : {}) };
    const entry = (fault === "queued_body" ? store.enqueue(input) : store.reserveDirect(input)).entry;
    if (entry.direct) store.finishDirect(entry, "sent_unconfirmed");
    const file = path.join(store.root, entry.id + ".json");
    const saved = fs.readFileSync(file, "utf8");
    const record = JSON.parse(saved);
    if (fault === "digest") delete record.dedupeKey;
    if (fault === "timestamp") delete record.updatedAt;
    if (fault === "changed_digest") record.dedupeKey = "1".repeat(64);
    if (fault === "failed_flag") record.failedBeforeWrite = true;
    if (fault === "key") record.idempotencyKey = crypto.randomUUID();
    if (fault === "queued_body") record.message += " altered";
    fs.writeFileSync(file, JSON.stringify(record));
    const restarted = createQueuedDeliveryStore({ root: store.root });
    for (const attempt of [
      () => restarted.enqueue(input),
      () => restarted.reserveDirect(input),
      () => restarted.claimNext(TASK, SESSION, () => true, () => false),
    ]) assert.throws(attempt, { code: "CLAUDE_DELIVERY_STORE_UNREADABLE", sent: false });
    fs.writeFileSync(file, saved);
    assert.equal(store.reserveDirect(input).entry.id, entry.id);
    assert.equal(store.list().length, 1);
  });
}

test("a previous release's intact queued delivery still blocks a direct retry", t => {
  const { root, store } = harness(t);
  const input = deliveryInput(root);
  const { entry } = store.enqueue(input);
  fs.writeFileSync(path.join(store.root, entry.id + ".json"), JSON.stringify(entry));
  assert.equal(store.reserveDirect({ ...input, sessionId: SESSION }).entry.id, entry.id);
});

test("a drain cannot overtake an unreadable dispatch", t => {
  const { store, enqueue } = harness(t);
  const head = enqueue("first").entry;
  const later = enqueue("second").entry;
  const claim = () => store.claimNext(TASK, SESSION, () => true, () => false);
  assert.equal(claim().id, head.id);
  const open = fs.openSync;
  const mock = t.mock.method(fs, "openSync", (file, ...args) => {
    if (file === path.join(store.root, head.id + ".json")) throw Object.assign(new Error("temporarily locked"), { code: "EBUSY" });
    return open(file, ...args);
  });
  assert.throws(claim, { code: "CLAUDE_DELIVERY_STORE_UNREADABLE" });
  mock.mock.restore();
  assert.equal(store.read(head.id).state, "dispatching");
  assert.equal(store.read(later.id).state, "queued");
});

test("the receiver can refuse a held delivery after the first five seconds", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { store, state, clock, drain, enqueue } = harness(t, { peerLingerMs: 5000 });
  state.outcome = null;
  const first = enqueue("held").entry;
  enqueue("next");
  await drain.tick();
  const options = state.sends[0].options;
  options.onDeliveryStatus({ status: "held" }, options.msgId);
  clock.now += 6000;
  t.mock.timers.tick(6000);
  assert.equal(state.stopped, 0);
  options.onDeliveryStatus({ status: "refused" }, options.msgId);
  assert.equal(store.read(first.id).controlStatus, "refused");
  await drain.tick();
  assert.equal(state.sends.length, 2);
  clock.now += 1800001;
  t.mock.timers.tick(1800001);
  assert.equal(state.stopped, 1);
  drain.stop();
  assert.equal(state.stopped, 1);
});

test("a resumed busy Claude session can accept a distinct queued follow-up after confirmed delivery", async t => {
  const { store, state, drain, enqueue, clock } = harness(t);
  state.outcome = null;
  const first = enqueue("first").entry;
  clock.now++;
  const next = enqueue("second").entry;
  await drain.tick();
  const { options } = state.sends[0];
  options.onDeliveryStatus({ status: "held" }, options.msgId);
  await drain.tick();
  assert.equal(state.sends.length, 1);
  options.onDeliveryStatus({ status: "delivered" }, crypto.randomUUID());
  await drain.tick();
  assert.equal(state.sends.length, 1);
  clock.now += 31 * 60 * 1000;
  await drain.tick();
  assert.equal(state.sends.length, 1);
  options.onDeliveryStatus({ status: "delivered" }, options.msgId);
  await drain.tick();
  await drain.tick();
  assert.deepEqual(state.sends.map(entry => entry.text.split("\n")[0]), ["first", "second"]);
  assert.equal(store.read(first.id).controlStatus, "delivered");
  assert.notEqual(store.read(next.id).msgId, options.msgId);
  assert.equal(enqueue("first").entry.id, first.id);
});

test("an exact native transcript acceptance allows one queued follow-up while the first reply is pending", async t => {
  const observations = [];
  const { root, store, state, drain, enqueue, makeDrain } = harness(t, {
    readOutcome(sessionId, cwd, msgId, options) {
      observations.push({ sessionId, cwd, msgId, options });
      return { status: "delivered", source: "transcript", inReplyTo: msgId };
    },
  });
  state.senderSocket = "/tmp/cc-socks/101.sock";
  const first = enqueue("first\n100% tiếng Việt").entry;
  const next = enqueue("second").entry;
  await drain.tick();
  const { socket, text, options: { msgId } } = state.sends[0];
  const deliveryProof = crypto.createHash("sha256").update(JSON.stringify([msgId, state.senderSocket, text, SESSION, socket])).digest("hex");
  assert.match(deliveryProof, /^[0-9a-f]{64}$/);
  assert.equal(text, queuedDeliveryText(first));
  await makeDrain().tick();
  assert.equal(state.sends.length, 1);
  assert.equal(observations[0].options, undefined);
  await drain.tick();
  await drain.tick();
  assert.deepEqual(observations[1], { sessionId: SESSION, cwd: root, msgId, options: { deliveryProof, targetSocket: socket } });
  assert.deepEqual(state.sends.map(entry => entry.text.split("\n")[0]), ["first", "second"]);
  assert.notEqual(store.read(next.id).msgId, msgId);
  assert.equal(enqueue(first.message).entry.id, first.id);
  const original = store.read(first.id);
  assert.equal(original.state, QUEUE_STATES.sentUnconfirmed);
  assert.equal(publicQueueReceipt(original).retrySafe, false);
  assert.ok(!JSON.stringify(original).includes(deliveryProof));
  assert.ok(!JSON.stringify(publicQueueReceipt(original)).includes(deliveryProof));
});

  for (const status of ["held", "refused"]) {
  test(`a late ${status} control cancels a queued follow-up before its first write`, async t => {
    const { store, state, drain, enqueue } = harness(t, {
      readOutcome(sessionId, cwd, msgId) {
        state.sends[0].options.onDeliveryStatus({ status }, msgId);
        return { status: "delivered", source: "transcript", inReplyTo: msgId };
      },
    });
    state.senderSocket = "/tmp/cc-socks/101.sock";
    const first = enqueue("first").entry;
    const second = enqueue("next").entry;
    await drain.tick();
    await drain.tick();
    assert.equal(store.read(first.id).controlStatus, status);
    assert.equal(store.read(second.id).state, QUEUE_STATES.queued);
    assert.equal(state.sends.length, 1);
    if (status !== "held") return;
    const { options } = state.sends[0];
    options.onDeliveryStatus({ status: "delivered" }, options.msgId);
    await drain.tick();
    assert.equal(state.sends.length, 2);
    assert.equal(store.read(second.id).state, QUEUE_STATES.sentUnconfirmed);
  });
}

for (const blocked of ["no sender socket", "other socket", "other session", "duplicate endpoint", "other account", "changed binding", "wrong message", "wrong source", "ambiguous", "held", "unknown"]) {
  test(`a queued transcript cannot confirm a follow-up on ${blocked}`, async t => {
    let proof;
    const { store, state, drain, enqueue, root } = harness(t, {
      readOutcome(sessionId, cwd, msgId, options) {
        proof = options?.deliveryProof;
        if (blocked === "ambiguous") return { status: "unreadable" };
        return { status: "delivered", source: blocked === "wrong source" ? "peer" : "transcript",
          inReplyTo: blocked === "wrong message" ? crypto.randomUUID() : msgId };
      },
    });
    if (blocked !== "no sender socket") state.senderSocket = "/tmp/cc-socks/101.sock";
    const first = enqueue("first").entry;
    await drain.tick();
    const { options } = state.sends[0];
    if (blocked === "other socket") state.sessions[0].socket = "/tmp/other.sock";
    if (blocked === "duplicate endpoint") state.sessions.push({ ...state.sessions[0], socket: "/tmp/other.sock" });
    if (blocked === "other session") store.update(store.read(first.id), { sessionId: crypto.randomUUID() });
    if (blocked === "other account") state.codexAccount = "f".repeat(64);
    if (blocked === "changed binding") store.update(store.read(first.id), { dedupeKey: "e".repeat(64) });
    if (blocked === "held") options.onDeliveryStatus({ status: "held" }, options.msgId);
    if (blocked === "unknown") store.update(store.read(first.id), { state: QUEUE_STATES.unknown });
    const input = deliveryInput(root, "next");
    input.sender.accountFingerprint = state.codexAccount;
    const next = store.enqueue(input).entry;
    await drain.tick();
    assert.equal(state.sends.length, 1);
    assert.equal(store.read(next.id).state, QUEUE_STATES.queued);
    if (!["wrong message", "wrong source", "ambiguous"].includes(blocked)) assert.equal(proof, undefined);
  });
}

test("a queued recipient refusal survives a new reader and unblocks the next delivery", async t => {
  const { store, state, drain, enqueue } = harness(t);
  state.outcome = null;
  const first = enqueue("first").entry;
  enqueue("second");
  await drain.tick();
  const options = state.sends[0].options;
  options.onDeliveryStatus({ status: "denied", reason: "wrong target" }, crypto.randomUUID());
  assert.equal(store.read(first.id).state, "sent_unconfirmed");
  options.onDeliveryStatus({ status: "refused", reason: "declined" }, options.msgId);
  options.onDeliveryStatus({ status: "delivered" }, options.msgId);
  const receipt = publicQueueReceipt(createQueuedDeliveryStore({ root: store.root }).read(first.id));
  assert.equal(receipt.status, "refused");
  assert.equal(receipt.sent, true);
  assert.equal(receipt.reason, "declined");
  assert.equal(receipt.retrySafe, false);
  assert.equal(enqueue("first").entry.id, first.id);
  await drain.tick();
  assert.equal(state.sends.length, 2);
});

test("a refusal during a write wins over its completion for both delivery paths", async t => {
  const { root, store, enqueue, drain } = harness(t, {
    createPeer: () => ({
      async start() {}, stop() {},
      async send(socket, text, options) {
        await options.beforeSend();
        options.onDeliveryStatus({ status: "denied", reason: "recipient refused" }, options.msgId);
      },
    }),
  });
  const q = enqueue("queued").entry;
  await drain.tick();
  assert.equal(publicQueueReceipt(store.read(q.id)).status, "denied");
  const d = store.reserveDirect({ ...deliveryInput(root), sessionId: SESSION }).entry;
  store.recordStatus(d, { status: "dropped", reason: "not accepted" }, d.msgId);
  store.finishDirect(d, "sent_unconfirmed");
  assert.equal(store.read(d.id).controlStatus, "dropped");
});

test("a retried enqueue returns the same entry and never exposes the body in a receipt", (t) => {
  const { enqueue } = harness(t);
  const first = enqueue();
  const second = enqueue();
  assert.equal(first.duplicate, false);
  assert.equal(second.duplicate, true);
  assert.equal(second.entry.id, first.entry.id);
  const receipt = publicQueueReceipt(first.entry);
  assert.equal(receipt.status, "queued");
  assert.equal(receipt.sent, false);
  assert.equal(receipt.message, undefined);
  assert.equal(receipt.dedupeKey, undefined);
});

test("a retried enqueue rejects changed account and workspace bindings without returning another receipt", (t) => {
  const { root, enqueue, store } = harness(t);
  const { entry } = enqueue();
  const original = { message: entry.message, sender: entry.sender, recipient: entry.recipient };
  for (const state of ["queued", "dispatching", "sent_unconfirmed", "unknown"]) {
    store.update(entry, { state });
    for (const role of ["sender", "recipient"]) {
      for (const change of [{ accountFingerprint: "c".repeat(64) }, { cwd: path.join(root, "other") }]) {
        assert.throws(() => store.enqueue({ ...original, [role]: { ...original[role], ...change } }), error => {
          assert.equal(error.code, "CLAUDE_QUEUE_BINDING_MISMATCH");
          assert.equal(error.sent, false);
          assert.ok(!JSON.stringify(error).includes(entry.id));
          return true;
        });
      }
    }
    assert.equal(store.enqueue({ ...original, sender: { ...entry.sender, turnId: "turn-2" } }).entry.id, entry.id);
    assert.equal(store.list().length, 1);
  }
});

for (const routes of ["queued", "mixed", "direct"]) test(`simultaneous ${routes} requests store one delivery across bridge workers`, async (t) => {
  const { root, store } = harness(t);
  const gate = new Int32Array(new SharedArrayBuffer(8));
  const source = `
    const { workerData: { gate, module, root, input, direct }, parentPort } = require("node:worker_threads");
    import(module).then(({ createQueuedDeliveryStore }) => {
      const store = createQueuedDeliveryStore({ root });
      Atomics.add(gate, 0, 1);
      Atomics.wait(gate, 1, 0);
      parentPort.postMessage((direct ? store.reserveDirect(input) : store.enqueue(input)).entry.id);
    });`;
  const input = { message: "Queued brief", sender: { threadId: "01a00000-0000-7000-8000-000000000001", turnId: "turn-1", cwd: root, accountFingerprint: CODEX_ACCOUNT }, recipient: { taskId: TASK, title: "Target", cwd: root, accountFingerprint: ACCOUNT } };
  const workerData = { gate, root: path.join(root, "queue"), module: new URL("../src/queued-claude-delivery.mjs", import.meta.url).href, input };
  const ids = Array.from({ length: 6 }, (_, index) => new Promise((resolve, reject) => {
    const direct = routes === "direct" || routes === "mixed" && index % 2 === 1;
    const worker = new Worker(source, { eval: true, workerData: { ...workerData, input: { ...input, sessionId: SESSION }, direct } });
    worker.once("message", resolve);
    worker.once("error", reject);
  }));
  while (Atomics.load(gate, 0) < 6) await new Promise((resolve) => setTimeout(resolve, 5));
  Atomics.store(gate, 1, 1);
  Atomics.notify(gate, 1);
  assert.equal(new Set(await Promise.all(ids)).size, 1);
  assert.equal(store.list().length, 1);
});

test("a lock left by a stopped bridge is taken over, and a fresh one reports that nothing was queued", (t) => {
  const { root, enqueue, store } = harness(t);
  const lock = path.join(root, "queue", "enqueue.lock");
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  fs.writeFileSync(lock, "other");
  assert.throws(() => enqueue(), { code: "CLAUDE_QUEUE_LOCKED", sent: false });
  assert.equal(fs.readFileSync(lock, "utf8"), "other");
  const old = new Date(Date.now() - 20000);
  fs.utimesSync(lock, old, old);
  assert.equal(enqueue().duplicate, false);
  assert.deepEqual(fs.readdirSync(path.dirname(lock)).filter((name) => !name.endsWith(".json")), []);
  assert.equal(store.list().length, 1);
});

test("a paused live bridge retains its send lock beyond the stale timeout", t => {
  const { root, store } = harness(t);
  fs.mkdirSync(store.root, { recursive: true, mode: 0o700 });
  const lock = path.join(store.root, "enqueue.lock");
  const content = JSON.stringify({ pid: process.pid, token: crypto.randomUUID() });
  fs.writeFileSync(lock, content);
  const old = new Date(Date.now() - 20 * 60 * 1000);
  fs.utimesSync(lock, old, old);
  assert.throws(() => store.reserveDirect({ ...deliveryInput(root), sessionId: SESSION }), { code: "CLAUDE_QUEUE_LOCKED" });
  assert.equal(fs.readFileSync(lock, "utf8"), content);
  assert.deepEqual(store.list(), []);
});

test("enqueue enforces the size and per-recipient limits", (t) => {
  const { enqueue } = harness(t);
  assert.throws(() => enqueue("x".repeat(QUEUE_LIMITS.maxMessageBytes + 1)), { code: "CLAUDE_QUEUE_MESSAGE_TOO_LARGE", sent: false });
  for (let index = 0; index < QUEUE_LIMITS.maxActivePerRecipient; index += 1) enqueue(`brief ${index}`);
  assert.throws(() => enqueue("one too many"), { code: "CLAUDE_QUEUE_FULL", sent: false });
});

test("the queue directory and entries are private", { skip: process.platform === "win32" }, (t) => {
  const { store, enqueue } = harness(t);
  const { entry } = enqueue();
  assert.equal(fs.statSync(store.root).mode & 0o077, 0);
  assert.equal(fs.statSync(path.join(store.root, `${entry.id}.json`)).mode & 0o077, 0);
});

test("the recipient's own session delivers once, in order, with no sender class", async (t) => {
  const { store, state, drain, enqueue, clock } = harness(t);
  const first = enqueue("first").entry;
  clock.now += 1;
  const second = enqueue("second").entry;
  await drain.tick();
  assert.equal(state.sends.length, 1);
  assert.match(state.sends[0].text, /^first/);
  assert.equal(state.sends[0].options.permissionMode, null);
  assert.equal(buildFrame({ text: "x", fromSocket: "/tmp/a.sock", permissionMode: state.sends[0].options.permissionMode }).message.content.includes("from-mode"), false);
  const sent = store.read(first.id);
  assert.equal(sent.state, QUEUE_STATES.sentUnconfirmed);
  assert.equal(sent.message, undefined);
  assert.equal(sent.msgId, state.sends[0].options.msgId);
  await drain.tick();
  assert.deepEqual(state.sends.map((send) => send.text.split("\n")[0]), ["first", "second"]);
  assert.equal(store.read(second.id).state, QUEUE_STATES.sentUnconfirmed);
});

test("same-millisecond admissions preserve FIFO order independent of random ids", t => {
  const { enqueue, store } = harness(t);
  let sequence = 100;
  t.mock.method(crypto, "randomUUID", () => `00000000-0000-4000-8000-${String(--sequence).padStart(12, "0")}`);
  const entries = ["first", "second", "third"].map(message => enqueue(message).entry);
  assert.deepEqual(store.pending().map(entry => entry.id), entries.map(entry => entry.id));
  assert.equal(publicQueueReceipt(entries[1]).order, undefined);
});

test("the delivered text says it is queued, stale-prone, from an agent, and how to answer", (t) => {
  const { enqueue } = harness(t);
  const text = queuedDeliveryText(enqueue("brief").entry);
  assert.match(text, /not the user/);
  assert.match(text, /may be stale/);
  assert.match(text, /send_to_codex_thread/);
});

test("a recipient that no longer accepts inbound messages gets nothing", async (t) => {
  for (const inbound of ["hold", "refuse", null]) {
    const { store, state, drain, enqueue } = harness(t);
    const { entry } = enqueue();
    state.inbound = inbound;
    await drain.tick();
    assert.equal(state.sends.length, 0);
    const refused = store.read(entry.id);
    assert.equal(refused.state, QUEUE_STATES.refused);
    assert.equal(refused.reasonCode, "CLAUDE_RECIPIENT_INBOUND_POLICY");
    assert.equal(refused.message, undefined);
  }
});

test("another session, account or unverified caller leaves the entry queued", async (t) => {
  const other = harness(t);
  const foreign = other.enqueue("other task", { taskId: "local_00000000-0000-4000-8000-000000000002" }).entry;
  await other.drain.tick();
  assert.equal(other.state.sends.length, 0);
  assert.equal(other.store.read(foreign.id).state, QUEUE_STATES.queued);

  const account = harness(t);
  const otherAccount = account.enqueue("other account", { accountFingerprint: "c".repeat(64) }).entry;
  await account.drain.tick();
  assert.equal(account.state.sends.length, 0);
  assert.equal(account.store.read(otherAccount.id).state, QUEUE_STATES.queued);

  const shared = harness(t);
  const { entry } = shared.enqueue();
  shared.state.senderStatus = "unavailable";
  await shared.drain.tick();
  assert.equal(shared.state.sends.length, 0);
  assert.equal(shared.store.read(entry.id).state, QUEUE_STATES.queued);
});

test("a task now running in another directory is refused, not redirected", async (t) => {
  const { store, state, drain, enqueue } = harness(t);
  const { entry } = enqueue("brief", { cwd: "/somewhere/else" });
  await drain.tick();
  assert.equal(state.sends.length, 0);
  assert.equal(store.read(entry.id).reasonCode, "CLAUDE_SESSION_CWD_MISMATCH");
});

test("a failure before the write stays queued; a failure during the write is never resent", async (t) => {
  const before = harness(t);
  const pending = before.enqueue().entry;
  before.state.sendError = Object.assign(new Error("connect refused"), { code: "ECONNREFUSED" });
  await before.drain.tick();
  assert.equal(before.store.read(pending.id).state, QUEUE_STATES.queued);
  before.state.sendError = null;
  await before.drain.tick();
  assert.equal(before.state.sends.length, 1);

  const during = harness(t);
  const uncertain = during.enqueue().entry;
  during.state.sendError = Object.assign(new Error("reset"), { code: "ECONNRESET", deliveryUncertain: true });
  await during.drain.tick();
  assert.equal(during.store.read(uncertain.id).state, QUEUE_STATES.unknown);
  during.state.sendError = null;
  await during.drain.tick();
  assert.equal(during.state.sends.length, 0);
});

test("another drain cannot overtake the first dispatch or a previous unanswered delivery", async t => {
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const sends = [];
  const { drain, makeDrain, store, state, enqueue, clock } = harness(t, {
    createPeer: () => ({
      start() {}, stop() {},
      async send(_socket, text, options) {
        if (text.startsWith("first")) { started.resolve(); await release.promise; }
        await options.beforeSend();
        sends.push(text.split("\n")[0]);
      },
    }),
  });
  const other = makeDrain();
  const first = enqueue("first").entry;
  clock.now++;
  const second = enqueue("second").entry;
  state.outcome = null;
  const active = drain.tick();
  await started.promise;
  try {
    await other.tick();
    assert.equal(store.read(first.id).state, QUEUE_STATES.dispatching);
    assert.equal(store.read(second.id).state, QUEUE_STATES.queued);
    assert.deepEqual(sends, []);
  } finally {
    release.resolve();
    await active;
  }
  await other.tick();
  assert.deepEqual(sends, ["first"]);
  state.outcome = { status: "reply_received", reply: { text: "done" } };
  await other.tick();
  assert.deepEqual(sends, ["first", "second"]);
});

test("the last pre-write check expires a queued message even after dispatch starts", async t => {
  let writes = 0;
  const { drain, clock, store, enqueue } = harness(t, {
    createPeer: () => ({
      start() {}, stop() {},
      async send(_socket, _text, options) {
        await options.beforeSend();
        clock.now = entry.expiresAt;
        await options.beforeSend();
        writes++;
      },
    }),
  });
  const { entry } = enqueue();
  await drain.tick();
  assert.equal(writes, 0);
  assert.equal(store.read(entry.id).state, QUEUE_STATES.expired);
  assert.equal(store.read(entry.id).message, undefined);
});

test("a stale dispatch cannot write after another worker settles it as unknown", async t => {
  let writes = 0;
  const { drain, clock, store, enqueue } = harness(t, {
    createPeer: () => ({
      start() {}, stop() {},
      async send(_socket, _text, options) {
        await options.beforeSend();
        clock.now += 6 * 60 * 1000;
        store.sweep();
        await options.beforeSend();
        writes++;
      },
    }),
  });
  const { entry } = enqueue();
  await drain.tick();
  assert.equal(writes, 0);
  assert.equal(store.read(entry.id).state, QUEUE_STATES.unknown);
});

test("a held claim blocks a second drainer and a dead dispatch becomes unknown", async (t) => {
  const { store, state, drain, enqueue, clock } = harness(t);
  const { entry } = enqueue();
  assert.equal(store.claim(entry.id), true);
  await drain.tick();
  assert.equal(state.sends.length, 0);
  store.update(store.read(entry.id), { state: QUEUE_STATES.dispatching });
  clock.now += 6 * 60 * 1000;
  store.sweep();
  assert.equal(store.read(entry.id).state, QUEUE_STATES.unknown);
  assert.equal(store.claim(entry.id), true);
});

test("expired entries are never delivered and terminal entries are pruned", async (t) => {
  const { store, state, drain, enqueue, clock } = harness(t);
  const { entry } = enqueue();
  clock.now += QUEUE_LIMITS.ttlMs + 1;
  await drain.tick();
  assert.equal(state.sends.length, 0);
  const expired = store.read(entry.id);
  assert.equal(expired.state, QUEUE_STATES.expired);
  assert.equal(expired.message, undefined);
  clock.now += QUEUE_LIMITS.terminalRetentionMs + 1;
  store.sweep();
  assert.equal(store.read(entry.id), null);
});

test("malformed, foreign-named and symlinked files in the queue are ignored", { skip: process.platform === "win32" }, (t) => {
  const { store, enqueue, root } = harness(t);
  const { entry } = enqueue();
  fs.writeFileSync(path.join(store.root, "00000000-0000-4000-8000-000000000009.json"), "{not json", { mode: 0o600 });
  const outside = path.join(root, "outside.json");
  fs.writeFileSync(outside, JSON.stringify({ ...store.read(entry.id), id: "00000000-0000-4000-8000-00000000000a" }));
  fs.symlinkSync(outside, path.join(store.root, "00000000-0000-4000-8000-00000000000a.json"));
  fs.writeFileSync(path.join(store.root, "00000000-0000-4000-8000-00000000000b.json"), JSON.stringify({ ...store.read(entry.id), id: "other" }), { mode: 0o600 });
  assert.deepEqual(store.pending().map((candidate) => candidate.id), [entry.id]);
  assert.equal(store.read("../outside"), null);
});

test("a failed state write after the socket write is never sent again", async (t) => {
  const { store, state, drain, enqueue, clock } = harness(t);
  const { entry } = enqueue();
  const realTransition = store.transition;
  let failures = 1;
  store.transition = (target, from, patch) => {
    if (patch.state === QUEUE_STATES.sentUnconfirmed && failures-- > 0) throw Object.assign(new Error("rename failed"), { code: "EPERM" });
    return realTransition(target, from, patch);
  };
  await drain.tick();
  await drain.tick();
  assert.equal(state.sends.length, 1);
  assert.equal(store.read(entry.id).state, QUEUE_STATES.dispatching);
  clock.now += 6 * 60 * 1000;
  store.sweep();
  assert.equal(store.read(entry.id).state, QUEUE_STATES.unknown);
  await drain.tick();
  assert.equal(state.sends.length, 1);
});

test("a changed Codex account leaves the entry queued", async (t) => {
  const { store, state, drain, enqueue } = harness(t);
  const { entry } = enqueue();
  state.codexAccount = "d".repeat(64);
  await drain.tick();
  assert.equal(state.sends.length, 0);
  assert.equal(store.read(entry.id).state, QUEUE_STATES.queued);
});

for (const provider of ["codex", "claude"]) {
  test(`a ${provider} account change during final sender verification prevents the queued write`, async t => {
    const fingerprints = { codex: CODEX_ACCOUNT, claude: ACCOUNT };
    const original = fingerprints[provider];
    let switched = false;
    const { state, root, store, drain, enqueue } = harness(t, {
      readAccounts: () => ({
        codex: { status: "verified", fingerprint: fingerprints.codex },
        claude: { status: "verified", fingerprint: fingerprints.claude },
      }),
      readSender: async ({ account }) => {
        if (state.peers && !switched) {
          await Promise.resolve();
          fingerprints[provider] = "e".repeat(64);
          switched = true;
        }
        return { status: "verified", pid: 42, sessionId: SESSION, taskId: TASK, cwd: root, accountFingerprint: account.fingerprint };
      },
    });
    const { entry } = enqueue();
    await drain.tick();
    assert.equal(switched, true);
    assert.equal(state.sends.length, 0);
    assert.equal(store.read(entry.id).state, QUEUE_STATES.queued);
    fingerprints[provider] = original;
    await drain.tick();
    assert.equal(state.sends.length, 1);
    assert.equal(store.read(entry.id).state, QUEUE_STATES.sentUnconfirmed);
  });
}

test("the next entry waits for a reply to the previous one, then for the timeout", async (t) => {
  const { state, drain, enqueue, clock } = harness(t);
  enqueue("first");
  clock.now += 1;
  enqueue("second");
  state.outcome = null;
  await drain.tick();
  await drain.tick();
  assert.equal(state.sends.length, 1);
  clock.now += 31 * 60 * 1000;
  await drain.tick();
  assert.equal(state.sends.length, 2);
});

test("a worker that cannot verify itself backs off and a foreign entry costs no identity reads", async (t) => {
  const shared = harness(t);
  shared.enqueue();
  shared.state.senderStatus = "unavailable";
  await shared.drain.tick();
  await shared.drain.tick();
  assert.equal(shared.state.senderReads, 1);

  const other = harness(t);
  other.enqueue("other", { taskId: "local_00000000-0000-4000-8000-000000000002" });
  await other.drain.tick();
  const reads = other.state.senderReads;
  await other.drain.tick();
  await other.drain.tick();
  assert.equal(other.state.senderReads, reads);
});

test("repeated send failures end the entry and reuse one peer", async (t) => {
  const { store, state, drain, enqueue } = harness(t);
  const { entry } = enqueue();
  state.sendError = Object.assign(new Error("refused"), { code: "ECONNREFUSED" });
  for (let attempt = 0; attempt < 8; attempt += 1) await drain.tick();
  assert.equal(store.read(entry.id).state, QUEUE_STATES.refused);
  assert.equal(store.read(entry.id).reasonCode, "CLAUDE_QUEUE_SEND_FAILED");
  assert.equal(state.peers, 1);
});

test("a stale claim on a waiting entry and old temp files are cleaned", (t) => {
  const { store, enqueue, clock } = harness(t);
  clock.now = Date.now();
  const { entry } = enqueue();
  assert.equal(store.claim(entry.id), true);
  const stale = path.join(store.root, `${entry.id}.json.1.abcd.tmp`);
  fs.writeFileSync(stale, "body");
  clock.now = Date.now() + 2 * 60 * 60 * 1000;
  store.sweep();
  assert.equal(fs.existsSync(stale), false);
  assert.equal(store.claim(entry.id), true);
});

test("a dispatcher whose entry was already settled does not restore it", (t) => {
  const { store, enqueue, clock } = harness(t);
  const { entry } = enqueue();
  const dispatching = store.update(entry, { state: QUEUE_STATES.dispatching });
  clock.now += 6 * 60 * 1000;
  store.sweep();
  assert.equal(store.transition(dispatching, QUEUE_STATES.dispatching, { state: QUEUE_STATES.sentUnconfirmed }), null);
  assert.equal(store.read(entry.id).state, QUEUE_STATES.unknown);
  assert.equal(store.read(entry.id).message, undefined);
});

test("peek reports settled states without changing the file", (t) => {
  const { store, enqueue, clock } = harness(t);
  const { entry } = enqueue();
  clock.now += QUEUE_LIMITS.ttlMs + 1;
  const seen = store.peek(entry.id);
  assert.equal(seen.state, QUEUE_STATES.expired);
  assert.equal(seen.message, undefined);
  assert.equal(store.read(entry.id).state, QUEUE_STATES.queued);
});

test("a message that only exceeds the entry limit once encoded is refused up front", (t) => {
  const { enqueue } = harness(t);
  assert.throws(() => enqueue("\u0001".repeat(QUEUE_LIMITS.maxMessageBytes)), { code: "CLAUDE_QUEUE_MESSAGE_TOO_LARGE" });
});

test("a retried text after dispatch stays deduped; a refused one can be queued again", async (t) => {
  const { state, drain, enqueue } = harness(t);
  const first = enqueue("same").entry;
  await drain.tick();
  assert.equal(enqueue("same").entry.id, first.id);
  const other = harness(t);
  const refused = other.enqueue("same").entry;
  other.state.inbound = "refuse";
  await other.drain.tick();
  assert.notEqual(other.enqueue("same").entry.id, refused.id);
  assert.equal(state.sends.length, 1);
});

test("the same text can be queued again an hour after it was delivered", async (t) => {
  const { store, drain, enqueue } = harness(t);
  const first = enqueue("continue").entry;
  await drain.tick();
  const file = path.join(store.root, `${first.id}.json`);
  const saved = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(enqueue("continue").entry.id, first.id);
  fs.writeFileSync(file, JSON.stringify({ ...saved, updatedAt: saved.updatedAt - 3600001 }));
  const second = enqueue("continue");
  assert.equal(second.duplicate, false);
  assert.notEqual(second.entry.id, first.id);
});

test("a symlinked queue root is ignored", { skip: process.platform === "win32" }, (t) => {
  const { store, enqueue, root } = harness(t);
  enqueue();
  const moved = path.join(root, "moved");
  fs.renameSync(store.root, moved);
  fs.symlinkSync(moved, store.root);
  assert.deepEqual(store.pending(), []);
  assert.throws(() => enqueue("new"), /private directory/);
});

test("project policy changes during the wait refuse the message instead of delivering it", async (t) => {
  let allowed = true;
  const h = harness(t, { assertScope: () => { if (!allowed) throw new Error("revoked"); } });
  const first = h.enqueue("Authorized brief").entry;
  await h.drain.tick();
  assert.equal(h.state.sends.length, 1);
  assert.equal(h.store.peek(first.id).state, QUEUE_STATES.sentUnconfirmed);
  allowed = false;
  h.state.outcome = { status: "interrupted" };
  const second = h.enqueue("Revoked brief").entry;
  await h.drain.tick();
  assert.equal(h.state.sends.length, 1);
  const settled = h.store.peek(second.id);
  assert.equal(settled.state, QUEUE_STATES.refused);
  assert.equal(settled.reasonCode, "CLAUDE_QUEUE_SCOPE_REVOKED");
});

test("a grant revoked between the claim and the socket write is not sent", async (t) => {
  let checks = 0;
  const h = harness(t, { assertScope: () => { if (++checks > 1) throw new Error("revoked"); } });
  const { entry } = h.enqueue("Racing brief");
  await h.drain.tick();
  assert.equal(h.state.sends.length, 0);
  assert.equal(h.store.peek(entry.id).state, QUEUE_STATES.refused);
  assert.equal(h.store.peek(entry.id).reasonCode, "CLAUDE_QUEUE_SCOPE_REVOKED");
});
