import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { retargetMcpServerToml } from "./codex-mcp-toml.mjs";
import { backupRegularConfigFile } from "./project-policy.mjs";
import { replaceFileSync } from "./file-replace.mjs";
import { bridgeEntrypointConflict, isBridgeSource, isNodeLauncher } from "./install-paths.mjs";
import { supervisorCommand, supervisorNode } from "./supervisor-command.mjs";

const PRESERVED_FIELDS = ["enabled", "disabled_reason", "enabled_tools", "disabled_tools", "startup_timeout_sec", "tool_timeout_sec"];

export const CODEX_MCP_TIMEOUT_MS = 120000;

function missingServerError(error, name) {
  const output = `${error?.stderr ?? ""}\n${error?.stdout ?? ""}\n${error?.message ?? ""}`;
  return output.includes(`No MCP server named '${name}' found`);
}

export function readCodexMcpServer(run, name) {
  let output;
  try { output = run(["mcp", "get", name, "--json"]); }
  catch (error) {
    if (missingServerError(error, name)) return null;
    throw error;
  }
  const entry = JSON.parse(output);
  if (!entry || typeof entry !== "object" || Array.isArray(entry) || entry.name !== name) {
    throw new Error(`Codex returned an invalid ${name} entry; existing configuration was not changed`);
  }
  return entry;
}

function sameEnvironment(left = {}, right = {}) {
  const keys = (value) => Object.keys(value ?? {}).sort();
  return JSON.stringify(keys(left)) === JSON.stringify(keys(right)) && keys(left).every((key) => left[key] === right[key]);
}

function addLosesSettings(existing) {
  const customized = ["enabled_tools", "disabled_tools", "startup_timeout_sec", "tool_timeout_sec", "disabled_reason"]
    .some((key) => existing[key] != null && (!Array.isArray(existing[key]) || existing[key].length > 0));
  return existing.enabled === false || customized || Boolean(existing.transport?.cwd) || Boolean(existing.transport?.env_vars?.length);
}

export function codexSupervisorCommand({ name, existing, root, entry, node, env = process.env, setup = false, dryRun = false }) {
  const prior = existing?.transport;
  if (existing) {
    const script = prior?.args?.[0];
    const launcher = entry === "native-relay-companion.mjs" ? "native-relay-launcher.mjs" : "claude-bridge-launcher.mjs";
    const direct = Array.isArray(prior?.args) && prior.args.length === 1 && typeof script === "string" && path.isAbsolute(script) && !script.includes("\0")
      && [entry, launcher].includes(path.basename(script)) && (isNodeLauncher(prior.command) || prior.command === node);
    if (prior?.type !== "stdio" || !(direct || supervisorNode(prior, entry, { env, allowMissing: setup }))
      || setup && !isBridgeSource(script, [path.join(root, "src")], [entry])) {
      throw bridgeEntrypointConflict(`Codex ${name}`, node, [path.join(root, "src", "mcp-supervisor.mjs"), entry]);
    }
  }
  return supervisorCommand({ root, entry, node, env, registration: prior, dryRun });
}

export function stdioMcpRegistration({ name, existing, node, entry, entryArgs = [], launcher, envOverrides = {} }) {
  const values = { ...existing?.transport?.env, ...envOverrides };
  for (const [key, value] of Object.entries(values)) {
    if (typeof value !== "string") throw new Error(`MCP environment value ${key} must be a string`);
  }
  const { command, args: commandArgs } = launcher ?? { command: node, args: [entry, ...entryArgs] };
  const manual = `Keep those settings and update only command=${JSON.stringify(command)} and args=${JSON.stringify(commandArgs)} in the existing entry, then restart Codex Desktop once.`;
  const plan = { command, commandArgs, environment: values, environmentKeys: Object.keys(values).sort(), manual };
  const addIsSafe = !existing || existing.transport?.type === "stdio" && !addLosesSettings(existing);
  const addArgs = ["mcp", "add", name];
  for (const [key, value] of Object.entries(values).sort(([a], [b]) => a.localeCompare(b))) addArgs.push("--env", `${key}=${value}`);
  const add = addIsSafe ? { args: [...addArgs, "--", command, ...commandArgs] } : {};
  if (existing?.transport?.type === "stdio" && sameEnvironment(existing.transport.env, values)) return { ...plan, ...add, mode: "retarget" };
  if (!addIsSafe) throw new Error(`The existing MCP entry has custom access, timeout, or transport settings. The installer will not remove or reset it. ${manual}`);
  return { ...plan, ...add, mode: "add" };
}

export function codexMcpRegistration({ name, existing, node, entry, entryArgs = [], launcher, env, account = {}, desktopOnly }) {
  const values = { ...existing?.transport?.env, ...account };
  for (const key of ["CLAUDE_BRIDGE_PEER_NAME", "CLAUDE_BRIDGE_PERMISSION_MODE", "CODEX_BRIDGE_DESKTOP_TASKS", "CLAUDE_DESKTOP_USER_DATA", "CODEX_BRIDGE_PROJECT_POLICY"]) {
    if (env[key] !== undefined) values[key] = env[key];
  }
  if (!existing && env.CODEX_BIN !== undefined) values.CODEX_BIN = env.CODEX_BIN;
  values.CODEX_BRIDGE_DESKTOP_TASKS ??= desktopOnly ? "1" : "0";
  if (!["0", "1"].includes(values.CODEX_BRIDGE_DESKTOP_TASKS)) throw new Error("CODEX_BRIDGE_DESKTOP_TASKS must be 0 or 1");
  if (values.CLAUDE_BRIDGE_PERMISSION_MODE !== undefined && !["bypass", "prompting"].includes(values.CLAUDE_BRIDGE_PERMISSION_MODE)) {
    throw new Error("CLAUDE_BRIDGE_PERMISSION_MODE must be bypass or prompting; never infer it from the recipient");
  }
  if (values.CODEX_BRIDGE_DESKTOP_TASKS === "1") values.CODEX_BRIDGE_AUTOSTART = "0";
  return stdioMcpRegistration({ name, existing, node, entry, entryArgs, launcher, envOverrides: values });
}

function readConfigSnapshot(configPath) {
  let descriptor;
  try { descriptor = fs.openSync(configPath, "r"); }
  catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
  try {
    const stats = fs.fstatSync(descriptor, { bigint: true });
    return { path: fs.realpathSync.native(configPath), contents: fs.readFileSync(descriptor, "utf8"), dev: stats.dev, ino: stats.ino, mode: Number(stats.mode & 0o777n) };
  } finally {
    fs.closeSync(descriptor);
  }
}

function writeConfigAtomically(snapshot, next) {
  const temporary = path.join(path.dirname(snapshot.path), `.${path.basename(snapshot.path)}.bridge-${process.pid}.tmp`);
  fs.writeFileSync(temporary, next, { encoding: "utf8", mode: snapshot.mode, flag: "wx" });
  try {
    const current = readConfigSnapshot(snapshot.path);
    if (!current || current.dev !== snapshot.dev || current.ino !== snapshot.ino || current.contents !== snapshot.contents) {
      throw new Error("The Codex configuration changed while the installer was updating it; nothing was changed. Run the installer again.");
    }
    replaceFileSync(temporary, snapshot.path);
  } catch (error) {
    fs.rmSync(temporary, { force: true });
    throw error;
  }
}

function verificationErrors(before, after, registration, ensureEnvVars, timeout) {
  const errors = [];
  const transport = after?.transport ?? {};
  if (transport.type !== "stdio") errors.push("transport is no longer stdio");
  if (transport.command !== registration.command) errors.push(`command is ${JSON.stringify(transport.command)}`);
  if (JSON.stringify(transport.args ?? []) !== JSON.stringify(registration.commandArgs)) errors.push(`args are ${JSON.stringify(transport.args)}`);
  if (!sameEnvironment(transport.env, registration.environment)) errors.push("the environment block changed");
  const envVars = transport.env_vars ?? [];
  for (const variable of [...(before?.transport?.env_vars ?? []), ...ensureEnvVars]) {
    if (!envVars.includes(variable)) errors.push(`env_vars lost ${variable}`);
  }
  if (timeout != null && after?.tool_timeout_sec !== timeout) errors.push("tool timeout was not registered");
  if (before) {
    if ((transport.cwd ?? null) !== (before.transport?.cwd ?? null)) errors.push("cwd changed");
    for (const field of PRESERVED_FIELDS) {
      if (field === "tool_timeout_sec" && timeout != null) continue;
      if (JSON.stringify(after[field] ?? null) !== JSON.stringify(before[field] ?? null)) errors.push(`${field} changed`);
    }
  }
  return errors;
}

export function applyStdioMcpRegistration({ name, registration, existing, run, configPath, ensureEnvVars = [], defaultToolTimeoutSec }) {
  const original = readConfigSnapshot(configPath);
  let backedUp = false;
  let written = null;
  const ensureBackup = () => {
    if (!original || backedUp) return;
    backupRegularConfigFile(original.path, `${original.path}.backup-${randomUUID()}`, original.contents, 16 * 1024 * 1024);
    backedUp = true;
  };
  const timeout = existing?.tool_timeout_sec == null ? defaultToolTimeoutSec : undefined;
  const target = { command: registration.command, args: registration.commandArgs, ensureEnvVars, defaultToolTimeoutSec: timeout };
  const editInPlace = () => {
    const current = readConfigSnapshot(configPath);
    if (!current) throw new Error("The Codex configuration file does not exist");
    const next = retargetMcpServerToml(current.contents, name, target);
    if (next === current.contents) return false;
    ensureBackup();
    writeConfigAtomically(current, next);
    written = next;
    return true;
  };
  let mode = registration.mode;
  let mutated = false;
  let edited = false;
  let envVarsAdded = ensureEnvVars.length === 0;
  let notice = null;
  try {
    if (mode === "retarget") {
      try {
        edited = editInPlace();
        mutated = edited;
        envVarsAdded = true;
      } catch (error) {
        if (!registration.args || backedUp) throw new Error(`${error.message}. ${registration.manual}`);
        mode = "add";
      }
    }
    if (mode === "add") {
      ensureBackup();
      run(registration.args);
      mutated = true;
      written = readConfigSnapshot(configPath)?.contents ?? null;
      if (!envVarsAdded || timeout != null) {
        try {
          edited = editInPlace() || edited;
          envVarsAdded = true;
        } catch (error) {
          if (timeout != null) throw error;
          notice = `Add env_vars = ${JSON.stringify(ensureEnvVars)} to the ${name} entry by hand (${error.message}).`;
        }
      }
    }
    const errors = verificationErrors(existing, JSON.parse(run(["mcp", "get", name, "--json"])), registration, envVarsAdded ? ensureEnvVars : [], timeout);
    if (errors.length) throw new Error(`Codex did not read back the expected ${name} entry (${errors.join("; ")})`);
  } catch (error) {
    if (!mutated) throw error;
    const current = readConfigSnapshot(configPath);
    if (current && current.contents !== written) throw new Error(`${error.message}; another program changed the Codex configuration meanwhile, so it was left as it is. Review the ${name} entry in ${configPath}`);
    if (original === null) fs.rmSync(configPath, { force: true });
    else if (current) writeConfigAtomically(current, original.contents);
    else fs.writeFileSync(original.path, original.contents, { encoding: "utf8", mode: original.mode, flag: "wx" });
    throw new Error(`${error.message}; the previous Codex configuration was restored`);
  }
  return { mode, edited, envVarsAdded, notice };
}
