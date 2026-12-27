import { execFile, execFileSync, spawn } from "node:child_process";
import { accessSync, constants, existsSync, readdirSync, realpathSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { stableNodeBin } from "./install-paths.mjs";
import { nativeCallSync, nativeProcesses } from "./native-helper.mjs";

const execFileAsync = promisify(execFile);

export const IS_MACOS = process.platform === "darwin";
export const IS_WINDOWS = process.platform === "win32";
export const IS_LINUX = process.platform === "linux";

export const PLATFORM_LABEL = IS_MACOS
  ? "macOS"
  : IS_WINDOWS
    ? "Windows"
    : IS_LINUX
      ? "Linux"
      : process.platform;

const CODEX_DESKTOP_APP_MACOS = "/Applications/ChatGPT.app";
const CODEX_DESKTOP_RESOURCES_MACOS = `${CODEX_DESKTOP_APP_MACOS}/Contents/Resources`;
const CODEX_DESKTOP_BIN_MACOS = `${CODEX_DESKTOP_RESOURCES_MACOS}/codex`;
const CODEX_THREAD_URL_PREFIX = "codex://threads/";

/**
 * Read per call rather than at import, so a client that changes the
 * environment does not have to restart the bridge to be believed.
 */
const remapEnabled = () => process.env.CODEX_BRIDGE_REMAP !== "0";

/**
 * Every module resolves the home directory through here. Claude Code and Codex
 * ignore HOME on Windows, where it can point to a network drive or a Git
 * folder, so USERPROFILE comes first there and HOME comes first elsewhere.
 */
export function homeDir(env = process.env, platform = process.platform) {
  const names = platform === "win32" ? ["USERPROFILE", "HOME"] : ["HOME", "USERPROFILE"];
  return env[names[0]] || env[names[1]] || os.homedir();
}

export function codexHome(env = process.env) {
  return env.CODEX_HOME ?? path.join(homeDir(env), ".codex");
}

export function snapshotRoot(env = process.env) {
  return path.resolve(env.CODEX_BRIDGE_RUNTIME_CACHE ?? path.join(env.CODEX_HOME ?? path.join(os.homedir(), ".codex"), "bridge-runtimes"));
}

export function windowsPowerShell() {
  const executable = String.raw`System32\WindowsPowerShell\v1.0\powershell.exe`;
  if (!IS_WINDOWS) return path.win32.join("C:\\Windows", executable);
  return realpathSync.native(path.win32.join(String.raw`\\?\GLOBALROOT\SystemRoot`, executable));
}

let windowsUserClaudeConfigDir;

function readWindowsUserClaudeConfigDir() {
  const query = "[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false); "
    + "[Console]::Write([string][Environment]::GetEnvironmentVariable('CLAUDE_CONFIG_DIR', 'User'))";
  if (windowsUserClaudeConfigDir === undefined) {
    const native = nativeCallSync(["user-setting", "CLAUDE_CONFIG_DIR"]);
    if (native !== undefined) windowsUserClaudeConfigDir = (native ?? "").trim();
  }
  if (windowsUserClaudeConfigDir === undefined) {
    try {
      windowsUserClaudeConfigDir = execFileSync(windowsPowerShell(), ["-NoProfile", "-NonInteractive", "-Command", query], {
        encoding: "utf8", timeout: 10000, windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
      }).trim();
    } catch {
      windowsUserClaudeConfigDir = "";
    }
  }
  return windowsUserClaudeConfigDir;
}

export function claudeConfigDir({ env = process.env, home = homeDir(), platform = process.platform, readWindowsUserSetting = readWindowsUserClaudeConfigDir } = {}) {
  let configured = env.CLAUDE_CONFIG_DIR;
  // MCP hosts may omit custom environment variables when starting the supervisor.
  if (configured === undefined && platform === "win32" && env.CODEX_BRIDGE_WORKER === "1") {
    configured = readWindowsUserSetting();
  }
  return configured || path.join(home, ".claude");
}

/**
 * A path that names a drive letter or an attached volume was almost certainly
 * written on the other machine - that is the whole signal, and it needs no
 * configuration to read. Naming one particular drive here would have been a
 * fact about one machine, and the generic form covers every dual-boot and
 * external-disk layout instead of a single blessed one.
 */
const FOREIGN_ROOT_PATTERNS = [
  /^[A-Za-z]:\/(.+)$/,
  /^\/\/[^/]+\/[^/]+\/(.+)$/,
  /^\/Volumes\/[^/]+\/(.+)$/,
  /^\/mnt\/[^/]+\/(.+)$/,
  /^\/media\/[^/]+\/[^/]+\/(.+)$/,
];

/**
 * Where the bridge itself is checked out answers the question "where does this
 * user keep projects?" without anyone having to say so: a bridge living in
 * ~/code/codex-mcp-bridge makes ~/code the obvious place to look for a sibling
 * project. That is a measurement, not a guess, and it keeps one developer's
 * directory layout out of the source.
 */
function bridgeParentDir() {
  const sourceRoot = process.env.CODEX_BRIDGE_WORKER === "1" && process.env.CODEX_BRIDGE_SOURCE_ROOT;
  const repoRoot = sourceRoot && path.isAbsolute(sourceRoot)
    ? sourceRoot
    : path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  return path.dirname(repoRoot);
}

/**
 * Set CODEX_BRIDGE_WORKSPACE_ROOTS to take over the search entirely - it
 * replaces the derived roots rather than adding to them, so the order is
 * exactly what was written.
 */
function workspaceRoots() {
  const configured = process.env.CODEX_BRIDGE_WORKSPACE_ROOTS;
  if (configured) {
    return configured
      .split(path.delimiter)
      .map((entry) => entry.trim())
      .filter(Boolean);
  }
  return [homeDir(), bridgeParentDir()];
}

function isRunnable(candidate) {
  if (typeof candidate !== "string" || !candidate || candidate.includes("\0")) return false;
  try {
    if (!existsSync(candidate) || !statSync(candidate).isFile()) return false;
    if (IS_WINDOWS) return true;
    accessSync(candidate, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function windowsCodexCandidates(env, runnable) {
  const roaming = env.APPDATA;
  const local = env.LOCALAPPDATA;
  const versionedRoot = local && path.join(local, "OpenAI", "Codex", "bin");
  let versioned = [];
  if (versionedRoot) {
    try {
      versioned = readdirSync(versionedRoot, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => path.join(versionedRoot, entry.name, "codex.exe"))
        .filter((candidate) => runnable(candidate))
        .sort((left, right) => {
          try {
            return statSync(path.dirname(right)).mtimeMs - statSync(path.dirname(left)).mtimeMs;
          } catch {
            return 0;
          }
        });
    } catch {}
  }
  return [
    env.CODEX_CLI_PATH,
    ...versioned,
    local && path.join(local, "Programs", "OpenAI", "Codex", "bin", "codex.exe"),
    roaming && path.join(roaming, "npm", "codex.cmd"),
    env.ProgramFiles && path.join(env.ProgramFiles, "nodejs", "codex.cmd"),
  ];
}

function unixCodexCandidates(env) {
  const home = homeDir(env);
  return [
    path.join(home, ".local", "bin", "codex"),
    path.join(home, ".npm-global", "bin", "codex"),
    "/opt/homebrew/bin/codex",
    "/usr/local/bin/codex",
    path.join(home, ".volta", "bin", "codex"),
    path.join(home, ".bun", "bin", "codex"),
    path.join(home, ".cargo", "bin", "codex"),
    path.join(home, ".codex", "packages", "standalone", "current", "codex"),
  ];
}

/**
 * The desktop app ships its own codex build and holds ~/.codex/state_*.sqlite
 * open while it runs. Spawning the app-server from a different CLI build makes
 * two versions write that same state, so prefer the app's binary whenever the
 * app is installed and fall back to the standalone CLI installs otherwise.
 */
function macosCodexCandidates(env) {
  return [
    hasCodexDesktopApp() ? CODEX_DESKTOP_BIN_MACOS : null,
    ...unixCodexCandidates(env),
  ];
}

function pathCandidates(env, platform) {
  const separator = platform === "win32" ? ";" : ":";
  const names = platform === "win32" ? ["codex.exe", "codex.cmd"] : ["codex"];
  return (env.PATH ?? env.Path ?? "")
    .split(separator)
    .filter(Boolean)
    .flatMap((dir) => names.map((name) => path.join(dir, name)));
}

/**
 * Claude Desktop and launchd start child processes with a trimmed PATH, so a
 * bare `codex` lookup fails on macOS where the CLI usually lives under
 * ~/.local/bin, ~/.npm-global/bin or Homebrew. Probe every known install
 * location for the running platform before giving up on PATH resolution.
 */
export function resolvePackagedCodexBin({
  platform = process.platform,
  arch = process.arch,
  resolvePackage = (specifier, from) => createRequire(from).resolve(specifier),
  exists = isRunnable,
  manifest,
} = {}) {
  const packagePlatform = platform === "android" ? "linux" : platform;
  const target = {
    "linux-x64": "x86_64-unknown-linux-musl",
    "linux-arm64": "aarch64-unknown-linux-musl",
    "darwin-x64": "x86_64-apple-darwin",
    "darwin-arm64": "aarch64-apple-darwin",
    "win32-x64": "x86_64-pc-windows-msvc",
    "win32-arm64": "aarch64-pc-windows-msvc",
  }[`${packagePlatform}-${arch}`];
  if (!target) return null;

  let codexManifest = manifest;
  if (!manifest) try { codexManifest = resolvePackage("@openai/codex/package.json", import.meta.url); } catch {}
  if (typeof codexManifest !== "string" || !path.isAbsolute(codexManifest)) codexManifest = null;
  const packageName = `@openai/codex-${packagePlatform}-${arch}/package.json`;
  const roots = [];
  for (const anchor of [codexManifest, import.meta.url].filter(Boolean)) {
    try {
      const manifest = resolvePackage(packageName, anchor);
      if (typeof manifest === "string" && path.isAbsolute(manifest)) roots.push(path.dirname(manifest));
    } catch {}
  }
  if (codexManifest) roots.push(path.dirname(codexManifest));
  for (const root of new Set(roots)) {
    const candidate = path.join(root, "vendor", target, "bin", platform === "win32" ? "codex.exe" : "codex");
    if (exists(candidate)) return candidate;
  }
  return null;
}

export function resolveCodexBin(explicit, {
  env = process.env,
  platform = process.platform,
  arch = process.arch,
  candidates: discovered,
  runnable = isRunnable,
  packaged = resolvePackagedCodexBin,
} = {}) {
  const candidates = [
    explicit,
    env.CODEX_BIN,
    ...(discovered ?? [
      ...(platform === "win32" ? windowsCodexCandidates(env, runnable) : platform === "darwin" ? macosCodexCandidates(env) : unixCodexCandidates(env)),
      ...pathCandidates(env, platform),
    ]),
  ].filter(Boolean);

  const deferredShim = (candidate) => platform === "win32" && /\.(?:cmd|bat)$/i.test(candidate);
  for (const candidate of candidates) {
    if (!deferredShim(candidate) && runnable(candidate)) return candidate;
  }
  const bundled = packaged({ platform, arch });
  if (bundled) return bundled;
  for (const candidate of candidates) {
    if (!deferredShim(candidate) || !runnable(candidate)) continue;
    const manifest = path.join(path.dirname(candidate), "node_modules", "@openai", "codex", "package.json");
    return (path.isAbsolute(candidate) && packaged({ platform, arch, manifest })) || candidate;
  }
  return "codex";
}

/**
 * Codex Desktop authenticates the code-signing identity of whatever process
 * connects to its native tools pipe, and closes the connection before reading
 * a single byte when that identity is not the vendor's - the app records
 * `dynamic_app_tools_peer_rejected`. A companion launched by the user's own
 * Node build carries the Node.js Foundation signature rather than OpenAI's,
 * so the relay still reports itself installed and still creates its socket
 * while every delivery fails; the symptom surfaces nowhere near the cause.
 * The runtime therefore has to be the one the app ships, which is also the
 * one the app hands its own bundled plugin through CODEX_MCP_NODE_PATH.
 *
 * The vendor's launcher additionally falls back to a cached runtime under
 * ~/.cache/codex-runtimes and to a bare PATH lookup. Both are deliberately
 * absent here: the cached binary measured on a real install is the same
 * version and within 1.3 KB of the bundled one, yet carries the Node.js
 * Foundation signature, so copying that list wholesale would reproduce the
 * rejection this resolves under a different file name. For the same reason
 * the runtime is never taken from PATH or from a version match.
 *
 * Only macOS ships this bundle and only macOS was measured to enforce the
 * check, so the vendor-owned rungs are gated by platform. Every other
 * platform keeps the runtime it has always used, and the last rung is an
 * unconditional real path rather than a bare command name because the caller
 * writes the result straight into client configuration.
 */
export function resolveCodexDesktopNodeBin(
  explicit,
  { env = process.env, platform = process.platform, resourcesDir = CODEX_DESKTOP_RESOURCES_MACOS } = {},
) {
  const bundledNode = (dir) => path.join(dir, "cua_node", "bin", platform === "win32" ? "node.exe" : "node");
  const vendorRungs =
    platform === "darwin"
      ? [
          [env.CODEX_MCP_NODE_PATH, "CODEX_MCP_NODE_PATH"],
          [env.CODEX_BROWSER_USE_NODE_PATH, "CODEX_BROWSER_USE_NODE_PATH"],
          [
            env.CODEX_ELECTRON_RESOURCES_PATH && bundledNode(env.CODEX_ELECTRON_RESOURCES_PATH),
            "CODEX_ELECTRON_RESOURCES_PATH",
          ],
          [bundledNode(resourcesDir), "Codex Desktop bundle"],
        ]
      : [];

  for (const [candidate, source] of [
    [explicit, "explicit"],
    [env.CODEX_NATIVE_RELAY_NODE, "CODEX_NATIVE_RELAY_NODE"],
    ...vendorRungs,
  ]) {
    if (candidate && isRunnable(candidate)) return { path: candidate, source };
  }
  return { path: stableNodeBin(env), source: "process.execPath" };
}

/**
 * The macOS and Linux `codex` launcher is a Node script with a
 * `#!/usr/bin/env node` shebang, so the spawned child needs a PATH that
 * actually contains node - the trimmed PATH handed to MCP servers does not.
 */
/**
 * A path is only usable as a Codex cwd when the agent can also write to it.
 * The NTFS mounts this project is shared through are read-only on macOS, so an
 * existence check alone would still hand Codex a directory it cannot edit.
 */
export function isWritableDir(target) {
  try {
    if (!statSync(target).isDirectory()) return false;
    accessSync(target, constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

function normalizeSeparators(input) {
  return input.replace(/\\/g, "/").replace(/\/+$/, "") || input;
}

function isNetworkPath(input) {
  return normalizeSeparators(input).startsWith("//");
}

function isSameOrWithin(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

/**
 * Absolute paths in a Claude session can refer to a stale mount or checkout
 * that happens to remain as an empty directory on this machine. An explicit
 * JSON map is the deterministic escape hatch: it is checked before the input
 * path, while the normal workspace-root policy still validates the result.
 *
 * Example:
 *   {"L:\\codex-mcp-bridge":"C:\\codex-mcp-bridge"}
 */
function configuredPathMaps() {
  const raw = process.env.CODEX_BRIDGE_PATH_MAP;
  if (!raw) return [];

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("Invalid CODEX_BRIDGE_PATH_MAP: expected a JSON object of absolute source paths to targets");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Invalid CODEX_BRIDGE_PATH_MAP: expected a JSON object of absolute source paths to targets");
  }

  return Object.entries(parsed)
    .map(([from, to]) => {
      if (typeof from !== "string" || typeof to !== "string" || !path.isAbsolute(from) || !path.isAbsolute(to)) {
        throw new Error("Invalid CODEX_BRIDGE_PATH_MAP: every source and target must be an absolute path");
      }
      return { from: path.resolve(from), to: path.resolve(to) };
    })
    .sort((a, b) => b.from.length - a.from.length);
}

function pathMapCandidates(input) {
  const candidate = path.resolve(input);
  return configuredPathMaps()
    .filter(({ from }) => isSameOrWithin(from, candidate))
    .map(({ from, to }) => path.join(to, path.relative(from, candidate)));
}

function foreignRootRelative(input) {
  const normalized = normalizeSeparators(input);
  for (const pattern of FOREIGN_ROOT_PATTERNS) {
    const match = normalized.match(pattern);
    if (match) return match[1];
  }
  return null;
}

function remapCandidates(input) {
  const relative = foreignRootRelative(input);
  if (!relative) return [];
  const segments = relative.split("/").filter(Boolean);
  return workspaceRoots().map((root) => path.join(root, ...segments));
}

/**
 * The same project lives at a different absolute path on each machine: on the
 * shared drive's own letter under Windows, under its mount point when that
 * drive is visible from macOS, and in a native checkout otherwise. Handing
 * Codex the wrong one starts the thread against a directory the user is not
 * looking at, or one the agent cannot write to - which then stalls the turn on
 * a permission request instead of failing outright.
 *
 * An explicit map takes precedence for a stale alias. Otherwise the path as
 * given goes first: if this machine can already write there, no rewriting is
 * warranted and guessing would be the bug. Rewriting only happens for a path
 * this machine cannot use, which is exactly the case it was written for - a
 * foreign drive, mount, or UNC share can be visible while the original
 * checkout is unavailable locally. UNC shares are tried after local remap
 * candidates so a disconnected network location cannot stall the bridge.
 */
export function resolveWorkspacePath(input, { requireUnique = false } = {}) {
  if (!input) return { path: input, remapped: false, writable: false, note: null };
  const original = input;
  const mapped = pathMapCandidates(input);
  const remapped = remapEnabled() ? remapCandidates(input) : [];
  const candidates = isNetworkPath(input)
    ? [...mapped, ...remapped, input]
    : [...mapped, input, ...remapped];
  const ordered = candidates.filter((candidate, index) => candidates.indexOf(candidate) === index);

  const usable = requireUnique ? ordered.filter((candidate) => existsSync(candidate) && isWritableDir(candidate)) : null;
  if (usable && new Set(usable.map(candidate => realpathSync.native(candidate))).size > 1) {
    throw new Error("Multiple usable workspace directories match; select an unambiguous project path");
  }
  const writable = usable ? usable[0] : ordered.find((candidate) => existsSync(candidate) && isWritableDir(candidate));
  if (writable) {
    return {
      path: path.resolve(writable),
      remapped: writable !== original,
      writable: true,
      note:
        writable !== original
          ? mapped.includes(writable)
            ? `cwd mapped for ${PLATFORM_LABEL} via CODEX_BRIDGE_PATH_MAP: ${original} -> ${writable}`
            : `cwd remapped for ${PLATFORM_LABEL}: ${original} -> ${writable}`
          : null,
    };
  }

  const existing = ordered.find((candidate) => {
    try {
      return statSync(candidate).isDirectory();
    } catch {
      return false;
    }
  });
  if (existing) {
    return {
      path: path.resolve(existing),
      remapped: existing !== original,
      writable: false,
      note: `cwd ${existing} exists but is not writable on ${PLATFORM_LABEL}; Codex will fail on any file edit.`,
    };
  }

  throw new Error(
    `No usable working directory for "${original}" on ${PLATFORM_LABEL}. Tried: ${ordered.join(", ")}.`,
  );
}

export function spawnEnv(extra = {}) {
  const separator = IS_WINDOWS ? ";" : ":";
  const systemDirs = IS_WINDOWS
    ? []
    : ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"];
  const merged = [path.dirname(stableNodeBin()), ...systemDirs, ...(process.env.PATH ?? "").split(separator)]
    .filter(Boolean)
    .filter((dir, index, all) => all.indexOf(dir) === index)
    .join(separator);
  return { ...process.env, PATH: merged, ...extra };
}

export function claudeDesktopConfigPath() {
  const home = homeDir();
  if (IS_MACOS) {
    return path.join(home, "Library", "Application Support", "Claude", "claude_desktop_config.json");
  }
  if (IS_WINDOWS) {
    const roaming = process.env.APPDATA ?? path.join(home, "AppData", "Roaming");
    return path.join(roaming, "Claude", "claude_desktop_config.json");
  }
  const configHome = process.env.XDG_CONFIG_HOME ?? path.join(home, ".config");
  return path.join(configHome, "Claude", "claude_desktop_config.json");
}

export function launchAgentPath() {
  return path.join(homeDir(), "Library", "LaunchAgents", "com.codex-mcp-bridge.app-server.plist");
}

export const LAUNCH_AGENT_LABEL = "com.codex-mcp-bridge.app-server";

export function codexThreadUrl(threadId) {
  return `${CODEX_THREAD_URL_PREFIX}${threadId}`;
}

export function hasCodexDesktopApp() {
  return IS_MACOS && existsSync(CODEX_DESKTOP_APP_MACOS);
}

export function supportsCodexThreadLinks() {
  return IS_WINDOWS || hasCodexDesktopApp();
}

export function isLaunchAgentInstalled() {
  return IS_MACOS && existsSync(launchAgentPath());
}

/**
 * The desktop app runs its own stdio app-server against the same ~/.codex
 * sqlite state. A second long-lived app-server contends for that state and the
 * app's UI stutters, so the two should not both sit idle in the background.
 */
export function isDesktopAppServerRunning() {
  if (!IS_MACOS) return false;
  try {
    const out = execFileSync("/bin/ps", ["-Ao", "command="], { maxBuffer: 4 * 1024 * 1024 }).toString();
    return out.split("\n").some((line) => line.includes("ChatGPT.app") && line.includes("app-server"));
  } catch {
    return false;
  }
}

const CODEX_DESKTOP_EXE_WINDOWS = /^[a-z]:\\Program Files\\WindowsApps\\OpenAI\.Codex_[0-9.]+_(?:x64|arm64)__2p2nqsd0c76g0\\app\\ChatGPT\.exe$/i;

function windowsDesktopExecutables(executablePaths) {
  const paths = new Map();
  for (const line of String(executablePaths ?? "").split(/\r?\n/)) {
    const executable = line.trim().replaceAll("/", "\\");
    if (CODEX_DESKTOP_EXE_WINDOWS.test(executable)) paths.set(executable.toLowerCase(), executable);
  }
  return [...paths.values()];
}

export function codexDesktopListed(executablePaths) {
  return windowsDesktopExecutables(executablePaths).length > 0;
}

async function runningWindowsDesktops(run, timeout) {
  if (run === execFileAsync) {
    const native = await nativeProcesses(["chatgpt"], { timeout });
    const found = native && windowsDesktopExecutables(native.map((row) => row.executable ?? "").join("\n"));
    if (found?.length || native?.length === 0) return found;
  }
  const { stdout } = await run(windowsPowerShell(), ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command",
    "Get-Process -Name ChatGPT -ErrorAction SilentlyContinue | ForEach-Object { $_.Path }"], { windowsHide: true, timeout });
  return windowsDesktopExecutables(stdout);
}

export async function isCodexDesktopRunning({ platform = process.platform, run = execFileAsync, macos = isDesktopAppServerRunning } = {}) {
  if (platform === "darwin") return macos();
  if (platform !== "win32") return false;
  try {
    return (await runningWindowsDesktops(run, 5000)).length > 0;
  } catch {
    return false;
  }
}

async function startDesktopProcess(executable) {
  await new Promise((resolve, reject) => {
    const child = spawn(executable, [], { detached: true, windowsHide: true, shell: false, stdio: "ignore" });
    child.once("error", reject);
    child.once("spawn", () => { child.unref(); resolve(); });
  });
}

export async function startCodexDesktopIfClosed({
  platform = process.platform, run = execFileAsync, launch = startDesktopProcess,
  installed = hasCodexDesktopApp, running = isDesktopAppServerRunning, beforeStart,
} = {}) {
  if (platform === "win32") {
    if ((await runningWindowsDesktops(run, 4000)).length) return false;
    const { stdout } = await run(windowsPowerShell(), ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command",
      "Get-AppxPackage -Name OpenAI.Codex | Where-Object { $_.PublisherId -ceq '2p2nqsd0c76g0' -and $_.Status -eq 'Ok' } | ForEach-Object { Join-Path $_.InstallLocation 'app\\ChatGPT.exe' }"],
    { windowsHide: true, timeout: 4000 });
    const paths = windowsDesktopExecutables(stdout);
    if (paths.length !== 1) return false;
    await beforeStart();
    await launch(paths[0]);
    return true;
  }
  if (platform !== "darwin" || !installed() || running()) return false;
  await beforeStart();
  await run("/usr/bin/open", ["-a", CODEX_DESKTOP_APP_MACOS], { shell: false, timeout: 4000 });
  return true;
}

export async function openCodexDesktopProject(cwd, {
  platform = process.platform, run = execFileAsync, macos = () => hasCodexDesktopApp() && isDesktopAppServerRunning(),
  timeoutMs = 10000, beforeOpen,
} = {}) {
  const deadline = Date.now() + timeoutMs;
  const remaining = (limit) => {
    const ms = deadline - Date.now();
    if (!Number.isSafeInteger(ms) || ms <= 0) throw new Error("The Codex Desktop project opening deadline elapsed");
    return Math.min(limit, ms);
  };
  if (typeof cwd !== "string" || !path.isAbsolute(cwd) || path.resolve(cwd) !== cwd || cwd.trim() !== cwd || /[\u0000-\u001f]/.test(cwd)
      || path.parse(cwd).root === cwd || (platform === "win32" && /^[\\/]{2}/.test(cwd))) {
    throw new Error("Codex Desktop requires an exact local project directory");
  }
  let executable, args;
  if (platform === "win32") {
    const running = await runningWindowsDesktops(run, remaining(5000));
    if (running.length !== 1) throw new Error("A single running packaged Codex Desktop installation is required to open a project");
    executable = running[0];
    args = ["--open-project", cwd];
  } else if (platform === "darwin" && macos()) {
    executable = "/usr/bin/open";
    args = ["-a", CODEX_DESKTOP_APP_MACOS, cwd];
  } else {
    throw new Error("Opening a project requires a running Codex Desktop app on Windows or macOS");
  }
  await beforeOpen?.();
  if (path.relative(cwd, realpathSync.native(cwd)) !== "" || !statSync(cwd).isDirectory()) throw new Error("The Codex Desktop project path changed before opening");
  await run(executable, args, { windowsHide: true, shell: false, timeout: remaining(10000) });
}

/**
 * Bring a thread to the foreground in the Codex desktop app so a human can
 * watch the turn run instead of only reading the transcript afterwards.
 * Windows registers the `codex://` scheme through the packaged Codex app, and
 * macOS registers it through /Applications/ChatGPT.app.
 */
function windowsOpenUrlCommand(url) {
  const encodedUrl = Buffer.from(url, "utf8").toString("base64");
  const script = `$ErrorActionPreference='Stop'; Start-Process -FilePath ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encodedUrl}')))`;
  return [windowsPowerShell(), ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")]];
}

export async function openThreadInCodexApp(threadId, { activate = true, platform = process.platform, run = execFileAsync } = {}) {
  if (typeof threadId !== "string" || !threadId) throw new Error("A Codex thread id is required");
  const url = codexThreadUrl(encodeURIComponent(threadId));
  if (platform === "win32") {
    if (!activate) throw Object.assign(new Error("Windows cannot open a Codex task without activating its window; background navigation is disabled"), { code: "BACKGROUND_NAVIGATION_UNAVAILABLE" });
    const [shell, args] = windowsOpenUrlCommand(url);
    await run(shell, args, { windowsHide: true, timeout: 10000 });
    return url;
  }
  if (platform !== "darwin") {
    throw new Error(`Opening a Codex thread in the desktop app is supported on Windows and macOS. Open ${url} manually.`);
  }
  if (!hasCodexDesktopApp()) {
    throw new Error(`Codex desktop app not found at ${CODEX_DESKTOP_APP_MACOS}. Install it to use ${url}.`);
  }
  const args = activate ? [url] : ["-g", url];
  await run("open", args, { timeout: 10000 });
  return url;
}
