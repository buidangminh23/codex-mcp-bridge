import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { runUpdate, resolveUpdateNpm, updateSummary } from "../scripts/update.mjs";
import { npmCliCandidates } from "../src/install-paths.mjs";
import { readRelayServiceRuntime, RELAY_SERVICE_OWNER } from "../src/background-relay-service.mjs";

const PACKAGE = "@minhspark/codex-mcp-bridge";
const GITHUB_PACKAGE = "@buidangminh23/codex-mcp-bridge";
const GITHUB_REGISTRY = "--@buidangminh23:registry=https://npm.pkg.github.com";
const VERSION = "1.26.2";

function fixture(t, previousVersion = "1.26.1", platform = "win32", userInstall = false, packageName = PACKAGE) {
  const directory = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "bridge-update-")));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const root = path.join(directory, "cached package with spaces");
  const prefix = userInstall ? path.join(directory, ...(platform === "win32" ? ["roaming profile", "npm"] : [".local"])) : path.join(directory, "global prefix with spaces");
  const modules = path.join(prefix, ...(platform === "win32" ? [] : ["lib"]), "node_modules");
  const globalRoot = path.join(modules, packageName);
  const npm = path.join(directory, "npm with spaces", "bin", "npm-cli.js");
  const writePackage = (target, version, name = packageName) => {
    fs.mkdirSync(target, { recursive: true });
    fs.writeFileSync(path.join(target, "package.json"), JSON.stringify({ name, version }));
  };
  writePackage(root, VERSION);
  if (previousVersion) writePackage(globalRoot, previousVersion);
  fs.mkdirSync(path.dirname(npm), { recursive: true });
  fs.writeFileSync(npm, "");
  fs.writeFileSync(path.resolve(path.dirname(npm), "..", "package.json"), JSON.stringify({ name: "npm" }));
  const env = { npm_execpath: npm, HOME: directory, USERPROFILE: directory, APPDATA: path.join(directory, "roaming profile"), PATH: "caller-path", npm_config_ignore_scripts: "true" };
  const calls = [];
  let clock = 0;
  const options = {
    env, root, platform, waitMs: 3000, now: () => clock, sleep: async ms => { clock += ms; },
    readConfig: () => null,
    quiescent: () => true,
    readRuntime: () => ({ environment: { HOME: directory, PATH: "saved-path", CODEX_HOME: path.join(directory, "saved-code-home") } }),
    run: async (command, args, settings) => {
      calls.push({ kind: "command", command, args, settings });
      if (args[0] === npm && args[1] === "root") return { status: 0, stdout: modules + "\n" };
      if (args[0] === npm && args[1] === "prefix") return { status: 0, stdout: prefix + "\n" };
      if (args[0] === npm && args[1] === "install") { writePackage(globalRoot, VERSION); return { status: 0, stdout: "npm lifecycle output" }; }
      assert.deepEqual(args, [path.join(globalRoot, "scripts", "setup.mjs"), "--json", "--progress"]);
      settings.onStderrLine?.("setup-progress: Codex / claude-bridge");
      settings.onStderrLine?.("unrelated diagnostic line");
      return { status: 0, stdout: JSON.stringify({ configured: true }) };
    },
    installService: async request => {
      calls.push({ kind: "service", request });
      return { configured: true, enabled: true, liveVerified: true, ready: true, version: VERSION, pid: 123 };
    },
  };
  const configured = enabled => { options.readConfig = () => ({ enabled, paths: { root: path.join(directory, "private relay") } }); };
  return { directory, root, prefix, modules, globalRoot, npm, env, calls, options, configured, writePackage,
    installCalls: () => calls.filter(item => item.kind === "command" && item.args[1] === "install") };
}

function storedRuntime(f, overrides = {}) {
  f.configured(true);
  const directory = path.join(f.directory, "private relay");
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, "service-runtime.json"), JSON.stringify({ schemaVersion: 1, owner: RELAY_SERVICE_OWNER,
    packageRoot: f.globalRoot, nodeExecutable: process.execPath, packageVersion: VERSION,
    environment: { HOME: f.directory, PATH: "saved-path" }, ...overrides }));
  f.options.readRuntime = readRelayServiceRuntime;
}

test("a ready relay preserves a pending macOS scheduling notice through the updater", async t => {
  const f = fixture(t, VERSION, "darwin");
  const notice = "Standard scheduling takes effect at the next login.";
  const result = await runUpdate({ ...f.options, installService: async request => ({
    ...await f.options.installService(request), notice,
  }) });
  assert.equal(result.service.ready, true);
  assert.equal(result.service.notice, notice);
  assert.ok(updateSummary(result).includes(notice));
});

test("retries a partial modern installation with missing runtime source while preserving saved environment", async t => {
  const f = fixture(t, VERSION);
  storedRuntime(f);
  const result = await runUpdate(f.options);
  assert.equal(result.updated, true);
  assert.equal(result.migrated, false);
  assert.equal(f.installCalls().length, 1);
  assert.equal(f.installCalls()[0].settings.env.PATH, "saved-path");
  assert.deepEqual(f.calls.filter(item => item.kind === "service").map(item => [item.request.root, item.request.check]), [[f.globalRoot, true]]);
});

test("missing runtime source cannot bypass the owned runtime downgrade guard", async t => {
  const f = fixture(t, VERSION);
  storedRuntime(f, { packageVersion: "1.27.0" });
  await assert.rejects(runUpdate(f.options), { code: "UPDATE_DOWNGRADE_REFUSED" });
  assert.equal(f.installCalls().length, 0);
  assert.equal(f.calls.some(item => item.kind === "service"), false);
});

test("missing staged runtime is replaced by a verified cache runtime before legacy installation", async t => {
  const f = fixture(t);
  storedRuntime(f, { packageRoot: path.join(f.directory, "missing staged package") });
  const install = f.options.run;
  f.options.run = async (command, args, settings) => {
    if (args[1] === "install") assert.equal(f.calls.filter(item => item.kind === "service").length, 1);
    return install(command, args, settings);
  };
  const result = await runUpdate(f.options);
  assert.equal(result.migrated, true);
  assert.deepEqual(f.calls.filter(item => item.kind === "service").map(item => [item.request.root, item.request.check]), [[f.root, false], [f.globalRoot, true]]);
});

test("corrupt stored runtime still blocks partial installation recovery", async t => {
  const f = fixture(t, VERSION);
  storedRuntime(f, { environment: { OPENAI_API_KEY: "never-accept-this" } });
  await assert.rejects(runUpdate(f.options), { code: "SERVICE_RUNTIME_INVALID" });
  assert.equal(f.installCalls().length, 0);
});

test("updates an unconfigured installation with the exact package version and verifies global settings", async t => {
  const f = fixture(t, null);
  const result = await runUpdate(f.options);
  assert.deepEqual(result, { updated: true, configured: true, version: VERSION, previousVersion: null, migrated: false,
    service: { enabled: true, ready: true, liveVerified: true, version: VERSION, pid: 123 }, desktopConnectionsVerified: false, opensApps: false, opensChats: false });
  const [install] = f.installCalls();
  assert.equal(install.command, process.execPath);
  assert.deepEqual(install.args, [f.npm, "install", "--global", "--prefix", f.prefix, `${PACKAGE}@${VERSION}`, "--ignore-scripts"]);
  assert.equal(install.settings.env.npm_config_ignore_scripts, "true");
  assert.equal(install.settings.env.CODEX_BRIDGE_SKIP_SETUP, "1");
  assert.equal(f.env.CODEX_BRIDGE_SKIP_SETUP, undefined);
  const setupCalls = f.calls.filter(item => item.kind === "command" && item.args[0].endsWith("setup.mjs"));
  assert.deepEqual(setupCalls.map(item => item.args.slice(1)), [["--json", "--progress"]]);
  for (const call of f.calls.filter(item => item.kind === "command")) {
    if (call !== install) assert.equal(call.settings.env.CODEX_BRIDGE_SKIP_SETUP, undefined);
    assert.equal(call.settings.shell, false);
    assert.equal(call.settings.windowsHide, true);
    assert.ok(!call.settings.cwd.startsWith(f.root));
    assert.ok(!call.settings.cwd.startsWith(f.globalRoot));
  }
  assert.deepEqual(f.calls.filter(item => item.kind === "service").map(item => [item.request.root, item.request.check]), [[f.globalRoot, true]]);
});

test("legacy migration waits for authenticated readiness before npm and preserves saved environment absence", async t => {
  const f = fixture(t);
  f.configured(true);
  f.env.CLAUDE_CONFIG_DIR = "caller-root-must-not-leak";
  f.env.XDG_CONFIG_HOME = "caller-config-must-not-leak";
  f.env.AGENT_RELAY_TOKEN = "never-transfer-capability";
  f.env.AGENT_RELAY_WORKER_ID = "never-transfer-worker";
  let migrations = 0;
  const ready = f.options.installService;
  f.options.installService = async request => {
    if (request.root === f.root && migrations++ < 2) {
      f.calls.push({ kind: "service", request });
      assert.equal(f.installCalls().length, 0);
      return { configured: true, enabled: true, liveVerified: false, ready: false, code: "SERVICE_UPDATE_PENDING" };
    }
    return ready(request);
  };
  const result = await runUpdate(f.options);
  assert.equal(result.migrated, true);
  const services = f.calls.filter(item => item.kind === "service");
  assert.deepEqual(services.map(item => item.request.check), [false, true, true, true]);
  for (const item of services) {
    assert.equal(item.request.env.PATH, "saved-path");
    assert.equal(item.request.env.CODEX_HOME, path.join(f.directory, "saved-code-home"));
    assert.equal(item.request.env.CLAUDE_CONFIG_DIR, undefined);
    assert.equal(item.request.env.XDG_CONFIG_HOME, undefined);
    assert.equal(item.request.env.AGENT_RELAY_TOKEN, undefined);
    assert.equal(item.request.env.AGENT_RELAY_WORKER_ID, undefined);
  }
  const commands = f.calls.filter(item => item.kind === "command");
  assert.equal(commands.some(item => item.args[0] === path.join(f.root, "scripts", "setup.mjs")), false);
  assert.equal(f.installCalls()[0].settings.env.PATH, "saved-path");
  assert.equal(f.installCalls()[0].args[f.installCalls()[0].args.indexOf("--prefix") + 1], f.prefix);
});

test("per-user updates pin the user prefix before restoring the saved relay environment", async t => {
  for (const platform of ["win32", "linux", "darwin"]) {
    const f = fixture(t, null, platform, true);
    f.configured(true);
    f.options.args = ["--user"];
    const result = await runUpdate(f.options);
    assert.equal(result.updated, true);
    for (const call of f.calls.filter(item => item.kind === "command" && item.args[0] === f.npm)) {
      assert.equal(call.args[call.args.indexOf("--prefix") + 1], f.prefix);
    }
    assert.equal(f.installCalls()[0].settings.env.PATH, "saved-path");
    assert.equal(f.env.PATH, "caller-path");
    assert.equal(f.env.npm_config_prefix, undefined);
    assert.deepEqual(f.calls.filter(item => item.kind === "service").map(item => item.request.root), [f.globalRoot]);
  }
});

test("per-user updates migrate an owned legacy runtime from a different installation prefix", async t => {
  const f = fixture(t, null, "win32", true);
  f.configured(true);
  f.options.args = ["--user"];
  f.options.readRuntime = () => ({ packageRoot: path.join(f.directory, "old protected prefix"), packageVersion: "1.26.1", environment: {} });
  const result = await runUpdate(f.options);
  assert.equal(result.previousVersion, null);
  assert.equal(result.migrated, true);
  assert.deepEqual(f.calls.filter(item => item.kind === "service").map(item => [item.request.root, item.request.check]), [[f.root, false], [f.globalRoot, true]]);
});

test("per-user mode still refuses to downgrade a newer owned runtime", async t => {
  const f = fixture(t, null, "win32", true);
  f.configured(true);
  f.options.args = ["--user"];
  f.options.readRuntime = () => ({ packageRoot: path.join(f.directory, "other prefix"), packageVersion: "1.27.0" });
  await assert.rejects(runUpdate(f.options), { code: "UPDATE_DOWNGRADE_REFUSED" });
  assert.equal(f.installCalls().length, 0);
});

test("per-user mode rejects unsafe or ignored user prefixes before installation", async t => {
  for (const APPDATA of ["relative-directory", "invalid\npath"]) {
    const f = fixture(t, null, "win32", true);
    await assert.rejects(runUpdate({ ...f.options, args: ["--user"], env: { ...f.env, APPDATA } }), { code: "UPDATE_GLOBAL_ROOT_INVALID" });
    assert.equal(f.calls.length, 0);
  }
  const f = fixture(t);
  await assert.rejects(runUpdate({ ...f.options, args: ["--user"] }), { code: "UPDATE_GLOBAL_ROOT_INVALID" });
  assert.equal(f.installCalls().length, 0);
});

test("installation errors preserve safe permission, exit, signal and timeout diagnostics", async t => {
  const cases = [
    [{ status: 1, stderr: "npm error code EPERM\nsecret=never-report-this" }, "UPDATE_INSTALL_PERMISSION", "EPERM"],
    [{ status: 1, stderr: "npm ERR! code EACCES" }, "UPDATE_INSTALL_PERMISSION", "EACCES"],
    [{ status: 1, stderr: "npm error code 1\nsecret=never-report-this" }, "UPDATE_NPM_FAILED", "EXIT_1"],
    [{ error: { code: 4294963248 } }, "UPDATE_NPM_FAILED", "EXIT_4294963248"],
    [{ status: null, error: { killed: true, signal: "SIGTERM" } }, "UPDATE_COMMAND_TIMEOUT", "ETIMEDOUT"],
    [{ error: { code: "ETIMEDOUT" } }, "UPDATE_COMMAND_TIMEOUT", "ETIMEDOUT"],
    [{ status: 1, signal: "SIGINT", error: { signal: "SIGINT" } }, "UPDATE_NPM_FAILED", "SIGNAL_SIGINT"],
  ];
  for (const [failure, code, cause] of cases) {
    const f = fixture(t);
    const run = f.options.run;
    f.options.run = async (command, args, settings) => args[1] === "install" ? failure : run(command, args, settings);
    await assert.rejects(runUpdate(f.options), error => {
      assert.equal(error.code, code);
      assert.equal(error.cause.code, cause);
      assert.doesNotMatch(error.message, /never-report-this/);
      if (code === "UPDATE_INSTALL_PERMISSION") assert.match(error.message, /--user/);
      return true;
    });
    assert.equal(f.calls.some(item => item.kind === "service"), false);
  }
});

test("real npm installs without running a failing lifecycle and setup still applies and verifies", async t => {
  const f = fixture(t, null, process.platform, true);
  const npm = resolveUpdateNpm(process.env);
  const marker = path.join(f.directory, "lifecycle-ran");
  fs.writeFileSync(path.join(f.root, "package.json"), JSON.stringify({ name: PACKAGE, version: VERSION, scripts: { postinstall: "node fail-install.mjs" } }));
  fs.writeFileSync(path.join(f.root, "fail-install.mjs"), `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(marker)}, 'ran'); process.exit(99);`);
  const env = { ...process.env, HOME: f.directory, USERPROFILE: f.directory, APPDATA: f.env.APPDATA, npm_execpath: npm, npm_config_ignore_scripts: "true" };
  const packed = spawnSync(process.execPath, [npm, "pack", f.root, "--pack-destination", f.directory, "--ignore-scripts", "--json"], {
    env, cwd: f.directory, encoding: "utf8", windowsHide: true, timeout: 30000,
  });
  assert.equal(packed.status, 0);
  const tarball = path.join(f.directory, fs.readdirSync(f.directory).find(name => name.endsWith(".tgz")) ?? "missing.tgz");
  assert.ok(fs.existsSync(tarball), packed.stdout);
  const run = f.options.run;
  const result = await runUpdate({ ...f.options, args: ["--user"], env, run: async (command, args, settings) => {
    if (args[0] !== npm) return run(command, args, settings);
    const arguments_ = args.map(arg => arg === `${PACKAGE}@${VERSION}` ? tarball : arg);
    const child = spawnSync(command, [...arguments_, ...(args[1] === "install" ? ["--offline", "--no-audit", "--no-fund"] : [])], settings);
    return { status: child.status, error: child.error, stdout: child.stdout, stderr: child.stderr };
  } });
  assert.equal(result.updated, true);
  assert.equal(fs.existsSync(marker), false);
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.globalRoot, "package.json"))).version, VERSION);
  assert.deepEqual(f.calls.filter(item => item.kind === "command").map(item => item.args.slice(1)), [["--json", "--progress"]]);
});

test("a pending migration never installs globally or forces existing jobs", async t => {
  const f = fixture(t);
  f.configured(true);
  f.options.installService = async request => {
    f.calls.push({ kind: "service", request });
    return { configured: true, enabled: true, liveVerified: false, ready: false, code: "SERVICE_UPDATE_PENDING" };
  };
  await assert.rejects(runUpdate(f.options), error => error.code === "UPDATE_RELAY_PENDING" && error.pending === true && error.phase === "migration");
  assert.equal(f.installCalls().length, 0);
  assert.equal(f.calls.filter(item => item.kind === "service").length, 4);
  assert.ok(f.calls.filter(item => item.kind === "service").every(item => item.request.root === f.root));
});

test("service ownership or readiness verification failure blocks npm replacement", async t => {
  const f = fixture(t);
  f.configured(true);
  f.options.installService = async () => ({ configured: false, enabled: false, code: "SERVICE_CONFIGURATION_CONFLICT" });
  await assert.rejects(runUpdate(f.options), error => error.code === "UPDATE_SERVICE_UNVERIFIED" && error.cause.code === "SERVICE_CONFIGURATION_CONFLICT");
  assert.equal(f.installCalls().length, 0);
});

test("a matching version without authenticated live verification cannot authorize replacement", async t => {
  const f = fixture(t);
  f.configured(true);
  f.options.installService = async () => ({ configured: true, enabled: true, liveVerified: false, ready: true, version: VERSION, pid: 123 });
  await assert.rejects(runUpdate(f.options), { code: "UPDATE_RELAY_PENDING" });
  assert.equal(f.installCalls().length, 0);
});

test("disabled relay configuration stays disabled and does not start a cache runtime", async t => {
  const f = fixture(t);
  f.configured(false);
  f.options.installService = async request => {
    f.calls.push({ kind: "service", request });
    return { configured: true, enabled: false, liveVerified: false, ready: false };
  };
  const result = await runUpdate(f.options);
  assert.equal(result.migrated, false);
  assert.deepEqual(result.service, { enabled: false, ready: false, liveVerified: false });
  assert.deepEqual(f.calls.filter(item => item.kind === "service").map(item => [item.request.root, item.request.check]), [[f.globalRoot, true]]);
});

test("a disabled startup registration is preserved without waiting for readiness", async t => {
  const f = fixture(t);
  f.configured(true);
  f.options.installService = async request => {
    f.calls.push({ kind: "service", request });
    return { configured: true, enabled: false, ready: false, liveVerified: false };
  };
  const result = await runUpdate(f.options);
  assert.equal(result.migrated, false);
  assert.equal(result.service.enabled, false);
  assert.equal(f.installCalls().length, 1);
});

test("disabled legacy services must be verified quiescent before replacement", async t => {
  for (const enabled of [true, false]) {
    const f = fixture(t);
    f.configured(enabled);
    f.options.quiescent = () => false;
    f.options.installService = async () => ({ configured: true, enabled: false, liveVerified: false, ready: false });
    await assert.rejects(runUpdate(f.options), { code: "UPDATE_RELAY_PENDING", pending: true, phase: "migration" });
    assert.equal(f.installCalls().length, 0);
  }
});

test("already staged runtimes are checked without retargeting or draining them again", async t => {
  const f = fixture(t);
  f.configured(true);
  const stagedRoot = path.join(f.directory, "previous update cache");
  f.options.readRuntime = () => ({ packageRoot: stagedRoot, packageVersion: VERSION, environment: {} });
  const result = await runUpdate(f.options);
  assert.equal(result.migrated, false);
  assert.deepEqual(f.calls.filter(item => item.kind === "service").map(item => [item.request.root, item.request.check]), [[stagedRoot, true], [f.globalRoot, true]]);
});

test("newer staged runtimes are never downgraded even when the global package is older", async t => {
  const f = fixture(t);
  f.configured(true);
  f.options.readRuntime = () => ({ packageRoot: f.root, packageVersion: "1.27.0", environment: {} });
  await assert.rejects(runUpdate(f.options), { code: "UPDATE_DOWNGRADE_REFUSED" });
  assert.equal(f.installCalls().length, 0);
  assert.equal(f.calls.some(item => item.kind === "service"), false);
});

test("a newer updater resumes after a previous update staged an older safe runtime", async t => {
  const f = fixture(t);
  f.configured(true);
  const targetVersion = "1.26.3";
  const stagedRoot = path.join(f.directory, "previous update cache");
  f.writePackage(f.root, targetVersion);
  f.options.readRuntime = () => ({ packageRoot: stagedRoot, packageVersion: VERSION, environment: {} });
  const run = f.options.run;
  f.options.run = async (command, args, settings) => {
    if (args[1] === "install") {
      f.calls.push({ kind: "command", command, args, settings });
      f.writePackage(f.globalRoot, targetVersion);
      return { status: 0, stdout: "" };
    }
    return run(command, args, settings);
  };
  f.options.installService = async request => {
    f.calls.push({ kind: "service", request });
    return { configured: true, enabled: true, liveVerified: true, ready: true, pid: 123,
      version: request.root === stagedRoot ? VERSION : targetVersion };
  };
  const result = await runUpdate(f.options);
  assert.equal(result.version, targetVersion);
  assert.equal(result.service.version, targetVersion);
  assert.equal(result.migrated, false);
  assert.equal(f.installCalls().length, 1);
  assert.ok(f.installCalls()[0].args.includes(`${PACKAGE}@${targetVersion}`));
  assert.deepEqual(f.calls.filter(item => item.kind === "service").map(item => [item.request.root, item.request.check]), [[stagedRoot, true], [f.globalRoot, true]]);
});

test("npm EBUSY after a successful migration preserves that runtime and reports a safe retry", async t => {
  const f = fixture(t);
  f.configured(true);
  const run = f.options.run;
  f.options.run = async (command, args, settings) => {
    if (args[1] === "install") {
      f.calls.push({ kind: "command", command, args, settings });
      return { status: 1, stderr: "npm error code EBUSY\nsecret=never-report-this" };
    }
    return run(command, args, settings);
  };
  await assert.rejects(runUpdate(f.options), error => error.code === "UPDATE_PACKAGE_BUSY" && error.cause.code === "EBUSY"
    && !error.message.includes("never-report-this"));
  assert.equal(f.installCalls().length, 1);
  assert.deepEqual(f.calls.filter(item => item.kind === "service").map(item => item.request.root), [f.root]);
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.globalRoot, "package.json"))).version, "1.26.1");
});

test("managed setup failure preserves the completed installation and never claims success", async t => {
  for (const setupResult of [{ status: 1, stderr: "custom settings conflict" }, { status: 0, stdout: JSON.stringify({ configured: false }) }, { status: 0, stdout: "invalid json" }]) {
    const f = fixture(t);
    const run = f.options.run;
    f.options.run = async (command, args, settings) => {
      const result = await run(command, args, settings);
      if (args[0].endsWith("setup.mjs") && !args.includes("--check")) {
        assert.equal(settings.env.CODEX_BRIDGE_SKIP_SETUP, undefined);
        assert.equal(JSON.parse(fs.readFileSync(path.join(f.globalRoot, "package.json"))).version, VERSION);
        return setupResult;
      }
      return result;
    };
    await assert.rejects(runUpdate(f.options), { code: "UPDATE_SETUP_INCOMPLETE", phase: "verification" });
    assert.equal(f.installCalls().length, 1);
    assert.equal(f.installCalls()[0].settings.env.CODEX_BRIDGE_SKIP_SETUP, "1");
    assert.equal(JSON.parse(fs.readFileSync(path.join(f.globalRoot, "package.json"))).version, VERSION);
    assert.equal(f.calls.some(item => item.kind === "service" || item.args.includes("--check")), false);
  }
});

test("update identifies failed setup components without exposing private child output", async t => {
  for (const status of [0, 1]) {
    const f = fixture(t);
    const run = f.options.run;
    const component = { name: "Claude Code / codex-bridge", status: "incomplete", code: "SETUP_ENTRYPOINT_CONFLICT",
      detail: "private-value /Users/<user>/config token=hidden", nextAction: "Run private-command" };
    f.options.run = async (command, args, settings) => args[0].endsWith("setup.mjs") ? {
      status, stderr: "private-stderr", stdout: JSON.stringify({ configured: false, components: [component],
        verification: [component, { name: "Antigravity / codex-bridge sidecar", status: "incomplete", code: "SETUP_SIDECAR_DEFINITION_MISSING" }],
        nextActions: ["private-command"], token: "private-token" }),
    } : run(command, args, settings);
    await assert.rejects(runUpdate(f.options), error => {
      assert.equal(error.code, "UPDATE_SETUP_INCOMPLETE");
      assert.equal(error.phase, "verification");
      assert.match(error.message, /Claude Code \/ codex-bridge/);
      assert.match(error.message, /Antigravity \/ codex-bridge sidecar/);
      assert.match(error.message, /entrypoint/i);
      assert.match(error.message, /definition/i);
      assert.match(error.message, /codex-bridge-setup --check --json/);
      assert.equal(error.message.match(/Claude Code \/ codex-bridge/g).length, 1);
      assert.doesNotMatch(error.message, /private-|hidden|\/Users\//);
      if (status) assert.equal(error.cause.code, "EXIT_1");
      return true;
    });
    assert.equal(f.calls.some(item => item.kind === "service"), false);
  }
});

test("update explains typed Desktop root ambiguity from setup preflight", async t => {
  const f = fixture(t);
  const run = f.options.run;
  f.options.run = async (command, args, settings) => args[0].endsWith("setup.mjs") ? {
    status: 1, stdout: JSON.stringify({ configured: false, components: [{ name: "Claude Desktop data directory", status: "incomplete", code: "CLAUDE_DESKTOP_DATA_ROOT_AMBIGUOUS" }] }),
  } : run(command, args, settings);
  await assert.rejects(runUpdate(f.options), error => error.code === "UPDATE_SETUP_INCOMPLETE"
    && /Claude Desktop data directory/.test(error.message) && /CLAUDE_DESKTOP_USER_DATA/.test(error.message));
});

test("update ignores untrusted setup names, codes and details", async t => {
  const f = fixture(t);
  const run = f.options.run;
  f.options.run = async (command, args, settings) => args[0].endsWith("setup.mjs") ? {
    status: 1, stdout: JSON.stringify({ configured: false, components: [
      { name: "private-component", status: "incomplete", code: "SETUP_ENTRYPOINT_CONFLICT" },
      { name: "Codex CLI", status: "incomplete", code: "PRIVATE_CODE", detail: "private-detail" },
      { name: "Codex / claude-bridge\u001b[2J", status: "incomplete", code: "SETUP_ENTRYPOINT_CONFLICT" },
    ] }), stderr: "private-stderr",
  } : run(command, args, settings);
  await assert.rejects(runUpdate(f.options), error => {
    assert.match(error.message, /Codex CLI/);
    assert.match(error.message, /codex-bridge-setup --check --json/);
    assert.doesNotMatch(error.message, /private|PRIVATE|\u001b|entrypoint/i);
    return true;
  });
});

test("setup JSON cannot override timeout, signal or failing exit semantics", async t => {
  for (const [extra, configured, code, detailed] of [
    [{ error: { code: "ETIMEDOUT" } }, false, "UPDATE_COMMAND_TIMEOUT", false],
    [{ signal: "SIGINT", error: { signal: "SIGINT" } }, false, "UPDATE_SETUP_INCOMPLETE", false],
    [{}, true, "UPDATE_SETUP_INCOMPLETE", false],
  ]) {
    const f = fixture(t);
    const run = f.options.run;
    f.options.run = async (command, args, settings) => args[0].endsWith("setup.mjs") ? {
      status: 1, ...extra, stdout: JSON.stringify({ configured, components: [{ name: "Claude Code / codex-bridge", status: "incomplete", code: "SETUP_ENTRYPOINT_CONFLICT" }] }),
    } : run(command, args, settings);
    await assert.rejects(runUpdate(f.options), error => {
      assert.equal(error.code, code);
      assert.equal(error.message.includes("Claude Code / codex-bridge"), detailed);
      return true;
    });
  }
});

test("global setup verification failure does not claim the update completed", async t => {
  const f = fixture(t);
  const run = f.options.run;
  let setupRuns = 0;
  f.options.run = async (command, args, settings) => args[0].endsWith("setup.mjs") && ++setupRuns
    ? { status: 0, stdout: JSON.stringify({ configured: false, components: [{ name: "Codex / claude-bridge", status: "configured" }],
      verification: [{ name: "Codex / claude-bridge", status: "incomplete", code: "SETUP_COMPONENT_INCOMPLETE" }] }) } : run(command, args, settings);
  await assert.rejects(runUpdate(f.options), { code: "UPDATE_SETUP_INCOMPLETE", phase: "verification" });
  assert.equal(f.installCalls().length, 1);
  assert.equal(setupRuns, 1);
});

test("update reports each setup step it receives and nothing else from setup output", async t => {
  const f = fixture(t);
  const progress = [];
  f.options.onProgress = message => progress.push(message);
  await runUpdate(f.options);
  assert.ok(progress.includes("  Codex / claude-bridge"));
  assert.equal(progress.some(message => message.includes("unrelated diagnostic line")), false);
  assert.ok(progress.indexOf("  Codex / claude-bridge") < progress.indexOf("Verifying the owned relay runtime."));
});

test("managed setup service activation must complete before update success", async t => {
  const f = fixture(t, VERSION);
  f.options.installService = async () => ({ configured: true, enabled: true, liveVerified: false, ready: false });
  await assert.rejects(runUpdate(f.options), { code: "UPDATE_RELAY_PENDING", phase: "verification" });
  assert.equal(f.installCalls().length, 1);
});

test("setup opt-out and invalid arguments fail before invoking npm or services", async t => {
  const f = fixture(t);
  await assert.rejects(runUpdate({ ...f.options, env: { ...f.env, CODEX_BRIDGE_SKIP_SETUP: "1" } }), { code: "UPDATE_SETUP_DISABLED" });
  await assert.rejects(runUpdate({ ...f.options, args: ["--force"] }), { code: "UPDATE_ARGUMENT_INVALID" });
  assert.equal(f.calls.length, 0);
  assert.match((await runUpdate({ ...f.options, args: ["--help"] })).help, /codex-bridge-update/);
  assert.equal(f.calls.length, 0);
});

test("an older updater cannot downgrade a newer global installation", async t => {
  for (const installed of ["1.26.3", "1.27.0", "2.0.0"]) {
    const f = fixture(t, installed);
    await assert.rejects(runUpdate(f.options), { code: "UPDATE_DOWNGRADE_REFUSED" });
    assert.equal(f.installCalls().length, 0);
  }
});

test("npm resolution validates package metadata and accepts paths with spaces", t => {
  const f = fixture(t);
  assert.equal(resolveUpdateNpm(f.env), fs.realpathSync.native(f.npm));
  fs.writeFileSync(path.resolve(path.dirname(f.npm), "..", "package.json"), JSON.stringify({ name: "unrelated" }));
  try { assert.notEqual(resolveUpdateNpm(f.env), fs.realpathSync.native(f.npm)); }
  catch (error) { assert.equal(error.code, "UPDATE_NPM_NOT_FOUND"); }
});

test("finds npm beside Node on every platform, then through PATH", () => {
  assert.deepEqual(npmCliCandidates({ PATH: "/opt/tools/bin:relative" }, { platform: "darwin", execPath: "/opt/node/bin/node" }), [
    "/opt/node/bin/node_modules/npm/bin/npm-cli.js", "/opt/node/lib/node_modules/npm/bin/npm-cli.js", "/opt/tools/bin/npm",
  ]);
  assert.deepEqual(npmCliCandidates({ Path: "D:\\npm;relative", npm_execpath: "D:\\run\\npm-cli.js" }, { platform: "win32", execPath: "C:\\node\\node.exe" }), [
    "D:\\run\\npm-cli.js", "C:\\node\\node_modules\\npm\\bin\\npm-cli.js", "D:\\npm\\node_modules\\npm\\bin\\npm-cli.js",
  ]);
  const { npm_execpath: ignored, ...env } = process.env;
  assert.match(resolveUpdateNpm(env), /[\\/]npm[\\/]bin[\\/]npm-cli\.js$/);
});

test("malformed npm global roots and unexpected installed versions fail closed", async t => {
  const f = fixture(t);
  await assert.rejects(runUpdate({ ...f.options, run: async () => ({ status: 0, stdout: "relative/path\n" }) }), { code: "UPDATE_GLOBAL_ROOT_INVALID" });
  const run = f.options.run;
  f.options.run = async (command, args, settings) => args[1] === "install" ? { status: 0, stdout: "" } : run(command, args, settings);
  await assert.rejects(runUpdate(f.options), { code: "UPDATE_VERSION_MISMATCH" });
});

test("POSIX global prefixes update without applying the Windows legacy migration", async t => {
  for (const platform of ["linux", "darwin"]) {
    const f = fixture(t, "1.26.1", platform);
    f.configured(true);
    const result = await runUpdate(f.options);
    assert.equal(result.migrated, false);
    assert.deepEqual(f.calls.filter(item => item.kind === "service").map(item => item.request.root), [f.globalRoot]);
    assert.equal(f.installCalls()[0].args[f.installCalls()[0].args.indexOf("--prefix") + 1], f.prefix);
  }
});

test("a global prefix change between npm inspection commands is rejected", async t => {
  const f = fixture(t);
  const run = f.options.run;
  f.options.run = async (command, args, settings) => args[1] === "prefix"
    ? { status: 0, stdout: path.join(f.directory, "another prefix") } : run(command, args, settings);
  await assert.rejects(runUpdate(f.options), { code: "UPDATE_GLOBAL_ROOT_INVALID" });
  assert.equal(f.installCalls().length, 0);
});

test("CLI JSON failures stay parseable and contain safe typed diagnostics", () => {
  const result = spawnSync(process.execPath, [path.resolve(import.meta.dirname, "../scripts/update.mjs"), "--json"], {
    encoding: "utf8", windowsHide: true, shell: false, timeout: 10000,
    env: { ...process.env, CODEX_BRIDGE_SKIP_SETUP: "1", AGENT_RELAY_TOKEN: "never-report-cli-secret" },
  });
  assert.equal(result.status, 1);
  const parsed = JSON.parse(result.stdout);
  assert.equal(parsed.updated, false);
  assert.equal(parsed.diagnostic.code, "UPDATE_SETUP_DISABLED");
  assert.match(parsed.diagnostic.reportId, /^[a-f0-9-]+$/);
  assert.equal(result.stderr, "");
  assert.doesNotMatch(result.stdout, /never-report-cli-secret/);
});

const LATEST = "1.26.3";

function withLatest(f, latest = LATEST) {
  const original = f.options.run;
  const handoffScript = path.join(f.globalRoot, "scripts", "update.mjs");
  f.options.run = async (command, args, settings) => {
    if (args[1] === "view") { f.calls.push({ kind: "command", command, args, settings }); return latest instanceof Error ? { status: 1, error: latest, stderr: "" } : { status: 0, stdout: `${latest}\n` }; }
    if (args[1] === "install" && args.at(-2).endsWith(`@${LATEST}`)) { f.calls.push({ kind: "command", command, args, settings }); f.writePackage(f.globalRoot, LATEST); return { status: 0, stdout: "" }; }
    if (args[0] === handoffScript) { f.calls.push({ kind: "handoff", args, settings }); return { status: 0, stdout: JSON.stringify({ updated: true, version: LATEST, service: { ready: true } }) }; }
    return original(command, args, settings);
  };
}

test("GitHub updates stay scoped to their package and never update npm installations", async t => {
  for (const platform of ["win32", "darwin", "linux"]) {
    const f = fixture(t, null, platform, true, GITHUB_PACKAGE);
    const npmRoot = path.join(f.modules, PACKAGE);
    f.writePackage(npmRoot, "1.25.0", PACKAGE);
    const original = fs.readFileSync(path.join(npmRoot, "package.json"));
    f.env.npm_config_registry = "https://registry.example.invalid/";
    withLatest(f, VERSION);
    const result = await runUpdate({ ...f.options, args: ["--user"], followLatest: true,
      discoverInstalls: () => assert.fail("npm-only discovery cannot select a GitHub installation") });
    assert.equal(result.updated, true);
    assert.equal(result.previousVersion, null);
    assert.deepEqual(result.otherInstalls, []);
    assert.deepEqual(f.calls.find(item => item.args?.[1] === "view").args, [f.npm, "view", `${GITHUB_PACKAGE}@latest`, "version", GITHUB_REGISTRY]);
    assert.deepEqual(f.installCalls().map(item => item.args), [
      [f.npm, "install", "--global", "--prefix", f.prefix, GITHUB_REGISTRY, `${GITHUB_PACKAGE}@${VERSION}`, "--ignore-scripts"],
    ]);
    for (const call of f.calls.filter(item => item.kind === "command")) {
      assert.equal(call.settings.env.npm_config_registry, "https://registry.example.invalid/");
      if (!["view", "install"].includes(call.args[1])) assert.ok(!call.args.includes(GITHUB_REGISTRY));
    }
    assert.equal(f.calls.find(item => item.kind === "service").request.root, f.globalRoot);
    assert.deepEqual(fs.readFileSync(path.join(npmRoot, "package.json")), original);
  }
});

test("a newer GitHub package takes over from its own prefix using the scoped registry", async t => {
  const f = fixture(t, VERSION, "linux", true, GITHUB_PACKAGE);
  withLatest(f);
  const result = await runUpdate({ ...f.options, followLatest: true, args: ["--user"] });
  assert.equal(result.version, LATEST);
  assert.deepEqual(f.installCalls().map(item => item.args), [
    [f.npm, "install", "--global", "--prefix", f.prefix, GITHUB_REGISTRY, `${GITHUB_PACKAGE}@${LATEST}`, "--ignore-scripts"],
  ]);
  const handoff = f.calls.find(item => item.kind === "handoff");
  assert.deepEqual(handoff.args, [path.join(f.globalRoot, "scripts", "update.mjs"), "--user", "--json"]);
  assert.equal(handoff.settings.env.CODEX_BRIDGE_UPDATE_HANDOFF, "1");
});

test("update verifies the exact source and installed package identity before setup or handoff", async t => {
  const unknown = fixture(t, VERSION);
  unknown.writePackage(unknown.root, VERSION, "@unverified/codex-mcp-bridge");
  await assert.rejects(runUpdate(unknown.options), { code: "UPDATE_PACKAGE_INVALID" });
  assert.deepEqual(unknown.calls, []);
  for (const [name, other] of [[PACKAGE, GITHUB_PACKAGE], [GITHUB_PACKAGE, PACKAGE]]) {
    const prior = fixture(t, VERSION, "win32", false, name);
    prior.writePackage(prior.globalRoot, VERSION, other);
    await assert.rejects(runUpdate(prior.options), { code: "UPDATE_PACKAGE_INVALID" });
    assert.deepEqual(prior.installCalls(), []);
    for (const followLatest of [false, true]) {
      const f = fixture(t, VERSION, "win32", false, name);
      withLatest(f);
      const run = f.options.run;
      await assert.rejects(runUpdate({ ...f.options, followLatest, run: async (...args) => {
        const result = await run(...args);
        if (args[1][1] === "install") f.writePackage(f.globalRoot, followLatest ? LATEST : VERSION, other);
        return result;
      } }), { code: "UPDATE_PACKAGE_INVALID" });
      assert.equal(f.installCalls().length, 1);
      assert.ok(f.calls.every(item => item.kind === "command" && item.args[0] === f.npm));
    }
  }
});

test("GitHub failures do not recommend switching to the public npm package", async t => {
  const f = fixture(t, VERSION, "win32", false, GITHUB_PACKAGE);
  await assert.rejects(runUpdate({ ...f.options, run: (command, args, settings) => args[1] === "install"
    ? { status: 1, stderr: "npm error code E401" } : f.options.run(command, args, settings) }), error => {
    assert.equal(error.code, "UPDATE_NPM_FAILED");
    assert.equal(error.cause.code, "E401");
    assert.ok(!error.message.includes(PACKAGE));
    assert.ok(error.message.includes(GITHUB_PACKAGE));
    return true;
  });
});

test("handoff refuses a different channel replacing the newer installation during npm view", async t => {
  const f = fixture(t, LATEST, "win32", false, GITHUB_PACKAGE);
  withLatest(f);
  const run = f.options.run;
  await assert.rejects(runUpdate({ ...f.options, followLatest: true, run: async (command, args, settings) => {
    const result = await run(command, args, settings);
    if (args[1] === "view") f.writePackage(f.globalRoot, LATEST, PACKAGE);
    return result;
  } }), { code: "UPDATE_PACKAGE_INVALID" });
  assert.ok(f.calls.every(item => item.kind === "command" && item.args[0] === f.npm));
  assert.equal(f.installCalls().length, 0);
});

test("an installed updater moves to the latest published version and hands the update to it", async t => {
  const f = fixture(t, VERSION);
  withLatest(f);
  const result = await runUpdate({ ...f.options, args: ["--user"].filter(() => false), followLatest: true });
  assert.equal(result.version, LATEST);
  assert.deepEqual(f.calls.find(item => item.args?.[1] === "view").args, [f.npm, "view", `${PACKAGE}@latest`, "version"]);
  assert.equal(f.installCalls().at(-1).args.includes(`${PACKAGE}@${LATEST}`), true);
  assert.equal(f.installCalls().at(-1).settings.env.CODEX_BRIDGE_SKIP_SETUP, "1");
  const handoff = f.calls.find(item => item.kind === "handoff");
  assert.ok(handoff.args.includes("--json"));
  assert.equal(handoff.settings.env.CODEX_BRIDGE_UPDATE_HANDOFF, "1");
  assert.equal(f.calls.some(item => item.kind === "service"), false);
});

test("the handed-over updater does not look for a newer version again", async t => {
  const f = fixture(t, VERSION);
  withLatest(f);
  const result = await runUpdate({ ...f.options, env: { ...f.env, CODEX_BRIDGE_UPDATE_HANDOFF: "1" }, followLatest: true });
  assert.equal(result.version, VERSION);
  assert.equal(f.calls.some(item => item.args?.[1] === "view"), false);
});

test("a current updater stays on its version and an unreachable registry does not stop the update", async t => {
  for (const latest of [VERSION, "1.26.1", new Error("offline")]) {
    const f = fixture(t, VERSION);
    withLatest(f, latest);
    const progress = [];
    const result = await runUpdate({ ...f.options, followLatest: true, onProgress: message => progress.push(message) });
    assert.equal(result.version, VERSION);
    assert.equal(f.calls.some(item => item.kind === "handoff"), false);
    assert.equal(progress.some(message => /could not report the latest/.test(message)), latest instanceof Error);
  }
});

test("a pending update stays pending when the handed-over updater reports it", async t => {
  const f = fixture(t, LATEST);
  withLatest(f, LATEST);
  const original = f.options.run;
  f.options.run = async (command, args, settings) => {
    const result = await original(command, args, settings);
    return f.calls.at(-1)?.kind === "handoff"
      ? { status: 1, stdout: JSON.stringify({ updated: false, pending: true, diagnostic: { code: "UPDATE_RELAY_PENDING", reason: "Work is still finishing" } }) } : result;
  };
  await assert.rejects(runUpdate({ ...f.options, followLatest: true }), error => error.code === "UPDATE_RELAY_PENDING" && error.pending === true);
});

test("a stale updater hands over to the newer installed bridge instead of refusing", async t => {
  for (const published of [LATEST, new Error("offline")]) {
    const f = fixture(t, LATEST);
    withLatest(f, published);
    const progress = [];
    const result = await runUpdate({ ...f.options, followLatest: true, onProgress: message => progress.push(message) });
    assert.equal(result.version, LATEST);
    assert.equal(f.installCalls().length, 0);
    assert.equal(f.calls.filter(item => item.kind === "handoff").length, 1);
    assert.equal(f.calls.some(item => item.kind === "service"), false);
    assert.equal(progress.some(message => message.includes(`Bridge ${LATEST} is already installed`)), true);
  }
});

test("a stale updater still refuses when it cannot hand over", async t => {
  const handedOver = fixture(t, LATEST);
  withLatest(handedOver);
  await assert.rejects(runUpdate({ ...handedOver.options, env: { ...handedOver.env, CODEX_BRIDGE_UPDATE_HANDOFF: "1" }, followLatest: true }), { code: "UPDATE_DOWNGRADE_REFUSED" });
  assert.equal(handedOver.calls.some(item => item.kind === "handoff"), false);
  const library = fixture(t, LATEST);
  await assert.rejects(runUpdate(library.options), { code: "UPDATE_DOWNGRADE_REFUSED" });
});

test("a failed handover reports the reason from the updater that took over", async t => {
  const f = fixture(t, VERSION);
  withLatest(f);
  const inner = f.options.run;
  const script = path.join(f.globalRoot, "scripts", "update.mjs");
  const reason = "The global bridge settings are incomplete. Independent background relay: not ready.";
  f.options.run = async (command, args, settings) => args[0] === script
    ? { status: 1, stdout: JSON.stringify({ updated: false, diagnostic: { code: "UPDATE_SETUP_INCOMPLETE", reason, causeCodes: ["EXIT_1"] } }), stderr: "" }
    : inner(command, args, settings);
  await assert.rejects(runUpdate({ ...f.options, followLatest: true }), error => {
    assert.equal(error.code, "UPDATE_SETUP_INCOMPLETE");
    assert.equal(error.message, reason);
    assert.equal(error.cause?.code, "EXIT_1");
    return true;
  });
  const opaque = fixture(t, VERSION);
  withLatest(opaque);
  const opaqueInner = opaque.options.run;
  opaque.options.run = async (command, args, settings) => args[0] === path.join(opaque.globalRoot, "scripts", "update.mjs")
    ? { status: 1, stdout: "not json", stderr: "" }
    : opaqueInner(command, args, settings);
  await assert.rejects(runUpdate({ ...opaque.options, followLatest: true }), error => {
    assert.equal(error.code, "UPDATE_SETUP_INCOMPLETE");
    assert.equal(error.message.includes("codex-bridge-setup --check"), false);
    return true;
  });
});

test("other installations move to the same version and one that cannot be written is reported", async t => {
  const f = fixture(t, VERSION);
  const outdated = path.join(f.directory, "machine prefix", "node_modules", "@minhspark", "codex-mcp-bridge");
  const locked = path.join(f.directory, "locked prefix", "node_modules", "@minhspark", "codex-mcp-bridge");
  const current = path.join(f.directory, "current prefix", "node_modules", "@minhspark", "codex-mcp-bridge");
  const github = path.join(f.directory, "github prefix", "node_modules", GITHUB_PACKAGE);
  f.writePackage(outdated, "1.26.1");
  f.writePackage(locked, "1.26.1");
  f.writePackage(current, VERSION);
  f.writePackage(github, "1.26.1", GITHUB_PACKAGE);
  const original = f.options.run;
  f.options.run = async (command, args, settings) => {
    const target = args[args.indexOf("--prefix") + 1];
    if (args[1] === "root" && args.includes("--prefix")) return { status: 0, stdout: `${path.join(target, "node_modules")}\n` };
    if (args[1] === "install" && target === path.join(f.directory, "locked prefix")) { const error = Object.assign(new Error("denied"), { code: "EPERM" }); return { status: 1, error, stderr: "npm error code EPERM" }; }
    if (args[1] === "install" && target === path.join(f.directory, "machine prefix")) { f.calls.push({ kind: "command", command, args, settings }); f.writePackage(outdated, VERSION); return { status: 0, stdout: "" }; }
    return original(command, args, settings);
  };
  const result = await runUpdate({ ...f.options, discoverInstalls: () => [outdated, locked, current, github] });
  assert.equal(result.updated, true);
  assert.deepEqual(result.otherInstalls.map(item => [item.version, item.updated]), [[VERSION, true], ["1.26.1", false], [VERSION, false]]);
  assert.equal(result.otherInstalls[1].code, "EPERM");
  assert.equal(f.installCalls().length, 2);
  assert.match(updateSummary(result), /Another installation stays at 1\.26\.1/);
});

test("the update reports running processes and the relay test from the new version", async t => {
  const f = fixture(t, VERSION);
  const seen = {};
  const result = await runUpdate({ ...f.options, verifyRuntimes: async request => { seen.runtimes = request; return { inspected: true, current: 3, pending: [{ entry: "index.mjs", version: "1.26.1" }] }; },
    verifyRelay: async request => { seen.relay = request.platform; return { state: "ready" }; } });
  assert.equal(seen.runtimes.version, VERSION);
  assert.equal(seen.relay, "win32");
  assert.equal(result.desktopConnectionsVerified, true);
  const summary = updateSummary(result);
  assert.match(summary, /Relay to Codex Desktop tested and working/);
  assert.match(summary, /1 running bridge process\(es\) have not loaded 1\.26\.2 yet: index\.mjs 1\.26\.1/);
  const failed = await runUpdate({ ...f.options, verifyRelay: async () => ({ state: "failed", code: "BRIDGE_ACCOUNT_CHANGED" }) });
  assert.equal(failed.desktopConnectionsVerified, false);
  assert.match(updateSummary(failed), /answered with an error\. \(BRIDGE_ACCOUNT_CHANGED\)/);
});

test("a bridge inside another project is not reported as updated", async t => {
  const f = fixture(t, VERSION);
  const project = path.join(f.directory, "some project");
  const local = path.join(project, "node_modules", "@minhspark", "codex-mcp-bridge");
  f.writePackage(local, "1.26.1");
  fs.writeFileSync(path.join(project, "package.json"), "{}");
  const result = await runUpdate({ ...f.options, discoverInstalls: () => [local] });
  assert.deepEqual(result.otherInstalls, [{ root: local, version: "1.26.1", updated: false, code: "UPDATE_NOT_GLOBAL" }]);
  assert.equal(f.calls.some(({ args }) => args?.includes(project)), false);
});

test("the update asks to restart Antigravity when the live sidecar runs an older version", async t => {
  const f = fixture(t, VERSION);
  const stale = await runUpdate({ ...f.options,
    verifyRuntimes: async () => ({ inspected: true, current: 2, pending: [] }),
    verifySidecar: async () => ({ state: "running", version: "1.26.1" }),
  });
  const summary = updateSummary(stale);
  assert.match(summary, /restart Antigravity/i);
  assert.doesNotMatch(summary, /All 2 running bridge process\(es\) loaded/);

  const current = await runUpdate({ ...f.options,
    verifyRuntimes: async () => ({ inspected: true, current: 2, pending: [] }),
    verifySidecar: async () => ({ state: "running", version: VERSION }),
  });
  assert.doesNotMatch(updateSummary(current), /restart Antigravity/i);
  assert.match(updateSummary(current), /All 2 running bridge process\(es\) loaded/);

  const unverified = await runUpdate({ ...f.options,
    verifyRuntimes: async () => ({ inspected: true, current: 2, pending: [] }),
    verifySidecar: async () => ({ state: "unverified", code: "ANTIGRAVITY_IPC_TIMEOUT" }),
  });
  const unverifiedSummary = updateSummary(unverified);
  assert.match(unverifiedSummary, /could not be verified \(ANTIGRAVITY_IPC_TIMEOUT\)/);
  assert.match(unverifiedSummary, /restart Antigravity/i);
  assert.doesNotMatch(unverifiedSummary, /All 2 running bridge process\(es\) loaded/);
});
