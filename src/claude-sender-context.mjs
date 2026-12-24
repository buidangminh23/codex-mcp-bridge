import { execFile, spawn } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";
import { listClaudeSessions } from "./peer-protocol.mjs";
import { readClaudeDesktopContext } from "./claude-desktop-context.mjs";
import { readClaudeSshContext } from "./claude-ssh-context.mjs";
import { nativeCall } from "./native-helper.mjs";

const execute = promisify(execFile);
const MAX_ANCESTORS = 8;
const INSPECTION_OUTPUT_LIMIT = 16384;
const activeInspectors = new Set();
const pendingAncestryReads = new WeakMap();
let inspectorsStopping = false;

export async function stopProcessInspectors() {
  inspectorsStopping = true;
  await Promise.all([...activeInspectors].map((inspector) => inspector.stop()));
}

/**
 * The five-second deadline is what keeps the caller check fail-closed: a read
 * that cannot answer in time leaves the caller unverified. On Windows the read
 * runs in a fresh Windows PowerShell that must first compile its Toolhelp
 * helper, and the deadline used to cover that startup too. Starting is the
 * machine's cost, not the read's: CI refused callers with INSPECTION_TIMEOUT
 * both before the script had begun (5,036ms) and while the helper was still
 * compiling (5,017ms), a cold start here has been measured between 5s and 15s,
 * and the read itself takes milliseconds once the helper exists.
 *
 * The helper therefore reports on stderr when it is ready, and the five-second
 * deadline starts there. Getting ready has its own ceiling, so a whole read
 * still ends within the 30s the bridge gives its other PowerShell identity
 * reads (peer-protocol.mjs). Either expiry kills the process and refuses the
 * caller; nothing is read before the helper is ready, so the wait adds no
 * staleness.
 */
const INSPECTION_TIMEOUT_MS = 5000;
const INSPECTOR_START_TIMEOUT_MS = 25000;
const INSPECTOR_READY_MARKER = "BRIDGE_ANCESTRY_READY";
const WINDOWS_ANCESTRY_SOURCE = `
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Globalization;
using System.Runtime.InteropServices;
using System.Text;

public static class ClaudeProcessAncestry {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  private struct ProcessEntry {
    public uint dwSize, cntUsage, th32ProcessID;
    public UIntPtr th32DefaultHeapID;
    public uint th32ModuleID, cntThreads, th32ParentProcessID;
    public int pcPriClassBase;
    public uint dwFlags;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] public string szExeFile;
  }
  public sealed class Row {
    public uint pid;
    public uint parentPid;
    public string processStart;
  }
  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern IntPtr CreateToolhelp32Snapshot(uint flags, uint processId);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  [return: MarshalAs(UnmanagedType.Bool)]
  private static extern bool Process32FirstW(IntPtr snapshot, ref ProcessEntry entry);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  [return: MarshalAs(UnmanagedType.Bool)]
  private static extern bool Process32NextW(IntPtr snapshot, ref ProcessEntry entry);
  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern IntPtr OpenProcess(uint access, [MarshalAs(UnmanagedType.Bool)] bool inherit, uint processId);
  [DllImport("kernel32.dll", SetLastError = true)]
  [return: MarshalAs(UnmanagedType.Bool)]
  private static extern bool GetProcessTimes(IntPtr process, out long creation, out long exit, out long kernel, out long user);
  [DllImport("kernel32.dll")]
  [return: MarshalAs(UnmanagedType.Bool)]
  private static extern bool CloseHandle(IntPtr handle);

  public static Row[] Read(uint firstPid, int limit) {
    var capturedAt = DateTime.UtcNow.ToFileTimeUtc();
    var snapshot = CreateToolhelp32Snapshot(2, 0);
    if (snapshot == new IntPtr(-1)) throw new Win32Exception(Marshal.GetLastWin32Error());
    var parents = new Dictionary<uint, uint>();
    try {
      var entry = new ProcessEntry { dwSize = (uint)Marshal.SizeOf(typeof(ProcessEntry)) };
      if (!Process32FirstW(snapshot, ref entry)) throw new Win32Exception(Marshal.GetLastWin32Error());
      do {
        if (parents.Count >= 65536) throw new InvalidOperationException("Process snapshot exceeds its read limit.");
        parents.Add(entry.th32ProcessID, entry.th32ParentProcessID);
      } while (Process32NextW(snapshot, ref entry));
      if (Marshal.GetLastWin32Error() != 18) throw new Win32Exception(Marshal.GetLastWin32Error());
    } finally {
      CloseHandle(snapshot);
    }
    var rows = new List<Row>();
    var seen = new HashSet<uint>();
    var next = firstPid;
    var childStart = capturedAt;
    while (next > 0 && rows.Count < limit && seen.Add(next)) {
      uint parent;
      if (!parents.TryGetValue(next, out parent)) break;
      var process = OpenProcess(0x1000, false, next);
      if (process == IntPtr.Zero) break;
      try {
        long creation, exit, kernel, user;
        if (!GetProcessTimes(process, out creation, out exit, out kernel, out user)
            || creation <= 0 || creation > childStart || exit != 0) break;
        rows.Add(new Row { pid = next, parentPid = parent, processStart = creation.ToString(CultureInfo.InvariantCulture) });
        childStart = creation;
        next = parent;
      } finally {
        CloseHandle(process);
      }
    }
    return rows.ToArray();
  }

  public static string ReadJson(uint firstPid, int limit) {
    var json = new StringBuilder("[");
    foreach (var row in Read(firstPid, limit)) {
      if (json.Length > 1) json.Append(',');
      json.Append(@"{""pid"":").Append(row.pid.ToString(CultureInfo.InvariantCulture))
        .Append(@",""parentPid"":").Append(row.parentPid.ToString(CultureInfo.InvariantCulture))
        .Append(@",""processStart"":""").Append(row.processStart).Append(@"""}");
    }
    return json.Append(']').ToString();
  }
}`;

function parseWindowsAncestry(stdout, parentPid, limit) {
  const rows = JSON.parse(stdout.trim());
  if (!Array.isArray(rows) || rows.length > limit) throw new Error("Invalid process ancestry response");
  const seen = new Set();
  let next = parentPid;
  let childStart;
  for (const row of rows) {
    if (!row || typeof row !== "object" || Object.keys(row).some((key) => !["pid", "parentPid", "processStart"].includes(key))
        || !Number.isSafeInteger(row.pid) || row.pid !== next || row.pid <= 0 || row.pid > 0xffffffff || seen.has(row.pid)
        || !Number.isSafeInteger(row.parentPid) || row.parentPid < 0 || row.parentPid > 0xffffffff
        || typeof row.processStart !== "string" || !/^[1-9]\d{0,18}$/.test(row.processStart)) throw new Error("Invalid process ancestry response");
    const start = BigInt(row.processStart);
    if (childStart !== undefined && start > childStart) throw new Error("Process ancestry contains a replaced parent");
    childStart = start;
    seen.add(row.pid);
    next = row.parentPid;
  }
  return rows;
}

/**
 * Runs a process the way execFile does - the same stdout and stderr strings,
 * maxBuffer limit, and exit-code and spawn errors - except that `timeout`
 * starts once `readyMarker` appears on stderr, and `startupTimeout` bounds the
 * time before it. An expiry kills the process and rejects with ETIMEDOUT and
 * the phase that ran out. The result also carries the pid, readyAfterMs and
 * elapsedMs so tests can report where the time went.
 */
export function runProcessInspector(command, args, { timeout, startupTimeout, readyMarker, maxBuffer = Infinity, windowsHide = true } = {}) {
  if (inspectorsStopping) return Promise.reject(Object.assign(new Error("Process inspection is shutting down"), { code: "ABORT_ERR" }));
  return new Promise((resolve, reject) => {
    const started = performance.now();
    const child = spawn(command, args, { windowsHide, stdio: ["ignore", "pipe", "pipe"] });
    const output = { stdout: [], stderr: [] };
    const size = { stdout: 0, stderr: 0 };
    let readyAfterMs = null;
    let settled = false;
    let timer;
    let failure;
    let killTimer;
    let closeTimer;
    let resolveClosed;
    const closed = new Promise((resolve) => { resolveClosed = resolve; });
    const inspector = { stop: () => {
      fail(Object.assign(new Error("Process inspection cancelled during shutdown"), { code: "ABORT_ERR" }));
      return closed.then((error) => { if (error) throw error; });
    } };
    activeInspectors.add(inspector);
    const text = (stream) => Buffer.concat(output[stream]).toString("utf8");
    const settle = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(killTimer);
      clearTimeout(closeTimer);
      activeInspectors.delete(inspector);
      resolveClosed(error?.cleanupFailed ? error : null);
      const result = { stdout: text("stdout"), stderr: text("stderr"), pid: child.pid, readyAfterMs, elapsedMs: Math.round(performance.now() - started) };
      if (error) reject(Object.assign(error, result));
      else resolve(result);
    };
    const fail = (error) => {
      if (settled || failure) return;
      failure = error;
      clearTimeout(timer);
      closeTimer = setTimeout(() => settle(Object.assign(failure, { cleanupFailed: true, message: `${failure.message}; helper ${child.pid} did not close within 5000 ms after termination` })), 5000);
      if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) {
        child.kill();
        killTimer = setTimeout(() => child.kill("SIGKILL"), 250);
      }
    };
    const arm = (phase, ms) => {
      clearTimeout(timer);
      timer = setTimeout(() => fail(Object.assign(new Error(`Process inspection ${phase} deadline elapsed`), { code: "ETIMEDOUT", phase, killed: true, signal: "SIGTERM" })), ms);
    };
    if (readyMarker) arm("startup", startupTimeout);
    else arm("inspection", timeout);
    for (const stream of ["stdout", "stderr"]) {
      child[stream].on("data", (chunk) => {
        if (settled || failure) return;
        output[stream].push(chunk);
        size[stream] += chunk.length;
        if (size[stream] > maxBuffer) return fail(Object.assign(new RangeError(`${stream} maxBuffer length exceeded`), { code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" }));
        if (stream === "stderr" && readyMarker && readyAfterMs === null && text("stderr").includes(readyMarker)) {
          readyAfterMs = Math.round(performance.now() - started);
          arm("inspection", timeout);
        }
      });
    }
    child.on("error", fail);
    child.on("close", (code, signal) => settle(failure ?? (code === 0 ? null : Object.assign(new Error(`Process inspection exited with ${signal ?? code}`), { code, signal }))));
  });
}

export async function readProcessAncestry({ parentPid = process.ppid, platform = process.platform, maxDepth = MAX_ANCESTORS, run } = {}) {
  if (!Number.isSafeInteger(parentPid) || parentPid <= 0 || parentPid > 0xffffffff) return [];
  const limit = Number.isInteger(maxDepth) && maxDepth > 0 ? Math.min(maxDepth, MAX_ANCESTORS) : MAX_ANCESTORS;
  const inspector = run ?? (platform === "win32" ? runProcessInspector : execute);
  let pending = pendingAncestryReads.get(inspector);
  if (!pending) {
    pending = new Map();
    pendingAncestryReads.set(inspector, pending);
  }
  const key = JSON.stringify([platform, parentPid, limit, platform === "win32" ? process.env.SystemRoot ?? "C:\\Windows" : null]);
  let inspection = pending.get(key);
  if (!inspection) {
    inspection = inspectProcessAncestry({ parentPid, platform, limit, run: inspector }).finally(() => {
      if (pending.get(key) === inspection) pending.delete(key);
      if (pending.size === 0) pendingAncestryReads.delete(inspector);
    });
    pending.set(key, inspection);
  }
  return (await inspection).map((row) => ({ ...row }));
}

async function inspectProcessAncestry({ parentPid, platform, limit, run }) {
  if (platform === "win32") {
    if (run === runProcessInspector) {
      const native = await nativeCall(["process-ancestry", String(parentPid), String(limit)], { timeout: INSPECTION_TIMEOUT_MS, maxBuffer: INSPECTION_OUTPUT_LIMIT });
      if (native !== undefined) return parseWindowsAncestry(JSON.stringify(native), parentPid, limit);
    }
    const shell = path.win32.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    const script = `$ErrorActionPreference='Stop'; $PSModuleAutoLoadingPreference='None'; Import-Module -Name ([IO.Path]::Combine($PSHOME,'Modules','Microsoft.PowerShell.Utility','Microsoft.PowerShell.Utility.psd1')) -ErrorAction Stop; Add-Type -TypeDefinition @'\n${WINDOWS_ANCESTRY_SOURCE}\n'@\n[Console]::Error.WriteLine('${INSPECTOR_READY_MARKER}')\n[Console]::Out.Write([ClaudeProcessAncestry]::ReadJson(${parentPid},${limit}))`;
    const { stdout } = await run(shell, ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], {
      timeout: INSPECTION_TIMEOUT_MS, startupTimeout: INSPECTOR_START_TIMEOUT_MS, readyMarker: INSPECTOR_READY_MARKER, maxBuffer: INSPECTION_OUTPUT_LIMIT, windowsHide: true,
    });
    return parseWindowsAncestry(stdout, parentPid, limit);
  }
  const rows = [];
  const seen = new Set();
  let next = parentPid;
  const deadline = Date.now() + INSPECTION_TIMEOUT_MS;
  while (next > 0 && !seen.has(next) && rows.length < limit) {
    seen.add(next);
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error("process inspection deadline elapsed");
    const { stdout } = await run("/bin/ps", ["-p", String(next), "-o", "pid=,ppid=,lstart="], {
      timeout: remaining, maxBuffer: INSPECTION_OUTPUT_LIMIT, windowsHide: true, env: { ...process.env, LC_ALL: "C", TZ: "UTC" },
    });
    const match = stdout.trim().match(/^(\d+)\s+(\d+)\s+(.+)$/);
    if (!match) break;
    const row = { pid: Number(match[1]), parentPid: Number(match[2]), processStart: match[3].trim() };
    rows.push(row);
    next = row.parentPid;
  }
  return rows;
}

function senderResult(status, reason, values = {}) {
  return { status, pid: null, sessionId: null, taskId: null, cwd: null, processStart: null, accountFingerprint: null, reason, ...values };
}

function senderFailureCode(error) {
  if (error?.code === "ETIMEDOUT" && error.phase === "startup") return "INSPECTOR_START_TIMEOUT";
  if (error?.code === "ETIMEDOUT" || (error?.killed && ["SIGTERM", "SIGKILL"].includes(error.signal))) return "INSPECTION_TIMEOUT";
  if (error?.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") return "OUTPUT_LIMIT";
  if (["ENOENT", "EACCES", "EPERM"].includes(error?.code)) return error.code;
  if (typeof error?.code === "number") return "NATIVE_EXIT";
  if (error instanceof SyntaxError) return "INVALID_JSON";
  return "UNAVAILABLE";
}

const METADATA_FAILURE_CODES = new Set(["METADATA_CHANGED", "FILE_LIMIT", "IDENTITY_LIMIT", "SCAN_LIMIT", "UNREADABLE_METADATA", "MISSING", "MISMATCH", "AMBIGUOUS", "UNAVAILABLE"]);
const INSPECTION_FAILURE_CODES = new Set(["INSPECTOR_START_TIMEOUT", "INSPECTION_TIMEOUT", "OUTPUT_LIMIT", "ENOENT", "EACCES", "EPERM", "NATIVE_EXIT", "INVALID_JSON", "UNAVAILABLE"]);

function safeSenderDiagnostic(diagnostic) {
  if (!diagnostic || typeof diagnostic !== "object") return null;
  const { stage, code } = diagnostic;
  if (stage === "task_metadata" && (METADATA_FAILURE_CODES.has(code) || INSPECTION_FAILURE_CODES.has(code))) return { stage, code };
  if (["session_registry", "process_inspection", "ancestry_validation"].includes(stage) && INSPECTION_FAILURE_CODES.has(code)) return { stage, code };
  return null;
}

export async function readClaudeSenderContext({ account, profiles = [], parentPid = process.ppid, readAncestry = readProcessAncestry, listSessions = listClaudeSessions, readContext = readClaudeDesktopContext, readSshContext = readClaudeSshContext, includePermissions = false } = {}) {
  const candidates = [account, ...profiles].filter((entry) => entry?.status === "verified" && entry.fingerprint);
  if (!candidates.length) return senderResult("unavailable", "The calling Claude account is not verified.");
  let stage = "session_registry";
  try {
    const registered = listSessions();
    const direct = registered.some((session) => session.entrypoint === "claude-desktop" && session.alive && session.pid === parentPid);
    stage = "process_inspection";
    const ancestry = await readAncestry({ parentPid, maxDepth: direct ? 1 : MAX_ANCESTORS });
    stage = "ancestry_validation";
    if (!Array.isArray(ancestry) || !ancestry.length || ancestry.length > MAX_ANCESTORS) throw new Error("invalid ancestry");
    const seen = new Set();
    let expected = parentPid;
    for (const entry of ancestry) {
      if (!Number.isSafeInteger(entry.pid) || entry.pid !== expected || seen.has(entry.pid) ||
          !Number.isSafeInteger(entry.parentPid) || entry.parentPid < 0 || typeof entry.processStart !== "string" || !entry.processStart.trim()) throw new Error("invalid ancestry");
      seen.add(entry.pid);
      expected = entry.parentPid;
    }
    const sessions = registered.filter((session) => session.entrypoint === "claude-desktop" && session.alive && seen.has(session.pid));
    if (sessions.length > 1) return senderResult("ambiguous", "Multiple registered Claude Desktop sessions appear in this MCP process's ancestry.");
    if (!sessions.length) return senderResult("unavailable", "This MCP process has no registered Claude Desktop Code session in its parent ancestry. Check the user-level Claude Code registration: a shared Desktop MCP entry cannot identify the sending Code task. Reload the existing task after correcting registration; View > Reload may refresh only the page. Do not substitute another session or disable sender verification.");
    const session = sessions[0];
    const process = ancestry.find((entry) => entry.pid === session.pid);
    if (session.processStart && session.processStart !== process.processStart) return senderResult("unavailable", "The calling Claude session's registered process identity changed.");
    stage = "task_metadata";
    let owner = candidates[0];
    let local = readContext(session, { account: owner });
    if (local.status === "missing") {
      const matches = candidates.slice(1).map((entry) => ({ owner: entry, local: readContext(session, { account: entry }) }))
        .filter((entry) => entry.local.status === "matched");
      if (new Set(matches.map((entry) => entry.owner.fingerprint)).size > 1) return senderResult("ambiguous", "Several signed-in Claude accounts claim the calling session.");
      if (matches.length) ({ owner, local } = matches[0]);
    }
    const remote = local.status === "missing" && !local.diagnostic ? await readSshContext(session) : null;
    const context = remote?.status === "matched" ? remote : local;
    if (context.status !== "matched") {
      const code = context.diagnostic?.stage === "task_metadata" && METADATA_FAILURE_CODES.has(context.diagnostic.code)
        ? context.diagnostic.code
        : ["missing", "mismatch", "ambiguous"].includes(context.status) ? context.status.toUpperCase() : "UNAVAILABLE";
      return senderResult("unavailable", `The calling Claude Code session is not confirmed in any currently signed-in account. (${stage}:${code})`, { diagnostic: { stage, code } });
    }
    return senderResult("verified", remote?.status === "matched"
      ? "The calling MCP process belongs to a live Claude Code session that Claude Desktop opened over SSH on this computer."
      : "The calling MCP process belongs to a live Claude Desktop Code session in the selected account.", {
      pid: session.pid, sessionId: session.sessionId, taskId: context.taskId, cwd: context.cwd,
      processStart: process.processStart, accountFingerprint: owner.fingerprint,
      ...(includePermissions ? { mode: context.permissionClass, permissionMode: context.permissionMode } : {}),
      lineage: ancestry.map((entry) => ({ ...entry })),
    });
  } catch (error) {
    const code = senderFailureCode(error);
    return senderResult("unavailable", `The calling Claude process ancestry or task identity could not be verified (${stage}:${code}).`, { diagnostic: { stage, code } });
  }
}

export function requireClaudeSenderContext(sender) {
  if (sender?.status !== "verified") {
    const error = new Error(sender?.reason ?? "The calling Claude Desktop Code session is unverified.");
    error.code = "CLAUDE_SENDER_CONTEXT_UNVERIFIED";
    const diagnostic = safeSenderDiagnostic(sender?.diagnostic);
    if (diagnostic) error.diagnostic = diagnostic;
    throw error;
  }
  return sender;
}

export async function assertClaudeSenderContext(expected, options) {
  const current = requireClaudeSenderContext(await readClaudeSenderContext(options));
  if (["pid", "sessionId", "taskId", "cwd", "processStart", "accountFingerprint"].some((field) => current[field] !== expected?.[field])) {
    const error = new Error("The calling Claude Desktop session or account changed while this operation was pending.");
    error.code = "CLAUDE_SENDER_CONTEXT_CHANGED";
    throw error;
  }
  return current;
}
