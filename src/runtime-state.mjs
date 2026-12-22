import { createHash } from "node:crypto";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

export function createRuntimeState({ directory = path.dirname(fileURLToPath(import.meta.url)), configuration = () => null } = {}) {
  let known = null;
  const signature = (files) => files.map((file) => {
    const info = statSync(path.join(directory, file), { bigint: true });
    return [file, info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(":");
  }).join("\n");
  const fingerprint = () => {
    const files = ["../package.json", ...readdirSync(directory).filter((file) => /\.(?:[cm]js|ps1)$/.test(file)).sort()];
    const current = signature(files);
    if (known?.signature === current) return known.revision;
    const revision = digest(files);
    known = signature(files) === current ? { signature: current, revision } : null;
    return revision;
  };
  const digest = (files) => {
    const hash = createHash("sha256");
    for (const file of files) {
      hash.update(file).update("\0").update(readFileSync(path.join(directory, file))).update("\0");
    }
    return hash.digest("hex");
  };
  const revision = fingerprint();
  const configured = JSON.stringify(configuration());
  const startedAt = new Date().toISOString();
  const status = () => {
    let diskRevision = null;
    let reason = null;
    try {
      diskRevision = fingerprint();
      if (diskRevision !== revision) reason = "Bridge source changed after this MCP process started";
      else if (JSON.stringify(configuration()) !== configured) reason = "Bridge routing configuration changed after this MCP process started";
    } catch {
      reason = "Bridge source or routing configuration can no longer be read";
    }
    return { pid: process.pid, startedAt, revision, diskRevision, current: reason === null, reason };
  };
  const assertCurrent = () => {
    const state = status();
    if (!state.current) throw new Error(`${state.reason}. Reconnect this MCP server in the existing Desktop task before sending. No message was sent; do not create a replacement task or use an external app-server.`);
  };
  return { status, assertCurrent };
}
