import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { after, test } from "node:test";
import { applyJsonEdits, installerArguments, planAntigravityInstallation, planOutboundCodexAccount, validateCodexExecutable } from "../scripts/install-antigravity-bridge.mjs";

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "antigravity-installer-"));
const root = path.join(sandbox, "package");
const node = process.execPath;
const entry = path.join(root, "src", "antigravity-bridge.mjs");
const sidecarEntry = path.join(root, "src", "antigravity-sidecar.mjs");
const outboundEntry = path.join(root, "src", "antigravity-outbound-bridge.mjs");
const supervisorEntry = path.join(root, "src", "mcp-supervisor.mjs");
const inboundArgs = [supervisorEntry, "antigravity-bridge.mjs"];
const outboundArgs = [supervisorEntry, "antigravity-outbound-bridge.mjs"];
let sequence = 0;

after(() => {
  const resolved = fs.realpathSync.native(sandbox);
  assert.equal(path.dirname(resolved), fs.realpathSync.native(os.tmpdir()));
  fs.rmSync(resolved, { recursive: true, force: true });
});

function fixture() {
  const home = path.join(sandbox, `home-${++sequence}`);
  fs.mkdirSync(home);
  return { home, codeConfigDir: home, root, node, appData: path.join(home, "roaming") };
}

function write(home, relative, value) {
  const file = path.join(home, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value));
  return file;
}

function read(file) { return JSON.parse(fs.readFileSync(file, "utf8")); }

function previousInstallation(directory) {
  write(directory, "package.json", { name: "@minhspark/codex-mcp-bridge", version: "1.26.0" });
  const source = path.join(directory, "src");
  fs.mkdirSync(source, { recursive: true });
  for (const name of ["antigravity-bridge.mjs", "antigravity-outbound-bridge.mjs", "antigravity-sidecar.mjs", "mcp-supervisor.mjs"]) fs.writeFileSync(path.join(source, name), "export {};\n");
  return source;
}

test("plans both client registrations and an app-managed sidecar without writing files", () => {
  const options = fixture();
  const plan = planAntigravityInstallation(options);
  assert.equal(plan.codex.environment.ANTIGRAVITY_BRIDGE_CALLER, "codex");
  assert.deepEqual(plan.codex.commandArgs, inboundArgs);
  assert.equal(plan.edits.length, 4);
  assert.deepEqual(fs.readdirSync(options.home), []);
  assert.ok(!JSON.stringify(plan).includes("dangerously-skip-permissions"));
});

test("preserves Claude preferences, other servers and bridge-specific settings", () => {
  const options = fixture();
  const file = write(options.home, ".claude.json", {
    theme: "dark",
    projects: { example: { allowedTools: ["Read"] } },
    mcpServers: {
      unrelated: { command: "other" },
      "antigravity-bridge": { command: node, args: [entry], custom: 4, env: { KEEP: "yes", ANTIGRAVITY_BRIDGE_CALLER: "claude" } },
    },
  });
  applyJsonEdits(planAntigravityInstallation({ ...options, targets: ["claude"] }).edits);
  const result = read(file);
  assert.equal(result.theme, "dark");
  assert.deepEqual(result.projects, { example: { allowedTools: ["Read"] } });
  assert.deepEqual(result.mcpServers.unrelated, { command: "other" });
  assert.equal(result.mcpServers["antigravity-bridge"].custom, 4);
  assert.deepEqual(result.mcpServers["antigravity-bridge"].env, { KEEP: "yes", ANTIGRAVITY_BRIDGE_CALLER: "claude" });
  assert.equal(planAntigravityInstallation({ ...options, targets: ["claude"] }).edits.length, 0);
});

test("enables only the owned sidecar and retains native permission configuration", () => {
  const options = fixture();
  const configPath = write(options.home, ".gemini/config/config.json", { sidecars: { other: { enabled: false } }, userSettings: { permissions: "ask" }, plugins: ["existing"] });
  const plan = planAntigravityInstallation({ ...options, targets: ["desktop"] });
  applyJsonEdits(plan.edits);
  assert.deepEqual(read(configPath), { sidecars: { other: { enabled: false }, "codex-bridge": { enabled: true } }, userSettings: { permissions: "ask" }, plugins: ["existing"] });
  const definition = read(path.join(options.home, ".gemini/config/sidecars/codex-bridge/sidecar.json"));
  assert.equal(definition.command, node);
  assert.deepEqual(definition.args, [sidecarEntry]);
  assert.equal(definition.restart_policy, "always");
});

test("automatic setup migrates legacy on-failure restart policy to always idempotently", () => {
  const options = fixture();
  const definitionPath = write(options.home, ".gemini/config/sidecars/codex-bridge/sidecar.json", {
    command: node, args: [sidecarEntry], display_name: "Codex / Claude Antigravity Bridge", restart_policy: "on-failure",
  });
  write(options.home, ".gemini/config/config.json", { sidecars: { "codex-bridge": { enabled: true } } });
  const plan = planAntigravityInstallation({ ...options, targets: ["desktop"], setup: true });
  applyJsonEdits(plan.edits);
  assert.equal(read(definitionPath).restart_policy, "always");
  assert.equal(planAntigravityInstallation({ ...options, targets: ["desktop"], setup: true }).edits.length, 0);
});

test("uses a separate Claude configuration directory without changing the home configuration", () => {
  const options = fixture();
  const homeConfig = write(options.home, ".claude.json", { preserved: true });
  const codeConfigDir = path.join(options.home, "custom-claude");
  const codeConfig = write(codeConfigDir, ".claude.json", { preferences: { theme: "dark" }, mcpServers: { existing: { command: "keep" } } });
  const installOptions = { ...options, codeConfigDir, targets: ["claude"], setup: true };
  const plan = planAntigravityInstallation(installOptions);
  assert.equal(plan.edits.length, 1);
  assert.equal(plan.edits[0].file, codeConfig);
  applyJsonEdits(plan.edits);
  assert.deepEqual(read(homeConfig), { preserved: true });
  assert.deepEqual(read(codeConfig).preferences, { theme: "dark" });
  assert.deepEqual(read(codeConfig).mcpServers.existing, { command: "keep" });
  assert.equal(read(codeConfig).mcpServers["antigravity-bridge"].env.ANTIGRAVITY_BRIDGE_CALLER, "claude");
  assert.equal(planAntigravityInstallation(installOptions).edits.length, 0);
  applyJsonEdits(planAntigravityInstallation({ ...installOptions, remove: true }).edits);
  assert.deepEqual(read(codeConfig).mcpServers, { existing: { command: "keep" } });
  assert.throws(() => planAntigravityInstallation({ ...installOptions, codeConfigDir: "relative" }), /absolute/);
});

test("CLI setup uses the platform home and CLAUDE_CONFIG_DIR on every platform", () => {
  const options = fixture();
  const script = fileURLToPath(new URL("../scripts/install-antigravity-bridge.mjs", import.meta.url));
  const codeConfigDir = path.join(options.home, "custom-claude");
  const unused = path.join(options.home, "unused-home");
  const homes = process.platform === "win32" ? { USERPROFILE: options.home, HOME: unused } : { HOME: options.home, USERPROFILE: unused };
  const output = execFileSync(process.execPath, [script, "--claude", "--desktop", "--setup", "--dry-run"], {
    env: { ...process.env, ...homes, CLAUDE_CONFIG_DIR: codeConfigDir, APPDATA: options.appData },
    encoding: "utf8", windowsHide: true, timeout: 15000,
  });
  const plan = JSON.parse(output);
  assert.ok(plan.files.some((file) => file.path === path.join(codeConfigDir, ".claude.json")));
  assert.ok(plan.files.some((file) => file.path === path.join(options.home, ".gemini", "config", "config.json")));
  assert.deepEqual(fs.readdirSync(options.home), []);
});

test("automatic setup preserves a disabled sidecar and custom display and restart settings", () => {
  const options = fixture();
  const definitionPath = write(options.home, ".gemini/config/sidecars/codex-bridge/sidecar.json", {
    command: node, args: [sidecarEntry], display_name: "Custom bridge name", restart_policy: "never", custom: { keep: true },
  });
  const configPath = write(options.home, ".gemini/config/config.json", { sidecars: { "codex-bridge": { enabled: false, custom: 3 } }, userSettings: { permissions: "ask" } });
  const mcpPath = write(options.home, ".gemini/config/mcp_config.json", { mcpServers: { "agent-bridge": { command: node, args: [outboundEntry], disabled: true, timeoutSeconds: 70 } } });
  const plan = planAntigravityInstallation({ ...options, targets: ["desktop"], setup: true });
  assert.ok(plan.notices.some((notice) => notice.includes("disabled")));
  applyJsonEdits(plan.edits);
  assert.deepEqual(read(configPath), { sidecars: { "codex-bridge": { enabled: false, custom: 3 } }, userSettings: { permissions: "ask" } });
  assert.deepEqual(read(definitionPath), { command: node, args: [sidecarEntry], display_name: "Custom bridge name", restart_policy: "never", custom: { keep: true } });
  assert.equal(read(mcpPath).mcpServers["agent-bridge"].disabled, true);
  assert.equal(read(mcpPath).mcpServers["agent-bridge"].timeoutSeconds, 70);
  assert.equal(planAntigravityInstallation({ ...options, targets: ["desktop"], setup: true }).edits.length, 0);
  applyJsonEdits(planAntigravityInstallation({ ...options, targets: ["desktop"] }).edits);
  assert.equal(read(configPath).sidecars["codex-bridge"].enabled, true);
});

test("setup enables the existing Windows background preference and preserves native account and permission settings", () => {
  const options = { ...fixture(), targets: ["desktop"], setup: true, platform: "win32" };
  const original = { runInBackground: "false", account: { token: "private" }, permissions: { tools: "ask" }, custom: 5 };
  const storage = write(options.appData, "Antigravity/app_storage.json", original);
  const plan = planAntigravityInstallation(options);
  assert.deepEqual(read(storage), original);
  assert.equal(plan.backgroundPreference.status, "planned");
  assert.equal(plan.backgroundPreference.liveVerified, false);
  assert.equal(plan.edits.filter((edit) => edit.file === storage).length, 1);
  applyJsonEdits(plan.edits);
  assert.deepEqual(read(storage), { ...original, runInBackground: "true" });
  const repeated = planAntigravityInstallation(options);
  assert.equal(repeated.backgroundPreference.status, "configured");
  assert.equal(repeated.edits.length, 0);
  applyJsonEdits(planAntigravityInstallation({ ...options, remove: true }).edits);
  assert.deepEqual(read(storage), { ...original, runInBackground: "true" });
});

test("setup reports missing or unverified native background preferences without creating or guessing native files", () => {
  for (const platform of ["win32", "darwin", "linux"]) {
    const options = { ...fixture(), targets: ["desktop"], setup: true, platform };
    const plan = planAntigravityInstallation(options);
    assert.equal(plan.backgroundPreference.status, "unavailable");
    assert.equal(plan.backgroundPreference.liveVerified, false);
    assert.ok(plan.notices.some((notice) => /background/.test(notice)));
    assert.ok(!plan.edits.some((edit) => edit.file.includes("app_storage")));
    applyJsonEdits(plan.edits);
    assert.equal(fs.existsSync(options.appData), false);
  }
  const options = { ...fixture(), targets: ["desktop"], setup: true, platform: "win32", appData: "relative" };
  assert.match(planAntigravityInstallation(options).backgroundPreference.detail, /absolute APPDATA/);
});

test("native background preferences change only during explicit comprehensive setup", () => {
  const options = { ...fixture(), targets: ["desktop"], platform: "win32" };
  const original = { runInBackground: "false", custom: "keep" };
  const storage = write(options.appData, "Antigravity/app_storage.json", original);
  const plan = planAntigravityInstallation(options);
  assert.equal(plan.backgroundPreference, null);
  assert.ok(!plan.edits.some((edit) => edit.file === storage));
  applyJsonEdits(plan.edits);
  assert.deepEqual(read(storage), original);
  for (const platform of ["darwin", "linux"]) {
    const unsupported = planAntigravityInstallation({ ...options, setup: true, platform });
    assert.equal(unsupported.backgroundPreference.status, "unavailable");
    assert.ok(!unsupported.edits.some((edit) => edit.file === storage));
  }
});

test("setup refuses unsafe native preferences and detects concurrent changes before applying any registration", () => {
  const options = { ...fixture(), targets: ["desktop"], setup: true, platform: "win32" };
  const storage = write(options.appData, "Antigravity/app_storage.json", { runInBackground: "false" });
  const alias = path.join(options.home, "native-alias.json");
  fs.linkSync(storage, alias);
  assert.throws(() => planAntigravityInstallation(options), /Unsafe configuration/);
  assert.equal(fs.existsSync(path.join(options.home, ".gemini")), false);
  fs.unlinkSync(alias);
  const plan = planAntigravityInstallation(options);
  fs.writeFileSync(storage, JSON.stringify({ runInBackground: "false", concurrent: true }));
  assert.throws(() => applyJsonEdits(plan.edits), /changed while preparing/);
  assert.deepEqual(read(storage), { runInBackground: "false", concurrent: true });
  assert.equal(fs.existsSync(path.join(options.home, ".gemini")), false);
});

test("malformed native preferences report a static diagnostic without exposing file paths or JSON", () => {
  for (const text of ["null", "[]", "true", "42", '"private-native-value"', '{"private-native-value":']) {
    const options = { ...fixture(), targets: ["desktop"], setup: true, platform: "win32" };
    const storage = write(options.appData, "Antigravity/app_storage.json", {});
    fs.writeFileSync(storage, text);
    assert.throws(() => planAntigravityInstallation(options), {
      message: "Invalid Antigravity native preferences: expected a JSON object.",
    });
    assert.equal(fs.readFileSync(storage, "utf8"), text);
    assert.equal(fs.existsSync(path.join(options.home, ".gemini")), false);
  }
});

test("malformed native preferences stay sanitized during concurrency checks and readback", (t) => {
  const options = { ...fixture(), targets: ["desktop"], setup: true, platform: "win32" };
  const storage = write(options.appData, "Antigravity/app_storage.json", { runInBackground: "false" });
  const plan = planAntigravityInstallation(options);
  const invalid = '{"private-native-value":';
  fs.writeFileSync(storage, invalid);
  assert.throws(() => applyJsonEdits(plan.edits), { message: "Invalid Antigravity native preferences: expected a JSON object." });
  assert.equal(fs.existsSync(path.join(options.home, ".gemini")), false);
  fs.writeFileSync(storage, JSON.stringify({ runInBackground: "false" }));
  const updated = planAntigravityInstallation(options);
  const originalRename = fs.renameSync;
  t.mock.method(fs, "renameSync", function (source, destination) {
    const result = originalRename.call(fs, source, destination);
    if (destination === storage) fs.writeFileSync(storage, invalid);
    return result;
  });
  assert.throws(() => applyJsonEdits(updated.edits), { message: "Invalid Antigravity native preferences: expected a JSON object." });
  assert.equal(fs.readFileSync(storage, "utf8"), invalid);
});

test("CLI malformed native preferences retain a static setup-compatible stderr diagnostic", { skip: process.platform !== "win32" }, () => {
  const options = fixture();
  const storage = write(options.appData, "Antigravity/app_storage.json", {});
  const script = fileURLToPath(new URL("../scripts/install-antigravity-bridge.mjs", import.meta.url));
  for (const text of ['["private-native-value"]', '{"private-native-value":']) {
    fs.writeFileSync(storage, text);
    const result = spawnSync(process.execPath, [script, "--desktop", "--setup"], {
      env: { ...process.env, HOME: options.home, USERPROFILE: options.home, APPDATA: options.appData },
      encoding: "utf8", windowsHide: true, timeout: 15000,
    });
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.equal(result.stderr.trim(), "Invalid Antigravity native preferences: expected a JSON object.");
    assert.equal(fs.existsSync(path.join(options.home, ".gemini")), false);
  }
});

test("CLI setup reports saved background settings separately from live activation without disclosing native values", { skip: process.platform !== "win32" }, () => {
  const options = fixture();
  const storage = write(options.appData, "Antigravity/app_storage.json", { runInBackground: "false", accountToken: "do-not-print" });
  const script = fileURLToPath(new URL("../scripts/install-antigravity-bridge.mjs", import.meta.url));
  const invocation = `import {runAntigravityInstaller} from ${JSON.stringify(pathToFileURL(script).href)}; runAntigravityInstaller(['--desktop','--setup'],{prepareRuntime:()=>{}});`;
  const output = execFileSync(process.execPath, ["--input-type=module", "--eval", invocation], {
    env: { ...process.env, HOME: options.home, USERPROFILE: options.home, APPDATA: options.appData, CODEX_HOME: path.join(options.home, ".codex"), CODEX_BRIDGE_RUNTIME_CACHE: path.join(options.home, "runtime") },
    encoding: "utf8", windowsHide: true, timeout: 15000,
  });
  const result = JSON.parse(output);
  assert.equal(result.configured, true);
  assert.equal(result.liveVerified, false);
  assert.equal(result.backgroundPreference.status, "configured");
  assert.equal(result.backgroundPreference.liveVerified, false);
  assert.doesNotMatch(output, /accountToken|do-not-print|reopen|Restart|Reload/);
  assert.deepEqual(read(storage), { runInBackground: "true", accountToken: "do-not-print" });
});

test("prepares each effective supervised runtime before writing native registrations", () => {
  const options = fixture();
  const script = new URL("../scripts/install-antigravity-bridge.mjs", import.meta.url).href;
  const cache = path.join(options.home, "runtime");
  const invocation = `
    import fs from 'node:fs';
    import path from 'node:path';
    import assert from 'node:assert/strict';
    import {runAntigravityInstaller} from ${JSON.stringify(script)};
    const caches=[];
    runAntigravityInstaller(['--claude','--desktop','--setup'],{prepareRuntime(root,{cache}) {
      assert.ok(path.isAbsolute(root));
      assert.equal(fs.existsSync(path.join(process.env.HOME,'.claude.json')),false);
      assert.equal(fs.existsSync(path.join(process.env.HOME,'.gemini')),false);
      caches.push(cache);
    }});
    console.log(JSON.stringify(caches));
  `;
  const output = execFileSync(process.execPath, ["--input-type=module", "--eval", invocation], {
    env: { ...process.env, HOME: options.home, USERPROFILE: options.home, CLAUDE_CONFIG_DIR: options.home, APPDATA: options.appData, CODEX_BRIDGE_RUNTIME_CACHE: cache },
    encoding: "utf8", windowsHide: true, timeout: 15000,
  });
  assert.deepEqual(JSON.parse(output.trim().split("\n").at(-1)), [cache]);
  assert.equal(read(path.join(options.home, ".claude.json")).mcpServers["antigravity-bridge"].args[1], "antigravity-bridge.mjs");
  assert.equal(read(path.join(options.home, ".gemini/config/mcp_config.json")).mcpServers["agent-bridge"].args[1], "antigravity-outbound-bridge.mjs");
});

test("failed runtime preparation leaves both native configurations untouched", () => {
  const options = fixture();
  const script = new URL("../scripts/install-antigravity-bridge.mjs", import.meta.url).href;
  const invocation = `import {runAntigravityInstaller} from ${JSON.stringify(script)}; runAntigravityInstaller(['--claude','--desktop','--setup'],{prepareRuntime(){throw new Error('fixture preparation failed');}});`;
  const result = spawnSync(process.execPath, ["--input-type=module", "--eval", invocation], {
    env: { ...process.env, HOME: options.home, USERPROFILE: options.home, CLAUDE_CONFIG_DIR: options.home, APPDATA: options.appData, CODEX_BRIDGE_RUNTIME_CACHE: path.join(options.home, "runtime") },
    encoding: "utf8", windowsHide: true, timeout: 15000,
  });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /fixture preparation failed/);
  assert.deepEqual(fs.readdirSync(options.home), []);
});

test("runtime preparation honors preserved per-entry cache overrides", () => {
  const options = fixture();
  const cache = path.join(options.home, "custom-runtime");
  write(options.home, ".claude.json", { mcpServers: { "antigravity-bridge": { command: node, args: [entry], env: { CODEX_BRIDGE_RUNTIME_CACHE: cache } } } });
  const codexExisting = { transport: { type: "stdio", command: node, args: [entry], env: { ANTIGRAVITY_BRIDGE_CALLER: "codex", CODEX_BRIDGE_RUNTIME_CACHE: cache } } };
  const plan = planAntigravityInstallation({ ...options, codexExisting });
  assert.ok(plan.runtimeCaches.includes(cache));
  assert.equal(plan.runtimeCaches.length, 2);
});

test("rejects occupied registration and sidecar names before writing any file", () => {
  for (const target of ["claude", "desktop"]) {
    const options = fixture();
    const file = target === "claude"
      ? write(options.home, ".claude.json", { mcpServers: { "antigravity-bridge": { command: "node", args: ["some-other-bridge.mjs"] } } })
      : write(options.home, ".gemini/config/sidecars/codex-bridge/sidecar.json", { command: "node", args: ["unrelated.mjs"] });
    const before = fs.readFileSync(file, "utf8");
    assert.throws(() => planAntigravityInstallation({ ...options, targets: [target] }), /different entrypoint/);
    assert.equal(fs.readFileSync(file, "utf8"), before);
  }
});

test("setup migrates renamed package registrations and saves exact backups", () => {
  const options = fixture();
  const previous = path.join(options.home, "bridge-checkout-old");
  previousInstallation(previous);
  const codexExisting = { disabled_tools: ["send_to_antigravity"], enabled: false, transport: { type: "stdio", command: node,
    args: [path.join(previous, "src", "antigravity-bridge.mjs")], env: { ANTIGRAVITY_BRIDGE_CALLER: "codex" } } };
  const files = [
    write(options.home, ".claude.json", { keep: "value", mcpServers: { "antigravity-bridge": { command: node, args: [path.join(previous, "src", "mcp-supervisor.mjs"), "antigravity-bridge.mjs"], disabled: true, env: { CUSTOM: "preserve" } } } }),
    write(options.home, ".gemini/config/mcp_config.json", { mcpServers: { "agent-bridge": { command: node, args: [path.join(previous, "src", "antigravity-outbound-bridge.mjs")], disabled: true, timeoutSeconds: 90 } } }),
    write(options.home, ".gemini/config/sidecars/codex-bridge/sidecar.json", { command: node, args: [path.join(previous, "src", "antigravity-sidecar.mjs")], restart_policy: "never", display_name: "Preserved" }),
  ];
  write(options.home, ".gemini/config/config.json", { sidecars: { "codex-bridge": { enabled: false } }, permissions: { mode: "ask" } });
  const originals = files.map(file => fs.readFileSync(file));
  const plan = planAntigravityInstallation({ ...options, setup: true, codexExisting });
  assert.equal(plan.codex.mode, "retarget");
  assert.deepEqual(plan.codex.commandArgs, inboundArgs);
  applyJsonEdits(plan.edits);
  for (const [index, file] of files.entries()) {
    const backups = fs.readdirSync(path.dirname(file)).filter(name => name.startsWith(`${path.basename(file)}.backup-`));
    assert.equal(backups.length, 1);
    assert.deepEqual(fs.readFileSync(path.join(path.dirname(file), backups[0])), originals[index]);
  }
  assert.equal(read(files[0]).mcpServers["antigravity-bridge"].disabled, true);
  assert.equal(read(files[0]).mcpServers["antigravity-bridge"].env.CUSTOM, "preserve");
  assert.equal(read(files[1]).mcpServers["agent-bridge"].timeoutSeconds, 90);
  assert.equal(read(files[2]).restart_policy, "never");
  const repeated = planAntigravityInstallation({ ...options, setup: true, codexExisting });
  assert.equal(repeated.edits.length, 0);
  applyJsonEdits(repeated.edits);
  assert.equal(fs.readdirSync(path.dirname(files[0])).filter(name => name.startsWith(".claude.json.backup-")).length, 1);
});

test("setup repairs only a plain orphan sidecar preference and preserves its disabled state", () => {
  for (const settings of [{}, { enabled: true }, { enabled: false }]) {
    const options = fixture();
    const file = write(options.home, ".gemini/config/config.json", { sidecars: { "codex-bridge": settings, unrelated: { enabled: true } }, permissions: { tools: "ask" } });
    const plan = planAntigravityInstallation({ ...options, targets: ["desktop"], setup: true });
    applyJsonEdits(plan.edits);
    assert.equal(read(file).sidecars["codex-bridge"].enabled, settings.enabled ?? true);
    assert.deepEqual(read(file).sidecars.unrelated, { enabled: true });
    assert.deepEqual(read(file).permissions, { tools: "ask" });
    assert.deepEqual(read(path.join(options.home, ".gemini/config/sidecars/codex-bridge/sidecar.json")).args, [sidecarEntry]);
    assert.equal(planAntigravityInstallation({ ...options, targets: ["desktop"], setup: true }).edits.length, 0);
  }
});

test("orphan sidecar custom settings remain unchanged with targeted recovery guidance", () => {
  for (const settings of [{ enabled: "false" }, { enabled: false, builtin: true }, { enabled: true, custom: 1 }]) {
    const options = fixture();
    const file = write(options.home, ".gemini/config/config.json", { sidecars: { "codex-bridge": settings } });
    const before = fs.readFileSync(file);
    assert.throws(() => planAntigravityInstallation({ ...options, targets: ["desktop"], setup: true }), /SETUP_SIDECAR_DEFINITION_MISSING.*config\.json.*sidecar\.json/);
    assert.deepEqual(fs.readFileSync(file), before);
    assert.equal(fs.existsSync(path.join(options.home, ".gemini/config/mcp_config.json")), false);
  }
});

test("refuses a conflicting configured caller identity", () => {
  const options = fixture();
  write(options.home, ".claude.json", { mcpServers: { "antigravity-bridge": { command: node, args: [entry], env: { ANTIGRAVITY_BRIDGE_CALLER: "codex" } } } });
  assert.throws(() => planAntigravityInstallation({ ...options, targets: ["claude"] }), /conflicting caller identity/);
});

test("retargets recognized Codex entries without resetting custom settings", () => {
  const options = fixture();
  const codexExisting = { enabled: false, disabled_tools: ["send_to_antigravity"], tool_timeout_sec: 90, transport: { type: "stdio", command: node, args: [entry], env: { ANTIGRAVITY_BRIDGE_CALLER: "codex", CUSTOM: "yes" }, cwd: options.home } };
  const plan = planAntigravityInstallation({ ...options, targets: ["codex"], codexExisting });
  assert.equal(plan.codex.mode, "retarget");
  assert.equal(plan.codex.environment.CUSTOM, "yes");
  assert.equal(codexExisting.enabled, false);
  assert.deepEqual(codexExisting.disabled_tools, ["send_to_antigravity"]);
  assert.throws(() => planAntigravityInstallation({ ...options, targets: ["codex"], codexExisting: { transport: { type: "http", url: "http://localhost" } } }), /not stdio/);
});

test("automatic setup migrates recognized package entries and preserves existing access settings", () => {
  const options = fixture();
  const source = previousInstallation(path.join(options.home, "tools", "codex-mcp-bridge"));
  const oldEntry = path.join(source, "antigravity-bridge.mjs");
  const codexExisting = { enabled: false, disabled_tools: ["send_to_antigravity"], tool_timeout_sec: 90, transport: { type: "stdio", command: node, args: [oldEntry], env: { ANTIGRAVITY_BRIDGE_CALLER: "codex", CUSTOM: "yes" }, cwd: options.home } };
  const originalCodex = structuredClone(codexExisting);
  const claudePath = write(options.home, ".claude.json", { mcpServers: { "antigravity-bridge": { command: node, args: [oldEntry], disabled: true, custom: 4, env: { ANTIGRAVITY_BRIDGE_CALLER: "claude", CUSTOM: "yes" } } } });
  const outboundPath = write(options.home, ".gemini/config/mcp_config.json", { mcpServers: { "agent-bridge": { command: node, args: [path.join(source, "antigravity-outbound-bridge.mjs")], disabled: true, timeoutSeconds: 70, env: { CUSTOM: "yes" } } } });
  const definitionPath = write(options.home, ".gemini/config/sidecars/codex-bridge/sidecar.json", { command: node, args: [path.join(source, "antigravity-sidecar.mjs")], display_name: "Saved name", restart_policy: "never", env: { CUSTOM: "yes" } });
  const settingsPath = write(options.home, ".gemini/config/config.json", { sidecars: { "codex-bridge": { enabled: false } }, userSettings: { permissions: "ask" } });
  const plan = planAntigravityInstallation({ ...options, setup: true, codexExisting });
  assert.equal(plan.codex.mode, "retarget");
  assert.deepEqual(plan.codex.commandArgs, inboundArgs);
  assert.deepEqual(plan.codex.environment, codexExisting.transport.env);
  assert.deepEqual(codexExisting, originalCodex);
  applyJsonEdits(plan.edits);
  assert.deepEqual(read(claudePath).mcpServers["antigravity-bridge"], { type: "stdio", command: node, args: inboundArgs, disabled: true, custom: 4, env: { ANTIGRAVITY_BRIDGE_CALLER: "claude", CUSTOM: "yes" } });
  assert.deepEqual(read(outboundPath).mcpServers["agent-bridge"], { command: node, args: outboundArgs, disabled: true, timeoutSeconds: 70, env: { CUSTOM: "yes" } });
  assert.deepEqual(read(definitionPath), { command: node, args: [sidecarEntry], display_name: "Saved name", restart_policy: "never", env: { CUSTOM: "yes" } });
  assert.deepEqual(read(settingsPath), { sidecars: { "codex-bridge": { enabled: false } }, userSettings: { permissions: "ask" } });
  assert.equal(planAntigravityInstallation({ ...options, setup: true, codexExisting }).edits.length, 0);
  for (const mode of [{}, { setup: true, remove: true }]) {
    assert.throws(() => planAntigravityInstallation({ ...options, ...mode, targets: ["codex"], codexExisting }), /different entrypoint/);
  }
});

test("managed Antigravity registrations remain idempotent and migrate recognized supervisor paths", () => {
  const options = fixture();
  const previous = path.join(previousInstallation(path.join(options.home, "previous", "codex-mcp-bridge")), "mcp-supervisor.mjs");
  const codexExisting = { disabled_tools: ["start_antigravity_cli_session"], transport: { type: "stdio", command: node, args: [previous, "antigravity-bridge.mjs"], env: { ANTIGRAVITY_BRIDGE_CALLER: "codex" } } };
  const claudePath = write(options.home, ".claude.json", { mcpServers: { "antigravity-bridge": { command: node, args: [previous, "antigravity-bridge.mjs"], disabled: true } } });
  const outboundPath = write(options.home, ".gemini/config/mcp_config.json", { mcpServers: { "agent-bridge": { command: node, args: [previous, "antigravity-outbound-bridge.mjs"], disabledTools: ["send_to_agent_task"] }, other: { command: "keep" } } });
  const plan = planAntigravityInstallation({ ...options, setup: true, codexExisting });
  assert.deepEqual(plan.codex.commandArgs, inboundArgs);
  assert.equal(plan.supervisorEntry, supervisorEntry);
  assert.match(plan.notices.join("\n"), /until the host reconnects normally/);
  applyJsonEdits(plan.edits);
  assert.deepEqual(read(claudePath).mcpServers["antigravity-bridge"].args, inboundArgs);
  assert.equal(read(claudePath).mcpServers["antigravity-bridge"].disabled, true);
  assert.deepEqual(read(outboundPath).mcpServers["agent-bridge"].args, outboundArgs);
  assert.deepEqual(read(outboundPath).mcpServers["agent-bridge"].disabledTools, ["send_to_agent_task"]);
  assert.equal(planAntigravityInstallation({ ...options, setup: true }).edits.length, 0);
  applyJsonEdits(planAntigravityInstallation({ ...options, targets: ["claude", "desktop"], remove: true }).edits);
  assert.deepEqual(read(outboundPath).mcpServers, { other: { command: "keep" } });
});

test("supervised entry collisions fail without touching either native configuration", () => {
  for (const args of [
    [supervisorEntry, "index.mjs"],
    [supervisorEntry, "antigravity-outbound-bridge.mjs"],
    [supervisorEntry, "antigravity-bridge.mjs", "--extra"],
    [path.join(sandbox, "foreign", "mcp-supervisor.mjs"), "antigravity-bridge.mjs"],
  ]) {
    const options = fixture();
    const file = write(options.home, ".claude.json", { mcpServers: { "antigravity-bridge": { command: node, args } } });
    const before = fs.readFileSync(file, "utf8");
    assert.throws(() => planAntigravityInstallation({ ...options, targets: ["claude", "desktop"], setup: true }), /different entrypoint/);
    assert.equal(fs.readFileSync(file, "utf8"), before);
    assert.equal(fs.existsSync(path.join(options.home, ".gemini")), false);
  }
});

test("automatic setup refuses unknown package paths, scripts, launchers and extra arguments before writing", () => {
  const source = previousInstallation(path.join(sandbox, "previous", "codex-mcp-bridge"));
  const cases = [
    { command: "python", args: [path.join(source, "antigravity-bridge.mjs")] },
    { command: path.join(sandbox, "custom-launcher"), args: [path.join(source, "antigravity-bridge.mjs")] },
    { command: node, args: [path.join(source, "antigravity-bridge.mjs"), "--custom"] },
    { command: node, args: [path.join(source, "antigravity-sidecar.mjs")] },
    { command: node, args: [path.join(sandbox, "other-package", "src", "antigravity-bridge.mjs")] },
    { command: node, args: [path.join("codex-mcp-bridge", "src", "antigravity-bridge.mjs")] },
    { command: "custom-wrapper", args: [entry] },
    { command: node, args: [path.join(sandbox, "missing", "codex-mcp-bridge", "src", "antigravity-bridge.mjs")] },
  ];
  for (const existing of cases) {
    const options = fixture();
    const config = write(options.home, ".claude.json", { mcpServers: { "antigravity-bridge": existing } });
    const before = fs.readFileSync(config, "utf8");
    assert.throws(() => planAntigravityInstallation({ ...options, targets: ["claude", "desktop"], setup: true }), /different entrypoint|different launcher/);
    assert.equal(fs.readFileSync(config, "utf8"), before);
    assert.equal(fs.existsSync(path.join(options.home, ".gemini")), false);
  }
});

test("rejects a concurrently changed configuration before applying the plan", () => {
  const options = fixture();
  const file = write(options.home, ".claude.json", { keep: true });
  const plan = planAntigravityInstallation({ ...options, targets: ["claude", "desktop"] });
  fs.writeFileSync(file, JSON.stringify({ concurrent: true }));
  assert.throws(() => applyJsonEdits(plan.edits), /Configuration changed/);
  assert.deepEqual(read(file), { concurrent: true });
  assert.equal(fs.existsSync(path.join(options.home, ".gemini")), false);
});

test("removes only owned entries and leaves delivery data intact", () => {
  const options = fixture();
  write(options.home, ".claude.json", { mcpServers: { other: { command: "other" } } });
  applyJsonEdits(planAntigravityInstallation({ ...options, targets: ["claude", "desktop"] }).edits);
  const receipt = write(options.home, ".codex/antigravity-bridge/delivery.json", { status: "unknown" });
  const removal = planAntigravityInstallation({ ...options, targets: ["claude", "desktop"], remove: true });
  applyJsonEdits(removal.edits);
  assert.deepEqual(read(path.join(options.home, ".claude.json")), { mcpServers: { other: { command: "other" } } });
  assert.deepEqual(read(receipt), { status: "unknown" });
  assert.equal(fs.existsSync(path.join(options.home, ".gemini/config/sidecars/codex-bridge/sidecar.json")), false);
  assert.equal(planAntigravityInstallation({ ...options, targets: ["claude", "desktop"], remove: true }).edits.length, 0);
});

test("argument parsing supports selected targets and rejects typos", () => {
  assert.deepEqual(installerArguments(["--desktop", "--claude", "--dry-run"]), { targets: ["claude", "desktop"], dryRun: true, remove: false, setup: false, help: false });
  assert.equal(installerArguments(["--all", "--setup"]).setup, true);
  assert.equal(installerArguments([]).targets.length, 3);
  assert.throws(() => installerArguments(["--dangerously-skip-permissions"]), /Unknown option/);
});

test("rejects symlinked JSON configuration", { skip: process.platform === "win32" }, () => {
  const options = fixture();
  const target = write(options.home, "original.json", { keep: true });
  fs.symlinkSync(target, path.join(options.home, ".claude.json"));
  assert.throws(() => planAntigravityInstallation({ ...options, targets: ["claude"] }), /Unsafe configuration/);
  assert.deepEqual(read(target), { keep: true });
});

test("rejects a configuration path replaced after opening before reading", (t) => {
  const options = fixture();
  const file = write(options.home, ".claude.json", { original: true });
  const replacement = write(options.home, "replacement.json", { replaced: true });
  const originalLstat = fs.lstatSync;
  const originalRead = fs.readSync;
  let swapped = false;
  let reads = 0;
  t.mock.method(fs, "readSync", function (...args) {
    reads++;
    return originalRead.apply(fs, args);
  });
  t.mock.method(fs, "lstatSync", function (target, ...args) {
    if (target === file && !swapped) {
      swapped = true;
      fs.renameSync(file, path.join(options.home, "original.json"));
      fs.renameSync(replacement, file);
    }
    return originalLstat.call(fs, target, ...args);
  });
  assert.throws(() => planAntigravityInstallation({ ...options, targets: ["claude"] }), /changed while opening/);
  assert.equal(swapped, true);
  assert.equal(reads, 0);
  assert.deepEqual(read(file), { replaced: true });
});

test("rejects a configuration changed while reading its open descriptor", (t) => {
  const options = fixture();
  const file = write(options.home, ".claude.json", { original: true });
  const originalRead = fs.readSync;
  let changed = false;
  t.mock.method(fs, "readSync", function (...args) {
    const length = originalRead.apply(fs, args);
    if (!changed) {
      changed = true;
      fs.appendFileSync(file, " ");
    }
    return length;
  });
  assert.throws(() => planAntigravityInstallation({ ...options, targets: ["claude"] }), /changed while reading/);
  assert.equal(changed, true);
});

test("rejects hardlinked and oversized configuration files before reading", () => {
  for (const kind of ["hardlink", "oversized"]) {
    const options = fixture();
    const file = write(options.home, ".claude.json", { original: true });
    if (kind === "hardlink") fs.linkSync(file, path.join(options.home, "shared.json"));
    else fs.truncateSync(file, 16 * 1024 * 1024 + 1);
    assert.throws(() => planAntigravityInstallation({ ...options, targets: ["claude"] }), /Unsafe configuration/);
  }
});

test("requires an absolute existing executable and rejects Windows shell scripts", () => {
  const options = fixture();
  assert.equal(validateCodexExecutable(process.execPath), fs.realpathSync.native(process.execPath));
  assert.throws(() => validateCodexExecutable("codex"), /absolute native executable/);
  assert.throws(() => validateCodexExecutable(options.home), /regular file/);
  assert.throws(() => validateCodexExecutable(path.join(options.home, "missing.exe")), /ENOENT/);
  for (const extension of ["cmd", "bat", "ps1", "js"]) {
    const script = path.join(options.home, `codex.${extension}`);
    fs.writeFileSync(script, "untrusted script");
    assert.throws(() => validateCodexExecutable(script, { platform: "win32" }), /not a shell script/);
  }
  const native = path.join(options.home, "custom codex.exe");
  fs.writeFileSync(native, "fixture");
  assert.equal(validateCodexExecutable(native, { platform: "win32" }), fs.realpathSync.native(native));
});

test("desktop installs the native outbound MCP without claiming a foreign caller identity", () => {
  const options = fixture();
  const config = write(options.home, ".gemini/config/mcp_config.json", { custom: { keep: true }, mcpServers: { filesystem: { command: "filesystem", args: ["root"] } } });
  const plan = planAntigravityInstallation({ ...options, targets: ["desktop"] });
  assert.equal(plan.outboundEntry, outboundEntry);
  applyJsonEdits(plan.edits);
  const value = read(config);
  assert.deepEqual(value.custom, { keep: true });
  assert.deepEqual(value.mcpServers.filesystem, { command: "filesystem", args: ["root"] });
  assert.deepEqual(value.mcpServers["agent-bridge"], { command: node, args: outboundArgs });
  assert.equal(fs.existsSync(path.join(options.home, ".gemini/config/mcp.json")), false);
  assert.equal(planAntigravityInstallation({ ...options, targets: ["desktop"] }).edits.length, 0);
});

test("outbound updates preserve custom settings and report copied bridges without editing them", () => {
  const options = fixture();
  const copied = { command: "node", args: ["some-source-bridge.mjs"], env: { CODEX_BRIDGE_DESKTOP_TASKS: "1" } };
  const config = write(options.home, ".gemini/config/mcp_config.json", { mcpServers: {
    "agent-bridge": { command: node, args: [outboundEntry], disabled: true, timeoutSeconds: 120, env: { CUSTOM: "keep" } },
    "codex-bridge": copied,
    "claude-bridge": copied,
  } });
  const plan = planAntigravityInstallation({ ...options, targets: ["desktop"] });
  assert.equal(plan.notices.filter((notice) => notice.startsWith("Existing Antigravity MCP entry")).length, 2);
  assert.ok(plan.notices.some((notice) => notice.includes("until the host reconnects normally")));
  applyJsonEdits(plan.edits);
  const servers = read(config).mcpServers;
  assert.deepEqual(servers["agent-bridge"], { command: node, args: outboundArgs, disabled: true, timeoutSeconds: 120, env: { CUSTOM: "keep" } });
  assert.deepEqual(servers["codex-bridge"], copied);
  assert.deepEqual(servers["claude-bridge"], copied);
});

test("outbound entrypoint collisions and foreign identity environments fail before writes", () => {
  for (const existing of [
    { command: node, args: [path.join(root, "other.mjs")] },
    { command: node, args: [outboundEntry], env: { CODEX_THREAD_ID: "foreign" } },
    { command: node, args: [outboundEntry], env: { CLAUDE_SESSION_ID: "foreign" } },
    { command: node, args: [outboundEntry], env: { ANTIGRAVITY_BRIDGE_CALLER: "codex" } },
    { command: node, args: [outboundEntry], serverUrl: "https://example.invalid/mcp" },
  ]) {
    const options = fixture();
    const file = write(options.home, ".gemini/config/mcp_config.json", { mcpServers: { "agent-bridge": existing } });
    const before = fs.readFileSync(file, "utf8");
    assert.throws(() => planAntigravityInstallation({ ...options, targets: ["desktop"] }), /different entrypoint|foreign caller|not stdio/);
    assert.equal(fs.readFileSync(file, "utf8"), before);
    assert.equal(fs.existsSync(path.join(options.home, ".gemini/config/sidecars")), false);
  }
});

test("desktop removal deletes owned agent-bridge and agent-bridge-<name> entries while keeping foreign entries", () => {
  const options = fixture();
  const foreign = { command: "other-bin", args: ["foreign.mjs"] };
  const file = write(options.home, ".gemini/config/mcp_config.json", { custom: true, mcpServers: {
    existing: { command: "keep" },
    "agent-bridge-acc2": { command: node, args: outboundArgs, env: { CODEX_HOME: path.join(options.home, ".codex-acc2") } },
    "agent-bridge-foreign": foreign,
  } });
  applyJsonEdits(planAntigravityInstallation({ ...options, targets: ["desktop"] }).edits);
  applyJsonEdits(planAntigravityInstallation({ ...options, targets: ["desktop"], remove: true }).edits);
  assert.deepEqual(read(file), { custom: true, mcpServers: { existing: { command: "keep" }, "agent-bridge-foreign": foreign } });
  assert.equal(planAntigravityInstallation({ ...options, targets: ["desktop"], remove: true }).edits.length, 0);
});

test("JSON update readback detects a changed output without overwriting it", (t) => {
  const options = fixture();
  const file = write(options.home, ".gemini/config/mcp_config.json", { mcpServers: {} });
  const plan = planAntigravityInstallation({ ...options, targets: ["desktop"] });
  const originalRename = fs.renameSync;
  t.mock.method(fs, "renameSync", function (source, destination) {
    const result = originalRename.call(fs, source, destination);
    if (destination === file) fs.writeFileSync(file, JSON.stringify({ concurrent: true }));
    return result;
  });
  assert.throws(() => applyJsonEdits(plan.edits), /readback did not match/);
  assert.deepEqual(read(file), { concurrent: true });
  assert.equal(fs.existsSync(path.join(options.home, ".gemini/config/sidecars")), false);
});

test("an empty Antigravity MCP configuration file is treated as an empty object", () => {
  for (const content of ["", "  \n", "\uFEFF"]) {
    const options = fixture();
    const file = path.join(options.home, ".gemini/config/mcp_config.json");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
    applyJsonEdits(planAntigravityInstallation(options).edits);
    assert.deepEqual(read(file).mcpServers["agent-bridge"].args, outboundArgs);
    assert.equal(planAntigravityInstallation(options).edits.length, 0);
  }
});

test("allows and propagates shared CODEX_BRIDGE_PROJECT_POLICY to Antigravity entries without changing opt-in default", () => {
  const policyPath = path.join(sandbox, "projects.json");
  const defaultOpts = fixture();
  const defaultPlan = planAntigravityInstallation({ ...defaultOpts, env: {} });
  assert.equal(defaultPlan.codex.environment.CODEX_BRIDGE_PROJECT_POLICY, undefined);
  applyJsonEdits(defaultPlan.edits);
  assert.equal(read(path.join(defaultOpts.home, ".gemini/config/mcp_config.json")).mcpServers["agent-bridge"].env, undefined);

  const fromEnv = fixture();
  const envPlan = planAntigravityInstallation({ ...fromEnv, env: { CODEX_BRIDGE_PROJECT_POLICY: policyPath } });
  assert.equal(envPlan.codex.environment.CODEX_BRIDGE_PROJECT_POLICY, policyPath);
  applyJsonEdits(envPlan.edits);
  assert.equal(read(path.join(fromEnv.home, ".claude.json")).mcpServers["antigravity-bridge"].env.CODEX_BRIDGE_PROJECT_POLICY, policyPath);
  assert.equal(read(path.join(fromEnv.home, ".gemini/config/mcp_config.json")).mcpServers["agent-bridge"].env.CODEX_BRIDGE_PROJECT_POLICY, policyPath);
  assert.equal(planAntigravityInstallation({ ...fromEnv, setup: true, env: {} }).edits.length, 0);

  const fromOtherBridge = fixture();
  write(fromOtherBridge.home, ".claude.json", { mcpServers: { "codex-bridge": { command: node, args: ["index.mjs"], env: { CODEX_BRIDGE_PROJECT_POLICY: policyPath } } } });
  const sharedPlan = planAntigravityInstallation({ ...fromOtherBridge, env: {} });
  assert.equal(sharedPlan.codex.environment.CODEX_BRIDGE_PROJECT_POLICY, policyPath);
  applyJsonEdits(sharedPlan.edits);
  assert.equal(read(path.join(fromOtherBridge.home, ".claude.json")).mcpServers["antigravity-bridge"].env.CODEX_BRIDGE_PROJECT_POLICY, policyPath);
  assert.equal(read(path.join(fromOtherBridge.home, ".gemini/config/mcp_config.json")).mcpServers["agent-bridge"].env.CODEX_BRIDGE_PROJECT_POLICY, policyPath);
});

test("preserves existing per-entry project policy and does not inject policy into hardened entries", () => {
  const narrowPolicy = path.join(sandbox, "narrow.json");
  const broadPolicy = path.join(sandbox, "broad.json");
  const options = fixture();
  const claudeFile = write(options.home, ".claude.json", {
    mcpServers: {
      "codex-bridge": { command: node, args: ["index.mjs"], env: { CODEX_BRIDGE_PROJECT_POLICY: broadPolicy } },
      "antigravity-bridge": { command: node, args: inboundArgs, type: "stdio", env: { ANTIGRAVITY_BRIDGE_CALLER: "claude", CODEX_BRIDGE_PROJECT_POLICY: narrowPolicy } },
    },
  });
  const mcpFile = write(options.home, ".gemini/config/mcp_config.json", {
    mcpServers: {
      "agent-bridge": { command: node, args: outboundArgs, env: { CODEX_BRIDGE_PROJECT_POLICY: narrowPolicy } },
      "agent-bridge-acc2": { command: node, args: outboundArgs, env: { CODEX_HOME: path.join(options.home, ".codex-acc2"), CODEX_BRIDGE_PROJECT_POLICY: narrowPolicy } },
    },
  });
  const codexExisting = { transport: { type: "stdio", command: node, args: inboundArgs, env: { ANTIGRAVITY_BRIDGE_CALLER: "codex", CODEX_BRIDGE_PROJECT_POLICY: narrowPolicy } } };
  const plan = planAntigravityInstallation({ ...options, codexExisting, env: { CODEX_BRIDGE_PROJECT_POLICY: broadPolicy } });
  assert.equal(plan.codex.environment.CODEX_BRIDGE_PROJECT_POLICY, narrowPolicy);
  applyJsonEdits(plan.edits);
  assert.equal(read(claudeFile).mcpServers["antigravity-bridge"].env.CODEX_BRIDGE_PROJECT_POLICY, narrowPolicy);
  assert.equal(read(mcpFile).mcpServers["agent-bridge"].env.CODEX_BRIDGE_PROJECT_POLICY, narrowPolicy);
  const accPlan = planOutboundCodexAccount({ home: options.home, root, node, name: "acc2", codexHome: path.join(options.home, ".codex-acc2"), projectPolicy: broadPolicy });
  assert.equal(accPlan.status, "unchanged");

  const hardenedOpts = fixture();
  const pinnedRoot = path.join(sandbox, "pinned");
  const hardenedClaude = write(hardenedOpts.home, ".claude.json", {
    mcpServers: {
      "codex-bridge": { command: node, args: ["index.mjs"], env: { CODEX_BRIDGE_PROJECT_POLICY: broadPolicy } },
      "antigravity-bridge": { command: node, args: inboundArgs, type: "stdio", env: { ANTIGRAVITY_BRIDGE_CALLER: "claude", CODEX_BRIDGE_HARDENED: "1", CODEX_BRIDGE_ALLOWED_ROOTS: pinnedRoot } },
    },
  });
  const hardenedMcp = write(hardenedOpts.home, ".gemini/config/mcp_config.json", {
    mcpServers: {
      "agent-bridge": { command: node, args: outboundArgs, env: { CODEX_BRIDGE_HARDENED: "1", CODEX_BRIDGE_ALLOWED_ROOTS: pinnedRoot } },
      "agent-bridge-acc2": { command: node, args: outboundArgs, env: { CODEX_HOME: path.join(hardenedOpts.home, ".codex-acc2"), CODEX_BRIDGE_HARDENED: "1", CODEX_BRIDGE_ALLOWED_ROOTS: pinnedRoot } },
    },
  });
  const hardenedCodex = { transport: { type: "stdio", command: node, args: inboundArgs, env: { ANTIGRAVITY_BRIDGE_CALLER: "codex", CODEX_BRIDGE_HARDENED: "1", CODEX_BRIDGE_ALLOWED_ROOTS: pinnedRoot } } };
  const hardenedPlan = planAntigravityInstallation({ ...hardenedOpts, codexExisting: hardenedCodex, env: { CODEX_BRIDGE_PROJECT_POLICY: broadPolicy } });
  assert.equal(hardenedPlan.codex.environment.CODEX_BRIDGE_HARDENED, "1");
  assert.equal(hardenedPlan.codex.environment.CODEX_BRIDGE_PROJECT_POLICY, undefined);
  applyJsonEdits(hardenedPlan.edits);
  assert.equal(read(hardenedClaude).mcpServers["antigravity-bridge"].env.CODEX_BRIDGE_PROJECT_POLICY, undefined);
  assert.equal(read(hardenedMcp).mcpServers["agent-bridge"].env.CODEX_BRIDGE_PROJECT_POLICY, undefined);
  const hardenedAcc = planOutboundCodexAccount({ home: hardenedOpts.home, root, node, name: "acc2", codexHome: path.join(hardenedOpts.home, ".codex-acc2"), projectPolicy: broadPolicy });
  assert.equal(hardenedAcc.status, "unchanged");
});

test("desktop removal keeps agent-bridge-<name> entries owned by another bridge installation and reports a notice", () => {
  const options = fixture();
  const otherInstall = path.join(options.home, "other-bridge-install");
  const otherSource = previousInstallation(otherInstall);
  const otherEntry = { command: node, args: [path.join(otherSource, "mcp-supervisor.mjs"), "antigravity-outbound-bridge.mjs"], env: { CODEX_HOME: path.join(options.home, ".codex-other") } };
  const file = write(options.home, ".gemini/config/mcp_config.json", {
    mcpServers: {
      "agent-bridge": { command: node, args: outboundArgs },
      "agent-bridge-local": { command: node, args: outboundArgs, env: { CODEX_HOME: path.join(options.home, ".codex-local") } },
      "agent-bridge-other": otherEntry,
    },
  });
  const removePlan = planAntigravityInstallation({ ...options, targets: ["desktop"], remove: true });
  assert.ok(removePlan.notices.some((notice) => notice.includes("agent-bridge-other")));
  applyJsonEdits(removePlan.edits);
  assert.deepEqual(read(file), { mcpServers: { "agent-bridge-other": otherEntry } });
});
