import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const source = fileURLToPath(new URL("../../src/", import.meta.url));
const binary = path.join(source, "..", "libexec", `${process.platform}-${process.arch}`, process.platform === "win32" ? "mcp-supervisor.exe" : "mcp-supervisor");
export const rustRequested = process.env.CODEX_BRIDGE_TEST_RUST === "1";
export const rustAvailable = fs.statSync(binary, { throwIfNoEntry: false })?.isFile() === true;

if (rustRequested && !rustAvailable) throw new Error(`CODEX_BRIDGE_TEST_RUST=1 requires the native MCP supervisor at ${binary}`);

export function rustSupervisorCommand({ root, entry, node = process.execPath, script = path.join(source, "mcp-supervisor.mjs"), followInstall, earlyHandshake }) {
  const args = [script, entry, node];
  if (root) args.push("--root", root);
  if (followInstall) args.push("--follow-install");
  if (earlyHandshake === false) args.push("--no-early-handshake");
  return { command: binary, args };
}
