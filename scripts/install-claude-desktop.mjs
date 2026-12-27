#!/usr/bin/env node
import { lstatWithDeviceSync, storagePath } from "../src/file-identity.mjs";
import { bridgeServerName, setBridgeRegistration } from "../src/claude-code-registration.mjs";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";

import { IS_WINDOWS, PLATFORM_LABEL, homeDir, resolveCodexBin } from "../src/platform.mjs";
import { activeClaudeDesktopConfigPath } from "../src/desktop-account-context.mjs";
import { readRegularConfigFile } from "../src/project-policy.mjs";
import { desktopTasksConfigured } from "../src/native-relay.mjs";
import { exitForVersionRequest } from "../src/cli-version.mjs";
import { createReleaseSnapshot, snapshotRoot } from "../src/release-snapshot.mjs";
import { enableCodexFullAccess, fullAccessEnabled } from "../src/codex-full-access.mjs";
import { bridgeEntrypointConflict, isBridgeSource, isNodeLauncher, stableInstallPath, stableNodeBin } from "../src/install-paths.mjs";
import { replaceFileSync } from "../src/file-replace.mjs";
import { supervisorCommand, supervisorNode } from "../src/supervisor-command.mjs";

exitForVersionRequest(import.meta.url);

const root = stableInstallPath(path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."));
const configOverride = process.env.CLAUDE_DESKTOP_CONFIG ?? activeClaudeDesktopConfigPath();
const cfgPath = storagePath(path.resolve(configOverride), path.isAbsolute(configOverride) ? undefined : process.cwd());
const entryOption = process.argv.indexOf("--entry-name");
const requestedEntryName = entryOption < 0 ? undefined : process.argv[entryOption + 1];
if (entryOption >= 0 && !["codex-bridge", "codex-bridge-desktop"].includes(requestedEntryName)) throw new Error("--entry-name must be codex-bridge or codex-bridge-desktop");
const quiet = process.argv.includes("--quiet");
const setup = process.argv.includes("--setup");
const log = (...values) => { if (!quiet) console.log(...values); };
const reset = process.argv.includes("--reset");
const forceDesktopTasks = process.argv.includes("--desktop-tasks");
const fullAccess = process.argv.includes("--full-access") || !setup && requestedEntryName === undefined && fullAccessEnabled();

/**
 * This bridge is intentionally the local hand-off point between Claude and
 * Codex. A thread can have been opened from any checkout on this machine (or
 * report a checkout from another machine), so a machine-specific install path
 * is the wrong default: it starts successfully and then refuses the useful
 * thread. The bridge still resolves/remaps the reported cwd and requires a
 * usable directory before it acts.
 */
const defaultRoots = "*";

const nodeBin = process.env.NODE_EXE ?? stableNodeBin();
const codexBin = resolveCodexBin(process.env.CODEX_EXE);

if (!fs.existsSync(nodeBin)) throw new Error(`node executable not found: ${nodeBin}`);
if (!path.isAbsolute(codexBin) || !fs.existsSync(codexBin)) {
  throw new Error(
    `codex binary not found (resolved to "${codexBin}"). Set CODEX_EXE to the absolute path of the codex CLI.`,
  );
}

fs.mkdirSync(path.dirname(cfgPath), { recursive: true });

function readConfig() {
  let descriptor, before;
  try {
    before = lstatWithDeviceSync(cfgPath, { bigint: true });
    if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1n || before.size > 4n * 1024n * 1024n) throw new Error("Unsafe Desktop configuration file");
    descriptor = fs.openSync(cfgPath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    const opened = fs.fstatSync(descriptor, { bigint: true });
    const fields = ["dev", "ino", "size", "mtimeNs", "ctimeNs"];
    const matches = (left, right) => fields.every(field => left[field] === right[field]);
    if (!opened.isFile() || opened.nlink !== 1n || !matches(before, opened)) throw new Error("Desktop configuration changed during access");
    const data = Buffer.alloc(Number(opened.size));
    let offset = 0;
    while (offset < data.length) {
      const count = fs.readSync(descriptor, data, offset, data.length - offset, offset);
      if (!count) throw new Error("Desktop configuration changed during access");
      offset += count;
    }
    const after = fs.fstatSync(descriptor, { bigint: true });
    const current = lstatWithDeviceSync(cfgPath, { bigint: true });
    if (!current.isFile() || current.isSymbolicLink() || current.nlink !== 1n || !matches(opened, after) || !matches(after, current)) throw new Error("Desktop configuration changed during access");
    return { data, version: fields.map(field => current[field]) };
  } catch (error) {
    if (error.code === "ENOENT" && !before) return null;
    if (error.code === "ENOENT" || error.code === "ESTALE") throw new Error("Desktop configuration changed during access", { cause: error });
    throw error;
  } finally {
    if (descriptor !== undefined) fs.closeSync(descriptor);
  }
}

const original = readConfig();
const parseConfig = (data) => {
  const text = data.toString("utf8").replace(/^\uFEFF/, "");
  if (!text.trim()) return {};
  try { return JSON.parse(text); }
  catch (cause) { throw new Error(`Invalid JSON in ${cfgPath}`, { cause }); }
};
const cfg = original ? parseConfig(original.data) : {};
if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) throw new Error("Desktop configuration must be a JSON object");
if (cfg.mcpServers !== undefined && (!cfg.mcpServers || typeof cfg.mcpServers !== "object" || Array.isArray(cfg.mcpServers))) throw new Error("Desktop mcpServers must be a JSON object");
if (setup && cfg.preferences !== undefined && (!cfg.preferences || typeof cfg.preferences !== "object" || Array.isArray(cfg.preferences))) throw new Error("Desktop preferences must be a JSON object");
cfg.mcpServers = cfg.mcpServers ?? {};

/**
 * Re-running the installer used to assign a whole new entry over the old one,
 * which silently deleted every setting the installer does not itself write -
 * CODEX_BRIDGE_ALLOWED_THREADS and a hand-added CODEX_BRIDGE_THREAD_POLICY
 * among them - and reset CODEX_BRIDGE_ALLOWED_ROOTS back to the install
 * directory. Upgrading is the moment people re-run this, so the command they
 * reach for to keep the bridge current was the command that broke it.
 *
 * Existing values are now the fallback rather than the casualty. Precedence,
 * highest first: an environment variable passed to this run, what the config
 * already says, then the default. `--reset` drops the middle one for the rare
 * case of wanting the defaults back.
 */
const KNOWN_ENTRY_NAMES = new Set(["codex-bridge", "codex-bridge-desktop"]);
const sourceDirectories = new Set([path.join(root, "src"), path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "src")]);
const runsThisBridge = (entry) => {
  const script = entry?.args?.[0];
  if (typeof script !== "string" || !sourceDirectories.has(path.dirname(path.resolve(script)))) return false;
  const name = path.basename(script);
  return name === "index.mjs" || name === "mcp-supervisor.mjs" && entry.args[1] === "index.mjs";
};
const bridgeEntries = Object.keys(cfg.mcpServers).filter((name) => KNOWN_ENTRY_NAMES.has(name) || runsThisBridge(cfg.mcpServers[name]));
if (bridgeEntries.length > 1 || requestedEntryName && bridgeEntries.some((name) => name !== requestedEntryName)) {
  throw new Error(`Claude Desktop already has several bridge entries (${bridgeEntries.join(", ")}); remove all but one and re-run. No configuration was changed.`);
}
const entryName = bridgeServerName(requestedEntryName ?? bridgeEntries[0] ?? "codex-bridge");
if ((requestedEntryName || setup) && cfg.mcpServers[entryName] !== undefined) {
  const existing = cfg.mcpServers[entryName];
  const script = existing?.args?.[0];
  const ownedSource = isBridgeSource(script, sourceDirectories, ["index.mjs"]);
  const supervised = supervisorNode(existing, "index.mjs", { allowMissing: true });
  const direct = Array.isArray(existing?.args) && existing.args.length === 1 && typeof script === "string" && ["index.mjs", "codex-bridge-launcher.mjs"].includes(path.basename(script));
  if (!existing || typeof existing !== "object" || Array.isArray(existing) || !ownedSource || !(supervised || direct && isNodeLauncher(existing.command))
      || existing.type !== undefined && existing.type !== "stdio" || ["url", "httpUrl", "serverUrl"].some((key) => existing[key] !== undefined)) {
    throw bridgeEntrypointConflict(`Desktop ${entryName}`, nodeBin, [path.join(root, "src", "mcp-supervisor.mjs"), "index.mjs"]);
  }
  if (existing.env !== undefined && (!existing.env || typeof existing.env !== "object" || Array.isArray(existing.env)
      || Object.values(existing.env).some((value) => typeof value !== "string"))) throw new Error(`Desktop ${entryName} environment must contain string values`);
}
if (fullAccess) enableCodexFullAccess();

const previousEntry = (reset ? {} : cfg.mcpServers[entryName]) ?? {};
const previousEnv = previousEntry.env ?? {};
const settled = (name, fallback) => process.env[name] ?? previousEnv[name] ?? fallback;
const desktopMode = forceDesktopTasks ? "1" : settled("CODEX_BRIDGE_DESKTOP_TASKS", requestedEntryName === "codex-bridge-desktop" ? "0" : undefined);
const desktopEnabled = desktopMode === undefined ? desktopTasksConfigured() : desktopMode === "1";

const kept = Object.keys(previousEnv).filter(
  (name) => process.env[name] === undefined && name !== "CODEX_BIN" &&
    !(setup && name === "CODEX_BRIDGE_OPEN_IN_APP") &&
    !(forceDesktopTasks && name === "CODEX_BRIDGE_DESKTOP_TASKS") &&
    !(desktopEnabled && name === "CODEX_BRIDGE_AUTOSTART"),
);

setBridgeRegistration(cfg, entryName, {
  ...previousEntry,
  ...supervisorCommand({ root, entry: "index.mjs", node: nodeBin, registration: previousEntry }),
  env: {
    /**
     * Keys this installer knows nothing about survive too - a setting added by
     * a later version, or by hand, is not this script's to throw away.
     */
    ...previousEnv,
    /**
     * These three are the point of re-running: they name where the code and
     * the codex binary actually live now, so they are resolved fresh rather
     * than inherited.
     */
    CODEX_BIN: codexBin,
    CODEX_APP_SERVER_URL: settled("CODEX_APP_SERVER_URL", "ws://127.0.0.1:8791"),
    CODEX_BRIDGE_ALLOWED_ROOTS: settled("CODEX_BRIDGE_ALLOWED_ROOTS", defaultRoots),
    CODEX_BRIDGE_APPROVAL: settled("CODEX_BRIDGE_APPROVAL", "deny"),
    CODEX_BRIDGE_AUTO_APPROVE_ACK: settled("CODEX_BRIDGE_AUTO_APPROVE_ACK", "0"),
    CODEX_BRIDGE_APPROVAL_POLICY: fullAccess ? "never" : settled("CODEX_BRIDGE_APPROVAL_POLICY", "on-request"),
    CODEX_BRIDGE_ENFORCE_FULL_ACCESS: fullAccess ? "1" : settled("CODEX_BRIDGE_ENFORCE_FULL_ACCESS", "0"),
    /**
     * Written out even at its default so it is visible in the file. Left
     * implicit, the one setting that decides whether the bridge can reach a
     * thread a human opened is a variable you have to already know exists -
     * and the symptom when you do not, every thread answering NOT AUTHORIZED,
     * points nowhere near it.
     */
    CODEX_BRIDGE_THREAD_POLICY: settled("CODEX_BRIDGE_THREAD_POLICY", "roots"),
    CODEX_BRIDGE_SANDBOX: fullAccess ? "danger-full-access" : settled("CODEX_BRIDGE_SANDBOX", "workspace-write"),
    CODEX_BRIDGE_OPEN_IN_APP: setup ? "0" : settled("CODEX_BRIDGE_OPEN_IN_APP", "0"),
    CODEX_BRIDGE_RELEASE_AFTER_TURN: settled("CODEX_BRIDGE_RELEASE_AFTER_TURN", IS_WINDOWS ? "1" : "0"),
    ...(desktopMode !== undefined ? { CODEX_BRIDGE_DESKTOP_TASKS: desktopMode } : {}),
    CODEX_BRIDGE_AUTOSTART: desktopEnabled ? "0" : settled("CODEX_BRIDGE_AUTOSTART", "1"),
    ...(process.env.CODEX_BRIDGE_ALLOWED_THREADS !== undefined
      ? { CODEX_BRIDGE_ALLOWED_THREADS: process.env.CODEX_BRIDGE_ALLOWED_THREADS }
      : {}),
    ...(process.env.CODEX_BRIDGE_PATH_MAP !== undefined
      ? { CODEX_BRIDGE_PATH_MAP: process.env.CODEX_BRIDGE_PATH_MAP }
      : {}),
    ...(process.env.CODEX_BRIDGE_MODEL ? { CODEX_BRIDGE_MODEL: process.env.CODEX_BRIDGE_MODEL } : {}),
    ...(process.env.CODEX_BRIDGE_EFFORT ? { CODEX_BRIDGE_EFFORT: process.env.CODEX_BRIDGE_EFFORT } : {}),
    ...(process.env.CLAUDE_DESKTOP_USER_DATA !== undefined
      ? { CLAUDE_DESKTOP_USER_DATA: process.env.CLAUDE_DESKTOP_USER_DATA }
      : {}),
  },
});
if (setup) cfg.preferences = { ...cfg.preferences, menuBarEnabled: true };

createReleaseSnapshot(root, { cache: snapshotRoot({ ...process.env, ...cfg.mcpServers[entryName].env }) });

const changed = original === null || JSON.stringify(parseConfig(original.data)) !== JSON.stringify(cfg);
function configSibling(suffix) {
  const directory = path.resolve(path.dirname(cfgPath));
  const file = path.resolve(directory, `${path.basename(cfgPath)}.${suffix}`);
  const relative = path.relative(directory, file);
  if (path.isAbsolute(relative) || relative === ".." || relative.startsWith(`..${path.sep}`) || path.dirname(file) !== directory) throw new Error("Unsafe Desktop configuration sibling path");
  return file;
}

if (changed) {
  const backup = configSibling(`bak-${new Date().toISOString().slice(0, 10)}-codexbridge-${randomUUID()}`);
  if (original) {
    fs.writeFileSync(backup, original.data, { flag: "wx", mode: 0o600 });
  }
  const temporary = configSibling(`${randomUUID()}.tmp`);
  try {
    fs.writeFileSync(temporary, `${JSON.stringify(cfg, null, 2)}\n`, { flag: "wx", mode: 0o600 });
    const current = readConfig();
    if (original === null ? current !== null : current === null || !original.data.equals(current.data) || original.version.some((value, index) => value !== current.version[index])) {
      throw new Error("Desktop configuration changed during installation; retry after the other writer finishes");
    }
    replaceFileSync(temporary, cfgPath);
  } finally {
    try { fs.unlinkSync(temporary); }
    catch (error) { if (error.code !== "ENOENT") throw error; }
  }
}
const saved = readConfig();
if (saved === null || JSON.stringify(parseConfig(saved.data)) !== JSON.stringify(cfg)) throw new Error("Desktop configuration readback did not match the saved registration");

log(`platform: ${PLATFORM_LABEL}`);
log(`${changed ? "updated" : "unchanged"} ${cfgPath} (entry ${entryName})`);
log(JSON.stringify(cfg.mcpServers[entryName], null, 2));
log(`Desktop tasks: ${desktopEnabled ? "enabled" : "disabled"} (${desktopMode === undefined ? "automatic relay configuration" : forceDesktopTasks ? "--desktop-tasks" : "explicit environment setting"}).`);

if (reset) {
  log("\n--reset: existing values were discarded in favour of the defaults.");
} else if (kept.length) {
  log(`\nkept from the existing entry: ${kept.join(", ")}`);
  log("Pass the variable to override one, or --reset to drop them all.");
}

const writtenRoots = cfg.mcpServers[entryName].env.CODEX_BRIDGE_ALLOWED_ROOTS;
if (writtenRoots.split(path.delimiter).some((entry) => entry.split(path.sep).includes("node_modules"))) {
  log(
    "\nWARNING: CODEX_BRIDGE_ALLOWED_ROOTS points inside an install directory, which is not a workspace.\n" +
      "The bridge will start but refuse every thread. Re-run with the projects you actually work in:\n" +
      `  CODEX_BRIDGE_ALLOWED_ROOTS="${["<project-a>", "<project-b>"].join(path.delimiter)}" codex-mcp-bridge-install`,
  );
}

if (cfg.mcpServers[entryName].env.CODEX_BRIDGE_THREAD_POLICY === "owned") {
  log(
    "\nNOTE: thread policy is `owned` - this bridge may only act on threads it created itself.\n" +
      "A thread you open in the Codex app or the VS Code extension will answer NOT AUTHORIZED,\n" +
      "because its id is assigned as it opens and cannot be allowlisted in advance. To let the\n" +
      "bridge reach any thread working inside CODEX_BRIDGE_ALLOWED_ROOTS, re-run with:\n" +
      "  CODEX_BRIDGE_THREAD_POLICY=roots codex-mcp-bridge-install",
  );
}

if (entryName === "codex-bridge") {
  const codeConfig = path.join(process.env.CLAUDE_CONFIG_DIR || homeDir(), ".claude.json");
  let codeEntry;
  try { codeEntry = JSON.parse(readRegularConfigFile(codeConfig, { missing: true, maxBytes: 8 * 1024 * 1024 }) ?? "{}").mcpServers?.["codex-bridge"]; } catch {}
  if (codeEntry) {
    log(
      `\nWARNING: ${codeConfig} also registers codex-bridge for Claude Code. A Desktop entry with the same name can\n` +
        "shadow it inside Code sessions and hide the calling task. Rename this Desktop entry, for example to\n" +
        "codex-bridge-desktop; later installer runs update the renamed entry in place.",
    );
  }
}

log(`\nConfiguration saved for ${entryName}. Running MCP processes were not restarted and may still hold earlier settings.`);
log("An existing compatible supervisor reloads installed source when the worker is safely idle. codex_bridge_status reports the loaded process; a separate diagnostic process cannot verify it.");
if (desktopEnabled) log("Native delivery requires a loaded Desktop-owned relay. This installer does not start apps or open conversations, and saved configuration does not prove live readiness.");
if (quiet) console.log(JSON.stringify({ action: "install", entry: entryName, configured: true, liveVerified: false, changed, restartRequired: changed, desktopTasks: desktopEnabled,
  ...(setup ? { backgroundPreference: { setting: "preferences.menuBarEnabled", status: "configured", liveVerified: false } } : {}) }));
