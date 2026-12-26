import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DesktopTaskReceipts } from "../src/desktop-task-receipts.mjs";
import { replaceFile } from "../src/file-replace.mjs";
import { DesktopTaskDelivery } from "../src/thread-delivery.mjs";
import { ensureSetupCodex } from "../src/setup.mjs";
import { createReloadControl } from "../src/reload-control.mjs";

const accounts = { claude: "a".repeat(64), codex: "b".repeat(64) };

test("a creation interrupted before its result still returns its reply receipt", async t => {
  const cwd = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "creation-receipt-")));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  for (const state of ["unknown", "pending"]) {
    const receipts = new DesktopTaskReceipts({ directory: path.join(cwd, "receipts") });
    const requestId = randomUUID();
    const deliveryId = randomUUID();
    const identity = receipts.key({ cwd, prompt: "p", requestId });
    await receipts.write(identity.key, { version: 1, ...identity, cwd, state, startedAt: Date.now(), accountContext: accounts, projectId: "p", deliveryId });
    const delivery = new DesktopTaskDelivery({ relay: {}, security: { assertCwd() {} }, accountContext: () => accounts, receipts });
    const result = await delivery.create({ cwd, prompt: "p", requestId, onPrepared() {} });
    assert.equal(result.deliveryId, deliveryId, state);
    assert.equal(result.deliveryStatus, "unconfirmed", state);
  }
});

for (const failing of [1, 2]) test(`a receipt unlinked by its replacement during file check ${failing} is read again`, async t => {
  const cwd = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "receipt-unlinked-")));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const receipts = new DesktopTaskReceipts({ directory: path.join(cwd, "receipts") });
  const identity = receipts.key({ cwd, prompt: "p", requestId: randomUUID() });
  await receipts.write(identity.key, { version: 1, ...identity, cwd, state: "pending", startedAt: Date.now() });
  const original = fs.promises.lstat;
  let checks = 0;
  const mock = t.mock.method(fs.promises, "lstat", async (file, ...options) => {
    const info = await original(file, ...options);
    if (String(file).endsWith(`${identity.key}.json`) && ++checks === failing) info.nlink = 0n;
    return info;
  });
  syncBuiltinESMExports();
  try { assert.equal((await receipts.read(identity.key)).key, identity.key); }
  finally { mock.mock.restore(); syncBuiltinESMExports(); }
  assert.ok(checks > failing);
});

test("a burst of atomic replacements returns the latest verified receipt", async t => {
  const cwd = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "receipt-burst-")));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const receipts = new DesktopTaskReceipts({ directory: path.join(cwd, "receipts") });
  const identity = receipts.key({ cwd, prompt: "p", requestId: randomUUID() });
  const value = { version: 1, ...identity, cwd, state: "pending", startedAt: Date.now() };
  await receipts.write(identity.key, value);
  const file = path.join(receipts.directory, `${identity.key}.json`);
  const original = fs.promises.open;
  let replacements = 0;
  const mock = t.mock.method(fs.promises, "open", async (target, ...options) => {
    if (target === file && replacements < 8) {
      const next = { ...value, startedAt: value.startedAt + ++replacements };
      await fs.promises.writeFile(file + ".new", JSON.stringify(next), { flag: "wx", mode: 0o600 });
      await replaceFile(file + ".new", file);
    }
    return original(target, ...options);
  });
  syncBuiltinESMExports();
  try {
    const latest = await receipts.read(identity.key);
    assert.equal(replacements, 8);
    assert.equal(latest.startedAt, value.startedAt + replacements);
  } finally { mock.mock.restore(); syncBuiltinESMExports(); }
});

test("receipts stay readable while another process keeps replacing them", async t => {
  const cwd = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "receipt-race-")));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const receipts = new DesktopTaskReceipts({ directory: path.join(cwd, "receipts") });
  const identity = receipts.key({ cwd, prompt: "p", requestId: randomUUID() });
  const value = { version: 1, ...identity, cwd, state: "pending", startedAt: Date.now() };
  await receipts.write(identity.key, value);
  let writing = true;
  let reads = 0;
  const writer = async () => {
    try {
      for (let index = 0; index < 40; index++) await receipts.write(identity.key, { ...value, startedAt: value.startedAt + index });
    } finally { writing = false; }
  };
  const reader = async () => {
    while (writing) {
      assert.equal((await receipts.read(identity.key)).key, identity.key);
      reads++;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  };
  for (const result of await Promise.allSettled([writer(), reader()])) {
    if (result.status === "rejected") throw result.reason;
  }
  assert.ok(reads > 0);
});

test("the pinned Codex download replaces an older managed copy and keeps it when npm fails", t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "setup-codex-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const npm = path.join(directory, "npm-cli.js");
  fs.writeFileSync(npm, "");
  const paths = { tools: path.join(directory, "tools") };
  const modules = path.join(paths.tools, "node_modules", "@openai");
  const targets = { "linux-x64": "x86_64-unknown-linux-musl", "linux-arm64": "aarch64-unknown-linux-musl", "darwin-x64": "x86_64-apple-darwin",
    "darwin-arm64": "aarch64-apple-darwin", "win32-x64": "x86_64-pc-windows-msvc", "win32-arm64": "aarch64-pc-windows-msvc" };
  const target = `${process.platform}-${process.arch}`;
  const binary = path.join(modules, `codex-${target}`, "vendor", targets[target], "bin", process.platform === "win32" ? "codex.exe" : "codex");
  const write = version => {
    fs.mkdirSync(path.join(modules, "codex"), { recursive: true });
    fs.mkdirSync(path.dirname(binary), { recursive: true });
    fs.writeFileSync(path.join(modules, "codex", "package.json"), JSON.stringify({ name: "@openai/codex", version }));
    fs.writeFileSync(path.join(modules, `codex-${target}`, "package.json"), "{}");
    fs.writeFileSync(binary, version, { mode: 0o755 });
  };
  let calls = 0;
  const ensure = options => ensureSetupCodex({ env: { npm_execpath: npm }, paths, platform: process.platform, resolve: () => null, ...options });
  write("0.100.0");
  assert.equal(ensure({ download: false, run: () => { calls++; } }).installed, false);
  assert.equal(calls, 0);
  assert.equal(ensure({ run: () => { throw new Error("offline"); } }).installed, false);
  assert.equal(ensure({ run: () => { calls++; write("999.0.0"); } }).installed, true);
  assert.equal(ensure({ run: () => { calls++; } }).installed, false);
  assert.equal(calls, 1);
});

test("reload control reports active tool work until the handler settles", async () => {
  const reload = createReloadControl({ entry: "index.mjs" });
  let finish;
  const work = reload.run(() => new Promise(resolve => { finish = resolve; }));
  assert.equal(reload.working, true);
  finish();
  await work;
  assert.equal(reload.working, false);
});
