import fs from "node:fs";
import crypto from "node:crypto";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFile } from "node:child_process";
import { isDeepStrictEqual, promisify } from "node:util";
import { readAntigravityConfigurationJson, registeredAntigravityFolders } from "./antigravity-sender-context.mjs";

const execute = promisify(execFile);
const SURFACES = { desktop: "antigravity", cli: "antigravity-cli" };
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const MODEL_SLUG = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
const CONCRETE_MODEL = /\d/;
const LOOPBACK_HOST = /^(?:localhost|127\.0\.0\.1|\[::1\]):(\d{1,5})$/i;
const TRANSCRIPT_ROW_LIMIT = 4096;
const TRANSCRIPT_BYTE_LIMIT = 32 * 1024 * 1024;
const IDLE_WITHOUT_REPLY_GRACE_MS = 5000;
const STALE_IN_PROGRESS_STEP_GRACE_MS = 5 * 60 * 1000;
const IN_PROGRESS_STEP_STATUSES = new Set([2, 8]);
const LAUNCH_STEP_TYPE = 132;
const DELIVERABLE_STATUSES = new Set(["CASCADE_RUN_STATUS_IDLE", "CASCADE_RUN_STATUS_RUNNING", "busy"]);
export function isDeliverableAntigravityStatus(status) {
  return DELIVERABLE_STATUSES.has(status);
}
const SUBAGENT_NOTICE = /^(?:\[BROWSER_HOST_FACTS subagent=|The subagent [^\n]{1,300}? with id ")([a-f0-9-]{36})["\]]/i;
const utf8 = new TextDecoder("utf-8", { fatal: true });
export const DESKTOP_STOP_CODES = new Set(["ANTIGRAVITY_TRANSCRIPT_UNSUPPORTED", "ANTIGRAVITY_TRANSCRIPT_REPLACED", "ANTIGRAVITY_TRANSCRIPT_LIMIT", "ANTIGRAVITY_REPLY_SCOPE_CHANGED", "ANTIGRAVITY_REPLY_AMBIGUOUS", "ANTIGRAVITY_REPLY_INTERLEAVED", "ANTIGRAVITY_REPLY_LIMIT", "ANTIGRAVITY_RECEIPT_ACCOUNT_UNBOUND", "ANTIGRAVITY_TURN_ENDED_WITHOUT_REPLY"]);
const RESTART_NOTICE = "[Notice] All your subagents and background tasks have been stopped due to server restart. If you want a subagent to continue working, it needs to be revived by sending it a new message. If resuming work, please check on status and restart as needed.";
const RESUME_NOTICE = "[Notice] All your background tasks have been stopped due to server restart. Interrupted subagents are being resumed automatically and may report back on their own. Please resume your work and restart tasks as needed.";

function transcriptFailure(code = "ANTIGRAVITY_TRANSCRIPT_UNSUPPORTED") {
  return Object.assign(new Error("Native Antigravity reply observation is unavailable; retain the original receipt and do not resend."), { code });
}

function protobufFields(value) {
  if (!(value instanceof Uint8Array) || value.length > 2 * 1024 * 1024) throw transcriptFailure();
  const buffer = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  const fields = [];
  let offset = 0;
  const varint = () => {
    let result = 0n;
    for (let shift = 0n; shift < 70n; shift += 7n) {
      if (offset >= buffer.length) throw transcriptFailure();
      const byte = buffer[offset++];
      result |= BigInt(byte & 127) << shift;
      if (!(byte & 128)) return result;
    }
    throw transcriptFailure();
  };
  const safeInteger = (raw) => {
    if (raw > BigInt(Number.MAX_SAFE_INTEGER)) throw transcriptFailure();
    return Number(raw);
  };
  while (offset < buffer.length) {
    if (fields.length >= 4096) throw transcriptFailure();
    const tag = safeInteger(varint());
    const field = Math.floor(tag / 8);
    const wire = tag % 8;
    if (!field || field > 536870911) throw transcriptFailure();
    if (wire === 0) {
      const raw = varint();
      fields.push({ field, wire, value: raw <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(raw) : raw });
    } else {
      const length = wire === 2 ? safeInteger(varint()) : wire === 1 ? 8 : wire === 5 ? 4 : -1;
      if (length < 0 || length > buffer.length - offset) throw transcriptFailure();
      fields.push({ field, wire, value: buffer.subarray(offset, offset + length) });
      offset += length;
    }
  }
  return fields;
}

function protobufField(fields, number, wire) {
  const matches = fields.filter((field) => field.field === number);
  if (matches.length > 1 || matches.length && matches[0].wire !== wire) throw transcriptFailure();
  return matches[0]?.value;
}

function protobufInt(fields, number) {
  const value = protobufField(fields, number, 0);
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isSafeInteger(value)) throw transcriptFailure();
  return value;
}

function protobufText(fields, number) {
  const value = protobufField(fields, number, 2);
  return value === undefined ? "" : utf8.decode(value);
}

function protobufTime(fields, number) {
  const value = protobufField(fields, number, 2);
  if (!value) return null;
  const timestamp = protobufFields(value);
  const seconds = protobufInt(timestamp, 1) ?? 0;
  const nanos = protobufInt(timestamp, 2) ?? 0;
  if (nanos >= 1e9 || seconds > 253402300799) throw transcriptFailure();
  return seconds * 1000 + nanos / 1e6;
}

function decodeNativeStepMetadata(row) {
  if (!Number.isSafeInteger(row.idx) || row.idx < 0 || row.step_format !== 0) throw transcriptFailure();
  const metadata = protobufFields(row.metadata);
  return { index: row.idx, type: row.step_type, status: row.status, executionId: protobufText(metadata, 12), createdAt: protobufTime(metadata, 1), completedAt: protobufTime(metadata, 8) };
}

function decodeNativeStep(row) {
  if (!Number.isSafeInteger(row.idx) || row.idx < 0 || row.step_format !== 0) throw transcriptFailure();
  const fields = protobufFields(row.step_payload);
  if (protobufInt(fields, 1) !== row.step_type || protobufInt(fields, 4) !== row.status) throw transcriptFailure();
  const rawMetadata = protobufField(fields, 5, 2);
  if (!rawMetadata || !Buffer.from(row.metadata ?? []).equals(rawMetadata)) throw transcriptFailure();
  const metadata = protobufFields(rawMetadata);
  const step = { index: row.idx, type: row.step_type, status: row.status, executionId: protobufText(metadata, 12), createdAt: protobufTime(metadata, 1), completedAt: protobufTime(metadata, 8) };
  if (step.type === LAUNCH_STEP_TYPE && step.status === 3) {
    const launch = protobufField(fields, 140, 2);
    const prefix = "started ";
    if (launch?.length === prefix.length + 36) {
      const result = launch.toString("utf8");
      if (result.startsWith(prefix) && UUID.test(result.slice(prefix.length))) step.subagentId = result.slice(prefix.length);
    }
  }
  if (step.type === 14) {
    const container = protobufField(fields, 19, 2);
    if (container) {
      const inner = protobufFields(container);
      step.userContent = protobufText(inner, 2) || protobufText(inner, 1);
    }
  }
  if (step.type === 101) {
    const system = protobufFields(protobufField(fields, 114, 2));
    const rawAgent = protobufField(system, 4, 2);
    if (rawAgent) {
      const agent = protobufFields(rawAgent);
      step.message = { id: protobufText(agent, 1), recipient: protobufText(agent, 2), sender: protobufText(agent, 3), content: protobufText(agent, 4), hidden: protobufInt(agent, 11) === 1 };
    }
  }
  if (step.type === 15) {
    const response = protobufFields(protobufField(fields, 20, 2));
    step.response = protobufText(response, 8) || protobufText(response, 1);
    step.hasTools = response.some((field) => field.field === 7);
    step.stopReason = protobufInt(response, 12);
    step.finishedAt = protobufTime(metadata, 7);
  }
  return step;
}

function decodeUserMessage(row) {
  try {
    if (!Number.isSafeInteger(row.idx) || row.idx < 0 || row.step_format !== 0) return null;
    const fields = protobufFields(row.step_payload);
    const rawMetadata = protobufField(fields, 5, 2);
    const metadata = rawMetadata ? protobufFields(rawMetadata) : [];
    const createdAt = rawMetadata ? protobufTime(metadata, 1) : null;
    const container = protobufField(fields, 19, 2);
    if (!container) return null;
    const inner = protobufFields(container);
    const content = protobufText(inner, 2) || protobufText(inner, 1);
    return content ? { index: row.idx, role: "user", content, createdAt } : null;
  } catch { return null; }
}

function comparableModelName(value) {
  return value.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").replace(/^gemini-4-(?!\d)/, "gemini-").replace("-tiered-", "-");
}

function readExecutionModels(db) {
  try {
    const rows = db.prepare("SELECT idx, length(data) AS bytes FROM gen_metadata ORDER BY idx LIMIT ?").all(TRANSCRIPT_ROW_LIMIT + 1);
    if (rows.length > TRANSCRIPT_ROW_LIMIT || rows.reduce((sum, row) => sum + row.bytes, 0) > TRANSCRIPT_BYTE_LIMIT) return [];
    return db.prepare("SELECT data FROM gen_metadata ORDER BY idx").all().map(({ data }) => {
      const fields = protobufFields(data);
      return { executionId: protobufText(fields, 4), name: generationModelName(fields) };
    });
  } catch { return []; }
}

function generationModelName(fields) {
  try {
    const configuration = protobufField(fields, 3, 2);
    const slug = configuration ? protobufText(protobufFields(configuration), 28) : "";
    return slug || protobufText(protobufFields(protobufField(fields, 1, 2)), 21);
  } catch { return ""; }
}

function executionModels(models, executions) {
  const names = (models ?? []).filter(({ executionId }) => executions.has(executionId)).map(({ name }) => name);
  return names.every(Boolean) ? names : [];
}

function requestedModel(record) {
  const requested = record.result?.modelRequested ?? record.model;
  return typeof requested === "string" && requested ? requested : undefined;
}

function resultWithObservedModel(record, models) {
  const { modelApplied = false, ...result } = record.result ?? {};
  const modelRequested = requestedModel(record);
  if (!modelRequested) return result;
  if (!CONCRETE_MODEL.test(modelRequested)) return { ...result, modelRequested, ...(models.length ? { model: models.at(-1) } : {}) };
  if (!models.length) return { ...result, modelRequested, modelApplied };
  const other = models.findLast((name) => comparableModelName(name) !== comparableModelName(modelRequested));
  return { ...result, modelRequested, model: other ?? modelRequested, modelApplied: other === undefined };
}

function publicMessage(row) {
  if (row.step_type === 14) return decodeUserMessage(row);
  let step;
  try { step = decodeNativeStep(row); } catch { return null; }
  if (step.type === 101 && step.message && !step.message.hidden && step.message.content) {
    return { index: step.index, role: "user", kind: "handoff", sender: step.message.sender, content: step.message.content, createdAt: step.createdAt };
  }
  if (step.type === 15 && !step.hasTools && step.response) {
    return { index: step.index, role: "assistant", content: step.response, status: step.status, stopReason: step.stopReason, createdAt: step.createdAt, completedAt: step.completedAt };
  }
  return null;
}

function readPublicMessages(db, limit) {
  const pageSize = Math.min(512, Math.max(limit * 16, 64));
  const sizes = db.prepare("SELECT idx, length(metadata) AS metadata_bytes, length(step_payload) AS payload_bytes FROM steps WHERE step_type IN (14, 15, 101) AND idx < ? ORDER BY idx DESC LIMIT ?");
  const contents = db.prepare("SELECT idx, step_type, status, step_format, metadata, step_payload FROM steps WHERE idx >= ? AND idx <= ? AND step_type IN (14, 15, 101) ORDER BY idx");
  let messages = [];
  let before = Number.MAX_SAFE_INTEGER;
  let scannedRows = 0;
  let scannedBytes = 0;
  while (messages.length < limit) {
    const page = sizes.all(before, pageSize);
    if (!page.length) break;
    scannedRows += page.length;
    scannedBytes += page.reduce((sum, row) => sum + row.metadata_bytes + row.payload_bytes, 0);
    if (scannedRows > TRANSCRIPT_ROW_LIMIT || scannedBytes > TRANSCRIPT_BYTE_LIMIT || page.some((row) => row.metadata_bytes > 2 * 1024 * 1024 || row.payload_bytes > 2 * 1024 * 1024)) {
      if (before === Number.MAX_SAFE_INTEGER) throw transcriptFailure("ANTIGRAVITY_TRANSCRIPT_LIMIT");
      return { messages, truncated: true };
    }
    before = page.at(-1).idx;
    messages = [...contents.all(before, page[0].idx).map(publicMessage).filter(Boolean), ...messages];
  }
  return { messages: messages.slice(-limit), truncated: false };
}

function* deliveryHeaders(db, cursor) {
  const limit = 128;
  const headers = db.prepare("SELECT idx, step_type, status, step_format, length(metadata) AS metadata_bytes, length(step_payload) AS payload_bytes FROM steps WHERE idx > ? ORDER BY idx LIMIT ?");
  for (;;) {
    const page = headers.all(cursor, limit);
    yield* page;
    if (page.length < limit) return;
    const next = page.at(-1).idx;
    if (!Number.isSafeInteger(next) || next <= cursor) throw transcriptFailure();
    cursor = next;
  }
}

async function readNativeSteps({ home, surface = "desktop", conversationId, boundaryOnly = false, afterStepIndex = -1, findRoot, rootStepType = 101, transcriptLimit, withModels = false }) {
  if (!UUID.test(conversationId ?? "") || !Object.hasOwn(SURFACES, surface)) throw transcriptFailure();
  let directory = fs.realpathSync.native(home);
  for (const segment of [".gemini", SURFACES[surface], "conversations"]) {
    directory = path.join(directory, segment);
    const stat = fs.lstatSync(directory);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw transcriptFailure();
  }
  const filename = path.join(directory, `${conversationId}.db`);
  const before = fs.lstatSync(filename, { bigint: true });
  if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1n || before.size > 512n * 1024n * 1024n) throw transcriptFailure();
  for (const suffix of ["-wal", "-shm"]) {
    try {
      const stat = fs.lstatSync(`${filename}${suffix}`);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) throw transcriptFailure();
    } catch (error) { if (error.code !== "ENOENT") throw error; }
  }
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(filename, { readOnly: true });
  try {
    db.exec("PRAGMA query_only=ON; BEGIN");
    const trajectory = db.prepare("SELECT trajectory_id, cascade_id FROM trajectory_meta LIMIT 2").all();
    if (trajectory.length !== 1 || trajectory[0].cascade_id !== conversationId || !UUID.test(trajectory[0].trajectory_id ?? "")) throw transcriptFailure();
    const maximum = db.prepare("SELECT MAX(idx) AS lastStepIndex FROM steps").get().lastStepIndex ?? -1;
    if (!Number.isSafeInteger(maximum) || maximum < -1) throw transcriptFailure();
    const readRoots = (lowerBound, predicate) => {
      const rows = db.prepare(`SELECT idx, step_type, status, step_format, length(metadata) AS metadata_bytes, length(step_payload) AS payload_bytes FROM steps WHERE idx > ? AND step_type = ${rootStepType} ORDER BY idx LIMIT ?`).all(lowerBound, TRANSCRIPT_ROW_LIMIT + 1);
      if (rows.length > TRANSCRIPT_ROW_LIMIT) throw transcriptFailure("ANTIGRAVITY_TRANSCRIPT_LIMIT");
      if (!rows.length) return [];
      const allBounded = rows.every((row) => row.metadata_bytes <= 2 * 1024 * 1024 && row.payload_bytes <= 2 * 1024 * 1024)
        && rows.reduce((sum, row) => sum + row.metadata_bytes + row.payload_bytes, 0) <= TRANSCRIPT_BYTE_LIMIT;
      if (allBounded) {
        return db.prepare(`SELECT idx, step_type, status, step_format, metadata, step_payload FROM steps WHERE idx >= ? AND idx <= ? AND step_type = ${rootStepType} ORDER BY idx`).all(rows[0].idx, rows.at(-1).idx).map(decodeNativeStep).filter(predicate);
      }
      const singleStmt = db.prepare(`SELECT idx, step_type, status, step_format, metadata, step_payload FROM steps WHERE idx = ? AND step_type = ${rootStepType}`);
      const matched = [];
      let retainedBytes = 0;
      for (const row of rows) {
        if (row.metadata_bytes > 2 * 1024 * 1024 || row.payload_bytes > 2 * 1024 * 1024) continue;
        const rowBytes = row.metadata_bytes + row.payload_bytes;
        if (retainedBytes + rowBytes > TRANSCRIPT_BYTE_LIMIT) {
          if (matched.length > 0) continue;
          throw transcriptFailure("ANTIGRAVITY_TRANSCRIPT_LIMIT");
        }
        const step = decodeNativeStep(singleStmt.get(row.idx));
        if (predicate(step)) {
          retainedBytes += rowBytes;
          matched.push(step);
        }
      }
      return matched;
    };
    const readPriorLaunches = (root) => {
      const priorLaunches = new Set();
      if (!root.executionId) return priorLaunches;
      const rows = db.prepare(`SELECT idx, length(metadata) AS metadata_bytes, length(step_payload) AS payload_bytes FROM steps WHERE idx < ? AND step_type = ${LAUNCH_STEP_TYPE} ORDER BY idx DESC LIMIT ?`).all(root.index, TRANSCRIPT_ROW_LIMIT);
      const fullStmt = db.prepare("SELECT idx, step_type, status, step_format, metadata, step_payload FROM steps WHERE idx = ?");
      let scannedBytes = 0;
      for (const row of rows) {
        if (row.metadata_bytes > 2 * 1024 * 1024 || row.payload_bytes > 2 * 1024 * 1024) continue;
        const rowBytes = row.metadata_bytes + row.payload_bytes;
        if (scannedBytes + rowBytes > TRANSCRIPT_BYTE_LIMIT) break;
        scannedBytes += rowBytes;
        const step = decodeNativeStep(fullStmt.get(row.idx));
        if (step.status === 3 && step.executionId === root.executionId) {
          priorLaunches.add(`${conversationId}/task-${step.index}`);
          if (step.subagentId) priorLaunches.add(step.subagentId);
        }
      }
      return priorLaunches;
    };
    const scanDelivery = (root, priorLaunches) => {
      const fullStmt = db.prepare("SELECT idx, step_type, status, step_format, metadata, step_payload FROM steps WHERE idx = ?");
      const metaStmt = db.prepare("SELECT idx, step_type, status, step_format, metadata FROM steps WHERE idx = ?");
      const executions = new Set([root.executionId]);
      let activeExecutionId = root.executionId;
      let resumed = false;
      let interruption = null;
      const ownsExecution = (id) => resumed ? id === activeExecutionId : executions.has(id);
      const launches = new Set();
      let reply = null;
      let oversizedReply = false;
      let ended = false;
      let hasTurnActivity = false;
      let hasUnfinishedStep = false;
      let lastStepAt = root.createdAt;
      let scannedRows = 0;
      const iter = deliveryHeaders(db, root.index);
      try {
        for (const header of iter) {
          if (ended) {
            if (!launches.size) break;
            if (header.step_type !== 101) continue;
            if (header.payload_bytes > 2 * 1024 * 1024) return { ambiguous: true };
          }
          scannedRows += 1;
          if (scannedRows > TRANSCRIPT_ROW_LIMIT) throw transcriptFailure("ANTIGRAVITY_TRANSCRIPT_LIMIT");
          if (header.metadata_bytes > 2 * 1024 * 1024) throw transcriptFailure("ANTIGRAVITY_TRANSCRIPT_LIMIT");
          const retainedReplyBytes = reply?.response ? Buffer.byteLength(reply.response, "utf8") : 0;
          let step;
          const needsFullPayload = header.step_type === 15 || header.step_type === 101 || header.step_type === LAUNCH_STEP_TYPE;
          if (needsFullPayload) {
            if (header.payload_bytes > 2 * 1024 * 1024) {
              if (header.step_type === 15) {
                if (retainedReplyBytes + header.metadata_bytes > TRANSCRIPT_BYTE_LIMIT) throw transcriptFailure("ANTIGRAVITY_TRANSCRIPT_LIMIT");
                const meta = decodeNativeStepMetadata(metaStmt.get(header.idx));
                if (!ownsExecution(meta.executionId)) {
                  ended = true;
                  if (!launches.size) break;
                  continue;
                }
                hasTurnActivity = true;
                if (IN_PROGRESS_STEP_STATUSES.has(meta.status)) hasUnfinishedStep = true;
                const stepTime = meta.completedAt ?? meta.createdAt;
                if (stepTime !== null) lastStepAt = Math.max(lastStepAt ?? 0, stepTime);
                reply = null;
                oversizedReply = true;
                continue;
              }
              if (header.step_type === LAUNCH_STEP_TYPE) {
                if (retainedReplyBytes + header.metadata_bytes > TRANSCRIPT_BYTE_LIMIT) throw transcriptFailure("ANTIGRAVITY_TRANSCRIPT_LIMIT");
                const meta = decodeNativeStepMetadata(metaStmt.get(header.idx));
                if (!ownsExecution(meta.executionId)) {
                  ended = true;
                  if (!launches.size) break;
                  continue;
                }
                if (meta.status === 3) return { ambiguous: true };
                step = meta;
              } else {
                if (reply) {
                  if (launches.size) return { ambiguous: true };
                  ended = true;
                  break;
                }
                throw transcriptFailure("ANTIGRAVITY_TRANSCRIPT_LIMIT");
              }
            } else {
              if (retainedReplyBytes + header.metadata_bytes + header.payload_bytes > TRANSCRIPT_BYTE_LIMIT) throw transcriptFailure("ANTIGRAVITY_TRANSCRIPT_LIMIT");
              step = decodeNativeStep(fullStmt.get(header.idx));
            }
          } else {
            if (retainedReplyBytes + header.metadata_bytes > TRANSCRIPT_BYTE_LIMIT) throw transcriptFailure("ANTIGRAVITY_TRANSCRIPT_LIMIT");
            step = decodeNativeStepMetadata(metaStmt.get(header.idx));
          }
          const notice = backgroundNotice(step, launches, conversationId);
          if (!notice && !ended && !reply && step.type === 101 && step.message && step.message.recipient === conversationId
              && priorLaunches.has(step.message.sender) && step.executionId === activeExecutionId) {
            if (step.createdAt !== null) lastStepAt = Math.max(lastStepAt ?? 0, step.createdAt);
            continue;
          }
          if (ended) {
            if (notice?.startsTurn || (notice?.resumesTurn && !reply)) return { interleaved: true };
            continue;
          }
          if (notice?.resumesTurn) {
            const interrupted = interruption?.index === step.index - 1;
            if (interrupted && interruption.reply) reply = interruption.reply;
            if (!interrupted || reply || oversizedReply || step.status !== 3 || !UUID.test(step.executionId) || executions.has(step.executionId)) {
              ended = true;
              break;
            }
            resumed = true;
            activeExecutionId = step.executionId;
            executions.add(activeExecutionId);
            interruption = null;
            if (step.createdAt !== null) lastStepAt = Math.max(lastStepAt ?? 0, step.createdAt);
            continue;
          }
          if (notice) {
            if (step.executionId) executions.add(step.executionId);
            if (notice.startsTurn) {
              if (step.executionId) activeExecutionId = step.executionId;
              reply = null;
              oversizedReply = false;
              hasTurnActivity = false;
              if (step.createdAt !== null) lastStepAt = Math.max(lastStepAt ?? 0, step.createdAt);
            }
            continue;
          }
          const message = step.type === 14 || step.type === 101;
          if (message && !reply && (resumed || interruption || (step.type === 101 && executions.has(step.executionId)))) return { interleaved: true };
          if (message || !ownsExecution(step.executionId)) {
            ended = true;
            if (!launches.size) break;
            continue;
          }
          if (step.type === LAUNCH_STEP_TYPE && step.status === 3) {
            launches.add(`${conversationId}/task-${step.index}`);
            if (step.subagentId) launches.add(step.subagentId);
          }
          hasTurnActivity = true;
          if (IN_PROGRESS_STEP_STATUSES.has(step.status)) hasUnfinishedStep = true;
          const stepTime = step.completedAt ?? step.finishedAt ?? step.createdAt;
          if (stepTime !== null) lastStepAt = Math.max(lastStepAt ?? 0, stepTime);
          interruption = step.status === 6 && step.executionId === activeExecutionId ? { index: step.index, reply } : null;
          const finished = step.type === 15 && step.status === 3 && step.response && !step.hasTools && step.stopReason === 2
            && step.finishedAt !== null && step.completedAt !== null && step.finishedAt >= root.createdAt && step.completedAt >= step.finishedAt;
          reply = finished ? step : null;
          if (step.type === 15) oversizedReply = false;
        }
      } finally { iter.return?.(); }
      return { reply, oversizedReply, executions, ended, hasTurnActivity, hasUnfinishedStep, lastStepAt };
    };
    let steps = [];
    let roots;
    let delivery;
    let messages;
    let truncated = false;
    let models;
    if (!boundaryOnly) {
      if (transcriptLimit) {
        ({ messages, truncated } = readPublicMessages(db, transcriptLimit));
      } else if (findRoot) {
        roots = readRoots(afterStepIndex, findRoot);
        if (roots.length === 1) {
          delivery = scanDelivery(roots[0], readPriorLaunches(roots[0]));
          if (withModels) models = readExecutionModels(db);
        }
      }
    }
    const after = fs.lstatSync(filename, { bigint: true });
    if (!after.isFile() || after.isSymbolicLink() || after.nlink !== 1n || before.dev !== after.dev || before.ino !== after.ino || before.birthtimeNs !== after.birthtimeNs) throw transcriptFailure();
    return { trajectoryId: trajectory[0].trajectory_id, lastStepIndex: maximum, steps, ...(roots ? { roots } : {}), ...(delivery ? { delivery } : {}), ...(messages ? { messages } : {}), ...(truncated ? { truncated } : {}), ...(models ? { models } : {}) };
  } finally { db.close(); }
}

function capTranscriptText(text, maxBytes = 32768) {
  if (typeof text !== "string" || Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  let end = Math.min(text.length, maxBytes);
  while (end > 0 && Buffer.byteLength(text.slice(0, end), "utf8") > maxBytes) end = Math.floor(end * 0.9);
  return `${text.slice(0, end)}\n[Message truncated]`;
}

export async function readAntigravityTranscript({ home = os.homedir(), conversationId, limit = 10 } = {}) {
  const count = Number.isSafeInteger(limit) && limit >= 1 ? Math.min(limit, 50) : 10;
  try {
    const snapshot = await readNativeSteps({ home, conversationId, transcriptLimit: count });
    const bounded = [];
    let totalBytes = 0;
    const raw = snapshot.messages ?? [];
    for (let i = raw.length - 1; i >= 0; i--) {
      const entry = { ...raw[i], content: capTranscriptText(raw[i].content) };
      const bytes = Buffer.byteLength(JSON.stringify(entry), "utf8");
      if (totalBytes + bytes > 1024 * 1024 && bounded.length > 0) break;
      totalBytes += bytes;
      bounded.unshift(entry);
    }
    return { available: true, trajectoryId: snapshot.trajectoryId, lastStepIndex: snapshot.lastStepIndex, messages: bounded, ...(snapshot.truncated ? { truncated: true } : {}) };
  } catch (error) {
    return { available: false, code: error.code ?? "ANTIGRAVITY_TRANSCRIPT_UNAVAILABLE", messages: [] };
  }
}

function workspaceDigest(paths) {
  return paths && crypto.createHash("sha256").update(JSON.stringify(paths)).digest("hex");
}

export async function captureAntigravityObservation({ home = os.homedir(), conversationId, prompt, projectId, workspacePaths }) {
  const promptSha256 = crypto.createHash("sha256").update(prompt).digest("hex");
  const scope = { version: 1, promptSha256, projectId, ...(workspacePaths ? { workspaceSha256: workspaceDigest(workspacePaths) } : {}) };
  try {
    const snapshot = await readNativeSteps({ home, conversationId, boundaryOnly: true });
    return { ...scope, status: "ready", trajectoryId: snapshot.trajectoryId, beforeStepIndex: snapshot.lastStepIndex };
  } catch {
    return { ...scope, status: "unavailable", code: "ANTIGRAVITY_TRANSCRIPT_UNAVAILABLE" };
  }
}

export async function verifyNativeTrajectory({ home = os.homedir(), surface = "desktop", conversationId } = {}) {
  try {
    const snapshot = await readNativeSteps({ home, surface, conversationId, boundaryOnly: true });
    return { verified: true, trajectoryId: snapshot.trajectoryId, lastStepIndex: snapshot.lastStepIndex };
  } catch (error) {
    return { verified: false, code: error.code ?? "ANTIGRAVITY_TRANSCRIPT_UNAVAILABLE" };
  }
}

export function antigravityDesktopDeliveryIdentity({ operation = "send", conversationId, cwd, sender, prompt, model, title }) {
  return {
    surface: "desktop",
    ...(operation === "create" ? {} : { conversationId }),
    cwd,
    sender,
    prompt,
    ...(model !== undefined ? { model } : {}),
    ...(title !== undefined ? { title } : {}),
  };
}

export function antigravityDesktopDeliveryDigest(options) {
  return crypto.createHash("sha256").update(JSON.stringify(antigravityDesktopDeliveryIdentity(options))).digest("hex");
}

function matchesRecordDigest(record, prompt) {
  const candidates = [
    antigravityDesktopDeliveryDigest({
      operation: record.operation,
      conversationId: record.conversationId,
      cwd: record.cwd,
      sender: record.sender,
      prompt,
      model: record.model,
      title: record.title,
    }),
    antigravityDesktopDeliveryDigest({
      operation: record.operation,
      conversationId: record.conversationId,
      cwd: record.cwd,
      sender: record.sender,
      prompt,
    }),
  ];
  return candidates.includes(record.digest);
}

function backgroundNotice(step, launches, conversationId) {
  if (step.type !== 101) return null;
  if (!step.message) return { startsTurn: false };
  const { sender, hidden, content, recipient } = step.message;
  if (recipient !== conversationId) return null;
  if (hidden && sender === "system" && content === RESTART_NOTICE) return { startsTurn: false };
  if (content === RESUME_NOTICE) return hidden && sender === "system" ? { resumesTurn: true } : null;
  if (launches.has(sender)) return { startsTurn: !hidden || UUID.test(sender) };
  const subagent = sender === "system" ? content.match(SUBAGENT_NOTICE)?.[1] : undefined;
  return subagent && launches.has(subagent) ? { startsTurn: true } : null;
}

export async function observeAntigravityDelivery(record, { home = os.homedir(), list = listAntigravityConversations, now = Date.now() } = {}) {
  if (record?.surface !== "desktop" || !["accepted", "unknown", "sent_unconfirmed"].includes(record.status)) return record;
  const observation = (status, code) => ({ ...record, replyObservation: { status, code, source: "native-transcript", retrySafe: false } });
  try {
    if (!UUID.test(record.conversationId ?? "") || !/^[a-f0-9]{64}$/.test(record.digest ?? "") || !["codex", "claude", "antigravity"].includes(record.sender?.provider)
        || typeof record.sender.id !== "string" || !record.sender.id) throw transcriptFailure();
    const boundary = record.nativeObservation;
    const createdAt = Date.parse(record.createdAt);
    const finishedAt = Date.parse(record.finishedAt);
    if (!Number.isFinite(createdAt) || boundary?.status !== "ready" && !Number.isFinite(finishedAt)) throw transcriptFailure();
    const lookup = async (allowCreateGrace = false) => {
      const matches = (await list({ home, surface: "desktop", conversationId: record.conversationId })).filter(row => row.conversationId === record.conversationId);
      if (allowCreateGrace && matches.length === 0 && record.operation === "create" && now >= createdAt - 2000 && now - Math.max(createdAt, Number.isFinite(finishedAt) ? finishedAt : createdAt) < 15000) {
        return null;
      }
      const folderMismatch = matches.length === 1 && (record.operation === "create"
        ? (boundary?.workspaceSha256 !== undefined && workspaceDigest(matches[0].workspacePaths) !== boundary.workspaceSha256)
        : workspaceDigest(matches[0].workspacePaths) !== boundary?.workspaceSha256);
      if (matches.length !== 1 || matches[0].surface !== "desktop" || canonicalCwd(matches[0].cwd) !== canonicalCwd(record.cwd) || folderMismatch) {
        throw transcriptFailure("ANTIGRAVITY_REPLY_SCOPE_CHANGED");
      }
      return matches[0];
    };
    const initial = await lookup(true);
    if (!initial) return observation("pending", "ANTIGRAVITY_MESSAGE_NOT_OBSERVED");
    if (boundary && (boundary.version !== 1 || !["ready", "unavailable"].includes(boundary.status) || !/^[a-f0-9]{64}$/.test(boundary.promptSha256 ?? "") || boundary.projectId !== initial.projectId)) throw transcriptFailure();
    if (boundary?.status === "ready" && (!Number.isSafeInteger(boundary.beforeStepIndex) || boundary.beforeStepIndex < -1 || !UUID.test(boundary.trajectoryId ?? ""))) throw transcriptFailure();
    const matchesRoot = (step) => {
      if (step.status !== 3 || step.createdAt === null || !step.executionId) return false;
      const lowerTolerance = boundary?.status === "ready" ? 2000 : record.operation === "create" ? 5000 : 0;
      if (step.createdAt < createdAt - lowerTolerance) return false;
      if (boundary?.status !== "ready" && step.createdAt > Math.min(createdAt + 120000, finishedAt + 30000)) return false;
      if (step.type === 101) {
        if (!step.message || !UUID.test(step.message.id) || step.message.recipient !== record.conversationId) return false;
        const prompt = step.message.content;
        if (boundary?.promptSha256 && crypto.createHash("sha256").update(prompt).digest("hex") !== boundary.promptSha256) return false;
        return matchesRecordDigest(record, prompt);
      }
      if (step.type === 14 && record.operation === "create") {
        const prompt = step.userContent;
        if (typeof prompt !== "string" || !prompt) return false;
        if (boundary?.promptSha256 && crypto.createHash("sha256").update(prompt).digest("hex") !== boundary.promptSha256) return false;
        return matchesRecordDigest(record, prompt);
      }
      return false;
    };
    const rootStepType = record.operation === "create" ? 14 : 101;
    const snapshot = await readNativeSteps({ home, conversationId: record.conversationId, afterStepIndex: boundary?.status === "ready" ? boundary.beforeStepIndex : -1, findRoot: matchesRoot, rootStepType, withModels: requestedModel(record) !== undefined });
    if (boundary?.status === "ready" && (boundary.trajectoryId !== snapshot.trajectoryId || snapshot.lastStepIndex < boundary.beforeStepIndex)) throw transcriptFailure("ANTIGRAVITY_TRANSCRIPT_REPLACED");
    const roots = snapshot.roots ?? [];
    if (!roots.length) return observation("pending", "ANTIGRAVITY_MESSAGE_NOT_OBSERVED");
    if (roots.length !== 1) return observation("ambiguous", "ANTIGRAVITY_REPLY_AMBIGUOUS");
    const root = roots[0];
    const { reply, oversizedReply, executions, ambiguous, interleaved, ended, hasTurnActivity, hasUnfinishedStep, lastStepAt } = snapshot.delivery;
    if (ambiguous) return observation("ambiguous", "ANTIGRAVITY_REPLY_AMBIGUOUS");
    if (interleaved) return observation("ambiguous", "ANTIGRAVITY_REPLY_INTERLEAVED");
    if (!reply) {
      if (oversizedReply || ended || hasTurnActivity) {
        const current = await lookup();
        if (current.projectId !== initial.projectId) throw transcriptFailure("ANTIGRAVITY_REPLY_SCOPE_CHANGED");
        const referenceTime = Math.max(lastStepAt ?? 0, createdAt, Number.isFinite(finishedAt) ? finishedAt : 0);
        const requiredGrace = hasUnfinishedStep ? STALE_IN_PROGRESS_STEP_GRACE_MS : IDLE_WITHOUT_REPLY_GRACE_MS;
        if (current.status === "CASCADE_RUN_STATUS_IDLE" && now - referenceTime >= requiredGrace) {
          const recheck = await readNativeSteps({ home, conversationId: record.conversationId, afterStepIndex: boundary?.status === "ready" ? boundary.beforeStepIndex : -1, findRoot: matchesRoot, rootStepType });
          if (recheck.trajectoryId !== snapshot.trajectoryId) throw transcriptFailure("ANTIGRAVITY_TRANSCRIPT_REPLACED");
          if (recheck.delivery?.ambiguous) return observation("ambiguous", "ANTIGRAVITY_REPLY_AMBIGUOUS");
          if (recheck.delivery?.interleaved) return observation("ambiguous", "ANTIGRAVITY_REPLY_INTERLEAVED");
          const recheckReference = Math.max(recheck.delivery?.lastStepAt ?? 0, createdAt, Number.isFinite(finishedAt) ? finishedAt : 0);
          const recheckGrace = recheck.delivery?.hasUnfinishedStep ? STALE_IN_PROGRESS_STEP_GRACE_MS : IDLE_WITHOUT_REPLY_GRACE_MS;
          if (recheck.lastStepIndex === snapshot.lastStepIndex && !recheck.delivery?.reply && now - recheckReference >= recheckGrace) {
            if (recheck.delivery?.oversizedReply) throw transcriptFailure("ANTIGRAVITY_TRANSCRIPT_LIMIT");
            return observation("unavailable", "ANTIGRAVITY_TURN_ENDED_WITHOUT_REPLY");
          }
        }
      }
      return observation("pending", "ANTIGRAVITY_REPLY_NOT_OBSERVED");
    }
    const current = await lookup();
    if (current.projectId !== initial.projectId) throw transcriptFailure("ANTIGRAVITY_REPLY_SCOPE_CHANGED");
    if (current.status !== "CASCADE_RUN_STATUS_IDLE") return observation("pending", "ANTIGRAVITY_REPLY_STILL_RUNNING");
    if (Buffer.byteLength(reply.response) > 256 * 1024) throw transcriptFailure("ANTIGRAVITY_REPLY_LIMIT");
    const evidence = { source: "native-transcript", nativeMessageId: root.message?.id ?? root.executionId, rootStepIndex: root.index, replyStepIndex: reply.index,
      executionId: root.executionId, trajectoryId: snapshot.trajectoryId, replySha256: crypto.createHash("sha256").update(reply.response).digest("hex") };
    return { ...record, status: "reply_received", replyObservation: { status: "reply_received", retrySafe: false, ...evidence },
      result: { ...resultWithObservedModel(record, executionModels(snapshot.models, executions)), status: "reply_received", completed: true, response: reply.response, reply: reply.response, ...evidence } };
  } catch (error) {
    return observation("unavailable", /^ANTIGRAVITY_(?:TRANSCRIPT|REPLY)_[A-Z_]+$/.test(error.code ?? "") ? error.code : "ANTIGRAVITY_TRANSCRIPT_UNAVAILABLE");
  }
}

function failure(code, message) {
  return Object.assign(new Error(message), { code, deliveryState: "not_sent" });
}

function nativeDiagnostic(error, env, args) {
  const exitCode = Number.isInteger(error.code) ? String(error.code) : /^[A-Z_]{2,40}$/.test(error.code ?? "") ? error.code : "unknown";
  let detail = "";
  try {
    const parsed = JSON.parse(error.stdout);
    if (typeof parsed.error === "string") detail = parsed.error;
  } catch {}
  for (const value of [...Object.entries(env).filter(([key]) => /ANTIGRAVITY|TOKEN|SECRET|PASSWORD|AUTH|KEY/i.test(key)).map(([, value]) => value), ...args.slice(1)]) {
    if (typeof value === "string" && value) detail = detail.split(value).join("[redacted]");
  }
  detail = detail.replace(/https?:\/\/[^\s"']+/gi, "[endpoint]").replace(/Bearer\s+\S+/gi, "Bearer [redacted]").replace(/[\r\n\x00-\x1f]/g, " ").slice(0, 400);
  return `exit ${exitCode}${detail ? `: ${detail}` : ""}`;
}

function canonicalCwd(value) {
  if (typeof value !== "string" || !path.isAbsolute(value)) throw failure("ANTIGRAVITY_CWD_INVALID", "An absolute existing workspace directory is required");
  const resolved = fs.realpathSync.native(value);
  if (!fs.statSync(resolved).isDirectory()) throw failure("ANTIGRAVITY_CWD_INVALID", "Workspace is not a directory");
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function conversationWorkspace(uris, allowMultiple) {
  if (typeof uris === "string") uris = JSON.parse(uris);
  if (!Array.isArray(uris) || !uris.length || (!allowMultiple && uris.length !== 1)) throw failure("ANTIGRAVITY_WORKSPACE_AMBIGUOUS", "Conversation has no unambiguous workspace");
  const workspacePaths = uris.map(value => {
    if (typeof value !== "string") throw failure("ANTIGRAVITY_CWD_INVALID", "Invalid conversation workspace");
    const uri = new URL(value);
    if (uri.protocol !== "file:" || uri.search || uri.hash) throw failure("ANTIGRAVITY_CWD_INVALID", "Conversation workspace must be a local file URI");
    return canonicalCwd(fileURLToPath(uri));
  });
  if (new Set(workspacePaths).size !== workspacePaths.length) throw failure("ANTIGRAVITY_WORKSPACE_AMBIGUOUS", "Duplicate conversation workspace");
  const [cwd] = workspacePaths;
  return workspacePaths.length === 1 ? { cwd } : { cwd, workspacePaths };
}

export function validateAntigravityModel(model) {
  if (model === undefined || model === null) return undefined;
  if (typeof model !== "string" || !MODEL_SLUG.test(model)) throw failure("ANTIGRAVITY_MODEL_INVALID", "Antigravity model must be a valid model tier or slug");
  return model;
}

export function validateAntigravityTitle(title) {
  if (title === undefined || title === null) return undefined;
  if (typeof title !== "string" || !title.trim() || title.length > 200 || /[\u0000-\u001f\u007f]/.test(title)) {
    throw failure("ANTIGRAVITY_TITLE_INVALID", "Conversation title must contain 1 to 200 printable characters");
  }
  return title.trim();
}

export async function listAntigravityConversations({ home = os.homedir(), surface = "all", limit, conversationId, cwd } = {}) {
  if (surface !== "all" && !Object.hasOwn(SURFACES, surface)) throw failure("ANTIGRAVITY_SURFACE_INVALID", "Surface must be desktop, cli, or all");
  if (conversationId !== undefined && !UUID.test(conversationId)) throw failure("ANTIGRAVITY_ID_INVALID", "An exact conversation UUID is required");
  if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000)) throw new Error("Conversation limit must be between 1 and 1000");
  const targetCwd = cwd !== undefined ? canonicalCwd(cwd) : undefined;
  const { DatabaseSync } = await import("node:sqlite");
  const rows = [];
  const projects = new Map();
  for (const [kind, directory] of Object.entries(SURFACES)) {
    if (surface !== "all" && surface !== kind) continue;
    const filename = path.join(home, ".gemini", directory, "conversation_summaries.db");
    if (!fs.existsSync(filename)) continue;
    const db = new DatabaseSync(filename, { readOnly: true });
    try {
      const filter = conversationId ? " AND conversation_id = ?" : "";
      const query = db.prepare("SELECT conversation_id, title, workspace_uris, project_id, status, not_fully_idle, killed, app_data_dir, source FROM conversation_summaries WHERE app_data_dir = ?" + filter + " ORDER BY last_modified_time DESC");
      const records = conversationId ? query.all(directory, conversationId) : query.all(directory);
      const listedBefore = rows.length;
      for (const row of records) {
        if (rows.length - listedBefore >= limit) break;
        if (!UUID.test(row.conversation_id) || row.killed) continue;
        if (kind === "desktop" && ["CORTEX_TRAJECTORY_SOURCE_CLI", "CORTEX_TRAJECTORY_SOURCE_VSCODE", "CORTEX_TRAJECTORY_SOURCE_VISUAL_STUDIO", "CORTEX_TRAJECTORY_SOURCE_SDK", "CORTEX_TRAJECTORY_SOURCE_PYTHON_SDK"].includes(row.source)) continue;
        let workspace;
        try {
          workspace = conversationWorkspace(row.workspace_uris, kind === "desktop");
          if (workspace.workspacePaths) {
            const id = row.project_id;
            if (!UUID.test(id)) continue;
            if (!projects.has(id)) {
              const project = await readAntigravityConfigurationJson(path.join(home, ".gemini", "config", "projects", id + ".json"));
              if (project?.id !== id) continue;
              projects.set(id, await registeredAntigravityFolders(project, { canonical: canonicalCwd }));
            }
            if (!workspace.workspacePaths.every(folder => projects.get(id).has(folder))) continue;
          }
        } catch { continue; }
        if (targetCwd !== undefined && workspace.cwd !== targetCwd && !(workspace.workspacePaths ?? []).includes(targetCwd)) continue;
        const status = row.not_fully_idle && isDeliverableAntigravityStatus(row.status) ? "busy" : row.status || "unknown";
        rows.push({ conversationId: row.conversation_id, ...workspace, projectId: row.project_id, title: row.title, status, surface: kind });
      }
    } finally { db.close(); }
  }
  return rows;
}

function nativeMetadata(result) {
  return result?.metadata ?? result?.response?.conversationMetadata?.metadata ?? result?.response?.conversation_metadata?.metadata ?? result?.payload?.conversationMetadata?.metadata ?? result?.payload?.conversation_metadata?.metadata ?? result?.conversationMetadata?.metadata ?? result?.conversation_metadata?.metadata;
}

function extractNativeModel(result) {
  if (!result || typeof result !== "object") return null;
  const meta = nativeMetadata(result);
  const candidate = result.model ?? result.conversation?.model ?? result.conversation?.metadata?.model ?? meta?.model ?? meta?.selectedModel ?? meta?.selected_model;
  return typeof candidate === "string" && candidate.trim() ? candidate.trim() : null;
}

function metadataShape(result) {
  const rows = [];
  const visit = (value, prefix, depth) => {
    if (!value || typeof value !== "object" || Array.isArray(value) || depth > 3) return;
    for (const key of Object.keys(value).slice(0, 20)) {
      if (!/^[a-zA-Z_][a-zA-Z0-9_]{0,63}$/.test(key)) continue;
      const field = prefix ? `${prefix}.${key}` : key;
      rows.push(field);
      visit(value[key], field, depth + 1);
    }
  };
  visit(result, "", 0);
  return rows.join(", ").slice(0, 800);
}

function assertSameWorkspace(expected, actual) {
  if (expected.projectId !== actual.projectId || canonicalCwd(expected.cwd) !== canonicalCwd(actual.cwd) || !isDeepStrictEqual(expected.workspacePaths, actual.workspacePaths)) {
    throw failure("ANTIGRAVITY_METADATA_MISMATCH", "Native Antigravity project or workspace list changed");
  }
}

export function sanitizeAntigravityMetadata(result, conversationId, expected) {
  const metadata = nativeMetadata(result);
  if (!metadata || typeof metadata !== "object") throw failure("ANTIGRAVITY_METADATA_UNSUPPORTED", `Native Antigravity metadata is missing or unsupported (fields: ${metadataShape(result)})`);
  const returnedId = result.conversationId ?? result.conversation_id ?? result.response?.conversationId ?? result.response?.conversation_id ?? metadata.conversationId ?? metadata.conversation_id;
  if (returnedId !== undefined && returnedId !== conversationId) throw failure("ANTIGRAVITY_METADATA_MISMATCH", "Native metadata identifies a different conversation");
  const native = {
    conversationId,
    ...conversationWorkspace(metadata.workspaceUris ?? metadata.workspace_uris, Array.isArray(expected?.workspacePaths)),
    projectId: metadata.projectId ?? metadata.project_id ?? "",
    surface: "desktop",
  };
  if (expected) assertSameWorkspace(expected, native);
  return native;
}

export async function resolveAntigravityProjectForCwd({ home = os.homedir(), cwd } = {}) {
  const target = canonicalCwd(cwd);
  const directory = path.join(home, ".gemini", "config", "projects");
  let entries;
  try {
    const stat = fs.lstatSync(directory);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("invalid");
    entries = fs.readdirSync(directory);
  } catch {
    throw failure("ANTIGRAVITY_PROJECT_MISSING", "No registered Antigravity Desktop project matches this workspace directory");
  }
  const singleMatches = [];
  const primaryMultiMatches = [];
  for (const name of entries) {
    if (!name.endsWith(".json")) continue;
    const id = name.slice(0, -5);
    if (!UUID.test(id)) continue;
    let project;
    try { project = await readAntigravityConfigurationJson(path.join(directory, name)); }
    catch { continue; }
    if (project?.id !== id || project.sidecar !== undefined) continue;
    let folders;
    try { folders = await registeredAntigravityFolders(project, { canonical: canonicalCwd }); }
    catch { continue; }
    if (!folders.has(target)) continue;
    const ordered = [...folders];
    if (ordered.length === 1) singleMatches.push({ projectId: id, folders: ordered });
    else if (ordered[0] === target) primaryMultiMatches.push({ projectId: id, folders: ordered });
  }
  const pool = singleMatches.length ? singleMatches : primaryMultiMatches;
  if (!pool.length) throw failure("ANTIGRAVITY_PROJECT_MISSING", "No registered Antigravity Desktop project matches this workspace directory");
  if (pool.length > 1) throw failure("ANTIGRAVITY_PROJECT_AMBIGUOUS", "Multiple registered Antigravity Desktop projects match this workspace directory");
  return pool[0];
}

const LOOPBACK_ORIGINS = ["127.0.0.1", "localhost", "[::1]"];

function loopbackLanguageServerUrl(address) {
  if (typeof address !== "string") throw failure("ANTIGRAVITY_SIDECAR_REQUIRED", "Antigravity must launch the bridge sidecar before native requests are available");
  const match = address.trim().match(LOOPBACK_HOST);
  const port = match ? Number(match[1]) : 0;
  if (!match || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw failure("ANTIGRAVITY_ENDPOINT_INVALID", "Antigravity language server address must be a local loopback host:port");
  }
  const host = LOOPBACK_ORIGINS.find((origin) => address.trim().toLowerCase().startsWith(`${origin}:`));
  return `http://${host}:${port}`;
}

export async function createAntigravityDesktopConversation(options) {
  try { return await executeCreateConversation(options); }
  catch (error) {
    error.deliveryState ??= "not_sent";
    throw error;
  }
}

async function executeCreateConversation({ cwd: expectedCwd, prompt, title, model, home = os.homedir(), env = process.env, request = fetch, run = execute, readMetadata, beforeDispatch }) {
  if (typeof prompt !== "string" || !prompt.trim() || prompt.length > 32768 || prompt.includes("\0")) {
    throw new Error("Prompt must contain between 1 and 32768 characters without NUL");
  }
  const validatedModel = validateAntigravityModel(model);
  const validatedTitle = validateAntigravityTitle(title);
  if (!env.ANTIGRAVITY_LS_ADDRESS || !env.ANTIGRAVITY_CSRF_TOKEN) {
    throw failure("ANTIGRAVITY_SIDECAR_REQUIRED", "Antigravity must launch the bridge sidecar before native requests are available");
  }
  const baseUrl = loopbackLanguageServerUrl(env.ANTIGRAVITY_LS_ADDRESS);
  const cwd = canonicalCwd(expectedCwd);
  const { projectId, folders } = await resolveAntigravityProjectForCwd({ home, cwd });
  const workspacePaths = folders.length > 1 ? folders : undefined;
  const promptSha256 = crypto.createHash("sha256").update(prompt).digest("hex");
  const nativeObservation = {
    version: 1,
    status: "unavailable",
    code: "ANTIGRAVITY_TRANSCRIPT_UNAVAILABLE",
    promptSha256,
    projectId,
    ...(workspacePaths ? { workspaceSha256: workspaceDigest(workspacePaths) } : {}),
  };
  await beforeDispatch?.(nativeObservation);
  let response;
  try {
    response = await request(`${baseUrl}/product.v1.ConversationService/CreateConversation`, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(30000),
      headers: {
        "Content-Type": "application/json",
        "Connect-Protocol-Version": "1",
        "x-antigravity-csrf-token": env.ANTIGRAVITY_CSRF_TOKEN,
      },
      body: JSON.stringify({
        projectId,
        ...(validatedTitle ? { title: validatedTitle } : {}),
        ...(validatedModel ? { model: validatedModel } : {}),
        prompt: [{ text: prompt }],
      }),
    });
  } catch (cause) {
    const refused = cause?.cause?.code === "ECONNREFUSED" || cause?.code === "ECONNREFUSED";
    const err = failure(refused ? "ANTIGRAVITY_NATIVE_FAILED" : "ANTIGRAVITY_OUTCOME_UNKNOWN",
      refused ? "Antigravity language server refused the connection; no conversation was created" : "Antigravity CreateConversation request did not complete; inspect conversations before retrying");
    err.deliveryState = refused ? "not_sent" : "unknown";
    throw err;
  }
  let text = "";
  try { text = await response.text(); }
  catch {
    throw Object.assign(failure("ANTIGRAVITY_OUTCOME_UNKNOWN", "Antigravity CreateConversation response stream failed; inspect conversations before retrying"), { deliveryState: "unknown" });
  }
  if (!response.ok) {
    const notSent = [400, 401, 403, 404, 405, 415, 422].includes(response.status);
    throw Object.assign(failure("ANTIGRAVITY_NATIVE_REJECTED", `Antigravity CreateConversation failed with HTTP ${response.status}`), { deliveryState: notSent ? "not_sent" : "unknown" });
  }
  let parsed;
  try { parsed = JSON.parse(text); }
  catch {
    throw Object.assign(failure("ANTIGRAVITY_RESPONSE_INVALID", "Antigravity CreateConversation returned invalid JSON; do not automatically resend"), { deliveryState: "unknown" });
  }
  const conversation = parsed?.conversation ?? parsed;
  const conversationId = conversation?.id ?? conversation?.conversationId;
  const returnedProjectId = conversation?.metadata?.projectId ?? projectId;
  if (!UUID.test(conversationId ?? "") || returnedProjectId !== projectId) {
    throw Object.assign(failure("ANTIGRAVITY_METADATA_MISMATCH", "Antigravity CreateConversation returned an invalid conversation or project identity"), { deliveryState: "unknown", ...(UUID.test(conversationId ?? "") ? { conversationId } : {}) });
  }
  const expectedWorkspace = { projectId, cwd, ...(workspacePaths ? { workspacePaths } : {}) };
  const inlineUris = conversation?.metadata?.workspaceUris ?? conversation?.metadata?.workspace_uris;
  let rawMetadata = null;
  try {
    if (inlineUris !== undefined) {
      sanitizeAntigravityMetadata({ conversationId, metadata: { ...conversation.metadata, projectId: returnedProjectId } }, conversationId, expectedWorkspace);
    } else {
      const fetchMetadata = readMetadata ?? ((id) => runAgentApi({ command: "metadata", conversationId: id, home, env, executable: env.ANTIGRAVITY_AGENTAPI_EXE, run }));
      rawMetadata = await fetchMetadata(conversationId);
      sanitizeAntigravityMetadata(rawMetadata, conversationId, expectedWorkspace);
    }
  } catch (verifyError) {
    const mismatch = ["ANTIGRAVITY_METADATA_MISMATCH", "ANTIGRAVITY_WORKSPACE_AMBIGUOUS", "ANTIGRAVITY_CWD_INVALID"].includes(verifyError?.code);
    throw Object.assign(
      failure(mismatch ? "ANTIGRAVITY_WORKSPACE_MISMATCH" : (verifyError?.code ?? "ANTIGRAVITY_METADATA_UNSUPPORTED"),
        mismatch ? "Created Antigravity conversation workspace does not match the requested workspace" : (verifyError?.message ?? "Created Antigravity conversation workspace could not be verified")),
      { deliveryState: "unknown", conversationId },
    );
  }
  const readbackModel = extractNativeModel(parsed) ?? extractNativeModel(rawMetadata);
  return {
    conversationId,
    projectId,
    status: "accepted",
    completed: false,
    surface: "desktop",
    newConversation: true,
    ...(validatedModel ? {
      modelRequested: validatedModel,
      ...(readbackModel ? { model: readbackModel } : {}),
      modelApplied: readbackModel === validatedModel,
    } : {}),
    ...(validatedTitle ? { title: validatedTitle } : {}),
    nativeObservation,
  };
}

export async function runAgentApi(options) {
  try { return await executeAgentApi(options); } catch (error) {
    error.deliveryState ??= "not_sent";
    throw error;
  }
}

async function executeAgentApi({ command, conversationId, prompt, model, title, expectedCwd, home = os.homedir(), env = process.env, executable = env.ANTIGRAVITY_AGENTAPI_EXE, run = execute, list = listAntigravityConversations, beforeDispatch }) {
  if (!UUID.test(conversationId)) throw failure("ANTIGRAVITY_ID_INVALID", "An exact conversation UUID is required");
  if (!["metadata", "send"].includes(command)) throw new Error("Unsupported Antigravity agentapi command");
  if (command === "send" && model !== undefined) throw failure("ANTIGRAVITY_MODEL_SELECTION_UNSUPPORTED", "Antigravity accepts a model on an existing conversation only for messages sent as the user; nothing was sent");
  const validatedTitle = command === "send" ? validateAntigravityTitle(title) : undefined;
  if (!env.ANTIGRAVITY_LS_ADDRESS || !env.ANTIGRAVITY_CSRF_TOKEN) throw failure("ANTIGRAVITY_SIDECAR_REQUIRED", "Antigravity must launch the bridge sidecar before native requests are available");
  if (executable && (!path.isAbsolute(executable) || /\.(bat|cmd|ps1)$/i.test(executable))) throw failure("ANTIGRAVITY_EXECUTABLE_INVALID", "Antigravity agentapi executable must be an absolute native executable path");
  if (!executable && process.platform === "win32") throw failure("ANTIGRAVITY_EXECUTABLE_MISSING", "The Antigravity sidecar must provide ANTIGRAVITY_AGENTAPI_EXE on Windows");
  const invoke = async (args) => {
    let output;
    try {
      output = await run(executable || "agentapi", executable ? ["agentapi", ...args] : args, { env, encoding: "utf8", timeout: 30000, maxBuffer: 1048576, windowsHide: true, shell: false });
    } catch (error) {
      if (typeof error.syscall === "string" && error.syscall.startsWith("spawn")) {
        const advice = ["ENAMETOOLONG", "E2BIG"].includes(error.code) ? "; shorten the prompt, because the escaped command line exceeds the operating system limit" : "";
        throw failure("ANTIGRAVITY_NATIVE_FAILED", `Native Antigravity process could not start (${nativeDiagnostic(error, env, args)}); no message was sent${advice}`);
      }
      const nativeError = failure(error.killed || error.code === "ETIMEDOUT" ? "ANTIGRAVITY_OUTCOME_UNKNOWN" : "ANTIGRAVITY_NATIVE_FAILED", `Native Antigravity request failed (${nativeDiagnostic(error, env, args)}); inspect the original conversation before resending`);
      nativeError.deliveryState = args[0] === "send-message" ? "unknown" : "not_sent";
      throw nativeError;
    }
    let result;
    try { result = JSON.parse(output.stdout); } catch { throw Object.assign(failure("ANTIGRAVITY_RESPONSE_INVALID", "Native Antigravity returned invalid JSON; do not automatically resend"), { deliveryState: args[0] === "send-message" ? "unknown" : "not_sent" }); }
    if (!result || typeof result !== "object" || Array.isArray(result) || result.error || result.success === false) throw Object.assign(failure("ANTIGRAVITY_NATIVE_REJECTED", "Native Antigravity rejected the request"), { deliveryState: args[0] === "send-message" ? "unknown" : "not_sent" });
    return result;
  };
  if (command === "metadata") return invoke(["get-conversation-metadata", conversationId]);
  if (typeof prompt !== "string" || !prompt.trim() || prompt.length > 32768 || prompt.includes("\0")) throw new Error("Prompt must contain between 1 and 32768 characters without NUL");
  const cwd = canonicalCwd(expectedCwd);
  const select = async () => {
    const records = (await list({ home, surface: "desktop", conversationId })).filter((row) => row.conversationId === conversationId);
    if (records.length !== 1) throw failure("ANTIGRAVITY_RECIPIENT_MISSING", "Exact desktop conversation is unavailable or has an ambiguous workspace");
    const row = records[0];
    if (row.surface !== "desktop" || canonicalCwd(row.cwd) !== cwd) throw failure("ANTIGRAVITY_WORKSPACE_MISMATCH", "Conversation workspace does not match the authorized workspace");
    if (!isDeliverableAntigravityStatus(row.status)) throw failure("ANTIGRAVITY_RECIPIENT_STATE_UNKNOWN", "Conversation state cannot be verified; no message was sent");
    return row;
  };
  const before = await select();
  sanitizeAntigravityMetadata(await invoke(["get-conversation-metadata", conversationId]), conversationId, before);
  const nativeObservation = await captureAntigravityObservation({ home, conversationId, prompt, projectId: before.projectId, workspacePaths: before.workspacePaths });
  await beforeDispatch?.(nativeObservation);
  const current = await select();
  assertSameWorkspace(before, current);
  const recipientBusy = current.status !== "CASCADE_RUN_STATUS_IDLE";
  const sendArgs = [
    "send-message",
    ...(validatedTitle ? [`--title=${validatedTitle}`] : []),
    conversationId,
    prompt,
  ];
  await invoke(sendArgs);
  return {
    conversationId,
    status: "accepted",
    completed: false,
    surface: "desktop",
    ...(recipientBusy ? { deliveredWhileBusy: true } : {}),
    ...(validatedTitle ? { title: validatedTitle } : {}),
    nativeObservation,
  };
}
