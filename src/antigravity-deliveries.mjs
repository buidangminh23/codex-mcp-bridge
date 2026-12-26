import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { ensureBridgeDirectory } from "./antigravity-ipc.mjs";
import { bridgeDiagnostic } from "./recipient-preflight.mjs";
import { replaceFileSync } from "./file-replace.mjs";

const STALE_RETRY_LOCK_MS = 30_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const DELIVERY_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const DELIVERY_TMP_RETENTION_MS = 24 * 60 * 60 * 1000;
const DELIVERY_PRUNE_INTERVAL_MS = 60 * 60 * 1000;
const PRESERVED_STATUSES = new Set(["accepted", "sent_unconfirmed", "held", "refused", "denied", "expired", "dropped", "interrupted", "reply_received"]);
const TERMINAL_FAILURE_STATUSES = new Set(["denied", "expired", "dropped", "interrupted"]);
const TERMINAL_PRUNABLE = new Set(["reply_received", "completed", "failed", "refused", "held", "denied", "expired", "dropped", "interrupted"]);

const TOMBSTONES_DIR = "tombstones";
const LEGACY_PRUNED_INDEX_FILE = "pruned-index.json";

function normalizeRequestId(requestId) {
  if (typeof requestId !== "string" || !UUID.test(requestId)) throw new Error("requestId must be a UUID");
  return requestId.toLowerCase();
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
    return path.join(this.directory, `${normalizeRequestId(requestId)}.json`);
  }

  #tombstonesDirectory() {
    return path.join(this.directory, TOMBSTONES_DIR);
  }

  tombstoneFile(requestId) {
    return path.join(this.#tombstonesDirectory(), `${normalizeRequestId(requestId)}.json`);
  }

  #prunedIndexPath() {
    return path.join(this.directory, LEGACY_PRUNED_INDEX_FILE);
  }

  #tombstoneError(message, cause) {
    return Object.assign(new Error(message, ...(cause ? [{ cause }] : [])), {
      code: "ANTIGRAVITY_TOMBSTONE_INVALID",
      phase: "receipt",
      deliveryState: "unknown",
    });
  }

  #readSafeJson(file, maxBytes, failClosed = false) {
    let descriptor;
    try { descriptor = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0)); }
    catch (error) {
      if (error.code === "ENOENT") return null;
      throw failClosed ? this.#tombstoneError("Delivery tombstone could not be opened; inspect the original requestId and do not resend", error) : error;
    }
    try {
      const stat = fs.lstatSync(file, { bigint: true });
      if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1n || stat.size > maxBytes) {
        throw failClosed ? this.#tombstoneError("Delivery tombstone is invalid or exceeds its size limit; do not resend") : new Error("Invalid delivery record");
      }
      const opened = fs.fstatSync(descriptor, { bigint: true });
      if (!opened.isFile() || opened.nlink !== 1n || opened.dev !== stat.dev || opened.ino !== stat.ino || opened.size !== stat.size || opened.mtimeNs !== stat.mtimeNs) {
        throw failClosed ? this.#tombstoneError("Delivery tombstone changed before reading; do not resend") : new Error("Delivery record changed before reading");
      }
      const buffer = Buffer.alloc(Number(opened.size) + 1);
      let bytes = 0;
      while (bytes < buffer.length) {
        const count = fs.readSync(descriptor, buffer, bytes, buffer.length - bytes, bytes);
        if (!count) break;
        bytes += count;
      }
      const after = fs.fstatSync(descriptor, { bigint: true });
      if (bytes !== Number(opened.size) || after.size !== opened.size || after.mtimeNs !== opened.mtimeNs || after.ctimeNs !== opened.ctimeNs) {
        throw failClosed ? this.#tombstoneError("Delivery tombstone changed while reading; do not resend") : new Error("Delivery record changed while reading");
      }
      try {
        return JSON.parse(buffer.subarray(0, bytes).toString("utf8"));
      } catch (error) {
        if (failClosed) throw this.#tombstoneError("Delivery tombstone is corrupted; do not resend", error);
        throw error;
      }
    } finally { fs.closeSync(descriptor); }
  }

  #writeTombstone(normalized, tombstone) {
    ensureBridgeDirectory(this.#tombstonesDirectory());
    const file = this.tombstoneFile(normalized);
    const temporary = `${file}.${crypto.randomUUID()}.tmp`;
    try {
      fs.writeFileSync(temporary, JSON.stringify(tombstone), { flag: "wx", mode: 0o600 });
      replaceFileSync(temporary, file);
    } finally { fs.rmSync(temporary, { force: true }); }
  }

  #migrateLegacyPrunedIndex() {
    const parsed = this.#readSafeJson(this.#prunedIndexPath(), 16n * 1024n * 1024n, true);
    if (parsed === null) return;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw this.#tombstoneError("Legacy delivery tombstone index is invalid; do not resend");
    }
    const ids = [];
    for (const [id, entry] of Object.entries(parsed)) {
      if (!UUID.test(id) || !entry || typeof entry !== "object" || Array.isArray(entry)
          || typeof entry.requestId !== "string" || entry.requestId.toLowerCase() !== id.toLowerCase()
          || typeof entry.digest !== "string") {
        throw this.#tombstoneError("Legacy delivery tombstone index contains an invalid entry; do not resend");
      }
      const normalized = id.toLowerCase();
      ids.push(normalized);
      if (!fs.existsSync(this.tombstoneFile(normalized))) {
        this.#writeTombstone(normalized, entry);
      }
    }
    for (const normalized of ids) {
      if (!fs.existsSync(this.tombstoneFile(normalized))) return;
    }
    try { fs.rmSync(this.#prunedIndexPath(), { force: true }); } catch {}
  }

  #readTombstone(normalized) {
    const fileEntry = this.#readSafeJson(this.tombstoneFile(normalized), 256n * 1024n, true);
    if (fileEntry !== null) {
      if (!fileEntry || typeof fileEntry !== "object" || Array.isArray(fileEntry)
          || typeof fileEntry.requestId !== "string" || fileEntry.requestId.toLowerCase() !== normalized
          || typeof fileEntry.digest !== "string") {
        throw this.#tombstoneError("Delivery tombstone identity is invalid; do not resend");
      }
      return fileEntry;
    }
    const legacy = this.#readSafeJson(this.#prunedIndexPath(), 16n * 1024n * 1024n, true);
    if (legacy === null) return null;
    if (!legacy || typeof legacy !== "object" || Array.isArray(legacy)) {
      throw this.#tombstoneError("Legacy delivery tombstone index is invalid; do not resend");
    }
    if (!Object.hasOwn(legacy, normalized)) return null;
    const entry = legacy[normalized];
    if (!entry || typeof entry !== "object" || Array.isArray(entry)
        || typeof entry.requestId !== "string" || entry.requestId.toLowerCase() !== normalized
        || typeof entry.digest !== "string") {
      throw this.#tombstoneError("Legacy delivery tombstone entry is invalid; do not resend");
    }
    return entry;
  }

  #resolveExistingPath(normalized) {
    const lower = this.file(normalized);
    try {
      const descriptor = fs.openSync(lower, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
      return { file: lower, descriptor };
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    let names;
    try { names = fs.readdirSync(this.directory); }
    catch { return null; }
    const target = `${normalized}.json`;
    const match = names.find((name) => name.toLowerCase() === target);
    if (!match) return null;
    const matched = path.join(this.directory, match);
    try {
      const descriptor = fs.openSync(matched, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
      return { file: matched, descriptor };
    } catch (error) {
      if (error.code === "ENOENT") return null;
      throw error;
    }
  }

  #readRaw(requestId, { includePruned = true } = {}) {
    const normalized = normalizeRequestId(requestId);
    const openedEntry = this.#resolveExistingPath(normalized);
    if (!openedEntry) return includePruned ? this.#readTombstone(normalized) : null;
    const { file, descriptor } = openedEntry;
    let record;
    try {
      const stat = fs.lstatSync(file, { bigint: true });
      if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1n || stat.size > 4n * 1024n * 1024n) throw new Error("Invalid delivery record");
      const opened = fs.fstatSync(descriptor, { bigint: true });
      if (!opened.isFile() || opened.nlink !== 1n || opened.dev !== stat.dev || opened.ino !== stat.ino || opened.size !== stat.size || opened.mtimeNs !== stat.mtimeNs) throw new Error("Delivery record changed before reading");
      const buffer = Buffer.alloc(Number(opened.size) + 1);
      let bytes = 0;
      while (bytes < buffer.length) {
        const count = fs.readSync(descriptor, buffer, bytes, buffer.length - bytes, bytes);
        if (!count) break;
        bytes += count;
      }
      const after = fs.fstatSync(descriptor, { bigint: true });
      if (bytes !== Number(opened.size) || after.size !== opened.size || after.mtimeNs !== opened.mtimeNs || after.ctimeNs !== opened.ctimeNs) throw new Error("Delivery record changed while reading");
      record = JSON.parse(buffer.subarray(0, bytes).toString("utf8"));
    } finally { fs.closeSync(descriptor); }
    if (typeof record.requestId !== "string" || record.requestId.toLowerCase() !== normalized) throw new Error("Delivery identity mismatch");
    return record;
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

  async refresh(requestId, observe) {
    const normalized = normalizeRequestId(requestId);
    const beforeRaw = this.#readRaw(normalized);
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
    const afterRaw = this.#readRaw(normalized);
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
    try { this.#migrateLegacyPrunedIndex(); } catch {}
    try {
      for (const name of fs.readdirSync(this.#tombstonesDirectory())) {
        if (!name.endsWith(".tmp")) continue;
        const candidate = path.join(this.#tombstonesDirectory(), name);
        try {
          const stat = fs.lstatSync(candidate);
          if (stat.isFile() && !stat.isSymbolicLink() && currentMs - stat.mtimeMs > this.tmpRetentionMs) {
            fs.rmSync(candidate, { force: true });
          }
        } catch {}
      }
    } catch {}
    let names;
    try { names = fs.readdirSync(this.directory); }
    catch { return; }
    const expired = [];
    const recent = [];
    for (const name of names) {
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
      if (!name.endsWith(".json")) continue;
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
    let hasCliExpired = false;
    for (const entry of expired) {
      let record;
      try { record = this.#readRaw(entry.id, { includePruned: false }); }
      catch { continue; }
      if (!record || !TERMINAL_PRUNABLE.has(record.status)) continue;
      if (record.surface === "cli" && record.conversationId) hasCliExpired = true;
      prunable.push({ ...entry, record, time: timestamp(record, entry.mtimeMs) });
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
        try { record = this.#readRaw(entry.id, { includePruned: false }); }
        catch { continue; }
        if (record?.surface === "cli" && record.conversationId) recordCli(record.conversationId, entry.id, timestamp(record, entry.mtimeMs));
      }
    }
    const toRemove = prunable.filter((entry) => !(entry.record.surface === "cli" && entry.record.conversationId && newestCli.get(entry.record.conversationId)?.id === entry.id));
    if (!toRemove.length) return;
    const prunedAt = new Date(currentMs).toISOString();
    for (const entry of toRemove) {
      const { record } = entry;
      const taskId = record.taskId ?? record.result?.taskId;
      const tombstone = {
        requestId: entry.id,
        digest: record.digest,
        ...(record.baseDigest ? { baseDigest: record.baseDigest } : {}),
        ...(record.account !== undefined ? { account: record.account } : {}),
        ...(record.accountFingerprint !== undefined ? { accountFingerprint: record.accountFingerprint } : {}),
        status: record.status,
        ...(record.operation !== undefined ? { operation: record.operation } : {}),
        surface: record.surface,
        cwd: record.cwd,
        sender: record.sender,
        ...(record.conversationId ? { conversationId: record.conversationId } : {}),
        ...(taskId !== undefined ? { taskId } : {}),
        ...(record.model !== undefined ? { model: record.model } : {}),
        ...(record.effort !== undefined ? { effort: record.effort } : {}),
        ...(record.title !== undefined ? { title: record.title } : {}),
        ...(record.createdAt ? { createdAt: record.createdAt } : {}),
        ...(record.diagnostic?.deliveryState === "not_sent" ? { diagnostic: { deliveryState: "not_sent" } } : {}),
        ...(record.result?.accountContext ? { result: { accountContext: record.result.accountContext } } : {}),
        pruned: true,
        prunedAt,
      };
      try { this.#writeTombstone(entry.id, tombstone); }
      catch { continue; }
      try { fs.rmSync(entry.candidate, { force: true }); } catch {}
    }
  }

  write(record) {
    const file = this.file(record.requestId);
    const temporary = `${file}.${crypto.randomUUID()}.tmp`;
    try {
      fs.writeFileSync(temporary, JSON.stringify(record), { flag: "wx", mode: 0o600 });
      replaceFileSync(temporary, file);
    } finally { fs.rmSync(temporary, { force: true }); }
    try {
      const target = path.basename(file);
      const current = fs.lstatSync(file, { bigint: true });
      for (const name of fs.readdirSync(this.directory)) {
        if (name === target || name.toLowerCase() !== target) continue;
        const legacy = path.join(this.directory, name);
        try {
          const legacyStat = fs.lstatSync(legacy, { bigint: true });
          if (legacyStat.dev !== current.dev || legacyStat.ino !== current.ino) fs.rmSync(legacy, { force: true });
        } catch {}
      }
    } catch {}
    this.prune();
  }

  list({ filter, limit = 20 } = {}) {
    const max = Number.isSafeInteger(limit) && limit >= 1 ? Math.min(limit, 100) : 20;
    let dirStat;
    try { dirStat = fs.lstatSync(this.directory); }
    catch (error) {
      if (error.code === "ENOENT") return [];
      throw error;
    }
    if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) throw new Error("Invalid delivery directory");
    const entries = fs.readdirSync(this.directory);
    const records = [];
    for (const name of entries) {
      if (!name.endsWith(".json")) continue;
      const id = name.slice(0, -5);
      if (!UUID.test(id)) continue;
      let record;
      try { record = this.read(id); }
      catch { continue; }
      if (!record) continue;
      if (filter && !filter(record)) continue;
      records.push(record);
    }
    records.sort((a, b) => Date.parse(b.createdAt ?? 0) - Date.parse(a.createdAt ?? 0));
    return records.slice(0, max);
  }

  some(predicate) {
    let dirStat;
    try { dirStat = fs.lstatSync(this.directory); }
    catch (error) {
      if (error.code === "ENOENT") return false;
      throw error;
    }
    if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) throw new Error("Invalid delivery directory");
    for (const name of fs.readdirSync(this.directory)) {
      if (!name.endsWith(".json")) continue;
      const id = name.slice(0, -5);
      if (!UUID.test(id)) continue;
      let record;
      try { record = this.read(id); }
      catch { continue; }
      if (record && predicate(record)) return true;
    }
    return false;
  }

  #canRetry(existing, retryCodes) {
    return existing.status === "failed" && existing.pruned !== true && existing.diagnostic?.deliveryState === "not_sent" && !existing.result
      && retryCodes.includes(existing.diagnostic.code) && !this.active.has(existing.requestId);
  }

  #restart(existing, record) {
    const lock = `${this.file(record.requestId)}.retry`;
    try { if (Date.now() - fs.statSync(lock).mtimeMs > STALE_RETRY_LOCK_MS) fs.rmSync(lock, { force: true }); } catch (error) { if (error.code !== "ENOENT") throw error; }
    fs.closeSync(fs.openSync(lock, "wx", 0o600));
    try {
      if (JSON.stringify(this.#readRaw(record.requestId)) !== JSON.stringify(existing)) throw Object.assign(new Error("Delivery changed before the retry"), { code: "EEXIST" });
      this.write(record);
    } finally { fs.rmSync(lock, { force: true }); }
  }

  async dispatch(request, operation, diagnosticOptions = {}, { retryCodes = [] } = {}) {
    const { requestId: rawRequestId, ...identity } = request;
    const requestId = normalizeRequestId(rawRequestId);
    const digest = crypto.createHash("sha256").update(JSON.stringify(identity)).digest("hex");
    const hasAccount = Object.hasOwn(identity, "account") || Object.hasOwn(identity, "accountFingerprint");
    const baseDigest = hasAccount
      ? crypto.createHash("sha256").update(JSON.stringify(Object.fromEntries(Object.entries(identity).filter(([key]) => key !== "account" && key !== "accountFingerprint")))).digest("hex")
      : digest;
    const existing = this.read(requestId);
    if (existing) {
      const existingHasAccount = existing.account !== undefined || existing.accountFingerprint !== undefined;
      const sameDelivery = existing.digest === digest || (!existingHasAccount && existing.digest === baseDigest);
      if (!sameDelivery) {
        if (!existingHasAccount || (existing.baseDigest !== baseDigest && existing.digest !== baseDigest)) {
          throw Object.assign(new Error("requestId was already used for a different delivery; inspect the original receipt before further action"), { code: "ANTIGRAVITY_REQUEST_ID_CONFLICT", phase: "validation", deliveryState: "unknown" });
        }
        if (existing.account !== identity.account || (identity.accountFingerprint && existing.accountFingerprint)) {
          throw Object.assign(new Error("requestId was already used for a different Codex account; inspect the original receipt before further action"), { code: "ANTIGRAVITY_REQUEST_ID_CONFLICT", phase: "validation", deliveryState: "unknown" });
        }
      }
      if (!this.#canRetry(existing, retryCodes)) return existing;
    }
    const account = request.account ?? diagnosticOptions.account;
    const accountFingerprint = request.accountFingerprint ?? diagnosticOptions.accountFingerprint;
    const record = {
      requestId,
      digest,
      ...(hasAccount ? { baseDigest } : {}),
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
      else fs.writeFileSync(this.file(requestId), JSON.stringify(record), { flag: "wx", mode: 0o600 });
    } catch (error) {
      if (error.code !== "EEXIST") {
        error.deliveryState = "not_sent";
        error.phase = "receipt";
        throw error;
      }
      throw Object.assign(new Error("Delivery is owned by another process. Inspect requestId; do not resend."), { code: "ANTIGRAVITY_DELIVERY_IN_PROGRESS", phase: "receipt", deliveryState: "unknown" });
    }
    this.active.add(requestId);
    void Promise.resolve().then(operation).then((result) => {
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
    }, (error) => {
      record.diagnostic = diagnose(error);
      record.status = record.diagnostic.deliveryState === "not_sent" ? "failed" : "unknown";
      record.reason = record.diagnostic.reason;
      if (typeof error.conversationId === "string" && UUID.test(error.conversationId)) record.conversationId = error.conversationId;
      if (typeof error.msgId === "string" && UUID.test(error.msgId)) record.result = { msgId: error.msgId, completed: false };
      if (error.accountContext) record.result = { ...record.result, accountContext: error.accountContext };
    }).finally(() => {
      record.finishedAt = new Date().toISOString();
      try {
        const previous = this.read(requestId);
        record.conversationId ??= previous?.conversationId;
        record.nativeObservation ??= previous?.nativeObservation;
        this.write(record);
      } catch (error) { process.stderr.write(`Could not persist Antigravity delivery outcome: ${error.code ?? "WRITE_FAILED"}\n`); }
      this.active.delete(requestId);
    });
    return record;
  }
}
