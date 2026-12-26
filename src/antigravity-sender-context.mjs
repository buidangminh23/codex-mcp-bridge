import { lstatWithDevice } from "./file-identity.mjs";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import { constants } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readProcessAncestry, runProcessInspector } from "./claude-sender-context.mjs";
import { antigravityBridgeDirectory, callAntigravityDesktop } from "./antigravity-ipc.mjs";
import { nativeCall, nativeProcesses } from "./native-helper.mjs";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PREFIX = "antigravity.google/";
const object = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
class ContextError extends Error {}
const fail = (reason) => { throw new ContextError(reason); };
const hash = (value) => crypto.createHash("sha256").update(JSON.stringify(value)).digest("hex");

export async function readAntigravityConfigurationJson(file, { filesystem = fs } = {}) {
  const valid = (stat) => stat.isFile() && stat.nlink === 1n && stat.size >= 0n && stat.size <= 1048576n;
  const same = (left, right) => ["dev", "ino", "size", "mtimeNs", "ctimeNs", "nlink"].every((key) => left[key] === right[key]);
  const handle = await filesystem.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const opened = await handle.stat({ bigint: true });
    const linked = await lstatWithDevice(file, { bigint: true }, filesystem);
    if (!valid(opened) || !valid(linked)) fail("Native configuration must be a bounded regular file with one link");
    if (!same(opened, linked)) fail("Native configuration changed while opening");
    const buffer = Buffer.alloc(Number(opened.size) + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    const after = await handle.stat({ bigint: true });
    const current = await lstatWithDevice(file, { bigint: true }, filesystem);
    if (length !== Number(opened.size) || !valid(after) || !valid(current) || !same(opened, after) || !same(after, current)) fail("Native configuration changed while reading");
    return JSON.parse(buffer.subarray(0, length).toString("utf8"));
  } finally { await handle.close(); }
}

async function readDarwinImage(pid) {
  try {
    const { stdout } = await runProcessInspector("/usr/sbin/lsof", ["-a", "-p", String(pid), "-d", "txt", "-Fn"], { timeout: 5000, maxBuffer: 1048576 });
    return stdout.split("\n").find((line) => line.startsWith("n/"))?.slice(1) ?? null;
  } catch { return null; }
}

async function readExecutables(rows, { platform }) {
  if (platform === "win32") {
    const ids = rows.map((row) => row.pid);
    const native = await nativeCall(["process-paths", ids.join(",")], { timeout: 10000 });
    if (Array.isArray(native)) return native;
    const script = `$ErrorActionPreference='Stop'; [Console]::OutputEncoding=[Text.UTF8Encoding]::new($false); @(${ids.join(",")}) | ForEach-Object { $processId=$_; $p=Get-Process -Id $processId -ErrorAction SilentlyContinue; [PSCustomObject]@{pid=$processId;executable=$p.Path} } | ConvertTo-Json -Compress`;
    const shell = path.win32.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    const result = await runProcessInspector(shell, ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], { timeout: 10000, maxBuffer: 16384, windowsHide: true });
    const parsed = JSON.parse(result.stdout);
    return Array.isArray(parsed) ? parsed : [parsed];
  }
  if (platform === "darwin") return Promise.all(rows.map(async ({ pid }) => {
    const result = await runProcessInspector("/bin/ps", ["-p", String(pid), "-o", "comm="], { timeout: 5000, maxBuffer: 4096 });
    const executable = result.stdout.trim();
    return { pid, executable: path.posix.isAbsolute(executable) ? executable : await readDarwinImage(pid) ?? executable };
  }));
  fail("Antigravity Desktop host verification is unsupported on this platform");
}

async function readCliCommandLine({ pid, platform }) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  if (platform === "win32") {
    const native = await nativeProcesses(["agy"], { timeout: 5000 });
    if (native) return native.find((row) => row.pid === pid)?.commandLine ?? null;
    const script = `$ErrorActionPreference='Stop'; $p=Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}'; if ($p) { $p.CommandLine | ConvertTo-Json -Compress }`;
    const shell = path.win32.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    const result = await runProcessInspector(shell, ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], { timeout: 5000, maxBuffer: 65536, windowsHide: true });
    return result.stdout.trim() ? JSON.parse(result.stdout.trim()) : null;
  }
  if (platform === "darwin") {
    const result = await runProcessInspector("/bin/ps", ["-ww", "-p", String(pid), "-o", "args="], { timeout: 5000, maxBuffer: 65536 });
    return result.stdout.trim() || null;
  }
  return null;
}

function splitCliCommandLine(commandLine, platform) {
  if (typeof commandLine !== "string" || !commandLine.trim() || /[\r\n\0]/.test(commandLine)) return null;
  const args = [];
  let value = "";
  let quote = null;
  let started = false;
  for (let index = 0; index < commandLine.length; index++) {
    const char = commandLine[index];
    if (platform === "win32" && char === "\\") {
      started = true;
      let end = index;
      while (commandLine[end] === "\\") end++;
      const count = end - index;
      if (commandLine[end] === "\"") {
        value += "\\".repeat(Math.floor(count / 2));
        if (count % 2) value += "\"";
        else quote = quote ? null : "\"";
        index = end;
      } else {
        value += "\\".repeat(count);
        index = end - 1;
      }
      continue;
    }
    if (platform !== "win32" && char === "\\" && quote !== "'") {
      started = true;
      if (index + 1 >= commandLine.length) return null;
      value += commandLine[++index];
      continue;
    }
    if (char === "\"" || (platform !== "win32" && char === "'")) {
      started = true;
      if (!quote) quote = char;
      else if (quote === char) quote = null;
      else value += char;
    } else if (!quote && /\s/.test(char)) {
      if (started) args.push(value);
      value = "";
      started = false;
    } else {
      value += char;
      started = true;
    }
  }
  if (quote) return null;
  if (started) args.push(value);
  return args;
}

function validAncestry(rows, parentPid) {
  return Array.isArray(rows) && rows.length > 0 && rows.length <= 8 && rows[0].pid === parentPid
    && new Set(rows.map((row) => row.pid)).size === rows.length
    && rows.every((row, index) => Number.isSafeInteger(row.pid) && row.pid > 0 && row.pid <= 0xffffffff
      && Number.isSafeInteger(row.parentPid) && row.parentPid >= 0 && row.parentPid <= 0xffffffff
      && typeof row.processStart === "string" && row.processStart.length > 0
      && (!index || rows[index - 1].parentPid === row.pid));
}

function grants(value) {
  if (value === undefined) return { allow: [], ask: [], deny: [] };
  if (!object(value) || Object.keys(value).some((key) => !["allow", "ask", "deny"].includes(key))) fail("Native permission grants have an unsupported schema");
  const result = {};
  for (const key of ["allow", "ask", "deny"]) {
    const items = value[key] ?? [];
    if (!Array.isArray(items) || items.some((item) => typeof item !== "string" || !item.trim())) fail("Native permission grants have an unsupported schema");
    result[key] = items;
  }
  return result;
}

function permissions(global, project) {
  const settings = global?.userSettings;
  if (!object(settings) || !object(project.settings ?? {})) fail("Native permission settings are unavailable");
  const local = project.settings ?? {};
  const wrapper = project.permissionGrants ?? {};
  if (!object(wrapper) || Object.keys(wrapper).some((key) => !["permissionGrants", "v2Migrated"].includes(key))) fail("Native project permission grants have an unsupported schema");
  if (settings.permissionGrantsV2Migrated !== true || (wrapper.v2Migrated !== undefined && wrapper.v2Migrated !== true)) fail("Native permission migration state is unsupported");
  const globalGrants = grants(settings.globalPermissionGrants);
  const projectGrants = grants(wrapper.permissionGrants);
  const policyKeys = ["permissionPreset", "autoExecutionPolicy", "artifactReviewMode", "browserJsExecutionPolicy", "enableTerminalSandbox", "sandboxMode", "nonWorkspaceFileAccessPolicy", "fileAccessPolicy"];
  if (wrapper.v2Migrated === true && settings.sandboxEnabledAtV2Migration === true && object(project.settings)
    && policyKeys.every(key => !Object.hasOwn(settings, key) && !Object.hasOwn(local, key))) {
    return { mode: "prompting", fingerprint: hash({ migratedDefaults: true, sandboxEnabledAtV2Migration: true, globalGrants, projectGrants }) };
  }
  const preset = Object.hasOwn(local, "permissionPreset") ? local.permissionPreset : settings.permissionPreset;
  const execution = local.autoExecutionPolicy ?? settings.autoExecutionPolicy;
  const sandbox = local.sandboxMode ?? settings.enableTerminalSandbox;
  const fileAccess = local.fileAccessPolicy ?? settings.nonWorkspaceFileAccessPolicy;
  const artifact = Object.hasOwn(local, "artifactReviewMode") ? local.artifactReviewMode : settings.artifactReviewMode;
  const browser = local.browserJsExecutionPolicy ?? settings.browserJsExecutionPolicy;
  const knownPresets = ["AGENT_PERMISSION_PRESET_TURBO", "AGENT_PERMISSION_PRESET_REQUEST_REVIEW", "AGENT_PERMISSION_PRESET_DEFAULT", "AGENT_PERMISSION_PRESET_AUTO"];
  if (preset !== undefined && !knownPresets.includes(preset)) fail("Native permission preset is unsupported");
  const presetControlsReview = artifact === undefined && preset !== undefined;
  if (!['CASCADE_COMMANDS_AUTO_EXECUTION_EAGER', 'CASCADE_COMMANDS_AUTO_EXECUTION_OFF', 'CASCADE_COMMANDS_AUTO_EXECUTION_AUTO', 'CASCADE_COMMANDS_AUTO_EXECUTION_PROCEED_IN_SANDBOX'].includes(execution)
    || typeof sandbox !== "boolean" || !["AGENT_SETTING_POLICY_ALLOW", "AGENT_SETTING_POLICY_ASK", "AGENT_SETTING_POLICY_DENY"].includes(fileAccess)
    || (!presetControlsReview && !["ARTIFACT_REVIEW_MODE_ALWAYS", "ARTIFACT_REVIEW_MODE_TURBO", "ARTIFACT_REVIEW_MODE_AUTO"].includes(artifact))
    || !["BROWSER_JS_EXECUTION_POLICY_DISABLED", "BROWSER_JS_EXECUTION_POLICY_ALWAYS_ASK", "BROWSER_JS_EXECUTION_POLICY_MODEL_DECIDES", "BROWSER_JS_EXECUTION_POLICY_TURBO"].includes(browser)) fail("Native permission settings are incomplete or unsupported");
  const restricted = globalGrants.ask.length + globalGrants.deny.length + projectGrants.ask.length + projectGrants.deny.length > 0;
  const unrestricted = (!preset || preset === "AGENT_PERMISSION_PRESET_TURBO") && execution === "CASCADE_COMMANDS_AUTO_EXECUTION_EAGER" && sandbox === false && fileAccess === "AGENT_SETTING_POLICY_ALLOW" && (presetControlsReview || artifact === "ARTIFACT_REVIEW_MODE_TURBO") && browser === "BROWSER_JS_EXECUTION_POLICY_TURBO" && !restricted;
  const mode = unrestricted ? "bypass" : "prompting";
  return { mode, fingerprint: hash({ preset, execution, sandbox, fileAccess, artifact, browser, globalGrants, projectGrants, globalMigration: settings.permissionGrantsV2Migrated, projectMigration: wrapper.v2Migrated }) };
}

const CLI_SUBCOMMANDS = new Set(["acp", "agent", "agents", "agentview", "changelog", "conversations", "help", "install", "login", "logout", "mcp", "mic-serve", "models", "plugin", "plugins", "remote-control", "server", "update", "usage"]);
const CLI_VALUE_FLAGS = new Set(["--add-dir", "--agent", "--conversation", "-r", "--resume", "--effort", "--hub-port", "-i", "--prompt-interactive", "--input-format", "--json-schema", "--log-file", "--model", "--output-format", "-p", "--print", "--print-timeout", "--project", "--prompt"]);
const CLI_BOOLEAN_FLAGS = new Set(["-c", "--continue", "--disable-slash-commands", "--hub", "--new-project", "--no-server", "--remote-control"]);
const CLI_MODES = ["accept-edits", "auto", "plan"];

const CLI_PERMISSION_KEY = /permission|sandbox|policy|approv|allowNonWorkspace/i;
const CLI_FIXED_VALUE_FLAGS = new Set(["--conversation", "-r", "--resume", "--effort", "--hub-port", "--input-format", "--mode", "--model", "--output-format", "--print-timeout"]);

function parseCliSettings(value) {
  if (value === undefined) return { permissions: grants(undefined), restricted: false, policy: {} };
  if (!object(value)) fail("Native Antigravity CLI settings must be an object");
  const permissions = grants(value.permissions);
  const policy = Object.fromEntries(Object.keys(value).filter((key) => key !== "permissions" && (key === "agentMode" || CLI_PERMISSION_KEY.test(key))).sort().map((key) => [key, value[key]]));
  const harmless = (key, setting) => key === "toolPermission" || key === "allowNonWorkspaceAccess" || (key === "agentMode" && setting === "") || (key === "enableTerminalSandbox" && setting === false);
  return { permissions, policy, restricted: permissions.ask.length + permissions.deny.length > 0 || Object.entries(policy).some(([key, setting]) => !harmless(key, setting)) };
}

function readsAsOnlyFlags(args) {
  for (let index = 1; index < args.length; index++) {
    const [flag] = args[index].split("=", 1);
    if (CLI_BOOLEAN_FLAGS.has(flag) || flag === "--dangerously-skip-permissions" || flag === "--sandbox") continue;
    if (!CLI_FIXED_VALUE_FLAGS.has(flag)) return false;
    if (!args[index].includes("=")) index++;
  }
  return true;
}

function parseBooleanFlag(raw) {
  if (raw === undefined || raw === "true") return true;
  if (raw === "false") return false;
  fail("Native Antigravity CLI boolean flag value is invalid");
}

function cliPermissions(commandLine, cliSettings, shared, project, { platform, paths }) {
  const unquoted = platform === "darwin";
  const args = unquoted ? typeof commandLine === "string" && commandLine.trim() ? commandLine.trim().split(/\s+/) : null : splitCliCommandLine(commandLine, platform);
  const expectedName = platform === "win32" ? "agy.exe" : "agy";
  if (!args || !args.length || paths.basename(platform === "win32" ? args[0].toLowerCase() : args[0]) !== expectedName) {
    fail("Native Antigravity CLI command line could not be verified");
  }
  const ambiguous = unquoted && !readsAsOnlyFlags(args);
  if (ambiguous && (CLI_SUBCOMMANDS.has(args[1]) || args.some((token) => /^--(?:server|remote-agent)(?:=|$)/.test(token)))) {
    fail("Native Antigravity CLI subcommand, shared server or remote agent permissions cannot be verified");
  }
  let skip = false;
  let flagSandbox = false;
  let flagMode = null;
  const inline = [];
  let sawPositional = false;
  let customAgent = false;
  for (let index = 1; index < args.length && !ambiguous; index++) {
    const token = args[index];
    if (token === "--") break;
    if (!token.startsWith("-")) {
      if (!sawPositional && CLI_SUBCOMMANDS.has(token)) fail("Native Antigravity CLI subcommand permissions cannot be verified");
      sawPositional = true;
      continue;
    }
    const eq = token.indexOf("=");
    const flag = eq >= 0 ? token.slice(0, eq) : token;
    const attached = eq >= 0 ? token.slice(eq + 1) : undefined;
    if (flag === "--server" || flag === "--remote-agent") fail("Native Antigravity CLI shared server or remote agent permissions cannot be verified");
    if (CLI_BOOLEAN_FLAGS.has(flag)) {
      parseBooleanFlag(attached);
      continue;
    }
    if (CLI_VALUE_FLAGS.has(flag)) {
      if (flag === "--agent") customAgent = true;
      if (attached === undefined && ++index >= args.length) fail("Native Antigravity CLI flag is missing its argument");
      continue;
    }
    if (flag === "--dangerously-skip-permissions") {
      skip = parseBooleanFlag(attached) && !sawPositional;
      continue;
    }
    if (flag === "--sandbox") {
      flagSandbox = parseBooleanFlag(attached);
      continue;
    }
    if (flag === "--mode") {
      const val = attached !== undefined ? attached : args[++index];
      if (!CLI_MODES.includes(val)) fail("Native Antigravity CLI execution mode is unsupported");
      flagMode = val;
      continue;
    }
    if (flag === "--settings") {
      const val = attached !== undefined ? attached : args[++index];
      if (typeof val !== "string" || !val.trim().startsWith("{")) fail("Native Antigravity CLI external settings file cannot be verified");
      let parsedInline;
      try { parsedInline = JSON.parse(val); }
      catch { fail("Native Antigravity CLI inline settings JSON is invalid"); }
      inline.push(parseCliSettings(parsedInline));
      continue;
    }
    fail("Native Antigravity CLI flag is unsupported for permission verification");
  }
  const saved = parseCliSettings(cliSettings);
  const local = project.settings ?? {};
  if (!object(local)) fail("Native Antigravity project settings are invalid");
  const wrapper = project.permissionGrants ?? { v2Migrated: true };
  if (!object(wrapper) || Object.keys(wrapper).some((key) => !["permissionGrants", "v2Migrated"].includes(key)) || (wrapper.v2Migrated !== undefined && wrapper.v2Migrated !== true)) {
    fail("Native project permission grants have an unsupported schema");
  }
  const projectGrants = grants(wrapper.permissionGrants);
  if (shared !== undefined && !object(shared)) fail("Native shared permission settings are invalid");
  const sharedSettings = shared?.userSettings ?? {};
  if (!object(sharedSettings)) fail("Native shared permission settings are invalid");
  const sharedGrants = grants(sharedSettings.globalPermissionGrants);
  const sharedSandbox = sharedSettings.enableTerminalSandbox;
  const layers = [saved, ...inline];
  const restricted = layers.some((layer) => layer.restricted) || [sharedGrants, projectGrants].some((rules) => rules.ask.length + rules.deny.length > 0);
  const unrestricted = !ambiguous && skip && !customAgent && !flagSandbox && flagMode === null && local.sandboxMode !== true && sharedSandbox !== true && !restricted;
  return {
    mode: unrestricted ? "bypass" : "prompting",
    fingerprint: hash({ surface: "cli", commandLine, layers, sharedGrants, projectGrants, projectSandbox: local.sandboxMode ?? null, sharedSandbox: sharedSandbox ?? null }),
  };
}

export async function registeredAntigravityFolders(project, { canonical, platform = process.platform, stat = fs.stat }) {
  const reason = "Native Antigravity project folders are missing, invalid or ambiguous";
  const resources = project.projectResources?.resources;
  if (!Array.isArray(resources) || resources.length === 0) fail(reason);
  const folders = new Set();
  for (const resource of resources) {
    if (!object(resource) || Object.hasOwn(resource, "folderUri") === Object.hasOwn(resource, "gitFolder")) fail(reason);
    const uri = Object.hasOwn(resource, "folderUri") ? resource.folderUri : resource.gitFolder?.folderUri;
    if (typeof uri !== "string") fail(reason);
    const url = new URL(uri);
    if (url.protocol !== "file:" || url.search || url.hash) fail(reason);
    const folder = await canonical(fileURLToPath(url, { windows: platform === "win32" }));
    if (folders.has(folder) || !(await stat(folder)).isDirectory()) fail(reason);
    folders.add(folder);
  }
  return folders;
}

async function readLocalConversationFallback({ home, surface, conversationId }) {
  const { listAntigravityConversations, verifyNativeTrajectory } = await import("./antigravity-desktop.mjs");
  const matches = (await listAntigravityConversations({ home, surface, conversationId })).filter((row) => row.conversationId === conversationId && row.surface === surface);
  if (matches.length !== 1) return null;
  const trajectory = await verifyNativeTrajectory({ home, surface, conversationId });
  if (!trajectory.verified) return null;
  return matches[0];
}

export async function resolveAntigravitySenderContext(meta, dependencies = {}) {
  let reason = "Native Antigravity caller metadata is missing or invalid";
  try {
    if (!object(meta)) fail(reason);
    const conversationId = meta[PREFIX + "conversation_id"];
    const workspaces = meta[PREFIX + "workspace_paths"];
    if (typeof conversationId !== "string" || !UUID.test(conversationId) || (workspaces !== undefined && (!Array.isArray(workspaces) || workspaces.length === 0))) fail(reason);
    const parent = meta[PREFIX + "parent_conversation_id"];
    const root = meta[PREFIX + "root_conversation_id"];
    if ((parent !== undefined && parent !== null && parent !== "") || (root !== undefined && root !== null && root !== "" && root !== conversationId)) fail("Nested Antigravity callers are not supported");
    const { home = os.homedir(), platform = process.platform, parentPid = process.ppid, readAncestry = readProcessAncestry, readExecutables: executables = readExecutables, readCliCommandLine: cliCommand = readCliCommandLine, readJson: json = readAntigravityConfigurationJson, realpath = fs.realpath, stat = fs.stat } = dependencies;
    const paths = platform === "win32" ? path.win32 : path.posix;
    const canonical = async (value) => {
      if (typeof value !== "string" || value.includes("\0") || !paths.isAbsolute(value)) fail("Native workspace path is invalid");
      const resolved = paths.normalize(await realpath(value));
      return platform === "win32" ? resolved.toLowerCase() : resolved;
    };
    reason = "Native Antigravity Desktop process ancestry could not be verified";
    const before = await readAncestry({ parentPid, platform });
    if (!validAncestry(before, parentPid)) fail(reason);
    const images = await executables(before, { platform });
    if (!Array.isArray(images) || images.length !== before.length || new Set(images.map((image) => image.pid)).size !== before.length) fail(reason);
    const expectedCliName = platform === "win32" ? "agy.exe" : "agy";
    const canonicalCliInstall = platform === "win32"
      ? paths.join(home, "AppData", "Local", "agy", "bin", "agy.exe")
      : paths.join(home, ".local", "bin", "agy");
    let cliBinary = null;
    try {
      const resolvedCli = await canonical(canonicalCliInstall);
      if (paths.basename(resolvedCli) === expectedCliName) cliBinary = resolvedCli;
    } catch { cliBinary = null; }
    let hostIndex = -1;
    let hostSurface = null;
    let expected;
    for (let index = 0; index < before.length; index++) {
      const rawExecutable = images.find((image) => image.pid === before[index].pid)?.executable;
      const executable = await canonical(rawExecutable);
      if (expected && executable === expected) {
        hostIndex = index;
        hostSurface = "desktop";
        break;
      }
      const suffix = platform === "win32" ? "\\resources\\bin\\language_server.exe" : "/Contents/Resources/bin/language_server";
      if (executable.endsWith(suffix)) {
        const rootPath = executable.slice(0, -suffix.length);
        expected = platform === "win32" ? paths.join(rootPath, "antigravity.exe") : paths.join(rootPath, "Contents", "MacOS", "Antigravity");
        continue;
      }
      if (!expected && cliBinary && executable === cliBinary && paths.basename(executable) === expectedCliName
          && paths.basename(platform === "win32" ? rawExecutable.toLowerCase() : rawExecutable) === expectedCliName) {
        hostIndex = index;
        hostSurface = "cli";
        break;
      }
    }
    if (hostIndex < 0 || !hostSurface) fail(reason);
    reason = "Native Antigravity conversation could not be verified";
    const defaultReadNative = (id) => hostSurface === "cli"
      ? readLocalConversationFallback({ home, surface: "cli", conversationId: id })
      : callAntigravityDesktop({ operation: "read", conversationId: id }, { directory: antigravityBridgeDirectory(home) });
    const readNative = dependencies.readNative ?? defaultReadNative;
    const native = await readNative(conversationId);
    if (native?.conversationId !== conversationId || native.surface !== hostSurface) fail(reason);
    const isUuidProject = UUID.test(native.projectId ?? "");
    const isCliImplicitProject = hostSurface === "cli" && ["default-cli-project", "outside-of-project"].includes(native.projectId);
    if (!isUuidProject && !isCliImplicitProject) fail(reason);
    const cwd = await canonical(native.cwd);
    if (!(await stat(cwd)).isDirectory()) fail("Native workspace path is invalid");
    const projectId = native.projectId;
    reason = "Native Antigravity project permissions could not be verified";
    const globalPath = paths.join(home, ".gemini", "config", "config.json");
    const cliSettingsPath = paths.join(home, ".gemini", "antigravity-cli", "settings.json");
    const projectPath = paths.join(home, ".gemini", "config", "projects", projectId + ".json");
    let global;
    let cliSettings;
    let hasCliSettingsFile = false;
    let hasGlobalFile = true;
    let beforeCliCommandLine = null;
    if (hostSurface === "desktop") {
      global = await json(globalPath);
    } else {
      try {
        cliSettings = await json(cliSettingsPath);
        hasCliSettingsFile = true;
      } catch (error) {
        if (error?.code !== "ENOENT") throw error;
        cliSettings = undefined;
      }
      try { global = await json(globalPath); }
      catch (error) {
        if (error?.code !== "ENOENT") throw error;
        hasGlobalFile = false;
      }
      beforeCliCommandLine = await cliCommand({ pid: before[hostIndex].pid, platform });
    }
    let project;
    let hasProjectFile = true;
    if (isCliImplicitProject) {
      try {
        project = await json(projectPath);
        if (project?.id !== projectId) fail(reason);
      } catch (error) {
        if (error?.code !== "ENOENT") throw error;
        hasProjectFile = false;
        project = { id: projectId, settings: {}, permissionGrants: { v2Migrated: true } };
      }
    } else {
      project = await json(projectPath);
      if (project?.id !== projectId) fail(reason);
    }
    const nativePaths = new Set();
    if (isUuidProject) {
      reason = "Native Antigravity project folders are missing, invalid or ambiguous";
      const folders = await registeredAntigravityFolders(project, { canonical, platform, stat });
      if (!folders.has(cwd)) fail("Native Antigravity conversation workspace is not a project folder");
      if (native.workspacePaths !== undefined) {
        reason = "Native Antigravity workspace list does not match the conversation and project";
        if (!Array.isArray(native.workspacePaths) || native.workspacePaths.length < 2 || native.workspacePaths.length > folders.size) fail(reason);
        for (const workspace of native.workspacePaths) {
          const folder = await canonical(workspace);
          if (!folders.has(folder) || nativePaths.has(folder) || (!nativePaths.size && folder !== cwd)) fail(reason);
          nativePaths.add(folder);
        }
      }
      reason = "Reported Antigravity workspace could not be matched to a project folder";
      for (const workspace of workspaces ?? []) {
        if (!folders.has(await canonical(workspace))) fail(reason);
      }
    } else {
      if (native.workspacePaths !== undefined) fail("Native Antigravity CLI workspace list must contain a single workspace");
      reason = "Reported Antigravity workspace could not be matched to the CLI workspace";
      for (const workspace of workspaces ?? []) {
        if ((await canonical(workspace)) !== cwd) fail(reason);
      }
    }
    reason = "Native Antigravity project permissions could not be verified";
    const normalizedProject = {
      ...project,
      settings: project.settings ?? {},
      permissionGrants: project.permissionGrants ?? { v2Migrated: true },
    };
    const policy = hostSurface === "desktop"
      ? permissions(global, normalizedProject)
      : cliPermissions(beforeCliCommandLine, cliSettings, global, normalizedProject, { platform, paths });
    const after = await readAncestry({ parentPid, platform });
    if (!validAncestry(after, parentPid) || hash(before.slice(0, hostIndex + 1)) !== hash(after.slice(0, hostIndex + 1))) fail("Native Antigravity host changed during verification");
    const assertStillAbsent = async (targetPath) => {
      let exists = true;
      try { await json(targetPath); }
      catch (error) {
        if (error?.code !== "ENOENT") throw error;
        exists = false;
      }
      if (exists) fail("Native Antigravity permissions changed during verification");
    };
    if (hasGlobalFile) {
      if (hash(global) !== hash(await json(globalPath))) fail("Native Antigravity permissions changed during verification");
    } else {
      await assertStillAbsent(globalPath);
    }
    if (hostSurface === "cli") {
      if (hasCliSettingsFile) {
        if (hash(cliSettings) !== hash(await json(cliSettingsPath))) fail("Native Antigravity permissions changed during verification");
      } else {
        await assertStillAbsent(cliSettingsPath);
      }
      if ((await cliCommand({ pid: before[hostIndex].pid, platform })) !== beforeCliCommandLine) {
        fail("Native Antigravity CLI command line changed during verification");
      }
    }
    if (hasProjectFile) {
      if (hash(project) !== hash(await json(projectPath))) fail("Native Antigravity permissions changed during verification");
    } else {
      await assertStillAbsent(projectPath);
    }
    return {
      status: "verified", provider: "antigravity", id: conversationId, conversationId, cwd, projectId, surface: hostSurface,
      mode: policy.mode, permissionFingerprint: policy.fingerprint,
      ...(nativePaths.size ? { workspaceFingerprint: hash([...nativePaths]) } : {}),
    };
  } catch (error) {
    return { status: "unverified", provider: "antigravity", reason: error instanceof ContextError ? error.message : reason };
  }
}
