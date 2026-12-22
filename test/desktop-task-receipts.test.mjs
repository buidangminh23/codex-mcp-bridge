import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { once } from "node:events";
import * as fs from "node:fs/promises";
import { promises } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { DesktopTaskReceipts } from "../src/desktop-task-receipts.mjs";

const moduleUrl = new URL("../src/desktop-task-receipts.mjs", import.meta.url).href;
let sandbox;
let counter = 0;
before(async () => { sandbox = await fs.mkdtemp(path.join(os.tmpdir(), "desktop-receipts-")); });
after(async () => { await fs.rm(sandbox, { recursive: true, force: true }); });

function fixture(name) {
  const store = new DesktopTaskReceipts({ directory: path.join(sandbox, String(++counter)) });
  const identity = store.key({ cwd: sandbox, prompt: "Private prompt that must never be saved", name });
  return { store, key: identity.key, receipt: { version: 1, ...identity, cwd: sandbox, state: "pending", startedAt: Date.now(), ...(name ? { name } : {}) } };
}

it("refuses ambiguous receipt directories before opening a lock", () => {
  for (const directory of ["relative", path.parse(sandbox).root, sandbox + "/../other", sandbox + "/./receipts", sandbox + "/new\nline"]) {
    assert.throws(() => new DesktopTaskReceipts({ directory }), /directory|path/);
  }
});

it("preserves a replaced creation lock even when its token is copied", async () => {
  const { store, key } = fixture();
  const file = path.join(store.directory, `${key}.lock`);
  let token;
  await assert.rejects(store.withLock(key, async () => {
    token = await fs.readFile(file, "utf8");
    await fs.rename(file, `${file}.original`);
    await fs.writeFile(file, token);
  }), /lock changed/);
  assert.equal(await fs.readFile(file, "utf8"), token);
});

it("preserves replacement locks whose file IDs collide as Numbers", async (t) => {
  const { store, key } = fixture();
  await store.ensureDirectory(true);
  const file = path.join(store.directory, `${key}.lock`);
  const probe = await fs.open(path.join(store.directory, "probe"), "wx");
  const prototype = Object.getPrototypeOf(probe);
  await probe.close();
  const originalStat = prototype.stat;
  const originalLstat = promises.lstat;
  const ownedId = 9007199254740992n;
  const replacementId = ownedId + 1n;
  assert.equal(Number(ownedId), Number(replacementId));
  const statMock = t.mock.method(prototype, "stat", async function (options) {
    const info = await originalStat.call(this, options);
    info.ino = options?.bigint ? ownedId : Number(ownedId);
    return info;
  });
  const lstatMock = t.mock.method(promises, "lstat", async function (target, options) {
    const info = await originalLstat.call(this, target, options);
    if (target === file) info.ino = options?.bigint ? replacementId : Number(replacementId);
    return info;
  });
  syncBuiltinESMExports();
  let token;
  try {
    await assert.rejects(store.withLock(key, async () => {
      token = await fs.readFile(file, "utf8");
      await fs.rename(file, `${file}.original`);
      await fs.writeFile(file, token);
    }), /lock changed/);
    assert.equal(await fs.readFile(file, "utf8"), token);
  } finally {
    statMock.mock.restore();
    lstatMock.mock.restore();
    syncBuiltinESMExports();
  }
});

it("rejects receipt growth and disappearance during a bounded read", async (t) => {
  for (const operation of ["grow", "remove"]) {
    const { store, key, receipt } = fixture();
    await store.write(key, receipt);
    const file = path.join(store.directory, `${key}.json`);
    const probe = await fs.open(file, "r");
    const prototype = Object.getPrototypeOf(probe);
    await probe.close();
    const original = prototype.stat;
    let changed = false;
    const mock = t.mock.method(prototype, "stat", async function (...args) {
      const info = await original.apply(this, args);
      if (!changed) {
        changed = true;
        if (operation === "grow") await fs.appendFile(file, " ".repeat(70000));
        else await fs.unlink(file);
      }
      return info;
    });
    try {
      await assert.rejects(store.read(key), /unsafe or corrupt.*Do not resend/);
      assert.equal(changed, true);
    } finally { mock.mock.restore(); }
  }
});

/**
 * Bounded by default so a wedged child fails the test instead of running to the
 * CI job wall, and opted out of explicitly by the one caller whose child is
 * meant to outlive the call: the lock holder below blocks on stdin until the
 * test releases it, so a timeout would kill a healthy process mid-test. Every
 * other caller awaits `completed`, and a killed child reports a null exit code
 * that the surrounding assertions already reject.
 */
function child(code, args, { longLived = false } = {}) {
  const process = spawn(globalThis.process.execPath, ["--input-type=module", "-e", `import { DesktopTaskReceipts } from ${JSON.stringify(moduleUrl)}; ${code}`, ...args], { stdio: ["pipe", "pipe", "pipe"], ...(longLived ? {} : { timeout: 15000 }) });
  let stdout = "";
  let stderr = "";
  process.stdout.on("data", (data) => { stdout += data; });
  process.stderr.on("data", (data) => { stderr += data; });
  const completed = once(process, "close").then(([code]) => ({ code, stdout, stderr }));
  return { process, completed };
}

describe("durable Desktop task creation receipts", () => {
  it("separates explicit request identities from titles and legacy keys and persists the request", async () => {
    const { store } = fixture();
    const requestId = randomUUID();
    const args = { cwd: sandbox, prompt: "Initial brief", name: "Feature", requestId };
    const identity = store.key(args);
    assert.equal(store.key({ ...args, name: "Changed title", prompt: "Edited retry", requestId: requestId.toUpperCase() }).key, identity.key);
    assert.notEqual(store.key({ ...args, requestId: randomUUID() }).key, identity.key);
    assert.notEqual(store.key({ ...args, requestId: undefined }).key, identity.key);
    await store.write(identity.key, { version: 1, ...identity, cwd: sandbox, name: args.name, state: "pending", startedAt: Date.now() });
    assert.equal((await new DesktopTaskReceipts({ directory: store.directory }).read(identity.key)).requestId, requestId);
    for (const invalid of ["", "not-a-uuid", null, 123]) assert.throws(() => store.key({ ...args, requestId: invalid }), /requestId must be a stable UUID/);
    await assert.rejects(store.write(identity.key, { version: 1, ...identity, requestId: randomUUID(), cwd: sandbox, state: "pending", startedAt: Date.now() }), /unsafe or corrupt/);
  });

  it("keys exact prompts and normalized explicit names without storing prompt text", async () => {
    const { store, key, receipt } = fixture();
    assert.notEqual(store.key({ cwd: sandbox, prompt: "one" }).key, store.key({ cwd: sandbox, prompt: "one " }).key);
    assert.equal(store.key({ cwd: sandbox, prompt: "one", name: " Task  name " }).key, store.key({ cwd: sandbox, prompt: "changed", name: "Task name" }).key);
    if (process.platform === "win32") assert.equal(store.key({ cwd: sandbox.toUpperCase(), prompt: "Private prompt that must never be saved" }).key, key);
    await store.write(key, receipt);
    const saved = await fs.readFile(path.join(store.directory, `${key}.json`), "utf8");
    assert.ok(!saved.includes("Private prompt"));
    assert.equal((await store.read(key)).state, "pending");
  });

  it("preserves pending and unknown receipts across store instances and processes without expiry", async () => {
    const { store, key, receipt } = fixture();
    await store.write(key, { ...receipt, startedAt: 0 });
    assert.equal((await new DesktopTaskReceipts({ directory: store.directory }).read(key)).state, "pending");
    const result = await child('const s = new DesktopTaskReceipts({directory:process.argv[1]}); const r = await s.read(process.argv[2]); console.log(r.state); await s.write(r.key, {...r,state:"unknown"});', [store.directory, key]).completed;
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.stdout.trim(), "pending");
    assert.equal((await store.read(key)).state, "unknown");
    assert.equal((await store.read(key)).startedAt, 0);
  });

  it("atomically replaces a pending receipt with a known task and leaves no temporary files", async () => {
    const { store, key, receipt } = fixture("Task");
    await store.withLock(key, async () => {
      await store.write(key, receipt);
      await store.write(key, { ...receipt, state: "known", threadId: "thread-123", projectId: "project-456", projectName: "Project" });
    });
    assert.equal((await store.read(key)).threadId, "thread-123");
    assert.deepEqual(await fs.readdir(store.directory), [`${key}.json`]);
    if (process.platform !== "win32") {
      assert.equal((await fs.stat(store.directory)).mode & 0o777, 0o700);
      assert.equal((await fs.stat(path.join(store.directory, `${key}.json`))).mode & 0o777, 0o600);
    }
  });

  it("rejects corrupt and unsafe receipts without overwriting them", async () => {
    const { store, key, receipt } = fixture();
    assert.equal(await store.read(key), null);
    await store.write(key, receipt);
    const file = path.join(store.directory, `${key}.json`);
    for (const invalid of ["{", JSON.stringify({ ...receipt, prompt: "private" }), JSON.stringify({ ...receipt, state: "known" }), JSON.stringify({ ...receipt, cwd: path.join(sandbox, "different") }), JSON.stringify({ ...receipt, promptHash: "invalid" })]) {
      await fs.writeFile(file, invalid);
      await assert.rejects(store.read(key), /unsafe or corrupt.*Do not resend/);
      await assert.rejects(store.write(key, receipt), /unsafe or corrupt/);
      assert.equal(await fs.readFile(file, "utf8"), invalid);
    }
    await assert.rejects(store.read("../escape"), /Invalid.*key/);
    await assert.rejects(store.write("../escape", receipt), /Invalid.*key/);
    await assert.rejects(store.withLock("../escape", () => assert.fail()), /Invalid.*key/);
  });

  it("holds one exclusive creation lock across actual concurrent processes", async () => {
    const { store, key } = fixture();
    const holder = child('const s = new DesktopTaskReceipts({directory:process.argv[1]}); await s.withLock(process.argv[2], async () => { console.log("locked"); await new Promise(resolve => process.stdin.once("data", resolve)); }); process.stdin.destroy();', [store.directory, key], { longLived: true });
    try {
      await once(holder.process.stdout, "data");
      const competing = await child('const s = new DesktopTaskReceipts({directory:process.argv[1]}); await s.withLock(process.argv[2], () => console.log("unexpected"));', [store.directory, key]).completed;
      assert.notEqual(competing.code, 0);
      assert.match(competing.stderr, /already in progress.*Locks never expire automatically/);
      assert.equal(competing.stdout, "");
      holder.process.stdin.write("release");
      const finished = await holder.completed;
      assert.equal(finished.code, 0, finished.stderr);
      await store.withLock(key, async () => {});
    } finally {
      if (holder.process.exitCode === null) holder.process.kill();
      await holder.completed;
    }
  });

  it("retains a crashed process lock and releases its own lock after callback failures", async () => {
    const { store, key } = fixture();
    await assert.rejects(store.withLock(key, async () => { throw new Error("callback failed"); }), /callback failed/);
    await assert.rejects(store.withLock(key, async () => {
      await fs.writeFile(path.join(store.directory, `${key}.lock`), "another owner");
      throw new Error("original failure");
    }), /original failure/);
    assert.equal(await store.releaseStaleLock(key, 60000), false);
    assert.equal(await store.releaseStaleLock(key, -1), true);
    assert.equal(await store.releaseStaleLock(key, -1), false);
    const result = await child('const s = new DesktopTaskReceipts({directory:process.argv[1]}); await s.withLock(process.argv[2], () => process.exit(9));', [store.directory, key]).completed;
    assert.equal(result.code, 9);
    const file = path.join(store.directory, `${key}.lock`);
    await fs.utimes(file, 0, 0);
    await assert.rejects(new DesktopTaskReceipts({ directory: store.directory }).withLock(key, () => assert.fail()), /already in progress.*never expire/);
    assert.ok((await fs.stat(file)).isFile());
  });
});
