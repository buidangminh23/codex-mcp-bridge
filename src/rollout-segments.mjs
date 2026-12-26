import { lstatWithDeviceSync } from "./file-identity.mjs";
import fs from "node:fs";
import path from "node:path";
import { isCompressedRollout, rolloutBasePath, asRolloutChange, readRolloutFirstRecord } from "./rollout-reader.mjs";
import { homeDir } from "./platform.mjs";

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}";

export function resolveCodexSessions(configuredHome, env = process.env) {
  const sessions = path.join(configuredHome, "sessions");
  if (!fs.lstatSync(sessions).isSymbolicLink()) return sessions;
  const defaultHome = path.join(homeDir(env), ".codex");
  const shared = path.join(defaultHome, "sessions");
  for (const directory of [defaultHome, shared]) {
    const status = fs.lstatSync(directory, { throwIfNoEntry: false });
    if (!status?.isDirectory() || status.isSymbolicLink()) throw new Error("The Codex sessions path is not a regular directory");
  }
  const canonical = fs.realpathSync.native(shared);
  if (path.relative(canonical, fs.realpathSync.native(sessions))) throw new Error("The Codex sessions link does not point to the default Codex sessions directory");
  return canonical;
}

// Continuations retain session_meta.id but append a second UUID to the filename.
// Filename/mtime ordering is not evidence of which turn is currently active.
export function findRolloutSegments(sessions, threadId) {
  if (!new RegExp(`^${UUID}$`).test(threadId)) throw new Error("The Codex task identity is invalid");
  const root = fs.lstatSync(sessions);
  if (!root.isDirectory() || root.isSymbolicLink()) throw new Error("The Codex sessions path is not a regular directory");
  const canonical = fs.realpathSync.native(sessions);
  const pattern = new RegExp(`^rollout-.+-${threadId}(?:_${UUID})?\\.jsonl(?:\\.zst)?$`);
  const queue = [{ directory: canonical, depth: 0 }], matches = new Map();
  let entries = 0, directories = 0;
  while (queue.length) {
    const { directory, depth } = queue.pop();
    if (++directories > 4096) throw new Error("The bounded Codex sessions scan exceeded its directory limit");
    const children = fs.readdirSync(directory, { withFileTypes: true });
    entries += children.length;
    if (entries > 100000) throw new Error("The bounded Codex sessions scan exceeded its entry limit");
    for (const child of children) {
      const candidate = path.join(directory, child.name);
      if (depth < 3 && (depth === 0 ? /^\d{4}$/ : /^\d{2}$/).test(child.name)) {
        if (child.isSymbolicLink()) throw new Error("The Codex sessions scan encountered a linked date directory");
        if (child.isDirectory()) {
          const resolved = fs.realpathSync.native(candidate);
          const relative = path.relative(canonical, resolved);
          if (relative.startsWith("..") || path.isAbsolute(relative)) throw new Error("A Codex date directory escapes the sessions path");
          queue.push({ directory: resolved, depth: depth + 1 });
        }
      }
      if (depth === 3 && pattern.test(child.name)) {
        if (!child.isFile() || child.isSymbolicLink()) throw new Error("The Codex rollout is not a regular file");
        const base = rolloutBasePath(candidate);
        if (!matches.has(base) || isCompressedRollout(matches.get(base))) matches.set(base, candidate);
        if (matches.size > 64) throw new Error("The Codex task exceeds the 64-segment discovery limit");
      }
    }
  }
  if (!matches.size) throw new Error(`No rollout file (plain .jsonl or compressed .jsonl.zst) matches the Codex task [check=rollout_discovery; directoriesScanned=${directories}; entriesScanned=${entries}; layout=sessions/YYYY/MM/DD/rollout-*-taskId[_continuationId].jsonl[.zst]]`);
  return [...matches].sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0).map(([, file]) => file);
}

// Only independently retrieved native metadata may be supplied here. Tool
// arguments, process globals, and manual relay bindings are not ownership proof.
export function confirmsDesktopTask(evidence, threadId, cwd, turnId) {
  const thread = evidence?.thread;
  if (thread?.id !== threadId || thread.kind !== "codex" || thread.hostId !== "local"
      || typeof thread.cwd !== "string" || !path.isAbsolute(thread.cwd)
      || (turnId !== undefined && evidence.latestTurnId !== turnId)) return false;
  return !path.relative(fs.realpathSync.native(thread.cwd), fs.realpathSync.native(cwd));
}

export function isLegacyCliSession(session) {
  return session?.originator === "codex-tui" && session.source === "cli";
}

const TRANSIENT_ROLLOUT_READ = /changed while (reading|opening)|incomplete final record/;
const ROLLOUT_CHANGED_DURING_READ = /changed while (reading|opening)/;
const ROLLOUT_READ_ATTEMPTS = 3;

function reasonText(reason) {
  return typeof reason === "string" ? reason : reason?.message;
}

export function isTransientRolloutRead(reason) {
  const message = reasonText(reason);
  return typeof message === "string" && TRANSIENT_ROLLOUT_READ.test(message);
}

export function isRolloutChangedDuringRead(reason) {
  const message = reasonText(reason);
  return typeof message === "string" && ROLLOUT_CHANGED_DURING_READ.test(message);
}

export function retryRolloutRead(read, attempts = ROLLOUT_READ_ATTEMPTS) {
  for (let attempt = 1; ; attempt++) {
    try { return read(); }
    catch (error) {
      if (attempt >= attempts || !isTransientRolloutRead(error)) throw error;
    }
  }
}

export function assertRolloutSetStable(sessions, threadId, snapshots) {
  const files = findRolloutSegments(sessions, threadId);
  if (files.length !== snapshots.length || files.some((file, i) => file !== snapshots[i].file)) throw new Error("The rollout segment set changed while reading");
  for (const { file, version } of snapshots) {
    let current;
    try { current = lstatWithDeviceSync(file, { bigint: true }); }
    catch (error) { throw asRolloutChange(error, "A rollout segment changed while reading"); }
    if (!current.isFile() || current.isSymbolicLink() || Object.entries(version).some(([key, value]) => typeof value !== "string" || String(current[key]) !== value)) throw new Error("A rollout segment changed while reading");
  }
}

export async function readRolloutHeads(sessions) {
  const queue = [{ directory: sessions, depth: 0 }];
  const heads = [];
  let count = 0;
  while (queue.length) {
    const { directory, depth } = queue.pop();
    const entries = fs.readdirSync(directory, { withFileTypes: true });
    const plain = new Set(entries.filter((entry) => entry.isFile() && entry.name.endsWith(".jsonl")).map((entry) => entry.name));
    for (const entry of entries) {
      if (++count > 100000) throw new Error("Session scan limit exceeded");
      if (entry.isSymbolicLink()) continue;
      const file = path.join(directory, entry.name);
      if (depth < 3 && entry.isDirectory() && /^\d{2,4}$/.test(entry.name)) queue.push({ directory: file, depth: depth + 1 });
      if (depth !== 3 || !entry.isFile() || !(entry.name.endsWith(".jsonl") || isCompressedRollout(entry.name))) continue;
      if (isCompressedRollout(entry.name) && plain.has(rolloutBasePath(entry.name))) continue;
      let first;
      try { first = await readRolloutFirstRecord(file); }
      catch { continue; }
      heads.push(first);
    }
  }
  return heads;
}
