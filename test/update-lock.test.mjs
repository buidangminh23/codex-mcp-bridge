import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { acquireUpdateLock } from "../src/update-lock.mjs";

function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "update-lock-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return { directory, file: path.join(directory, "update.lock") };
}

test("one update at a time holds the lock", (t) => {
  const { directory, file } = fixture(t);
  const release = acquireUpdateLock({ directory });
  assert.equal(acquireUpdateLock({ directory }), null);
  release();
  assert.equal(fs.existsSync(file), false);
  acquireUpdateLock({ directory })();
});

test("a lock from a stopped or very old update is taken over", (t) => {
  const { directory, file } = fixture(t);
  const { pid } = spawnSync(process.execPath, ["-e", ""]);
  fs.writeFileSync(file, JSON.stringify({ pid, token: "stopped" }));
  const release = acquireUpdateLock({ directory });
  assert.equal(typeof release, "function");
  assert.equal(acquireUpdateLock({ directory }), null);
  const next = acquireUpdateLock({ directory, now: () => Date.now() + 3600000 });
  assert.equal(typeof next, "function");
  release();
  assert.equal(fs.existsSync(file), true);
  next();
  assert.deepEqual(fs.readdirSync(directory), []);
});

test("the update command refuses to start while another one runs", (t) => {
  const { directory } = fixture(t);
  const release = acquireUpdateLock({ directory: path.join(directory, ".config", "GptClaudeBridge") });
  t.after(release);
  const result = spawnSync(process.execPath, [path.resolve("scripts/update.mjs"), "--json"], { encoding: "utf8", env: { ...process.env, HOME: directory, USERPROFILE: directory, CODEX_BRIDGE_UPDATE_HANDOFF: "", CODEX_BRIDGE_SKIP_SETUP: "1" } });
  assert.equal(result.status, 1);
  assert.equal(JSON.parse(result.stdout).diagnostic.code, "UPDATE_IN_PROGRESS");
});
