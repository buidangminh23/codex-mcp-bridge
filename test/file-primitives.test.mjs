import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { acquireFileLock } from "../src/file-lock.mjs";
import { replaceFile, replaceFileSync } from "../src/file-replace.mjs";
import { gitExecutable } from "../src/project-policy.mjs";

function sandbox(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "file-primitives-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}
const busy = () => Object.assign(new Error("busy"), { code: "EPERM" });

test("a replacement blocked by another Windows process is retried a bounded number of times", async () => {
  let calls = 0;
  await replaceFile("a", "b", { platform: "win32", delayMs: 0, rename: async () => { if (++calls < 3) throw busy(); } });
  assert.equal(calls, 3);
  calls = 0;
  await assert.rejects(replaceFile("a", "b", { platform: "win32", delayMs: 0, rename: async () => { calls++; throw busy(); } }), /busy/);
  assert.equal(calls, 120);
  calls = 0;
  await assert.rejects(replaceFile("a", "b", { platform: "linux", delayMs: 0, rename: async () => { calls++; throw busy(); } }), /busy/);
  assert.equal(calls, 1);
});

test("a receipt survives a multi-second Windows reader without replaying the operation", async () => {
  let elapsed = 0, calls = 0;
  const delays = [];
  await replaceFile("pending", "receipt", {
    platform: "win32", maxDelayMs: 120,
    wait(ms) { delays.push(ms); elapsed += ms; },
    async rename(from, to) {
      calls++;
      assert.deepEqual([from, to], ["pending", "receipt"]);
      if (elapsed < 5200) throw busy();
    },
  });
  assert.ok(calls <= 120);
  assert.equal(delays.length, calls - 1);
  assert.ok(delays.every(ms => ms >= 0 && ms <= 120));
  assert.ok(delays[0] <= 50 && delays.at(-1) >= 70);
});

test("a synchronous replacement keeps both files when it cannot succeed", t => {
  const directory = sandbox(t);
  const target = path.join(directory, "target");
  fs.writeFileSync(target, "old");
  assert.throws(() => replaceFileSync(path.join(directory, "missing"), target), { code: "ENOENT" });
  assert.equal(fs.readFileSync(target, "utf8"), "old");
});

test("a delivery lock cannot be created through a parent segment or reclaimed from a shared file", t => {
  const directory = sandbox(t);
  const file = path.join(directory, "settings.lock");
  const nested = path.join(directory, "nested");
  fs.mkdirSync(nested);
  assert.throws(() => acquireFileLock(nested + path.sep + ".." + path.sep + "settings.lock"), /storage path/);
  assert.equal(fs.existsSync(file), false);
  fs.writeFileSync(file, "");
  fs.linkSync(file, path.join(directory, "second-name"));
  const old = new Date(Date.now() - 120000);
  fs.utimesSync(file, old, old);
  assert.throws(() => acquireFileLock(file, { waitMs: 0 }), { code: "EEXIST" });
  assert.equal(fs.statSync(file).nlink, 2);
});

test("a lock left by an ended process is taken over and a live lock is respected", t => {
  const file = path.join(sandbox(t), "settings.lock");
  const { pid } = spawnSync(process.execPath, ["-e", ""]);
  fs.writeFileSync(file, JSON.stringify({ pid, token: "ended" }));
  const lock = acquireFileLock(file, { waitMs: 200 });
  assert.equal(lock.held(), true);
  assert.throws(() => acquireFileLock(file, { waitMs: 0 }), { code: "EEXIST" });
  assert.equal(lock.held(), true);
  lock.release();
  assert.equal(fs.existsSync(file), false);
  assert.deepEqual(fs.readdirSync(path.dirname(file)), []);
});

test("old locks are cleared even when their process ID was reused", t => {
  const file = path.join(sandbox(t), "settings.lock");
  for (const [text, ageMs] of [["", 2 * 60 * 1000], ["7f3c", 11 * 60 * 1000], [JSON.stringify({ pid: process.pid, token: "reused" }), 11 * 60 * 1000]]) {
    fs.writeFileSync(file, text);
    assert.throws(() => acquireFileLock(file, { waitMs: 0 }), { code: "EEXIST" });
    assert.equal(fs.readFileSync(file, "utf8"), text);
    const old = new Date(Date.now() - ageMs);
    fs.utimesSync(file, old, old);
    acquireFileLock(file, { waitMs: 200 }).release();
    assert.equal(fs.existsSync(file), false);
  }
});

test("releasing a lock leaves a replacement owned by another process", t => {
  const file = path.join(sandbox(t), "settings.lock");
  const lock = acquireFileLock(file);
  fs.writeFileSync(file, "someone else");
  assert.equal(lock.held(), false);
  lock.release();
  assert.equal(fs.readFileSync(file, "utf8"), "someone else");
});

test("git is resolved from absolute PATH entries on Windows, never the working directory", t => {
  const directory = sandbox(t);
  assert.equal(gitExecutable({ PATH: directory }, "linux"), "git");
  assert.match(gitExecutable({ Path: `.;${"relative"}` }, "win32"), /^C:\\Program Files\\Git\\cmd\\git\.exe$/);
  if (process.platform !== "win32") return;
  fs.writeFileSync(path.join(directory, "git.exe"), "");
  assert.equal(gitExecutable({ Path: `.;"${directory}"` }, "win32"), path.join(directory, "git.exe"));
});

test("processes that find the same abandoned lock never hold it together", async t => {
  const directory = sandbox(t);
  const file = path.join(directory, "settings.lock");
  const counter = path.join(directory, "counter");
  const script = `
    import fs from "node:fs";
    import { acquireFileLock } from ${JSON.stringify(new URL("../src/file-lock.mjs", import.meta.url).href)};
    const [file, counter, at] = process.argv.slice(1);
    while (Date.now() < Number(at));
    const lock = acquireFileLock(file, { waitMs: 30000 });
    const value = Number(fs.readFileSync(counter, "utf8"));
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    fs.writeFileSync(counter, String(value + 1));
    lock.release();`;
  const { pid } = spawnSync(process.execPath, ["-e", ""]);
  for (let round = 0; round < 3; round++) {
    fs.writeFileSync(counter, "0");
    fs.writeFileSync(file, JSON.stringify({ pid, token: "ended" }));
    const at = String(Date.now() + 500);
    const codes = await Promise.all(Array.from({ length: 6 }, () => new Promise(resolve =>
      spawn(process.execPath, ["--input-type=module", "-e", script, file, counter, at], { stdio: "inherit" }).on("exit", resolve))));
    assert.deepEqual(codes, Array(6).fill(0));
    assert.equal(fs.readFileSync(counter, "utf8"), "6");
  }
  assert.deepEqual(fs.readdirSync(directory), ["counter"]);
});
