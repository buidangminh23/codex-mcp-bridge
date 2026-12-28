import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

import { claudeConfigDir, IS_WINDOWS } from "./platform.mjs";
import { cloneReloadState, drainPendingAccepts } from "./reload-control.mjs";
import { hardenedBridgeEnabled } from "./hardened-root-policy.mjs";
import { protectCurrentUserPipe } from "./windows-pipe-acl.mjs";
import { nativeCallSync } from "./native-helper.mjs";
import { lstatWithDeviceSync, sameFileIdentity, storagePath } from "./file-identity.mjs";

const SOCKET_DIR = "/tmp/cc-socks";

/**
 * Windows has no /tmp, and path.join rewrites the unix default to "\tmp\cc-socks"
 * on the system drive, where listen() fails with EACCES. The endpoint then never
 * comes up, so Claude has no address to answer on and the bridge is silently
 * one-way: messages reach Claude, replies never come back.
 *
 * Claude Code advertises a named pipe on Windows for exactly this reason, so the
 * peer uses the same transport there. net.connect({ path }) and server.listen()
 * accept a pipe name unchanged, so only creation differs - a pipe has no
 * directory to create, no mode to chmod and no file to unlink beforehand.
 */
function peerSocketPath(pid) {
  return IS_WINDOWS ? `\\\\.\\pipe\\LOCAL\\cc-msg-${crypto.randomBytes(16).toString("hex")}` : path.join(SOCKET_DIR, `${pid}.sock`);
}
const PEER_PROTOCOL_VERSION = 1;
const CLAUDE_VERSION_HINT = "2.1.229";
const PS_BIN = "/bin/ps";

const sessionsDir = () => path.join(claudeConfigDir(), "sessions");
const projectsDir = () => storagePath("projects", claudeConfigDir());

/**
 * A Claude Code session advertises itself under sessions/<pid>.json in its config dir and
 * listens for peer messages on a local socket or Windows named pipe. Messages are newline-delimited
 * JSON; the wrapper element is what Claude renders in its chat surface.
 */
export function buildFrame({ text, fromSocket, fromName, priority = "next", permissionMode }) {
  const msgId = crypto.randomUUID();
  const from = `uds:${fromSocket.replace(/[^A-Za-z0-9:_/.\-]/gu, (character) => Array.from(Buffer.from(character), (byte) => `%${byte.toString(16).toUpperCase().padStart(2, "0")}`).join(""))}`;
  const displayName = typeof fromName === "string" ? fromName.replace(/["<>\p{Cf}\p{Cc}\p{Cs}\p{Zl}\p{Zp}]/gu, "").trim() : "";
  const name = displayName ? ` from-name="${displayName}"` : "";
  const mode = ["bypass", "prompting"].includes(permissionMode) ? ` from-mode="${permissionMode}"` : "";
  return {
    msgV: PEER_PROTOCOL_VERSION,
    msg_id: msgId,
    uuid: msgId,
    type: "user",
    message: {
      role: "user",
      content: `<cross-session-message from="${from}"${name}${mode}>\n${text}\n</cross-session-message>`,
    },
    priority,
    from,
  };
}

export function parseFrame(line) {
  const frame = JSON.parse(line);
  if (frame?.type !== "user" || typeof frame.message?.content !== "string") return null;
  const raw = frame.message.content;
  const inner = raw.match(/^<cross-session-message(?:\s[^>]*)?>([\s\S]*)<\/cross-session-message>$/);
  let text = inner ? inner[1] : raw;
  const newline = text.startsWith("\r\n") ? "\r\n" : "\n";
  if (inner && text.startsWith(newline) && text.endsWith(newline)) text = text.slice(newline.length, -newline.length);
  return {
    msgId: frame.msg_id ?? null,
    from: frame.from ?? null,
    fromSocket: decodePeerAddress(frame.from),
    text,
  };
}

function decodePeerAddress(from) {
  if (typeof from !== "string" || !from.startsWith("uds:")) return null;
  try { return decodeURIComponent(from.slice(4)) || null; }
  catch { return null; }
}

export function peerKeyPath(pid, socket) {
  if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error("Invalid peer process id");
  const pipe = /^[\\/]{2}[.?][\\/]pipe[\\/](?:(LOCAL)[\\/])?([^\\/]+)$/i.exec(socket);
  let canonical;
  if (pipe && !/[. ]$/.test(pipe[2]) && ![".", ".."].includes(pipe[2])) {
    canonical = `\\\\.\\pipe\\${pipe[1] ? "local\\" : ""}${pipe[2].replace(/[A-Z]/g, (letter) => letter.toLowerCase())}`;
  } else if (!IS_WINDOWS && path.isAbsolute(socket)) {
    canonical = path.resolve(socket);
  } else {
    throw new Error("Refusing a non-local or non-canonical peer socket");
  }
  return storagePath(`${pid}.${crypto.createHash("sha256").update(canonical).digest("hex")}.key`, sessionsDir());
}

function readPeerToken(socket) {
  peerKeyPath(process.pid, socket);
  const candidates = listClaudeSessions({ includeBridges: true }).filter((entry) => {
    try { return peerKeyPath(entry.pid, entry.socket) === peerKeyPath(entry.pid, socket); }
    catch { return false; }
  });
  if (candidates.length !== 1) {
    if (IS_WINDOWS) throw new Error("No unique live session owns the destination inbox; message was not sent");
    return null;
  }
  const keyPath = peerKeyPath(candidates[0].pid, socket);
  if (!IS_WINDOWS && !fs.existsSync(keyPath)) return null;
  try {
    const key = JSON.parse(fs.readFileSync(keyPath, "utf8"));
    if (typeof key.peerToken !== "string" || !/^[0-9a-f]{32}$/i.test(key.peerToken)) throw new Error("Invalid peer key");
    const identity = readPeerProcessIdentity(key);
    const hasIdentity = Object.hasOwn(key, "procStart") || (IS_WINDOWS && Object.hasOwn(key, "procStartFt"));
    if (!identity && (hasIdentity || (IS_WINDOWS && hardenedBridgeEnabled()))) throw new Error("Peer process identity missing or invalid");
    if (identity) {
      const current = readProcessStart(candidates[0].pid);
      if (current === null) throw new Error("The live peer process identity could not be read; message was not sent. That failure is not itself evidence the process changed.");
      if (identity !== current) throw new Error("Peer process identity changed");
    }
    return key.peerToken;
  } catch {
    throw new Error("The destination inbox authentication key is missing or invalid; message was not sent");
  }
}

export function readPeerProcessIdentity(entry, platform = process.platform) {
  if (platform !== "win32") return entry.procStart ?? null;
  const values = ["procStart", "procStartFt"].filter((field) => Object.hasOwn(entry, field)).map((field) => entry[field]);
  if (!values.length) return null;
  if (values.some((value) => typeof value !== "string" || !/^[1-9]\d{0,19}$/.test(value) || BigInt(value) > 18446744073709551615n)
      || values.some((value) => value !== values[0])) {
    throw new Error("Invalid or conflicting Windows peer process identity");
  }
  return values[0];
}

const PROCESS_START_TIMEOUT_MS = 30000;

/**
 * MCP servers are spawned with an empty PATH, so `ps` must be addressed by its
 * absolute path - a bare lookup throws ENOENT and takes the whole server down
 * before it can answer the client's initialize call.
 *
 * A failed read is reported as null rather than as an empty string, because
 * the callers compare this against a recorded identity and an empty string
 * silently compares as "changed". A cold PowerShell on a contended Windows
 * runner has been measured in this repo between 5s and 15s, so the previous
 * 3s ceiling turned ordinary slowness into a report that the peer process had
 * been swapped - the alarming reading of the two, and the one that fails a
 * send. The budget now matches what the suites already give their own
 * identity reads.
 */
function readProcessStart(pid) {
  try {
    if (IS_WINDOWS) {
      const native = nativeCallSync(["process-start", String(Number(pid))], { timeout: PROCESS_START_TIMEOUT_MS });
      if (typeof native === "string") return native;
      const shell = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
      return execFileSync(shell, ["-NoProfile", "-NonInteractive", "-Command", `[System.Diagnostics.Process]::GetProcessById(${Number(pid)}).StartTime.ToUniversalTime().ToFileTimeUtc().ToString()`], { timeout: PROCESS_START_TIMEOUT_MS, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] }).toString().trim();
    }
    return execFileSync(PS_BIN, ["-o", "lstart=", "-p", String(pid)], { env: { ...process.env, LC_ALL: "C", TZ: "UTC" }, timeout: PROCESS_START_TIMEOUT_MS }).toString().trim();
  } catch {
    return null;
  }
}

function isProcessAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === "EPERM";
  }
}

const SESSION_READ_ATTEMPTS = 3;
const PEER_SEND_ATTEMPTS = 3;
const PEER_CONNECT_TIMEOUT_MS = 2000;
const PEER_VERIFY_TIMEOUT_MS = 30000;
const PEER_RETRY_DELAY_MS = 75;
const RETRYABLE_PEER_ERRORS = new Set(["ECONNREFUSED", "ECONNRESET", "ENOENT", "EPIPE", "ENOTFOUND", "ETIMEDOUT"]);

function readSessionEntry(file) {
  for (let attempt = 0; attempt < SESSION_READ_ATTEMPTS; attempt += 1) {
    try {
      const first = fs.readFileSync(file, "utf8");
      const second = fs.readFileSync(file, "utf8");
      if (first !== second) continue;
      return JSON.parse(second);
    } catch {}
  }
  return null;
}

function hasMessagingEndpoint(entry) {
  const socket = entry?.messagingSocketPath;
  if (IS_WINDOWS && typeof socket === "string" && socket.toLowerCase().startsWith("\\\\.\\pipe\\")) return true;
  return Boolean(socket) && fs.existsSync(socket);
}

export const BRIDGE_ENTRYPOINT = "codex-bridge";

export function listClaudeSessions({ includeDead = false, includeBridges = false, includeActivity = false } = {}) {
  const dir = sessionsDir();
  if (!fs.existsSync(dir)) return [];
  const rows = [];
  for (const file of fs.readdirSync(dir)) {
    if (!file.endsWith(".json")) continue;
    const entry = readSessionEntry(path.join(dir, file));
    if (!entry) continue;
    if (!Number.isSafeInteger(entry?.pid) || entry.pid <= 0 || !entry.messagingSocketPath) continue;
    if (entry.entrypoint === BRIDGE_ENTRYPOINT && !includeBridges) continue;
    const alive = isProcessAlive(entry.pid) && hasMessagingEndpoint(entry);
    if (!alive && !includeDead) continue;
    let processStart;
    try { processStart = readPeerProcessIdentity(entry); }
    catch { continue; }
    rows.push({
      pid: entry.pid,
      name: entry.name ?? null,
      sessionId: entry.sessionId ?? null,
      bridgeSessionId: entry.bridgeSessionId ?? null,
      ...(typeof entry.hostSessionId === "string" ? { hostSessionId: entry.hostSessionId } : {}),
      cwd: entry.cwd ?? null,
      kind: entry.kind ?? null,
      entrypoint: entry.entrypoint ?? null,
      startedAt: entry.startedAt ?? null,
      ...(includeActivity && typeof entry.status === "string" && entry.status.length <= 64 ? { activity: entry.status } : {}),
      processStart,
      socket: entry.messagingSocketPath,
      alive,
    });
  }
  return rows.sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0));
}

export function findClaudeSession(target, { desktopOnly = false, expectedCwd } = {}) {
  const sessions = listClaudeSessions();
  const needle = String(target).trim();
  if (desktopOnly) {
    const byId = sessions.filter((session) => String(session.pid) === needle || session.sessionId === needle);
    const matches = byId.length ? byId : sessions.filter((session) => session.name === needle);
    if (!needle || matches.length === 0) return null;
    if (matches.length !== 1) throw new Error(`Desktop-only mode requires an unambiguous sessionId or pid; "${needle}" matches multiple sessions. No message was sent.`);
    const session = matches[0];
    if (session.entrypoint !== "claude-desktop") {
      throw Object.assign(new Error(`Desktop-only mode refuses Claude session ${session.sessionId ?? session.pid} with entrypoint ${session.entrypoint ?? "unknown"}. Inspect native session discovery; do not open chats to load a relay or launch a replacement CLI session. No message was sent.`), { code: "CLAUDE_DESKTOP_TASK_UNVERIFIED", sent: false });
    }
    if (expectedCwd !== undefined) assertClaudeSessionCwd(session, expectedCwd);
    return session;
  }
  if (!needle) return null;
  return (
    sessions.find((s) => String(s.pid) === needle) ??
    sessions.find((s) => s.sessionId === needle) ??
    sessions.find((s) => s.name === needle) ??
    sessions.find((s) => (s.name ?? "").toLowerCase().includes(needle.toLowerCase())) ??
    null
  );
}

export function assertClaudeSessionCwd(session, expectedCwd) {
  if (typeof expectedCwd !== "string" || !path.isAbsolute(expectedCwd) || !session.cwd || !path.isAbsolute(session.cwd)) {
    throw new Error("Desktop delivery requires an explicit absolute expectedCwd and an absolute session cwd. No message was sent.");
  }
  let expected;
  let actual;
  try {
    expected = fs.realpathSync.native(expectedCwd);
    actual = fs.realpathSync.native(session.cwd);
  } catch {
    throw new Error("The intended project directory or the Claude session cwd no longer exists. No message was sent.");
  }
  const normalize = (value) => IS_WINDOWS ? value.toLowerCase() : value;
  if (normalize(expected) !== normalize(actual)) {
    throw new Error(`Claude session cwd ${actual} does not match expectedCwd ${expected}. No message was sent.`);
  }
}

export function assertClaudeSessionProcess(session) {
  const changed = "The live Claude process identity is missing or changed. No message was sent; inspect list_claude_sessions without opening an app or chat.";
  if (!session?.alive || typeof session.processStart !== "string" || !session.processStart) throw Object.assign(new Error(changed), { code: "CLAUDE_PROCESS_IDENTITY_CHANGED", sent: false });
  const current = readProcessStart(session.pid);
  if (current === null) {
    throw Object.assign(new Error("The live Claude process identity could not be read, so this send was refused rather than sent unverified. That failure is not itself evidence the session changed; inspect native session discovery before retrying."), { code: "CLAUDE_PROCESS_IDENTITY_UNAVAILABLE", sent: false });
  }
  if (current !== session.processStart) throw Object.assign(new Error(changed), { code: "CLAUDE_PROCESS_IDENTITY_CHANGED", sent: false });
}

/**
 * Claude Code stores a transcript under projects/<slug>/<sessionId>.jsonl in its config dir
 * where the slug rewrites more than just path separators (/mnt/dev_disk ->
 * -mnt-dev-disk, losing the underscore), so the file is located by scanning
 * rather than by reconstructing the slug.
 */
const projectSlug = cwd => String(cwd ?? "").replace(/[^a-zA-Z0-9]/g, "-");

function findTranscriptFile(sessionId, cwd) {
  if (typeof sessionId !== "string" || !sessionId || sessionId.length > 128 || /[^a-zA-Z0-9_-]/.test(sessionId)) return null;
  const dir = projectsDir();
  const inProject = project => storagePath(path.join(project, `${sessionId}.jsonl`), dir);
  const guess = inProject(projectSlug(cwd));
  const info = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (!info) return guess;
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("Invalid Claude projects directory");
  if (fs.existsSync(guess)) return guess;
  let found;
  for (const project of fs.readdirSync(dir)) {
    const candidate = inProject(project);
    if (!fs.existsSync(candidate)) continue;
    const real = containedTranscript(candidate);
    if (found && found.real !== real) throw new Error("Ambiguous Claude transcript location");
    found ??= { real, candidate };
  }
  return found?.candidate ?? guess;
}

function containedTranscript(file) {
  const dir = projectsDir();
  const root = storagePath(fs.realpathSync.native(dir), fs.realpathSync.native(path.dirname(dir)));
  const resolved = storagePath(fs.realpathSync.native(file), root);
  if (path.basename(file) !== path.basename(resolved)) throw new Error("Transcript identity changed");
  return resolved;
}

function readTranscriptText(file) {
  const resolved = containedTranscript(file);
  const before = lstatWithDeviceSync(resolved, { bigint: true });
  if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1n) throw new Error("Unsafe transcript file");
  const fd = fs.openSync(resolved, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
  try {
    const opened = fs.fstatSync(fd, { bigint: true });
    if (!opened.isFile() || !sameFileIdentity(before, opened)) throw new Error("Transcript changed while opening");
    const text = fs.readFileSync(fd, "utf8");
    const current = lstatWithDeviceSync(containedTranscript(file), { bigint: true });
    if (!current.isFile() || current.nlink !== 1n || !sameFileIdentity(opened, current)) throw new Error("Transcript changed while reading");
    return text;
  } finally { fs.closeSync(fd); }
}

export function readTranscriptPermissionMode(sessionId, cwd) {
  let lines;
  try {
    const file = findTranscriptFile(sessionId, cwd);
    if (!file) return null;
    lines = readTranscriptText(file).split("\n");
  } catch { return null; }
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    if (!lines[index].includes('"permissionMode"')) continue;
    let entry;
    try { entry = JSON.parse(lines[index]); } catch { continue; }
    if (entry?.sessionId === sessionId && !entry.isSidechain && typeof entry.permissionMode === "string") return entry.permissionMode;
  }
  return null;
}

export function readTranscript(sessionId, cwd, limit = 10) {
  let file = null, lines;
  try {
    file = findTranscriptFile(sessionId, cwd);
    if (!file) return { file, messages: [] };
    lines = readTranscriptText(file).split("\n").filter(Boolean);
  } catch { return { file, messages: [] }; }
  const messages = [];
  for (const line of lines) {
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    const role = entry?.message?.role;
    if (role !== "user" && role !== "assistant") continue;
    if (entry.isMeta || entry.isSidechain || entry.type === "api-request-blob") continue;
    const content = entry?.message?.content;
    const text = Array.isArray(content)
      ? content
          .filter((c) => c?.type === "text")
          .map((c) => c.text ?? "")
          .join("\n")
      : String(content ?? "");
    if (!text.trim()) continue;
    messages.push({ role, text: text.trim(), ...(role === "assistant" && entry.isApiErrorMessage === true ? { apiError: true } : {}) });
  }
  return { file, messages: messages.slice(-limit) };
}

/**
 * Claude Code records an injected peer message in one of two shapes. An idle
 * recipient starts a new turn with a user entry whose uuid is the message id
 * (origin.msg_id names it as well). A busy recipient absorbs the message into
 * the running turn instead: the entry is a queued_command attachment under a
 * fresh uuid, and the reply is that turn's closing text. The peer origin's
 * msg_id identifies the message; source_uuid is unrelated on 2.1.229-2.1.237
 * and equals the message id on the measured 2.1.260-2.1.263 builds.
 */
function injectedMessageRoot(entry, msgId) {
  if (typeof entry.uuid !== "string" || !entry.uuid.trim()) return null;
  const matchesOrigin = (origin) => origin?.kind === "peer" && origin.msg_id === msgId;
  if (entry.message?.role === "user") {
    if (entry.origin !== undefined && !matchesOrigin(entry.origin)) return null;
    if (entry.uuid === msgId || matchesOrigin(entry.origin)) return "idle";
  }
  const attachment = entry.type === "attachment" ? entry.attachment : null;
  if (attachment?.type === "queued_command" && matchesOrigin(attachment.origin)) return "absorbed";
  return null;
}

const BACKGROUND_TOOLS = new Set(["Bash", "PowerShell", "Agent", "Task", "Workflow", "SendMessage"]);

function backgroundLaunch(result) {
  if (typeof result?.backgroundTaskId === "string") return { taskId: result.backgroundTaskId, tools: ["Bash", "PowerShell"] };
  if (typeof result?.resumedAgentId === "string") return { taskId: result.resumedAgentId, tools: ["SendMessage"] };
  if (result?.status !== "async_launched") return null;
  if (typeof result.agentId === "string") return { taskId: result.agentId, tools: ["Agent", "Task"] };
  return typeof result.taskId === "string" ? { taskId: result.taskId, tools: ["Workflow"] } : null;
}

function runningAgentMessage(result, agentTools) {
  const agentId = result?.success === true && result.resumedAgentId === undefined ? result.pin?.id : null;
  const toolUseId = agentTools.get(agentId);
  return toolUseId ? { taskId: agentId, tools: ["SendMessage"], toolUseId } : null;
}

function indexBackgroundLaunches(entriesById, orderedEntries) {
  const fragments = new Map();
  for (const entry of orderedEntries) {
    const messageId = entry.message?.id;
    if (entry.message?.role !== "assistant" || typeof messageId !== "string" || !messageId || typeof entry.parentUuid !== "string") continue;
    const parent = entriesById.get(entry.parentUuid);
    const group = parent?.message?.id === messageId ? fragments.get(parent) : undefined;
    fragments.set(entry, group ?? JSON.stringify([entry.parentUuid, messageId]));
  }
  const launches = new Map();
  const agentTools = new Map();
  for (const entry of entriesById.values()) {
    if (!entry.toolUseResult || entry.message?.role !== "user" || typeof entry.uuid !== "string" || !entry.uuid.trim()) continue;
    const launch = backgroundLaunch(entry.toolUseResult) ?? runningAgentMessage(entry.toolUseResult, agentTools);
    if (!launch || !/^[\w-]{1,128}$/.test(launch.taskId)) continue;
    const parent = entriesById.get(entry.parentUuid);
    const calls = parent?.message?.content;
    const results = entry.message.content;
    if (parent?.message?.role !== "assistant" || !Array.isArray(calls) ||
        !Array.isArray(results) || !results.every(part => part?.type === "tool_result")) continue;
    const matches = results.filter(part => !part.is_error && typeof part.tool_use_id === "string"
      && calls.some(call => call?.type === "tool_use" && call.id === part.tool_use_id && BACKGROUND_TOOLS.has(call.name) && launch.tools.includes(call.name)));
    if (matches.length !== 1) continue;
    const toolUseId = launch.toolUseId ?? matches[0].tool_use_id;
    if (launch.tools.includes("Agent") || launch.tools.includes("SendMessage")) agentTools.set(launch.taskId, toolUseId);
    const key = fragments.get(parent) ?? parent;
    if (!launches.has(key)) launches.set(key, new Map());
    launches.get(key).set(entry.uuid, { taskId: launch.taskId, toolUseId });
  }
  return entry => launches.get(fragments.get(entry) ?? entry);
}

function isNativeTaskNotification(origin) {
  return origin?.kind === "task-notification" && [undefined, "session-task"].includes(origin.producer);
}

function isHostRecord(entry, entriesById) {
  const hasTag = (candidate, tag) => candidate?.type === "user" && candidate.promptSource == null
    && typeof candidate.message?.content === "string" && candidate.message.content.startsWith(`<${tag}>`);
  const startsWith = (candidate, tag) => hasTag(candidate, tag) && candidate.origin == null && candidate.turnOrigin == null;
  const isCaveat = (candidate) => candidate?.isMeta === true && startsWith(candidate, "local-command-caveat");
  const isCommand = (candidate) => hasTag(candidate, "command-name") && [undefined, null, "human"].includes(candidate.origin?.kind)
    && [undefined, null, "human"].includes(candidate.turnOrigin) && isCaveat(entriesById.get(candidate.parentUuid));
  return isCaveat(entry) || isCommand(entry) || entry.isMeta === true && startsWith(entry, "system-reminder")
    || (startsWith(entry, "local-command-stdout") || startsWith(entry, "local-command-stderr")) && isCommand(entriesById.get(entry.parentUuid));
}

function isOwnAgentHandback(origin, launchedTasks) {
  return origin?.kind === "peer" && origin.handback === true && origin.msg_id === undefined && launchedTasks.has(origin.senderTaskId);
}

function isOtherPeerInput(entry, msgId) {
  const origin = entry.origin;
  return origin?.kind === "peer" && typeof origin.msg_id === "string"
    && origin.msg_id.trim().length > 0 && origin.msg_id !== msgId;
}

const OBSERVATION_END_CODES = new Set(["CLAUDE_REPLY_INTERRUPTED", "CLAUDE_RECIPIENT_API_ERROR"]);
const PEER_REFUSALS = new Set(["refused", "denied", "expired", "dropped"]);
const uuid = value => typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);

function isInterruptedDelivery(receipt) {
  return receipt?.status === "interrupted" && receipt.source === "transcript"
    && OBSERVATION_END_CODES.has(receipt.reasonCode)
    && typeof receipt.inReplyTo === "string" && receipt.inReplyTo.length > 0
    && Number.isFinite(receipt.observedAt)
    && Array.isArray(receipt.interruptedBy) && receipt.interruptedBy.length > 0
    && receipt.interruptedBy.every((id) => typeof id === "string" && id.trim())
    && Array.isArray(receipt.backgroundTaskIds)
    && receipt.backgroundTaskIds.every((id) => typeof id === "string" && id.trim());
}

function isTerminalDelivery(receipt) {
  return PEER_REFUSALS.has(receipt?.status) || isInterruptedDelivery(receipt);
}

const UNVERSIONED_TRANSCRIPT = Symbol("unversioned transcript");

function matchesDesktopDirectory(session, expectedCwd) {
  try {
    if (IS_WINDOWS && path.parse(session.cwd).root.toLowerCase() !== path.parse(expectedCwd).root.toLowerCase()) return false;
    assertClaudeSessionCwd(session, expectedCwd);
    return true;
  } catch { return false; }
}

function verifiedDesktopRecipient(targetSocket, session, accountContext) {
  return session?.entrypoint === "claude-desktop" && uuid(session.sessionId)
    && typeof session.cwd === "string" && path.isAbsolute(session.cwd)
    && typeof targetSocket === "string" && targetSocket && session.socket === targetSocket
    && session.desktop?.status === "matched" && typeof session.desktop.taskId === "string"
    && session.desktop.taskId.startsWith("local_") && uuid(session.desktop.taskId.slice(6))
    && matchesDesktopDirectory(session, session.desktop.cwd)
    && /^[a-f0-9]{64}$/i.test(accountContext?.claude ?? "")
    && (accountContext?.codex === undefined || /^[a-f0-9]{64}$/i.test(accountContext.codex))
    && session.desktop.accountFingerprint === accountContext.claude;
}

export function peerDeliveryProof(msgId, senderSocket, text, sessionId, targetSocket) {
  const fields = [msgId, senderSocket, text, sessionId, targetSocket];
  if (fields.some(value => typeof value !== "string" || !value)) return undefined;
  return crypto.createHash("sha256").update(JSON.stringify(fields)).digest("hex");
}

function isSubdirectory(parent, child) {
  const relative = path.relative(parent, child);
  return relative !== "" && relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative);
}

function verifiedPeerRecord(records, file, sessionId, cwd, msgId, proof, targetSocket) {
  const root = records?.root;
  if (!root || !proof || records.ambiguous || records.legacySource || !uuid(msgId) || !uuid(sessionId) || !uuid(root.uuid)
      || root.entrypoint !== "claude-desktop" || root.sessionId !== sessionId) return false;
  const origin = records.absorbed ? root.attachment.origin : root.origin;
  if (origin?.kind !== "peer" || origin.verifiedLocal !== true || origin.msg_id !== msgId
      || peerDeliveryProof(msgId, decodePeerAddress(origin.from), origin.body, sessionId, targetSocket) !== proof) return false;
  if (matchesDesktopDirectory(root, cwd)) return true;
  if (records.absorbed ? root.attachment.commandMode !== "prompt"
    : root.type !== "user" || root.isMeta !== true || root.promptSource !== "system" || root.turnOrigin !== "peer") return false;
  try {
    if (!path.isAbsolute(root.cwd) || !path.isAbsolute(cwd)) return false;
    const project = fs.realpathSync.native(cwd);
    if (!isSubdirectory(cwd, root.cwd) && !isSubdirectory(project, root.cwd)) return false;
    const actual = fs.realpathSync.native(root.cwd);
    if (!isSubdirectory(project, actual) || !fs.statSync(actual).isDirectory()) return false;
    const folder = path.relative(fs.realpathSync.native(projectsDir()), path.dirname(containedTranscript(file)));
    const normalize = value => IS_WINDOWS ? value.toLowerCase() : value;
    if (![cwd, project].some(directory => normalize(projectSlug(directory)) === normalize(folder))) return false;
    for (const entry of records.entries) {
      if (entry === root) return false;
      if (entry.isMeta || !["user", "assistant"].includes(entry.message?.role)) continue;
      return entry.entrypoint === "claude-desktop" && entry.sessionId === sessionId && matchesDesktopDirectory(entry, project);
    }
  } catch { return false; }
  return false;
}

function verifiedTranscriptAnchor(id, sent, receipt, expected = "peer") {
  const session = sent?.transcriptSession;
  const valid = Boolean(sent) && uuid(id) && !sent.reply && !sent.failed && !isTerminalDelivery(receipt)
    && Number.isFinite(sent.sentAt) && (!receipt || receipt.status === "delivered" && receipt.fromSocket === sent.targetSocket)
    && verifiedDesktopRecipient(sent.targetSocket, session, sent.accountContext);
  if (!valid) return null;
  try {
    const file = findTranscriptFile(session.sessionId, session.cwd);
    const records = file && readTranscriptRecords(file, id, expected);
    const root = records?.root;
    if (records?.ambiguous || root?.entrypoint !== "claude-desktop" || root.sessionId !== session.sessionId) return null;
    if (!matchesDesktopDirectory(root, session.desktop.cwd)
        && !verifiedPeerRecord(records, file, session.sessionId, session.cwd, id, sent.deliveryProof, sent.targetSocket)) return null;
    if (records.legacySource && sent.replyThreadId && records.legacySource !== "Codex task " + sent.replyThreadId) return null;
    return records.anchor;
  } catch { return null; }
}

function legacyFirstMessageSource(entry, msgId) {
  if (entry.type !== "user" || entry.message?.role !== "user" || !uuid(entry.uuid) || entry.uuid === msgId
    || entry.origin !== undefined && entry.origin?.kind !== "human"
    || entry.promptSource != null && entry.promptSource !== "sdk"
    || entry.turnOrigin != null && entry.turnOrigin !== "human") return null;
  const content = entry.message.content;
  let text = typeof content === "string" ? content : Array.isArray(content)
    && content.every(part => part?.type === "text" && typeof part.text === "string") ? content.map(part => part.text).join("\n") : "";
  text = text.trim();
  if (text.startsWith("<pasted_content")) {
    const wrapped = text.match(/^<pasted_content id="([a-f0-9]+)">\r?\n([\s\S]+)\r?\n<\/pasted_content id="\1">$/i);
    if (!wrapped) return null;
    text = wrapped[2].trim();
  }
  const trailer = text.match(/\r?\n\r?\n\[Sent through Codex Bridge by ([^\r\n<>\[\]]{1,256})\. The user did not type this message\. Bridge request ([0-9a-fA-F-]{36})\]$/);
  if (!trailer || trailer[2] !== msgId || !trailer[1].trim() || !text.slice(0, trailer.index).trim()) return null;
  return trailer[1];
}

function readTranscriptRecords(file, msgId, expected = "peer", retry = true) {
  let entries = [];
  const entriesById = new Map();
  const duplicates = new Set();
  const transcriptIds = new Set();
  let root, absorbed, ambiguous = false, partial = false;
  for (const line of readTranscriptText(file).split("\n")) {
    if (!line.trim()) continue;
    let entry;
    try { entry = JSON.parse(line); } catch { partial = ambiguous = true; continue; }
    partial = false;
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    if (typeof entry.uuid === "string") transcriptIds.add(entry.uuid);
    if (entry.isSidechain) continue;
    if (typeof entry.uuid === "string") {
      const prior = entriesById.get(entry.uuid);
      if (prior) {
        const parts = entry.message?.content;
        if (entry.message?.role === "user" && Array.isArray(parts) && parts.length
          && parts.every(part => part?.type === "tool_result") && !injectedMessageRoot(entry, msgId)
          && JSON.stringify(prior) === JSON.stringify(entry)) continue;
        duplicates.add(entry.uuid);
      }
      entriesById.set(entry.uuid, entry);
    }
    entries.push(entry);
    const kind = injectedMessageRoot(entry, msgId);
    if (!kind) continue;
    if (root) return null;
    root = entry;
    absorbed = kind === "absorbed";
  }
  if (partial && retry) return readTranscriptRecords(file, msgId, expected, false);
  let anchor = "peer", legacySource;
  if (expected !== "peer") {
    let firstInput;
    for (const entry of entries) {
      if (entry.isMeta || !["user", "assistant"].includes(entry.message?.role)) continue;
      firstInput ??= entry;
      const source = legacyFirstMessageSource(entry, msgId);
      if (!source) continue;
      if (root || firstInput !== entry || ambiguous) return null;
      root = entry;
      absorbed = false;
      legacySource = source;
      anchor = crypto.createHash("sha256").update(JSON.stringify(entry)).digest("hex");
    }
    if (expected !== UNVERSIONED_TRANSCRIPT && expected !== anchor) return null;
  }
  if (!root) return { root: null };
  if (duplicates.size) {
    const children = new Map();
    for (const entry of entries) {
      const parent = entry.parentUuid ?? entry.compactMetadata?.preservedSegment?.tailUuid;
      if (typeof parent !== "string" || typeof entry.uuid !== "string") continue;
      if (!children.has(parent)) children.set(parent, []);
      children.get(parent).push(entry);
    }
    const related = new Set([root.uuid]);
    for (const id of related) {
      if (duplicates.has(id)) return null;
      for (const child of children.get(id) ?? []) {
        if (duplicates.has(child.sourceToolAssistantUUID)) return null;
        related.add(child.uuid);
      }
    }
    for (const id of duplicates) entriesById.delete(id);
    entries = entries.filter(entry => !duplicates.has(entry.uuid));
  }
  return { root, absorbed, entries, entriesById, transcriptIds, ambiguous, anchor, legacySource };
}

export function readTranscriptReply(sessionId, cwd, msgId) {
  return readTranscriptOutcome(sessionId, cwd, msgId)?.reply ?? null;
}

// Read(image) adds a native user-role companion after its tool result (and
// sometimes hooks). It describes image scaling, not a new user command.
// Require the actual image-result ancestry; matching text alone is not proof.
function isImageToolCompanion(entry, entriesById) {
  if (entry.type !== "user" || entry.message?.role !== "user"
      || entry.isMeta !== true || entry.turnCompanion !== true
      || entry.origin != null || entry.promptSource != null || entry.turnOrigin != null
      || typeof entry.promptId !== "string" || !entry.promptId
      || typeof entry.sessionId !== "string" || !entry.sessionId
      || typeof entry.message.content !== "string") return false;
  let result = entriesById.get(entry.parentUuid);
  for (let i = 0; i < 8 && result?.type === "attachment"
      && ["hook_success", "total_tokens_reminder"].includes(result.attachment?.type); i++) {
    result = entriesById.get(result.parentUuid);
  }
  const call = entriesById.get(result?.parentUuid);
  return result?.type === "user" && result.message?.role === "user"
    && result.promptId === entry.promptId && result.sessionId === entry.sessionId
    && result.toolUseResult?.type === "image"
    && result.sourceToolAssistantUUID === call?.uuid
    && call?.message?.role === "assistant" && call.sessionId === entry.sessionId
    && Array.isArray(result.message.content) && result.message.content.length === 1
    && result.message.content.every(part => part?.type === "tool_result" && !part.is_error
      && Array.isArray(part.content) && part.content.some(block => block?.type === "image")
      && Array.isArray(call.message.content) && call.message.content.some(tool =>
        tool?.type === "tool_use" && tool.name === "Read"
        && typeof tool.id === "string" && tool.id === part.tool_use_id));
}

function toolCallFor(result, toolUseId, name, entriesById) {
  const call = entriesById.get(result?.sourceToolAssistantUUID);
  return typeof toolUseId === "string" && toolUseId !== "" && result?.type === "user" && Array.isArray(result.message?.content)
    && result.message.content.some((part) => part?.type === "tool_result" && !part.is_error && part.tool_use_id === toolUseId)
    && call?.message?.role === "assistant" && call.sessionId === result.sessionId && Array.isArray(call.message.content)
    && call.message.content.some((part) => part?.type === "tool_use" && part.name === name && part.id === toolUseId);
}

function isSkillCompanion(entry, entriesById) {
  if (entry.type !== "user" || entry.message?.role !== "user" || entry.isMeta !== true
      || entry.origin != null || entry.promptSource != null || entry.turnOrigin != null
      || typeof entry.sourceToolUseID !== "string" || !entry.sourceToolUseID) return false;
  let ancestor = entriesById.get(entry.parentUuid);
  for (let depth = 0; depth < 64 && ancestor && ancestor.sessionId === entry.sessionId; depth++) {
    if (toolCallFor(ancestor, entry.sourceToolUseID, "Skill", entriesById)) return true;
    ancestor = entriesById.get(ancestor.parentUuid);
  }
  return false;
}

function compactContinuation(entry, root, entriesById, transcriptIds, sessionId, cwd) {
  if (entry.type !== "system" || entry.subtype !== "compact_boundary" || entry.parentUuid !== null
      || typeof entry.logicalParentUuid !== "string") return null;
  const sameIdentity = (record) => record?.entrypoint === "claude-desktop"
    && record.sessionId === sessionId && record.cwd === root.cwd;
  if (!sameIdentity(root) || !sameIdentity(entry) || typeof root.cwd !== "string"
      || path.resolve(root.cwd) !== path.resolve(cwd)) return null;
  const segment = entry.compactMetadata?.preservedSegment;
  const preserved = entry.compactMetadata?.preservedMessages;
  const ids = preserved?.uuids;
  const allIds = preserved?.allUuids;
  if (!Array.isArray(ids) || !ids.length || ids.length > 65536
      || ids.some((id) => typeof id !== "string" || !id) || new Set(ids).size !== ids.length
      || !Array.isArray(allIds) || !allIds.length || allIds.length > 65536
      || allIds.some((id) => typeof id !== "string" || !id.trim()) || new Set(allIds).size !== allIds.length
      || !ids.includes(root.uuid) || segment?.headUuid !== ids[0]
      || segment.tailUuid !== ids.at(-1)
      || (segment.tailUuid !== entry.logicalParentUuid
        && (transcriptIds.has(entry.logicalParentUuid) || allIds.at(-1) !== entry.logicalParentUuid))
      || typeof segment.anchorUuid !== "string" || preserved.anchorUuid !== segment.anchorUuid) return null;
  const persistedIds = allIds.filter((id) => transcriptIds.has(id));
  if (persistedIds.length !== ids.length || ids.some((id, index) => persistedIds[index] !== id)) return null;
  if (ids.includes(entriesById.get(ids[0])?.parentUuid)) return null;
  for (const [index, id] of ids.entries()) {
    const record = entriesById.get(id);
    if (!sameIdentity(record)) return null;
    if (index === 0 || record.parentUuid === ids[index - 1]) continue;
    const notice = entriesById.get(record.parentUuid);
    if (!sameIdentity(notice) || notice.type !== "system" || notice.subtype !== "informational"
        || notice.tag !== "auto_compact_window" || notice.origin != null || notice.message != null
        || notice.parentUuid !== ids[index - 1]) return null;
  }
  const summary = entriesById.get(segment.anchorUuid);
  if (!sameIdentity(summary) || summary.type !== "user" || summary.message?.role !== "user"
      || summary.isCompactSummary !== true || summary.isVisibleInTranscriptOnly !== true
      || summary.turnOrigin !== "peer" || summary.origin != null || summary.promptSource != null) return null;
  let ancestor = entriesById.get(summary.parentUuid);
  for (let depth = 0; depth < 64 && ancestor?.type === "attachment"; depth++) {
    if (!sameIdentity(ancestor)) return null;
    ancestor = entriesById.get(ancestor.parentUuid);
  }
  return ancestor === entry ? summary.uuid : null;
}

// Interruption closes reply observation, not execution. Never attach a later
// user turn's answer to the original request or claim its side effects stopped.
export function readTranscriptOutcome(sessionId, cwd, msgId, options) {
  return transcriptOutcome(sessionId, cwd, msgId, options);
}

function transcriptOutcome(sessionId, cwd, msgId, { strict = false, reportMissing = false, deliveryProof, targetSocket } = {}, anchor) {
  const missing = reportMissing ? { status: "missing" } : null;
  let records;
  let file;
  try {
    file = findTranscriptFile(sessionId, cwd);
    if (!file) return missing;
    records = readTranscriptRecords(file, msgId, anchor);
  } catch (error) {
    if (strict) throw error;
    if (!reportMissing) return null;
    return error.code === "ENOENT" ? missing : { status: "unreadable" };
  }
  if (!records) return reportMissing ? { status: "unreadable" } : null;
  const { root, absorbed, entries, entriesById, transcriptIds, ambiguous } = records;
  if (!root) return missing;
  const accepted = verifiedPeerRecord(records, file, sessionId, cwd, msgId, deliveryProof, targetSocket);
  if (deliveryProof && !accepted && root.cwd && !matchesDesktopDirectory(root, cwd)) return null;
  const orderedEntries = ambiguous ? entries : [];
  if (!ambiguous) {
    // Claude can persist a reply before its parent attachment; visit late
    // ancestors before their children instead of assuming append order.
    const visited = new Set();
    for (const entry of entries) {
      const ancestors = [];
      const visiting = new Set();
      let ancestor = entry;
      while (ancestor && !visited.has(ancestor)) {
        if (visiting.has(ancestor)) return null;
        visiting.add(ancestor);
        ancestors.push(ancestor);
        ancestor = typeof ancestor.parentUuid === "string" ? entriesById.get(ancestor.parentUuid) : null;
      }
      while (ancestors.length) {
        const ancestor = ancestors.pop();
        visited.add(ancestor);
        orderedEntries.push(ancestor);
      }
    }
  }
  const descendants = new Map();
  const monitorTasksByEntry = new Map();
  const launchesFor = indexBackgroundLaunches(entriesById, orderedEntries);
  const startedGroups = new Set();
  const stoppedTasks = new Set();
  const openLeaves = new Set();
  const launchedTasks = new Set();
  const foreignTurns = new Set();
  const ownNotifications = new Set();
  const passiveLeaves = new Set();
  const interruptions = [];
  const interruptedAncestors = new Set();
  const interruptedGroups = new Set();
  const compactSummaries = new Set();
  const interrupt = (entry, outstanding) => {
    if (typeof entry.uuid !== "string" || !entry.uuid.trim()) return;
    let ancestor = entriesById.get(entry.parentUuid);
    while (ancestor && ancestor !== root && !interruptedAncestors.has(ancestor)) {
      interruptedAncestors.add(ancestor);
      const group = launchesFor(ancestor);
      if (group && !interruptedGroups.has(group)) {
        interruptedGroups.add(group);
        for (const id of group.keys()) passiveLeaves.add(id);
      }
      ancestor = entriesById.get(ancestor.parentUuid ?? ancestor.compactMetadata?.preservedSegment?.tailUuid);
    }
    openLeaves.delete(entry.parentUuid);
    interruptions.push({ entryId: entry.uuid, backgroundTaskIds: [...outstanding.keys()].filter((id) => !stoppedTasks.has(id)) });
  };
  for (const entry of orderedEntries) {
    if (entry === root) { descendants.set(entry.uuid, new Map()); monitorTasksByEntry.set(entry.uuid, new Set()); openLeaves.add(entry.uuid); continue; }
    let parentUuid = entry.parentUuid;
    const preservedTail = entry.compactMetadata?.preservedSegment?.tailUuid;
    if (!ambiguous && !interruptions.length && descendants.has(preservedTail) && openLeaves.has(preservedTail)) {
      const summaryId = compactContinuation(entry, root, entriesById, transcriptIds, sessionId, accepted ? root.cwd : cwd);
      if (summaryId) {
        parentUuid = preservedTail;
        compactSummaries.add(summaryId);
      }
    }
    if (!descendants.has(parentUuid)) continue;
    let taskNotification = null;
    if (entry.type === "attachment" && entry.attachment?.type === "queued_command") {
      // Only a native command record is a boundary. Its text is never used as
      // proof of authorization, cancellation, or successful task completion.
      const handback = isOwnAgentHandback(entry.attachment.origin, launchedTasks);
      if (entry.attachment.commandMode === "prompt" && !handback) {
        interrupt(entry, descendants.get(entry.parentUuid));
        continue;
      }
      // Inline native notifications preserve the chain; only matching task and
      // tool-call identities below can complete an outstanding command.
      if (!handback) {
        if (entry.attachment.commandMode !== "task-notification"
          || !isNativeTaskNotification(entry.attachment.origin)) continue;
        taskNotification = entry.attachment.prompt;
      }
    }
    const role = entry.message?.role;
    const content = entry.message?.content;
    const outstanding = new Map(descendants.get(parentUuid));
    const monitorTasks = new Set(monitorTasksByEntry.get(parentUuid));
    let foreignTurn = foreignTurns.has(parentUuid);
    const toolResults = Array.isArray(content) && content.length > 0 && content.every((part) => part?.type === "tool_result");
    const toolCompanion = isImageToolCompanion(entry, entriesById) || isSkillCompanion(entry, entriesById)
      || isHostRecord(entry, entriesById)
      || entry.promptSource === "system" && entry.turnOrigin === "peer" && isOwnAgentHandback(entry.origin, launchedTasks);
    if (role === "user" && !toolResults && !toolCompanion && !compactSummaries.has(entry.uuid)) {
      const notificationText = typeof content === "string" ? content
        : Array.isArray(content) ? content.filter((part) => typeof part?.text === "string").map((part) => part.text).join("\n") : "";
      const nativeHuman = entry.origin?.kind === "human" && entry.promptSource === "sdk" && entry.turnOrigin === "human";
      const legacyInput = entry.origin == null && entry.promptSource == null && entry.turnOrigin == null;
      const ordinaryInput = !entry.isMeta && (nativeHuman || legacyInput)
        && !notificationText.includes("<task-notification>")
        && (typeof content === "string" && content.trim()
          || Array.isArray(content) && content.length > 0
            && content.every(part => part?.type === "text" && typeof part.text === "string" || nativeHuman && part?.type === "image")
            && content.some(part => part.type === "text" && part.text.trim()));
      if (ordinaryInput || isOtherPeerInput(entry, msgId)) {
        interrupt(entry, outstanding);
        continue;
      }
      // A background command can end one model turn, then resume it through a
      // native task notification. Only that correlated system event may cross
      // the user-message boundary; pasted notification text is never enough.
      if (!isNativeTaskNotification(entry.origin)
        || entry.promptSource !== "system" || ![undefined, "task_notification"].includes(entry.turnOrigin)
        || typeof content !== "string" || !/^<task-notification>\s[\s\S]*<\/task-notification>$/.test(content.trim())) continue;
      taskNotification = content;
    }
    if (typeof taskNotification === "string" && /^<task-notification>\s[\s\S]*<\/task-notification>$/.test(taskNotification.trim())) {
      const header = taskNotification.split("<summary>")[0];
      const field = (name) => {
        if (header.split(`<${name}>`).length !== 2 || header.split(`</${name}>`).length !== 2) return null;
        const matches = [...header.matchAll(new RegExp(`<${name}>([^<>]+)</${name}>`, "g"))];
        return matches.length === 1 ? matches[0][1] : null;
      };
      const taskId = field("task-id");
      const hasField = name => taskNotification.split(`<${name}>`).length === 2
        && taskNotification.split(`</${name}>`).length === 2
        && new RegExp(`<${name}>[\\s\\S]+?</${name}>`).test(taskNotification);
      const monitorProgress = monitorTasks.has(taskId) && !outstanding.has(taskId)
        && hasField("summary") && hasField("event")
        && !/<\/?(?:status|tool-use-id)(?:\s|>)/.test(taskNotification);
      const finished = ["completed", "failed", "killed", "stopped"].includes(field("status"));
      const lostTasks = field("status") === "stopped" && !header.includes("<tool-use-id>")
        ? [...header.matchAll(/<task-id>([^<>]+)<\/task-id>/g)].map((match) => match[1]) : [];
      if (finished && (lostTasks.length || taskId)) {
        const own = ownNotifications.has(parentUuid) || [taskId, ...lostTasks].some((id) => launchedTasks.has(id) || monitorTasks.has(id));
        if (own) {
          foreignTurn = false;
          ownNotifications.add(entry.uuid);
        } else if (role === "user") foreignTurn = true;
      }
      if (lostTasks.length) for (const id of lostTasks) outstanding.delete(id);
      else if (finished && outstanding.has(taskId)
        && (!header.includes("<tool-use-id>") || outstanding.get(taskId) === field("tool-use-id"))) outstanding.delete(taskId);
      else if (role === "user" && !monitorProgress && !(finished && taskId)) continue;
    }
    if (typeof entry.uuid !== "string" || !entry.uuid.trim()) continue;
    const parallel = launchesFor(entry);
    if (parallel) {
      for (const { taskId, toolUseId } of parallel.values()) {
        outstanding.set(taskId, toolUseId);
        launchedTasks.add(taskId);
        if (!startedGroups.has(parallel)) stoppedTasks.delete(taskId);
      }
      startedGroups.add(parallel);
    }
    const stoppedTask = entry.toolUseResult?.task_id;
    if (role === "user" && toolResults && content.length === 1 && outstanding.has(stoppedTask)
      && toolCallFor(entry, content[0].tool_use_id, "TaskStop", entriesById)) {
      stoppedTasks.add(stoppedTask);
      foreignTurn = false;
    }
    descendants.set(entry.uuid, outstanding);
    if (foreignTurn) foreignTurns.add(entry.uuid);
    // Parallel tool results and hook records can be leaf siblings of the real
    // continuation. They are completed observations, not separate reply turns.
    const parentEntry = entriesById.get(entry.parentUuid);
    const launch = launchesFor(parentEntry)?.has(entry.uuid);
    const monitorTaskId = entry.toolUseResult?.taskId;
    if (role === "user" && toolResults && content.length === 1 && typeof monitorTaskId === "string" && /^[\w-]{1,128}$/.test(monitorTaskId)
      && entry.sourceToolAssistantUUID === parentEntry?.uuid
      && parentEntry?.message?.role === "assistant"
      && Number.isSafeInteger(entry.toolUseResult.timeoutMs) && entry.toolUseResult.timeoutMs > 0
      && typeof entry.toolUseResult.persistent === "boolean") {
      const matches = content.filter(part => !part.is_error && typeof part.tool_use_id === "string" && part.tool_use_id
        && Array.isArray(parentEntry.message.content)
        && parentEntry.message.content.filter(call => call.type === "tool_use" && call.name === "Monitor" && call.id === part.tool_use_id).length === 1);
      if (matches.length === 1) monitorTasks.add(monitorTaskId);
    }
    monitorTasksByEntry.set(entry.uuid, monitorTasks);
    const matchedResults = toolResults && !launch && !backgroundLaunch(entry.toolUseResult)
      && content.every((part) => Array.isArray(parentEntry?.message?.content)
        && parentEntry.message.content.some((call) => call.type === "tool_use" && call.id === part.tool_use_id));
    if (matchedResults || toolCompanion || entry.type === "attachment"
      && ["hook_success", "total_tokens_reminder", "deferred_tools_record"].includes(entry.attachment?.type)) {
      passiveLeaves.add(entry.uuid);
    }
    openLeaves.delete(parentUuid);
    openLeaves.add(entry.uuid);
    const apiError = entry.isApiErrorMessage === true;
    if (role !== "assistant" || !apiError && !["end_turn", "stop_sequence"].includes(entry.message.stop_reason)) continue;
    if (foreignTurn || !apiError && [...outstanding.keys()].some((id) => !stoppedTasks.has(id))) continue;
    const text = Array.isArray(content) ? content.filter((part) => part?.type === "text" && typeof part.text === "string").map((part) => part.text).join("\n") : typeof content === "string" ? content : "";
    if (apiError) {
      return { status: "interrupted", source: "transcript", inReplyTo: msgId,
        reasonCode: "CLAUDE_RECIPIENT_API_ERROR",
        reason: `Claude stopped with an API error instead of a reply: ${JSON.stringify(text.trim().slice(0, 300) || "no details")}. Reply waiting ended. Work done before the error may already be complete, and Claude can continue it in a later turn. Inspect the existing task before sending a follow-up; do not resend the original action.`,
        interruptedBy: [entry.uuid], backgroundTaskIds: [...outstanding.keys()].filter(id => !stoppedTasks.has(id)) };
    }
    if (text.trim()) return { status: "reply_received", reply: { text: text.trim(), msgId: entry.uuid, source: "transcript", inReplyTo: msgId, absorbed } };
  }
  if (!ambiguous && interruptions.length && [...openLeaves].every((id) => passiveLeaves.has(id))) {
    return { status: "interrupted", source: "transcript", inReplyTo: msgId,
      reasonCode: "CLAUDE_REPLY_INTERRUPTED",
      reason: "A new conversation command separated this request from later replies. Reply waiting ended; the original task outcome is unknown and any background work may still be running. Inspect the existing task before sending a follow-up; do not resend the original action.",
      interruptedBy: interruptions.map((entry) => entry.entryId),
      backgroundTaskIds: [...new Set(interruptions.flatMap((entry) => entry.backgroundTaskIds))],
    };
  }
  if (accepted) return { status: "delivered", source: "transcript", inReplyTo: msgId };
  return reportMissing && ambiguous ? { status: "unreadable" } : null;
}

const RELOAD_DRAIN_MS = 1000;
const liveEndpoints = new Set();
const handledEvents = new Set();

function stopWithProcess(event, handler) {
  if (handledEvents.has(event)) return;
  handledEvents.add(event);
  process.on(event, handler);
}

const stopLiveEndpoints = () => { for (const endpoint of [...liveEndpoints].reverse()) endpoint.stop(); };

/**
 * Registers this process as a peer that Claude sessions can see in their agent
 * list and reply to. Without a registered socket, Claude has no address to
 * answer on and the conversation stays one-way.
 */
export class PeerEndpoint {
  #deliveryObservers = new Map();

  constructor({ name = `codex-${process.pid}`, cwd = process.cwd(), log = () => {}, env = process.env, protectSocket, signalExit = true } = {}) {
    this.name = name;
    this.cwd = cwd;
    this.log = log;
    this.pid = process.pid;
    this.socketPath = peerSocketPath(this.pid);
    this.registryPath = path.join(sessionsDir(), `${this.pid}.json`);
    this.keyPath = null;
    this.server = null;
    this.inbox = [];
    this.listeners = new Set();
    this.messageSequence = 0;
    this.requestQueues = new Map();
    this.replyWaits = new Set();
    this.unconfirmedReplies = new Map();
    this.started = false;
    this.peerToken = null;
    this.permissionMode = process.env.CLAUDE_BRIDGE_PERMISSION_MODE;
    this.deliveryReceipts = new Map();
    this.sentMessages = new Map();
    this.pendingMessages = new Map();
    this.responsePoll = null;
    this.transcriptPollingPaused = false;
    this.connections = new Set();
    this.activityRevision = 0;
    this.reloadPaused = false;
    this.intakeClosed = false;
    this.registry = null;
    this.signalExit = signalExit;
    this.strict = hardenedBridgeEnabled(env);
    this.protectSocket = protectSocket ?? (hardenedBridgeEnabled(env) ? protectCurrentUserPipe : null);
    this.aclReady = !IS_WINDOWS || !this.protectSocket;
    this.provisionalSockets = new Set();
    this.startGeneration = 0;
    this.startPromise = null;
    this.closed = Promise.resolve();
  }

  /**
   * A bridge killed with SIGKILL leaves its registry entry and socket behind,
   * and Claude then lists a crowd of dead peers with the same name. Sweep the
   * leftovers of previous bridge runs before advertising this one.
   */
  #sweepDeadBridges() {
    const dir = sessionsDir();
    if (!fs.existsSync(dir)) return;
    for (const file of fs.readdirSync(dir)) {
      if (!file.endsWith(".json")) continue;
      const registry = path.join(dir, file);
      const entry = readSessionEntry(registry);
      if (!entry) continue;
      if (entry?.entrypoint !== BRIDGE_ENTRYPOINT) continue;
      if (!entry.pid || entry.pid === this.pid || isProcessAlive(entry.pid)) continue;
      for (const stale of [registry, entry.messagingSocketPath, ...fs.readdirSync(dir)
        .filter((f) => f.startsWith(`${entry.pid}.`) && f.endsWith(".key"))
        .map((f) => path.join(dir, f))]) {
        if (!stale) continue;
        try {
          fs.rmSync(stale, { force: true });
        } catch {}
      }
      this.log(`swept dead bridge peer pid ${entry.pid}`);
    }
  }

  start() {
    if (this.reloadPaused) throw new Error("The peer endpoint is quiesced for reload");
    if (this.intakeClosed) throw new Error("The peer endpoint is shutting down because its MCP client closed");
    if (this.started) return;
    if (this.startPromise) return this.startPromise;
    const starting = this.#startOnce();
    const shared = starting.finally(() => {
      if (this.startPromise === shared) this.startPromise = null;
    });
    this.startPromise = shared;
    return shared;
  }

  async #startOnce() {
    if (!IS_WINDOWS) {
      const taken = new Set([...liveEndpoints].filter((endpoint) => endpoint !== this).map((endpoint) => endpoint.socketPath));
      this.socketPath = peerSocketPath(this.pid);
      for (let index = 2; taken.has(this.socketPath); index += 1) this.socketPath = path.join(SOCKET_DIR, `${this.pid}-${index}.sock`);
    }
    liveEndpoints.add(this);
    try { await this.#listen(); }
    catch (error) {
      if (!this.started) {
        if (this.server?.listening) {
          await this.#closeServer();
          this.#removeRegistration();
        }
        liveEndpoints.delete(this);
      }
      throw error;
    }
  }

  async #listen() {
    this.#sweepDeadBridges();
    const procStart = readProcessStart(this.pid) ?? "";
    const peerToken = crypto.randomBytes(16).toString("hex");
    this.peerToken = peerToken;
    this.keyPath = peerKeyPath(this.pid, this.socketPath);

    if (!IS_WINDOWS) fs.mkdirSync(SOCKET_DIR, { recursive: true });
    fs.mkdirSync(sessionsDir(), { recursive: true });
    if (!IS_WINDOWS && fs.existsSync(this.socketPath)) fs.rmSync(this.socketPath, { force: true });

    const generation = ++this.startGeneration;
    this.aclReady = !IS_WINDOWS || !this.protectSocket;
    await new Promise((resolve, reject) => {
      this.server = net.createServer((socket) => this.#handleConnection(socket));
      this.server.on("error", reject);
      this.server.listen(this.socketPath, resolve);
    });
    if (!IS_WINDOWS) fs.chmodSync(this.socketPath, 0o600);
    if (IS_WINDOWS && this.protectSocket) {
      try {
        await this.protectSocket(this.socketPath);
        if (generation !== this.startGeneration) throw new Error("Peer pipe ACL startup was cancelled");
        this.aclReady = true;
        for (const socket of this.provisionalSockets) socket.destroy();
        this.provisionalSockets.clear();
      } catch (error) {
        for (const socket of this.provisionalSockets) socket.destroy();
        this.provisionalSockets.clear();
        await this.#closeServer();
        throw error;
      }
    }
    if (generation !== this.startGeneration) {
      for (const socket of this.provisionalSockets) socket.destroy();
      this.provisionalSockets.clear();
      await this.#closeServer();
      throw new Error("Peer endpoint startup was cancelled");
    }

    const processIdentity = procStart ? (IS_WINDOWS ? { procStart, procStartFt: procStart } : { procStart }) : {};
    this.registry = {
      pid: this.pid,
      sessionId: crypto.randomUUID(),
      cwd: this.cwd,
      startedAt: Date.now(),
      ...processIdentity,
      version: CLAUDE_VERSION_HINT,
      peerProtocol: PEER_PROTOCOL_VERSION,
      kind: "interactive",
      entrypoint: BRIDGE_ENTRYPOINT,
      messagingSocketPath: this.socketPath,
      name: this.name,
      nameSource: "derived",
    };
    fs.writeFileSync(this.registryPath, JSON.stringify(this.registry), { mode: 0o600 });
    fs.writeFileSync(this.keyPath, JSON.stringify({ peerToken, ...processIdentity }), { mode: 0o600 });

    for (const signal of this.signalExit ? ["SIGINT", "SIGTERM"] : []) {
      stopWithProcess(signal, () => {
        stopLiveEndpoints();
        process.exit(0);
      });
    }
    stopWithProcess("exit", stopLiveEndpoints);

    this.started = true;
    this.transcriptPollingPaused = false;
    this.#startTranscriptPolling();
    this.log(`peer "${this.name}" listening on ${this.socketPath}`);
  }

  #closeServer() {
    const server = this.server;
    return new Promise((resolve) => {
      if (!server) return resolve();
      try {
        if (!server.listening) return resolve();
        server.close(() => resolve());
      } catch {
        resolve();
      }
    });
  }

  #handleConnection(socket) {
    if (IS_WINDOWS && !this.aclReady) {
      this.provisionalSockets.add(socket);
      socket.once("close", () => this.provisionalSockets.delete(socket));
      socket.once("error", () => {});
      return;
    }
    this.activityRevision += 1;
    this.connections.add(socket);
    socket.once("close", () => this.connections.delete(socket));
    if (this.reloadPaused) { socket.destroy(); return; }
    let buffer = "";
    let authenticated = false;
    let firstLine = true;
    socket.setEncoding("utf8");
    socket.on("data", (chunk) => {
      this.activityRevision += 1;
      if (this.reloadPaused) { socket.destroy(); return; }
      buffer += chunk;
      if (buffer.length > 1048576) { socket.destroy(); return; }
      let index;
      while ((index = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, index).trim();
        buffer = buffer.slice(index + 1);
        if (!line) {
          if (IS_WINDOWS && !authenticated) { socket.destroy(); return; }
          continue;
        }
        let message;
        try {
          const frame = JSON.parse(line);
          if (firstLine && frame?.type === "auth") {
            firstLine = false;
            const supplied = typeof frame.token === "string" ? Buffer.from(frame.token) : Buffer.alloc(0);
            const expected = Buffer.from(this.peerToken ?? "");
            authenticated = expected.length > 0 && supplied.length === expected.length && crypto.timingSafeEqual(supplied, expected);
            if (!authenticated) { socket.destroy(); return; }
            continue;
          }
          firstLine = false;
          if (IS_WINDOWS && !authenticated) { socket.destroy(); return; }
          if (frame?.type === "control" && frame.action === "peer_message_status") {
            this.#receiveDeliveryStatus(frame);
            continue;
          }
          message = parseFrame(line);
        } catch {
          if (IS_WINDOWS && !authenticated) { socket.destroy(); return; }
          this.log("ignored malformed peer frame");
          continue;
        }
        if (!message) continue;
        this.#receiveMessage(message);
      }
    });
    socket.on("error", (err) => this.log(`peer socket error: ${err.message}`));
  }

  async #notifyDelivery(listener, ...args) {
    if (typeof listener !== "function") return;
    try { await listener(...args); }
    catch {
      try { await this.log("peer delivery observer failed"); } catch {}
    }
  }

  #receiveDeliveryStatus(frame) {
    const id = frame.orig_msg_id;
    const pending = this.pendingMessages.get(id) ?? this.#deliveryObservers.get(id);
    const fromSocket = decodePeerAddress(frame.from);
    if (!fromSocket || pending?.targetSocket !== fromSocket) return;
    const status = frame.status_detail === "refused" ? "refused" : frame.status;
    if (!PEER_REFUSALS.has(status) && status !== "delivered" && status !== "held") return;
    const previous = this.deliveryReceipts.get(id)?.status;
    if (status === previous || previous === "delivered" && status === "held") return;
    const receipt = { status, reason: typeof frame.reason === "string" ? frame.reason : "", fromSocket };
    this.deliveryReceipts.set(id, receipt);
    if (PEER_REFUSALS.has(status)) {
      this.#deliveryObservers.delete(id);
      this.#removePendingReply(fromSocket, id);
    }
    this.#notifyDelivery(pending.onDeliveryStatus, { ...receipt }, id);
  }

  #receiveMessage(message) {
    const key = message.inReplyTo ?? [...this.pendingMessages].find(([, entry]) => entry.targetSocket === message.fromSocket)?.[0];
    const pending = this.pendingMessages.get(key);
    const correlated = pending && (!pending.transcriptSession || (message.source === "transcript" && message.inReplyTo === key));
    if (this.strict && !(key && correlated && pending.targetSocket === message.fromSocket)) {
      this.log(`ignored uncorrelated inbound peer message from ${message.fromSocket ?? "?"} in hardened mode`);
      return;
    }
    const record = { ...message };
    if (key && correlated && pending.targetSocket === record.fromSocket) {
      const sent = this.sentMessages.get(key);
      if (sent) {
        record.inReplyTo = key;
        record.replyThreadId = sent.replyThreadId ?? null;
        record.accountContext = sent.accountContext ?? null;
        record.cwd = sent.transcriptSession?.cwd ?? null;
        record.senderCwd = sent.scopeBindings?.sender?.path ?? null;
        record.scopeBindings = sent.scopeBindings ?? null;
        sent.reply = record;
      }
      this.#removePendingReply(record.fromSocket, key);
    }
    this.#publishMessage(record);
  }

  #publishMessage(record) {
    this.activityRevision += 1;
    Object.assign(record, { receivedAt: Date.now(), sequence: ++this.messageSequence });
    this.inbox.push(record);
    this.log(`inbox <- ${record.fromSocket ?? "?"}: ${record.text.length} characters`);
    for (const listener of [...this.listeners]) {
      try { listener(record); }
      catch (err) { this.log(`peer listener error: ${err.message}`); }
    }
  }

  #startTranscriptPolling() {
    if (this.reloadPaused || this.transcriptPollingPaused || this.responsePoll
      || ![...this.pendingMessages.values()].some(entry => entry.transcriptSession)) return;
    this.responsePoll = globalThis.setInterval(() => this.#refreshTranscriptReplies(), 250);
    this.responsePoll.unref();
  }

  #refreshTranscriptReplies() {
    if (this.reloadPaused || this.transcriptPollingPaused) return;
    for (const [msgId, pending] of this.pendingMessages) {
      if (!pending.transcriptSession) continue;
      const { sessionId, cwd } = pending.transcriptSession;
      let stamp;
      try {
        const file = findTranscriptFile(sessionId, cwd);
        if (!file) continue;
        const stat = fs.statSync(containedTranscript(file), { bigint: true });
        stamp = `${stat.dev}:${stat.ino}:${stat.mtimeNs}:${stat.ctimeNs}:${stat.size}`;
      } catch { delete pending.transcriptConfirmed; delete pending.transcriptStamp; continue; }
      if (stamp === pending.transcriptStamp) continue;
      delete pending.transcriptConfirmed;
      let outcome;
      try {
        outcome = transcriptOutcome(sessionId, cwd, msgId, { strict: true,
          deliveryProof: this.sentMessages.get(msgId)?.deliveryProof, targetSocket: pending.targetSocket }, pending.transcriptAnchor);
      }
      catch { continue; }
      pending.transcriptStamp = stamp;
      if (outcome?.status === "delivered") pending.transcriptConfirmed = true;
      if (outcome?.reply) this.#receiveMessage({ ...outcome.reply, fromSocket: pending.targetSocket });
      else if (outcome?.status === "interrupted") {
        this.deliveryReceipts.set(msgId, { ...outcome, fromSocket: pending.targetSocket, observedAt: Date.now() });
        this.#removePendingReply(pending.targetSocket, msgId);
        const sent = this.sentMessages.get(msgId);
        // A terminal observation is a bridge notification, never a Claude reply.
        // Retain the send's original routing and scope for inbox filtering and
        // forwarding; do not infer either from the currently active task.
        this.#publishMessage({
          kind: "delivery_status", source: "bridge", status: "interrupted",
          msgId: `interrupted:${msgId}`, inReplyTo: msgId, fromSocket: pending.targetSocket,
          replyThreadId: sent?.replyThreadId ?? null, accountContext: sent?.accountContext ?? null,
          cwd: sent?.transcriptSession?.cwd ?? null, senderCwd: sent?.scopeBindings?.sender?.path ?? null,
          scopeBindings: sent?.scopeBindings ?? null,
          outcome: "unknown", waitEnded: true, taskCancelled: false, retrySafe: false,
          reasonCode: outcome.reasonCode, interruptedBy: outcome.interruptedBy, backgroundTaskIds: outcome.backgroundTaskIds,
          text: `[Bridge delivery status: ${outcome.reasonCode}]\nMessage id: ${msgId}\n${outcome.reason}`,
        });
        this.log(`reply observation interrupted for ${msgId}; task outcome remains unknown`);
      }
    }
    if (![...this.pendingMessages.values()].some((entry) => entry.transcriptSession)) {
      globalThis.clearInterval(this.responsePoll);
      this.responsePoll = null;
    }
  }

  /**
   * Codex starts one bridge per session, so several peers advertise at once.
   * Renaming to the bound thread is what lets a human tell them apart in
   * Claude's agent list.
   */
  rename(name) {
    if (!name || name === this.name) return this.name;
    this.name = name;
    if (this.started && this.registry) {
      this.registry.name = name;
      if (this.#advertised()) fs.writeFileSync(this.registryPath, JSON.stringify(this.registry), { mode: 0o600 });
      this.log(`peer renamed to "${name}"`);
    }
    return this.name;
  }

  onMessage(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  #assertNewMessageId(id) {
    if (!uuid(id)) throw Object.assign(new Error("The peer message ID must be a UUID."), { code: "PEER_MESSAGE_ID_INVALID", sent: false });
    if (this.sentMessages.has(id) || this.pendingMessages.has(id) || this.deliveryReceipts.has(id) || this.#deliveryObservers.has(id)) {
      throw Object.assign(new Error("The peer message ID is already in use."), { code: "PEER_MESSAGE_ID_CONFLICT", sent: false });
    }
  }

  async send(targetSocket, text, { priority = "next", msgId, permissionMode = this.permissionMode, beforeSend, onDeliveryStatus } = {}) {
    if (this.reloadPaused) throw new Error("The peer endpoint is quiesced; no message was sent");
    const frame = buildFrame({ text, fromSocket: this.socketPath, fromName: this.name, priority, permissionMode });
    if (msgId) frame.uuid = frame.msg_id = msgId;
    const token = readPeerToken(targetSocket);
    const line = (token ? JSON.stringify({ type: "auth", token }) + "\n" : "") + JSON.stringify(frame) + "\n";
    for (let attempt = 1; attempt <= PEER_SEND_ATTEMPTS; attempt += 1) {
      await beforeSend?.();
      try {
        await new Promise((resolve, reject) => {
          const client = net.connect({ path: targetSocket });
          this.connections.add(client);
          client.once("close", () => this.connections.delete(client));
          let connected = false;
          let writeStarted = false;
          let settled = false;
          let timer;
          const armTimeout = (phase, duration) => {
            globalThis.clearTimeout(timer);
            timer = globalThis.setTimeout(() => {
              const error = new Error(`timed out ${phase} ${targetSocket}`);
              error.code = phase === "verifying sender for" ? "PEER_VERIFY_TIMEOUT" : "ETIMEDOUT";
              finish(error);
              client.destroy();
            }, duration);
          };
          const finish = (error) => {
            if (settled) return;
            settled = true;
            globalThis.clearTimeout(timer);
            if (error) {
              if (writeStarted) error.deliveryUncertain = true;
              reject({ error, retryable: !connected && !writeStarted });
            } else {
              resolve();
            }
          };
          armTimeout("connecting to", PEER_CONNECT_TIMEOUT_MS);
          client.once("connect", async () => {
            connected = true;
            // An established connection must not time out while a long rollout
            // and native ownership are being verified. Keep a separate bound;
            // a late verification result still cannot write after settlement.
            armTimeout("verifying sender for", PEER_VERIFY_TIMEOUT_MS);
            try {
              await beforeSend?.();
              if (settled) return;
              if (onDeliveryStatus) {
                this.#assertNewMessageId(frame.msg_id);
                this.#deliveryObservers.set(frame.msg_id, { targetSocket, onDeliveryStatus });
              }
              armTimeout("writing to", PEER_CONNECT_TIMEOUT_MS);
              writeStarted = true;
              client.write(line, (error) => {
                if (error) {
                  finish(error);
                  return;
                }
                client.end();
                finish();
              });
            } catch (error) {
              finish(error);
              client.destroy();
            }
          });
          client.once("error", finish);
        });
        return frame.msg_id;
      } catch (failure) {
        const error = failure?.error ?? failure;
        if (!failure?.retryable || attempt === PEER_SEND_ATTEMPTS || !RETRYABLE_PEER_ERRORS.has(error?.code)) {
          throw error;
        }
        await new Promise((resolve) => globalThis.setTimeout(resolve, PEER_RETRY_DELAY_MS));
      }
    }
    return frame.msg_id;
  }

  #checkPending(targetSocket, msgId, concurrent, transcriptSession, accountContext) {
    const outstanding = this.unconfirmedReplies.get(targetSocket) ?? 0;
    const earlier = outstanding - (this.pendingMessages.get(msgId)?.targetSocket === targetSocket ? 1 : 0);
    if (earlier <= 0) return;
    let confirmed = 0;
    let blockedId;
    for (const [id, pending] of this.pendingMessages) {
      if (id === msgId || pending.targetSocket !== targetSocket) continue;
      const sent = this.sentMessages.get(id);
      const source = sent?.transcriptSession;
      const receipt = this.deliveryReceipts.get(id);
      if (!concurrent || !sent?.allowConcurrentReplies || sent.targetSocket !== targetSocket ||
          !verifiedDesktopRecipient(targetSocket, source, sent.accountContext) ||
          source.sessionId !== transcriptSession.sessionId || source.desktop.taskId !== transcriptSession.desktop.taskId ||
          !matchesDesktopDirectory(source.desktop, transcriptSession.desktop.cwd) || sent.accountContext.claude !== accountContext.claude ||
          sent.accountContext.codex !== accountContext.codex ||
          !(receipt ? receipt.status === "delivered" && receipt.fromSocket === targetSocket :
            verifiedTranscriptAnchor(id, sent, receipt, pending.transcriptAnchor))) {
        blockedId = id;
        break;
      }
      confirmed++;
    }
    if (confirmed !== earlier) {
      throw Object.assign(new Error(
        `${earlier} earlier message(s) to ${targetSocket} still await a reply; this message was not sent. ` +
        (concurrent ? "Inspect the original receipt and wait for confirmed delivery or a reply. " : "Inspect read_claude_delivery and wait for Claude's outstanding replies. ") +
        "Changing waitSec or starting another bridge must not be used to bypass a pending message."
      ), { code: "PEER_REPLY_PENDING", sent: false, msgId: blockedId });
    }
  }

  async sendAndWait(targetSocket, text, { timeoutMs = 120000, priority = "next", msgId: requestedId, transcriptSession, beforeSend, onPrepared, onSent, onDeliveryStatus, permissionMode = this.permissionMode, replyThreadId, senderReview, senderApprovalPolicy, recipient, accountContext, scopeBindings, allowConcurrentReplies = false } = {}) {
    const concurrent = allowConcurrentReplies === true && verifiedDesktopRecipient(targetSocket, transcriptSession, accountContext);
    const previous = this.requestQueues.get(targetSocket) ?? Promise.resolve();
    const write = previous.catch(() => {}).then(async () => {
      await beforeSend?.();
      this.#refreshTranscriptReplies();
      let msgId = requestedId === undefined ? crypto.randomUUID() : requestedId;
      this.#assertNewMessageId(msgId);
      const check = () => this.#checkPending(targetSocket, msgId, concurrent, transcriptSession, accountContext);
      check();
      const unconfirmed = this.unconfirmedReplies.get(targetSocket) ?? 0;
      const since = Date.now();
      const afterSequence = this.messageSequence;
      this.unconfirmedReplies.set(targetSocket, unconfirmed + 1);
      this.pendingMessages.set(msgId, { targetSocket, transcriptSession, onDeliveryStatus });
      this.sentMessages.set(msgId, { targetSocket, transcriptSession, sentAt: since, replyThreadId, permissionMode, senderApprovalPolicy, ...(senderReview ? { senderReview: { ...senderReview } } : {}), ...(recipient ? { recipient: { ...recipient } } : {}), ...(accountContext ? { accountContext: Object.freeze({ ...accountContext }) } : {}), ...(scopeBindings ? { scopeBindings: Object.freeze(structuredClone(scopeBindings)) } : {}) });
      const deliveryProof = concurrent ? peerDeliveryProof(msgId, this.socketPath, text, transcriptSession.sessionId, targetSocket) : undefined;
      if (concurrent) Object.assign(this.sentMessages.get(msgId), { allowConcurrentReplies: true, deliveryProof });
      this.#startTranscriptPolling();
      try {
        await onPrepared?.(msgId, deliveryProof);
        const sentId = await this.send(targetSocket, text, { priority, msgId, permissionMode,
          beforeSend: concurrent ? async () => { await beforeSend?.(); check(); } : beforeSend });
        if (sentId !== msgId) {
          const pendingMessage = this.pendingMessages.get(msgId);
          const earlyReply = this.sentMessages.get(msgId)?.reply;
          if (earlyReply?.inReplyTo === msgId) earlyReply.inReplyTo = sentId;
          this.pendingMessages.delete(msgId);
          this.sentMessages.set(sentId, this.sentMessages.get(msgId));
          this.sentMessages.delete(msgId);
          msgId = sentId;
          if (pendingMessage) this.pendingMessages.set(msgId, pendingMessage);
        }
      } catch (err) {
        const sent = this.sentMessages.get(msgId);
        if (sent) { sent.error = err.message; sent.errorCode = err.code ?? "CLAUDE_PEER_SEND_FAILED"; }
        if (!err.deliveryUncertain) {
          err.sent = false;
          this.#removePendingReply(targetSocket, msgId);
          if (sent) sent.failed = true;
        }
        if (err.code !== "PEER_REPLY_PENDING") err.msgId = msgId;
        throw err;
      }
      this.#notifyDelivery(onSent, msgId);
      return { msgId, since, afterSequence };
    });
    const pending = write.then(async ({ msgId, since, afterSequence }) => {
      const reply = timeoutMs > 0
        ? await this.waitForReply(targetSocket, { timeoutMs, since, afterSequence, msgId })
        : null;
      const delivery = this.deliveryReceipts.get(msgId);
      if (delivery?.fromSocket === targetSocket) return { msgId, reply, delivery };
      if (!delivery && !reply && this.pendingMessages.get(msgId)?.transcriptConfirmed) {
        return { msgId, reply, delivery: { status: "delivered", source: "transcript", fromSocket: targetSocket } };
      }
      return { msgId, reply };
    });
    const barrier = concurrent ? write : pending;
    this.requestQueues.set(targetSocket, barrier);
    if (concurrent) this.replyWaits.add(pending);
    try {
      return await pending;
    } finally {
      this.replyWaits.delete(pending);
      if (this.requestQueues.get(targetSocket) === barrier) this.requestQueues.delete(targetSocket);
    }
  }

  #removePendingReply(fromSocket, msgId) {
    const key = msgId ?? [...this.pendingMessages].find(([, entry]) => entry.targetSocket === fromSocket)?.[0];
    if (!key || this.pendingMessages.get(key)?.targetSocket !== fromSocket) return;
    this.pendingMessages.delete(key);
    const pending = this.unconfirmedReplies.get(fromSocket) ?? 0;
    if (pending > 1) this.unconfirmedReplies.set(fromSocket, pending - 1);
    else this.unconfirmedReplies.delete(fromSocket);
  }

  /**
   * Claude answers with a fresh msg_id rather than an in-reply-to field, so a
   * reply is matched by origin socket and arrival time.
   */
  waitForReply(fromSocket, { timeoutMs = 120000, since = Date.now(), afterSequence = null, msgId } = {}) {
    const expectsTranscript = Boolean(msgId && this.sentMessages.get(msgId)?.transcriptSession);
    const matches = (record) => record.kind !== "delivery_status" && record.fromSocket === fromSocket
      && (!expectsTranscript || (record.source === "transcript" && record.inReplyTo === msgId))
      && (!record.inReplyTo || !msgId || record.inReplyTo === msgId)
      && (afterSequence === null ? record.receivedAt >= since : record.sequence > afterSequence);
    const received = msgId && this.sentMessages.get(msgId)?.reply;
    const existing = received && matches(received) ? received : this.inbox.find(matches);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve) => {
      const finish = (reply) => {
        unsubscribe();
        globalThis.clearTimeout(timer);
        globalThis.clearInterval(poll);
        resolve(reply);
      };
      const timer = globalThis.setTimeout(() => finish(null), timeoutMs);
      const unsubscribe = this.onMessage((record) => {
        if (!matches(record)) return;
        finish(record);
      });
      const poll = msgId ? globalThis.setInterval(() => {
        const receipt = this.deliveryReceipts.get(msgId);
        if (receipt?.fromSocket === fromSocket && (receipt.status === "held" || isTerminalDelivery(receipt))) { finish(null); return; }
      }, 250) : null;
    });
  }

  drainInbox(limit = 20, accepts = () => true) {
    if (!Number.isSafeInteger(limit) || limit < 1) throw new Error("Inbox limit must be a positive integer");
    const selected = [];
    this.inbox = this.inbox.filter((record) => {
      if (selected.length >= limit || !accepts(record)) return true;
      selected.push(record);
      return false;
    });
    return selected;
  }

  readDelivery(msgId) {
    this.#refreshTranscriptReplies();
    const sent = this.sentMessages.get(msgId);
    if (!sent) return null;
    const delivery = this.deliveryReceipts.get(msgId);
    const session = sent.transcriptSession;
    return {
      msgId,
      status: sent.reply ? "reply_received" : sent.failed ? "send_failed" : delivery?.status ?? (this.pendingMessages.get(msgId)?.transcriptConfirmed ? "delivered" : "sent_unconfirmed"),
      reason: delivery?.reason ?? sent.error ?? null,
      ...(sent.errorCode || delivery?.reasonCode ? { reasonCode: sent.errorCode ?? delivery.reasonCode } : {}),
      sentAt: sent.sentAt,
      sessionId: session?.sessionId ?? null,
      cwd: session?.cwd ?? null,
      entrypoint: session?.entrypoint ?? null,
      taskId: session?.desktop?.taskId ?? null,
      title: session?.desktop?.title ?? null,
      senderMode: sent.permissionMode ?? null,
      ...(sent.senderApprovalPolicy !== undefined ? { senderApprovalPolicy: sent.senderApprovalPolicy ?? null } : {}),
      ...(sent.senderReview ? { senderReview: { ...sent.senderReview } } : {}),
      ...(sent.recipient ? { recipientPermissionMode: sent.recipient.permissionMode ?? null, recipientPermissionClass: sent.recipient.permissionClass ?? null, recipientInboundPolicy: sent.recipient.inboundPolicy ?? null } : {}),
      replyThreadId: sent.replyThreadId ?? null,
      ...(sent.accountContext ? { accountContext: { ...sent.accountContext } } : {}),
      ...(sent.scopeBindings ? { scopeBindings: structuredClone(sent.scopeBindings), senderCwd: sent.scopeBindings.sender?.path ?? null } : {}),
      pending: this.pendingMessages.has(msgId),
      ...(isInterruptedDelivery(delivery) ? {
        outcome: "unknown", waitEnded: true, taskCancelled: false, retrySafe: false,
        nextAction: "inspect_existing_task_then_follow_up",
        interruption: { reasonCode: delivery.reasonCode, source: delivery.source,
          observedAt: delivery.observedAt, entryIds: delivery.interruptedBy,
          backgroundTaskIds: delivery.backgroundTaskIds },
      } : {}),
      ...(sent.reply ? { reply: sent.reply.text, source: sent.reply.source ?? "peer", ...(sent.reply.absorbed ? { replyAbsorbed: true } : {}), ...(sent.reply.forwardingError ? { forwardingError: { ...sent.reply.forwardingError } } : {}) } : {}),
    };
  }

  reloadReason() {
    this.#refreshTranscriptReplies();
    if (this.connections.size) return "Peer socket connections are still open";
    if (this.requestQueues.size || this.replyWaits.size) return "Claude messages are still being sent";
    const counts = new Map();
    for (const [id, pending] of this.pendingMessages) {
      const sent = this.sentMessages.get(id);
      if (!verifiedTranscriptAnchor(id, sent, this.deliveryReceipts.get(id), pending.transcriptAnchor)
        || pending.targetSocket !== sent.targetSocket || JSON.stringify(pending.transcriptSession) !== JSON.stringify(sent.transcriptSession)) {
        return "Claude messages still have pending or unconfirmed delivery";
      }
      counts.set(sent.targetSocket, (counts.get(sent.targetSocket) ?? 0) + 1);
    }
    if (counts.size !== this.unconfirmedReplies.size || [...counts].some(([socket, count]) => this.unconfirmedReplies.get(socket) !== count)) {
      return "Claude messages still have pending or unconfirmed delivery";
    }
    for (const [id, sent] of this.sentMessages) {
      if (!sent.reply && !sent.failed && !isTerminalDelivery(this.deliveryReceipts.get(id)) && !this.pendingMessages.has(id)) {
        return "A Claude delivery outcome remains unconfirmed";
      }
    }
    return null;
  }

  async quiesce() {
    const reason = this.reloadReason();
    if (reason) throw new Error(reason);
    const withdrawn = this.started && !IS_WINDOWS;
    if (withdrawn) { try { fs.rmSync(this.socketPath, { force: true }); } catch {} }
    await drainPendingAccepts();
    const deadline = Date.now() + RELOAD_DRAIN_MS;
    while (this.connections.size && Date.now() < deadline) await new Promise((resolve) => globalThis.setTimeout(resolve, 10));
    const late = this.reloadReason();
    if (late) {
      if (withdrawn) {
        try { this.server?.close(); } catch {}
        this.started = false;
      }
      throw new Error(late);
    }
    const revision = this.activityRevision;
    this.reloadPaused = true;
    globalThis.clearInterval(this.responsePoll);
    this.responsePoll = null;
    if (this.server?.listening) {
      await new Promise((resolve, reject) => this.server.close((error) => error ? reject(error) : resolve()));
    }
    this.started = false;
    this.#removeRegistration();
    if (revision !== this.activityRevision || this.reloadReason()) throw new Error("Peer activity raced with reload; the endpoint remains quiesced");
  }

  closeIntake() {
    this.intakeClosed = true;
    this.#removeRegistration();
    if (this.server?.listening) this.server.close();
  }

  async resume() {
    this.reloadPaused = false;
    await this.start();
  }

  exportReloadState() {
    const reason = this.reloadReason();
    if (reason || this.started && !this.reloadPaused) throw new Error(reason ?? "Quiesce the peer endpoint before exporting state");
    return cloneReloadState({ name: this.name, messageSequence: this.messageSequence, inbox: this.inbox,
      sentMessages: [...this.sentMessages], deliveryReceipts: [...this.deliveryReceipts],
      pendingMessages: [...this.pendingMessages].map(([id, pending]) => [id, { targetSocket: pending.targetSocket, transcriptSession: pending.transcriptSession,
        transcriptAnchor: pending.transcriptAnchor ?? "peer" }]) });
  }

  restoreReloadState(input) {
    if (this.started || this.connections.size || this.sentMessages.size || this.inbox.length || this.pendingMessages.size
      || this.unconfirmedReplies.size || this.requestQueues.size || this.responsePoll) throw new Error("Peer reload state requires an empty dormant endpoint");
    const state = cloneReloadState(input);
    if (!state || typeof state.name !== "string" || !state.name || !Number.isSafeInteger(state.messageSequence) || state.messageSequence < 0
      || !Array.isArray(state.inbox) || !Array.isArray(state.sentMessages) || !Array.isArray(state.deliveryReceipts)
      || state.pendingMessages !== undefined && !Array.isArray(state.pendingMessages)) throw new Error("Invalid peer reload state");
    const restoreMap = (entries) => {
      const restored = new Map();
      for (const pair of entries) {
        if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== "string" || !pair[0] || restored.has(pair[0])
          || !pair[1] || typeof pair[1] !== "object" || Array.isArray(pair[1])) throw new Error("Invalid peer reload record");
        restored.set(pair[0], pair[1]);
      }
      return restored;
    };
    const sentMessages = restoreMap(state.sentMessages);
    const deliveryReceipts = restoreMap(state.deliveryReceipts);
    const pendingMessages = restoreMap(state.pendingMessages ?? []);
    const unconfirmedReplies = new Map();
    for (const [id, pending] of pendingMessages) {
      const sent = sentMessages.get(id);
      const expected = Object.hasOwn(pending, "transcriptAnchor") ? pending.transcriptAnchor : UNVERSIONED_TRANSCRIPT;
      const anchor = verifiedTranscriptAnchor(id, sent, deliveryReceipts.get(id), expected);
      if (!anchor
        || pending.targetSocket !== sent.targetSocket || JSON.stringify(pending.transcriptSession) !== JSON.stringify(sent.transcriptSession)) {
        throw new Error("Invalid pending Claude transcript reload record");
      }
      delete pending.transcriptStamp;
      pending.transcriptAnchor = anchor;
      unconfirmedReplies.set(sent.targetSocket, (unconfirmedReplies.get(sent.targetSocket) ?? 0) + 1);
    }
    for (const record of state.inbox) {
      if (!record || typeof record.text !== "string" || !Number.isSafeInteger(record.sequence) || record.sequence < 1
        || record.sequence > state.messageSequence || !Number.isFinite(record.receivedAt)) throw new Error("Invalid inbox reload record");
    }
    for (const [id, sent] of sentMessages) {
      if (typeof sent.targetSocket !== "string" || !sent.targetSocket || !Number.isFinite(sent.sentAt)
        || sent.reply && (typeof sent.reply.text !== "string" || sent.reply.inReplyTo !== id)
        || !sent.reply && !sent.failed && !isTerminalDelivery(deliveryReceipts.get(id)) && !pendingMessages.has(id)
        || isInterruptedDelivery(deliveryReceipts.get(id)) && deliveryReceipts.get(id).inReplyTo !== id) {
        throw new Error("Invalid or unconfirmed Claude delivery reload record");
      }
    }
    this.name = state.name;
    this.messageSequence = state.messageSequence;
    this.inbox = state.inbox;
    this.sentMessages = sentMessages;
    this.deliveryReceipts = deliveryReceipts;
    this.pendingMessages = pendingMessages;
    this.unconfirmedReplies = unconfirmedReplies;
    this.transcriptPollingPaused = true;
  }

  #advertised() {
    try { return JSON.parse(fs.readFileSync(this.registryPath, "utf8")).messagingSocketPath === this.socketPath; }
    catch { return false; }
  }

  #removeRegistration() {
    if (!liveEndpoints.delete(this)) return;
    const remaining = [...liveEndpoints].findLast((endpoint) => endpoint.started && endpoint.registry);
    if (!remaining) {
      try { fs.rmSync(this.registryPath, { force: true }); } catch {}
    } else if (this.#advertised()) {
      try { fs.writeFileSync(remaining.registryPath, JSON.stringify(remaining.registry), { mode: 0o600 }); } catch {}
    }
    for (const file of [this.socketPath, this.keyPath]) {
      if (!file) continue;
      try { fs.rmSync(file, { force: true }); } catch {}
    }
  }

  stop() {
    this.startGeneration += 1;
    this.aclReady = !IS_WINDOWS || !this.protectSocket;
    for (const socket of this.provisionalSockets) socket.destroy();
    this.provisionalSockets.clear();
    globalThis.clearInterval(this.responsePoll);
    this.responsePoll = null;
    this.pendingMessages.clear();
    this.#deliveryObservers.clear();
    for (const id of this.deliveryReceipts.keys()) if (!this.sentMessages.has(id)) this.deliveryReceipts.delete(id);
    const server = this.server;
    this.closed = new Promise((resolve) => {
      if (!server) return resolve();
      try { server.close(() => resolve()); }
      catch { resolve(); }
    });
    for (const socket of this.connections) socket.destroy();
    this.connections.clear();
    this.#removeRegistration();
    this.started = false;
  }
}
