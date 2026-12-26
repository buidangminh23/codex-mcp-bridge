import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { supervisorCommand, supervisorNode } from "../src/supervisor-command.mjs";
import { planInitialCodeRegistration, planCodeRegistration, checkCodeRegistration } from "../src/claude-code-registration.mjs";
import { planAntigravityInstallation, planOutboundCodexAccount, applyJsonEdits } from "../scripts/install-antigravity-bridge.mjs";
import { codexSupervisorCommand, stdioMcpRegistration } from "../src/codex-mcp-registration.mjs";
import { retargetMcpServerToml } from "../src/codex-mcp-toml.mjs";
import { checkSetup, setupEnvironment, setupPaths } from "../src/setup.mjs";
import { planCodexAccount } from "../scripts/add-codex-account.mjs";
import { planMessageAutomation } from "../src/message-automation.mjs";
import { readWorkers, registeredServers } from "../src/work-router-sources.mjs";

const workers = ["index.mjs", "claude-bridge.mjs", "native-relay-companion.mjs", "antigravity-bridge.mjs", "antigravity-outbound-bridge.mjs"];
const relay = "native-relay-companion.mjs";
const nativeWorkers = workers.filter(entry => entry !== relay || process.platform !== "darwin");
const target = `${process.platform}-${process.arch}`;
const binary = process.platform === "win32" ? "mcp-supervisor.exe" : "mcp-supervisor";
const digest = bytes => createHash("sha256").update(bytes).digest("hex");
const privateCopy = (home, bytes) => path.join(home, ".codex-bridge", "supervisors", target, digest(bytes), binary);

function withCopy(file, flags, check) {
  const fd = fs.openSync(file, flags | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const info = fs.fstatSync(fd, { bigint: true });
    assert.ok(info.isFile());
    assert.equal(info.nlink, 1n);
    return check(fd, info);
  } finally { fs.closeSync(fd); }
}

function fixture(t) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "bridge supervisor-"));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const home = path.join(temp, "user");
  const env = { HOME: home, USERPROFILE: home };
  const root = path.join(temp, "package");
  const script = path.join(root, "src", "mcp-supervisor.mjs");
  const file = path.join(root, "libexec", target, binary);
  fs.mkdirSync(home);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.mkdirSync(path.dirname(script));
  fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "@minhspark/codex-mcp-bridge", version: "1.0.0" }));
  for (const name of [...workers, "mcp-supervisor.mjs"]) fs.writeFileSync(path.join(root, "src", name), "");
  const publish = (bytes = "synthetic supervisor") => {
    fs.writeFileSync(file, bytes, { mode: 0o644 });
    fs.writeFileSync(file + ".sha256", digest(bytes) + "\n");
  };
  const options = { home, root, node: process.execPath, env };
  const select = (entry = "index.mjs", extra = {}) => supervisorCommand({ ...options, entry, ...extra });
  return { ...options, options, script, file, publish, select };
}

test("missing or explicitly disabled native artifacts select the exact existing Node registration", t => {
  const { home, script, select, publish, env } = fixture(t);
  for (const entry of workers) assert.deepEqual(select(entry), { command: process.execPath, args: [script, entry] });
  publish();
  for (const entry of workers) {
    const legacy = { command: process.execPath, args: [script, entry] };
    assert.deepEqual(select(entry, { env: { ...env, CODEX_BRIDGE_SUPERVISOR: "node" } }), legacy);
    assert.equal(supervisorNode(legacy, entry, { home }), process.execPath);
  }
  assert.deepEqual(fs.readdirSync(home), []);
  assert.throws(() => select("other.mjs"), /worker/);
  assert.throws(() => select("index.mjs", { node: "node" }), /absolute/);
});

test("the macOS relay keeps the app-signed Node supervisor and leaves an earlier Rust registration", t => {
  const { home, script, select, publish } = fixture(t);
  publish();
  assert.deepEqual(select(relay, { platform: "darwin" }), { command: process.execPath, args: [script, relay] });
  assert.deepEqual(fs.readdirSync(home), []);
  const rust = select(relay, { platform: "linux" });
  assert.equal(rust.args.length, 3);
  assert.equal(supervisorNode(rust, relay, { home }), process.execPath);
  assert.deepEqual(select(relay, { platform: "darwin", registration: rust }), { command: process.execPath, args: [script, relay] });
  assert.equal(select("claude-bridge.mjs", { platform: "darwin" }).command, rust.command);
});

test("all native registrations share a private executable and retain their original Node runtime", t => {
  const { home, script, file, select, publish } = fixture(t);
  publish();
  const preview = select("index.mjs", { dryRun: true });
  assert.deepEqual(fs.readdirSync(home), []);
  const command = privateCopy(home, "synthetic supervisor");
  assert.equal(preview.command, command);
  assert.notEqual(command, file);
  assert.ok(command.startsWith(home + path.sep));
  assert.equal(path.basename(command), binary);
  assert.equal(path.basename(path.dirname(command)), digest(fs.readFileSync(file)));
  const original = select();
  assert.deepEqual(original, preview);
  const ino = withCopy(command, fs.constants.O_RDONLY, (fd, info) => {
    assert.deepEqual(fs.readFileSync(fd), fs.readFileSync(file));
    if (process.platform !== "win32") assert.equal(info.mode & 0o777n, 0o700n);
    return info.ino;
  });
  for (const entry of nativeWorkers) {
    const selected = select(entry);
    assert.deepEqual(selected, { command, args: [script, entry, process.execPath] });
    assert.equal(supervisorNode(selected, entry, { home }), process.execPath);
  }
  withCopy(command, fs.constants.O_RDONLY, (_, info) => assert.equal(info.ino, ino));
  const bundled = path.join(home, "App Bundle", "cua_node", "bin", path.basename(process.execPath));
  fs.mkdirSync(path.dirname(bundled), { recursive: true });
  fs.writeFileSync(bundled, "app runtime", { mode: 0o700 });
  assert.deepEqual(select(relay, { node: bundled }), process.platform === "darwin"
    ? { command: bundled, args: [script, relay] } : { command, args: [script, relay, bundled] });
  publish("new version");
  assert.notEqual(select().command, command);
  assert.equal(supervisorNode(original, "index.mjs", { home }), process.execPath);
  withCopy(command, fs.constants.O_RDONLY, (fd, info) => {
    assert.equal(info.ino, ino);
    assert.equal(fs.readFileSync(fd, "utf8"), "synthetic supervisor");
  });
});

test("setup repairs a missing private executable while inspection and custom commands stay strict", t => {
  const { options, home, env, file, publish, select } = fixture(t);
  publish();
  const entry = "claude-bridge.mjs";
  const previous = select(entry);
  const copy = privateCopy(home, "synthetic supervisor");
  assert.equal(previous.command, copy);
  const install = (registration, overrides = {}) => codexSupervisorCommand({
    ...options, entry, name: "claude-bridge", existing: { transport: { type: "stdio", ...registration } }, setup: true, ...overrides,
  });
  fs.unlinkSync(copy);
  assert.equal(supervisorNode(previous, entry, { home }), null);
  assert.deepEqual(install(previous, { dryRun: true }), previous);
  assert.deepEqual(install(previous, { env: { ...env, CODEX_BRIDGE_SUPERVISOR: "node" } }),
    { command: process.execPath, args: previous.args.slice(0, 2) });
  assert.equal(fs.existsSync(previous.command), false);
  for (const change of [
    { command: path.join(home, path.basename(path.dirname(previous.command)), binary) },
    { command: path.join(path.dirname(previous.command), "foreign-" + binary) },
    { args: [path.join(home, "src", "mcp-supervisor.mjs"), ...previous.args.slice(1)] },
    { args: [...previous.args.slice(0, 2), path.join(home, "other")] },
    { args: [...previous.args, "--custom"] },
  ]) assert.throws(() => install({ ...previous, ...change }), /SETUP_ENTRYPOINT_CONFLICT/);
  assert.equal(fs.existsSync(previous.command), false);
  assert.deepEqual(install(previous), previous);
  assert.equal(supervisorNode(previous, entry, { home }), process.execPath);
  withCopy(copy, fs.constants.O_RDWR, fd => {
    assert.deepEqual(fs.readFileSync(fd), fs.readFileSync(file));
    fs.ftruncateSync(fd);
    fs.writeSync(fd, "unexpected", 0);
  });
  assert.throws(() => install(previous), /SETUP_ENTRYPOINT_CONFLICT/);
  assert.throws(() => install(previous, { env: { ...env, CODEX_BRIDGE_SUPERVISOR: "node" } }), /SETUP_ENTRYPOINT_CONFLICT/);
  assert.equal(fs.readFileSync(copy, "utf8"), "unexpected");
});

test("setup replaces missing older Claude and Antigravity copies only from the current package", t => {
  const { options, home, env, publish, select } = fixture(t);
  publish();
  const preview = entry => select(entry, { dryRun: true });
  const previous = preview("index.mjs");
  const code = { mcpServers: { "codex-bridge": previous } };
  const antigravity = { type: "stdio", ...preview("antigravity-bridge.mjs"), env: { ANTIGRAVITY_BRIDGE_CALLER: "codex" } };
  const install = () => planInitialCodeRegistration({ ...options, code, desktop: {}, environment: env, setup: true, dryRun: false });
  assert.deepEqual(registeredServers(code, "index.mjs", home), []);
  assert.equal(supervisorNode(previous, "index.mjs", { home }), null);
  const parent = path.join(home, ".codex-bridge");
  fs.symlinkSync(options.root, parent, "junction");
  assert.throws(install, /SETUP_ENTRYPOINT_CONFLICT/);
  fs.unlinkSync(parent);
  publish("new release");
  const plan = planAntigravityInstallation({ ...options, setup: true, targets: ["codex"], codexExisting: { transport: antigravity } });
  const current = preview("index.mjs");
  assert.notEqual(plan.codex.command, previous.command);
  assert.equal(plan.codex.command, current.command);
  assert.equal(fs.existsSync(parent), false);
  assert.equal(install().entry.command, current.command);
  assert.equal(fs.readFileSync(current.command, "utf8"), "new release");
  assert.equal(fs.existsSync(previous.command), false);
  assert.equal(supervisorNode(previous, "index.mjs", { home }), null);
});

test("a user-owned parent may be readable by others but supervisor directories stay private", { skip: process.platform === "win32" }, t => {
  const { home, publish, select } = fixture(t);
  publish();
  const parent = path.join(home, ".codex-bridge");
  fs.mkdirSync(parent);
  fs.chmodSync(parent, 0o755);
  const registration = select();
  const verify = () => supervisorNode(registration, "index.mjs", { home });
  assert.equal(verify(), process.execPath);
  assert.equal(fs.statSync(parent).mode & 0o777, 0o755);
  for (const mode of [0o775, 0o757]) {
    fs.chmodSync(parent, mode);
    assert.throws(() => select(), /unsafe/i);
    assert.equal(verify(), null);
  }
  fs.chmodSync(parent, 0o750);
  assert.equal(verify(), process.execPath);
  for (const directory of [path.join(parent, "supervisors"), path.join(parent, "supervisors", target), path.dirname(registration.command)]) {
    assert.equal(fs.statSync(directory).mode & 0o777, 0o700);
    fs.chmodSync(directory, 0o755);
    assert.throws(() => select(), /unsafe/i);
    assert.equal(verify(), null);
    fs.chmodSync(directory, 0o700);
    assert.equal(verify(), process.execPath);
  }
});

test("mismatched manifests, cache tampering, linked files and foreign launchers fail closed", t => {
  const { home, script, file, publish, select } = fixture(t);
  publish();
  fs.unlinkSync(file + ".sha256");
  assert.throws(() => select(), /sha256|digest|integrity/i);
  publish();
  fs.appendFileSync(file, "unexpected");
  assert.throws(() => select(), /digest|integrity/i);
  assert.deepEqual(fs.readdirSync(home), []);
  publish();
  const original = select();
  const node = record => supervisorNode(record, "index.mjs", { home });
  assert.equal(node({ ...original, command: file }), null);
  assert.equal(node({ ...original, command: process.execPath }), null);
  assert.equal(node({ ...original, args: [script, "index.mjs", "node"] }), null);
  assert.equal(node({ ...original, args: [script, "index.mjs", path.join(home, "custom")] }), null);
  assert.equal(node({ ...original, args: [...original.args, "--extra"] }), null);
  assert.equal(node({ ...original, args: [script, "claude-bridge.mjs", process.execPath] }), null);
  fs.linkSync(original.command, path.join(home, "link"));
  assert.equal(node(original), null);
  assert.throws(() => select(), /unsafe|regular/i);
  fs.unlinkSync(path.join(home, "link"));
  fs.writeFileSync(original.command, "unexpected");
  assert.equal(node(original), null);
  assert.throws(() => select(), /digest|integrity/i);
  assert.equal(fs.readFileSync(original.command, "utf8"), "unexpected");
});

test("neither package nor private cache paths may be redirected through a linked directory", t => {
  const { home, file, publish, select } = fixture(t);
  publish();
  const directory = path.dirname(file);
  fs.renameSync(directory, directory + "-saved");
  fs.symlinkSync(directory + "-saved", directory, "junction");
  assert.throws(() => select(), /unsafe|linked/i);
  fs.unlinkSync(directory);
  fs.renameSync(directory + "-saved", directory);
  const relative = path.relative(home, select("index.mjs", { dryRun: true }).command);
  fs.symlinkSync(directory, path.join(home, relative.split(path.sep)[0]), "junction");
  assert.throws(() => select(), /unsafe|linked/i);
  assert.deepEqual(fs.readdirSync(directory).sort(), [binary, binary + ".sha256"]);
});

test("concurrent installers publish one complete supervisor without leaving staging directories", async t => {
  const { home, env, root, publish, select } = fixture(t);
  publish();
  const preview = select("index.mjs", { dryRun: true });
  const module = new URL("../src/supervisor-command.mjs", import.meta.url).href;
  const run = promisify(execFile);
  const source = `import { supervisorCommand } from ${JSON.stringify(module)};console.log(JSON.stringify(supervisorCommand({root:process.argv[1],entry:"index.mjs"})));`;
  for (const repair of [false, true]) {
    if (repair) fs.unlinkSync(preview.command);
    const children = await Promise.all(Array.from({ length: 4 }, () => run(process.execPath, ["--input-type=module", "--eval", source, "--", root], {
      env: { ...process.env, ...env }, windowsHide: true, timeout: 30000,
    })));
    for (const { stdout } of children) assert.deepEqual(JSON.parse(stdout), preview);
    assert.equal(supervisorNode(preview, "index.mjs", { home }), process.execPath);
    const version = path.dirname(preview.command);
    assert.deepEqual(fs.readdirSync(path.dirname(version)), [path.basename(version)]);
    assert.deepEqual(fs.readdirSync(version), [binary]);
  }
});

test("Claude setup migrates Node registrations in either direction and verifies their restrictions", t => {
  const { options, home, env, publish, select, script } = fixture(t);
  const policyFile = path.join(home, "projects.json");
  fs.writeFileSync(policyFile, JSON.stringify({ version: 1, grants: [], denies: [] }));
  const legacy = { command: process.execPath, args: [script, "index.mjs"], disabled: true, type: "stdio",
    env: { CODEX_BRIDGE_DESKTOP_TASKS: "1", CODEX_BRIDGE_OPEN_IN_APP: "0", CODEX_BRIDGE_PROJECT_POLICY: policyFile, CUSTOM: "keep" } };
  const key = "codex-bridge";
  const code = entry => ({ mcpServers: { [key]: entry } });
  const install = (entry, overrides = {}) => planInitialCodeRegistration({ ...options, code: code(entry), desktop: {}, environment: env, setup: true, dryRun: false, ...overrides });
  publish();
  const preview = install(legacy, { dryRun: true });
  assert.deepEqual(fs.readdirSync(home), ["projects.json"]);
  const saved = install(legacy);
  assert.deepEqual(saved, preview);
  assert.deepEqual(saved.entry, { ...legacy, ...select() });
  assert.deepEqual(install(saved.entry).changes, []);
  assert.equal(checkCodeRegistration({ ...saved, env }).ready, true);
  const migrated = planCodeRegistration({ ...saved, desktop: code(legacy), policyFile, env });
  assert.deepEqual(migrated.desktop.mcpServers, {});
  assert.equal(migrated.entry.disabled, true);
  assert.deepEqual(registeredServers(saved.code, "index.mjs", home), []);
  const active = code({ ...saved.entry, disabled: false });
  assert.equal(registeredServers(active, "index.mjs", home)[0].name, key);
  const codeFile = path.join(home, ".claude.json");
  fs.writeFileSync(codeFile, JSON.stringify(active));
  assert.equal(planMessageAutomation({ codeFile, claudeHome: path.join(home, ".claude"), env }).policyFile, policyFile);
  const invalid = { ...saved.entry, command: path.join(home, binary), disabled: false };
  assert.throws(() => install(invalid), /SETUP_ENTRYPOINT_CONFLICT/);
  assert.equal(checkCodeRegistration({ code: code(invalid), desktop: {}, env }).ready, false);
  assert.deepEqual(registeredServers(code(invalid), "index.mjs", home), []);
  fs.writeFileSync(codeFile, JSON.stringify(code(invalid)));
  assert.throws(() => planMessageAutomation({ codeFile, claudeHome: path.join(home, ".claude"), env }), /supervised/);
  publish("updated");
  const updated = install(saved.entry);
  assert.notEqual(updated.entry.command, saved.entry.command);
  assert.deepEqual(install(updated.entry, { environment: { ...env, CODEX_BRIDGE_SUPERVISOR: "node" } }).entry, legacy);
  const pinned = install({ ...legacy, env: { ...legacy.env, CODEX_BRIDGE_SUPERVISOR: "node", CODEX_BRIDGE_HARDENED: "1" } });
  assert.deepEqual(pinned.entry.args, legacy.args);
  assert.equal(pinned.entry.env.CODEX_BRIDGE_HARDENED, "1");
});

test("both Codex registrations use verified native commands for add and in-place TOML updates", t => {
  const { options, publish, select, script } = fixture(t);
  publish();
  for (const [name, entry] of [["claude-bridge", "claude-bridge.mjs"], ["codex-native-relay", "native-relay-companion.mjs"]]) {
    const launch = existing => codexSupervisorCommand({ ...options, name, existing, entry, setup: true });
    const native = select(entry);
    const fresh = stdioMcpRegistration({ name, launcher: launch(null) });
    assert.deepEqual(fresh.args.slice(-1 - native.args.length), [native.command, ...native.args]);
    const prior = { type: "stdio", command: process.execPath, args: [script, entry], env: { CUSTOM: "preserve" }, env_vars: ["CODEX_APP_TOOLS_PIPE_PATH"] };
    const existing = { transport: prior, enabled: false, tool_timeout_sec: 99 };
    const plan = stdioMcpRegistration({ name, existing, launcher: launch(existing) });
    assert.equal(plan.mode, "retarget");
    assert.equal(plan.args, undefined);
    assert.deepEqual(plan.environment, prior.env);
    assert.equal(plan.command, native.command);
    assert.deepEqual(plan.commandArgs, native.args);
    const old = `[mcp_servers.${name}]\ncommand = "node"\nargs = ["old"]\nenabled = false\ntool_timeout_sec = 99\nenv_vars = ["CODEX_APP_TOOLS_PIPE_PATH"]\n`;
    const updated = retargetMcpServerToml(old, name, native);
    assert.ok(updated.includes(JSON.stringify(native.command)));
    assert.ok(updated.includes(native.args.map(value => JSON.stringify(value)).join(", ")));
    assert.ok(updated.endsWith(old.slice(old.indexOf("enabled ="))));
    assert.deepEqual(launch({ ...existing, transport: { ...prior, ...native } }), native);
    for (const change of [{ ...native, command: native.args.length === 3 ? process.execPath : "other" }, { ...native, args: [...native.args, "--custom"] }, { command: "other" }]) {
      assert.throws(() => launch({ ...existing, transport: { ...prior, ...change } }), /SETUP_ENTRYPOINT_CONFLICT/);
    }
  }
});

test("Antigravity migrates both supervised workers, keeps its direct sidecar and recognizes named accounts", async t => {
  const { options, home, env, publish, select, script } = fixture(t);
  const primary = "agent-bridge";
  const file = path.join(home, ".gemini", "config", "mcp_config.json");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const legacy = { command: process.execPath, args: [script, "antigravity-outbound-bridge.mjs"], disabled: true, env: { CODEX_BRIDGE_HARDENED: "1" } };
  fs.writeFileSync(file, JSON.stringify({ mcpServers: { [primary]: legacy } }));
  publish();
  const setup = { ...options, codeConfigDir: home, setup: true, appData: path.join(home, "AppData") };
  const plan = planAntigravityInstallation(setup);
  assert.deepEqual(fs.readdirSync(home), [".gemini"]);
  const inbound = select("antigravity-bridge.mjs");
  const outbound = select("antigravity-outbound-bridge.mjs");
  assert.equal(plan.codex.command, inbound.command);
  assert.deepEqual(plan.codex.commandArgs, inbound.args);
  applyJsonEdits(plan.edits);
  const config = file => JSON.parse(fs.readFileSync(file, "utf8"));
  assert.deepEqual(config(file).mcpServers[primary], { ...legacy, ...outbound });
  const claude = config(path.join(home, ".claude.json"));
  assert.deepEqual(claude.mcpServers["antigravity-bridge"].args, inbound.args);
  assert.equal(config(path.join(home, ".gemini", "config", "sidecars", "codex-bridge", "sidecar.json")).command, process.execPath);
  assert.equal(planAntigravityInstallation(setup).edits.length, 0);
  const named = { ...options, name: "acc2", codexHome: path.join(home, ".codex-acc2") };
  const account = planOutboundCodexAccount(named);
  applyJsonEdits([account.edit]);
  assert.deepEqual(config(file).mcpServers["agent-bridge-acc2"], { ...outbound, env: { CODEX_HOME: named.codexHome } });
  assert.equal(planOutboundCodexAccount(named).status, "unchanged");
  const own = path.join(home, ".codex");
  fs.mkdirSync(own);
  const available = async command => {
    const toml = `[mcp_servers.antigravity-bridge]\ncommand = ${JSON.stringify(command)}\nargs = ${JSON.stringify(inbound.args)}\n`;
    fs.writeFileSync(path.join(own, "config.toml"), toml);
    const results = await readWorkers({ caller: "codex", env, accounts: {}, quota: async () => new Map(), antigravityModels: async () => ["gemini-9-x-high"] });
    return results.workers.some(worker => worker.agent === "antigravity");
  };
  assert.equal(await available(inbound.command), true);
  assert.equal(await available(process.execPath), false);
  applyJsonEdits(planAntigravityInstallation({ ...setup, remove: true }).edits);
  assert.deepEqual(config(file).mcpServers, {});
});

test("setup checks all managed native commands and never installs an updated executable during inspection", t => {
  const { root, home, env, publish, select } = fixture(t);
  publish();
  const paths = {
    code: path.join(home, ".claude.json"), desktop: path.join(home, "desktop.json"),
    gemini: path.join(home, ".gemini", "config"), codex: path.join(home, ".codex"),
  };
  env.CLAUDE_DESKTOP_CONFIG = paths.desktop;
  const configured = setupPaths(env, "win32");
  for (const [key, file] of Object.entries(paths)) assert.equal(configured[key], file);
  const write = (file, value) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(value), { flag: "wx" });
  };
  const codex = path.join(home, "codex.exe");
  fs.writeFileSync(codex, "");
  const main = select("index.mjs");
  const inbound = select("antigravity-bridge.mjs");
  write(paths.code, { mcpServers: { "codex-bridge": main, "antigravity-bridge": { ...inbound, env: { ANTIGRAVITY_BRIDGE_CALLER: "claude" } } } });
  write(paths.desktop, { mcpServers: { "codex-bridge-desktop": { ...main, disabled: true } }, preferences: { menuBarEnabled: true } });
  write(path.join(paths.gemini, "mcp_config.json"), { mcpServers: { "agent-bridge": select("antigravity-outbound-bridge.mjs") } });
  write(path.join(paths.gemini, "config.json"), { sidecars: { "codex-bridge": { enabled: true } } });
  write(path.join(paths.gemini, "sidecars", "codex-bridge", "sidecar.json"), { command: process.execPath, args: [path.join(root, "src", "antigravity-sidecar.mjs")] });
  write(path.join(paths.codex, "native-relay.json"), { relayThreadId: "test" });
  const inventory = [
    { name: "claude-bridge", transport: select("claude-bridge.mjs") },
    { name: "codex-native-relay", transport: { ...select("native-relay-companion.mjs"), env_vars: ["CODEX_APP_TOOLS_PIPE_PATH"] } },
    { name: "antigravity-bridge", transport: { ...inbound, env: { ANTIGRAVITY_BRIDGE_CALLER: "codex" } } },
  ];
  const check = () => checkSetup({ env, root, platform: "win32", resolve: () => codex, run: (command, args) => {
    if (command === codex) {
      assert.deepEqual(args, ["mcp", "list", "--json"]);
      return JSON.stringify(inventory);
    }
    assert.ok(args.includes("--check"));
    return JSON.stringify({ configured: true });
  } });
  const ready = check();
  assert.equal(ready.configured, true, JSON.stringify(ready));
  assert.equal(ready.components.find(row => row.name.startsWith("Claude Desktop / codex-bridge")).deliveryEnabled, false);
  const previous = inventory[0].transport;
  inventory[0].transport = { ...previous, args: [...previous.args, "--extra"] };
  assert.equal(check().components.find(row => row.name === "Codex / claude-bridge").code, "SETUP_ENTRYPOINT_CONFLICT");
  inventory[0].transport = previous;
  publish("updated package");
  const next = select("index.mjs", { dryRun: true });
  assert.equal(check().configured, false);
  assert.equal(fs.existsSync(next.command), false);
  assert.equal(fs.readFileSync(main.command, "utf8"), "synthetic supervisor");
});

test("setup and secondary account opt-out migrate verified native launchers back to Node while retaining account scope", t => {
  const { home, env, publish, select, script, options } = fixture(t);
  publish();
  const account = path.join(home, ".codex-work");
  const override = path.join(home, process.platform === "win32" ? "vendor-node.exe" : "vendor-node");
  fs.writeFileSync(override, "app runtime", { mode: 0o700 });
  const request = { ...env, CODEX_HOME: account, CODEX_NATIVE_RELAY_NODE: override, CODEX_BRIDGE_SUPERVISOR: "node", CODEX_THREAD_ID: "not-for-registration" };
  const scoped = setupEnvironment(request, setupPaths(request), process.execPath);
  const secondary = planCodexAccount({ name: "work", home, env: request,
    readAccount: ({ root }) => ({ status: "verified", fingerprint: root === account ? "work" : "primary" }) });
  for (const environment of [scoped, secondary.environment]) {
    assert.equal(environment.CODEX_BRIDGE_SUPERVISOR, "node");
    assert.equal(environment.CODEX_HOME, account);
    assert.equal(environment.CODEX_NATIVE_RELAY_NODE, override);
    assert.equal(environment.CODEX_THREAD_ID, undefined);
    const selected = select(relay, { node: override, env: { ...environment, CODEX_BRIDGE_SUPERVISOR: undefined } });
    assert.equal(supervisorNode(selected, relay, { env: environment }), override);
    assert.equal(supervisorNode(selected, relay, { env }), null);
    assert.deepEqual(select(relay, { node: override, env: environment, registration: selected }), { command: override, args: [script, relay] });
    for (const entry of workers) {
      const registration = select(entry);
      const fallback = select(entry, { env: environment, registration });
      assert.deepEqual(fallback, { command: process.execPath, args: [script, entry] });
    }
  }
  const file = path.join(home, ".gemini", "config", "mcp_config.json");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const named = "agent-bridge-work";
  const previous = { ...select("antigravity-outbound-bridge.mjs"), disabled: true, env: { CODEX_HOME: account, CUSTOM: "keep" } };
  fs.writeFileSync(file, JSON.stringify({ mcpServers: { [named]: previous } }));
  const plan = planOutboundCodexAccount({ ...options, name: "work", codexHome: account, env: secondary.environment, dryRun: false });
  applyJsonEdits([plan.edit]);
  assert.deepEqual(JSON.parse(fs.readFileSync(file)).mcpServers[named],
    { ...previous, command: process.execPath, args: [script, "antigravity-outbound-bridge.mjs"] });
});

const repository = path.resolve(import.meta.dirname, "..");
const packaged = path.join(repository, "libexec", target, binary);
const built = fs.existsSync(packaged);
test("the packaged supervisor starts from a private copy with the registered Node runtime", { skip: !built }, t => {
  const { home, env } = fixture(t);
  const bytes = fs.readFileSync(packaged);
  const executable = privateCopy(home, bytes);
  const command = supervisorCommand({ root: repository, entry: "index.mjs", node: process.execPath, env });
  assert.equal(supervisorNode(command, "index.mjs", { home }), process.execPath);
  assert.deepEqual(command, { command: executable, args: [path.join(repository, "src", "mcp-supervisor.mjs"), "index.mjs", process.execPath] });
  withCopy(executable, fs.constants.O_RDONLY, fd => assert.deepEqual(fs.readFileSync(fd), bytes));
  assert.match(execFileSync(executable, ["--version"], { encoding: "utf8", timeout: 10000, windowsHide: true, env }), /^mcp-supervisor \d+\.\d+\.\d+/);
});

test("actual installers and setup readback agree with the host package in native and fallback modes", { skip: !built, timeout: 180000 }, t => {
  const { home, env } = fixture(t);
  const root = repository;
  Object.assign(env, {
    PATH: process.env.PATH ?? "", SystemRoot: process.env.SystemRoot ?? "", CODEX_HOME: path.join(home, ".codex"),
    APPDATA: path.join(home, "roaming"), LOCALAPPDATA: path.join(home, "local"), CLAUDE_CONFIG_DIR: home,
    CLAUDE_DESKTOP_CONFIG: path.join(home, "desktop.json"), CODEX_EXE: path.join(home, "codex.exe"),
    CODEX_BRIDGE_DESKTOP_TASKS: "1", CODEX_BRIDGE_AUTOSTART: "0", DO_NOT_TRACK: "1",
  });
  fs.writeFileSync(env.CODEX_EXE, "fixture", { mode: 0o700 });
  fs.mkdirSync(env.CODEX_HOME);
  fs.writeFileSync(path.join(env.CODEX_HOME, "native-relay.json"), JSON.stringify({ relayThreadId: "test", desktopTasks: true }));
  const run = (script, ...args) => execFileSync(process.execPath, [path.join(root, "scripts", script), ...args], {
    encoding: "utf8", timeout: 90000, windowsHide: true, env,
  });
  const read = file => JSON.parse(fs.readFileSync(file)).mcpServers;
  const inventory = [];
  for (const mode of ["node", "native", "node"]) {
    if (mode === "node") env.CODEX_BRIDGE_SUPERVISOR = "node";
    else delete env.CODEX_BRIDGE_SUPERVISOR;
    run("install-claude-code.mjs", "--install", "--setup", "--desktop-config", env.CLAUDE_DESKTOP_CONFIG);
    run("install-claude-desktop.mjs", "--entry-name", "codex-bridge-desktop", "--quiet", "--setup");
    run("install-antigravity-bridge.mjs", "--claude", "--desktop", "--setup");
    const code = read(path.join(home, ".claude.json"));
    const outbound = read(path.join(home, ".gemini", "config", "mcp_config.json"));
    const desktop = read(env.CLAUDE_DESKTOP_CONFIG);
    const expected = mode === "node" ? 2 : 3;
    for (const [record, worker] of [[code["codex-bridge"], "index.mjs"], [desktop["codex-bridge-desktop"], "index.mjs"],
      [code["antigravity-bridge"], "antigravity-bridge.mjs"], [outbound["agent-bridge"], "antigravity-outbound-bridge.mjs"]]) {
      assert.equal(record.args.length, expected);
      assert.ok(supervisorNode(record, worker, { env }));
    }
    const ag = planAntigravityInstallation({ root, home, codeConfigDir: home, env, targets: ["codex"], setup: true, codexExisting: inventory[2] }).codex;
    for (const [index, name, entry] of [[0, "claude-bridge", "claude-bridge.mjs"], [1, "codex-native-relay", "native-relay-companion.mjs"]]) {
      const launcher = codexSupervisorCommand({ name, existing: inventory[index], root, entry, env, node: process.execPath, setup: true });
      assert.equal(launcher.args.length, entry === relay && process.platform === "darwin" ? 2 : expected);
      inventory[index] = { name, transport: { type: "stdio", ...launcher, env_vars: ["CODEX_APP_TOOLS_PIPE_PATH"] } };
    }
    inventory[2] = { name: "antigravity-bridge", transport: { type: "stdio", command: ag.command, args: ag.commandArgs, env: ag.environment } };
    const verified = checkSetup({ root, env, platform: "win32", resolve: () => env.CODEX_EXE, run(command, args) {
      if (command === env.CODEX_EXE) {
        assert.deepEqual(args, ["mcp", "list", "--json"]);
        return JSON.stringify(inventory);
      }
      assert.ok(args.includes("--check"));
      return JSON.stringify({ configured: true });
    } });
    assert.equal(verified.configured, true, JSON.stringify(verified));
    if (mode === "native") {
      const copy = privateCopy(home, fs.readFileSync(packaged));
      assert.equal(desktop["codex-bridge-desktop"].command, copy);
      fs.unlinkSync(copy);
    }
  }
});
