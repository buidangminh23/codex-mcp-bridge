#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { installBackgroundRelay } from "./install-background-relay.mjs";
import { readRelayConfiguration } from "../src/background-relay-config.mjs";
import { readRelayServiceRuntime, RELAY_SERVICE_OWNER } from "../src/background-relay-service.mjs";
import { assertPrivateRelayFile } from "../src/background-relay-storage.mjs";
import { isBridgePackage, isMainModule, npmCliCandidates } from "../src/install-paths.mjs";
import { readRegularConfigFile } from "../src/project-policy.mjs";
import { exitForVersionRequest } from "../src/cli-version.mjs";
import { bridgeDiagnostic, withBridgeDiagnostic } from "../src/recipient-preflight.mjs";
import { awaitBridgeRuntimes, discoverBridgeInstalls, installPrefix, probeAntigravitySidecar, probeNativeRelay } from "../src/bridge-installs.mjs";
import { newerVersion } from "../src/current-install.mjs";
import { repairClaudeDataPin } from "../src/claude-data-pin.mjs";
import { SETUP_INSPECTION, setupFailureSummary } from "../src/setup.mjs";
import { acquireUpdateLock } from "../src/update-lock.mjs";

const GITHUB_PACKAGE = "@buidangminh23/codex-mcp-bridge";
const GITHUB_REGISTRY = "--@buidangminh23:registry=https://npm.pkg.github.com";
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MANAGED_ENV = new Set(["HOME", "PATH", "CODEX_HOME", "CLAUDE_CONFIG_DIR", "XDG_CONFIG_HOME"]);
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

function failure(code, message, phase, cause) {
  return Object.assign(new Error(message), { code, phase, deliveryState: "not_applicable", ...(cause ? { cause } : {}) });
}

function readBridgePackage(root, { missing = false, expectedName } = {}) {
  const raw = readRegularConfigFile(path.join(root, "package.json"), { missing, maxBytes: 128 * 1024 });
  if (raw === null) return null;
  let value;
  try { value = JSON.parse(raw); } catch {}
  if (!isBridgePackage(value?.name) || expectedName !== undefined && value.name !== expectedName
      || typeof value.version !== "string" || value.version.length > 96 || !/^\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.+-]+)?$/.test(value.version)) {
    throw failure("UPDATE_PACKAGE_INVALID", "The bridge package identity or version could not be verified.", "preflight");
  }
  return { name: value.name, version: value.version };
}

export function resolveUpdateNpm(env = process.env) {
  for (const candidate of npmCliCandidates(env)) {
    try {
      const resolved = fs.realpathSync.native(candidate);
      if (!/^(?:npm-cli|npm)\.js$/.test(path.basename(resolved)) || !fs.statSync(resolved).isFile()) continue;
      const metadata = JSON.parse(readRegularConfigFile(path.resolve(path.dirname(resolved), "..", "package.json"), { maxBytes: 128 * 1024 }));
      if (metadata.name === "npm") return resolved;
    } catch {}
  }
  throw failure("UPDATE_NPM_NOT_FOUND", "A supported npm CLI could not be located. Run this updater through npm exec.", "preflight");
}

const SETUP_PROGRESS = /^setup-progress: ([^\u0000-\u001f\u007f]{1,120})$/;

function execute(command, args, { onStderrLine, ...options }) {
  return new Promise(resolve => {
    const child = execFile(command, args, options, (error, stdout, stderr) => resolve({ status: error ? 1 : 0, error, stdout, stderr }));
    if (!onStderrLine || !child.stderr) return;
    let pending = "";
    child.stderr.on("data", chunk => {
      const lines = (pending + chunk).split(/\r?\n/);
      pending = lines.pop();
      for (const line of lines) onStderrLine(line);
    });
  });
}

function realDirectory(directory) {
  try { return fs.realpathSync.native(directory); } catch { return directory; }
}

function inside(directory, root) {
  const relative = path.relative(root, directory);
  return relative === "" || relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function neutralDirectory(roots, env) {
  for (const candidate of [os.tmpdir(), env.USERPROFILE, env.HOME, os.homedir()]) {
    try {
      if (typeof candidate !== "string" || !path.isAbsolute(candidate)) continue;
      const directory = fs.realpathSync.native(candidate);
      if (fs.statSync(directory).isDirectory() && roots.every(root => !inside(directory, root))) return directory;
    } catch {}
  }
  throw failure("UPDATE_DIRECTORY_UNAVAILABLE", "No working directory outside the package installation is available.", "preflight");
}

function handedFailure(stdout, phase) {
  let diagnostic, pending;
  try { ({ diagnostic, pending } = JSON.parse(String(stdout ?? ""))); } catch { return null; }
  if (typeof diagnostic?.code !== "string" || !/^UPDATE_[A-Z_]+$/.test(diagnostic.code) || typeof diagnostic.reason !== "string" || !diagnostic.reason) return null;
  const causes = (Array.isArray(diagnostic.causeCodes) ? diagnostic.causeCodes : []).filter(code => typeof code === "string" && /^[A-Z][A-Z0-9_]{0,79}$/.test(code));
  const handed = failure(diagnostic.code, diagnostic.reason, phase, causes[0] ? Object.assign(new Error("The handed-over updater reported a failure."), { code: causes[0] }) : undefined);
  return pending === true ? Object.assign(handed, { pending: true }) : handed;
}

function childFailure(result, phase, setupCommand, retry) {
  if (setupCommand === "handoff") {
    const handed = handedFailure(result?.stdout, phase);
    if (handed) return handed;
  }
  const match = /npm\s+(?:ERR!|error)\s+code\s+([A-Z][A-Z0-9_]{0,79}|\d{1,10})\b/.exec(String(result?.stderr ?? ""));
  const signal = result?.error?.signal ?? result?.signal;
  const value = match?.[1] ?? result?.error?.code ?? (signal ? null : result?.status ?? result?.exitCode);
  const timedOut = value === "ETIMEDOUT" || result?.error?.killed === true && signal === "SIGTERM";
  const code = timedOut ? "ETIMEDOUT" : /^\d{1,10}$/.test(String(value)) ? `EXIT_${value}`
    : /^[A-Z][A-Z0-9_]{0,79}$/.test(value ?? "") ? value
    : /^SIG[A-Z0-9]{1,20}$/.test(signal ?? "") ? `SIGNAL_${signal}` : null;
  const cause = code ? Object.assign(new Error("The child command reported a failure."), { code }) : undefined;
  const permissionDenied = phase === "installation" && ["EPERM", "EACCES"].includes(code);
  const setupCheck = setupCommand === true;
  const setupSummary = setupCheck && phase === "verification" && !signal && !timedOut ? setupFailureSummary(result?.stdout) : null;
  return failure(permissionDenied ? "UPDATE_INSTALL_PERMISSION" : code === "EBUSY" ? "UPDATE_PACKAGE_BUSY" : timedOut ? "UPDATE_COMMAND_TIMEOUT" : phase === "verification" ? "UPDATE_SETUP_INCOMPLETE" : "UPDATE_NPM_FAILED",
    permissionDenied ? "npm could not write to the installation directory. Run codex-bridge-update --user to install and configure the bridge in your user account without administrator rights. Existing work and receipts were preserved."
      : timedOut ? `The update command exceeded its deadline. ${retry}`
      : code === "EBUSY" ? `The installed package is still held open by another process. No process was stopped. ${retry}`
      : setupSummary ? `The global bridge settings are incomplete. ${setupSummary} ${retry}`
      : `The ${phase === "verification" ? "installed setup verification" : "npm command"} did not complete. ${setupCheck ? `${SETUP_INSPECTION} ` : ""}${retry}`, phase, cause);
}

function serviceQuiescent(config) {
  for (const name of ["service.lock", "service-status.json"]) {
    const file = path.join(config.paths.root, name);
    if (!assertPrivateRelayFile(file, { missing: true })) continue;
    let state;
    try { state = JSON.parse(readRegularConfigFile(file, { maxBytes: 64 * 1024 })); } catch { return false; }
    if (state?.schemaVersion !== 1 || state.owner !== RELAY_SERVICE_OWNER || !Number.isSafeInteger(state.pid) || state.pid < 1) return false;
    if (state.status === "running" && (!Number.isSafeInteger(state.daemonPid) || state.daemonPid < 1)) return false;
    for (const pid of [state.pid, state.daemonPid].filter(Number.isSafeInteger)) {
      try { process.kill(pid, 0); return false; }
      catch (error) { if (error.code !== "ESRCH") return false; }
    }
  }
  return true;
}

export async function runUpdate({ args = [], env = process.env, platform = process.platform, root = ROOT, run = execute,
  installService = installBackgroundRelay, readConfig = readRelayConfiguration, readRuntime = readRelayServiceRuntime,
  quiescent = serviceQuiescent, now = Date.now, sleep = pause, waitMs = 120000, onProgress = () => {},
  followLatest = false, discoverInstalls = null, verifyRuntimes = null, verifyRelay = null, verifySidecar = null } = {}) {
  if (args.some(arg => !["--help", "--json", "--user"].includes(arg))) throw failure("UPDATE_ARGUMENT_INVALID", "Usage: codex-bridge-update [--user] [--json] [--help]", "preflight");
  if (args.includes("--help")) return { help: "Usage: codex-bridge-update [--user] [--json]\nSafely update the global bridge to the latest published version, bring other installations and running processes to it, and test the relay. --user selects the per-user npm prefix (Windows: AppData/Roaming/npm; macOS/Linux: ~/.local) without administrator rights. Legacy Windows relays migrate when existing work finishes; pending migrations can be retried with the same command." };
  if (env.CODEX_BRIDGE_SKIP_SETUP === "1") throw failure("UPDATE_SETUP_DISABLED", "CODEX_BRIDGE_SKIP_SETUP=1 disables managed setup. Remove that explicit opt-out before requesting this complete update.", "preflight");
  if (!Number.isSafeInteger(waitMs) || waitMs < 1 || waitMs > 600000) throw failure("UPDATE_ARGUMENT_INVALID", "The update readiness deadline is invalid.", "preflight");
  root = fs.realpathSync.native(root);
  const { name, version } = readBridgePackage(root);
  const packageVersion = (target, missing = false) => readBridgePackage(target, { expectedName: name, missing })?.version ?? null;
  const github = name === GITHUB_PACKAGE;
  const registry = github ? [GITHUB_REGISTRY] : [];
  const retry = "Run the same codex-bridge-update command again after inspecting this report. Existing work and receipts were preserved. "
    + (github ? `If that command is missing, reinstall ${name} from GitHub Packages.` : `If that command is missing, run npx -y ${name}@latest instead.`);
  const npm = resolveUpdateNpm(env);
  const userPrefix = args.includes("--user") ? platform === "win32"
    ? path.join(env.APPDATA || path.join(env.USERPROFILE || os.homedir(), "AppData", "Roaming"), "npm")
    : path.join(env.HOME || os.homedir(), ".local") : null;
  if (userPrefix && (!path.isAbsolute(userPrefix) || /[\u0000-\u001f\u007f]/.test(userPrefix))) {
    throw failure("UPDATE_GLOBAL_ROOT_INVALID", "The per-user installation directory is invalid.", "preflight");
  }
  const prefixArgs = userPrefix ? ["--prefix", userPrefix] : [];
  let cwd = neutralDirectory([root], env);
  let childEnv = Object.fromEntries(Object.entries(env).filter(([name]) => !/^AGENT_RELAY_(?!DIRECTORY$)/i.test(name)));
  const command = async (arguments_, phase, timeout = 600000, environment = childEnv, setupCommand = false, onStderrLine) => {
    let result;
    try {
      result = await run(process.execPath, arguments_, { env: environment, cwd, encoding: "utf8", windowsHide: true,
        shell: false, timeout, maxBuffer: 8 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"], ...(onStderrLine ? { onStderrLine } : {}) });
    } catch (error) { throw childFailure({ error, stdout: error.stdout, stderr: error.stderr }, phase, setupCommand, retry); }
    if (result?.error || (result?.status ?? result?.exitCode ?? 0) !== 0) throw childFailure(result, phase, setupCommand, retry);
    return String(result?.stdout ?? "");
  };
  const modules = (await command([npm, "root", "--global", ...prefixArgs], "preflight", 30000)).trim();
  if (!path.isAbsolute(modules) || /[\u0000-\u001f\u007f]/.test(modules)) throw failure("UPDATE_GLOBAL_ROOT_INVALID", "npm returned an invalid global installation directory.", "preflight");
  const prefix = (await command([npm, "prefix", "--global", ...prefixArgs], "preflight", 30000)).trim();
  if (!path.isAbsolute(prefix) || /[\u0000-\u001f\u007f]/.test(prefix) || userPrefix && path.relative(userPrefix, prefix) !== ""
      || path.relative(modules, path.join(prefix, ...(platform === "win32" ? [] : ["lib"]), "node_modules")) !== "") {
    throw failure("UPDATE_GLOBAL_ROOT_INVALID", "npm returned inconsistent global prefix and installation directories.", "preflight");
  }
  const install = (target, release) => command([npm, "install", "--global", "--prefix", target, ...registry, `${name}@${release}`, "--ignore-scripts"],
    "installation", 600000, { ...childEnv, CODEX_BRIDGE_SKIP_SETUP: "1" });
  const globalRoot = path.join(modules, name);
  const verifyGlobal = expected => {
    if (packageVersion(globalRoot) !== expected) throw failure("UPDATE_VERSION_MISMATCH", "The global package version does not match the expected version. Rerun the same update command.", "verification");
  };
  cwd = neutralDirectory([root, globalRoot], env);
  const previousVersion = packageVersion(globalRoot, true);
  const installedNewer = Boolean(previousVersion && newerVersion(previousVersion, version));
  const canHandOver = followLatest && env.CODEX_BRIDGE_UPDATE_HANDOFF !== "1";
  if (installedNewer && !canHandOver) throw failure("UPDATE_DOWNGRADE_REFUSED", "The global bridge is newer than this updater. Run the update command with the latest published package.", "preflight");
  if (canHandOver) {
    const handOver = async expected => {
      verifyGlobal(expected);
      const handoff = [path.join(globalRoot, "scripts", "update.mjs"), ...args.filter(arg => arg !== "--json"), "--json"];
      const output = await command(handoff, "verification", 1200000, { ...childEnv, CODEX_BRIDGE_UPDATE_HANDOFF: "1" }, "handoff", line => { if (line) onProgress(line); });
      let handed;
      try { handed = JSON.parse(output); } catch {}
      if (handed?.updated !== true) throw failure("UPDATE_SETUP_INCOMPLETE", `The latest bridge updater did not return a verifiable result. ${retry}`, "verification");
      return handed;
    };
    let latest = null;
    try { latest = (await command([npm, "view", `${name}@latest`, "version", ...registry], "preflight", 60000)).trim(); }
    catch { onProgress(`npm could not report the latest bridge; continuing with ${installedNewer ? previousVersion : version}.`); }
    const newest = installedNewer ? previousVersion : version;
    if (latest && /^\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.+-]+)?$/.test(latest) && newerVersion(latest, newest)) {
      onProgress(`Bridge ${latest} is available and this updater is ${version}. Installing it and handing over.`);
      await install(prefix, latest);
      return handOver(latest);
    }
    if (installedNewer) {
      onProgress(`Bridge ${previousVersion} is already installed and this updater is ${version}. Handing over.`);
      return handOver(previousVersion);
    }
  }
  const config = readConfig({ env: childEnv, platform, missing: true });
  let runtime;
  if (config) {
    runtime = readRuntime(config.paths.root, { root: globalRoot, nodeExecutable: process.execPath, allowMissingFiles: true });
    if (runtime.packageVersion && newerVersion(runtime.packageVersion, version)) throw failure("UPDATE_DOWNGRADE_REFUSED", "The owned relay runtime is newer than this updater. Run the update command with the latest published package.", "preflight");
    if (runtime.environment !== undefined) childEnv = { ...Object.fromEntries(Object.entries(childEnv).filter(([name]) => !MANAGED_ENV.has(name.toUpperCase()))), ...runtime.environment };
    childEnv.AGENT_RELAY_DIRECTORY = config.paths.root;
  }
  const awaitService = async (target, mutate, phase, expectedVersion = version) => {
    const deadline = now() + waitMs;
    let check = !mutate;
    for (;;) {
      const service = await installService({ env: childEnv, platform, root: target, check, pollAttempts: 1 });
      check = true;
      if (service.configured !== true) throw failure("UPDATE_SERVICE_UNVERIFIED", `The owned relay service could not be verified. ${retry}`, phase,
        service.code ? Object.assign(new Error("The service installer reported a failure."), { code: service.code }) : undefined);
      if (service.enabled === false) {
        if (phase === "migration" && !quiescent(config)) throw Object.assign(failure("UPDATE_RELAY_PENDING", `The disabled relay still has an owned process whose release could not be verified. ${retry}`, phase), { pending: true });
        return { enabled: false, ready: false, liveVerified: false };
      }
      if (service.enabled === true && service.liveVerified === true && service.ready === true && service.version === expectedVersion
          && Number.isSafeInteger(service.pid) && service.pid > 0) {
        return { enabled: true, ready: true, liveVerified: true, version: expectedVersion, pid: service.pid,
          ...(service.notice ? { notice: service.notice } : {}) };
      }
      if (now() >= deadline) throw Object.assign(failure("UPDATE_RELAY_PENDING", `The relay is still completing its owned runtime transition. ${retry}`, phase), { pending: true });
      await sleep(Math.min(1000, Math.max(1, deadline - now())));
    }
  };
  let migrated = false;
  const legacy = value => ["1.26.0", "1.26.1"].includes(value);
  if (platform === "win32" && config && (legacy(previousVersion) || legacy(runtime.packageVersion))) {
    if (config.enabled === false) {
      if (!quiescent(config)) throw Object.assign(failure("UPDATE_RELAY_PENDING", `The disabled relay still has an owned process whose release could not be verified. ${retry}`, "migration"), { pending: true });
    } else {
      onProgress("Waiting for the legacy relay to finish existing work and activate the update runtime.");
      const staged = runtime.filesAvailable !== false && runtime.packageVersion && !legacy(runtime.packageVersion) && !newerVersion("1.26.2", runtime.packageVersion);
      const service = await awaitService(staged ? runtime.packageRoot : root, !staged, "migration", staged ? runtime.packageVersion : version);
      migrated = !staged && service.enabled;
    }
  }
  onProgress(`Installing bridge ${version}.`);
  await install(prefix, version);
  verifyGlobal(version);
  const otherInstalls = [];
  for (const other of discoverInstalls && !github ? discoverInstalls({ env: childEnv, platform, exclude: [globalRoot, root] }) : []) {
    const candidate = readBridgePackage(other, { missing: true });
    if (candidate && candidate.name !== name) continue;
    const before = candidate?.version ?? null;
    if (!before || !newerVersion(version, before)) { otherInstalls.push({ root: other, version: before, updated: false }); continue; }
    const otherPrefix = installPrefix(other, platform);
    try {
      const target = fs.existsSync(path.join(otherPrefix, "package.json")) ? null
        : (await command([npm, "root", "--global", "--prefix", otherPrefix], "installation", 30000)).trim();
      if (!target || !path.isAbsolute(target) || path.relative(path.dirname(path.dirname(other)), realDirectory(target)) !== "") {
        otherInstalls.push({ root: other, version: before, updated: false, code: "UPDATE_NOT_GLOBAL" });
        continue;
      }
      onProgress(`Updating the other bridge installation at ${other}.`);
      await install(otherPrefix, version);
      const after = packageVersion(other, true);
      otherInstalls.push({ root: other, version: after, updated: after === version, ...(after === version ? {} : { code: "UPDATE_VERSION_MISMATCH" }) });
    } catch (error) {
      otherInstalls.push({ root: other, version: before, updated: false, code: error.cause?.code ?? error.code });
    }
  }
  onProgress("Applying and verifying managed settings from the installed bridge. Each step can take up to a minute while Codex CLI reads its configuration.");
  if (otherInstalls.length) verifyGlobal(version);
  const setupProgress = line => { const step = SETUP_PROGRESS.exec(line)?.[1]; if (step) onProgress(`  ${step}`); };
  let setup;
  try { setup = JSON.parse(await command([path.join(globalRoot, "scripts", "setup.mjs"), "--json", "--progress"], "verification", 600000, childEnv, true, setupProgress)); }
  catch (error) { if (error?.code) throw error; throw failure("UPDATE_SETUP_INCOMPLETE", `Global setup did not return a verifiable result. ${SETUP_INSPECTION} ${retry}`, "verification"); }
  if (setup?.configured !== true) throw failure("UPDATE_SETUP_INCOMPLETE", `The global bridge settings are incomplete. ${setupFailureSummary(setup) ?? SETUP_INSPECTION} ${retry}`, "verification");
  onProgress("Verifying the owned relay runtime.");
  const service = await awaitService(globalRoot, false, "verification");
  if (verifyRuntimes) onProgress("Waiting for running bridge processes to load the new version.");
  const runtimes = verifyRuntimes ? await verifyRuntimes({ version }) : null;
  const sidecar = verifySidecar ? await verifySidecar({ env: childEnv, platform }) : null;
  if (verifyRelay) onProgress("Testing the relay to Codex Desktop.");
  const relay = verifyRelay ? await verifyRelay({ env: childEnv, platform }) : null;
  return { updated: true, configured: true, version, previousVersion, migrated, service, desktopConnectionsVerified: relay?.state === "ready", opensApps: false, opensChats: false,
    ...(discoverInstalls ? { otherInstalls } : {}), ...(runtimes ? { runtimes } : {}), ...(sidecar ? { sidecar } : {}), ...(relay ? { relay } : {}) };
}

const RELAY_SUMMARY = {
  ready: "Relay to Codex Desktop tested and working.",
  not_listening: "Relay to Codex Desktop not tested: Codex Desktop is closed or its relay is not listening yet.",
  not_applicable: "Relay to Codex Desktop does not apply on this platform.",
  account_unverified: "Relay to Codex Desktop not tested: the Claude or Codex account could not be verified.",
  failed: "Relay to Codex Desktop answered with an error.",
};

export function updateSummary(result) {
  const pending = result.runtimes?.pending ?? [];
  const sidecarStale = result.sidecar?.state === "running" && result.sidecar.version !== result.version;
  const sidecarUnverified = result.sidecar?.state === "unverified";
  const sidecarWarning = sidecarStale || sidecarUnverified;
  const stale = (result.otherInstalls ?? []).filter(install => install.version && install.version !== result.version);
  return [`Bridge ${result.version} updated; managed settings verified. Background relay ${result.service.ready ? "ready" : "remains intentionally disabled"}.`,
    ...(result.service.notice ? [result.service.notice] : []),
    ...(result.relay ? [`${RELAY_SUMMARY[result.relay.state] ?? "Relay to Codex Desktop state is unknown."}${result.relay.code ? ` (${result.relay.code})` : ""}`] : ["Desktop connections have not been verified."]),
    ...(result.runtimes?.inspected ? [pending.length
      ? `${pending.length} running bridge process(es) have not loaded ${result.version} yet: ${pending.map(item => `${item.entry} ${item.version ?? "unknown"}`).join(", ")}. They reload when their current work finishes; restart the app that owns them if they do not.`
      : sidecarWarning
        ? `${result.runtimes.current} running bridge worker/daemon process(es) loaded ${result.version}.`
        : `All ${result.runtimes.current} running bridge process(es) loaded ${result.version}.`] : []),
    ...(sidecarStale ? [`Antigravity sidecar is still running ${result.sidecar.version ?? "an older version"} (installed ${result.version}); restart Antigravity to load the new version.`] : []),
    ...(sidecarUnverified ? [`Antigravity sidecar version could not be verified${result.sidecar.code ? ` (${result.sidecar.code})` : ""}; restart Antigravity if it is running to ensure it loads ${result.version}.`] : []),
    ...stale.map(install => `Another installation stays at ${install.version} at ${install.root}${install.code ? ` (${install.code})` : ""}. Running processes follow ${result.version}; update it from an administrator terminal to remove it from this list.`),
    "A conversation opened before this update can keep its old tool list; the tools it already has use the new version.",
  ].join("\n") + "\n";
}

export async function runUpdateCli(args = process.argv.slice(2)) {
  let release = null;
  try {
    const elevated = process.env.SUDO_USER && process.env.SUDO_USER !== "root" && process.getuid?.() === 0;
    if (process.env.CODEX_BRIDGE_UPDATE_HANDOFF !== "1" && !args.includes("--help") && !elevated) {
      release = acquireUpdateLock();
      if (!release) throw failure("UPDATE_IN_PROGRESS", "Another bridge update is running for this user. Nothing was changed. Wait for it to finish, then run codex-bridge-update again if it is still needed.", "preflight");
    }
    process.chdir(neutralDirectory([ROOT], process.env));
    const result = await runUpdate({ args, onProgress: message => process.stderr.write(`${message}\n`), followLatest: true,
      discoverInstalls: discoverBridgeInstalls, verifyRuntimes: awaitBridgeRuntimes, verifySidecar: probeAntigravitySidecar,
      verifyRelay: ({ env, platform }) => probeNativeRelay({ env: repairClaudeDataPin({ env, platform }), platform }) });
    process.stdout.write(result.help ? `${result.help}\n` : args.includes("--json") ? `${JSON.stringify(result, null, 2)}\n` : updateSummary(result));
    if (result.relay?.state === "failed" && process.env.CODEX_BRIDGE_UPDATE_HANDOFF !== "1") process.exitCode = 1;
  } catch (error) {
    const options = { component: "bridge-update", operation: "update", deliveryState: "not_applicable" };
    if (args.includes("--json")) process.stdout.write(JSON.stringify({ updated: false, pending: error.pending === true, diagnostic: bridgeDiagnostic(error, options) }, null, 2) + "\n");
    else process.stderr.write(withBridgeDiagnostic({ isError: true, content: [] }, error, options).content.map(item => item.text ?? "").join("\n") + "\n");
    process.exitCode = 1;
  } finally { release?.(); }
}

if (isMainModule(process.argv[1], import.meta.url)) {
  exitForVersionRequest(import.meta.url);
  await runUpdateCli();
}
