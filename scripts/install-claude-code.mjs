#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { homeDir } from "../src/platform.mjs";
import { activeClaudeDesktopConfigPath } from "../src/desktop-account-context.mjs";
import { checkCodeRegistration, planCodeRegistration, planInitialCodeRegistration } from "../src/claude-code-registration.mjs";
import { readProjectPolicy, readRegularConfigFile, backupRegularConfigFile } from "../src/project-policy.mjs";
import { exitForVersionRequest } from "../src/cli-version.mjs";
import { stableInstallPath, stableNodeBin } from "../src/install-paths.mjs";
import { replaceFileSync } from "../src/file-replace.mjs";

exitForVersionRequest(import.meta.url);

const args = process.argv.slice(2);
const option = (key, fallback) => { const index = args.indexOf(key); return index < 0 ? fallback : args[index + 1]; };
const codeFile = option("--code-config", path.join(process.env.CLAUDE_CONFIG_DIR || homeDir(), ".claude.json"));
const desktopFile = option("--desktop-config", null) ?? activeClaudeDesktopConfigPath();
const policyFile = option("--policy", process.env.CODEX_BRIDGE_PROJECT_POLICY);
const maxConfigBytes = 8 * 1024 * 1024;
const parse = (raw, file) => {
  const text = (raw ?? "").replace(/^\uFEFF/, "");
  if (!text.trim()) return {};
  try { return JSON.parse(text); }
  catch (cause) { throw new Error(`Invalid JSON in ${file}`, { cause }); }
};
const read = (file) => readRegularConfigFile(file, { maxBytes: maxConfigBytes, missing: true });
try {
  const files = [codeFile, desktopFile];
  const originals = files.map(read);
  const [code, desktop] = originals.map((raw, index) => parse(raw, files[index]));
  const apply = (plan) => {
    const contents = [plan.code, plan.desktop].map((value) => JSON.stringify(value, null, 2) + "\n");
    const suffix = randomUUID();
    const written = [];
    try {
      for (let index = 0; index < files.length; index++) {
        const file = files[index];
        const now = read(file);
        if (now !== originals[index]) throw new Error(`Configuration changed concurrently: ${file}`);
        if (now === null && index === 1 && !Object.keys(plan.desktop.mcpServers ?? {}).length) continue;
        if (now !== null && JSON.stringify(parse(now, file)) === JSON.stringify([plan.code, plan.desktop][index])) continue;
        if (now !== null) backupRegularConfigFile(file, `${file}.backup-${suffix}`, now, maxConfigBytes);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        const temporary = `${file}.pending-${suffix}`;
        try {
          fs.writeFileSync(temporary, contents[index], { flag: "wx", mode: 0o600 });
          if (read(file) !== now) throw new Error(`Configuration changed concurrently: ${file}`);
          replaceFileSync(temporary, file);
        } finally { fs.rmSync(temporary, { force: true }); }
        written.push(index);
        if (read(file) !== contents[index]) throw new Error(`Configuration readback failed: ${file}`);
      }
    } catch (error) {
      const remaining = [];
      for (const index of written.reverse()) {
        const file = files[index];
        const temporary = `${file}.rollback-${suffix}`;
        try {
          if (read(file) !== contents[index]) { remaining.push(file); continue; }
          if (originals[index] === null) fs.unlinkSync(file);
          else {
            fs.writeFileSync(temporary, originals[index], { flag: "wx", mode: 0o600 });
            if (read(file) !== contents[index]) { remaining.push(file); continue; }
            replaceFileSync(temporary, file);
          }
        } catch { remaining.push(file); }
        finally { fs.rmSync(temporary, { force: true }); }
      }
      if (remaining.length) error.message += `; rollback requires review: ${remaining.join(", ")}`;
      throw error;
    }
    return written.length;
  };
  if (args.includes("--install")) {
    if (args.includes("--check") || args.includes("--apply")) throw new Error("Use --install separately from --check or --apply");
    const root = stableInstallPath(path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."));
    const dryRun = args.includes("--dry-run");
    const plan = planInitialCodeRegistration({ code, desktop, root, node: stableNodeBin(), environment: process.env, name: option("--name", "codex-bridge"), setup: args.includes("--setup"), dryRun });
    const writtenFiles = dryRun ? 0 : apply(plan);
    console.log(JSON.stringify({ action: dryRun ? "plan" : "install", configured: !dryRun, liveVerified: false,
      changes: plan.changes, notices: plan.notices, writtenFiles, restartRequired: writtenFiles > 0 }, null, 2));
  } else if (args.includes("--check")) {
    const result = checkCodeRegistration({ code, desktop });
    if (result.policyFile) { try { readProjectPolicy(result.policyFile); } catch (error) { result.issues.push(error.message); result.ready = false; } }
    console.log(JSON.stringify(result, null, 2));
    if (!result.ready) process.exitCode = 1;
  } else {
    if (!policyFile) throw new Error("Specify --policy <absolute shared projects.json>; initialize its authorized projects first");
    readProjectPolicy(policyFile);
    const plan = planCodeRegistration({ code, desktop, policyFile });
    console.log(JSON.stringify({ action: args.includes("--apply") ? "apply" : "plan", changes: plan.changes, policyFile }, null, 2));
    if (args.includes("--apply")) {
      if (!args.includes("--clients-stopped")) throw new Error("Exit Claude and the configuration manager first, then pass --clients-stopped to avoid their overwriting the migration");
      apply(plan);
      console.log("Shared policy migration applied. Loaded Code registrations have not been verified; codex_bridge_status reports the active configuration. The configuration manager's matching entry must use the same policy file.");
    }
  }
} catch (error) { console.error(error.message); process.exitCode = 1; }
