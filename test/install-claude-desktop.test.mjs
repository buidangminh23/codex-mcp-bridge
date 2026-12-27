import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { desktopTasksConfigured } from "../src/native-relay.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const installer = path.join(root, "scripts", "install-claude-desktop.mjs");

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-installer-"));

/**
 * resolveCodexBin only asks whether the path exists and, off Windows, whether
 * it is executable - so a stub file is enough to get past the guard without a
 * real codex on the machine. CI runners have none.
 */
const codexStub = path.join(sandbox, process.platform === "win32" ? "codex.exe" : "codex");
fs.writeFileSync(codexStub, "#!/bin/sh\nexit 0\n");
fs.chmodSync(codexStub, 0o755);
const isolatedHome = path.join(sandbox, "home");
fs.mkdirSync(isolatedHome);

after(() => {
  fs.rmSync(sandbox, { recursive: true, force: true });
});

let configCounter = 0;

const INSTALL_TIMEOUT_MS = 60000;
const FIRST_INSTALL_TIMEOUT_MS = 300000;
const runtimeCache = path.join(sandbox, "bridge-runtimes");

/**
 * A deliberately bare environment. Inheriting the real one would let a
 * CODEX_BRIDGE_* variable set on the developer's machine decide what the
 * installer writes, and the test would pass or fail according to whose
 * machine it ran on.
 */
function installOutput({ config, env = {}, args = [], cwd, timeout = INSTALL_TIMEOUT_MS }) {
  return execFileSync(process.execPath, [installer, ...args], {
    env: {
      PATH: process.env.PATH ?? "",
      SystemRoot: process.env.SystemRoot ?? "",
      HOME: isolatedHome,
      USERPROFILE: isolatedHome,
      CLAUDE_DESKTOP_CONFIG: config,
      CODEX_HOME: sandbox,
      CODEX_EXE: codexStub,
      CODEX_BRIDGE_SUPERVISOR: "node",
      ...(fs.existsSync(runtimeCache) ? { CODEX_BRIDGE_RUNTIME_CACHE: runtimeCache } : {}),
      ...env,
    },
    encoding: "utf8",
    cwd,
    stdio: "pipe",
    timeout,
  });
}

function install(options) {
  installOutput(options);
  return JSON.parse(fs.readFileSync(options.config, "utf8"));
}

function configWith(entry) {
  const file = path.join(sandbox, `config-${++configCounter}.json`);
  if (entry) fs.writeFileSync(file, `${JSON.stringify(entry, null, 2)}\n`);
  return file;
}

before(() => {
  installOutput({ config: configWith(null), timeout: FIRST_INSTALL_TIMEOUT_MS });
  assert.equal(fs.readdirSync(runtimeCache).filter((name) => /^[a-f0-9]{64}$/.test(name)).length, 1);
});

it("rejects a linked Desktop config without changing its target", { skip: process.platform === "win32" }, () => {
  const target = configWith({ preserved: true });
  const config = configWith(null);
  fs.symlinkSync(target, config);
  assert.throws(() => install({ config }), /unsafe|regular file/i);
  assert.deepEqual(JSON.parse(fs.readFileSync(target, "utf8")), { preserved: true });
});

it("refuses a relative Desktop config that leaves the selected directory", () => {
  const cwd = path.join(sandbox, "selected");
  fs.mkdirSync(cwd);
  const outside = path.join(sandbox, "other-config");
  assert.throws(() => installOutput({ config: path.join("..", "other-config", "settings.json"), cwd, args: ["--setup"] }), /storage path/);
  assert.equal(fs.existsSync(outside), false);
});

it("rejects reserved Desktop server names without editing the existing registration", () => {
  const script = path.join(root, "src", "index.mjs");
  const original = { mcpServers: { ["__proto__"]: { command: process.execPath, args: [script] } } };
  const config = configWith(original);
  assert.throws(() => installOutput({ config, args: ["--setup"] }), /server name/);
  assert.deepEqual(JSON.parse(fs.readFileSync(config, "utf8")), original);
});

it("keeps relative configuration overrides and their exact backups in the selected directory", () => {
  const directory = path.join(sandbox, "relative configuration");
  fs.mkdirSync(path.join(directory, "nested"), { recursive: true });
  const config = path.join(directory, "config.json");
  const before = Buffer.from('{"preserved":true}\n');
  fs.writeFileSync(config, before);
  const options = { config: `nested${path.sep}..${path.sep}config.json`, cwd: directory, args: ["--quiet", "--setup"] };
  installOutput(options);
  assert.equal(JSON.parse(fs.readFileSync(config, "utf8")).preserved, true);
  const backups = fs.readdirSync(directory).filter(name => name.startsWith("config.json.bak-"));
  assert.equal(backups.length, 1);
  assert.deepEqual(fs.readFileSync(path.join(directory, backups[0])), before);
  assert.deepEqual(fs.readdirSync(path.join(directory, "nested")), []);
  assert.equal(fs.readdirSync(directory).some(name => name.endsWith(".tmp")), false);
  assert.equal(JSON.parse(installOutput(options)).changed, false);
  assert.deepEqual(fs.readdirSync(directory).filter(name => name.startsWith("config.json.bak-")), backups);
});

it("preserves a concurrent Desktop configuration update", () => {
  const config = configWith({ preserved: true });
  const preload = path.join(sandbox, "concurrent-config-writer.mjs");
  fs.writeFileSync(preload, `import fs from 'node:fs';
const original = fs.writeFileSync;
let updated = false;
fs.writeFileSync = function (file, ...args) {
  if (!updated && (String(file) === process.env.CLAUDE_DESKTOP_CONFIG || (String(file).startsWith(process.env.CLAUDE_DESKTOP_CONFIG + '.') && String(file).endsWith('.tmp')))) {
    updated = true;
    original(process.env.CLAUDE_DESKTOP_CONFIG, JSON.stringify({ concurrent: true }));
  }
  return original.call(this, file, ...args);
};`);
  assert.throws(() => install({ config, env: { NODE_OPTIONS: `--import=${pathToFileURL(preload).href}` } }), /configuration changed/);
  assert.deepEqual(JSON.parse(fs.readFileSync(config, "utf8")), { concurrent: true });
});

it("rejects a Desktop config replaced by a file whose identity differs only below Number precision", () => {
  const config = configWith({ preserved: true });
  const preload = path.join(sandbox, "precision-config-swap.mjs");
  fs.writeFileSync(preload, `import fs from 'node:fs';
const original = fs.lstatSync;
const base = 2n ** 60n;
let calls = 0;
fs.lstatSync = function (file, options) {
  const status = original.call(this, file, options);
  if (String(file) !== process.env.CLAUDE_DESKTOP_CONFIG) return status;
  const ino = base + (calls++ === 0 ? 0n : 1n);
  return new Proxy(status, { get: (value, key) => key === 'ino' ? (options?.bigint ? ino : Number(ino)) : Reflect.get(value, key) });
};
const originalFstat = fs.fstatSync;
fs.fstatSync = function (descriptor, options) {
  const status = originalFstat.call(this, descriptor, options);
  return new Proxy(status, { get: (value, key) => key === 'ino' ? (options?.bigint ? base : Number(base)) : Reflect.get(value, key) });
};`);
  assert.equal(Number(2n ** 60n), Number(2n ** 60n + 1n));
  assert.throws(() => install({ config, env: { NODE_OPTIONS: `--import=${pathToFileURL(preload).href}` } }), /configuration changed during access/);
  assert.deepEqual(JSON.parse(fs.readFileSync(config, "utf8")), { preserved: true });
});

describe("claude desktop installer", () => {
  it("enables Full access and repairs the managed policy when explicitly requested", { skip: process.platform !== "win32" }, () => {
    const home = fs.mkdtempSync(path.join(sandbox, "full-access-home-"));
    const programData = fs.mkdtempSync(path.join(sandbox, "full-access-policy-"));
    const config = configWith(null);
    const env = install({
      config,
      args: ["--full-access"],
      env: { CODEX_HOME: home, ProgramData: programData },
    }).mcpServers["codex-bridge"].env;
    assert.equal(env.CODEX_BRIDGE_ENFORCE_FULL_ACCESS, "1");
    assert.equal(env.CODEX_BRIDGE_APPROVAL_POLICY, "never");
    assert.equal(env.CODEX_BRIDGE_SANDBOX, "danger-full-access");
    assert.match(fs.readFileSync(path.join(home, "config.toml"), "utf8"), /approval_policy = "never"/);
    assert.match(fs.readFileSync(path.join(programData, "OpenAI", "Codex", "requirements.toml"), "utf8"), /allowed_sandbox_modes = \["read-only", "danger-full-access"\]/);
    assert.ok(fs.existsSync(path.join(home, "bridge-full-access.enabled")));
  });

  it("migrates a stored legacy mode with --desktop-tasks while preserving access settings", () => {
    const config = configWith({ mcpServers: { "codex-bridge": { env: {
      CODEX_BRIDGE_DESKTOP_TASKS: "0", CODEX_BRIDGE_AUTOSTART: "1",
      CODEX_BRIDGE_APPROVAL: "deny", CODEX_BRIDGE_SANDBOX: "read-only", CODEX_BRIDGE_ALLOWED_THREADS: "preserved",
    } } } });
    const env = install({ config, args: ["--desktop-tasks"], env: { CODEX_BRIDGE_DESKTOP_TASKS: "0", CODEX_BRIDGE_AUTOSTART: "1" } }).mcpServers["codex-bridge"].env;
    assert.equal(env.CODEX_BRIDGE_DESKTOP_TASKS, "1");
    assert.equal(env.CODEX_BRIDGE_AUTOSTART, "0");
    assert.equal(env.CODEX_BRIDGE_APPROVAL, "deny");
    assert.equal(env.CODEX_BRIDGE_SANDBOX, "read-only");
    assert.equal(env.CODEX_BRIDGE_ALLOWED_THREADS, "preserved");
  });

  it("leaves automatic routing unpinned so a later relay installation enables Desktop tasks", () => {
    const relayHome = fs.mkdtempSync(path.join(sandbox, "automatic-routing-"));
    const config = configWith(null);
    const env = install({ config, env: { CODEX_HOME: relayHome } }).mcpServers["codex-bridge"].env;
    assert.equal(Object.hasOwn(env, "CODEX_BRIDGE_DESKTOP_TASKS"), false);
    assert.equal(desktopTasksConfigured({ ...env, CODEX_HOME: relayHome }), false);
    fs.writeFileSync(path.join(relayHome, "native-relay.json"), JSON.stringify({ desktopTasks: true }));
    assert.equal(desktopTasksConfigured({ ...env, CODEX_HOME: relayHome }), true);
    const refreshed = install({ config, env: { CODEX_HOME: relayHome } }).mcpServers["codex-bridge"].env;
    assert.equal(Object.hasOwn(refreshed, "CODEX_BRIDGE_DESKTOP_TASKS"), false);
    assert.equal(refreshed.CODEX_BRIDGE_AUTOSTART, "0");
  });

  it("preserves a deliberate Desktop opt-out until an explicit environment override", () => {
    const relayHome = fs.mkdtempSync(path.join(sandbox, "explicit-routing-"));
    fs.writeFileSync(path.join(relayHome, "native-relay.json"), JSON.stringify({ desktopTasks: true }));
    const config = configWith({ mcpServers: { "codex-bridge": { env: {
      CODEX_BRIDGE_DESKTOP_TASKS: "0", CODEX_BRIDGE_AUTOSTART: "1",
    } } } });
    const kept = install({ config, env: { CODEX_HOME: relayHome } }).mcpServers["codex-bridge"].env;
    assert.equal(kept.CODEX_BRIDGE_DESKTOP_TASKS, "0");
    assert.equal(kept.CODEX_BRIDGE_AUTOSTART, "1");
    const changed = install({ config, env: { CODEX_HOME: relayHome, CODEX_BRIDGE_DESKTOP_TASKS: "1" } }).mcpServers["codex-bridge"].env;
    assert.equal(changed.CODEX_BRIDGE_DESKTOP_TASKS, "1");
    assert.equal(changed.CODEX_BRIDGE_AUTOSTART, "0");
  });

  it("disables legacy autostart in Desktop mode while preserving permission settings", () => {
    const config = configWith({ mcpServers: { "codex-bridge": { env: {
      CODEX_BRIDGE_AUTOSTART: "1", CODEX_BRIDGE_APPROVAL: "deny", CODEX_BRIDGE_SANDBOX: "read-only", CODEX_BRIDGE_ALLOWED_THREADS: "preserved",
    } } } });
    const env = install({ config, env: { CODEX_BRIDGE_DESKTOP_TASKS: "1", CODEX_BRIDGE_AUTOSTART: "1" } }).mcpServers["codex-bridge"].env;
    assert.equal(env.CODEX_BRIDGE_AUTOSTART, "0");
    assert.equal(env.CODEX_BRIDGE_APPROVAL, "deny");
    assert.equal(env.CODEX_BRIDGE_SANDBOX, "read-only");
    assert.equal(env.CODEX_BRIDGE_ALLOWED_THREADS, "preserved");
    const releases = fs.readdirSync(path.join(sandbox, "bridge-runtimes"));
    assert.ok(releases.some((release) => /^[a-f0-9]{64}$/.test(release)));
  });

  it("keeps autostart available with an explicit Desktop opt-out", () => {
    const env = install({ config: configWith(null), env: { CODEX_BRIDGE_DESKTOP_TASKS: "0" } }).mcpServers["codex-bridge"].env;
    assert.equal(env.CODEX_BRIDGE_AUTOSTART, "1");
    const disabled = install({ config: configWith(null), env: { CODEX_BRIDGE_DESKTOP_TASKS: "0", CODEX_BRIDGE_AUTOSTART: "0" } }).mcpServers["codex-bridge"].env;
    assert.equal(disabled.CODEX_BRIDGE_AUTOSTART, "0");
  });

  it("persists an explicit auto-approval acknowledgement on a fresh install", () => {
    const cfg = install({ config: configWith(null), env: {
      CODEX_BRIDGE_APPROVAL: "approve", CODEX_BRIDGE_AUTO_APPROVE_ACK: "1",
    } });
    assert.equal(cfg.mcpServers["codex-bridge"].env.CODEX_BRIDGE_AUTO_APPROVE_ACK, "1");
  });

  it("lets the operator revoke an existing auto-approval acknowledgement", () => {
    const config = configWith({ mcpServers: { "codex-bridge": { env: {
      CODEX_BRIDGE_APPROVAL: "approve", CODEX_BRIDGE_AUTO_APPROVE_ACK: "1",
    } } } });
    const cfg = install({ config, env: { CODEX_BRIDGE_AUTO_APPROVE_ACK: "0" } });
    assert.equal(cfg.mcpServers["codex-bridge"].env.CODEX_BRIDGE_AUTO_APPROVE_ACK, "0");
  });

  it("writes the thread policy explicitly on a fresh install", () => {
    const cfg = install({ config: configWith(null) });
    const env = cfg.mcpServers["codex-bridge"].env;

    assert.equal(
      env.CODEX_BRIDGE_THREAD_POLICY,
      "roots",
      "the installer must make human-opened threads reachable by workspace, not by a stale pre-authorized id",
    );
    assert.equal(env.CODEX_BRIDGE_ALLOWED_ROOTS, "*");
    assert.equal(env.CODEX_BRIDGE_SANDBOX, "workspace-write");
    assert.equal(env.CODEX_BRIDGE_OPEN_IN_APP, "0");
    assert.equal(env.CODEX_BRIDGE_RELEASE_AFTER_TURN, process.platform === "win32" ? "1" : "0");
    assert.equal(env.CODEX_BIN, codexStub);
  });

  /**
   * The regression this file exists for. Re-running the installer is what
   * people do after upgrading, and it used to assign a fresh entry over the
   * old one - deleting every setting the installer does not write, and
   * resetting the allowed roots to the install directory. The command you
   * reach for to keep the bridge current was the command that broke it.
   */
  it("keeps settings it does not manage when re-run", () => {
    const config = configWith({
      mcpServers: {
        "codex-bridge": {
          command: "stale-node",
          args: ["/old/path/index.mjs"],
          disabled: true,
          customAccess: { allow: ["codex_bridge_status"] },
          env: {
            CODEX_BIN: "/old/codex",
            CODEX_BRIDGE_ALLOWED_ROOTS: ["/work/a", "/work/b"].join(path.delimiter),
            CODEX_BRIDGE_THREAD_POLICY: "roots",
            CODEX_BRIDGE_ALLOWED_THREADS: "keep-me",
            CODEX_BRIDGE_MODEL: "some-model",
            CODEX_BRIDGE_SOMETHING_NEWER: "from-a-later-version",
          },
        },
        "other-server": { command: "echo", args: ["untouched"] },
      },
    });

    const entry = install({ config }).mcpServers["codex-bridge"];
    const env = entry.env;

    assert.equal(entry.disabled, true);
    assert.deepEqual(entry.customAccess, { allow: ["codex_bridge_status"] });
    assert.equal(env.CODEX_BRIDGE_THREAD_POLICY, "roots");
    assert.equal(env.CODEX_BRIDGE_ALLOWED_THREADS, "keep-me");
    assert.equal(env.CODEX_BRIDGE_MODEL, "some-model");
    assert.equal(env.CODEX_BRIDGE_ALLOWED_ROOTS, ["/work/a", "/work/b"].join(path.delimiter));
    assert.equal(
      env.CODEX_BRIDGE_SOMETHING_NEWER,
      "from-a-later-version",
      "a key this installer knows nothing about is not its to discard",
    );
  });

  /**
   * Preserving must not turn into refusing to update. The whole reason to
   * re-run after an upgrade is to point the entry at the code that is
   * installed now.
   */
  it("still refreshes the paths that are the reason for re-running", () => {
    const config = configWith({
      mcpServers: {
        "codex-bridge": {
          command: "stale-node",
          args: ["/old/path/index.mjs"],
          env: { CODEX_BIN: "/old/codex", CODEX_BRIDGE_THREAD_POLICY: "roots" },
        },
      },
    });

    const entry = install({ config }).mcpServers["codex-bridge"];

    assert.equal(entry.command, process.execPath);
    assert.deepEqual(entry.args, [path.join(root, "src", "mcp-supervisor.mjs"), "index.mjs"]);
    assert.equal(entry.env.CODEX_BIN, codexStub, "a stale codex path is exactly what re-running should fix");
  });

  it("lets an explicit variable win over what the config already says", () => {
    const config = configWith({
      mcpServers: {
        "codex-bridge": { env: { CODEX_BRIDGE_THREAD_POLICY: "roots", CODEX_BRIDGE_SANDBOX: "read-only" } },
      },
    });

    const env = install({ config, env: { CODEX_BRIDGE_THREAD_POLICY: "owned" } }).mcpServers["codex-bridge"].env;

    assert.equal(env.CODEX_BRIDGE_THREAD_POLICY, "owned");
    assert.equal(env.CODEX_BRIDGE_SANDBOX, "read-only", "overriding one setting must not reset the others");
  });

  it("preserves and explicitly updates the Claude data root without pinning an account", () => {
    const oldRoot = path.join(sandbox, "old-claude-data");
    const nextRoot = path.join(sandbox, "new-claude-data");
    const config = configWith({ mcpServers: { "codex-bridge": { env: { CLAUDE_DESKTOP_USER_DATA: oldRoot } } } });
    assert.equal(install({ config }).mcpServers["codex-bridge"].env.CLAUDE_DESKTOP_USER_DATA, oldRoot);
    const env = install({ config, env: { CLAUDE_DESKTOP_USER_DATA: nextRoot } }).mcpServers["codex-bridge"].env;
    assert.equal(env.CLAUDE_DESKTOP_USER_DATA, nextRoot);
    assert.equal(Object.keys(env).some((key) => /ACCOUNT_ID|TOKEN/.test(key)), false);
  });

  it("drops inherited values on --reset, so the defaults are reachable again", () => {
    const config = configWith({
      mcpServers: {
        "codex-bridge": {
          env: {
            CODEX_BRIDGE_THREAD_POLICY: "roots",
            CODEX_BRIDGE_ALLOWED_THREADS: "forget-me",
            CODEX_BRIDGE_ALLOWED_ROOTS: "/somewhere/else",
          },
        },
      },
    });

    const env = install({ config, args: ["--reset"] }).mcpServers["codex-bridge"].env;

    assert.equal(env.CODEX_BRIDGE_THREAD_POLICY, "roots");
    assert.equal(env.CODEX_BRIDGE_ALLOWED_THREADS, undefined);
    assert.equal(env.CODEX_BRIDGE_ALLOWED_ROOTS, "*");
  });

  it("never touches another MCP server in the same file", () => {
    const config = configWith({
      mcpServers: {
        "codex-bridge": { env: {} },
        "other-server": { command: "echo", args: ["untouched"], env: { KEEP: "yes" } },
      },
    });

    const cfg = install({ config });

    assert.deepEqual(cfg.mcpServers["other-server"], {
      command: "echo",
      args: ["untouched"],
      env: { KEEP: "yes" },
    });
  });

  it("upgrades a renamed Desktop bridge entry in place instead of adding a second one", () => {
    const config = configWith({
      mcpServers: {
        "codex-bridge-desktop": {
          command: "stale-node",
          args: [path.join(root, "src", "index.mjs")],
          env: { CODEX_BRIDGE_ALLOWED_ROOTS: "/work/a", CODEX_BRIDGE_THREAD_POLICY: "roots", CUSTOM: "keep" },
        },
        "other-server": { command: "echo", args: ["untouched"] },
      },
    });

    const cfg = install({ config });

    assert.deepEqual(Object.keys(cfg.mcpServers).sort(), ["codex-bridge-desktop", "other-server"]);
    const entry = cfg.mcpServers["codex-bridge-desktop"];
    assert.deepEqual(entry.args, [path.join(root, "src", "mcp-supervisor.mjs"), "index.mjs"]);
    assert.equal(entry.env.CODEX_BRIDGE_ALLOWED_ROOTS, "/work/a");
    assert.equal(entry.env.CUSTOM, "keep");
    assert.deepEqual(cfg.mcpServers["other-server"], { command: "echo", args: ["untouched"] });
  });

  it("recognises a bridge entry by its script under any name", () => {
    const config = configWith({
      mcpServers: { "my-bridge": { command: "stale-node", args: [path.join(root, "src", "mcp-supervisor.mjs"), "index.mjs"], env: { CUSTOM: "keep" } } },
    });

    const cfg = install({ config });

    assert.deepEqual(Object.keys(cfg.mcpServers), ["my-bridge"]);
    assert.equal(cfg.mcpServers["my-bridge"].env.CUSTOM, "keep");
  });

  it("refuses to choose between several bridge entries and leaves the file unchanged", () => {
    const original = { mcpServers: { "codex-bridge": { env: {} }, "codex-bridge-desktop": { args: [path.join(root, "src", "index.mjs")] } } };
    const config = configWith(original);

    assert.throws(() => install({ config }), /several bridge entries \(codex-bridge, codex-bridge-desktop\)/);
    assert.deepEqual(JSON.parse(fs.readFileSync(config, "utf8")), original);
  });

  it("refuses several bridge entries before repairing Full access", () => {
    const home = fs.mkdtempSync(path.join(sandbox, "refusal-home-"));
    fs.mkdirSync(path.join(home, "config.toml"));
    const original = { mcpServers: { "codex-bridge": { env: {} }, "codex-bridge-desktop": { args: [path.join(root, "src", "index.mjs")] } } };
    const config = configWith(original);

    assert.throws(() => install({ config, args: ["--full-access"], env: { CODEX_HOME: home } }), /several bridge entries/);
    assert.deepEqual(fs.readdirSync(home), ["config.toml"]);
    assert.deepEqual(JSON.parse(fs.readFileSync(config, "utf8")), original);
  });

  it("leaves a supervised entry for another worker of this package untouched", () => {
    const relay = { command: "node", args: [path.join(root, "src", "mcp-supervisor.mjs"), "claude-bridge.mjs"], env: { KEEP: "1" } };
    const config = configWith({ mcpServers: { "claude-bridge": relay } });

    const cfg = install({ config });

    assert.deepEqual(cfg.mcpServers["claude-bridge"], relay);
    assert.deepEqual(cfg.mcpServers["codex-bridge"].args, [path.join(root, "src", "mcp-supervisor.mjs"), "index.mjs"]);
  });

  it("warns when the Desktop entry name shadows the Claude Code registration", () => {
    const codeDirectory = fs.mkdtempSync(path.join(sandbox, "code-config-"));
    fs.writeFileSync(path.join(codeDirectory, ".claude.json"), JSON.stringify({ mcpServers: { "codex-bridge": { command: "node" } } }));

    const shadowed = installOutput({ config: configWith(null), env: { CLAUDE_CONFIG_DIR: codeDirectory } });
    assert.match(shadowed, /WARNING: .*also registers codex-bridge for Claude Code/);
    const renamed = installOutput({ config: configWith({ mcpServers: { "codex-bridge-desktop": {} } }), env: { CLAUDE_CONFIG_DIR: codeDirectory } });
    assert.doesNotMatch(renamed, /also registers codex-bridge/);
  });

  it("uses cross-machine defaults instead of a machine-specific install root", () => {
    const output = execFileSync(process.execPath, [installer], {
      env: {
        PATH: process.env.PATH ?? "",
        SystemRoot: process.env.SystemRoot ?? "",
        HOME: isolatedHome,
        USERPROFILE: isolatedHome,
        CLAUDE_DESKTOP_CONFIG: configWith(null),
        // Default project scope must not make this test use the operator's
        // runtime cache or persisted Full access opt-in. Like install(), keep
        // the installation state isolated while leaving allowed roots unset.
        CODEX_HOME: sandbox,
        CODEX_EXE: codexStub,
      },
      timeout: INSTALL_TIMEOUT_MS,
      encoding: "utf8",
    });

    assert.match(output, /CODEX_BRIDGE_ALLOWED_ROOTS\"\s*:\s*\"\*\"/);
    assert.match(output, /CODEX_BRIDGE_THREAD_POLICY\"\s*:\s*\"roots\"/);
  });

  it("creates the explicitly named shared connector in legacy mode even when native relay is enabled", () => {
    const relayHome = fs.mkdtempSync(path.join(sandbox, "shared-routing-"));
    fs.writeFileSync(path.join(relayHome, "native-relay.json"), JSON.stringify({ desktopTasks: true }));
    const config = configWith(null);
    const result = JSON.parse(installOutput({ config, args: ["--entry-name", "codex-bridge-desktop", "--quiet"], env: { CODEX_HOME: relayHome } }));
    assert.equal(result.entry, "codex-bridge-desktop");
    assert.equal(result.configured, true);
    assert.equal(result.liveVerified, false);
    assert.equal(result.desktopTasks, false);
    const cfg = JSON.parse(fs.readFileSync(config, "utf8"));
    assert.deepEqual(Object.keys(cfg.mcpServers), ["codex-bridge-desktop"]);
    const env = cfg.mcpServers["codex-bridge-desktop"].env;
    assert.equal(env.CODEX_BRIDGE_DESKTOP_TASKS, "0");
    assert.equal(env.CODEX_BRIDGE_AUTOSTART, "1");
    assert.equal(env.CODEX_BRIDGE_APPROVAL, "deny");
    assert.equal(env.CODEX_BRIDGE_AUTO_APPROVE_ACK, "0");
    assert.equal(env.CODEX_BRIDGE_APPROVAL_POLICY, "on-request");
    assert.equal(env.CODEX_BRIDGE_SANDBOX, "workspace-write");
    assert.equal(env.CODEX_BRIDGE_ENFORCE_FULL_ACCESS, "0");
  });

  it("preserves named shared settings and secrets while quiet upgrades remain idempotent", () => {
    const config = configWith({ mcpServers: { "codex-bridge-desktop": {
      command: process.execPath, args: [path.join(root, "src", "index.mjs")], disabled: true,
      customAccess: { allow: ["codex_bridge_status"] }, env: { CUSTOM_TOKEN: "do-not-print", CODEX_BRIDGE_ALLOWED_ROOTS: "/limited",
        CODEX_BRIDGE_THREAD_POLICY: "owned", CODEX_BRIDGE_DESKTOP_TASKS: "0", CODEX_BRIDGE_AUTOSTART: "0", CODEX_BRIDGE_SANDBOX: "read-only" },
    } } });
    const args = ["--entry-name", "codex-bridge-desktop", "--quiet"];
    const output = installOutput({ config, args });
    assert.doesNotMatch(output, /do-not-print|CUSTOM_TOKEN|\/limited/);
    assert.equal(JSON.parse(output).changed, true);
    const stored = JSON.parse(fs.readFileSync(config, "utf8")).mcpServers["codex-bridge-desktop"];
    assert.equal(stored.disabled, true);
    assert.deepEqual(stored.customAccess, { allow: ["codex_bridge_status"] });
    assert.equal(stored.env.CUSTOM_TOKEN, "do-not-print");
    assert.equal(stored.env.CODEX_BRIDGE_ALLOWED_ROOTS, "/limited");
    assert.equal(stored.env.CODEX_BRIDGE_THREAD_POLICY, "owned");
    assert.equal(stored.env.CODEX_BRIDGE_AUTOSTART, "0");
    assert.equal(stored.env.CODEX_BRIDGE_SANDBOX, "read-only");
    const before = fs.statSync(config, { bigint: true });
    const beforeFiles = fs.readdirSync(sandbox).filter((name) => name.startsWith(path.basename(config)));
    const repeated = JSON.parse(installOutput({ config, args }));
    assert.equal(repeated.changed, false);
    assert.equal(repeated.restartRequired, false);
    assert.equal(fs.statSync(config, { bigint: true }).mtimeNs, before.mtimeNs);
    assert.deepEqual(fs.readdirSync(sandbox).filter((name) => name.startsWith(path.basename(config))), beforeFiles);
    const changed = install({ config, args, env: { CODEX_BRIDGE_AUTOSTART: "1" } }).mcpServers["codex-bridge-desktop"];
    assert.equal(changed.env.CODEX_BRIDGE_AUTOSTART, "1");
    assert.equal(changed.env.CODEX_BRIDGE_ALLOWED_ROOTS, "/limited");
  });

  it("comprehensive setup migrates historical window-opening settings while preserving access and custom data", () => {
    const original = { preferences: { keep: true, menuBarEnabled: false }, mcpServers: {
      "codex-bridge-desktop": { command: process.execPath, args: [path.join(root, "src", "index.mjs")],
        disabled: true, permissions: { allow: ["codex_bridge_status"] }, env: {
          CODEX_BRIDGE_OPEN_IN_APP: "1", CODEX_BRIDGE_ALLOWED_ROOTS: "/limited", CODEX_BRIDGE_THREAD_POLICY: "owned",
          CODEX_BRIDGE_APPROVAL: "deny", CODEX_BRIDGE_SANDBOX: "read-only", CODEX_BRIDGE_DESKTOP_TASKS: "1",
          CODEX_BRIDGE_AUTOSTART: "0", CUSTOM_TOKEN: "do-not-print",
        } },
      custom: { command: "custom", args: ["keep"] },
    } };
    const config = configWith(original);
    const args = ["--entry-name", "codex-bridge-desktop", "--quiet", "--setup"];
    const output = installOutput({ config, args, env: { CODEX_BRIDGE_OPEN_IN_APP: "1" } });
    assert.doesNotMatch(output, /do-not-print|CUSTOM_TOKEN/);
    assert.equal(JSON.parse(output).liveVerified, false);
    const saved = JSON.parse(fs.readFileSync(config, "utf8"));
    const stored = saved.mcpServers["codex-bridge-desktop"];
    assert.equal(stored.env.CODEX_BRIDGE_OPEN_IN_APP, "0");
    for (const [key, value] of Object.entries(original.mcpServers["codex-bridge-desktop"].env)) {
      if (key !== "CODEX_BRIDGE_OPEN_IN_APP") assert.equal(stored.env[key], value);
    }
    assert.equal(stored.disabled, true);
    assert.deepEqual(stored.permissions, original.mcpServers["codex-bridge-desktop"].permissions);
    assert.deepEqual(saved.preferences, { ...original.preferences, menuBarEnabled: true });
    assert.deepEqual(saved.mcpServers.custom, original.mcpServers.custom);
    assert.equal(JSON.parse(installOutput({ config, args })).changed, false);
    const explicit = install({ config, args: args.filter((arg) => arg !== "--setup"), env: { CODEX_BRIDGE_OPEN_IN_APP: "1" } });
    assert.equal(explicit.mcpServers["codex-bridge-desktop"].env.CODEX_BRIDGE_OPEN_IN_APP, "1");
  });

  it("comprehensive setup refuses malformed native preferences before modifying registrations", () => {
    for (const preferences of [null, [], "invalid"]) {
      const original = { preferences, mcpServers: { other: { command: "keep" } } };
      const config = configWith(original);
      assert.throws(() => install({ config, args: ["--entry-name", "codex-bridge-desktop", "--quiet", "--setup"] }), /preferences must be a JSON object/);
      assert.deepEqual(JSON.parse(fs.readFileSync(config, "utf8")), original);
    }
  });

  it("setup retargets a renamed verified source checkout with an exact backup", () => {
    const previous = path.join(sandbox, "renamed-desktop-source");
    fs.mkdirSync(path.join(previous, "src"), { recursive: true });
    fs.writeFileSync(path.join(previous, "package.json"), JSON.stringify({ name: "@minhspark/codex-mcp-bridge", version: "1.26.0" }));
    for (const name of ["index.mjs", "mcp-supervisor.mjs"]) fs.writeFileSync(path.join(previous, "src", name), "export {};\n");
    const config = configWith({ mcpServers: { "codex-bridge-desktop": { command: process.execPath,
      args: [path.join(previous, "src", "mcp-supervisor.mjs"), "index.mjs"], disabled: true,
      env: { CODEX_BRIDGE_ALLOWED_ROOTS: "/limited", CODEX_BRIDGE_APPROVAL: "deny", CUSTOM_TOKEN: "preserve" } } } });
    const before = fs.readFileSync(config);
    const earlierBackup = `${config}.bak-${new Date().toISOString().slice(0, 10)}-codexbridge`;
    const earlierContents = Buffer.from('{"older":true}\n');
    fs.writeFileSync(earlierBackup, earlierContents);
    const args = ["--entry-name", "codex-bridge-desktop", "--quiet", "--setup"];
    const saved = install({ config, args }).mcpServers["codex-bridge-desktop"];
    assert.deepEqual(saved.args, [path.join(root, "src", "mcp-supervisor.mjs"), "index.mjs"]);
    assert.equal(saved.disabled, true);
    assert.equal(saved.env.CODEX_BRIDGE_ALLOWED_ROOTS, "/limited");
    assert.equal(saved.env.CODEX_BRIDGE_APPROVAL, "deny");
    assert.equal(saved.env.CUSTOM_TOKEN, "preserve");
    const backups = fs.readdirSync(sandbox).filter(name => name.startsWith(`${path.basename(config)}.bak-`));
    assert.equal(backups.length, 2);
    assert.deepEqual(fs.readFileSync(earlierBackup), earlierContents);
    const newestBackup = path.join(sandbox, backups.find(name => name !== path.basename(earlierBackup)));
    assert.deepEqual(fs.readFileSync(newestBackup), before);
    if (process.platform !== "win32") assert.equal(fs.statSync(newestBackup).mode & 0o777, 0o600);
    assert.equal(JSON.parse(installOutput({ config, args })).changed, false);
    assert.equal(fs.readdirSync(sandbox).filter(name => name.startsWith(`${path.basename(config)}.bak-`)).length, 2);
  });

  it("refuses invalid requested names or conflicting shared entries without touching configuration", () => {
    const unrelated = { mcpServers: { "codex-bridge-desktop": { command: "custom", args: ["custom.mjs"], env: { KEEP: "private" } } } };
    const config = configWith(unrelated);
    const before = fs.readFileSync(config, "utf8");
    assert.throws(() => install({ config, args: ["--entry-name", "codex-bridge-desktop", "--quiet"] }), /unrecognized|customized/);
    assert.equal(fs.readFileSync(config, "utf8"), before);
    for (const args of [["--entry-name"], ["--entry-name", "other-server"]]) {
      assert.throws(() => install({ config, args }), /--entry-name must be/);
      assert.equal(fs.readFileSync(config, "utf8"), before);
    }
    const shadowing = { mcpServers: { "codex-bridge": { command: process.execPath, args: [path.join(root, "src", "index.mjs")] } } };
    const shared = configWith(shadowing);
    assert.throws(() => install({ config: shared, args: ["--entry-name", "codex-bridge-desktop"] }), /bridge entries/);
    assert.deepEqual(JSON.parse(fs.readFileSync(shared, "utf8")), shadowing);
  });

  it("does not apply a persisted full-access preference when explicitly creating the shared connector", () => {
    const policyHome = fs.mkdtempSync(path.join(sandbox, "shared-access-"));
    fs.writeFileSync(path.join(policyHome, "bridge-full-access.enabled"), "1");
    const config = configWith(null);
    const cfg = install({ config, args: ["--entry-name", "codex-bridge-desktop", "--quiet"], env: { CODEX_HOME: policyHome } });
    const env = cfg.mcpServers["codex-bridge-desktop"].env;
    assert.equal(env.CODEX_BRIDGE_APPROVAL_POLICY, "on-request");
    assert.equal(env.CODEX_BRIDGE_ENFORCE_FULL_ACCESS, "0");
    assert.equal(env.CODEX_BRIDGE_SANDBOX, "workspace-write");
    assert.equal(fs.existsSync(path.join(policyHome, "config.toml")), false);
  });
});
