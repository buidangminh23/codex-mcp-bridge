import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { readRegularConfigFile, backupRegularConfigFile } from "./project-policy.mjs";
import { stableInstallPath, stableNodeBin } from "./install-paths.mjs";
import { replaceFileSync } from "./file-replace.mjs";
import { homeDir } from "./platform.mjs";

// Optional UI adapter discovery. Neither bridge startup nor policy evaluation reads
// this file. Removing the card extension or this descriptor cannot stop messaging.
export function registerProjectManager({ policyFile, env = process.env, executable = stableNodeBin(env) } = {}) {
  if (!path.isAbsolute(policyFile ?? "")) throw new Error("Manager policy path must be absolute");
  const home = homeDir(env);
  const file = path.join(home, ".config", "GptClaudeBridge", "management.json");
  const value = { version: 1, node: executable,
    script: stableInstallPath(fileURLToPath(new URL("../scripts/bridge-projects.mjs", import.meta.url)), env),
    policyFile, configFile: env.CLAUDE_CONFIG_DIR ? path.join(env.CLAUDE_CONFIG_DIR, ".claude.json") : path.join(home, ".claude.json") };
  if (!Object.values(value).filter(v => typeof v === "string").every(v => path.isAbsolute(v))) throw new Error("Manager paths must be absolute");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const next = JSON.stringify(value, null, 2) + "\n";
  const read = () => readRegularConfigFile(file, { maxBytes: 16384, missing: true, label: "Invalid manager descriptor" });
  const before = read();
  if (next === before) return { file, changed: false };
  const temp = file + ".pending-" + randomUUID();
  try {
    fs.writeFileSync(temp, next, { flag: "wx", mode: 0o600 });
    if (read() !== before) throw new Error("Manager descriptor changed concurrently");
    if (before !== null) backupRegularConfigFile(file, file + ".backup-" + randomUUID(), before, 16384);
    replaceFileSync(temp, file);
  } finally { fs.rmSync(temp, { force: true }); }
  return { file, changed: true };
}
