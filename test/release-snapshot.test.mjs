import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import childProcess, { spawn, spawnSync } from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { createHash, randomUUID } from "node:crypto";
import { it } from "node:test";
import { statWithDeviceSync } from "../src/file-identity.mjs";
import { createReleaseSnapshot, monitorSourceRevision, prepareReleaseSnapshot, prepareSupervisorSnapshot, pruneReleaseSnapshots, runningCommandLines, sourceRevision } from "../src/release-snapshot.mjs";

function installation(t, manifest = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-hoisted-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const modules = path.join(directory, "project", "node_modules");
  const root = path.join(modules, "@fixture", "bridge");
  fs.mkdirSync(path.join(root, "src"), { recursive: true });
  fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "@fixture/bridge", type: "module", ...manifest }));
  fs.writeFileSync(path.join(root, "src", "index.mjs"), "export const value = 1;");
  return { directory, modules, root, cache: path.join(directory, "cache") };
}

function dependency(modules, name, value, manifest = {}, code) {
  const directory = path.join(modules, name);
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, "package.json"), JSON.stringify({ name, version: "1.0.0", main: "index.cjs", ...manifest }));
  fs.writeFileSync(path.join(directory, "index.cjs"), code ?? `module.exports = ${JSON.stringify(value)};`);
  return directory;
}

const runtimeRequire = (snapshot) => createRequire(path.join(snapshot.directory, "src", "index.mjs"));

function largeInstallation(t) {
  const fixture = installation(t, { dependencies: { leaf: "*" } });
  const leaf = dependency(fixture.modules, "leaf", "original");
  for (let i = 0; i < 130; i++) fs.writeFileSync(path.join(leaf, String(i)), "file-" + i);
  return fixture;
}

it("shares one verified cold runtime across supervisor workers and matches the synchronous installer", async t => {
  const { root, cache, directory } = largeInstallation(t);
  const sync = createReleaseSnapshot(root, { cache: path.join(directory, "sync") });
  const results = await Promise.all([1, 2].map(async () => {
    const result = await prepareReleaseSnapshot(root, { cache, lease: true });
    t.after(() => result.lease.release());
    return result;
  }));
  assert.equal(results.filter(result => result.copy === "reused").length, 1);
  for (const result of results) {
    assert.equal(result.key, sync.key);
    assert.equal(runtimeRequire(result)("leaf"), "original");
    assert.ok(fs.existsSync(result.lease.file));
  }
  assert.notEqual(results[0].lease.file, results[1].lease.file);
  assert.equal(createReleaseSnapshot(root, { cache }).copy, "reused");
  assert.equal(fs.readdirSync(cache).some(file => /\.lock$|\.tmp$|^\.preparing-/.test(file)), false);
});

it("bounds cold Windows opens, preserves digest order and keeps the warm path synchronous", { skip: process.platform !== "win32" }, async t => {
  const { root, cache, directory } = largeInstallation(t);
  const sync = createReleaseSnapshot(root, { cache: path.join(directory, "sync") });
  let count = 0;
  let peak = 0;
  const pending = [];
  t.mock.method(fs, "open", (file, flags, done) => {
    count++;
    const fd = fs.openSync(file, flags);
    pending.push(() => done(null, fd));
    peak = Math.max(peak, pending.length);
    if (pending.length === 1) queueMicrotask(() => {
      while (pending.length) pending.pop()();
    });
  });
  const cold = await prepareSupervisorSnapshot(root, { cache });
  assert.equal(peak, 4);
  assert.equal(count, 132);
  assert.equal(cold.key, sync.key);
  const warm = await prepareSupervisorSnapshot(root, { cache });
  assert.equal(warm.key, cold.key);
  assert.equal(warm.copy, "reused");
  assert.equal(count, 132);
});

it("keeps the first-run lock until outstanding Windows opens drain on error", { skip: process.platform !== "win32" }, async t => {
  const { root, cache } = largeInstallation(t);
  let count = 0;
  const outstanding = new Set();
  const locked = [];
  const close = fs.closeSync;
  t.mock.method(fs, "closeSync", fd => {
    outstanding.delete(fd);
    return close(fd);
  });
  t.mock.method(fs, "open", (file, flags, done) => {
    if (++count === 1) return queueMicrotask(() => done(Object.assign(new Error("disk error"), { code: "EIO" })));
    const fd = fs.openSync(file, flags);
    outstanding.add(fd);
    setImmediate(() => {
      locked.push(fs.readdirSync(cache).some(name => name.endsWith(".json.lock")));
      done(null, fd);
    });
  });
  await assert.rejects(prepareSupervisorSnapshot(root, { cache, lease: true }), { code: "EIO" });
  assert.equal(count, 4);
  assert.deepEqual(locked, [true, true, true]);
  assert.equal(outstanding.size, 0);
  assert.deepEqual(fs.readdirSync(cache), []);
  t.mock.restoreAll();
  assert.equal((await prepareSupervisorSnapshot(root, { cache })).copy, "copyfile");
});

it("rejects changes between Windows dependency inspection and async open completion", { skip: process.platform !== "win32" }, async t => {
  const { root, cache } = largeInstallation(t);
  const open = fs.open;
  let changed = false;
  t.mock.method(fs, "open", (file, flags, done) => {
    if (!changed) {
      changed = true;
      fs.appendFileSync(file, "changed");
    }
    open(file, flags, done);
  });
  await assert.rejects(prepareSupervisorSnapshot(root, { cache, lease: true }), /changed during integrity verification/);
  assert.equal(changed, true);
  assert.deepEqual(fs.readdirSync(cache), []);
});

it("rechecks every dependency on each side once when a verified runtime can be reused", t => {
  const { root, modules, cache } = installation(t, { dependencies: { leaf: "*" } });
  const leaf = dependency(modules, "leaf", "original");
  const first = createReleaseSnapshot(root, { cache });
  const paths = [path.join(fs.realpathSync.native(leaf), "index.cjs"), path.join(first.directory, "node_modules", "leaf", "index.cjs")];
  const reads = new Map(paths.map(file => [file, 0]));
  const stat = fs.statSync;
  t.mock.method(fs, "statSync", (file, ...args) => {
    if (reads.has(file) && args[0]?.bigint) reads.set(file, reads.get(file) + 1);
    return stat(file, ...args);
  });
  for (const file of paths) statWithDeviceSync(file, { bigint: true });
  const singlePass = [...reads.values()];
  assert.ok(singlePass.every(value => value > 0));
  for (const file of paths) reads.set(file, 0);
  const next = createReleaseSnapshot(root, { cache });
  t.mock.restoreAll();
  assert.equal(next.copy, "reused");
  assert.equal(next.key, first.key);
  assert.deepEqual([...reads.values()], singlePass);
});

it("discards the cached candidate if a dependency changes during runtime validation", t => {
  const { root, modules, cache } = installation(t, { dependencies: { leaf: "*" } });
  const leaf = dependency(modules, "leaf", "original");
  const first = createReleaseSnapshot(root, { cache });
  let replaced = false;
  const read = fs.readdirSync;
  t.mock.method(fs, "readdirSync", (file, ...args) => {
    if (!replaced && String(file).startsWith(first.directory + path.sep)) {
      replaced = true;
      fs.writeFileSync(path.join(leaf, "index.cjs"), "module.exports = 'replacement';");
    }
    return read(file, ...args);
  });
  const next = createReleaseSnapshot(root, { cache, lease: true });
  t.after(() => next.lease.release());
  t.mock.restoreAll();
  assert.equal(replaced, true);
  assert.notEqual(next.key, first.key);
  assert.equal(runtimeRequire(next)("leaf"), "replacement");
  assert.deepEqual(fs.readdirSync(path.dirname(next.lease.file)), [path.basename(next.lease.file)]);
});

it("keeps supervisor images outside the worker revision and runtime cache", t => {
  const { root, cache } = installation(t);
  const revision = sourceRevision(root);
  const destination = path.join(root, "libexec", "linux-x64");
  fs.mkdirSync(destination, { recursive: true });
  fs.writeFileSync(path.join(destination, "mcp-supervisor"), Buffer.alloc(256 * 1024));
  assert.equal(sourceRevision(root), revision);
  const release = createReleaseSnapshot(root, { cache });
  assert.equal(fs.existsSync(path.join(release.directory, "libexec")), false);
});

it("hashes source images in bounded chunks with the same revision as a whole-file read", t => {
  const { root } = installation(t);
  const file = path.join("src", "image.bin");
  const image = Buffer.alloc(1024 * 1024 + 321, 78);
  fs.writeFileSync(path.join(root, file), image);
  const expected = createHash("sha256");
  for (const name of ["package.json", file, path.join("src", "index.mjs")]) {
    expected.update(name).update("\0").update(fs.readFileSync(path.join(root, name))).update("\0");
  }
  const revision = createHash("sha256").update(expected.digest("hex")).update("[]").digest("hex");
  const read = fs.readFileSync;
  t.mock.method(fs, "readFileSync", (name, ...args) => {
    assert.notEqual(name, path.join(root, file));
    return read(name, ...args);
  });
  assert.equal(sourceRevision(root), revision);
});

it("shares bounded hash storage across small and multi-block dependency reads", t => {
  const fixture = installation(t, { dependencies: { leaf: "*" } });
  const leaf = dependency(fixture.modules, "leaf", "original");
  const bytes = Buffer.alloc(192 * 1024 + 13, 37);
  fs.writeFileSync(path.join(leaf, "data.bin"), bytes);
  const buffers = new Set();
  const read = fs.readSync;
  t.mock.method(fs, "readSync", (fd, buffer, ...args) => {
    if (buffer?.length === 64 * 1024) buffers.add(buffer);
    return read(fd, buffer, ...args);
  });
  const result = createReleaseSnapshot(fixture.root, { cache: fixture.cache });
  t.mock.restoreAll();
  assert.equal(buffers.size, 1);
  assert.equal(runtimeRequire(result)("leaf"), "original");
  assert.deepEqual(fs.readFileSync(path.join(result.directory, "node_modules", "leaf", "data.bin")), bytes);
});

it("streams Windows runtime files through a bounded buffer and checks their complete bytes", { skip: process.platform !== "win32" }, t => {
  const fixture = installation(t, { dependencies: { leaf: "*" } });
  const leaf = dependency(fixture.modules, "leaf", "original");
  const bytes = Buffer.alloc(3 * 1024 * 1024 + 17);
  for (let i = 0; i < bytes.length; i++) bytes[i] = i % 251;
  fs.writeFileSync(path.join(leaf, "data.bin"), bytes);
  fs.writeFileSync(path.join(leaf, "empty"), "");
  const copy = t.mock.method(fs, "copyFileSync");
  const result = createReleaseSnapshot(fixture.root, { cache: fixture.cache });
  const dir = path.join(result.directory, "node_modules", "leaf");
  assert.equal(copy.mock.callCount(), 0);
  assert.deepEqual(fs.readFileSync(path.join(dir, "data.bin")), bytes);
  assert.equal(fs.statSync(path.join(dir, "empty")).size, 0);
  assert.equal(createReleaseSnapshot(fixture.root, { cache: fixture.cache }).copy, "reused");
});

it("refuses to overwrite a file introduced while preparing a Windows runtime", { skip: process.platform !== "win32" }, t => {
  const fixture = installation(t, { dependencies: { leaf: "*" } });
  dependency(fixture.modules, "leaf", "original");
  const original = fs.mkdirSync;
  let inserted = false;
  t.mock.method(fs, "mkdirSync", (dir, options) => {
    const created = original(dir, options);
    if (!inserted && dir.includes(".preparing-") && path.basename(dir) === "leaf") {
      inserted = true;
      fs.writeFileSync(path.join(dir, "index.cjs"), "other content");
    }
    return created;
  });
  assert.throws(() => createReleaseSnapshot(fixture.root, { cache: fixture.cache }), { code: "EEXIST" });
  assert.equal(inserted, true);
  assert.equal(fs.readdirSync(fixture.cache).some(name => name.startsWith(".preparing-") || name.endsWith(".lock")), false);
});

it("snapshots hoisted scoped packages and transitive dependencies without local node_modules", t => {
  const fixture = installation(t, { dependencies: { "@fixture/entry": "*" } });
  dependency(fixture.modules, "@fixture/entry", null, {
    exports: { ".": "./index.cjs" }, dependencies: { leaf: "*" },
  }, "module.exports = require('leaf');");
  dependency(fixture.modules, "leaf", "original");
  dependency(fixture.modules, "unrelated", "must not be copied");
  const snapshot = createReleaseSnapshot(fixture.root, { cache: fixture.cache });
  assert.equal(runtimeRequire(snapshot)("@fixture/entry"), "original");
  assert.equal(fs.existsSync(path.join(snapshot.directory, "node_modules", "unrelated")), false);
  fs.renameSync(fixture.modules, path.join(fixture.directory, "removed-installation"));
  assert.equal(runtimeRequire(snapshot)("leaf"), "original");
});

it("preserves mixed nested versions, npm aliases, and cyclic dependency resolution", t => {
  const fixture = installation(t, { dependencies: { entry: "*", leaf: "*", alias: "npm:actual@*" } });
  const entry = dependency(fixture.modules, "entry", null, { dependencies: { leaf: "*", cycle: "*" } },
    "module.exports = { leaf: require('leaf'), cycle: require('cycle').name };");
  dependency(fixture.modules, "leaf", "outer");
  dependency(path.join(entry, "node_modules"), "leaf", "inner");
  dependency(fixture.modules, "cycle", null, { dependencies: { entry: "*" } }, "exports.name = 'cycle'; exports.entry = () => require('entry');");
  dependency(fixture.modules, "alias", "alias-value", { name: "actual" });
  const local = path.join(fixture.root, "node_modules");
  dependency(local, "leaf", "bridge-local");
  const snapshot = createReleaseSnapshot(fixture.root, { cache: fixture.cache });
  const require = runtimeRequire(snapshot);
  assert.deepEqual(require("entry"), { leaf: "inner", cycle: "cycle" });
  assert.equal(require("leaf"), "bridge-local");
  assert.equal(require("alias"), "alias-value");
  assert.deepEqual(require("cycle").entry(), require("entry"));
});

it("allows omitted optional dependencies and includes installed peer dependencies", t => {
  const fixture = installation(t, { dependencies: { entry: "*" } });
  dependency(fixture.modules, "entry", null, {
    optionalDependencies: { absent: "*" }, peerDependencies: { peer: "*", absentPeer: "*" },
    peerDependenciesMeta: { absentPeer: { optional: true } },
  }, "module.exports = require('peer');");
  dependency(fixture.modules, "peer", "peer-value");
  const snapshot = createReleaseSnapshot(fixture.root, { cache: fixture.cache });
  assert.equal(runtimeRequire(snapshot)("entry"), "peer-value");
});

it("preserves different hoisted versions required by sibling packages", t => {
  const fixture = installation(t, { dependencies: { first: "*", second: "*" } });
  for (const [name, value] of [["first", "first-version"], ["second", "second-version"]]) {
    const directory = dependency(fixture.modules, name, null, { dependencies: { leaf: "*" } }, "module.exports = require('leaf');");
    dependency(path.join(directory, "node_modules"), "leaf", value);
  }
  const snapshot = createReleaseSnapshot(fixture.root, { cache: fixture.cache });
  assert.equal(runtimeRequire(snapshot)("first"), "first-version");
  assert.equal(runtimeRequire(snapshot)("second"), "second-version");
});

it("materializes linked packages using their real dependency resolution", t => {
  const fixture = installation(t, { dependencies: { linked: "*" } });
  const workspace = path.join(fixture.directory, "workspace");
  const linked = dependency(workspace, "linked", null, { dependencies: { leaf: "*" } }, "module.exports = require('leaf');");
  dependency(path.join(workspace, "node_modules"), "leaf", "workspace-version");
  dependency(fixture.modules, "leaf", "project-version");
  try { fs.symlinkSync(linked, path.join(fixture.modules, "linked"), process.platform === "win32" ? "junction" : "dir"); }
  catch (error) { if (["EPERM", "EACCES"].includes(error.code)) return t.skip("Directory links are unavailable"); throw error; }
  const snapshot = createReleaseSnapshot(fixture.root, { cache: fixture.cache });
  assert.equal(fs.lstatSync(path.join(snapshot.directory, "node_modules", "linked")).isSymbolicLink(), false);
  fs.renameSync(workspace, path.join(fixture.directory, "removed-workspace"));
  assert.equal(runtimeRequire(snapshot)("linked"), "workspace-version");
});

it("fails clearly when a required dependency is missing", t => {
  const fixture = installation(t, { dependencies: { absent: "*" } });
  assert.throws(() => createReleaseSnapshot(fixture.root, { cache: fixture.cache }), /Cannot resolve required dependency absent/);
});

it("invalidates hoisted dependency content and rejects cached corruption", t => {
  const fixture = installation(t, { dependencies: { leaf: "*" } });
  const leaf = dependency(fixture.modules, "leaf", "original");
  const options = { cache: fixture.cache };
  const original = createReleaseSnapshot(fixture.root, options);
  fs.writeFileSync(path.join(leaf, "index.cjs"), "module.exports = 'modified';");
  const updated = createReleaseSnapshot(fixture.root, options);
  assert.notEqual(updated.key, original.key);
  assert.equal(runtimeRequire(original)("leaf"), "original");
  assert.equal(runtimeRequire(updated)("leaf"), "modified");
  fs.writeFileSync(path.join(updated.directory, "node_modules", "leaf", "index.cjs"), "module.exports = 'tampered';");
  assert.throws(() => createReleaseSnapshot(fixture.root, options), /immutable runtime failed integrity verification/);
});

it("avoids rereading idle daemon sources and verifies bytes before requesting a restart", t => {
  const { root, modules } = installation(t);
  const file = path.join(root, "src", "index.mjs");
  const original = fs.readFileSync(file);
  const changed = monitorSourceRevision(root);
  const open = fs.openSync;
  let reads = 0;
  t.mock.method(fs, "openSync", (name, ...args) => {
    if (name === file) reads++;
    return open(name, ...args);
  });
  assert.equal(changed(), false);
  assert.equal(reads, 0);
  const future = new Date(Date.now() + 5000);
  fs.utimesSync(file, future, future);
  assert.equal(changed(), false);
  assert.equal(reads, 1);
  assert.equal(changed(), false);
  assert.equal(reads, 1);
  fs.writeFileSync(file, "export const value = 2;");
  assert.equal(changed(), true);
  fs.writeFileSync(file, original);
  assert.equal(changed(), false);
  for (const lock of [path.join(root, "package-lock.json"), path.join(root, "node_modules", ".package-lock.json"), path.join(modules, ".package-lock.json")]) {
    fs.mkdirSync(path.dirname(lock), { recursive: true });
    fs.writeFileSync(lock, "{}");
    assert.equal(changed(), true);
    fs.unlinkSync(lock);
    assert.equal(changed(), false);
  }
  const added = path.join(root, "src", "another.mjs");
  fs.writeFileSync(added, "export {};");
  assert.equal(changed(), true);
  fs.unlinkSync(added);
  assert.equal(changed(), false);
  fs.unlinkSync(file);
  assert.equal(changed(), true);
});

it("rechecks daemon source bytes when file metadata cannot reveal an edit", t => {
  const { root } = installation(t);
  const file = path.join(root, "src", "index.mjs");
  const handle = fs.openSync(file, "r+");
  t.after(() => fs.closeSync(handle));
  const stat = fs.statSync;
  const original = stat(file, { bigint: true });
  let elapsed = 0;
  const changed = monitorSourceRevision(root, () => elapsed);
  t.mock.method(fs, "statSync", (name, ...args) => name === file ? original : stat(name, ...args));
  fs.writeFileSync(handle, "export const value = 2;");
  assert.equal(changed(), false);
  elapsed = 30000;
  assert.equal(changed(), true);
});

it("observes ancestor npm locks for reloads and preserves the revision in isolated runtimes", t => {
  const fixture = installation(t, { dependencies: { leaf: "*" } });
  dependency(fixture.modules, "leaf", "original");
  const lock = path.join(fixture.modules, ".package-lock.json");
  fs.writeFileSync(lock, '{"lockfileVersion":3,"packages":{"leaf":{"version":"1"}}}');
  const revision = sourceRevision(fixture.root);
  const snapshot = createReleaseSnapshot(fixture.root, { cache: fixture.cache });
  assert.equal(sourceRevision(snapshot.directory), revision);
  fs.writeFileSync(lock, '{"lockfileVersion":3,"packages":{"leaf":{"version":"2"}}}');
  assert.notEqual(sourceRevision(fixture.root), revision);
  assert.equal(sourceRevision(snapshot.directory), revision);
});

it("snapshots a dependency-free installation without node_modules", t => {
  const fixture = installation(t);
  const snapshot = createReleaseSnapshot(fixture.root, { cache: fixture.cache });
  assert.equal(sourceRevision(snapshot.directory), sourceRevision(fixture.root));
  assert.equal(fs.statSync(path.join(snapshot.directory, "node_modules")).isDirectory(), true);
});

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const keyOf = (value) => createHash("sha256").update(String(value)).digest("hex");
const digestFile = (cache, directory) => path.join(cache, `.digests-${createHash("sha256").update(directory).digest("hex")}.json`);
const deadPid = () => spawnSync(process.execPath, ["-e", ""]).pid;
const prune = (cache, options = {}) => pruneReleaseSnapshots({ cache, retain: 0, graceMs: 0, minIntervalMs: 0, listProcesses: () => [], ...options });

function age(target, ms) {
  const time = new Date(Date.now() - ms);
  fs.utimesSync(target, time, time);
}

function fakeSnapshot(cache, name, ageMs) {
  const directory = path.join(cache, name);
  fs.mkdirSync(path.join(directory, "src"), { recursive: true });
  fs.writeFileSync(path.join(directory, "src", "index.mjs"), "export const value = 1;");
  age(directory, ageMs);
  return directory;
}

function fakeLease(cache, key, pid, ageMs) {
  fs.mkdirSync(path.join(cache, ".leases"), { recursive: true });
  const file = path.join(cache, ".leases", `${key}.${pid}.${randomUUID()}.lease`);
  fs.writeFileSync(file, "{}");
  age(file, ageMs);
  return file;
}

function realCache(t, manifest) {
  const fixture = installation(t, manifest);
  const snapshot = createReleaseSnapshot(fixture.root, { cache: fixture.cache });
  return { fixture, snapshot, cache: path.dirname(snapshot.directory) };
}

it("recovers a preparation lock when its publishing process has exited", t => {
  const { fixture, snapshot, cache } = realCache(t);
  const lock = path.join(cache, `.prepare-${snapshot.key}.lock`);
  fs.renameSync(snapshot.directory, path.join(fixture.directory, "retired"));
  fs.writeFileSync(lock, JSON.stringify({ pid: deadPid(), token: randomUUID() }));
  const result = createReleaseSnapshot(fixture.root, { cache });
  assert.equal(result.directory, snapshot.directory);
  assert.equal(sourceRevision(result.directory), snapshot.revision);
  assert.equal(fs.existsSync(lock), false);
  assert.equal(fs.existsSync(`${lock}.reap`), false);
});

function activePublisher(t) {
  const { fixture, snapshot, cache } = realCache(t);
  const moved = path.join(fixture.directory, "slow-publisher");
  fs.renameSync(snapshot.directory, moved);
  const lock = path.join(cache, `.prepare-${snapshot.key}.lock`);
  const owner = JSON.stringify({ pid: process.pid, token: randomUUID() });
  fs.writeFileSync(lock, owner, { flag: "wx" });
  return { fixture, snapshot, cache, moved, lock, owner };
}

function observeStaging(t) {
  const paths = new Set();
  const mkdir = fs.mkdirSync;
  t.mock.method(fs, "mkdirSync", (file, ...args) => {
    if (path.basename(file).startsWith(".preparing-")) paths.add(file);
    return mkdir(file, ...args);
  });
  return paths;
}

it("rejects a stale supervisor revision before enumerating dependencies or staging a runtime", t => {
  const fixture = installation(t, { dependencies: { leaf: "1" } });
  dependency(fixture.modules, "leaf", "original");
  const expectedRevision = sourceRevision(fixture.root);
  fs.writeFileSync(path.join(fixture.root, "src", "index.mjs"), "export const value = 2;");
  const copies = observeStaging(t);
  const readdir = fs.readdirSync;
  let scans = 0;
  t.mock.method(fs, "readdirSync", (directory, ...args) => {
    if (path.basename(directory) === "leaf") scans++;
    return readdir(directory, ...args);
  });
  assert.throws(() => createReleaseSnapshot(fixture.root, { cache: fixture.cache, expectedRevision, lease: true }), /installation changed/i);
  assert.equal(copies.size, 0);
  assert.equal(scans, 0);
});

it("rechecks the source after waiting for a publication lock and before writing a single file", t => {
  const { fixture, snapshot, cache, lock } = activePublisher(t);
  const copies = observeStaging(t);
  t.mock.method(Atomics, "wait", () => {
    fs.writeFileSync(path.join(fixture.root, "src", "index.mjs"), "export const value = 2;");
    fs.unlinkSync(lock);
    return "ok";
  });
  assert.throws(() => createReleaseSnapshot(fixture.root, { cache, lease: true }), /installation changed/i);
  assert.equal(copies.size, 0);
  assert.equal(fs.existsSync(snapshot.directory), false);
  assert.equal(fs.existsSync(lock), false);
});

it("bounds fallback publishers when the active publisher and its replacement both exceed the wait", t => {
  const { fixture, snapshot, cache, lock, owner } = activePublisher(t);
  const start = Date.now();
  let elapsed = 0;
  t.mock.method(Date, "now", () => start + elapsed);
  t.mock.method(Atomics, "wait", () => {
    elapsed += 61000;
    assert.ok(elapsed <= 183000);
    return "timed-out";
  });
  const mkdir = fs.mkdirSync;
  const copies = new Set();
  let blocked;
  t.mock.method(fs, "mkdirSync", (file, ...args) => {
    if (path.basename(file).startsWith(".preparing-") && !copies.has(file) && copies.add(file).size === 1) {
      try { createReleaseSnapshot(fixture.root, { cache }); }
      catch (error) { blocked = error.code; }
    }
    return mkdir(file, ...args);
  });
  const result = createReleaseSnapshot(fixture.root, { cache });
  assert.equal(copies.size, 1);
  assert.equal(blocked, "EEXIST");
  assert.equal(result.key, snapshot.key);
  assert.equal(sourceRevision(result.directory), snapshot.revision);
  assert.equal(fs.readFileSync(lock, "utf8"), owner);
  assert.equal(createReleaseSnapshot(fixture.root, { cache }).copy, "reused");
  assert.deepEqual(fs.readdirSync(cache).filter(name => name.startsWith(".prepare-")), [path.basename(lock)]);
});

it("bounds the first dependency scan when a second process is already recovering it", t => {
  const { fixture, snapshot, cache } = realCache(t);
  const root = fs.realpathSync.native(fixture.root);
  const digest = path.join(cache, ".digests-" + createHash("sha256").update(root).digest("hex") + ".json");
  fs.unlinkSync(digest);
  const lock = digest + ".lock";
  const owner = JSON.stringify({ pid: process.pid, token: randomUUID() });
  fs.writeFileSync(lock, owner, { flag: "wx" });
  const start = Date.now();
  let elapsed = 0;
  t.mock.method(Date, "now", () => start + elapsed);
  t.mock.method(Atomics, "wait", () => {
    elapsed += 61000;
    assert.ok(elapsed <= 183000);
    return "timed-out";
  });
  const read = fs.readFileSync;
  let scans = 0;
  let blocked;
  t.mock.method(fs, "readFileSync", (file, ...args) => {
    if (file === path.join(root, "package.json") && ++scans === 1) {
      try { createReleaseSnapshot(root, { cache }); }
      catch (error) { blocked = error.code; }
    }
    return read(file, ...args);
  });
  assert.equal(createReleaseSnapshot(root, { cache }).key, snapshot.key);
  assert.equal(blocked, "EEXIST");
  assert.equal(fs.readFileSync(lock, "utf8"), owner);
  assert.ok(fs.existsSync(digest));
  assert.equal(fs.existsSync(lock + ".fallback"), false);
});

it("waits for publication before scanning the dependency tree on a release cache miss", t => {
  const { fixture, snapshot, cache, moved } = activePublisher(t);
  const manifest = path.join(fs.realpathSync.native(fixture.root), "package.json");
  const read = fs.readFileSync;
  let published = false;
  let early = 0;
  let verified = 0;
  t.mock.method(fs, "readFileSync", (file, ...args) => {
    if (file === manifest) {
      if (published) verified++;
      else early++;
    }
    return read(file, ...args);
  });
  t.mock.method(Atomics, "wait", () => {
    published = true;
    fs.renameSync(moved, snapshot.directory);
    return "ok";
  });
  const ready = createReleaseSnapshot(fixture.root, { cache });
  assert.equal(ready.copy, "reused");
  assert.equal(early, 0);
  assert.ok(verified > 0);
});

it("changes the publication key if dependencies changed while a cached release was missing", t => {
  const { root, modules, cache } = installation(t, { dependencies: { leaf: "*" } });
  const leaf = dependency(modules, "leaf", "original");
  const first = createReleaseSnapshot(root, { cache });
  fs.renameSync(first.directory, path.join(path.dirname(cache), "old-release"));
  fs.writeFileSync(path.join(leaf, "index.cjs"), "module.exports = 'replacement';");
  const copies = observeStaging(t);
  const ready = createReleaseSnapshot(root, { cache, lease: true });
  t.after(() => ready.lease.release());
  assert.notEqual(ready.key, first.key);
  assert.equal(runtimeRequire(ready)("leaf"), "replacement");
  assert.equal(copies.size, 1);
  assert.equal(fs.existsSync(first.directory), false);
  assert.deepEqual(fs.readdirSync(path.dirname(ready.lease.file)), [path.basename(ready.lease.file)]);
  assert.equal(fs.readdirSync(cache).some(name => name.startsWith(".prepare-")), false);
});

it("waits for a slow live publisher instead of starting a duplicate copy after 15 seconds", t => {
  const { fixture, snapshot, cache, moved, lock, owner } = activePublisher(t);
  let elapsed = 0;
  const start = Date.now();
  t.mock.method(Date, "now", () => start + elapsed);
  t.mock.method(Atomics, "wait", (_buffer, _index, _value, delay) => {
    elapsed += delay;
    if (elapsed >= 20000) fs.renameSync(moved, snapshot.directory);
    return "timed-out";
  });
  const ready = createReleaseSnapshot(fixture.root, { cache });
  assert.equal(ready.copy, "reused");
  assert.equal(ready.key, snapshot.key);
  assert.equal(fs.readFileSync(lock, "utf8"), owner);
});

it("falls back to a verified private copy if a live publisher never finishes", t => {
  const { fixture, snapshot, cache, lock, owner } = activePublisher(t);
  let elapsed = 0;
  const start = Date.now();
  t.mock.method(Date, "now", () => start + elapsed);
  t.mock.method(Atomics, "wait", () => {
    assert.equal(elapsed, 0);
    elapsed += 61000;
    return "timed-out";
  });
  const ready = createReleaseSnapshot(fixture.root, { cache });
  assert.equal(sourceRevision(ready.directory), snapshot.revision);
  assert.equal(ready.key, snapshot.key);
  assert.equal(fs.readFileSync(lock, "utf8"), owner);
});

it("verifies a runtime published while acquiring the preparation lock", t => {
  const { fixture, snapshot, cache } = realCache(t);
  const moved = path.join(fixture.directory, "publishing");
  fs.renameSync(snapshot.directory, moved);
  fs.writeFileSync(path.join(moved, "src", "index.mjs"), "export const value = 2;");
  const lock = path.join(cache, `.prepare-${snapshot.key}.lock`);
  const open = fs.openSync;
  t.mock.method(fs, "openSync", (file, ...args) => {
    if (file === lock && fs.existsSync(moved)) fs.renameSync(moved, snapshot.directory);
    return open(file, ...args);
  });
  assert.throws(() => createReleaseSnapshot(fixture.root, { cache }), /immutable runtime failed integrity verification/);
  assert.equal(fs.existsSync(lock), false);
});

it("prunes unused runtimes oldest first, bounded per call, and keeps the most recently used ones", async t => {
  const { snapshot, cache } = realCache(t);
  const fakes = Array.from({ length: 6 }, (_, index) => fakeSnapshot(cache, keyOf(index), (index + 2) * DAY));
  const options = { retain: 3, graceMs: DAY, maxRemovals: 2 };
  assert.deepEqual((await prune(cache, options)).removed, [keyOf(5), keyOf(4)]);
  assert.deepEqual((await prune(cache, options)).removed, [keyOf(3), keyOf(2)]);
  assert.deepEqual((await prune(cache, options)).removed, []);
  assert.deepEqual(fs.readdirSync(cache).filter((name) => /^[a-f0-9]{64}$/.test(name)).sort(), [keyOf(0), keyOf(1), snapshot.key].sort());
  assert.equal(fs.existsSync(fakes[0]), true);
  fakeSnapshot(cache, keyOf("recent"), HOUR);
  age(snapshot.directory, 3 * DAY);
  assert.deepEqual((await prune(cache, { retain: 0, graceMs: DAY })).removed.sort(), [keyOf(0), keyOf(1), snapshot.key].sort());
  assert.equal(fs.existsSync(path.join(cache, keyOf("recent"))), true);
});

it("removes a pruned runtime's digest metadata together with the runtime", async t => {
  const fixture = installation(t, { dependencies: { leaf: "*" } });
  const leaf = dependency(fixture.modules, "leaf", "original");
  const original = createReleaseSnapshot(fixture.root, { cache: fixture.cache });
  fs.writeFileSync(path.join(leaf, "index.cjs"), "module.exports = 'modified';");
  const updated = createReleaseSnapshot(fixture.root, { cache: fixture.cache });
  const cache = path.dirname(original.directory);
  assert.equal(fs.existsSync(digestFile(cache, original.directory)), true);
  age(original.directory, 2 * DAY);
  assert.deepEqual((await prune(cache, { retain: 1 })).removed, [original.key]);
  assert.equal(fs.existsSync(original.directory), false);
  assert.equal(fs.existsSync(digestFile(cache, original.directory)), false);
  assert.equal(fs.existsSync(digestFile(cache, updated.directory)), true);
  assert.equal(runtimeRequire(updated)("leaf"), "modified");
});

it("never prunes a leased, explicitly kept, or running runtime", async t => {
  const fixture = installation(t);
  const leased = createReleaseSnapshot(fixture.root, { cache: fixture.cache, lease: true });
  t.after(() => leased.lease.release());
  const cache = path.dirname(leased.directory);
  age(leased.lease.file, 2 * DAY);
  age(leased.directory, 2 * DAY);
  const kept = fakeSnapshot(cache, keyOf("kept"), 2 * DAY);
  const running = fakeSnapshot(cache, keyOf("running"), 2 * DAY);
  const orphan = fakeSnapshot(cache, keyOf("orphan"), 2 * DAY);
  const stale = fakeSnapshot(cache, keyOf("stale"), 2 * DAY);
  const orphanLease = fakeLease(cache, keyOf("orphan"), deadPid(), 60 * 1000);
  const staleLease = fakeLease(cache, keyOf("stale"), deadPid(), HOUR);
  const report = await prune(cache, { keep: [keyOf("kept")], listProcesses: () => [`/usr/bin/node ${running.toUpperCase()}/src/index.mjs`] });
  assert.deepEqual(report.removed, [keyOf("stale")]);
  assert.equal(report.leases, 1);
  for (const directory of [leased.directory, kept, running, orphan]) assert.equal(fs.existsSync(directory), true);
  assert.equal(fs.existsSync(orphanLease), true);
  assert.equal(fs.existsSync(staleLease), false);
  assert.equal(fs.existsSync(stale), false);
  leased.lease.release();
  assert.equal(fs.existsSync(leased.lease.file), false);
  assert.deepEqual((await prune(cache, { keep: [keyOf("kept")] })).removed.sort(), [keyOf("running"), leased.key].sort());
});

it("restores a runtime that is leased between the liveness check and its removal", async t => {
  const { snapshot, cache } = realCache(t);
  age(snapshot.directory, 2 * DAY);
  let lease;
  const report = await prune(cache, { listProcesses: () => { lease = fakeLease(cache, snapshot.key, process.pid, 0); return []; } });
  assert.deepEqual(report.removed, []);
  assert.equal(fs.existsSync(lease), true);
  assert.equal(fs.readFileSync(path.join(snapshot.directory, "src", "index.mjs"), "utf8"), "export const value = 1;");
  assert.equal(sourceRevision(snapshot.directory), snapshot.revision);
  assert.equal(fs.readdirSync(cache).some((name) => name.startsWith(".retired-")), false);
});

it("restores a runtime that is leased while it is being renamed away", async t => {
  const { snapshot, cache } = realCache(t);
  age(snapshot.directory, 2 * DAY);
  const rename = fs.renameSync;
  let lease;
  t.mock.method(fs, "renameSync", (from, to) => {
    if (from === snapshot.directory && !lease) lease = fakeLease(cache, snapshot.key, process.pid, 0);
    return rename(from, to);
  });
  const report = await prune(cache);
  assert.deepEqual(report.removed, []);
  assert.ok(lease);
  assert.equal(sourceRevision(snapshot.directory), snapshot.revision);
  assert.equal(fs.readdirSync(cache).some((name) => name.startsWith(".retired-")), false);
});

it("never renames a runtime that is reused or leased while an earlier candidate is being retired", async t => {
  const { cache } = realCache(t);
  const oldest = fakeSnapshot(cache, keyOf("oldest"), 4 * DAY);
  const leased = fakeSnapshot(cache, keyOf("leased"), 3 * DAY);
  const reused = fakeSnapshot(cache, keyOf("reused"), 2 * DAY);
  const rename = fs.renameSync;
  const renamed = [];
  t.mock.method(fs, "renameSync", (from, to) => {
    renamed.push(from);
    if (from === oldest) {
      fakeLease(cache, keyOf("leased"), process.pid, 0);
      const now = new Date();
      fs.utimesSync(leased, now, now);
      fs.utimesSync(reused, now, now);
    }
    return rename(from, to);
  });
  const report = await prune(cache, { retain: 1 });
  assert.deepEqual(report.removed, [keyOf("oldest")]);
  assert.deepEqual(renamed.filter((from) => from === leased || from === reused), []);
  assert.equal(fs.readFileSync(path.join(leased, "src", "index.mjs"), "utf8"), "export const value = 1;");
  assert.equal(fs.readFileSync(path.join(reused, "src", "index.mjs"), "utf8"), "export const value = 1;");
  assert.equal(fs.existsSync(oldest), false);
  assert.equal(fs.readdirSync(cache).some((name) => name.startsWith(".retired-")), false);
});

it("reports a runtime whose retired copy could not be deleted as incomplete", async t => {
  const { snapshot, cache } = realCache(t);
  age(snapshot.directory, 2 * DAY);
  const rm = fs.promises.rm;
  t.mock.method(fs.promises, "rm", (target, options) => path.basename(target).startsWith(".retired-")
    ? Promise.reject(Object.assign(new Error("busy"), { code: "EBUSY" })) : rm(target, options));
  const report = await prune(cache);
  assert.deepEqual(report.removed, []);
  assert.deepEqual(report.incomplete, [snapshot.key]);
  assert.equal(report.kept.includes(snapshot.key), false);
  assert.equal(fs.existsSync(snapshot.directory), false);
  assert.equal(fs.readdirSync(cache).some((name) => name.startsWith(".retired-")), true);
});

it("keeps every runtime when running processes cannot be listed", async t => {
  const { snapshot, cache } = realCache(t);
  age(snapshot.directory, 2 * DAY);
  const report = await prune(cache, { listProcesses: () => { throw new Error("listing denied"); } });
  assert.deepEqual(report.removed, []);
  assert.match(report.skipped, /listing denied/);
  assert.equal(fs.existsSync(snapshot.directory), true);
});

it("keeps a runtime referenced by a real running process command line", { timeout: 120000 }, async t => {
  try { await runningCommandLines(); }
  catch (error) { return t.skip(`Process listing is unavailable: ${error.message}`); }
  const { snapshot, cache } = realCache(t, { name: `@fixture/bridge-${randomUUID()}` });
  age(snapshot.directory, 2 * DAY);
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)", path.join(snapshot.directory, "src", "index.mjs")], { stdio: "ignore", windowsHide: true });
  t.after(() => child.kill());
  await new Promise((resolve, reject) => { child.once("spawn", resolve); child.once("error", reject); });
  const kept = await pruneReleaseSnapshots({ cache, retain: 0, graceMs: 0, minIntervalMs: 0 });
  assert.deepEqual(kept.removed, []);
  assert.equal(kept.kept.includes(snapshot.key), true);
  const exited = new Promise((resolve) => child.once("exit", resolve));
  child.kill();
  await exited;
  assert.deepEqual((await pruneReleaseSnapshots({ cache, retain: 0, graceMs: 0, minIntervalMs: 0 })).removed, [snapshot.key]);
});

it("never follows links and only sweeps abandoned temporaries and orphaned digest metadata", async t => {
  const { fixture, snapshot, cache } = realCache(t);
  const outside = path.join(fixture.directory, "outside");
  fs.mkdirSync(path.join(outside, "src"), { recursive: true });
  fs.writeFileSync(path.join(outside, "src", "index.mjs"), "kept");
  const rootDigest = digestFile(cache, fs.realpathSync.native(fixture.root));
  const linkedDigest = path.join(cache, `.digests-${keyOf("linked-digest")}.json`);
  try {
    fs.symlinkSync(outside, path.join(cache, keyOf("link")), process.platform === "win32" ? "junction" : "dir");
    fs.symlinkSync(rootDigest, linkedDigest, "file");
  } catch (error) { if (["EPERM", "EACCES"].includes(error.code)) return t.skip("Links are unavailable"); throw error; }
  const dead = deadPid();
  const abandoned = path.join(cache, `.preparing-${dead}-${randomUUID()}`);
  const ownPreparation = path.join(cache, `.preparing-${process.pid}-${randomUUID()}`);
  const freshRetired = path.join(cache, `.retired-${dead}-${randomUUID()}`);
  for (const directory of [abandoned, ownPreparation, freshRetired]) fs.mkdirSync(path.join(directory, "node_modules"), { recursive: true });
  age(abandoned, 2 * HOUR);
  age(ownPreparation, 2 * HOUR);
  const digestTemporary = path.join(cache, `.digests-${dead}-${randomUUID()}.tmp`);
  fs.writeFileSync(digestTemporary, "{}");
  age(digestTemporary, 2 * HOUR);
  assert.equal(fs.existsSync(rootDigest), true);
  fs.rmSync(fixture.root, { recursive: true, force: true });
  const report = await prune(cache);
  assert.deepEqual(report.removed, [snapshot.key]);
  assert.equal(report.temporaries, 2);
  assert.equal(report.digests, 1);
  assert.equal(fs.readFileSync(path.join(outside, "src", "index.mjs"), "utf8"), "kept");
  assert.equal(fs.lstatSync(path.join(cache, keyOf("link"))).isSymbolicLink(), true);
  assert.equal(fs.existsSync(abandoned), false);
  assert.equal(fs.existsSync(ownPreparation), true);
  assert.equal(fs.existsSync(freshRetired), true);
  assert.equal(fs.existsSync(digestTemporary), false);
  assert.equal(fs.existsSync(rootDigest), false);
  assert.equal(fs.lstatSync(linkedDigest).isSymbolicLink(), true);
});

it("rate limits pruning and yields to a live concurrent pruner", async t => {
  const { snapshot, cache } = realCache(t);
  age(snapshot.directory, 2 * DAY);
  assert.equal((await prune(cache, { minIntervalMs: HOUR, listProcesses: () => [snapshot.directory] })).skipped, null);
  assert.match((await prune(cache, { minIntervalMs: HOUR })).skipped, /pruned recently/);
  const lock = path.join(cache, ".prune.lock");
  fs.writeFileSync(lock, `${process.ppid}\n`);
  assert.match((await prune(cache)).skipped, /Another prune is running/);
  fs.writeFileSync(lock, `${deadPid()}\n`);
  assert.deepEqual((await prune(cache)).removed, [snapshot.key]);
  assert.equal(fs.existsSync(lock), false);
});

it("never writes through a linked prune stamp", async t => {
  const { fixture, snapshot, cache } = realCache(t);
  age(snapshot.directory, 2 * DAY);
  const outside = path.join(fixture.directory, "outside-stamp");
  fs.writeFileSync(outside, "precious");
  try { fs.symlinkSync(outside, path.join(cache, ".prune-stamp"), "file"); }
  catch (error) { if (["EPERM", "EACCES"].includes(error.code)) return t.skip("Links are unavailable"); throw error; }
  const report = await prune(cache);
  assert.match(report.skipped, /not a regular file/);
  assert.deepEqual(report.removed, []);
  assert.equal(fs.readFileSync(outside, "utf8"), "precious");
  assert.equal(fs.existsSync(snapshot.directory), true);
});

it("treats an empty prune lock as held until it is stale", async t => {
  const { snapshot, cache } = realCache(t);
  age(snapshot.directory, 2 * DAY);
  const lock = path.join(cache, ".prune.lock");
  fs.writeFileSync(lock, "");
  assert.match((await prune(cache)).skipped, /Another prune is running/);
  assert.equal(fs.existsSync(lock), true);
  age(lock, HOUR);
  assert.deepEqual((await prune(cache)).removed, [snapshot.key]);
  assert.equal(fs.existsSync(lock), false);
});

it("does not take over a prune lock that was replaced after it was judged stale", async t => {
  const { snapshot, cache } = realCache(t);
  age(snapshot.directory, 2 * DAY);
  const lock = path.join(cache, ".prune.lock");
  fs.writeFileSync(lock, `${deadPid()}\n`);
  const read = fs.readFileSync;
  t.mock.method(fs, "readFileSync", (file, ...rest) => {
    const content = read(file, ...rest);
    if (file === lock && content.trim() !== String(process.ppid)) {
      fs.rmSync(lock);
      fs.writeFileSync(lock, `${process.ppid}\n`);
    }
    return content;
  });
  const report = await prune(cache);
  t.mock.restoreAll();
  assert.match(report.skipped, /Another prune is running/);
  assert.equal(fs.readFileSync(lock, "utf8").trim(), String(process.ppid));
  assert.equal(fs.existsSync(snapshot.directory), true);
  assert.equal(fs.readdirSync(cache).some((name) => name.startsWith(".prune-lock-")), false);
});

it("recreates a runtime that is retired while it is being validated for reuse", t => {
  const fixture = installation(t, { dependencies: { leaf: "*" } });
  dependency(fixture.modules, "leaf", "original");
  const first = createReleaseSnapshot(fixture.root, { cache: fixture.cache });
  const moved = path.join(fixture.directory, "retired-runtime");
  const readdir = fs.readdirSync;
  t.mock.method(fs, "readdirSync", (directory, ...rest) => {
    if (!fs.existsSync(moved) && String(directory).startsWith(first.directory)) fs.renameSync(first.directory, moved);
    return readdir(directory, ...rest);
  });
  const second = createReleaseSnapshot(fixture.root, { cache: fixture.cache });
  t.mock.restoreAll();
  assert.equal(fs.existsSync(moved), true);
  assert.equal(second.directory, first.directory);
  assert.notEqual(second.copy, "reused");
  assert.equal(sourceRevision(second.directory), first.revision);
  assert.equal(runtimeRequire(second)("leaf"), "original");
});

it("falls back to copying from a clean layout when cloning fails on macOS", { skip: process.platform !== "darwin" && "clonefile is macOS-only" }, t => {
  const fixture = installation(t, { dependencies: { leaf: "*" } });
  dependency(fixture.modules, "leaf", "original");
  const execFile = childProcess.execFileSync;
  let cloned = 0;
  childProcess.execFileSync = (file, args, options) => {
    if (file !== "/bin/cp") return execFile(file, args, options);
    cloned++;
    fs.writeFileSync(path.join(args.at(-1), "src", "stray.mjs"), "export const stray = true;");
    throw new Error("clone failed");
  };
  syncBuiltinESMExports();
  let snapshot;
  try { snapshot = createReleaseSnapshot(fixture.root, { cache: fixture.cache }); }
  finally { childProcess.execFileSync = execFile; syncBuiltinESMExports(); }
  assert.equal(cloned, 1);
  assert.equal(snapshot.copy, "copyfile");
  assert.equal(fs.existsSync(path.join(snapshot.directory, "src", "stray.mjs")), false);
  assert.equal(sourceRevision(snapshot.directory), sourceRevision(fixture.root));
  assert.equal(runtimeRequire(snapshot)("leaf"), "original");
  assert.equal(fs.readdirSync(path.dirname(snapshot.directory)).some((name) => /^\.(?:linking|preparing)-/.test(name)), false);
});

const PRIVATE_SIZE_SOURCE = `#include <sys/attr.h>
#include <stdint.h>
#include <stdio.h>
#include <unistd.h>
int main(int argc, char **argv) {
  struct attrlist request = { .bitmapcount = ATTR_BIT_MAP_COUNT, .forkattr = ATTR_CMNEXT_PRIVATESIZE };
  struct { uint32_t length; off_t size; } __attribute__((packed)) reply;
  if (argc != 2 || getattrlist(argv[1], &request, &reply, sizeof reply, FSOPT_ATTR_CMN_EXTENDED | FSOPT_NOFOLLOW)) return 1;
  printf("%lld\\n", (long long)reply.size);
  return 0;
}
`;

function privateSizeTool(t) {
  if (spawnSync("/usr/bin/xcode-select", ["-p"], { stdio: "ignore" }).status !== 0) return null;
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-private-size-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const source = path.join(directory, "private-size.c");
  const binary = path.join(directory, "private-size");
  fs.writeFileSync(source, PRIVATE_SIZE_SOURCE);
  if (spawnSync("/usr/bin/clang", ["-O2", "-o", binary, source], { stdio: "ignore", timeout: 60000 }).status !== 0) return null;
  return (file) => {
    const result = spawnSync(binary, [file], { encoding: "utf8" });
    assert.equal(result.status, 0, `getattrlist failed for ${file}`);
    return Number(result.stdout.trim());
  };
}

it("clones runtime files on macOS instead of copying their data", { skip: process.platform !== "darwin" && "clonefile is macOS-only", timeout: 60000 }, t => {
  const privateSize = privateSizeTool(t);
  if (!privateSize) return t.skip("A C compiler is unavailable to read APFS private sizes");
  const fixture = installation(t, { dependencies: { large: "*" } });
  const large = dependency(fixture.modules, "large", "large");
  const payload = Buffer.alloc(4 * 1024 * 1024);
  for (let offset = 0; offset < payload.length; offset += 4096) payload.writeUInt32LE(offset, offset);
  fs.writeFileSync(path.join(large, "payload.bin"), payload);
  const control = path.join(fixture.directory, "control.bin");
  fs.writeFileSync(control, payload);
  assert.ok(privateSize(control) >= payload.length, "a plain copy must own its data");
  const snapshot = createReleaseSnapshot(fixture.root, { cache: fixture.cache });
  const clone = path.join(snapshot.directory, "node_modules", "large", "payload.bin");
  assert.equal(snapshot.copy, "clonefile");
  assert.ok(privateSize(clone) < payload.length / 4, `the snapshot owns ${privateSize(clone)} bytes of a ${payload.length}-byte file`);
  fs.writeFileSync(path.join(large, "payload.bin"), "changed");
  assert.equal(fs.statSync(clone).size, payload.length);
  assert.equal(createReleaseSnapshot(fixture.root, { cache: fixture.cache }).copy, "clonefile");
  assert.equal(fs.readdirSync(fixture.cache).some((name) => name.startsWith(".linking-")), false);
});
