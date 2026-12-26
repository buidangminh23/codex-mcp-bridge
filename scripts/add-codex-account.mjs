#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readCodexAccountContext } from "../src/codex-account-context.mjs";
import { exitForVersionRequest } from "../src/cli-version.mjs";
import { isMainModule, stableInstallPath, stableNodeBin } from "../src/install-paths.mjs";
import { homeDir } from "../src/platform.mjs";
import { applyJsonEdits, planOutboundCodexAccount } from "./install-antigravity-bridge.mjs";

const NAME = /^[a-z0-9]{1,32}$/;
const USAGE = "Usage: codex-bridge-add-account <name>\nRegister another Codex Desktop account whose data is in ~/.codex-<name>. Sign in to that Codex window first. Lowercase letters and digits only.";
const SHARED_ENVIRONMENT = ["CODEX_BIN", "CLAUDE_DESKTOP_USER_DATA", "CODEX_BRIDGE_DESKTOP_TASKS", "CODEX_BRIDGE_AUTOSTART",
  "CODEX_BRIDGE_THREAD_POLICY", "CODEX_BRIDGE_ALLOWED_ROOTS", "CODEX_BRIDGE_PROJECT_POLICY"];

export function planCodexAccount({ name, home = homeDir(), code = {}, env = process.env, readAccount = readCodexAccountContext }) {
  if (!NAME.test(name ?? "")) throw new Error(USAGE);
  const codex = path.join(home, `.codex-${name}`);
  const account = readAccount({ env, root: codex });
  if (account.status !== "verified") throw new Error(`Codex account ${name} is ${account.status}: ${account.reason}. Open Codex Desktop with CODEX_HOME=${codex}, sign in, then retry.`);
  const primary = readAccount({ env, root: path.join(home, ".codex") });
  if (primary.fingerprint === account.fingerprint) throw new Error(`${codex} is signed in to the same Codex account as ~/.codex. Sign in to a different account there, then retry.`);
  const source = code.mcpServers?.["codex-bridge"]?.env ?? {};
  const shared = Object.fromEntries(SHARED_ENVIRONMENT.filter((key) => typeof source[key] === "string").map((key) => [key, source[key]]));
  const clean = Object.fromEntries(Object.entries(env).filter(([key]) => !/^(?:CODEX_|CLAUDE_BRIDGE_|ANTIGRAVITY_|AGENT_RELAY_)/.test(key)));
  if (env.CODEX_BRIDGE_SUPERVISOR === "node") clean.CODEX_BRIDGE_SUPERVISOR = "node";
  if (env.CODEX_NATIVE_RELAY_NODE && path.isAbsolute(env.CODEX_NATIVE_RELAY_NODE)) clean.CODEX_NATIVE_RELAY_NODE = env.CODEX_NATIVE_RELAY_NODE;
  const environment = { ...clean, ...shared, ...(env.CODEX_EXE ? { CODEX_EXE: env.CODEX_EXE } : shared.CODEX_BIN ? { CODEX_EXE: shared.CODEX_BIN } : {}), CODEX_HOME: codex };
  return { codex, environment, steps: [
    ["install-native-relay.mjs", "--setup", "--desktop-tasks"],
    ["install-codex-mcp.mjs", "--setup"],
    ["install-antigravity-bridge.mjs", "--codex", "--setup"],
    ["install-claude-code.mjs", "--install", "--setup", "--name", `codex-bridge-${name}`],
  ] };
}

if (isMainModule(process.argv[1], import.meta.url)) {
  exitForVersionRequest(import.meta.url);
  try {
    const root = stableInstallPath(path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."));
    const codeFile = path.join(process.env.CLAUDE_CONFIG_DIR || homeDir(), ".claude.json");
    const code = fs.existsSync(codeFile) ? JSON.parse(fs.readFileSync(codeFile, "utf8").replace(/^\uFEFF/, "")) : {};
    const plan = planCodexAccount({ name: process.argv[2], code });
    for (const [script, ...args] of plan.steps) {
      const result = spawnSync(process.execPath, [path.join(root, "scripts", script), ...args], { env: plan.environment, encoding: "utf8", windowsHide: true, timeout: 180000 });
      if (result.error || result.status !== 0) throw new Error(`${script} failed: ${(result.stderr || result.error?.message || `exit ${result.status}`).trim().slice(0, 600)}`);
      console.log(`configured: ${script}`);
    }
    const name = process.argv[2];
    const outbound = planOutboundCodexAccount({ home: homeDir(), root, node: stableNodeBin(), name, codexHome: plan.codex, projectPolicy: plan.environment.CODEX_BRIDGE_PROJECT_POLICY, env: plan.environment, dryRun: false });
    if (outbound.status === "planned") applyJsonEdits([outbound.edit]);
    if (outbound.status === "missing") {
      console.log(`Codex account ${name} is registered as codex-bridge-${name} in Claude Code. Antigravity mcp_config.json was not found, so agent-bridge-${name} was not added. Reopen that Codex window once, and start a new Claude Code session to load the new entry.`);
    } else {
      console.log(`Codex account ${name} is registered as codex-bridge-${name} in Claude Code and agent-bridge-${name} in Antigravity. Reopen that Codex window once, and start a new Claude Code session to load the new entry.`);
    }
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
