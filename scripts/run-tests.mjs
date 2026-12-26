import { spawn } from "node:child_process";
import { isMainModule } from "../src/install-paths.mjs";

const SESSION_VARIABLE = /^(?:CLAUDE|CLAUDECODE|CODEX_|ANTHROPIC_|AGENT_RELAY_|MCP_)/i;

export function hermeticTestEnv(env = process.env) {
  return Object.fromEntries(Object.entries(env).filter(([name, value]) => !SESSION_VARIABLE.test(name) || (name === "CODEX_BRIDGE_TEST_RUST" && value === "1")));
}

if (isMainModule(process.argv[1], import.meta.url)) {
  const child = spawn(process.execPath, ["--test", ...process.argv.slice(2)], { stdio: "inherit", env: hermeticTestEnv() });
  for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => child.kill(signal));
  child.on("exit", (code, signal) => process.exit(signal ? 1 : code ?? 1));
}
