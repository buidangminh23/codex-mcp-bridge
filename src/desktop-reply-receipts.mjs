import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { creationRequestHash, creationIdValid } from "./native-creation-receipts.mjs";
import { codexHome } from "./platform.mjs";
import { desktopDirectory } from "./desktop-workspace.mjs";
import { fileIdentity, lstatWithDeviceSync, sameFileIdentity } from "./file-identity.mjs";
import { replaceFileSync } from "./file-replace.mjs";
import { readRegularConfigFile } from "./project-policy.mjs";

const ID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const LIMIT = 256 * 1024;
const SQLITE_BUSY = 5;
const RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const PENDING_RETENTION_MS = 24 * 60 * 60 * 1000;
const PRUNE_INTERVAL_MS = 60 * 60 * 1000;
const IDENTICAL_SEND_MS = 60 * 60 * 1000;
const digest = fields => createHash("sha256").update(JSON.stringify(fields)).digest("hex");
const unavailable = () => Object.assign(new Error("The original Codex delivery could not be verified. Inspect the existing task and do not resend."), { code: "CODEX_DELIVERY_UNAVAILABLE", deliveryState: "unknown" });
export { unavailable as unavailableDelivery };
const conflict = () => Object.assign(new Error("This delivery key is already bound to a different Codex action. Keep the original sender, accounts, destination, prompt and options."), { code: "CODEX_DELIVERY_CONFLICT", sent: false });
const sameFile = (left, right) => ["dev", "ino", "size", "mode", "uid", "nlink", "mtimeNs", "ctimeNs"].every(field => left[field] === right[field]);

function owner(context) {
  const { sessionId, taskId } = context?.caller ?? {};
  const { claude, codex } = context?.accounts ?? {};
  if (![sessionId, taskId, claude, codex].every((v) => typeof v === "string" && v.length)) {
    throw new Error("Reply continuation requires a verified sender and both accounts");
  }
  return { sessionId, taskId, claude, codex };
}

function sendIdentity(context, threadId, prompt, { idempotencyKey, name, model, effort } = {}) {
  const { taskId, claude, codex } = owner(context);
  if (typeof prompt !== "string" || !threadId) throw new Error("Missing Codex send identity");
  const implicit = digest(["prompt", taskId, threadId, prompt]);
  const key = idempotencyKey ? digest(["uuid", idempotencyKey.toLowerCase()]) : null;
  return { threadId, prompt, implicit, key, bind: cwd => digest([implicit, claude, codex, cwd, name, model, effort]) };
}

function* sendCandidates(db, key, implicit) {
  if (key) {
    const match = db.prepare("SELECT id, binding, at FROM sends WHERE explicit = ?").get(key);
    if (match) yield match;
    return;
  }
  const limit = 64;
  const newest = db.prepare("SELECT rowid AS seq, id, binding, at FROM sends WHERE implicit = ? ORDER BY rowid DESC LIMIT ?");
  let rows = newest.all(implicit, limit);
  yield* rows;
  if (rows.length < limit) return;
  const older = db.prepare("SELECT rowid AS seq, id, binding, at FROM sends WHERE implicit = ? AND rowid < ? ORDER BY rowid DESC LIMIT ?");
  while (rows.length === limit) {
    const before = rows.at(-1).seq;
    if (!Number.isSafeInteger(before)) throw unavailable();
    rows = older.all(implicit, before, limit);
    yield* rows;
  }
}

function openSendIndex(file, readOnly = false) {
  for (const candidate of [file, file + "-journal", file + "-wal", file + "-shm"]) {
    const info = fs.lstatSync(candidate, { throwIfNoEntry: false });
    if (!info && candidate !== file) continue;
    if (!info?.isFile() || info.isSymbolicLink() || info.nlink !== 1 || process.platform !== "win32" && (info.uid !== process.getuid() || info.mode & 0o077)) throw unavailable();
  }
  const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
  return new DatabaseSync(file, { readOnly });
}

function lockReceiptRead(directory) {
  const file = path.join(directory, "send-index.db");
  let db;
  try {
    if (!fs.lstatSync(file, { throwIfNoEntry: false })) return;
    db = openSendIndex(file, true);
    db.exec("PRAGMA busy_timeout=2000; BEGIN; SELECT 1 FROM sqlite_master LIMIT 1");
    return db;
  } catch {
    db?.close();
  }
}

function verifySendIndex(db, marker, readOnly = false) {
  const hasTable = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?");
  if (!hasTable.get("sends")) {
    if (readOnly || fs.lstatSync(marker, { throwIfNoEntry: false }) || hasTable.get("send_store")) throw unavailable();
    db.exec(`CREATE TABLE sends (id TEXT PRIMARY KEY, explicit TEXT UNIQUE, implicit TEXT NOT NULL, binding TEXT NOT NULL, at INTEGER NOT NULL);
      CREATE INDEX same_prompt ON sends(implicit);
      CREATE INDEX send_expiry ON sends(at);
      CREATE TABLE send_store (slot INTEGER PRIMARY KEY CHECK(slot = 1), identity TEXT NOT NULL);`);
    db.prepare("INSERT INTO send_store VALUES (1, ?)").run(randomUUID());
    db.exec("COMMIT; BEGIN IMMEDIATE");
  }
  if (!hasTable.get("send_store")) throw unavailable();
  const identity = db.prepare("SELECT identity FROM send_store WHERE slot = 1").get()?.identity;
  if (typeof identity !== "string" || !ID.test(identity)) throw unavailable();
  const info = lstatWithDeviceSync(marker, { bigint: true, throwIfNoEntry: false });
  if (info) {
    if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1n || info.size !== BigInt(identity.length) ||
        process.platform !== "win32" && (info.uid !== BigInt(process.getuid()) || info.mode & 0o077n)) throw unavailable();
    const stored = readRegularConfigFile(marker, { maxBytes: identity.length });
    if (stored !== identity || !sameFile(info, lstatWithDeviceSync(marker, { bigint: true }))) throw unavailable();
    return;
  }
  if (readOnly) throw unavailable();
  const temporary = `${marker}.${randomUUID()}.pending`;
  try {
    fs.writeFileSync(temporary, identity, { flag: "wx", mode: 0o600, flush: true });
    replaceFileSync(temporary, marker);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

// These are observation bindings, never permission grants. Every continuation
// still passes the normal live sender, account, workspace and rollout checks.
export class DesktopReplyReceipts {
  #boundary;
  #prunedAt = 0;
  constructor({ directory = path.join(desktopDirectory(codexHome()), "bridge-reply-receipts") } = {}) {
    this.directory = desktopDirectory(directory);
  }

  #receiptDirectory({ create = false, optional = false } = {}) {
    if (create) fs.mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    const info = fs.lstatSync(this.directory, { bigint: true, throwIfNoEntry: !optional || Boolean(this.#boundary) });
    if (!info) return null;
    if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("Unsafe reply receipt directory");
    const canonical = fs.realpathSync.native(this.directory);
    if (this.#boundary && (this.#boundary.path !== canonical || !sameFileIdentity(this.#boundary, fileIdentity(info)))) throw new Error("Reply receipt directory changed");
    this.#boundary ??= { path: canonical, ...fileIdentity(info) };
    return canonical;
  }

  file(id, create = false) {
    if (typeof id !== "string" || !ID.test(id)) throw new Error("Invalid reply deliveryId");
    return path.join(this.#receiptDirectory({ create }), `${id}.json`);
  }

  create(delivered, context) {
    const id = randomUUID();
    const receipt = { version: 1, deliveryId: id, owner: owner(context), delivered };
    const bytes = Buffer.from(JSON.stringify(receipt));
    if (bytes.length > LIMIT) throw new Error("Reply observation binding exceeds the receipt limit; inspect the accepted task without resending");
    const file = this.file(id, true);
    // Publish only a complete, durable receipt. The unpredictable identifier is
    // returned after rename; a crash cannot expose a partially written binding.
    const temporary = `${file}.pending`;
    const fd = fs.openSync(temporary, "wx", 0o600);
    try {
      try { fs.writeFileSync(fd, bytes); fs.fsyncSync(fd); }
      finally { fs.closeSync(fd); }
      replaceFileSync(temporary, file);
    } catch (error) {
      fs.rmSync(temporary, { force: true });
      throw error;
    }
    this.prune();
    return id;
  }

  #withSendIndex(callback, lookup) {
    try { return this.#transactSendIndex(callback, { lookup }); }
    catch (error) {
      if (error?.code === "CODEX_DELIVERY_CONFLICT" || error?.code === "CODEX_DELIVERY_UNAVAILABLE") throw error;
      throw unavailable();
    }
  }

  #transactSendIndex(callback, { receiptId, lookup } = {}) {
    const directory = path.dirname(this.file(receiptId ?? randomUUID(), receiptId === undefined));
    const file = path.join(directory, "send-index.db");
    const marker = path.join(directory, "send-index.identity");
    if (!fs.lstatSync(marker, { throwIfNoEntry: false })) {
      if (receiptId === undefined) {
        try { fs.closeSync(fs.openSync(file, "wx", 0o600)); }
        catch (error) { if (error.code !== "EEXIST") throw error; }
      } else if (!fs.lstatSync(file, { throwIfNoEntry: false })) {
        return callback();
      }
    }
    const db = openSendIndex(file);
    try {
      try {
        db.exec("PRAGMA busy_timeout=2000; PRAGMA synchronous=FULL");
        db.exec(receiptId === undefined ? "BEGIN IMMEDIATE" : "BEGIN EXCLUSIVE");
      } catch (error) {
        if (!lookup || error?.code !== "ERR_SQLITE_ERROR" || error.errcode !== SQLITE_BUSY) throw error;
        db.exec("BEGIN IMMEDIATE");
        verifySendIndex(db, marker, true);
        const previous = lookup(db, Date.now());
        if (!previous) throw unavailable();
        return previous;
      }
      verifySendIndex(db, marker);
      const now = Date.now();
      db.prepare("DELETE FROM sends WHERE at < ?").run(now - RETENTION_MS);
      const result = callback(db, now);
      db.exec("COMMIT");
      return result;
    } finally {
      db.close();
    }
  }

  #existingSend(db, now, context, identity, cwd, binding = cwd && identity.bind(cwd)) {
    const { key, implicit, threadId, prompt, bind } = identity;
    for (const previous of sendCandidates(db, key, implicit)) {
      if (previous.at < now - RETENTION_MS) continue;
      const cached = binding ? null : this.#readReceipt(previous.id, context);
      const matches = previous.binding === (binding ?? bind(cached.delivered.cwd));
      if (key && !matches) throw conflict();
      const { delivered: original, acceptedAt } = cached ?? this.#readReceipt(previous.id, context);
      if (original.threadId !== threadId || (cwd && original.cwd !== cwd) || original.responseObservation?.prompt !== prompt) throw unavailable();
      if (!key && original.deliveryStatus === "accepted" && Number.isSafeInteger(acceptedAt) &&
          now - Math.max(previous.at, acceptedAt) >= IDENTICAL_SEND_MS) continue;
      if (!matches) throw conflict();
      return { id: previous.id, delivered: original, duplicate: true };
    }
    return null;
  }

  findSend({ threadId, prompt, cwd }, context, options) {
    try {
      const identity = sendIdentity(context, threadId, prompt, options);
      const directory = this.#receiptDirectory({ optional: true });
      if (!directory) return null;
      const file = path.join(directory, "send-index.db");
      const marker = path.join(directory, "send-index.identity");
      if (!fs.lstatSync(file, { throwIfNoEntry: false }) && !fs.lstatSync(marker, { throwIfNoEntry: false })) return null;
      const db = openSendIndex(file, true);
      try {
        db.exec("PRAGMA busy_timeout=2000; BEGIN");
        verifySendIndex(db, marker, true);
        return this.#existingSend(db, Date.now(), context, identity, cwd);
      } finally {
        db.close();
      }
    } catch (error) {
      if (error?.code === "CODEX_DELIVERY_CONFLICT") throw error;
      throw unavailable();
    }
  }

  async findCreation(tasks, context, { cwd, prompt, name, model, effort, requestId, deliveryId }) {
    const key = deliveryId ? this.read(deliveryId, context).creationObservation?.receiptKey : tasks.key({ cwd, prompt, name, requestId }).key;
    if (!key) throw unavailable();
    const record = await tasks.read(key);
    if (!record || record.state === "not_sent") {
      if (deliveryId) throw unavailable();
      return null;
    }
    if (!record.deliveryId || (deliveryId && deliveryId !== record.deliveryId)) throw unavailable();
    const original = this.read(record.deliveryId, context);
    const binding = original.creationObservation;
    if (!binding || binding.receiptKey !== key || record.cwd !== original.cwd ||
        record.accountContext?.codex !== context.accounts.codex || record.accountContext?.claude !== context.accounts.claude ||
        record.projectId !== binding.args.target?.projectId || record.promptHash !== tasks.key({ cwd: original.cwd, prompt: binding.args.prompt }).promptHash) {
      throw unavailable();
    }
    if (!deliveryId && (cwd !== original.cwd || prompt !== binding.args.prompt ||
        (name?.normalize("NFC").trim().replace(/\s+/g, " ") || undefined) !== record.name ||
        (model || undefined) !== binding.args.model || (effort || undefined) !== binding.args.thinking)) throw conflict();
    const known = record.state === "known";
    return { id: record.deliveryId, requestId: record.requestId, delivered: {
      cwd: original.cwd, threadId: known ? record.threadId : null, deliveryStatus: known ? "accepted" : "unconfirmed",
    } };
  }

  reserveSend(delivered, context, options) {
    const identity = sendIdentity(context, delivered.threadId, delivered.responseObservation?.prompt, options);
    const { key, implicit } = identity;
    const binding = identity.bind(delivered.cwd);
    const lookup = (db, now) => this.#existingSend(db, now, context, identity, delivered.cwd, binding);
    return this.#withSendIndex((db, now) => {
      const previous = lookup(db, now);
      if (previous) return previous;
      const id = this.create(delivered, context);
      db.prepare("INSERT INTO sends(id, explicit, implicit, binding, at) VALUES (?, ?, ?, ?, ?)").run(id, key, implicit, binding, now);
      return { id, duplicate: false };
    }, lookup);
  }

  releaseUnsent(reservation) {
    if (reservation && !reservation.duplicate) {
      this.#withSendIndex(db => db.prepare("DELETE FROM sends WHERE id = ?").run(reservation.id));
    }
  }

  prune(now = Date.now()) {
    if (now - this.#prunedAt < PRUNE_INTERVAL_MS) return;
    this.#prunedAt = now;
    let names;
    try { names = fs.readdirSync(this.directory); } catch { return; }
    for (const name of names) {
      const pending = name.endsWith(".pending");
      if (!pending && !(name.endsWith(".json") && ID.test(name.slice(0, -5)))) continue;
      const file = path.join(this.directory, name);
      try {
        const info = fs.lstatSync(file);
        if (info.isFile() && now - info.mtimeMs > (pending ? PENDING_RETENTION_MS : RETENTION_MS)) fs.unlinkSync(file);
      } catch {}
    }
  }

  acknowledge(id, delivered, context) {
    return this.#transactSendIndex(() => this.#publishAcknowledgement(id, delivered, context), { receiptId: id });
  }

  #publishAcknowledgement(id, delivered, context) {
    const previous = this.#readReceipt(id, context).delivered;
    const acknowledgement = JSON.parse(JSON.stringify(delivered));
    if (acknowledgement.deliveryStatus !== "accepted" || previous.creationObservation ||
        !["unconfirmed", "accepted"].includes(previous.deliveryStatus) ||
        !isDeepStrictEqual({ ...acknowledgement, deliveryStatus: previous.deliveryStatus }, previous)) {
      throw new Error("Delivery acknowledgement does not match the original reply binding");
    }
    if (previous.deliveryStatus === "accepted") return;
    const file = this.file(id);
    const bytes = Buffer.from(JSON.stringify({ version: 1, deliveryId: id, owner: owner(context), delivered: acknowledgement, acceptedAt: Date.now() }));
    if (bytes.length > LIMIT) throw new Error("Reply observation binding exceeds the receipt limit");
    const temporary = `${file}.${randomUUID()}.pending`;
    const fd = fs.openSync(temporary, "wx", 0o600);
    try {
      try { fs.writeFileSync(fd, bytes); fs.fsyncSync(fd); }
      finally { fs.closeSync(fd); }
      if (!isDeepStrictEqual(this.#readReceipt(id, context).delivered, previous) || this.file(id) !== file) {
        throw new Error("Reply receipt changed before acknowledgement");
      }
      replaceFileSync(temporary, file);
    } finally {
      try { fs.unlinkSync(temporary); }
      catch (error) { if (error.code !== "ENOENT") throw error; }
    }
  }

  read(id, context) {
    const lock = lockReceiptRead(path.dirname(this.file(id)));
    try { return this.#readReceipt(id, context).delivered; }
    finally { lock?.close(); }
  }

  #readReceipt(id, context) {
    const file = this.file(id);
    const before = lstatWithDeviceSync(file, { bigint: true });
    if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1n || before.size > BigInt(LIMIT)) throw new Error("Unsafe reply receipt");
    const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
    try {
      const opened = fs.fstatSync(fd, { bigint: true });
      if (!opened.isFile() || !sameFile(before, opened)) throw new Error("Reply receipt changed while opening");
      const buffer = Buffer.alloc(LIMIT + 1);
      let length = 0;
      for (;;) {
        const count = fs.readSync(fd, buffer, length, buffer.length - length, length);
        if (!count) break;
        length += count;
        if (length > LIMIT) throw new Error("Reply receipt exceeds its read limit");
      }
      const after = fs.fstatSync(fd, { bigint: true });
      const current = lstatWithDeviceSync(this.file(id), { bigint: true });
      if (current.isSymbolicLink() || !sameFile(opened, after) || !sameFile(after, current) || BigInt(length) !== opened.size) throw new Error("Reply receipt changed while reading");
      const receipt = JSON.parse(buffer.subarray(0, length).toString("utf8"));
      const expected = owner(context);
      const changed = Object.keys(expected).filter((key) => expected[key] !== receipt.owner?.[key]);
      if (receipt.version !== 1 || receipt.deliveryId !== id || changed.length) {
        if (receipt.version === 1 && receipt.deliveryId === id && changed.length && changed.every((key) => key === "claude" || key === "codex")) {
          const threadId = receipt.delivered?.threadId;
          throw Object.assign(new Error(`The ${changed.map((key) => ({ claude: "Claude", codex: "Codex" })[key]).join(" and ")} account changed after this message was sent, so this receipt cannot be read from the current account. Switch back to the account that sent it${typeof threadId === "string" ? `, or inspect the task with read_codex_thread (threadId ${threadId})` : ""}`), { code: "REPLY_ACCOUNT_CHANGED" });
        }
        throw new Error("Reply receipt belongs to another sender or account");
      }
      const d = receipt.delivered;
      if (d?.creationObservation) {
        const c = d.creationObservation;
        if (d.threadId !== null || d.previousTurnId !== null || !path.isAbsolute(d.cwd ?? "") ||
            !creationIdValid(c.receiptId) || !/^[a-f0-9]{64}$/.test(c.receiptKey) || creationRequestHash(c.args) !== c.requestHash ||
            c.accountContext?.claude !== expected.claude || c.accountContext?.codex !== expected.codex) throw new Error("Invalid creation observation binding");
        return receipt;
      }
      if (!d || typeof d.threadId !== "string" || !path.isAbsolute(d.cwd ?? "") ||
          !d.responseObservation || d.responseObservation.threadId !== d.threadId ||
          d.responseObservation.expectedCwd !== d.cwd || d.previousTurnId !== d.responseObservation.previousTurnId ||
          d.responseObservation.accountContext?.claude !== expected.claude || d.responseObservation.accountContext?.codex !== expected.codex) throw new Error("Invalid reply observation binding");
      return receipt;
    } finally { fs.closeSync(fd); }
  }
}
