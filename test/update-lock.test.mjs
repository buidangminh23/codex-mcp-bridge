import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { acquireUpdateLock, updateInProgress } from "../src/update-lock.mjs";

function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "update-lock-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return { directory, file: path.join(directory, "update.lock") };
}

test("the non-mutating update probe recognizes live, interrupted, and stale installs", t => {
  const { directory, file } = fixture(t);
  assert.equal(updateInProgress({ directory }), false);
  const release = acquireUpdateLock({ directory });
  try {
    const data = fs.readFileSync(file, "utf8");
    assert.equal(updateInProgress({ directory }), true);
    assert.equal(updateInProgress({ directory, now: () => Date.now() + 3600000 }), false);
    assert.equal(fs.readFileSync(file, "utf8"), data);
  } finally { release(); }
  assert.equal(updateInProgress({ directory }), false);
  const { pid } = spawnSync(process.execPath, ["-e", ""]);
  fs.writeFileSync(file, JSON.stringify({ pid, token: "stopped" }));
  assert.equal(updateInProgress({ directory }), false);
  assert.equal(fs.existsSync(file), true);
});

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

test("an interrupted update removes its lock", { skip: process.platform === "win32" }, async (t) => {
  const { directory, file } = fixture(t);
  const script = `import { acquireUpdateLock } from ${JSON.stringify(new URL("../src/update-lock.mjs", import.meta.url).href)}; acquireUpdateLock({ directory: ${JSON.stringify(directory)} }); console.log("held"); setInterval(() => {}, 1000);`;
  const child = spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: ["ignore", "pipe", "inherit"] });
  await new Promise(resolve => child.stdout.once("data", resolve));
  assert.equal(fs.existsSync(file), true);
  const ended = new Promise(resolve => child.once("exit", resolve));
  child.kill("SIGINT");
  await ended;
  assert.equal(fs.existsSync(file), false);
});

test("the update command refuses to start while another one runs", (t) => {
  const { directory } = fixture(t);
  const release = acquireUpdateLock({ directory: path.join(directory, ".config", "GptClaudeBridge") });
  t.after(release);
  const result = spawnSync(process.execPath, [path.resolve("scripts/update.mjs"), "--json"], { encoding: "utf8", env: { ...process.env, HOME: directory, USERPROFILE: directory, CODEX_BRIDGE_UPDATE_HANDOFF: "", CODEX_BRIDGE_SKIP_SETUP: "1" } });
  assert.equal(result.status, 1);
  assert.equal(JSON.parse(result.stdout).diagnostic.code, "UPDATE_IN_PROGRESS");
});
