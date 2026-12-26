import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { it } from "node:test";

import { createHandshakeCache, handshakeIdentity } from "../src/handshake-cache.mjs";

it("reuses a handshake whose protocol version was negotiated down", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-handshake-"));
  try {
    const cache = createHandshakeCache({ directory, identity: "a".repeat(64) });
    const initialize = { protocolVersion: "2025-11-25", capabilities: { tools: {} } };
    const catalog = { tools: [{ name: "one" }] };
    assert.equal(cache.write("2026-07-28", initialize, catalog), true);
    assert.deepEqual(cache.read("2026-07-28"), { initialize, catalog });
    assert.equal(cache.read("2025-11-25"), null);
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

it("answers a warm connection before loading snapshot preparation", () => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "bridge-startup-")));
  try {
    const src = path.join(root, "src");
    fs.cpSync(new URL("../src/", import.meta.url), src, { recursive: true, filter: file => path.basename(file) !== "native" });
    fs.writeFileSync(path.join(root, "package.json"), '{"type":"module","version":"1.0.0"}');
    fs.appendFileSync(path.join(src, "release-snapshot.mjs"), '\nprocess.stdout.write(\'{"snapshot":true}\\n\', () => process.exit(0));\nawait new Promise(() => {});\n');
    const directory = path.join(root, "cache");
    const env = { ...process.env, CODEX_BRIDGE_RUNTIME_CACHE: directory, CODEX_BRIDGE_HARDENED: "0", CODEX_BRIDGE_EARLY_HANDSHAKE: "1" };
    const entry = "index.mjs";
    const identity = handshakeIdentity({ root, entry, env });
    const initialize = { protocolVersion: "2025-06-18", capabilities: { tools: {} } };
    const catalog = { tools: [{ name: "one" }] };
    assert.equal(createHandshakeCache({ directory, identity }).write(initialize.protocolVersion, initialize, catalog), true);
    const args = [path.join(src, "supervisor-prepare.mjs"), root, entry, "first", "0", "1", ""];
    const output = execFileSync(process.execPath, args, { env, encoding: "utf8", windowsHide: true, timeout: 15000 });
    assert.deepEqual(output.trim().split(/\r?\n/).map(s => JSON.parse(s)), [
      { entries: { [initialize.protocolVersion]: { initialize, catalog } } },
      { snapshot: true },
    ]);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
