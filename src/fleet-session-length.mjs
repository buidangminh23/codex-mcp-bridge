import fs from "node:fs";
import path from "node:path";
import { claudeConfigDir, homeDir } from "./platform.mjs";
import { findRolloutSegments, resolveCodexSessions } from "./rollout-segments.mjs";

export const SESSION_LENGTH_RATIO = 0.7;
const TAIL_BYTES = 8 * 1024 * 1024;
const STANDARD_WINDOW = 200000;
const LONG_WINDOW = 1000000;
const count = value => Number.isSafeInteger(value) && value >= 0 ? value : 0;
const UNKNOWN = Object.freeze({ status: "unknown" });
const SESSION_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

function claudeTranscript(projects, cwd, sessionId) {
  if (!SESSION_ID.test(sessionId)) throw new Error("The Claude session identity is invalid");
  const root = fs.realpathSync.native(projects);
  const resolved = fs.realpathSync.native(path.join(root, cwd.replace(/[^a-zA-Z0-9]/g, "-"), sessionId + ".jsonl"));
  const relative = path.relative(root, resolved);
  if (relative.startsWith("..") || path.isAbsolute(relative)) throw new Error("The Claude transcript escapes the projects path");
  return resolved;
}

function* newestRecords(file) {
  const descriptor = fs.openSync(file, "r");
  let text;
  try {
    const { size } = fs.fstatSync(descriptor);
    const length = Math.min(size, TAIL_BYTES);
    const data = Buffer.alloc(length);
    const read = fs.readSync(descriptor, data, 0, length, size - length);
    text = data.toString("utf8", 0, read);
    if (length < size) text = text.slice(text.indexOf("\n") + 1);
  } finally { fs.closeSync(descriptor); }
  const lines = text.split("\n");
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    if (!lines[index].trim()) continue;
    try { yield JSON.parse(lines[index]); } catch {}
  }
}

export function measureSession(usedTokens, windowTokens) {
  if (!Number.isSafeInteger(usedTokens) || usedTokens <= 0 || !Number.isSafeInteger(windowTokens) || windowTokens <= 0) return UNKNOWN;
  return { status: usedTokens >= windowTokens * SESSION_LENGTH_RATIO ? "too_long" : "within_limit", usedTokens, windowTokens };
}

export function codexSessionLength(threadId, { sessions = resolveCodexSessions(process.env.CODEX_HOME ?? path.join(homeDir(), ".codex")) } = {}) {
  let latest;
  for (const file of findRolloutSegments(sessions, threadId)) {
    if (file.endsWith(".zst")) continue;
    for (const record of newestRecords(file)) {
      if (record.type === "compacted" || record.payload?.type === "context_compacted") {
        if (!latest || record.timestamp > latest.timestamp) latest = { timestamp: record.timestamp };
        break;
      }
      const info = record.type === "event_msg" && record.payload?.type === "token_count" ? record.payload.info : null;
      if (!info?.last_token_usage) continue;
      if (!latest || record.timestamp > latest.timestamp) latest = { timestamp: record.timestamp, used: info.last_token_usage.total_tokens, window: info.model_context_window };
      break;
    }
  }
  return measureSession(latest?.used, latest?.window);
}

export function claudeSessionLength(sessionId, cwd, { projects = path.join(claudeConfigDir(), "projects") } = {}) {
  const file = claudeTranscript(projects, cwd, sessionId);
  for (const record of newestRecords(file)) {
    if (record.type === "system" && record.subtype === "compact_boundary") return UNKNOWN;
    const usage = record.type === "assistant" && record.isSidechain !== true ? record.message?.usage : null;
    if (!usage) continue;
    const used = count(usage.input_tokens) + count(usage.cache_creation_input_tokens) + count(usage.cache_read_input_tokens) + count(usage.output_tokens);
    if (!used) continue;
    if (used > STANDARD_WINDOW) return measureSession(used, LONG_WINDOW);
    return used < STANDARD_WINDOW * SESSION_LENGTH_RATIO ? { status: "within_limit", usedTokens: used } : { status: "unknown", usedTokens: used };
  }
  return UNKNOWN;
}

export function sessionLength(row) {
  try {
    if (row.agent === "codex") return codexSessionLength(row.id);
    if (row.agent === "claude") return claudeSessionLength(row.id, row.cwd);
  } catch {}
  return UNKNOWN;
}
