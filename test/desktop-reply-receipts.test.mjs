import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { it } from "node:test";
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

it("preserves the exact response binding across a fresh store instance", (t) => {
  const f = fixture(t);
  const id = f.store.create(f.delivered, f.context);
  assert.deepEqual(new DesktopReplyReceipts({ directory: f.directory }).read(id, f.context), f.delivered);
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
