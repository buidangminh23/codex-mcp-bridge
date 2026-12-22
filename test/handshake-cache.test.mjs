import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { it } from "node:test";

import { createHandshakeCache } from "../src/handshake-cache.mjs";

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
