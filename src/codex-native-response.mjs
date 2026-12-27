import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { scanRollout, isCompressedRollout, rolloutBasePath, asRolloutChange, memoizeCompressedScan } from "./rollout-reader.mjs";
import { fileIdentity, lstatWithDeviceSync, sameFileIdentity } from "./file-identity.mjs";
import { findRolloutSegments, resolveCodexSessions, confirmsDesktopTask, isLegacyCliSession, assertRolloutSetStable, retryRolloutRead } from "./rollout-segments.mjs";
import { homeDir } from "./platform.mjs";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const MAX_ROLLOUT_BYTES = 16 * 1024 * 1024;
const MAX_REPLY_BYTES = 1024 * 1024;
const MAX_CACHED_RECORD_BYTES = 1024 * 1024;
const DESKTOP_ORIGINATORS = new Set(["Codex Desktop", "codex_work_desktop"]);
const COMPLETED = new Set(["task_complete", "task_completed", "turn_complete", "turn_completed"]);
const STARTED = new Set(["task_started", "turn_started"]);
const ABORTED = new Set(["task_aborted", "turn_aborted"]);
const FAILED = new Set([...ABORTED, "task_failed", "turn_failed"]);

function object(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function unavailable(reason) {
  return { status: "unavailable", reason: reason?.message ?? String(reason) };
}

function validationError(message, check, fields = {}) {
  const details = Object.entries({ check, ...fields }).map(([key, value]) => `${key}=${value}`).join("; ");
  return new Error(`${message} [${details}]`);
}

const FAILURE_CAUSES = [
  [/usage limit|usage_limit/i, "Codex stopped because its account reached the usage limit. Wait for the reset before sending more work"],
  [/access token could not be refreshed|logged out|unauthorized/i, "Codex stopped because its account needs to sign in again"],
  [/network permission was revoked/i, "Codex stopped because the app withdrew its network permission"],
  [/flagged for possible/i, "Codex stopped because the request was flagged by its safety check"],
];

function failedEvent(payload) {
  return Boolean(FAILED.has(payload.type) || payload.error || ["failed", "aborted", "interrupted"].includes(payload.status));
}

function failureCause(failures) {
  const text = failures.map(({ record: { payload: { error } } }) => typeof error === "string" ? error : [error?.message, error?.codex_error_info].filter((value) => typeof value === "string").join(" ")).join(" ");
  return FAILURE_CAUSES.find(([pattern]) => pattern.test(text))?.[1]
    ?? (failures.some(({ record }) => ABORTED.has(record.payload.type)) ? "The Codex turn was stopped before it finished" : null);
}

function recordOffsets(entries) {
  return entries.slice(0, 3).map(({ start }) => start).join(",") || "none";
}

function configuredSessions(env) {
  const configuredHome = env.CODEX_HOME || path.join(homeDir(env), ".codex");
  if (!path.isAbsolute(configuredHome)) throw new Error("The configured Codex home must be absolute");
  const homeStatus = fs.lstatSync(configuredHome);
  if (!homeStatus.isDirectory() || homeStatus.isSymbolicLink()) throw new Error("The configured Codex home is not a regular directory");
  const configured = path.join(configuredHome, "sessions");
  const sessions = resolveCodexSessions(configuredHome, env);
  if (sessions !== configured) return sessions;
  const status = fs.lstatSync(sessions);
  if (!status.isDirectory() || status.isSymbolicLink()) throw new Error("The Codex sessions path is not a regular directory");
  const canonicalHome = fs.realpathSync.native(configuredHome);
  const canonicalSessions = fs.realpathSync.native(sessions);
  const relative = path.relative(canonicalHome, canonicalSessions);
  if (relative.startsWith("..") || path.isAbsolute(relative)) throw new Error("The Codex sessions path escapes the configured home");
  return canonicalSessions;
}

function findRollouts(threadId, env) {
  const sessions = configuredSessions(env);
  return findRolloutSegments(sessions, threadId).map((file) => ({ file, sessions }));
}

function pathIdentity(candidate, kind) {
  const status = lstatWithDeviceSync(candidate, { bigint: true });
  if ((kind === "file" ? !status.isFile() : !status.isDirectory()) || status.isSymbolicLink()) throw new Error(`The Codex rollout ${kind === "file" ? "file" : "ancestor"} is not regular`);
  return { path: candidate, ...fileIdentity(status) };
}

function capturePathBoundary(file, sessions) {
  try {
    return readPathBoundary(file, sessions);
  } catch (error) {
    throw asRolloutChange(error, "The Codex rollout changed while reading");
  }
}

function readPathBoundary(file, sessions) {
  const resolvedFile = fs.realpathSync.native(file);
  const relative = path.relative(sessions, resolvedFile);
  if (relative.startsWith("..") || path.isAbsolute(relative) || path.relative(file, resolvedFile)) throw new Error("The Codex rollout path escapes its sessions directory");
  const ancestors = [];
  let current = path.dirname(file);
  for (;;) {
    const resolved = fs.realpathSync.native(current);
    const within = path.relative(sessions, resolved);
    if (within.startsWith("..") || path.isAbsolute(within) || path.relative(current, resolved)) throw new Error("A Codex rollout ancestor redirects outside its sessions directory");
    ancestors.push(pathIdentity(current, "directory"));
    if (!path.relative(sessions, current)) break;
    const parent = path.dirname(current);
    if (parent === current) throw new Error("The Codex rollout path has no sessions ancestor");
    current = parent;
  }
  return { file: pathIdentity(file, "file"), ancestors };
}

function samePathBoundary(expected, current) {
  return sameFileIdentity(expected.file, current.file) &&
    expected.ancestors.length === current.ancestors.length && expected.ancestors.every((entry, index) =>
      entry.path === current.ancestors[index].path && sameFileIdentity(entry, current.ancestors[index]));
}

function readStable(found, maxBytes, { threadId, turnId, afterOffset = 0, prefixSize, dispatchOutputs, dispatchAfterOffset = afterOffset, dispatchOperation = "send_message_to_thread" } = {}) {
  return readStableOnce(found, maxBytes, { threadId, turnId, afterOffset, prefixSize, dispatchOutputs, dispatchAfterOffset, dispatchOperation });
}

function readStableRolloutSet(threadId, env, readSegments) {
  return retryRolloutRead(() => {
    const snapshots = readSegments(findRollouts(threadId, env));
    assertRolloutSetStable(snapshots[0].sessions, threadId, snapshots);
    return snapshots;
  });
}

function readStableOnce(found, maxBytes, options) {
  const { file, sessions } = found;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > MAX_ROLLOUT_BYTES) throw new Error("The Codex rollout read limit is invalid");
  const beforeBoundary = capturePathBoundary(file, sessions);
  const key = crypto.createHash("sha256").update(JSON.stringify({ maxBytes, ...options })).digest("hex");
  const scanned = memoizeCompressedScan(file, `native:${key}`, () => scanSegment(file, maxBytes, options), { keep: (value) => value.retainedBytes <= MAX_CACHED_RECORD_BYTES });
  const afterBoundary = capturePathBoundary(file, sessions);
  if (!samePathBoundary(beforeBoundary, afterBoundary) || !sameFileIdentity(scanned.identity, beforeBoundary.file)) {
    throw new Error("The Codex rollout changed while reading");
  }
  return { ...scanned, file, sessions };
}

function retainedTurnRecord(record) {
  const { type, payload } = record;
  if (type === "turn_context") return record;
  if (type === "response_item") {
    return payload.type === "message" || payload.type === "function_call_output" && payload.namespace === "codex_app" ? record : null;
  }
  if (type !== "event_msg") return null;
  if (payload.type === "item_completed" && object(payload.item) && payload.item.type !== "AgentMessage") {
    const { id, type: itemType, phase } = payload.item;
    return { ...record, payload: { ...payload, item: { id, type: itemType, phase } } };
  }
  return payload.type === "item_completed" || payload.type === "user_message" || STARTED.has(payload.type) || COMPLETED.has(payload.type) || failedEvent(payload)
    ? record : null;
}

function userInput(record) {
  return record.type === "response_item" && record.payload.type === "message" && record.payload.role === "user" ||
    record.type === "event_msg" && record.payload.type === "user_message";
}

function nativeInstruction(record, operation) {
  return record.type === "response_item" && record.payload.type === "function_call_output" &&
    record.payload.namespace === "codex_app" && (record.payload.name === operation || record.payload.name === "send_message_to_thread");
}

function scanSegment(file, maxBytes, { threadId, turnId, afterOffset, prefixSize, dispatchOutputs, dispatchAfterOffset, dispatchOperation = "send_message_to_thread" }) {
  const records = [];
  const dispatches = [];
  const digest = crypto.createHash("sha256");
  let session, latestContext, retainedBytes = 0, turnBeforeWatermark = false;
  let turnActive = false, superseded = false, interruption, selectedCwd;
  const snapshot = scanRollout(file, {
    maxRecordBytes: maxBytes,
    onChunk(chunk, offset) {
      // Verify every byte of the pre-send prefix without keeping it in memory.
      const length = prefixSize === undefined ? chunk.length : Math.max(0, Math.min(chunk.length, prefixSize - offset));
      if (length) digest.update(chunk.subarray(0, length));
    },
    onRecord(record, start, bytes) {
      if (record.type === "session_meta") {
        if (session) throw new Error("The Codex rollout has ambiguous session identity");
        const { id, originator, source, cwd } = record.payload;
        session = { id, originator, source, cwd };
      }
      if (record.type === "turn_context") latestContext = { turn_id: record.payload.turn_id, cwd: record.payload.cwd };
      const entry = { record, start };
      if (start >= dispatchAfterOffset && dispatchOutputs && record.type === "response_item" && record.payload.type === "function_call_output" &&
          record.payload.namespace === "codex_app" && record.payload.name === dispatchOperation && dispatchOutputs.includes(record.payload.output)) {
        const metadata = record.payload.internal_chat_message_metadata_passthrough;
        const selectedTurnId = record.payload.turn_id ?? metadata?.turn_id ?? record.payload.root_turn_id ?? metadata?.root_turn_id;
        if (!UUID.test(selectedTurnId) || !recordBelongsToTurn(entry, threadId, selectedTurnId)) throw new Error("The native dispatch has no consistent turn identity");
        dispatches.push({ turnId: selectedTurnId, start });
        if (dispatches.length > 1) throw new Error("Multiple post-send native dispatches match the reply receipt");
      }
      const selected = turnId && recordBelongsToTurn(entry, threadId, turnId);
      const begins = record.type === "turn_context" || record.type === "event_msg" && STARTED.has(record.payload.type);
      if (interruption) {
        const matches = recordBelongsToTurn(entry, threadId, interruption.id);
        if (matches && !interruption.context && record.type === "turn_context" && record.payload.cwd === selectedCwd) {
          interruption.context = true;
        } else {
          if (!matches || !interruption.context || record.type !== "event_msg" ||
              record.payload.type !== "turn_aborted" || record.payload.reason !== "user_cancelled") superseded = true;
          interruption = undefined;
        }
      } else if (turnActive && !selected) {
        const dispatched = dispatches[0]?.turnId === turnId;
        if (dispatched && dispatchOperation === "create_thread" && record.type === "event_msg" && STARTED.has(record.payload.type) &&
            UUID.test(record.payload.turn_id) && recordBelongsToTurn(entry, threadId, record.payload.turn_id) && selectedCwd) {
          interruption = { id: record.payload.turn_id, context: false };
        } else if (begins || dispatched && (userInput(record) || nativeInstruction(record, dispatchOperation))) superseded = true;
      }
      if (selected) {
        if (record.type === "turn_context") selectedCwd = record.payload.cwd;
        if (begins) turnActive = true;
        if (record.type === "event_msg" && (COMPLETED.has(record.payload.type) || failedEvent(record.payload))) turnActive = false;
        if (start < afterOffset) turnBeforeWatermark = true;
        const retained = retainedTurnRecord(record);
        if (!retained) return;
        retainedBytes += retained === record ? bytes : Buffer.byteLength(JSON.stringify(retained));
        if (retainedBytes > maxBytes) throw new Error(`The selected native turn exceeds the ${maxBytes}-byte retained-record limit`);
        records.push({ record: retained, start });
      }
    },
  });
  return { ...snapshot, records, dispatches, superseded: superseded || Boolean(interruption), retainedBytes, session, latestContext, turnBeforeWatermark, prefixSha256: digest.digest("hex") };
}

function canonicalDirectory(value, label) {
  if (typeof value !== "string" || !path.isAbsolute(value)) throw new Error(`${label} is missing or invalid`);
  const status = fs.lstatSync(value);
  if (!status.isDirectory() || status.isSymbolicLink()) throw new Error(`${label} is not a regular directory`);
  return fs.realpathSync.native(value);
}

function validateIdentity({ session }, threadId, expectedCwd, desktopEvidence) {
  if (!session) throw new Error("The Codex rollout is missing its session identity");
  const desktop = DESKTOP_ORIGINATORS.has(session.originator) && session.source === "vscode";
  const adopted = isLegacyCliSession(session) && confirmsDesktopTask(desktopEvidence, threadId, expectedCwd);
  if (session.id !== threadId || (!desktop && !adopted)) throw new Error("The rollout does not confirm the exact native Codex Desktop task");
  if (typeof session.cwd !== "string" || !path.isAbsolute(session.cwd)) throw new Error("The original rollout workspace is missing or invalid");
}

function validateSession(snapshot, threadId, expectedCwd, desktopEvidence) {
  validateIdentity(snapshot, threadId, expectedCwd, desktopEvidence);
  // Current cwd comes from independently inspected native Desktop metadata.
  if (canonicalDirectory(snapshot.latestContext ? snapshot.latestContext.cwd : snapshot.session.cwd, "The rollout workspace") !== expectedCwd) throw new Error("The rollout workspace does not match the selected native task");
}

function uniqueTurn(snapshots) {
  const selected = snapshots.filter((snapshot) => snapshot.records.length);
  if (selected.length !== 1) throw new Error(selected.length
    ? "The native turn spans multiple rollout segments or has ambiguous copies; response withheld"
    : "No rollout segment contains the selected native turn");
  return selected[0];
}

function segmentMark(marks, file) {
  return marks.find((mark) => rolloutBasePath(mark.file) === rolloutBasePath(file));
}

function validSegmentMarks(marks, watermark) {
  return Array.isArray(marks) && marks.length && marks.length <= 64 && marks.every((mark) => object(mark) && typeof mark.file === "string") &&
    new Set(marks.map((mark) => rolloutBasePath(mark.file))).size === marks.length &&
    marks.some((mark) => mark.file === watermark.file && mark.size === watermark.size && mark.prefixSha256 === watermark.prefixSha256);
}

function assertMarkedPrefix(snapshot, mark) {
  const sameStorage = isCompressedRollout(snapshot.file) === isCompressedRollout(mark.file);
  if ((sameStorage && !sameFileIdentity(snapshot.identity, mark.identity)) || snapshot.size < mark.size) throw new Error("The selected native task rollout identity changed after dispatch");
  if (snapshot.prefixSha256 !== mark.prefixSha256) throw new Error("The pre-send Codex rollout history changed after dispatch");
}

function delegationOutputs(executorThreadId, prompt) {
  const escaped = prompt.replace(/[&<>]/g, (character) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[character]);
  // Older Desktop rollouts stored raw text; current builds escape XML text content.
  return [prompt, escaped].map((text) => `<codex_delegation>\n  <source_thread_id>${executorThreadId}</source_thread_id>\n  <input>${text}</input>\n</codex_delegation>`);
}

function normalizedText(value) {
  return value.replace(/\r\n?/g, "\n").normalize("NFC");
}

export function replyHash(text) {
  return crypto.createHash("sha256").update(normalizedText(text), "utf8").digest("hex");
}

function recordBelongsToTurn(entry, threadId, turnId) {
  const payload = entry.record.payload;
  const metadata = object(payload.internal_chat_message_metadata_passthrough) ? payload.internal_chat_message_metadata_passthrough : {};
  // root_turn_id describes causal ancestry and may belong to another thread.
  // Only older records without explicit turn IDs use it as their identity.
  const explicitTurns = [payload.turn_id, metadata.turn_id].filter((value) => value !== undefined);
  const turnFields = explicitTurns.length ? explicitTurns
    : [payload.root_turn_id, metadata.root_turn_id].filter((value) => value !== undefined);
  if (!turnFields.includes(turnId)) return false;
  if (turnFields.some((value) => value !== turnId)) throw validationError("The native response contains contradictory turn identity", "turn_identity", { recordByte: entry.start });
  const threadFields = [payload.thread_id, metadata.thread_id].filter((value) => value !== undefined);
  if (threadFields.some((value) => value !== threadId)) throw validationError("The native response contains contradictory task identity", "task_identity", { recordByte: entry.start });
  return true;
}

function responseItemText(entry) {
  const { payload } = entry.record;
  const invalidPart = Array.isArray(payload.content)
    ? payload.content.findIndex((item) => !object(item) || item.type !== "output_text" || typeof item.text !== "string") : "not_array";
  if (invalidPart !== -1) {
    throw validationError("The native final response contains unsupported content", "response_content", { responseItemByte: entry.start, contentPart: invalidPart });
  }
  return payload.content.map((item) => item.text).join("");
}

function completedEventText(entry) {
  const item = entry.record.payload.item;
  if (!object(item) || item.type !== "AgentMessage" || item.phase !== "final_answer") return null;
  const invalidPart = Array.isArray(item.content)
    ? item.content.findIndex((part) => !object(part) || part.type !== "Text" || typeof part.text !== "string") : "not_array";
  if (invalidPart !== -1) {
    throw validationError("The native completed assistant item contains unsupported content", "completed_content", { completedEventByte: entry.start, contentPart: invalidPart });
  }
  return item.content.map((part) => part.text).join("");
}

function completedMemoryCitation(item) {
  const citation = item.memory_citation;
  if (!object(citation) || !Array.isArray(citation.entries) || !Array.isArray(citation.rolloutIds)) return null;
  const singleLine = (value) => typeof value === "string" && !/[\r\n<>]/.test(value);
  if (citation.entries.some((entry) => !object(entry) || !singleLine(entry.path) || !entry.path || !singleLine(entry.note) ||
      !Number.isSafeInteger(entry.lineStart) || entry.lineStart < 1 || !Number.isSafeInteger(entry.lineEnd) || entry.lineEnd < entry.lineStart) ||
      citation.rolloutIds.some((id) => typeof id !== "string" || !UUID.test(id))) return null;
  const entries = citation.entries.map((entry) => `${entry.path}:${entry.lineStart}-${entry.lineEnd}|note=[${entry.note}]`).join("\n");
  const rolloutIds = citation.rolloutIds.join("\n");
  return `<oai-mem-citation>\n<citation_entries>\n${entries ? `${entries}\n` : ""}</citation_entries>\n<rollout_ids>\n${rolloutIds ? `${rolloutIds}\n` : ""}</rollout_ids>\n</oai-mem-citation>`;
}

function correlateDispatch(turns, contexts, end, superseded, { operation = "send_message_to_thread", outputs, existingTurn, afterOffset = 0, executorThreadId }) {
  const instructions = turns.filter(({ record }) => nativeInstruction(record, operation));
  const sends = instructions.filter(({ record }) => record.payload.name === operation);
  const matches = sends.filter(({ record, start }) => start >= afterOffset && outputs.includes(record.payload.output));
  const dispatch = matches[0];
  const context = contexts[0];
  if (matches.length !== 1 || !context || context.start >= dispatch.start || dispatch.start >= end ||
      (existingTurn && context.start >= afterOffset) || (!existingTurn && instructions[0] !== dispatch) || (operation === "create_thread" && sends.length !== 1)) {
    throw validationError("The newly observed turn is not correlated to the exact native dispatch", "dispatch_correlation", {
      count: matches.length, dispatchBytes: recordOffsets(matches), contextByte: context?.start ?? "none", completionByte: end,
    });
  }
  if (superseded) {
    throw validationError("Another native turn or input superseded the dispatch before completion", "dispatch_superseded");
  }
  if (turns.some(({ record, start }) => start > dispatch.start && userInput(record))) {
    throw validationError("New user input superseded the native dispatch in the active turn", "dispatch_superseded");
  }
  if (!existingTurn && instructions.slice(1).some(({ record, start }) =>
      start >= end || record.payload.name !== "send_message_to_thread" || !isClaudeRelay(record.payload.output, executorThreadId))) {
    throw validationError("Another native instruction superseded the dispatch", "dispatch_superseded");
  }
  return dispatch;
}

function isClaudeRelay(output, executorThreadId) {
  const prefix = `<codex_delegation>\n  <source_thread_id>${executorThreadId}</source_thread_id>\n  <input>`;
  const suffix = "</input>\n</codex_delegation>";
  if (typeof output !== "string" || !output.startsWith(prefix) || !output.endsWith(suffix)) return false;
  const input = output.slice(prefix.length, -suffix.length);
  if (/^\[message from Claude session [^\]\r\n]+\]\n/.test(input)) return true;
  const notice = /^\[Bridge notification about Claude reply observation; not a Claude reply\]\n\n\[Bridge delivery status: (?:CLAUDE_REPLY_INTERRUPTED|CLAUDE_RECIPIENT_API_ERROR)\]\nMessage id: ([^\n]+)\n\S/.exec(input);
  return notice !== null && UUID.test(notice[1]);
}

function inspectTurnRecords(records, threadId, turnId, cwd, { requireDispatch, superseded = false } = {}) {
  const turns = records.filter((entry) => recordBelongsToTurn(entry, threadId, turnId));
  const starts = turns.filter(({ record }) => record.type === "event_msg" && STARTED.has(record.payload.type));
  const contexts = turns.filter(({ record }) => record.type === "turn_context");
  const completions = turns.filter(({ record }) => record.type === "event_msg" && COMPLETED.has(record.payload.type));
  const failures = turns.filter(({ record }) => record.type === "event_msg" && failedEvent(record.payload));
  const lifecycleError = (check, fields) => validationError("The native turn lifecycle is missing, ambiguous, failed, or out of order", check, fields);
  if (requireDispatch && failures.length) {
    correlateDispatch(turns, contexts, Math.min(failures[0].start, completions[0]?.start ?? Infinity), superseded, requireDispatch);
  }
  if (failures.length) {
    throw validationError(failureCause(failures) ?? "The Codex turn failed without a recognized cause", "lifecycle_failure", { count: failures.length, eventBytes: recordOffsets(failures) });
  }
  for (const [kind, entries] of [["start", starts], ["context", contexts], ["completion", completions]]) {
    if (entries.length !== 1 && (kind !== "context" || !entries.length)) throw lifecycleError(`lifecycle_${kind}_count`, { count: entries.length, recordBytes: recordOffsets(entries) });
  }
  if (contexts.some((entry) => !isDeepStrictEqual(entry.record.payload, contexts[0].record.payload))) {
    throw lifecycleError("lifecycle_context_changed", { count: contexts.length, recordBytes: recordOffsets(contexts) });
  }
  if (canonicalDirectory(contexts[0].record.payload.cwd, "The observed turn workspace") !== cwd) {
    throw lifecycleError("lifecycle_workspace", { contextByte: contexts[0].start });
  }
  if (contexts.some((entry) => starts[0].start >= entry.start || entry.start >= completions[0].start)) {
    throw lifecycleError("lifecycle_order", { startByte: starts[0].start, contextByte: contexts[0].start, completionByte: completions[0].start });
  }

  const dispatch = requireDispatch && correlateDispatch(turns, contexts, completions[0].start, superseded, requireDispatch);

  const allAssistantEntries = turns.filter(({ record }) => record.type === "response_item" && record.payload.type === "message" && record.payload.role === "assistant");
  const finalEntries = allAssistantEntries.filter(({ record }) => record.payload.phase === "final_answer");
  if (!finalEntries.length && allAssistantEntries.length) throw validationError("The completed native turn has assistant items but no final assistant reply", "missing_final_phase", {
    count: allAssistantEntries.length, responseItemBytes: recordOffsets(allAssistantEntries),
  });
  const assistantItems = [];
  const ids = new Map();
  for (const entry of finalEntries) {
    const { payload } = entry.record;
    if (typeof payload.id !== "string" || !payload.id.trim() || ids.has(payload.id) ||
        entry.start <= (dispatch?.start ?? contexts[0].start) || entry.start >= completions[0].start) {
      const check = typeof payload.id !== "string" || !payload.id.trim() ? "response_item_id_missing" : ids.has(payload.id) ? "response_item_id_duplicate" : "response_item_order";
      throw validationError("The native final response item identity is missing, duplicated, or out of order", check, {
        responseItemByte: entry.start, previousItemByte: ids.get(payload.id)?.start ?? "none",
        afterByte: dispatch?.start ?? contexts[0].start, completionByte: completions[0].start,
      });
    }
    ids.set(payload.id, entry);
    const text = responseItemText(entry);
    if (!text.trim()) throw validationError("The native final response item is empty", "response_item_empty", { responseItemByte: entry.start });
    assistantItems.push({ id: payload.id, text });
  }

  const eventItems = new Map();
  for (const entry of turns) {
    const { record, start } = entry;
    if (record.type !== "event_msg" || record.payload.type !== "item_completed") continue;
    const eventItem = record.payload.item;
    if (ids.has(eventItem?.id) && (eventItem.type !== "AgentMessage" || eventItem.phase !== "final_answer")) {
      throw validationError("The native assistant item representations conflict in type or phase", "assistant_representation_type_phase", {
        responseItemByte: ids.get(eventItem.id).start, completedEventByte: start,
      });
    }
    const text = completedEventText(entry);
    if (text === null) continue;
    const id = record.payload.item.id;
    if (typeof id !== "string" || !id.trim() || eventItems.has(id) || start <= contexts[0].start || start >= completions[0].start) {
      const check = typeof id !== "string" || !id.trim() ? "completed_item_id_missing" : eventItems.has(id) ? "completed_item_id_duplicate" : "completed_item_order";
      throw validationError("The native completed assistant item identity is missing, duplicated, or out of order", check, {
        completedEventByte: start, previousEventByte: eventItems.get(id)?.start ?? "none",
        contextByte: contexts[0].start, completionByte: completions[0].start,
      });
    }
    eventItems.set(id, { text, start, memoryCitation: completedMemoryCitation(eventItem), asynchronous: eventItem.delivery === "async" });
  }
  for (const item of assistantItems) {
    const event = eventItems.get(item.id);
    if (event && event.text !== item.text && (!event.memoryCitation || event.text + event.memoryCitation !== item.text)) throw validationError("The native assistant item representations conflict", "assistant_representation_text", {
      responseItemByte: ids.get(item.id).start, completedEventByte: eventItems.get(item.id).start,
    });
  }
  for (const [id, event] of eventItems) {
    if (!ids.has(id) && !event.asynchronous) throw validationError("The native completed assistant item has no matching authoritative response item", "authoritative_response_missing", { completedEventByte: event.start });
  }

  const text = assistantItems.map((item) => item.text).join("\n\n");
  if (Buffer.byteLength(text, "utf8") > MAX_REPLY_BYTES) throw new Error("The native final response exceeds the bounded reply limit");
  return {
    status: assistantItems.length ? "completed" : "completed_no_reply",
    threadId,
    turnId,
    source: "codex_desktop_rollout",
    assistantItems,
    text,
    replySha256: replyHash(text),
  };
}

export function captureCodexRolloutWatermark({ threadId, expectedCwd, desktopEvidence }, { env = process.env, maxRolloutBytes = MAX_ROLLOUT_BYTES } = {}) {
  let discovered = false;
  try {
    const cwd = canonicalDirectory(expectedCwd, "The selected native task workspace");
    const snapshots = readStableRolloutSet(threadId, env, (found) => {
      discovered = true;
      return found.map((entry) => readStable(entry, maxRolloutBytes));
    });
    for (const snapshot of snapshots) validateIdentity(snapshot, threadId, cwd, desktopEvidence);
    const matches = snapshots.length === 1 ? snapshots : snapshots.filter((snapshot) =>
      desktopEvidence?.latestTurnId && snapshot.latestContext?.turn_id === desktopEvidence.latestTurnId);
    if (matches.length !== 1) throw new Error("Multiple rollouts require an unambiguous current native Desktop turn");
    const selected = matches[0];
    validateSession(selected, threadId, cwd, desktopEvidence);
    const mark = ({ file, size, prefixSha256, identity }) => ({ file, size, prefixSha256, identity });
    return { status: "available", threadId, cwd, ...mark(selected), segments: snapshots.map(mark) };
  } catch (error) {
    const absent = !discovered && (error.code === "ENOENT" || !UUID.test(threadId) || error.message.includes("check=rollout_discovery"));
    return { ...unavailable(error), ...(!absent ? { blockDispatch: true } : {}) };
  }
}

// Creation has no pre-send rollout: the confirmed fresh thread ID is its boundary.
// Require the exact create_thread dispatch, executor and prompt rather than
// treating any later turn in that thread as the delegated reply.
export function readCodexNativeCreationResponse({ threadId, turnId, expectedCwd, executorThreadId, prompt, desktopEvidence }, { env = process.env, maxRolloutBytes = MAX_ROLLOUT_BYTES } = {}) {
  let resolvedTurnId = turnId ?? null;
  let dispatchObserved = false;
  try {
    if (!UUID.test(threadId) || (resolvedTurnId !== null && !UUID.test(resolvedTurnId)) || !UUID.test(executorThreadId)) throw new Error("The native creation response identity is invalid");
    if (typeof prompt !== "string" || !prompt.length) throw new Error("The exact creation prompt is unavailable");
    const cwd = canonicalDirectory(expectedCwd, "The created native task workspace");
    const outputs = delegationOutputs(executorThreadId, prompt);
    if (resolvedTurnId === null) {
      const scanSnapshots = readStableRolloutSet(threadId, env, (found) => found.map((entry) => {
        const snapshot = readStable(entry, maxRolloutBytes, { threadId, dispatchOutputs: outputs, dispatchAfterOffset: 0, dispatchOperation: "create_thread" });
        validateIdentity(snapshot, threadId, cwd, desktopEvidence);
        return snapshot;
      }));
      const matches = scanSnapshots.flatMap((snapshot) => snapshot.dispatches.map((dispatch) => ({ snapshot, dispatch })));
      if (!matches.length) return { status: "pending", threadId, turnId: null, source: "codex_desktop_rollout", assistantItems: [], text: "", replySha256: null };
      if (matches.length !== 1) throw new Error("Multiple native dispatches match the creation receipt");
      validateSession(matches[0].snapshot, threadId, cwd, desktopEvidence);
      resolvedTurnId = matches[0].dispatch.turnId;
      dispatchObserved = true;
    }
    const snapshots = readStableRolloutSet(threadId, env, (found) => {
      let retainedBytes = 0;
      return found.map((entry) => {
        const snapshot = readStable(entry, maxRolloutBytes, { threadId, turnId: resolvedTurnId, dispatchOutputs: outputs, dispatchOperation: "create_thread" });
        retainedBytes += snapshot.retainedBytes;
        if (retainedBytes > maxRolloutBytes) throw new Error("The native turn exceeds the retained-record limit across segments");
        validateIdentity(snapshot, threadId, cwd, desktopEvidence);
        return snapshot;
      });
    });
    const selected = uniqueTurn(snapshots);
    validateSession(selected, threadId, cwd, desktopEvidence);
    const dispatches = snapshots.flatMap((snapshot) => snapshot.dispatches);
    if (dispatches.length > 1) throw new Error("Multiple native dispatches match the creation receipt");
    dispatchObserved = dispatches[0]?.turnId === resolvedTurnId;
    return inspectTurnRecords(selected.records, threadId, resolvedTurnId, cwd, {
      requireDispatch: { operation: "create_thread", outputs, executorThreadId },
      superseded: selected.superseded,
    });
  } catch (error) {
    return { ...unavailable(error), ...(dispatchObserved ? { dispatchObserved: true } : {}), threadId, turnId: resolvedTurnId, source: "codex_desktop_rollout", assistantItems: [], text: "", replySha256: null };
  }
}

export function resolveCodexNativeCreationResponse(binding, observe = readCodexNativeCreationResponse) {
  const seen = observe(binding);
  if (!binding.turnId || seen.dispatchObserved === true || seen.status === "completed" || seen.status === "completed_no_reply") return seen;
  return observe({ ...binding, turnId: null });
}

export function inspectCodexNativeTurn({ threadId, turnId, expectedCwd, desktopEvidence }, { env = process.env, maxRolloutBytes = MAX_ROLLOUT_BYTES } = {}) {
  try {
    if (!UUID.test(threadId) || !UUID.test(turnId)) throw new Error("The native turn identity is invalid");
    const cwd = canonicalDirectory(expectedCwd, "The selected native task workspace");
    const snapshots = readStableRolloutSet(threadId, env, (found) => {
      let retainedBytes = 0;
      return found.map((entry) => {
        const snapshot = readStable(entry, maxRolloutBytes, { threadId, turnId });
        retainedBytes += snapshot.retainedBytes;
        if (retainedBytes > maxRolloutBytes) throw new Error("The native turn exceeds the retained-record limit across segments");
        return snapshot;
      });
    });
    for (const snapshot of snapshots) validateIdentity(snapshot, threadId, cwd, desktopEvidence);
    const selected = uniqueTurn(snapshots);
    validateSession(selected, threadId, cwd, desktopEvidence);
    return inspectTurnRecords(selected.records, threadId, turnId, cwd);
  } catch (error) {
    return { ...unavailable(error), threadId, turnId, source: "codex_desktop_rollout", assistantItems: [], text: "", replySha256: null };
  }
}

export function resolveCodexNativeDispatchResponse(binding, { env = process.env, maxRolloutBytes = MAX_ROLLOUT_BYTES } = {}) {
  const { threadId, expectedCwd, executorThreadId, prompt, watermark, desktopEvidence } = binding;
  let turnId = null;
  try {
    if (!UUID.test(threadId) || !UUID.test(executorThreadId) || typeof prompt !== "string" || !prompt.length) throw new Error("The native dispatch identity is invalid");
    if (!object(watermark) || watermark.status !== "available" || watermark.threadId !== threadId) throw new Error("No trusted pre-send rollout watermark is available");
    const cwd = canonicalDirectory(expectedCwd, "The selected native task workspace");
    if (watermark.cwd !== cwd) throw new Error("The selected native task workspace changed after dispatch");
    const marks = watermark.segments ?? [watermark];
    if (!validSegmentMarks(marks, watermark) || marks.some((mark) => !Number.isSafeInteger(mark.size) || mark.size < 1)) throw new Error("The pre-send segment watermarks are invalid");
    const outputs = delegationOutputs(executorThreadId, prompt);
    const snapshots = readStableRolloutSet(threadId, env, (found) => {
      if (marks.some((mark) => !segmentMark(found, mark.file))) throw new Error("A pre-send rollout segment disappeared after dispatch");
      return found.map((entry) => {
        const mark = segmentMark(marks, entry.file);
        const snapshot = readStable(entry, maxRolloutBytes, { threadId, afterOffset: mark?.size ?? 0, prefixSize: mark?.size, dispatchOutputs: outputs });
        if (mark) assertMarkedPrefix(snapshot, mark);
        validateIdentity(snapshot, threadId, cwd, desktopEvidence);
        return snapshot;
      });
    });
    const matches = snapshots.flatMap((snapshot) => snapshot.dispatches.map((dispatch) => ({ snapshot, dispatch })));
    if (!matches.length) return { status: "pending", threadId, turnId: null, text: "", assistantItems: [], replySha256: null };
    if (matches.length !== 1) throw new Error("Multiple post-send native dispatches match the reply receipt");
    validateSession(matches[0].snapshot, threadId, cwd, desktopEvidence);
    turnId = matches[0].dispatch.turnId;
    const result = readCodexNativeTurnResponse({ ...binding, turnId }, { env, maxRolloutBytes });
    if (result.status === "unavailable" && result.dispatchObserved && /check=lifecycle_completion_count; count=0;/.test(result.reason)) {
      return { status: "pending", threadId, turnId, dispatchObserved: true, text: "", assistantItems: [], replySha256: null };
    }
    return result;
  } catch (error) {
    return { ...unavailable(error), threadId, turnId, source: "codex_desktop_rollout", assistantItems: [], text: "", replySha256: null };
  }
}

export function readCodexNativeTurnResponse({ threadId, turnId, previousTurnId, expectedCwd, executorThreadId, prompt, watermark, desktopEvidence }, { env = process.env, maxRolloutBytes = MAX_ROLLOUT_BYTES } = {}) {
  let dispatchObserved = false;
  try {
    if (!UUID.test(threadId) || !UUID.test(turnId) || !UUID.test(executorThreadId)) throw new Error("The native response identity is invalid");
    if (typeof prompt !== "string" || !prompt.length) throw new Error("The exact dispatched prompt is unavailable");
    if (!object(watermark) || watermark.status !== "available" || watermark.threadId !== threadId) throw new Error("No trusted pre-send rollout watermark is available");
    const cwd = canonicalDirectory(expectedCwd, "The selected native task workspace");
    if (watermark.cwd !== cwd) throw new Error("The selected native task workspace changed after dispatch");
    const marks = watermark.segments ?? [watermark];
    if (!validSegmentMarks(marks, watermark)) throw new Error("The pre-send segment watermarks are invalid");
    for (const mark of marks) if (!Number.isSafeInteger(mark.size) || mark.size < 1) throw new Error("The pre-send rollout watermark size is invalid");
    const outputs = delegationOutputs(executorThreadId, prompt);
    const snapshots = readStableRolloutSet(threadId, env, (found) => {
      if (marks.some((mark) => !segmentMark(found, mark.file))) throw new Error("A pre-send rollout segment disappeared after dispatch");
      let retainedBytes = 0;
      return found.map((entry) => {
        const mark = segmentMark(marks, entry.file);
        const snapshot = readStable(entry, maxRolloutBytes, { threadId, turnId, afterOffset: mark?.size ?? 0, prefixSize: mark?.size, dispatchOutputs: outputs });
        retainedBytes += snapshot.retainedBytes;
        if (retainedBytes > maxRolloutBytes) throw new Error("The native turn exceeds the retained-record limit across segments");
        if (mark) assertMarkedPrefix(snapshot, mark);
        validateIdentity(snapshot, threadId, cwd, desktopEvidence);
        return snapshot;
      });
    });
    const selected = uniqueTurn(snapshots);
    const matchedDispatches = snapshots.flatMap((snapshot) => snapshot.dispatches);
    if (matchedDispatches.length !== 1 || matchedDispatches[0].turnId !== turnId) throw new Error("The observed turn is not uniquely correlated to the exact native dispatch");
    validateSession(selected, threadId, cwd, desktopEvidence);
    const selectedMark = segmentMark(marks, selected.file);
    const existingTurn = turnId === previousTurnId || selected.turnBeforeWatermark;
    if (existingTurn && selectedMark?.file !== watermark.file) throw new Error("The active native turn has no matching pre-send rollout watermark");
    dispatchObserved = selected.records.some(({ record, start }) => start >= (selectedMark?.size ?? 0) &&
      record.type === "response_item" && record.payload.type === "function_call_output" &&
      record.payload.namespace === "codex_app" && record.payload.name === "send_message_to_thread" && outputs.includes(record.payload.output));
    const inspected = inspectTurnRecords(selected.records, threadId, turnId, cwd, {
      requireDispatch: { outputs, executorThreadId, afterOffset: selectedMark?.size ?? 0, existingTurn },
      superseded: selected.superseded,
    });
    return { ...inspected, observationStatus: inspected.status, ...(existingTurn ? { responseScope: "same_turn_final" } : {}) };
  } catch (error) {
    return { ...unavailable(error), ...(dispatchObserved ? { dispatchObserved: true } : {}), threadId, turnId, source: "codex_desktop_rollout", assistantItems: [], text: "", replySha256: null };
  }
}
