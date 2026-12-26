import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { ensureBridgeDirectory } from "./antigravity-ipc.mjs";
import { bridgeDiagnostic } from "./recipient-preflight.mjs";
import { replaceFileSync } from "./file-replace.mjs";

const STALE_RETRY_LOCK_MS = 30_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function antigravityDeliveryError(record) {
  if (!record || !UUID.test(record.requestId) || !["failed", "unknown"].includes(record.status)) return null;
  return Object.assign(new Error(record.reason ?? "The original Antigravity delivery did not complete successfully"), {
    code: record.diagnostic?.code ?? (record.status === "unknown" ? "ANTIGRAVITY_DELIVERY_UNKNOWN" : "ANTIGRAVITY_DELIVERY_FAILED"),
    deliveryState: record.diagnostic?.deliveryState ?? "unknown",
    diagnostic: record.diagnostic,
  });
}

export class AntigravityDeliveries {
  constructor(directory) {
    this.directory = ensureBridgeDirectory(directory);
    this.active = new Set();
  }

  file(requestId) {
    if (!UUID.test(requestId)) throw new Error("requestId must be a UUID");
    return path.join(this.directory, `${requestId}.json`);
  }

  #readRaw(requestId) {
    const file = this.file(requestId);
    let descriptor;
    try { descriptor = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0)); }
    catch (error) { if (error.code === "ENOENT") return null; throw error; }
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
    if (record.requestId !== requestId) throw new Error("Delivery identity mismatch");
    return record;
  }

  #materialize(record) {
    if (!record) return null;
    if (record.status === "pending" && !this.active.has(record.requestId)) {
      const error = Object.assign(new Error("This process cannot observe the original worker. Inspect the original delivery receipt; do not resend or open a chat to load the relay."), { code: "ANTIGRAVITY_WORKER_UNAVAILABLE", phase: "receipt", deliveryState: "unknown" });
      const diagnostic = bridgeDiagnostic(error, { component: "antigravity-deliveries", operation: record.operation ?? "send", requestId: record.requestId, conversationId: record.conversationId });
      return { ...record, status: "unknown", reason: diagnostic.reason, diagnostic };
    }
    return record;
  }

  read(requestId) {
    return this.#materialize(this.#readRaw(requestId));
  }

  identify(requestId, conversationId) {
    if (!UUID.test(conversationId) || !this.active.has(requestId)) throw new Error("Cannot bind inactive delivery");
    const record = this.read(requestId);
    record.conversationId = conversationId;
    this.write(record);
  }

  captureObservation(requestId, observation) {
    if (!this.active.has(requestId)) throw new Error("Cannot prepare inactive delivery observation");
    if (observation?.version !== 1 || !["ready", "unavailable"].includes(observation.status)
        || !/^[a-f0-9]{64}$/.test(observation.promptSha256 ?? "") || typeof observation.projectId !== "string"
        || observation.workspaceSha256 !== undefined && !/^[a-f0-9]{64}$/.test(observation.workspaceSha256)
        || observation.status === "ready" && (!UUID.test(observation.trajectoryId ?? "") || !Number.isSafeInteger(observation.beforeStepIndex) || observation.beforeStepIndex < -1)) throw new Error("Invalid native observation boundary");
    const record = this.read(requestId);
    record.nativeObservation = { version: 1, status: observation.status, promptSha256: observation.promptSha256, projectId: observation.projectId,
      ...(observation.workspaceSha256 ? { workspaceSha256: observation.workspaceSha256 } : {}),
      ...(observation.status === "ready" ? { trajectoryId: observation.trajectoryId, beforeStepIndex: observation.beforeStepIndex } : { code: "ANTIGRAVITY_TRANSCRIPT_UNAVAILABLE" }) };
    this.write(record);
  }

  async refresh(requestId, observe) {
    const beforeRaw = this.#readRaw(requestId);
    if (!beforeRaw || this.active.has(requestId)) return this.#materialize(beforeRaw);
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
    const afterRaw = this.#readRaw(requestId);
    if (!afterRaw || this.active.has(requestId) || JSON.stringify(afterRaw) !== JSON.stringify(beforeRaw)) return this.#materialize(afterRaw);
    const persistable = ["reply_received", "completed", "failed", "refused", "held", "denied", "expired", "dropped", "interrupted"].includes(refreshed.status);
    if (persistable && (refreshed.status === "reply_received" || ["pending", "accepted", "sent_unconfirmed", "unknown"].includes(afterRaw.status))) {
      this.write(refreshed);
    }
    return refreshed;
  }

  write(record) {
    const temporary = `${this.file(record.requestId)}.${crypto.randomUUID()}.tmp`;
    try {
      fs.writeFileSync(temporary, JSON.stringify(record), { flag: "wx", mode: 0o600 });
      replaceFileSync(temporary, this.file(record.requestId));
    } finally { fs.rmSync(temporary, { force: true }); }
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
    return existing.status === "failed" && existing.diagnostic?.deliveryState === "not_sent" && !existing.result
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
    const { requestId, ...identity } = request;
    const digest = crypto.createHash("sha256").update(JSON.stringify(identity)).digest("hex");
    const existing = this.read(requestId);
    if (existing) {
      if (existing.digest !== digest) throw Object.assign(new Error("requestId was already used for a different delivery; inspect the original receipt before further action"), { code: "ANTIGRAVITY_REQUEST_ID_CONFLICT", phase: "validation", deliveryState: "not_sent" });
      if (!this.#canRetry(existing, retryCodes)) return existing;
    }
    const record = {
      requestId,
      digest,
      status: "pending",
      operation: diagnosticOptions.operation ?? "send",
      cwd: request.cwd,
      sender: request.sender,
      conversationId: request.conversationId ?? null,
      ...(request.taskId !== undefined ? { taskId: request.taskId } : {}),
      ...(request.model !== undefined ? { model: request.model } : {}),
      ...(request.effort !== undefined ? { effort: request.effort } : {}),
      ...(request.title !== undefined ? { title: request.title } : {}),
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
      record.status = ["accepted", "sent_unconfirmed", "held", "refused", "reply_received"].includes(result?.status) ? result.status : result?.status && result.status !== "SUCCESS" ? "failed" : "completed";
      record.result = result;
      record.conversationId = result?.conversationId ?? result?.conversation_id ?? record.conversationId;
      if (record.status === "failed") {
        record.diagnostic = diagnose(Object.assign(new Error(typeof result.error === "string" ? result.error : "The native Antigravity delivery failed"), { code: result.status, deliveryState: result.deliveryState, sent: result.sent }));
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
