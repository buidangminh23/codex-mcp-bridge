import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

import { IS_MACOS, IS_WINDOWS, PLATFORM_LABEL, codexHome, homeDir } from "./platform.mjs";
import { assertAccountIdentity, readBridgeAccounts } from "./bridge-account-context.mjs";
import { hardenedBridgeEnabled } from "./hardened-root-policy.mjs";
import { nativeCall, nativeProcesses } from "./native-helper.mjs";
import { replaceFileSync } from "./file-replace.mjs";
import { LengthPrefixedBuffer } from "./ipc-frames.mjs";
import { isConfirmedDesktopSend } from "./desktop-send-result.mjs";

/**
 * The Codex Desktop app owns the per-thread writer lock of every thread it has
 * open, and it keeps it for as long as the thread is open. Anything that wants
 * to write into such a thread by attaching a second app-server loses: the
 * app-server answers `thread <id> already has an active writer`. Closing the
 * thread first is not an answer either, because the whole point of binding a
 * thread is that the human keeps watching it in Codex Desktop.
 *
 * The way through is to stop bringing a second writer. A companion MCP process
 * launched by Codex Desktop's own app-server already sits inside the app's
 * context, so it can ask that app-server to deliver the message on the app's
 * behalf. No resume, no attach, no second app-server, no lock to fight over.
 *
 * This module is the client half - the part `claude-bridge` talks to. The
 * companion half lives in `native-relay-companion.mjs`.
 */

/**
 * Measured, not documented. `codex_app.send_message_to_thread` is an internal
 * of the Codex Desktop native tools pipe, on the same footing as the Claude
 * peer protocol in `peer-protocol.mjs`: it works today and carries no public
 * contract. When Codex changes it, this constant and `nativeDispatchParams`
 * below are the two places to fix, and `CODEX_NATIVE_RELAY_METHOD` overrides
 * the name without a release.
 */
export const NATIVE_DISPATCH_METHOD = "tools/call";

export const RELAY_PROTOCOL_VERSION = 1;
export const ACCOUNT_RELAY_PROTOCOL_VERSION = 2;

// Requests carry commands; responses may contain a long Desktop history.
export const MAX_REQUEST_FRAME_BYTES = 128 * 1024;
export const MAX_RESPONSE_FRAME_BYTES = 8 * 1024 * 1024;
export const MAX_FRAME_BYTES = MAX_REQUEST_FRAME_BYTES;

const DEFAULT_TIMEOUT_MS = 30000;
const RELAY_SOCKET_NAME = "native-relay.sock";
const WINDOWS_RELAY_SOCKET = "\\\\.\\pipe\\LOCAL\\codex-native-relay";
const RELAY_CONFIG_NAME = "native-relay.json";

export class NativeRelayError extends Error {
  constructor(message, code, { reachedCompanion = false, boundary, bytes, limit } = {}) {
    super(message);
    this.name = "NativeRelayError";
    this.code = code;
    this.reachedCompanion = reachedCompanion;
    if (boundary !== undefined) this.boundary = boundary;
    if (bytes !== undefined) this.bytes = bytes;
    if (limit !== undefined) this.limit = limit;
  }
}

export function responseTooLargeError(boundary, bytes, limit = MAX_RESPONSE_FRAME_BYTES) {
  return new NativeRelayError(`Response at ${boundary} exceeds ${limit} bytes (${bytes} bytes received or required); reduce the requested turns or outputs`, "RESPONSE_TOO_LARGE", { boundary, bytes, limit, reachedCompanion: true });
}

export { codexHome };

export function checkRelayAccount(identity, env) {
  assertAccountIdentity(identity, readBridgeAccounts({ env, identity }));
}

export function codexAccountName(env = process.env) {
  const home = path.resolve(codexHome(env));
  if (path.relative(path.dirname(home), path.resolve(homeDir(env))) !== "") return null;
  return /^\.codex-([a-z0-9]{1,32})$/i.exec(path.basename(home))?.[1].toLowerCase() ?? null;
}

export function relaySocketPath(env = process.env) {
  const account = IS_WINDOWS ? codexAccountName(env) : null;
  return env.CODEX_NATIVE_RELAY_SOCKET ?? (IS_WINDOWS ? `${WINDOWS_RELAY_SOCKET}${account ? `-account-${account}` : ""}` : path.join(codexHome(env), RELAY_SOCKET_NAME));
}

export function desktopTaskSocketPath(env = process.env) {
  return env.CODEX_NATIVE_RELAY_SOCKET ?? `${relaySocketPath(env)}-desktop-tasks`;
}

export function accountRelaySocketPath(env = process.env) {
  return `${relaySocketPath(env)}-accounts-v2`;
}

export function relayAccountContext(value) {
  if (value === undefined) return undefined;
  const keys = value && typeof value === "object" && !Array.isArray(value) ? Object.keys(value) : [];
  if (!exactObject(value, ["claude", "codex"]) || !keys.includes("codex") || keys.some((key) => typeof value[key] !== "string" || !/^[a-f0-9]{64}$/.test(value[key]))) {
    throw beforeWriteError(new NativeRelayError("A bound relay request requires an exact Codex account fingerprint and, when present, an exact Claude account fingerprint", "RELAY_BAD_REQUEST"));
  }
  return Object.freeze(keys.includes("claude") ? { claude: value.claude, codex: value.codex } : { codex: value.codex });
}

function beforeWriteError(error) {
  const failure = new NativeRelayError(error?.message ?? "Relay preflight failed before dispatch", typeof error?.code === "string" ? error.code : "RELAY_PREFLIGHT_FAILED", { ...error, reachedCompanion: false });
  failure.sent = false;
  return failure;
}

function validateBeforeSend(beforeSend) {
  if (beforeSend !== undefined && typeof beforeSend !== "function") throw beforeWriteError(new NativeRelayError("Relay beforeSend must be a function", "RELAY_BAD_REQUEST"));
}

export function desktopTasksConfigured(env = process.env) {
  return env.CODEX_BRIDGE_DESKTOP_TASKS !== undefined
    ? env.CODEX_BRIDGE_DESKTOP_TASKS === "1"
    : readRelayConfig(env)?.desktopTasks === true;
}

export function relayConfigPath(env = process.env) {
  return path.join(codexHome(env), RELAY_CONFIG_NAME);
}

function isSocketFile(target) {
  try {
    return fs.statSync(target).isSocket();
  } catch {
    return false;
  }
}

function isRelayEndpoint(target) {
  if (IS_WINDOWS) {
    return typeof target === "string" && target.toLowerCase().startsWith("\\\\.\\pipe\\") && fs.existsSync(target);
  }
  return isSocketFile(target);
}

export function readRelayConfig(env = process.env, { strict = false } = {}) {
  const file = relayConfigPath(env);
  for (let attempt = 1; ; attempt += 1) {
    try {
      const parsed = JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
    } catch (error) {
      if (!strict || error.code === "ENOENT" || error instanceof SyntaxError) return null;
      if (attempt === 5) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50 * attempt);
    }
  }
}

/**
 * `codex_app.send_message_to_thread` runs against an executor thread, which has
 * to be a real Codex thread and is not the destination: a synthetic UUID is
 * rejected with `NATIVE_DISPATCH_FAILED`, so the id cannot be invented at call
 * time. A thread dedicated to the relay keeps that requirement off the
 * destination thread, which stays open in Codex Desktop and untouched.
 *
 * The order is deliberate: an explicit `CODEX_RELAY_ID` wins so a single run
 * can be pointed elsewhere without editing state, then the id bootstrapped
 * once into `~/.codex/native-relay.json`, and then an error. Never a guess -
 * an invented executor fails inside Codex with a message that says nothing
 * about the missing configuration that actually caused it.
 */
export function resolveRelayThreadId(env = process.env) {
  const explicit = env.CODEX_RELAY_ID?.trim();
  if (explicit) return { threadId: explicit, source: "CODEX_RELAY_ID" };

  const persisted = readRelayConfig(env)?.relayThreadId;
  if (typeof persisted === "string" && persisted.trim()) {
    return { threadId: persisted.trim(), source: relayConfigPath(env) };
  }

  throw new NativeRelayError(
    `No Codex relay thread is configured. Set CODEX_RELAY_ID, or bootstrap one into ${relayConfigPath(env)} ` +
      "with: node scripts/install-native-relay.mjs",
    "RELAY_THREAD_UNCONFIGURED",
  );
}

/**
 * Builds the parameters of the native dispatch. Kept apart from the transport
 * so the one shape this project cannot verify against a published schema sits
 * in a single named function with a single test, rather than inline in the
 * middle of a request.
 */
export function nativeDispatchParams({ executorThreadId, targetThreadId, message }) {
  return {
    arguments: { threadId: targetThreadId, prompt: message },
    callerSource: "codex",
    callId: `codex-native-relay-${randomUUID()}`,
    namespace: "codex_app",
    threadId: executorThreadId,
    tool: "send_message_to_thread",
    turnId: `codex-native-relay-turn-${randomUUID()}`,
  };
}

import { creationIdValid } from "./native-creation-receipts.mjs";

const DESKTOP_EFFORTS = new Set(["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"]);

function exactObject(value, keys) {
  return value !== null && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).every((key) => keys.includes(key));
}

function nonempty(value) {
  return typeof value === "string" && value.trim().length > 0;
}

function optionalText(value) {
  return value === undefined || nonempty(value);
}

function optionalInteger(value, min, max) {
  return value === undefined || Number.isSafeInteger(value) && value >= min && value <= max;
}

export function validateDesktopOperation(operation, args) {
  let valid = false;
  const modelSettings = () => optionalText(args.model) &&
    (args.thinking === undefined || DESKTOP_EFFORTS.has(args.thinking));
  switch (operation) {
    case "get_creation_receipt":
      valid = exactObject(args, ["receiptId", "requestHash"]) && creationIdValid(args.receiptId) && /^[a-f0-9]{64}$/.test(args.requestHash);
      break;
    case "list_projects":
      valid = exactObject(args, []);
      break;
    case "list_threads":
      valid = exactObject(args, ["limit"]) && optionalInteger(args.limit, 1, 50);
      break;
    case "create_thread":
      valid = exactObject(args, ["prompt", "target", "model", "thinking", "title"]) &&
        nonempty(args.prompt) && optionalText(args.title) && modelSettings() &&
        exactObject(args.target, ["type", "projectId", "environment"]) &&
        args.target.type === "project" && nonempty(args.target.projectId) &&
        exactObject(args.target.environment, ["type"]) && args.target.environment.type === "local";
      break;
    case "send_message_to_thread":
      valid = exactObject(args, ["threadId", "prompt", "model", "thinking"]) &&
        nonempty(args.threadId) && nonempty(args.prompt) && modelSettings();
      break;
    case "read_thread":
      valid = exactObject(args, ["threadId", "hostId", "cursor", "turnLimit", "includeTurns", "includeOutputs", "maxOutputCharsPerItem"]) &&
        nonempty(args.threadId) && (args.hostId === undefined || args.hostId === "local") &&
        optionalText(args.cursor) && optionalInteger(args.turnLimit, 1, 10) &&
        (args.includeTurns === undefined || typeof args.includeTurns === "boolean") &&
        (args.includeOutputs === undefined || typeof args.includeOutputs === "boolean") &&
        optionalInteger(args.maxOutputCharsPerItem, 1, 16000);
      break;
    case "wait_threads":
      valid = exactObject(args, ["targets", "timeoutMs"]) && args.timeoutMs === 0 &&
        Array.isArray(args.targets) && args.targets.length >= 1 && args.targets.length <= 8 &&
        args.targets.every((target) => exactObject(target, ["threadId", "hostId", "afterCursor"]) &&
          nonempty(target.threadId) && (target.hostId === undefined || target.hostId === "local") &&
          optionalText(target.afterCursor));
      break;
    case "navigate_to_codex_page":
      valid = exactObject(args, ["threadId"]) && nonempty(args.threadId);
      break;
    case "set_thread_title":
      valid = exactObject(args, ["threadId", "title"]) && nonempty(args.threadId) && nonempty(args.title);
      break;
  }
  if (!valid) throw new NativeRelayError(`Unsupported or invalid Desktop operation: ${operation}`, "RELAY_BAD_REQUEST");
  return args;
}

export function nativeDesktopOperationParams({ executorThreadId, operation, arguments: args }) {
  validateDesktopOperation(operation, args);
  if (operation === "navigate_to_codex_page" && args.threadId === executorThreadId) {
    throw new NativeRelayError("The internal relay executor has no user conversation to open", "RELAY_BAD_REQUEST");
  }
  return {
    arguments: args,
    callerSource: "codex",
    callId: `codex-native-relay-${randomUUID()}`,
    namespace: "codex_app",
    threadId: executorThreadId,
    tool: operation,
    turnId: `codex-native-relay-turn-${randomUUID()}`,
  };
}

export function decodeNativeToolResult(result) {
  if (result?.success !== true || result?.isError === true) {
    const detail = (result?.contentItems ?? result?.content ?? []).filter((item) => typeof item?.text === "string").map((item) => item.text).join("\n").slice(0, 2000);
    throw new NativeRelayError(detail || "Codex Desktop did not confirm the requested operation", "NATIVE_DISPATCH_FAILED");
  }
  let decoded = result.structuredContent;
  if (decoded === undefined) {
    const items = result.contentItems ?? result.content;
    if (Array.isArray(items)) {
      const text = items.filter((item) => item?.type === "inputText" || item?.type === "text")
        .map((item) => item.text).filter((value) => typeof value === "string").join("\n");
      if (text) {
        try {
          decoded = JSON.parse(text);
        } catch {
          decoded = { text };
        }
      }
    }
  }
  decoded ??= result;
  if (decoded?.isError === true || decoded?.success === false) {
    throw new NativeRelayError("Codex Desktop rejected the requested operation", "NATIVE_DISPATCH_FAILED");
  }
  return decoded;
}

export function confirmsNativeMessage(result, threadId) {
  if (result?.success !== true || !isConfirmedDesktopSend(result, threadId, { allowImplicitTarget: true })) return false;
  try {
    const decoded = decodeNativeToolResult(result);
    return decoded === result || isConfirmedDesktopSend(decoded, threadId, { allowImplicitTarget: true });
  } catch { return false; }
}

const execFileAsync = promisify(execFile);

function splitDesktopCommandLine(commandLine, platform) {
  const args = [];
  let value = "";
  let quote = null;
  let depth = 0;
  for (let index = 0; index < commandLine.length; index++) {
    const char = commandLine[index];
    if (platform === "win32" && char === "\\") {
      let end = index;
      while (commandLine[end] === "\\") end++;
      const count = end - index;
      if (commandLine[end] === '"') {
        value += "\\".repeat(Math.floor(count / 2));
        if (count % 2) value += '"';
        else quote = quote ? null : '"';
        index = end;
      } else {
        value += "\\".repeat(count);
        index = end - 1;
      }
      continue;
    }
    if (platform !== "win32" && depth > 0) {
      value += char;
      if (quote) {
        if (char === "\\" && quote === '"') value += commandLine[++index] ?? "";
        else if (char === quote) quote = null;
      } else if (char === '"' || char === "'") quote = char;
      else if (char === "{" || char === "[") depth++;
      else if (char === "}" || char === "]") depth--;
      continue;
    }
    if (char === '"' || (platform !== "win32" && char === "'")) {
      if (!quote) quote = char;
      else if (quote === char) quote = null;
      else value += char;
    } else if (!quote && /\s/.test(char)) {
      if (value) args.push(value);
      value = "";
    } else {
      value += char;
      if (platform !== "win32" && !quote && char === "{") depth++;
    }
  }
  if (quote || depth) return [];
  if (value) args.push(value);
  return args;
}

function inlineTableValues(table) {
  const text = table.trim();
  if (!text.startsWith("{") || !text.endsWith("}")) return null;
  const entries = [];
  let start = 1;
  let quote = null;
  let depth = 0;
  for (let index = 1; index < text.length - 1; index++) {
    const char = text[index];
    if (quote) {
      if (char === "\\" && quote === '"') index++;
      else if (char === quote) quote = null;
    } else if (char === '"' || char === "'") quote = char;
    else if (char === "{" || char === "[") depth++;
    else if (char === "}" || char === "]") {
      if (--depth < 0) return null;
    } else if (char === "," && depth === 0) {
      entries.push(text.slice(start, index));
      start = index + 1;
    }
  }
  if (quote || depth) return null;
  entries.push(text.slice(start, -1));
  const values = new Map();
  for (const entry of entries) {
    if (!entry.trim()) continue;
    const match = entry.match(/^\s*(?:"([A-Za-z_][A-Za-z0-9_-]*)"|'([A-Za-z_][A-Za-z0-9_-]*)'|([A-Za-z_][A-Za-z0-9_-]*))\s*=\s*([\s\S]+)$/);
    if (!match) return null;
    const key = match[1] ?? match[2] ?? match[3];
    if (values.has(key)) return null;
    values.set(key, match[4].trim());
  }
  return values;
}

export function nativeToolsPipeFromCommandLine(commandLine, { platform = process.platform } = {}) {
  if (typeof commandLine !== "string" || /[\r\n\0]/.test(commandLine)) return null;
  const args = splitDesktopCommandLine(commandLine, platform);
  const paths = platform === "win32" ? path.win32 : path.posix;
  if (!/^codex(?:\.exe)?$/i.test(paths.basename(args[0] ?? ""))) return null;
  const overrides = [];
  let appServer = false;
  for (let index = 1; index < args.length; index++) {
    const arg = args[index];
    if (arg === "-c" || arg === "--config") {
      overrides.push(args[++index] ?? "");
    } else if (arg.startsWith("--config=")) overrides.push(arg.slice(9));
    else if (arg === "app-server") appServer = true;
    else if (!arg.startsWith("-") && !appServer) return null;
  }
  if (!appServer) return null;
  const candidates = [];
  for (const override of overrides) {
    const match = override.match(/^mcp_servers\.codex_app\s*=\s*([\s\S]+)$/);
    if (!match) continue;
    const config = inlineTableValues(match[1]);
    if (!config) return null;
    const env = inlineTableValues(config.get("env") ?? "{}");
    if (!env) return null;
    const raw = env.get("CODEX_APP_TOOLS_PIPE_PATH");
    if (raw === undefined) continue;
    let candidate;
    try {
      candidate = raw.startsWith('"') ? JSON.parse(raw) : /^'[^']*'$/.test(raw) ? raw.slice(1, -1) : null;
    } catch {
      return null;
    }
    if (typeof candidate !== "string" || /[\r\n\0]/.test(candidate)) return null;
    if (platform === "win32" ? !/^\\\\\.\\pipe\\[^\\]/i.test(candidate) : !path.posix.isAbsolute(candidate)) return null;
    candidates.push(candidate);
  }
  return candidates.length && new Set(candidates).size === 1 ? candidates[0] : null;
}

async function readParentCommandLine(parentPid, platform) {
  if (!Number.isSafeInteger(parentPid) || parentPid <= 0) return null;
  const options = { timeout: 5000, maxBuffer: 128 * 1024, windowsHide: true };
  if (platform === "win32") {
    const native = await nativeProcesses(["codex"], { timeout: options.timeout });
    if (native) return native.find((row) => row.pid === parentPid)?.commandLine ?? null;
    const powershell = path.win32.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    const script = `$p=Get-CimInstance Win32_Process -Filter 'ProcessId=${parentPid}'; if ($p.Name -eq 'codex.exe') { $p.CommandLine | ConvertTo-Json -Compress }`;
    const { stdout } = await execFileAsync(powershell, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script], options);
    return stdout.trim() ? JSON.parse(stdout.trim()) : null;
  }
  const { stdout } = await execFileAsync("/bin/ps", ["-ww", "-p", String(parentPid), "-o", "args="], options);
  return stdout.trim();
}

export function nativeToolsPipeCandidatesFromWindowsSnapshot(snapshot, { parentPid, localAppData = process.env.LOCALAPPDATA } = {}) {
  if (!Number.isSafeInteger(parentPid) || parentPid <= 0 || !Array.isArray(snapshot?.ancestors)
      || snapshot.ancestors.length < 2 || snapshot.ancestors.length > 5 || !Array.isArray(snapshot.pipes)) return null;
  const ancestors = snapshot.ancestors;
  let expectedPid = parentPid;
  const visited = new Set();
  for (const ancestor of ancestors) {
    if (!Number.isSafeInteger(ancestor?.pid) || ancestor.pid !== expectedPid || visited.has(ancestor.pid)
        || typeof ancestor.executablePath !== "string" || /[\r\n\0]/.test(ancestor.executablePath)) return null;
    visited.add(ancestor.pid);
    expectedPid = ancestor.parentPid;
  }
  const isDesktop = (ancestor) => path.win32.basename(ancestor.executablePath).toLowerCase() === "chatgpt.exe";
  const firstDesktop = ancestors.findIndex(isDesktop);
  if (firstDesktop < 1) return null;
  const desktops = ancestors.slice(firstDesktop);
  const desktopPath = path.win32.normalize(desktops[0].executablePath);
  if (desktops.length > 2 || desktops.some((desktop) => path.win32.normalize(desktop.executablePath).toLowerCase() !== desktopPath.toLowerCase())) return null;
  if (!/^[a-z]:\\Program Files\\WindowsApps\\OpenAI\.Codex_[0-9.]+_(?:x64|arm64)__2p2nqsd0c76g0\\app\\ChatGPT\.exe$/i.test(desktopPath)) return null;
  const appServer = ancestors[firstDesktop - 1];
  if (ancestors.slice(0, firstDesktop - 1).some((ancestor) => path.win32.basename(ancestor.executablePath).toLowerCase() !== "node.exe")) return null;
  const serverPath = path.win32.normalize(appServer.executablePath);
  const bundledServer = path.win32.join(path.win32.dirname(desktopPath), "resources", "codex.exe");
  const downloadedRoot = localAppData ? path.win32.join(localAppData, "OpenAI", "Codex", "bin") : null;
  const downloadedRelative = downloadedRoot ? path.win32.relative(downloadedRoot, serverPath) : "";
  if (serverPath.toLowerCase() !== bundledServer.toLowerCase() && !/^[a-f0-9]{8,64}\\codex\.exe$/i.test(downloadedRelative)) return null;
  if (typeof appServer.commandLine !== "string" || /[\r\n\0]/.test(appServer.commandLine)) return null;
  const args = splitDesktopCommandLine(appServer.commandLine, "win32");
  if (!args.length || path.win32.normalize(args[0]).toLowerCase() !== serverPath.toLowerCase()) return null;
  let command = null;
  for (let index = 1; index < args.length; index++) {
    if (args[index] === "-c" || args[index] === "--config") index++;
    else if (!args[index].startsWith("-")) { command = args[index]; break; }
  }
  if (command !== "app-server") return null;
  const desktopPids = new Set(desktops.map((desktop) => desktop.pid));
  const candidates = snapshot.pipes.filter((pipe) => desktopPids.has(pipe?.serverPid)
    && typeof pipe.path === "string" && /^\\\\\.\\pipe\\codex-(?:app-tools|browser-use)-[a-z0-9-]+$/i.test(pipe.path));
  const paths = [...new Set(candidates.map((pipe) => pipe.path))].sort();
  return paths;
}

async function readWindowsNativePipeSnapshot(parentPid) {
  if (!Number.isSafeInteger(parentPid) || parentPid <= 0) return null;
  const native = await nativeCall(["desktop-pipes", String(parentPid)], { timeout: 5000 });
  if (native !== undefined && (native === null || nativeToolsPipeCandidatesFromWindowsSnapshot(native, { parentPid }))) return native;
  const powershell = path.win32.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const script = String.raw`
$ErrorActionPreference = 'Stop'
$ancestors = @()
$nextProcessId = ${parentPid}
$desktopPids = @()
for ($depth = 0; $depth -lt 5; $depth++) {
  $ancestor = Get-CimInstance Win32_Process -Filter "ProcessId=$nextProcessId"
  if (!$ancestor) { break }
  if ($desktopPids.Count -gt 0 -and ($ancestor.Name -ine 'ChatGPT.exe' -or $ancestor.ExecutablePath -ine $ancestors[-1].executablePath)) { break }
  $ancestors += @{ pid = [int]$ancestor.ProcessId; parentPid = [int]$ancestor.ParentProcessId; executablePath = $ancestor.ExecutablePath; commandLine = $ancestor.CommandLine }
  if ($ancestor.Name -ieq 'ChatGPT.exe') {
    $desktopPids += [int]$ancestor.ProcessId
    if ($desktopPids.Count -ge 2) { break }
  } elseif ($ancestor.Name -ine 'node.exe' -and $ancestor.Name -ine 'codex.exe') { break }
  $nextProcessId = [int]$ancestor.ParentProcessId
}
$pipes = @()
if ($ancestors.Count -ge 2 -and $desktopPids.Count -gt 0) {
  Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;
public static class CodexNativePipeOwner {
  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool GetNamedPipeServerProcessId(SafePipeHandle pipe, out uint serverProcessId);
}
'@
  $names = @([System.IO.Directory]::GetFiles('\\.\pipe\') | Where-Object { $_ -match '^\\\\\.\\pipe\\codex-(?:app-tools|browser-use)-[a-zA-Z0-9-]+$' } | Sort-Object | Select-Object -First 128)
  foreach ($pipePath in $names) {
      $client = $null
      try {
        $client = [System.IO.Pipes.NamedPipeClientStream]::new('.', $pipePath.Substring(9), [System.IO.Pipes.PipeDirection]::InOut, [System.IO.Pipes.PipeOptions]::Asynchronous)
        $client.Connect(30)
        $serverProcessId = [uint32]0
        if ([CodexNativePipeOwner]::GetNamedPipeServerProcessId($client.SafePipeHandle, [ref]$serverProcessId) -and $desktopPids -contains [int]$serverProcessId) {
          $pipes += @{ path = $pipePath; serverPid = [int]$serverProcessId }
        }
      } catch {} finally { if ($client) { $client.Dispose() } }
  }
}
@{ ancestors = @($ancestors); pipes = @($pipes) } | ConvertTo-Json -Depth 4 -Compress
`;
  const { stdout } = await execFileAsync(powershell, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script], {
    timeout: 5000, maxBuffer: 128 * 1024, windowsHide: true,
  });
  return stdout.trim() ? JSON.parse(stdout.trim()) : null;
}

async function probeWindowsNativeToolsPipe(socketPath, { env, timeoutMs }) {
  const executorThreadId = resolveRelayThreadId(env).threadId;
  const client = new NativeToolsClient({ env, socketPath, timeoutMs });
  const timer = globalThis.setTimeout(() => client.close(), timeoutMs);
  try {
    const nativeResult = await client.dispatchDesktop({ executorThreadId, operation: "list_projects", arguments: {} });
    return Array.isArray(decodeNativeToolResult(nativeResult)?.projects);
  } finally {
    globalThis.clearTimeout(timer);
    client.close();
  }
}

export function createNativeRelayParentResolver(readAncestry) {
  const pid = process.ppid;
  let identity;
  return async () => {
    const inspect = readAncestry ?? (await import("./claude-sender-context.mjs")).readProcessAncestry;
    const [supervisor, launcher] = await inspect({ parentPid: pid, maxDepth: 2 });
    if (process.ppid !== pid || supervisor?.pid !== pid || !Number.isSafeInteger(launcher?.pid) || launcher.pid <= 0
        || launcher.pid === pid || supervisor.parentPid !== launcher.pid || !supervisor.processStart || !launcher.processStart) return null;
    const observed = JSON.stringify([supervisor.processStart, launcher.pid, launcher.processStart]);
    identity ??= observed;
    return identity === observed ? launcher.pid : null;
  };
}

export async function resolveNativeToolsPipePath({
  env = process.env,
  parentPid,
  resolveRelayParent = globalThis[Symbol.for("bridge.reloadChannel")]?.resolveRelayParent,
  platform = process.platform,
  readParentCommandLine: readParent = readParentCommandLine,
  readWindowsSnapshot = readWindowsNativePipeSnapshot,
  probeWindowsPipe = probeWindowsNativeToolsPipe,
  windowsDiscoveryTimeoutMs = 7000,
} = {}) {
  if (env.CODEX_APP_TOOLS_PIPE_PATH) return env.CODEX_APP_TOOLS_PIPE_PATH;
  if (parentPid === undefined) {
    try { parentPid = resolveRelayParent ? await resolveRelayParent() : process.ppid; }
    catch { return null; }
  }
  if (!Number.isSafeInteger(parentPid) || parentPid <= 0) return null;
  try {
    const inherited = nativeToolsPipeFromCommandLine(await readParent(parentPid, platform), { platform });
    if (inherited) return inherited;
  } catch {}
  if (platform !== "win32") return null;
  const deadline = Date.now() + Math.max(1, Math.min(7000, Number(windowsDiscoveryTimeoutMs) || 7000));
  try {
    const candidates = nativeToolsPipeCandidatesFromWindowsSnapshot(await readWindowsSnapshot(parentPid), { parentPid, localAppData: env.LOCALAPPDATA }) ?? [];
    for (const candidate of candidates) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      try {
        // Cold Desktop metadata reads can take over a second. Keep the shared
        // seven-second discovery budget, but do not reject a valid endpoint
        // merely because its first read exceeds the old 750ms probe window.
        if (await probeWindowsPipe(candidate, { env, timeoutMs: Math.min(3000, remaining) })) return candidate;
      } catch {}
    }
    return null;
  } catch { return null; }
}

export class NativeToolsClient {
  constructor({ env = process.env, socketPath, timeoutMs = DEFAULT_TIMEOUT_MS, resolveSocketPath = () => resolveNativeToolsPipePath({ env: { ...env, CODEX_APP_TOOLS_PIPE_PATH: undefined } }), assertAccount = identity => checkRelayAccount(identity, env) } = {}) {
    this.env = env;
    this.socketPath = socketPath ?? env.CODEX_APP_TOOLS_PIPE_PATH;
    this.explicitSocketPath = socketPath || null;
    this.hasDiscoveredSocket = false;
    this.timeoutMs = timeoutMs;
    this.resolveSocketPath = resolveSocketPath;
    this.assertAccount = assertAccount;
    this.socket = null;
    this.connectingSocket = null;
    this.connecting = null;
    this.connectionGeneration = 0;
    this.pending = new Map();
    this.nextId = 1;
  }

  async connect() {
    if (this.connecting) return this.connecting;
    if (this.socket && !this.socket.destroyed) return;
    const generation = this.connectionGeneration;
    this.connecting = (async () => {
      const socketPath = this.socketPath || await this.resolveSocketPath() || this.env.CODEX_APP_TOOLS_PIPE_PATH;
      if (generation !== this.connectionGeneration) {
        throw new NativeRelayError("Native tools client closed while discovering the Desktop pipe", "NATIVE_PIPE_UNAVAILABLE");
      }
      this.socketPath = socketPath;
      if (socketPath && !this.explicitSocketPath) this.hasDiscoveredSocket = true;
      if (!this.socketPath) {
        throw new NativeRelayError("CODEX_APP_TOOLS_PIPE_PATH is missing from the environment and parent Desktop app-server configuration; launch the companion from Codex Desktop", "NATIVE_PIPE_UNAVAILABLE");
      }
      return new Promise((resolve, reject) => {
      const socket = net.connect({ path: this.socketPath });
      this.connectingSocket = socket;
      const frames = new LengthPrefixedBuffer(MAX_RESPONSE_FRAME_BYTES);
      let connected = false;
      let failed = false;
      const timer = globalThis.setTimeout(() => {
        fail(new NativeRelayError("Timed out connecting to the Codex Desktop native tools pipe", "NATIVE_PIPE_UNAVAILABLE"));
      }, this.timeoutMs);
      const fail = (err) => {
        if (failed) return;
        failed = true;
        globalThis.clearTimeout(timer);
        if (!connected) reject(err);
        if (this.socket === socket || this.connectingSocket === socket) {
          if (this.socket === socket) this.socket = null;
          if (!this.explicitSocketPath && this.connectionGeneration === generation) this.socketPath = null;
        }
        for (const pending of this.pending.values()) {
          if (pending.socket === socket) pending.reject(err);
        }
        socket.destroy();
      };
      socket.on("connect", () => {
        connected = true;
        globalThis.clearTimeout(timer);
        this.socket = socket;
        resolve();
      });
      socket.on("data", (chunk) => {
        let offset = 0;
        while (offset < chunk.length && !failed) {
          let frame;
          try { frame = frames.read(chunk, offset); }
          catch (error) {
            fail(error.frameBytes > MAX_RESPONSE_FRAME_BYTES
              ? responseTooLargeError("native-pipe", error.frameBytes)
              : new NativeRelayError("Invalid Codex Desktop native frame length", "NATIVE_BAD_RESPONSE"));
            return;
          }
          if (!frame) return;
          offset = frame.next;
          let response;
          try {
            response = JSON.parse(frame.body.toString("utf8"));
          } catch {
            fail(new NativeRelayError("Malformed Codex Desktop native response", "NATIVE_BAD_RESPONSE"));
            return;
          }
          if (!response || typeof response !== "object" || response.jsonrpc !== "2.0") {
            fail(new NativeRelayError("Invalid Codex Desktop JSON-RPC response", "NATIVE_BAD_RESPONSE"));
            return;
          }
          const pending = this.pending.get(response.id);
          if (!pending) continue;
          if (response.error) {
            pending.reject(new NativeRelayError(response.error.message ?? "Codex Desktop rejected the native dispatch", "NATIVE_DISPATCH_FAILED"));
          } else if (Object.hasOwn(response, "result")) {
            pending.resolve(response.result);
          } else {
            pending.reject(new NativeRelayError("Codex Desktop native response has no result", "NATIVE_BAD_RESPONSE"));
          }
        }
      });
      socket.on("error", (err) => fail(new NativeRelayError(`Codex Desktop native pipe failed: ${err.message}`, connected ? "NATIVE_DELIVERY_UNCONFIRMED" : "NATIVE_PIPE_UNAVAILABLE")));
      socket.on("close", () => fail(new NativeRelayError("Codex Desktop native tools pipe closed before confirming delivery", connected ? "NATIVE_DELIVERY_UNCONFIRMED" : "NATIVE_PIPE_UNAVAILABLE")));
      });
    })();
    try {
      await this.connecting;
    } finally {
      this.connecting = null;
      this.connectingSocket = null;
    }
  }

  async dispatch(args, options) {
    return this.#request(nativeDispatchParams(args), options);
  }

  async dispatchDesktop(args, options) {
    const params = nativeDesktopOperationParams(args);
    if (!this.socket || !["list_projects", "read_thread"].includes(args.operation)) return this.#request(params, options);
    const generation = this.connectionGeneration;
    const deadline = Date.now() + this.timeoutMs;
    try {
      return await this.#request(params, options, { deadline, retryRead: true });
    } catch (error) {
      if (error.code !== "NATIVE_READ_TIMEOUT" || generation !== this.connectionGeneration || Date.now() >= deadline) throw error;
      return this.#request(nativeDesktopOperationParams(args), options, { deadline });
    }
  }

  async #request(params, { beforeSend, accountContext } = {}, { deadline, retryRead = false } = {}) {
    validateBeforeSend(beforeSend);
    const accounts = relayAccountContext(accountContext);
    const id = this.nextId++;
    const payload = Buffer.from(JSON.stringify({
      jsonrpc: "2.0",
      id,
      method: this.env.CODEX_NATIVE_RELAY_METHOD ?? NATIVE_DISPATCH_METHOD,
      params,
    }));
    if (payload.length > MAX_REQUEST_FRAME_BYTES) {
      throw beforeWriteError(new NativeRelayError("Native dispatch exceeds the frame limit", "RELAY_MESSAGE_TOO_LARGE"));
    }
    try {
      await this.connect();
    } catch (error) {
      throw beforeWriteError(error);
    }
    const remaining = deadline === undefined ? this.timeoutMs : deadline - Date.now();
    if (remaining <= 0) throw beforeWriteError(new NativeRelayError("Native Desktop read deadline elapsed before dispatch", "NATIVE_PIPE_UNAVAILABLE"));
    const header = Buffer.alloc(4);
    header.writeUInt32LE(payload.length);
    return new Promise((resolve, reject) => {
      const socket = this.socket;
      let dispatched = false;
      const finish = (fn, value) => {
        if (!this.pending.delete(id)) return;
        globalThis.clearTimeout(timer);
        if (socket && socket !== this.socket && ![...this.pending.values()].some((entry) => entry.socket === socket)) socket.destroy();
        fn(value);
      };
      const timer = globalThis.setTimeout(() => {
        if (dispatched && this.socket === socket) {
          this.socket = null;
          if (!this.explicitSocketPath) this.socketPath = null;
        }
        if (dispatched && retryRead) {
          finish(reject, new NativeRelayError("Codex Desktop metadata read timed out on the existing connection", "NATIVE_READ_TIMEOUT"));
          return;
        }
        finish(reject, dispatched
          ? new NativeRelayError("Codex Desktop native dispatch timed out; delivery may have occurred", "NATIVE_DELIVERY_UNCONFIRMED")
          : beforeWriteError(new NativeRelayError("Codex Desktop native send deadline elapsed before dispatch", "NATIVE_PIPE_UNAVAILABLE")));
      }, retryRead ? Math.max(1, Math.floor(remaining / 3)) : remaining);
      this.pending.set(id, {
        socket,
        resolve: (value) => finish(resolve, value),
        reject: (err) => finish(reject, dispatched ? err : beforeWriteError(err)),
      });
      void (async () => {
        try {
          const checked = beforeSend?.();
          if (checked && typeof checked.then === "function") await checked;
          if (!this.pending.has(id)) return;
          if (accounts) {
            const verified = this.assertAccount(accounts);
            if (verified && typeof verified.then === "function") await verified;
          }
          if (!this.pending.has(id)) return;
          if (!socket || socket.destroyed || this.socket !== socket) throw new NativeRelayError("Native tools pipe closed before dispatch", "NATIVE_PIPE_UNAVAILABLE");
          dispatched = true;
          socket.write(Buffer.concat([header, payload]), (err) => {
            if (err) finish(reject, new NativeRelayError(`Native dispatch write failed: ${err.message}`, "NATIVE_DELIVERY_UNCONFIRMED"));
          });
        } catch (err) {
          finish(reject, dispatched ? new NativeRelayError(`Native dispatch write failed: ${err.message}`, "NATIVE_DELIVERY_UNCONFIRMED") : beforeWriteError(err));
        }
      })();
    });
  }

  close() {
    this.connectionGeneration++;
    const socket = this.socket;
    this.socket = null;
    if (!this.explicitSocketPath) this.socketPath = null;
    for (const pending of this.pending.values()) {
      pending.reject(new NativeRelayError("Native tools client closed before confirming delivery", "NATIVE_DELIVERY_UNCONFIRMED"));
    }
    socket?.destroy();
    this.connectingSocket?.destroy();
  }
}

/**
 * Whether the native path is usable right now, and when it is not, why. The
 * reason is carried rather than dropped because "the relay did nothing" is the
 * one answer nobody can act on: a missing companion socket, an unsupported
 * platform and an operator switching the backend off all look identical from
 * the outside, and they need three different responses.
 */
export function nativeRelayStatus(env = process.env) {
  const mode = (env.CODEX_BRIDGE_NATIVE_RELAY ?? "auto").toLowerCase();
  const socketPath = relaySocketPath(env);

  if (mode === "0" || mode === "off") {
    return { enabled: false, mode, socketPath, reason: "disabled by CODEX_BRIDGE_NATIVE_RELAY=0" };
  }
  const forced = mode === "1" || mode === "on";
  if (!IS_MACOS && !IS_WINDOWS && !forced) {
    return {
      enabled: false,
      mode,
      socketPath,
      reason: `the Codex Desktop native relay is unavailable on ${PLATFORM_LABEL}`,
    };
  }
  if (!isRelayEndpoint(socketPath)) {
    return {
      enabled: false,
      mode,
      socketPath,
      code: "RELAY_UNREACHABLE",
      reason: `The native relay endpoint is unavailable at ${socketPath}. Codex Desktop may be closed or still starting, the background relay service may not be running, or on macOS no Codex conversation may be loaded; socket absence alone cannot distinguish these causes. Do not open or create chats to load the relay; include the bridge diagnostic in a report.`,
    };
  }
  return { enabled: true, mode, socketPath, reason: null };
}

/**
 * Speaks one request per connection to the companion: a single NDJSON line out,
 * a single NDJSON line back. Connections are not pooled - a relayed message is
 * a rare event bounded by the bridge's own ping-pong guard, and a short-lived
 * socket cannot go stale while Codex Desktop restarts underneath it.
 */
export class NativeDesktopRelay {
  constructor({ env = process.env, socketPath = null, accountSocketPath = null, timeoutMs = DEFAULT_TIMEOUT_MS, log = () => {} } = {}) {
    this.env = env;
    this.explicitSocketPath = socketPath;
    this.accountSocketPath = accountSocketPath ?? socketPath ?? accountRelaySocketPath(env);
    this.timeoutMs = timeoutMs;
    this.log = log;
  }

  get socketPath() {
    return this.explicitSocketPath ?? relaySocketPath(this.env);
  }

  status({ accountContext } = {}) {
    const socketPath = accountContext ? this.accountSocketPath : this.explicitSocketPath;
    if (!socketPath) return nativeRelayStatus(this.env);
    const status = nativeRelayStatus({ ...this.env, CODEX_NATIVE_RELAY_SOCKET: socketPath });
    return { ...status, socketPath };
  }

  get available() {
    return this.status().enabled;
  }

  async sendMessage(targetThreadId, message, { timeoutMs = this.timeoutMs, beforeSend, accountContext } = {}) {
    const accounts = relayAccountContext(accountContext);
    if (hardenedBridgeEnabled(this.env) && !accounts) throw beforeWriteError(new NativeRelayError("Hardened relay requires protocol 2 account context", "RELAY_BAD_REQUEST"));
    const request = { v: accounts ? ACCOUNT_RELAY_PROTOCOL_VERSION : RELAY_PROTOCOL_VERSION, targetThreadId, message, ...(accounts ? { accountContext: accounts } : {}) };
    return this.#request(request, timeoutMs, beforeSend);
  }

  async requestDesktop(operation, args, { timeoutMs = this.timeoutMs, ackTimeoutMs, beforeSend, beforeWrite, accountContext, creationReceiptId } = {}) {
    validateDesktopOperation(operation, args);
    const accounts = relayAccountContext(accountContext);
    if (hardenedBridgeEnabled(this.env) && !accounts) throw beforeWriteError(new NativeRelayError("Hardened relay requires protocol 2 account context", "RELAY_BAD_REQUEST"));
    if (creationReceiptId !== undefined && (operation !== "create_thread" || !accounts || !creationIdValid(creationReceiptId))) throw beforeWriteError(new NativeRelayError("Invalid creation receipt binding", "RELAY_BAD_REQUEST"));
    return this.#request({ v: accounts ? ACCOUNT_RELAY_PROTOCOL_VERSION : RELAY_PROTOCOL_VERSION, operation, arguments: args, ...(accounts ? { accountContext: accounts } : {}), ...(creationReceiptId ? { creationReceiptId } : {}) }, timeoutMs, beforeSend, beforeWrite, ackTimeoutMs);
  }

  async #request(request, timeoutMs, beforeSend, beforeWrite, ackTimeoutMs) {
    validateBeforeSend(beforeSend);
    const line = `${JSON.stringify(request)}\n`;
    if (Buffer.byteLength(line, "utf8") > MAX_REQUEST_FRAME_BYTES) {
      throw beforeWriteError(new NativeRelayError(
        `Relay message is larger than ${MAX_REQUEST_FRAME_BYTES} bytes; shorten it before relaying.`,
        "RELAY_MESSAGE_TOO_LARGE",
      ));
    }

    const response = await this.#roundTrip(line, timeoutMs, beforeSend, request.accountContext ? this.accountSocketPath : this.socketPath, beforeWrite, ackTimeoutMs);
    if (response?.ok === true && response.v === request.v) {
      if (request.operation && response.operation !== request.operation) throw new NativeRelayError("The relay answered a different Desktop operation; do not retry this request", "RELAY_BAD_RESPONSE", { reachedCompanion: true });
      if (!request.operation && (response.operation !== undefined || response.targetThreadId !== request.targetThreadId
          || !confirmsNativeMessage(response.result, request.targetThreadId))) {
        throw new NativeRelayError("The relay did not confirm the requested destination and message. Inspect the original thread before retrying.", "RELAY_DELIVERY_UNCONFIRMED", { reachedCompanion: true });
      }
      return response;
    }
    const error = new NativeRelayError(
      response?.error?.message ?? "the Codex Desktop relay refused the message",
      response?.error?.code ?? "NATIVE_DISPATCH_FAILED",
      { boundary: response?.error?.boundary, bytes: response?.error?.bytes, limit: response?.error?.limit, reachedCompanion: response?.error?.sent !== false },
    );
    if (response?.error?.sent === false) error.sent = false;
    throw error;
  }

  #roundTrip(line, timeoutMs, beforeSend, socketPath, beforeWrite, ackTimeoutMs) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      let bytes = 0;
      let settled = false;
      let dispatched = false;
      let ackTimer;
      const socket = net.connect({ path: socketPath });

      const finish = (fn, value) => {
        if (settled) return;
        settled = true;
        globalThis.clearTimeout(timer);
        globalThis.clearTimeout(ackTimer);
        socket.destroy();
        fn(value);
      };

      const timer = globalThis.setTimeout(
        () =>
          finish(
            reject,
            dispatched ? new NativeRelayError(
              `The Codex Desktop relay did not answer within ${timeoutMs}ms`,
              "RELAY_TIMEOUT",
              { reachedCompanion: true },
            ) : beforeWriteError(new NativeRelayError("The Codex Desktop relay send deadline elapsed before dispatch", "RELAY_UNREACHABLE")),
          ),
        timeoutMs,
      );

      socket.on("connect", () => {
        if (settled) return;
        void (async () => {
          try {
            const checked = beforeSend?.();
            if (checked && typeof checked.then === "function") await checked;
            if (settled) return;
            if (socket.destroyed) throw new NativeRelayError("The relay socket closed before dispatch", "RELAY_UNREACHABLE");
            beforeWrite?.();
            dispatched = true;
            socket.write(line);
            if (ackTimeoutMs < timeoutMs) {
              ackTimer = globalThis.setTimeout(() => finish(reject, new NativeRelayError(
                `The Codex Desktop relay did not acknowledge the dispatch within ${ackTimeoutMs}ms`,
                "RELAY_TIMEOUT", { reachedCompanion: true },
              )), ackTimeoutMs);
            }
          } catch (error) {
            finish(reject, dispatched ? new NativeRelayError(`Relay write failed: ${error.message}`, "RELAY_DELIVERY_UNCONFIRMED", { reachedCompanion: true }) : beforeWriteError(error));
          }
        })();
      });
      socket.on("data", (chunk) => {
        if (settled) return;
        const newline = chunk.indexOf(10);
        const frameChunk = newline < 0 ? chunk : chunk.subarray(0, newline + 1);
        bytes += frameChunk.length;
        if (bytes > MAX_RESPONSE_FRAME_BYTES) {
          finish(reject, responseTooLargeError("companion-to-bridge", bytes));
          return;
        }
        chunks.push(frameChunk);
        if (newline < 0) return;
        try {
          const buffer = chunks.length === 1 ? frameChunk : Buffer.concat(chunks, bytes);
          finish(resolve, JSON.parse(buffer.toString("utf8", 0, bytes - 1)));
        } catch (err) {
          finish(
            reject,
            new NativeRelayError(
              `The Codex Desktop relay answered with malformed JSON: ${err.message}`,
              "RELAY_BAD_RESPONSE",
              { reachedCompanion: true },
            ),
          );
        }
      });
      socket.on("error", (err) =>
        finish(
          reject,
          dispatched
            ? new NativeRelayError(`Codex Desktop relay connection failed at ${socketPath}: ${err.message}`, "RELAY_DELIVERY_UNCONFIRMED", { reachedCompanion: true })
            : beforeWriteError(new NativeRelayError(`Codex Desktop relay connection failed at ${socketPath}: ${err.message}`, "RELAY_UNREACHABLE")),
        ),
      );
      socket.on("close", () =>
        finish(
          reject,
          dispatched ? new NativeRelayError(
            `The Codex Desktop relay at ${socketPath} closed before answering`,
            "RELAY_DELIVERY_UNCONFIRMED",
            { reachedCompanion: true },
          ) : beforeWriteError(new NativeRelayError(`The Codex Desktop relay at ${socketPath} closed before dispatch`, "RELAY_UNREACHABLE")),
        ),
      );
    });
  }
}

export async function bootstrapRelayThread(client, { cwd = homeDir(), env = process.env, name = "Native Relay (internal executor, do not open)" } = {}) {
  const res = await client.call("thread/start", {
    cwd,
    approvalPolicy: "never",
    sandbox: "read-only",
  });
  const threadId = res?.thread?.id;
  if (!threadId) throw new NativeRelayError("Codex app-server created no relay thread id", "RELAY_BOOTSTRAP_FAILED");

  let release;
  try {
    try {
      await client.call("thread/name/set", { threadId, name });
    } catch {}
    writeRelayConfig({ ...readRelayConfig(env, { strict: true }), relayThreadId: threadId, createdAt: new Date().toISOString() }, env);
  } finally {
    release = await client.releaseThread(threadId);
  }
  return { threadId, configPath: relayConfigPath(env), release };
}

export function writeRelayConfig(config, env = process.env) {
  const file = relayConfigPath(env);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (readRelayConfig(env, { strict: true }) === null && fs.existsSync(file)) fs.copyFileSync(file, `${file}.unreadable-${randomUUID()}`);
  const temporary = `${file}.tmp-${randomUUID()}`;
  try {
    fs.writeFileSync(temporary, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600, flag: "wx" });
    replaceFileSync(temporary, file);
  } catch (error) {
    fs.rmSync(temporary, { force: true });
    throw error;
  }
  return file;
}
