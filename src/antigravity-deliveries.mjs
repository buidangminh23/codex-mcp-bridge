import { lstatWithDeviceSync } from "./file-identity.mjs";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { ensureBridgeDirectory } from "./antigravity-ipc.mjs";
import { bridgeDiagnostic, preflightFailure } from "./recipient-preflight.mjs";
import { replaceFileSync } from "./file-replace.mjs";
import { acquireFileLock } from "./file-lock.mjs";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const DELIVERY_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const DELIVERY_TMP_RETENTION_MS = 24 * 60 * 60 * 1000;
const DELIVERY_PRUNE_INTERVAL_MS = 60 * 60 * 1000;
const MAX_DELIVERY_BYTES = 8 * 1024 * 1024;
export const MAX_QUEUED_TURNS = 8;
const PRESERVED_STATUSES = new Set(["accepted", "sent_unconfirmed", "held", "refused", "denied", "expired", "dropped", "interrupted", "reply_received"]);
const TERMINAL_FAILURE_STATUSES = new Set(["denied", "expired", "dropped", "interrupted"]);
const TERMINAL_PRUNABLE = new Set(["reply_received", "completed", "failed", "refused", "held", "denied", "expired", "dropped", "interrupted"]);

const MAX_TOMBSTONE_BYTES = 64 * 1024;
const TOMBSTONES_DIR = "tombstones";
const LEGACY_TOMBSTONES_DIR = "pruned";
const MAX_LEGACY_INDEX_BYTES = 16 * 1024 * 1024;
const DIGEST = /^[a-f0-9]{64}$/;

function normalizeRequestId(requestId) {
  if (typeof requestId !== "string" || !UUID.test(requestId)) throw new Error("requestId must be a UUID");
  return requestId.toLowerCase();
}

function receiptEntries(directory) {
  const stat = fs.lstatSync(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("Invalid delivery directory");
  return fs.readdirSync(directory, { withFileTypes: true });
}

function receiptIndex(entries) {
  const names = new Map();
  for (const entry of entries) {
    if (entry.name.slice(-5).toLowerCase() !== ".json") continue;
    const id = entry.name.slice(0, -5);
    if (!UUID.test(id)) continue;
    const key = id.toLowerCase();
    names.set(key, names.has(key) || !entry.isFile() ? null : entry.name);
  }
  return names;
}

function indexedReceiptFile(directory, id, names) {
  const filename = names.get(id);
  if (filename === null) throw new Error("Invalid or ambiguous delivery record");
  return path.join(directory, filename ?? `${id}.json`);
}

export function antigravityReceiptFile(directory, requestId) {
  return indexedReceiptFile(directory, normalizeRequestId(requestId), receiptIndex(receiptEntries(directory)));
}

function sameReceiptFile(stat, opened) {
  return opened.isFile() && opened.nlink === 1n && opened.dev === stat.dev && opened.ino === stat.ino
    && opened.size === stat.size && opened.mtimeNs === stat.mtimeNs && opened.ctimeNs === stat.ctimeNs;
}

class ReceiptReadError extends Error {
  code = "ANTIGRAVITY_RECEIPT_INVALID";
  phase = "receipt";
  deliveryState = "unknown";
  retrySafe = false;
}

async function recoveredReceipt(record, recheck) {
  try { await recheck?.(); }
  catch (cause) {
    throw Object.assign(new Error("The original receipt owner could not be verified after waiting for the record.", { cause }), {
      code: cause?.code ?? "ANTIGRAVITY_RECEIPT_OWNER_MISMATCH", phase: "receipt", deliveryState: "unknown", retrySafe: false,
    });
  }
  return record;
}

function readDeliveryFile(file, maxBytes) {
  const descriptor = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
  let record, stat;
  try {
    stat = lstatWithDeviceSync(file, { bigint: true });
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1n || stat.size > BigInt(maxBytes)) throw new Error("Invalid delivery record");
    const opened = fs.fstatSync(descriptor, { bigint: true });
    if (!sameReceiptFile(stat, opened)) throw new ReceiptReadError("Delivery record changed before reading");
    const buffer = Buffer.alloc(Number(opened.size) + 1);
    let bytes = 0;
    while (bytes < buffer.length) {
      const count = fs.readSync(descriptor, buffer, bytes, buffer.length - bytes, bytes);
      if (!count) break;
      bytes += count;
    }
    const after = fs.fstatSync(descriptor, { bigint: true });
    if (bytes !== Number(opened.size) || !sameReceiptFile(opened, after)) throw new ReceiptReadError("Delivery record changed while reading");
    record = JSON.parse(buffer.subarray(0, bytes).toString("utf8"));
  } finally { fs.closeSync(descriptor); }
  return { record, stat };
}

function readReceipt(file, normalized) {
  let record, stat;
  try { ({ record, stat } = readDeliveryFile(file, MAX_DELIVERY_BYTES)); }
  catch (error) {
    if (!(error instanceof SyntaxError) && error.code !== "ENOENT") throw error;
    throw new ReceiptReadError("Delivery record is incomplete or unavailable. Inspect the original requestId and do not resend.");
  }
  if (typeof record?.requestId !== "string" || record.requestId.toLowerCase() !== normalized) throw new Error("Delivery identity mismatch");
  record.requestId = normalized;
  return { record: restoreReply(record), stat };
}

function optionalStat(file) {
  try { return fs.lstatSync(file); }
  catch (error) { if (error.code === "ENOENT") return null; throw error; }
}

function tombstoneRecord(record, prunedAt) {
  const { requestId, digest, status, surface, cwd, sender } = record;
  const accountContext = record.result?.accountContext;
  const taskId = record.taskId ?? record.result?.taskId;
  return {
    requestId, digest, status, surface, cwd,
    sender: {
      provider: sender?.provider, id: sender?.id,
      ...(sender?.cwd !== undefined ? { cwd: sender.cwd } : {}),
      ...(sender?.accountFingerprint !== undefined ? { accountFingerprint: sender.accountFingerprint } : {}),
    },
    ...Object.fromEntries(["operation", "baseDigest", "account", "accountFingerprint", "conversationId", "createdAt", "model", "effort", "title"]
      .filter((key) => record[key] !== undefined).map((key) => [key, record[key]])),
    ...(taskId !== undefined ? { taskId } : {}),
    ...(record.diagnostic?.deliveryState === "not_sent" ? { diagnostic: { deliveryState: "not_sent" } } : {}),
    ...(accountContext ? { result: { accountContext } } : {}),
    pruned: true, ...(prunedAt !== undefined ? { prunedAt } : {}),
  };
}

function validateTombstone(record, id) {
  const text = (value) => typeof value === "string" && value.length > 0;
  const context = record?.result?.accountContext;
  if (record?.requestId !== id || record.pruned !== true
      || record.prunedAt !== undefined && (!text(record.prunedAt) || !Number.isFinite(Date.parse(record.prunedAt)))
      || !TERMINAL_PRUNABLE.has(record.status) || !text(record.digest) || !DIGEST.test(record.digest)
      || record.baseDigest !== undefined && (!text(record.baseDigest) || !DIGEST.test(record.baseDigest))
      || !["cli", "desktop", "codex", "claude"].includes(record.surface) || !text(record.cwd)
      || !text(record.sender?.provider) || !text(record.sender.id)
      || record.conversationId != null && (!text(record.conversationId) || !UUID.test(record.conversationId))
      || [record.operation, record.taskId, record.createdAt, record.account, record.accountFingerprint, record.sender.cwd, record.sender.accountFingerprint,
        record.model, record.effort, record.title]
        .some((value) => value !== undefined && !text(value))
      || context !== undefined && (!context || typeof context !== "object" || Array.isArray(context)
        || Object.entries(context).some(([provider, fingerprint]) => !["codex", "claude"].includes(provider) || !text(fingerprint)))
      || !isDeepStrictEqual(record, tombstoneRecord(record, record.prunedAt))
      || Buffer.byteLength(JSON.stringify(record)) > MAX_TOMBSTONE_BYTES) throw new Error("Invalid pruned delivery record");
  return record;
}

function readLegacyIndex(directory) {
  const legacy = path.join(directory, "pruned-index.json");
  if (!optionalStat(legacy)) return null;
  const { record: index, stat } = readDeliveryFile(legacy, MAX_LEGACY_INDEX_BYTES);
  if (!index || typeof index !== "object" || Array.isArray(index)) throw new Error("Invalid legacy pruned delivery index");
  const entries = new Map();
  for (const [key, record] of Object.entries(index)) {
    const id = normalizeRequestId(key);
    if (entries.has(id) || normalizeRequestId(record?.requestId) !== id) throw new Error("Invalid legacy pruned delivery index");
    entries.set(id, validateTombstone({ ...record, requestId: id }, id));
  }
  return { legacy, stat, entries };
}

function readArchivedReceipt(directory, id) {
  if (!optionalStat(directory)) return null;
  ensureBridgeDirectory(directory);
  const file = path.join(directory, `${id}.json`);
  if (!optionalStat(file)) return null;
  const { record } = readDeliveryFile(file, MAX_TOMBSTONE_BYTES);
  if (normalizeRequestId(record?.requestId) !== id) throw new Error("Invalid delivery tombstone identity");
  return validateTombstone({ ...record, requestId: id }, id);
}

function sameTombstone(left, right) {
  return isDeepStrictEqual({ ...left, prunedAt: undefined }, { ...right, prunedAt: undefined });
}

function readTombstone(directory, id) {
  try {
    const indexed = readLegacyIndex(directory)?.entries.get(id);
    const previous = readArchivedReceipt(path.join(directory, LEGACY_TOMBSTONES_DIR), id);
    const current = readArchivedReceipt(path.join(directory, TOMBSTONES_DIR), id);
    const saved = current ?? previous ?? indexed ?? null;
    if (indexed && !sameTombstone(indexed, saved) || previous && !sameTombstone(previous, saved)) throw new Error("Conflicting delivery tombstones");
    return saved;
  } catch (cause) {
    throw Object.assign(new Error("Delivery tombstone is invalid or unavailable. Inspect the original requestId and do not resend.", { cause }), {
      code: "ANTIGRAVITY_TOMBSTONE_INVALID", phase: "receipt", deliveryState: "unknown",
    });
  }
}

function publishTombstone(directory, record) {
  const id = record.requestId;
  const previous = readArchivedReceipt(path.join(directory, LEGACY_TOMBSTONES_DIR), id);
  if (previous && !sameTombstone(previous, record)) throw new Error("Conflicting delivery tombstones");
  const archive = ensureBridgeDirectory(path.join(directory, TOMBSTONES_DIR));
  const file = path.join(archive, `${id}.json`);
  try { fs.writeFileSync(file, JSON.stringify(record), { flag: "wx", mode: 0o600, flush: true }); }
  catch (error) { if (error.code !== "EEXIST") throw error; }
  const saved = readArchivedReceipt(archive, id);
  if (!saved || !sameTombstone(saved, record)) throw new Error("Delivery tombstone verification failed");
}

function migrateLegacyIndex(directory) {
  const index = readLegacyIndex(directory);
  if (!index) return;
  for (const record of index.entries.values()) publishTombstone(directory, record);
  if (!sameReceiptFile(index.stat, lstatWithDeviceSync(index.legacy, { bigint: true }))) {
    throw new Error("Legacy pruned delivery index changed during migration");
  }
  fs.unlinkSync(index.legacy);
}

function reserveDelivery(file, record) {
  const serialized = serializeDelivery(record);
  const descriptor = fs.openSync(file, "wx", 0o600);
  try {
    if (readTombstone(path.dirname(file), record.requestId)) throw Object.assign(new Error("Request already pruned"), { code: "EEXIST" });
    fs.writeFileSync(descriptor, serialized);
  } catch (error) {
    const claimed = fs.fstatSync(descriptor, { bigint: true });
    if (sameReceiptFile(claimed, lstatWithDeviceSync(file, { bigint: true }))) fs.unlinkSync(file);
    throw error;
  } finally { fs.closeSync(descriptor); }
}

function assistantReply(items) {
  if (!Array.isArray(items) || !items.every((item) => typeof item?.text === "string")) return null;
  return items.map((item) => item.text).join("\n\n");
}

function serializeDelivery(record) {
  const { reply, result } = record;
  let stored = record;
  if (record.status === "reply_received" && typeof reply === "string" && reply === record.response && reply === result?.response && reply === result.reply) {
    const inItems = assistantReply(result.assistantItems) === reply;
    stored = {
      ...record, replySource: inItems ? "assistantItems" : "reply", reply: inItems ? undefined : reply, response: undefined,
      result: { ...result, reply: undefined, response: undefined },
    };
  }
  const serialized = JSON.stringify(stored);
  if (Buffer.byteLength(serialized) > MAX_DELIVERY_BYTES) throw new Error("Delivery record exceeds the storage limit");
  return serialized;
}

function restoreReply(record) {
  if (record.replySource === undefined) return record;
  const { replySource, ...rest } = record;
  const reply = replySource === "assistantItems" ? assistantReply(record.result?.assistantItems) : replySource === "reply" ? record.reply : null;
  if (record.status !== "reply_received" || !record.result || typeof reply !== "string") throw new Error("Invalid stored delivery reply");
  return { ...rest, reply, response: reply, result: { ...record.result, reply, response: reply } };
}

export function deliveryReplyPreview(value, limit = 200) {
  if (typeof value !== "string") return undefined;
  if (value.length <= limit) return value;
  return Buffer.from(value.slice(0, limit), "utf16le").toString("utf16le");
}

export function matchesCodexReceiptAccount(record, { account, accountFingerprint }) {
  const native = record.result?.accountContext?.codex;
  return typeof accountFingerprint === "string" && accountFingerprint.length > 0
    && (record.account === undefined || record.account === account)
    && (record.accountFingerprint ?? native) === accountFingerprint
    && (native === undefined || native === accountFingerprint);
}

export function antigravityDeliveryError(record) {
  if (!record || !UUID.test(record.requestId) || !["failed", "unknown"].includes(record.status)) return null;
  return Object.assign(new Error(record.reason ?? "The original Antigravity delivery did not complete successfully"), {
    code: record.diagnostic?.code ?? (record.status === "unknown" ? "ANTIGRAVITY_DELIVERY_UNKNOWN" : "ANTIGRAVITY_DELIVERY_FAILED"),
    deliveryState: record.diagnostic?.deliveryState ?? "unknown",
    diagnostic: record.diagnostic,
  });
}

export class AntigravityDeliveries {
  #turns = new Map();

  constructor(directory, { now = Date.now, retentionMs = DELIVERY_RETENTION_MS, tmpRetentionMs = DELIVERY_TMP_RETENTION_MS, pruneIntervalMs = DELIVERY_PRUNE_INTERVAL_MS } = {}) {
    this.directory = ensureBridgeDirectory(directory);
    this.active = new Set();
    this.now = now;
    this.retentionMs = retentionMs;
    this.tmpRetentionMs = tmpRetentionMs;
    this.pruneIntervalMs = pruneIntervalMs;
    this.lastPruneAt = 0;
  }

  file(requestId) {
    return antigravityReceiptFile(this.directory, requestId);
  }

  turnCount(conversationId) {
    return this.#turns.get(conversationId.toLowerCase())?.length ?? 0;
  }

  async #joinTurn(conversationId, settled, maxWaitMs) {
    const key = conversationId.toLowerCase();
    const turns = this.#turns.get(key) ?? [];
    if (turns.length > MAX_QUEUED_TURNS) throw preflightFailure("ANTIGRAVITY_QUEUE_FULL", "The conversation queue is full.");
    const waiting = turns.length > 0;
    const slot = Promise.withResolvers();
    turns.push(slot);
    this.#turns.set(key, turns);
    settled.then((accepted) => {
      const index = turns.indexOf(slot);
      turns.splice(index, 1);
      if (!turns.length) this.#turns.delete(key);
      else if (index === 0) turns[0].resolve(accepted);
    });
    if (!waiting) return Infinity;
    const deadline = Date.now() + maxWaitMs;
    const timer = setTimeout(() => slot.reject(preflightFailure("ANTIGRAVITY_QUEUE_TIMEOUT", "The queue deadline expired before delivery.")), maxWaitMs);
    timer.unref?.();
    try {
      if (!await slot.promise) {
        throw Object.assign(preflightFailure("ANTIGRAVITY_PREVIOUS_UNCONFIRMED", "The preceding delivery did not finish successfully. Inspect its original receipt."), { retrySafe: false });
      }
      return deadline;
    } finally {
      clearTimeout(timer);
    }
  }

  tombstoneFile(requestId) {
    return path.join(this.directory, TOMBSTONES_DIR, `${normalizeRequestId(requestId)}.json`);
  }

  #readRaw(requestId, names) {
    const normalized = normalizeRequestId(requestId);
    const index = names ?? receiptIndex(receiptEntries(this.directory));
    if (!index.has(normalized)) return names ? null : readTombstone(this.directory, normalized);
    const file = indexedReceiptFile(this.directory, normalized, index);
    return readReceipt(file, normalized).record;
  }

  #materialize(record) {
    if (!record) return null;
    if (record.status === "pending" && !this.active.has(record.requestId.toLowerCase())) {
      const error = Object.assign(new Error("This process cannot observe the original worker. Inspect the original delivery receipt; do not resend or open a chat to load the relay."), { code: "ANTIGRAVITY_WORKER_UNAVAILABLE", phase: "receipt", deliveryState: "unknown" });
      const diagnostic = bridgeDiagnostic(error, { component: "antigravity-deliveries", operation: record.operation ?? "send", requestId: record.requestId, conversationId: record.conversationId });
      return { ...record, status: "unknown", reason: diagnostic.reason, diagnostic };
    }
    return record;
  }

  read(requestId) {
    return this.#materialize(this.#readRaw(normalizeRequestId(requestId)));
  }

  async #waitForReceipt(requestId, error, recheck) {
    if (!(error instanceof ReceiptReadError)) throw error;
    for (const ms of [2, 8, 25]) {
      await delay(ms);
      try {
        const record = this.#readRaw(requestId);
        if (record) return recoveredReceipt(record, recheck);
        break;
      } catch (next) {
        if (!(next instanceof ReceiptReadError)) throw next;
      }
    }
    throw error;
  }

  async readStable(requestId, recheck) {
    try { return this.read(requestId); }
    catch (error) { return this.#materialize(await this.#waitForReceipt(requestId, error, recheck)); }
  }

  identify(requestId, conversationId) {
    const normalized = normalizeRequestId(requestId);
    if (!UUID.test(conversationId) || !this.active.has(normalized)) throw new Error("Cannot bind inactive delivery");
    const record = this.read(normalized);
    record.conversationId = conversationId;
    this.write(record);
  }

  captureObservation(requestId, observation) {
    const normalized = normalizeRequestId(requestId);
    if (!this.active.has(normalized)) throw new Error("Cannot prepare inactive delivery observation");
    if (observation?.version !== 1 || !["ready", "unavailable"].includes(observation.status)
        || !/^[a-f0-9]{64}$/.test(observation.promptSha256 ?? "") || typeof observation.projectId !== "string"
        || observation.workspaceSha256 !== undefined && !/^[a-f0-9]{64}$/.test(observation.workspaceSha256)
        || observation.status === "ready" && (!UUID.test(observation.trajectoryId ?? "") || !Number.isSafeInteger(observation.beforeStepIndex) || observation.beforeStepIndex < -1)) throw new Error("Invalid native observation boundary");
    const record = this.read(normalized);
    record.nativeObservation = { version: 1, status: observation.status, promptSha256: observation.promptSha256, projectId: observation.projectId,
      ...(observation.workspaceSha256 ? { workspaceSha256: observation.workspaceSha256 } : {}),
      ...(observation.status === "ready" ? { trajectoryId: observation.trajectoryId, beforeStepIndex: observation.beforeStepIndex } : { code: "ANTIGRAVITY_TRANSCRIPT_UNAVAILABLE" }) };
    this.write(record);
  }

  async refresh(requestId, observe, recheck) {
    const normalized = normalizeRequestId(requestId);
    let beforeRaw;
    try { beforeRaw = this.#readRaw(normalized); }
    catch (error) { beforeRaw = await this.#waitForReceipt(normalized, error, recheck); }
    if (!beforeRaw || beforeRaw.pruned === true || this.active.has(normalized)) return this.#materialize(beforeRaw);
    const record = this.#materialize(beforeRaw);
    const observed = await observe(record);
    if (!observed || observed.requestId !== record.requestId || observed.digest !== record.digest || observed.cwd !== record.cwd
        || observed.conversationId !== record.conversationId || observed.surface !== record.surface
        || (beforeRaw.taskId !== undefined && observed.taskId !== beforeRaw.taskId)
        || JSON.stringify(observed.sender) !== JSON.stringify(record.sender)) throw new Error("Observation changed the delivery identity");
    let refreshed = observed;
    if (["reply_received", "completed"].includes(observed.status) && (observed.reason !== undefined || observed.diagnostic !== undefined)) {
      const { reason: _reason, diagnostic: _diagnostic, ...clean } = observed;
      refreshed = clean;
    }
    let afterRaw;
    try { afterRaw = this.#readRaw(normalized); }
    catch (error) { return this.#materialize(await this.#waitForReceipt(normalized, error, recheck)); }
    if (!afterRaw || this.active.has(normalized) || JSON.stringify(afterRaw) !== JSON.stringify(beforeRaw)) return this.#materialize(afterRaw);
    const persistable = ["reply_received", "completed", "failed", "refused", "held", "denied", "expired", "dropped", "interrupted"].includes(refreshed.status);
    if (persistable && (refreshed.status === "reply_received" || ["pending", "accepted", "sent_unconfirmed", "unknown"].includes(afterRaw.status))) {
      this.write(refreshed);
    }
    return refreshed;
  }

  prune(currentMs = this.now(), { force = false } = {}) {
    if (!force && currentMs - this.lastPruneAt < this.pruneIntervalMs) return;
    this.lastPruneAt = currentMs;
    let entries;
    try {
      entries = receiptEntries(this.directory);
      migrateLegacyIndex(this.directory);
    }
    catch { return; }
    const names = receiptIndex(entries);
    const expired = [];
    const recent = [];
    for (const { name } of entries) {
      const candidate = path.join(this.directory, name);
      let stat;
      try { stat = fs.lstatSync(candidate); }
      catch { continue; }
      if (!stat.isFile() || stat.isSymbolicLink()) continue;
      if (name.endsWith(".tmp")) {
        if (currentMs - stat.mtimeMs > this.tmpRetentionMs) {
          try { fs.rmSync(candidate, { force: true }); } catch {}
        }
        continue;
      }
      if (name.slice(-5).toLowerCase() !== ".json") continue;
      const id = name.slice(0, -5);
      if (!UUID.test(id)) continue;
      const normalized = id.toLowerCase();
      if (this.active.has(normalized)) continue;
      if (currentMs - stat.mtimeMs > this.retentionMs) expired.push({ id: normalized, candidate, mtimeMs: stat.mtimeMs });
      else recent.push({ id: normalized, candidate, mtimeMs: stat.mtimeMs });
    }
    if (!expired.length) return;
    const timestamp = (record, mtimeMs) => {
      const parsed = Date.parse(record?.createdAt ?? "");
      return Number.isFinite(parsed) ? parsed : mtimeMs;
    };
    const prunable = [];
    const prunedAt = new Date(currentMs).toISOString();
    let hasCliExpired = false;
    for (const entry of expired) {
      try {
        const file = indexedReceiptFile(this.directory, entry.id, names);
        const { record, stat } = readReceipt(file, entry.id);
        if (!TERMINAL_PRUNABLE.has(record.status) || currentMs - Number(stat.mtimeMs) <= this.retentionMs) continue;
        const tombstone = validateTombstone(tombstoneRecord(record, prunedAt), entry.id);
        if (record.surface === "cli" && record.conversationId) hasCliExpired = true;
        prunable.push({ ...entry, stat, record: tombstone, time: timestamp(record, entry.mtimeMs) });
      } catch { continue; }
    }
    if (!prunable.length) return;
    const newestCli = new Map();
    if (hasCliExpired) {
      const recordCli = (conversationId, id, time) => {
        const current = newestCli.get(conversationId);
        if (!current || time > current.time || time === current.time && id > current.id) newestCli.set(conversationId, { id, time });
      };
      for (const entry of prunable) {
        if (entry.record.surface === "cli" && entry.record.conversationId) recordCli(entry.record.conversationId, entry.id, entry.time);
      }
      for (const entry of recent) {
        let record;
        try { record = this.#readRaw(entry.id, names); }
        catch { continue; }
        if (record?.surface === "cli" && record.conversationId) recordCli(record.conversationId, entry.id, timestamp(record, entry.mtimeMs));
      }
    }
    const toRemove = prunable.filter((entry) => !(entry.record.surface === "cli" && entry.record.conversationId && newestCli.get(entry.record.conversationId)?.id === entry.id));
    if (!toRemove.length) return;
    for (const { candidate, stat, record } of toRemove) {
      let lock;
      try {
        if (record.status === "failed") lock = acquireFileLock(`${candidate}.retry`, { waitMs: 0, protectLiveOwner: true });
        if (!sameReceiptFile(stat, lstatWithDeviceSync(candidate, { bigint: true }))) continue;
        publishTombstone(this.directory, record);
        if (!sameReceiptFile(stat, lstatWithDeviceSync(candidate, { bigint: true }))) continue;
        fs.unlinkSync(candidate);
      } catch { continue; }
      finally { lock?.release(); }
    }
  }

  write(record) {
    const file = this.file(record.requestId);
    const temporary = `${file}.${crypto.randomUUID()}.tmp`;
    try {
      fs.writeFileSync(temporary, serializeDelivery(record), { flag: "wx", mode: 0o600 });
      replaceFileSync(temporary, file);
    } finally { fs.rmSync(temporary, { force: true }); }
    this.prune();
  }

  *#records() {
    let names;
    try { names = receiptIndex(receiptEntries(this.directory)); }
    catch (error) {
      if (error.code === "ENOENT") return;
      throw error;
    }
    for (const id of names.keys()) {
      let record;
      try { record = this.#materialize(this.#readRaw(id, names)); }
      catch { continue; }
      if (record) yield record;
    }
  }

  list({ filter, limit = 20, project } = {}) {
    const max = Number.isSafeInteger(limit) && limit >= 1 ? Math.min(limit, 100) : 20;
    const records = [];
    for (const record of this.#records()) {
      if (filter && !filter(record)) continue;
      const parsed = Date.parse(record.createdAt ?? "");
      const time = Number.isFinite(parsed) ? parsed : -Infinity;
      if (records.length === max && time <= records[max - 1].time) continue;
      let low = 0;
      let high = records.length;
      while (low < high) {
        const mid = Math.floor((low + high) / 2);
        if (records[mid].time >= time) low = mid + 1;
        else high = mid;
      }
      if (records.length === max) records.pop();
      records.splice(low, 0, { time, value: project ? project(record) : record });
    }
    return records.map(({ value }) => value);
  }

  some(predicate) {
    for (const record of this.#records()) if (predicate(record)) return true;
    return false;
  }

  #canRetry(existing, retryCodes) {
    return existing.status === "failed" && existing.pruned !== true && existing.diagnostic?.deliveryState === "not_sent" && !existing.result
      && !existing.nativeObservation && !existing.diagnostic.ids?.msgId && retryCodes.includes(existing.diagnostic.code) && !this.active.has(existing.requestId);
  }

  #restart(existing, record) {
    const lock = acquireFileLock(`${this.file(record.requestId)}.retry`, { waitMs: 0, protectLiveOwner: true });
    try {
      if (!isDeepStrictEqual(this.#readRaw(record.requestId), existing) || readTombstone(this.directory, record.requestId) || !lock.held()) {
        throw Object.assign(new Error("Delivery changed before the retry"), { code: "EEXIST" });
      }
      this.write(record);
    } finally { lock.release(); }
  }

  async dispatch(request, operation, diagnosticOptions = {}, { retryCodes = [], recheckReceipt } = {}) {
    const { requestId: rawRequestId, ...identity } = request;
    const requestId = normalizeRequestId(rawRequestId);
    const digest = crypto.createHash("sha256").update(JSON.stringify(identity)).digest("hex");
    const { account, accountFingerprint, ...unbound } = identity;
    const outboundCodex = identity.target === "codex" && identity.surface === "codex" && identity.sender?.provider === "antigravity";
    const baseDigest = outboundCodex ? crypto.createHash("sha256").update(JSON.stringify(unbound)).digest("hex") : digest;
    const verifyExisting = (existing) => {
      if (outboundCodex && (existing.digest === digest || existing.digest === baseDigest || existing.baseDigest === baseDigest)) {
        const sameOperation = existing.operation === (diagnosticOptions.operation ?? "send") || existing.pruned === true && existing.operation === undefined;
        const sameRequest = existing.surface === "codex" && sameOperation
          && existing.sender?.provider === identity.sender.provider && existing.sender.id === identity.sender.id
          && existing.cwd === identity.cwd && (identity.conversationId === undefined || existing.conversationId === identity.conversationId);
        const unsent = existing.digest === digest && existing.status === "failed" && existing.diagnostic?.deliveryState === "not_sent";
        const samePayload = existing.digest === digest || existing.digest === baseDigest;
        if (sameRequest && (unsent || samePayload && matchesCodexReceiptAccount(existing, identity))) return existing;
        throw Object.assign(new Error("Cannot verify that requestId belongs to this sender and Codex account. Inspect the original receipt before further action."), { code: "ANTIGRAVITY_REQUEST_ID_CONFLICT", phase: "validation", deliveryState: "unknown" });
      }
      if (existing.digest !== digest || identity.surface === "cli" && (existing.surface !== "cli" || existing.cwd !== identity.cwd
          || !isDeepStrictEqual(existing.sender, identity.sender)
          || identity.conversationId !== undefined && existing.conversationId?.toLowerCase() !== identity.conversationId.toLowerCase())) {
        throw Object.assign(new Error("requestId was already used for a different delivery; inspect the original receipt before further action"), { code: "ANTIGRAVITY_REQUEST_ID_CONFLICT", phase: "validation", deliveryState: "unknown" });
      }
      return existing;
    };
    let existing;
    try { existing = this.read(requestId); }
    catch (error) { return verifyExisting(this.#materialize(await this.#waitForReceipt(requestId, error, recheckReceipt))); }
    if (existing) {
      verifyExisting(existing);
      if (outboundCodex || !this.#canRetry(existing, retryCodes)) return existing;
    }
    const record = {
      requestId,
      digest,
      ...(outboundCodex ? { baseDigest } : {}),
      status: "pending",
      operation: diagnosticOptions.operation ?? "send",
      cwd: request.cwd,
      sender: request.sender,
      conversationId: request.conversationId ?? null,
      ...(request.taskId !== undefined ? { taskId: request.taskId } : {}),
      ...(request.model !== undefined ? { model: request.model } : {}),
      ...(request.effort !== undefined ? { effort: request.effort } : {}),
      ...(request.title !== undefined ? { title: request.title } : {}),
      ...(account !== undefined ? { account } : {}),
      ...(accountFingerprint !== undefined ? { accountFingerprint } : {}),
      surface: request.surface,
      createdAt: existing?.createdAt ?? new Date().toISOString(),
    };
    const diagnose = (error) => bridgeDiagnostic(error, { component: "antigravity-deliveries", operation: record.operation, ...diagnosticOptions, requestId, conversationId: record.conversationId, msgId: error.msgId });
    try {
      if (existing) this.#restart(existing, record);
      else reserveDelivery(this.file(requestId), record);
    } catch (error) {
      if (error.code !== "EEXIST") {
        error.deliveryState ??= "not_sent";
        error.phase = "receipt";
        throw error;
      }
      if (!existing) {
        const winner = await this.readStable(requestId);
        if (winner && !winner.pruned) return recoveredReceipt(verifyExisting(winner), recheckReceipt);
      }
      throw Object.assign(new Error("Delivery is owned by another process. Inspect requestId; do not resend."), { code: "ANTIGRAVITY_DELIVERY_IN_PROGRESS", phase: "receipt", deliveryState: "unknown" });
    }
    const complete = (record, result) => {
      record.status = PRESERVED_STATUSES.has(result?.status) ? result.status : result?.status && result.status !== "SUCCESS" ? "failed" : "completed";
      record.result = result;
      record.conversationId = result?.conversationId ?? result?.conversation_id ?? record.conversationId;
      if (record.status === "failed") {
        record.diagnostic = diagnose(Object.assign(new Error(typeof result.error === "string" ? result.error : "The native Antigravity delivery failed"), { code: result.status, deliveryState: result.deliveryState, sent: result.sent }));
        record.reason = record.diagnostic.reason;
      } else if (TERMINAL_FAILURE_STATUSES.has(record.status)) {
        const code = result.reasonCode ?? (record.surface === "claude" ? `CLAUDE_${String(record.status).toUpperCase()}` : `ANTIGRAVITY_${String(record.status).toUpperCase()}`);
        const reason = typeof result.reason === "string" && result.reason ? result.reason : typeof result.error === "string" && result.error ? result.error : (record.surface === "claude" ? `Claude delivery ended with status ${record.status}` : `Delivery ended with status ${record.status}`);
        record.diagnostic = diagnose(Object.assign(new Error(reason), { code, deliveryState: result.deliveryState ?? "unknown", sent: result.sent, msgId: result.msgId }));
        record.reason = record.diagnostic.reason;
      }
    };
    let timeout;
    const reportWriteError = (error) => process.stderr.write(`Could not persist Antigravity delivery outcome: ${error.code ?? "WRITE_FAILED"}\n`);
    const onLateResult = (result) => {
      void finalized.then(() => {
        if (!timeout || this.active.has(requestId) || !UUID.test(timeout.conversationId)
            || result?.conversation_id !== timeout.conversationId || typeof result.response !== "string"
            || typeof result.status !== "string" || !/^[A-Z][A-Z_]{0,127}$/.test(result.status)) return;
        const current = this.#readRaw(requestId);
        if (!isDeepStrictEqual(current, timeout)) return;
        timeout = null;
        const { diagnostic, reason, ...updated } = current;
        complete(updated, result);
        updated.finishedAt = new Date().toISOString();
        this.write(updated);
      }).catch(reportWriteError);
    };
    const completion = record.surface === "cli" || record.surface === "desktop" && record.operation === "send" ? Promise.withResolvers() : null;
    const matchesReservation = (pending, conversationId) => pending?.status === "pending" && pending.surface === record.surface && pending.digest === digest
      && pending.cwd === record.cwd && pending.createdAt === record.createdAt && pending.operation === record.operation
      && isDeepStrictEqual(pending.sender, record.sender)
      && (!conversationId || typeof pending.conversationId === "string" && pending.conversationId.toLowerCase() === conversationId.toLowerCase());
    let selected;
    const beginTurn = async (conversationId, maxWaitMs = 60000) => {
      if (selected || !UUID.test(conversationId)) throw preflightFailure("ANTIGRAVITY_RECIPIENT_MISSING", "An exact conversation is required.");
      selected = conversationId;
      const deadline = await this.#joinTurn(conversationId, completion.promise, maxWaitMs);
      const recheck = () => {
        if (Date.now() >= deadline) throw preflightFailure("ANTIGRAVITY_QUEUE_TIMEOUT", "The queue deadline expired before delivery.");
        if (!this.active.has(requestId) || !matchesReservation(this.#readRaw(requestId), selected)) {
          throw preflightFailure("ANTIGRAVITY_RESERVATION_CHANGED", "The original delivery reservation cannot be verified.");
        }
      };
      recheck();
      return recheck;
    };
    this.active.add(requestId);
    const finalized = Promise.resolve().then(() => operation(completion ? { onLateResult, beginTurn } : undefined)).then((result) => complete(record, result), (error) => {
      record.diagnostic = diagnose(error);
      record.status = record.diagnostic.deliveryState === "not_sent" ? "failed" : "unknown";
      record.reason = record.diagnostic.reason;
      if (typeof error.conversationId === "string" && UUID.test(error.conversationId)) record.conversationId = error.conversationId;
      if (typeof error.msgId === "string" && UUID.test(error.msgId)) record.result = { msgId: error.msgId, completed: false };
      if (error.accountContext) record.result = { ...record.result, accountContext: error.accountContext };
    }).finally(() => {
      record.finishedAt = new Date().toISOString();
      let saved = false;
      try {
        const previous = this.read(requestId);
        const timedOut = record.surface === "cli" && record.status === "unknown" && record.diagnostic?.code === "TURN_TIMEOUT";
        if (completion && !matchesReservation(previous, selected ?? (timedOut ? record.conversationId : request.conversationId))) return;
        if (timedOut) record.conversationId = previous.conversationId;
        record.conversationId ??= previous?.conversationId;
        record.nativeObservation ??= previous?.nativeObservation;
        this.write(record);
        saved = true;
        if (timedOut) timeout = JSON.parse(JSON.stringify(record));
      } catch (error) { reportWriteError(error); }
      finally {
        this.active.delete(requestId);
        completion?.resolve(saved && (record.surface === "cli"
          ? record.status === "completed" && record.result?.status === "SUCCESS" && record.result.conversation_id === selected
          : record.status === "accepted" && record.result?.conversationId === selected));
      }
    });
    return record;
  }
}
