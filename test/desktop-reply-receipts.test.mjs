import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { it } from "node:test";
import { randomUUID } from "node:crypto";
import { DesktopReplyReceipts } from "../src/desktop-reply-receipts.mjs";

function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "reply-receipts-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const store = new DesktopReplyReceipts({ directory });
  const context = { caller: { sessionId: "sender", taskId: "task" }, accounts: { claude: "a".repeat(64), codex: "b".repeat(64) } };
  const delivered = { threadId: "target", cwd: directory, previousTurnId: "old", responseObservation: {
    threadId: "target", expectedCwd: directory, previousTurnId: "old", accountContext: context.accounts,
    prompt: "only this prompt", watermark: { status: "available" },
  } };
  return { directory, store, context, delivered };
}

function failIndexStatement(t, match, { errcode = 5, times = 1 } = {}) {
  const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
  const exec = DatabaseSync.prototype.exec;
  const statements = [];
  let failures = 0;
  t.mock.method(DatabaseSync.prototype, "exec", function (sql) {
    statements.push(sql);
    if (match(sql) && failures++ < times) throw Object.assign(new Error("SQLite contention"), { code: "ERR_SQLITE_ERROR", errcode });
    return exec.call(this, sql);
  });
  return statements;
}

for (const step of ["BEGIN IMMEDIATE", "synchronous=FULL"]) {
  it(`recovers only the original committed send after a busy ${step}`, t => {
    const { store, directory, delivered, context } = fixture(t);
    const options = { idempotencyKey: randomUUID() };
    const prepared = { ...delivered, deliveryStatus: "unconfirmed" };
    const original = store.reserveSend(prepared, context, options);
    const accepted = { ...prepared, deliveryStatus: "accepted" };
    store.acknowledge(original.id, accepted, context);
    const before = fs.readdirSync(directory).sort();
    const statements = failIndexStatement(t, sql => sql.includes(step));
    const create = t.mock.method(store, "create");
    const existing = store.reserveSend(prepared, context, { idempotencyKey: options.idempotencyKey.toUpperCase() });
    assert.deepEqual(existing, { id: original.id, delivered: accepted, duplicate: true });
    assert.equal(create.mock.callCount(), 0);
    assert.deepEqual(fs.readdirSync(directory).sort(), before);
    assert.ok(!statements.includes("COMMIT"));
  });
}

it("rechecks an implicit unconfirmed receipt after the original writer releases the index", t => {
  const { store, delivered, context } = fixture(t);
  const original = store.reserveSend(delivered, context);
  failIndexStatement(t, sql => sql === "BEGIN IMMEDIATE");
  assert.deepEqual(store.reserveSend(delivered, context), { id: original.id, delivered, duplicate: true });
});

it("keeps delivery key conflicts visible when the first reservation lock is busy", t => {
  const { store, context, delivered } = fixture(t);
  const options = { idempotencyKey: randomUUID() };
  store.reserveSend(delivered, context, options);
  failIndexStatement(t, sql => sql === "BEGIN IMMEDIATE");
  assert.throws(() => store.reserveSend(delivered, context, { ...options, model: "other" }), { code: "CODEX_DELIVERY_CONFLICT" });
});

it("does not create a send or repair an empty index after a busy reservation", t => {
  const { store, directory, context, delivered } = fixture(t);
  const statements = failIndexStatement(t, sql => sql === "BEGIN IMMEDIATE");
  const create = t.mock.method(store, "create");
  assert.throws(() => store.reserveSend(delivered, context), { code: "CODEX_DELIVERY_UNAVAILABLE", deliveryState: "unknown" });
  assert.equal(create.mock.callCount(), 0);
  assert.deepEqual(fs.readdirSync(directory), ["send-index.db"]);
  assert.ok(!statements.some(sql => /CREATE|COMMIT/.test(sql)));
});

for (const variant of ["released", "missing marker", "missing receipt", "expired", "different caller"]) {
  it(`never reserves or repairs a ${variant} delivery during contention recovery`, t => {
    const { store, directory, context, delivered } = fixture(t);
    let now = Date.now();
    t.mock.method(Date, "now", () => now);
    const original = store.reserveSend({ ...delivered, deliveryStatus: "unconfirmed" }, context);
    if (variant === "released") store.releaseUnsent(original);
    if (variant === "missing marker") fs.unlinkSync(path.join(directory, "send-index.identity"));
    if (variant === "missing receipt") fs.unlinkSync(store.file(original.id));
    if (variant === "expired") {
      store.acknowledge(original.id, { ...delivered, deliveryStatus: "accepted" }, context);
      now += 3600000;
    }
    const sender = variant === "different caller" ? { ...context, caller: { ...context.caller, sessionId: "other" } } : context;
    const before = fs.readdirSync(directory).sort();
    const statements = failIndexStatement(t, sql => sql === "BEGIN IMMEDIATE");
    const create = t.mock.method(store, "create");
    assert.throws(() => store.reserveSend(delivered, sender), { code: "CODEX_DELIVERY_UNAVAILABLE", deliveryState: "unknown" });
    assert.equal(create.mock.callCount(), 0);
    assert.equal(statements.filter(sql => sql === "BEGIN IMMEDIATE").length, 2);
    assert.ok(!statements.some(sql => /CREATE|COMMIT/.test(sql)));
    assert.deepEqual(fs.readdirSync(directory).sort(), before);
  });
}

for (const [reason, errcode, times] of [["a busy peer", 5, 2], ["an I/O error", 10, 1]]) {
  it(`stops a contended send lookup on ${reason}`, t => {
    const { store, context, delivered } = fixture(t);
    store.reserveSend(delivered, context);
    const statements = failIndexStatement(t, sql => sql === "BEGIN IMMEDIATE", { errcode, times });
    assert.throws(() => store.reserveSend(delivered, context), { code: "CODEX_DELIVERY_UNAVAILABLE", deliveryState: "unknown" });
    assert.equal(statements.filter(sql => sql === "BEGIN IMMEDIATE").length, times);
  });
}

it("never repeats a mutation or reports a duplicate when commit itself is busy", t => {
  const { store, context, delivered } = fixture(t);
  const original = store.reserveSend(delivered, context, { idempotencyKey: randomUUID() });
  const create = t.mock.method(store, "create");
  const statements = failIndexStatement(t, sql => sql === "COMMIT");
  assert.throws(() => store.reserveSend(delivered, context, { idempotencyKey: randomUUID() }), { code: "CODEX_DELIVERY_UNAVAILABLE" });
  assert.equal(create.mock.callCount(), 1);
  assert.equal(statements.filter(sql => sql === "BEGIN IMMEDIATE").length, 1);
  assert.equal(store.findSend({ threadId: delivered.threadId, prompt: delivered.responseObservation.prompt }, context).id, original.id);
});

it("preserves the exact response binding across a fresh store instance", (t) => {
  const f = fixture(t);
  const id = f.store.create(f.delivered, f.context);
  assert.deepEqual(new DesktopReplyReceipts({ directory: f.directory }).read(id, f.context), f.delivered);
});

it("validates receipt roots before any offline send lookup", t => {
  const { directory, context, delivered } = fixture(t);
  const query = { threadId: delivered.threadId, prompt: delivered.responseObservation.prompt };
  const parent = path.parse(directory).root;
  const traversal = directory + path.sep + ".." + path.sep + "other";
  for (const root of ["relative", parent, traversal, directory + "\n"]) {
    assert.throws(() => new DesktopReplyReceipts({ directory: root }), /local directory|Unsafe Desktop path/);
  }
  const previous = process.env.CODEX_HOME;
  try {
    process.env.CODEX_HOME = traversal;
    assert.throws(() => new DesktopReplyReceipts(), /Unsafe Desktop path/);
  } finally {
    if (previous === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previous;
  }
  const nested = path.join(directory, "receipts");
  const store = new DesktopReplyReceipts({ directory: nested });
  assert.equal(store.findSend(query, context), null);
  fs.mkdirSync(nested);
  assert.equal(store.findSend(query, context), null);
  fs.renameSync(nested, nested + ".saved");
  assert.throws(() => store.findSend(query, context), { code: "CODEX_DELIVERY_UNAVAILABLE" });
  fs.mkdirSync(nested);
  assert.throws(() => store.findSend(query, context), { code: "CODEX_DELIVERY_UNAVAILABLE" });
  assert.deepEqual(fs.readdirSync(nested), []);
});

it("checks cached deliveries without creating or repairing an offline send index", t => {
  const { directory, store, context, delivered } = fixture(t);
  const idle = path.join(directory, "missing");
  const query = { threadId: delivered.threadId, prompt: delivered.responseObservation.prompt };
  assert.equal(new DesktopReplyReceipts({ directory: idle }).findSend(query, context), null);
  assert.equal(fs.existsSync(idle), false);
  assert.equal(store.findSend(query, context), null);
  assert.deepEqual(fs.readdirSync(directory), []);
  const prepared = { ...delivered, deliveryStatus: "unconfirmed" };
  const idempotencyKey = randomUUID();
  const pending = store.reserveSend(prepared, context, { idempotencyKey });
  const again = new DesktopReplyReceipts({ directory });
  const snapshot = () => fs.readdirSync(directory).sort().map(file => [file, fs.statSync(path.join(directory, file)).mtimeMs]);
  const original = snapshot();
  assert.equal(again.findSend(query, context, { idempotencyKey }).id, pending.id);
  assert.equal(again.findSend(query, context).delivered.deliveryStatus, "unconfirmed");
  assert.equal(again.findSend(query, context, { idempotencyKey: randomUUID() }), null);
  assert.deepEqual(snapshot(), original);
  const marker = path.join(directory, "send-index.identity");
  fs.unlinkSync(marker);
  assert.throws(() => again.findSend(query, context, { idempotencyKey }), { code: "CODEX_DELIVERY_UNAVAILABLE" });
  assert.equal(fs.existsSync(marker), false);
});

it("matches offline sends only inside the same receipt, account, caller, options and time window", t => {
  const { directory, store, context, delivered } = fixture(t);
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const query = { threadId: delivered.threadId, prompt: delivered.responseObservation.prompt };
  const idempotencyKey = randomUUID();
  const options = { idempotencyKey, name: "Name", model: "fixture", effort: "high" };
  const implicit = { ...options, idempotencyKey: undefined };
  const pending = store.reserveSend({ ...delivered, deliveryStatus: "unconfirmed" }, context, options);
  const find = (changes, sender = context, overrides) => store.findSend({ ...query, ...changes }, sender, { ...options, ...overrides });
  assert.equal(find({ cwd: directory }, context, { idempotencyKey: idempotencyKey.toUpperCase() }).id, pending.id);
  for (const changes of [{ prompt: query.prompt + " " }, { threadId: "another" }, { cwd: path.dirname(directory) }]) {
    assert.throws(() => find(changes), { code: "CODEX_DELIVERY_CONFLICT" });
  }
  for (const changes of [{ name: "Renamed" }, { model: "other" }, { effort: "low" }]) {
    assert.throws(() => find({}, context, changes), { code: "CODEX_DELIVERY_CONFLICT" });
  }
  for (const changed of [{ ...context, accounts: { ...context.accounts, codex: "c".repeat(64) } },
    { ...context, caller: { ...context.caller, sessionId: "other" } }, { ...context, caller: { ...context.caller, taskId: "other" } }]) {
    assert.throws(() => find({}, changed), { code: "CODEX_DELIVERY_UNAVAILABLE" });
  }
  now += 3600001;
  assert.equal(find({}, context, implicit).id, pending.id);
  store.acknowledge(pending.id, { ...delivered, deliveryStatus: "accepted" }, context);
  assert.equal(find({}, context, implicit).delivered.deliveryStatus, "accepted");
  now += 3600000;
  assert.equal(find({}, context, implicit), null);
  assert.equal(find({}).id, pending.id);
  now += 30 * 86400000;
  assert.equal(find({}), null);
  assert.equal(store.read(pending.id, context).deliveryStatus, "accepted");
});

it("retains uncertain Codex writes beyond the one-hour accepted delivery window", t => {
  const { store, delivered, context } = fixture(t);
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const prepared = { ...delivered, deliveryStatus: "unconfirmed" };
  const original = store.reserveSend(prepared, context);
  now += 3600001;
  assert.equal(store.reserveSend(prepared, context).id, original.id);
  store.acknowledge(original.id, { ...prepared, deliveryStatus: "accepted" }, context);
  assert.equal(store.reserveSend(prepared, context).id, original.id);
  now += 3599999;
  assert.equal(store.reserveSend(prepared, context).id, original.id);
  now += 2;
  const later = store.reserveSend(prepared, context);
  assert.notEqual(later.id, original.id);
  const key = randomUUID();
  const independent = store.reserveSend(prepared, context, { idempotencyKey: key });
  store.acknowledge(independent.id, { ...prepared, deliveryStatus: "accepted" }, context);
  now += 86400000;
  assert.equal(store.reserveSend(prepared, context, { idempotencyKey: key }).id, independent.id);
  assert.equal(store.reserveSend(prepared, context).id, later.id);
  assert.equal(store.read(original.id, context).deliveryStatus, "accepted");
});

it("keeps an earlier uncertain send visible after a newer independent acceptance ages out", t => {
  const { store, delivered, context, directory } = fixture(t);
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const prepared = { ...delivered, deliveryStatus: "unconfirmed" };
  const accepted = { ...prepared, deliveryStatus: "accepted" };
  const original = store.reserveSend(prepared, context);
  const options = { idempotencyKey: randomUUID(), name: "Independent action" };
  const newer = store.reserveSend(prepared, context, options);
  store.acknowledge(newer.id, accepted, context);
  assert.throws(() => store.reserveSend(prepared, context), { code: "CODEX_DELIVERY_CONFLICT", sent: false });
  now += 3600001;
  const restarted = new DesktopReplyReceipts({ directory });
  assert.equal(restarted.reserveSend(prepared, context).id, original.id);
  assert.equal(restarted.reserveSend(prepared, context, options).id, newer.id);
  assert.equal(fs.readdirSync(directory).filter(name => name.endsWith(".json")).length, 2);
  restarted.acknowledge(original.id, accepted, context);
  assert.equal(restarted.reserveSend(prepared, context).id, original.id);
  now += 3600001;
  assert.equal(restarted.reserveSend(prepared, context).duplicate, false);
});

it("finds an uncertain Codex send behind multiple pages of newer accepted actions", t => {
  const { store, delivered, context, directory } = fixture(t);
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const prepared = { ...delivered, deliveryStatus: "unconfirmed" };
  const accepted = { ...prepared, deliveryStatus: "accepted" };
  const oldest = store.reserveSend(prepared, context);
  const actions = [];
  for (let i = 0; i < 128; i++) {
    const options = { idempotencyKey: randomUUID() };
    const current = store.reserveSend(prepared, context, options);
    store.acknowledge(current.id, accepted, context);
    actions.push({ id: current.id, options });
  }
  assert.equal(store.reserveSend(prepared, context).id, actions.at(-1).id);
  now += 3600001;
  for (const index of [0, 63, 64, 127]) {
    const reopened = new DesktopReplyReceipts({ directory });
    assert.equal(reopened.reserveSend(prepared, context).id, oldest.id);
    assert.equal(reopened.reserveSend(prepared, context, actions[index].options).id, actions[index].id);
  }
  assert.equal(fs.readdirSync(directory).filter(name => name.endsWith(".json")).length, 129);
  store.acknowledge(oldest.id, accepted, context);
  now += 3600001;
  assert.equal(store.reserveSend(prepared, context).duplicate, false);
});

it("reserves one native send per action before writing and keeps the original observation", t => {
  const { directory, store, delivered, context } = fixture(t);
  const other = new DesktopReplyReceipts({ directory });
  const prepared = { ...delivered, deliveryStatus: "unconfirmed" };
  const first = store.reserveSend(prepared, context);
  assert.equal(first.duplicate, false);
  const retry = { ...prepared, previousTurnId: "later", responseObservation: { ...prepared.responseObservation, previousTurnId: "later" } };
  const repeated = other.reserveSend(retry, context);
  assert.equal(repeated.id, first.id);
  assert.equal(repeated.duplicate, true);
  assert.deepEqual(repeated.delivered, prepared);
  const accepted = { ...prepared, deliveryStatus: "accepted" };
  store.acknowledge(first.id, accepted, context);
  assert.deepEqual(other.reserveSend(retry, context).delivered, accepted);
  assert.equal(fs.readdirSync(directory).filter(name => name.endsWith(".json")).length, 1);
  const independent = other.reserveSend(retry, context, { idempotencyKey: randomUUID() });
  assert.notEqual(independent.id, first.id);
  assert.equal(other.reserveSend(retry, context).id, independent.id);
});

for (const explicit of [true, false]) {
  it(`serializes receipt publication with ${explicit ? "keyed" : "implicit"} retries after an unsent reservation`, t => {
    const { store, delivered, context, directory } = fixture(t);
    const options = explicit ? { idempotencyKey: randomUUID() } : {};
    const prepared = { ...delivered, deliveryStatus: "unconfirmed" };
    const accepted = { ...prepared, deliveryStatus: "accepted" };
    const withdrawn = store.reserveSend(prepared, context, options);
    store.releaseUnsent(withdrawn);
    const current = store.reserveSend(prepared, context, options);
    assert.notEqual(current.id, withdrawn.id);
    const file = store.file(current.id);
    const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
    const peer = new DatabaseSync(path.join(directory, "send-index.db"));
    const rename = fs.renameSync;
    let locked;
    try {
      peer.exec("PRAGMA busy_timeout=0");
      t.mock.method(fs, "renameSync", (from, to) => {
        if (to === file) {
          try {
            peer.exec("BEGIN IMMEDIATE; ROLLBACK");
            locked = false;
          } catch (error) {
            if (error.errcode !== 5) throw error;
            locked = true;
          }
        }
        return rename(from, to);
      });
      store.acknowledge(current.id, accepted, context);
      assert.equal(locked, true);
      peer.exec("BEGIN IMMEDIATE; ROLLBACK");
    } finally {
      peer.close();
    }
    const restarted = new DesktopReplyReceipts({ directory });
    assert.deepEqual(restarted.reserveSend(prepared, context, options), { id: current.id, duplicate: true, delivered: accepted });
  });
}

it("keeps public receipt reads separate from acknowledgement publication", t => {
  const { directory, store, delivered, context } = fixture(t);
  const prepared = { ...delivered, deliveryStatus: "unconfirmed" };
  const { id } = store.reserveSend(prepared, context);
  const file = store.file(id);
  const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
  const peer = new DatabaseSync(path.join(directory, "send-index.db"));
  const open = fs.openSync;
  let checked = false;
  try {
    peer.exec("PRAGMA busy_timeout=0");
    t.mock.method(fs, "openSync", (name, ...args) => {
      if (name === file) {
        checked = true;
        assert.throws(() => peer.exec("BEGIN EXCLUSIVE"), { errcode: 5 });
      }
      return open(name, ...args);
    });
    assert.deepEqual(store.read(id, context), prepared);
    assert.equal(checked, true);
    peer.exec("BEGIN EXCLUSIVE; ROLLBACK");
  } finally {
    peer.close();
  }
});

it("does not replace an indexed receipt without its send index", t => {
  const { directory, store, delivered, context } = fixture(t);
  const prepared = { ...delivered, deliveryStatus: "unconfirmed" };
  const accepted = { ...prepared, deliveryStatus: "accepted" };
  const { id } = store.reserveSend(prepared, context);
  const file = path.join(directory, "send-index.db");
  fs.renameSync(file, file + ".saved");
  assert.throws(() => store.acknowledge(id, accepted, context), { code: "CODEX_DELIVERY_UNAVAILABLE" });
  assert.deepEqual(store.read(id, context), prepared);
  assert.equal(fs.existsSync(file), false);
  fs.renameSync(file + ".saved", file);
  store.acknowledge(id, accepted, context);
  assert.deepEqual(store.reserveSend(prepared, context), { id, delivered: accepted, duplicate: true });
});

it("binds a Codex delivery key to the original prompt, thread, sender and accounts", t => {
  const { directory, store, delivered, context } = fixture(t);
  const options = { idempotencyKey: randomUUID(), name: "Original" };
  const original = store.reserveSend(delivered, context, options);
  const repeat = (d, c, opts) => new DesktopReplyReceipts({ directory }).reserveSend(d, c, opts);
  assert.equal(repeat(delivered, context, { ...options, idempotencyKey: options.idempotencyKey.toUpperCase() }).id, original.id);
  for (const args of [
    [{ ...delivered, threadId: "another" }, context, options],
    [{ ...delivered, responseObservation: { ...delivered.responseObservation, prompt: "another" } }, context, options],
    [delivered, { ...context, accounts: { ...context.accounts, codex: "other" } }, options],
    [delivered, { ...context, caller: { ...context.caller, taskId: "other" } }, options],
    [delivered, context, { ...options, name: "Other name" }],
  ]) assert.throws(() => repeat(...args), { code: "CODEX_DELIVERY_CONFLICT" });
  fs.unlinkSync(path.join(directory, original.id + ".json"));
  assert.throws(() => repeat(delivered, context, options), { code: "CODEX_DELIVERY_UNAVAILABLE" });
});

it("claims a fresh send index atomically and reuses the first concurrent reservation", t => {
  const { directory, store, delivered, context } = fixture(t);
  const options = { idempotencyKey: randomUUID() };
  const open = fs.openSync;
  const stat = fs.lstatSync;
  let first;
  let winner;
  let claims = 0;
  t.mock.method(fs, "lstatSync", (file, ...args) => {
    if (path.basename(file) === "send-index.db") first ??= "stat";
    return stat(file, ...args);
  });
  t.mock.method(fs, "openSync", (file, flags, ...args) => {
    if (path.basename(file) === "send-index.db") {
      first ??= flags;
      if (++claims === 1) winner = new DesktopReplyReceipts({ directory }).reserveSend(delivered, context, options);
    }
    return open(file, flags, ...args);
  });
  const second = store.reserveSend(delivered, context, options);
  assert.equal(first, "wx");
  assert.equal(winner.duplicate, false);
  assert.equal(second.duplicate, true);
  assert.equal(second.id, winner.id);
  assert.equal(store.reserveSend(delivered, context).id, winner.id);
  assert.equal(claims, 2);
});

for (const damage of ["removed", "truncated", "unreadable", "replaced", "missing_table"]) {
  it(`blocks another native send if the original send index was ${damage}`, t => {
    const { directory, store, delivered, context } = fixture(t);
    const file = path.join(directory, "send-index.db");
    const options = { idempotencyKey: randomUUID() };
    const first = store.reserveSend(delivered, context, options);
    const original = fs.readFileSync(file);
    if (damage === "removed") fs.unlinkSync(file);
    if (damage === "truncated") fs.truncateSync(file, 0);
    if (damage === "unreadable") fs.writeFileSync(file, Buffer.alloc(original.length, 1));
    if (damage === "replaced") {
      const other = fixture(t);
      other.store.reserveSend(other.delivered, other.context);
      fs.copyFileSync(path.join(other.directory, "send-index.db"), file);
    }
    if (damage === "missing_table") {
      const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
      const db = new DatabaseSync(file);
      try { db.exec("DROP TABLE sends"); } finally { db.close(); }
    }
    const restarted = new DesktopReplyReceipts({ directory });
    for (const key of [options, {}]) {
      assert.throws(() => restarted.reserveSend(delivered, context, key), { code: "CODEX_DELIVERY_UNAVAILABLE", deliveryState: "unknown" });
      if (damage === "removed") assert.equal(fs.existsSync(file), false);
    }
    assert.deepEqual(restarted.read(first.id, context), delivered);
    assert.equal(fs.readdirSync(directory).filter(name => name.endsWith(".json")).length, 1);
    fs.writeFileSync(file, original, { mode: 0o600 });
    assert.equal(restarted.reserveSend(delivered, context, options).id, first.id);
  });
}

it("rejects an index marker replaced with identical bytes during verification", t => {
  const { store, delivered, context, directory } = fixture(t);
  const first = store.reserveSend(delivered, context);
  const marker = path.join(directory, "send-index.identity");
  const copy = path.join(directory, "replacement");
  fs.copyFileSync(marker, copy);
  const stat = fs.lstatSync;
  let visits = 0;
  const mock = t.mock.method(fs, "lstatSync", (file, ...options) => {
    const info = stat(file, ...options);
    if (path.basename(file) === "send-index.identity" && ++visits === 2) fs.renameSync(copy, marker);
    return info;
  });
  assert.throws(() => store.reserveSend(delivered, context), { code: "CODEX_DELIVERY_UNAVAILABLE", deliveryState: "unknown" });
  mock.mock.restore();
  assert.equal(store.reserveSend(delivered, context).id, first.id);
});

it("releases only the matching unsent action and preserves the preceding and succeeding receipts", t => {
  const { store, delivered, context } = fixture(t);
  const original = store.reserveSend(delivered, context);
  const options = { idempotencyKey: randomUUID() };
  const failed = store.reserveSend(delivered, context, options);
  store.releaseUnsent(failed);
  assert.equal(store.reserveSend(delivered, context).id, original.id);
  const retry = store.reserveSend(delivered, context, options);
  assert.equal(retry.duplicate, false);
  store.releaseUnsent(failed);
  assert.equal(store.reserveSend(delivered, context, options).id, retry.id);
  assert.equal(store.reserveSend(delivered, context).id, retry.id);
  const later = store.reserveSend(delivered, context, { idempotencyKey: randomUUID() });
  store.releaseUnsent(retry);
  assert.equal(store.reserveSend(delivered, context).id, later.id);
  store.releaseUnsent(later);
  assert.equal(store.reserveSend(delivered, context).id, original.id);
});

it("removes receipts after 30 days and abandoned partial files after a day", (t) => {
  const f = fixture(t);
  const old = f.store.create(f.delivered, f.context);
  const recent = f.store.create(f.delivered, f.context);
  const partial = path.join(f.directory, `${recent}.json.pending`);
  const unrelated = path.join(f.directory, "notes.txt");
  for (const file of [partial, unrelated]) fs.writeFileSync(file, "");
  const month = new Date(Date.now() - 31 * 24 * 3600 * 1000);
  for (const file of [path.join(f.directory, `${old}.json`), partial, unrelated]) fs.utimesSync(file, month, month);
  const id = new DesktopReplyReceipts({ directory: f.directory }).create(f.delivered, f.context);
  assert.deepEqual(fs.readdirSync(f.directory).sort(), [`${recent}.json`, `${id}.json`, "notes.txt"].sort());
});

it("preserves accepted delivery across restart without changing its observation binding", (t) => {
  const f = fixture(t);
  const prepared = { ...f.delivered, deliveryStatus: "unconfirmed" };
  const id = f.store.create(prepared, f.context);
  const accepted = { ...prepared, deliveryStatus: "accepted" };
  f.store.acknowledge(id, { ...accepted, name: undefined }, f.context);
  const restarted = new DesktopReplyReceipts({ directory: f.directory });
  assert.deepEqual(restarted.read(id, f.context), accepted);
  restarted.acknowledge(id, accepted, f.context);
  assert.deepEqual(restarted.read(id, f.context), accepted);
  assert.throws(() => restarted.acknowledge(id, prepared, f.context), /does not match/);
  assert.deepEqual(fs.readdirSync(f.directory), [`${id}.json`]);
});

it("refuses acknowledgement from another owner or for changed dispatch bindings", (t) => {
  const f = fixture(t);
  const prepared = { ...f.delivered, deliveryStatus: "unconfirmed" };
  const id = f.store.create(prepared, f.context);
  const accepted = { ...prepared, deliveryStatus: "accepted" };
  for (const [group, key] of [["caller", "sessionId"], ["caller", "taskId"], ["accounts", "claude"], ["accounts", "codex"]]) {
    const other = structuredClone(f.context);
    other[group][key] = "different";
    assert.throws(() => f.store.acknowledge(id, accepted, other), group === "accounts" ? { code: "REPLY_ACCOUNT_CHANGED" } : /another sender or account/);
  }
  for (const mutation of [
    { ...accepted, threadId: "other-target" },
    { ...accepted, cwd: path.dirname(f.directory) },
    { ...accepted, previousTurnId: "other-turn" },
    { ...accepted, responseObservation: { ...accepted.responseObservation, prompt: "other prompt" } },
  ]) assert.throws(() => f.store.acknowledge(id, mutation, f.context), /does not match/);
  assert.deepEqual(f.store.read(id, f.context), prepared);
});

it("refuses another sender, task or account even with the receipt identifier", (t) => {
  const f = fixture(t);
  const id = f.store.create(f.delivered, f.context);
  for (const [group, key] of [["caller", "sessionId"], ["caller", "taskId"], ["accounts", "claude"], ["accounts", "codex"]]) {
    const other = structuredClone(f.context);
    other[group][key] = "different";
    assert.throws(() => f.store.read(id, other), group === "accounts"
      ? { code: "REPLY_ACCOUNT_CHANGED", message: new RegExp(`The ${key === "codex" ? "Codex" : "Claude"} account changed.*threadId target`) }
      : /another sender or account/);
    other.caller.taskId = "different";
    assert.throws(() => f.store.read(id, other), (error) => !error.code && !error.message.includes("target"));
  }
});

it("rejects path traversal, oversized data, corrupt bindings and linked receipts", (t) => {
  const f = fixture(t);
  assert.throws(() => f.store.read("../secrets", f.context), /Invalid reply deliveryId/);
  assert.throws(() => f.store.create({ ...f.delivered, padding: "x".repeat(256 * 1024) }, f.context), /receipt limit/);
  const id = f.store.create(f.delivered, f.context);
  const file = path.join(f.directory, `${id}.json`);
  const receipt = JSON.parse(fs.readFileSync(file));
  receipt.delivered.threadId = "another-target";
  fs.writeFileSync(file, JSON.stringify(receipt));
  assert.throws(() => f.store.read(id, f.context), /Invalid reply observation binding/);
  fs.linkSync(file, path.join(f.directory, "linked.json"));
  assert.throws(() => f.store.read(id, f.context), /Unsafe reply receipt/);
});

it("rejects replacement of a pinned receipt directory", (t) => {
  const f = fixture(t);
  const directory = path.join(f.directory, "store");
  const store = new DesktopReplyReceipts({ directory });
  const id = store.create(f.delivered, f.context);
  fs.renameSync(directory, path.join(f.directory, "original"));
  fs.mkdirSync(directory);
  fs.copyFileSync(path.join(f.directory, "original", `${id}.json`), path.join(directory, `${id}.json`));
  assert.throws(() => store.read(id, f.context), /directory changed/);
});

it("rejects a receipt directory whose identity differs only below Number precision", (t) => {
  const f = fixture(t);
  const directory = path.join(f.directory, "store");
  const store = new DesktopReplyReceipts({ directory });
  const original = fs.lstatSync;
  const base = 2n ** 60n;
  let offset = 0n;
  t.mock.method(fs, "lstatSync", (target, options) => {
    const status = original(target, options);
    if (path.resolve(target) !== directory || !options?.bigint) return status;
    return new Proxy(status, { get: (value, key) => key === "ino" ? base + offset : Reflect.get(value, key) });
  });
  const id = store.create(f.delivered, f.context);
  assert.deepEqual(store.read(id, f.context), f.delivered);
  offset = 1n;
  assert.equal(Number(base), Number(base + offset));
  assert.throws(() => store.read(id, f.context), /directory changed/);
});

it("rejects same-inode receipt changes between inspection and opening", (t) => {
  const f = fixture(t);
  const id = f.store.create(f.delivered, f.context);
  const file = f.store.file(id);
  const original = fs.openSync;
  let changed = false;
  fs.openSync = (candidate, ...options) => {
    if (candidate === file && !changed) { changed = true; fs.appendFileSync(file, " "); }
    return original(candidate, ...options);
  };
  try { assert.throws(() => f.store.read(id, f.context), /changed while opening/); }
  finally { fs.openSync = original; }
});

it("rejects a valid receipt path replaced while its descriptor is read", (t) => {
  const f = fixture(t);
  const id = f.store.create(f.delivered, f.context);
  const file = path.join(f.directory, `${id}.json`);
  const original = fs.readSync;
  let swapped = false;
  fs.readSync = (...options) => {
    const count = original(...options);
    if (!swapped) {
      swapped = true;
      fs.renameSync(file, `${file}.saved`);
      fs.copyFileSync(`${file}.saved`, file);
    }
    return count;
  };
  try { assert.throws(() => f.store.read(id, f.context), /changed while reading/); }
  finally { fs.readSync = original; }
});
