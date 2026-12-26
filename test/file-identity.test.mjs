import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { it } from "node:test";
import { fileURLToPath } from "node:url";
import { fileIdentity, lstatWithDevice, lstatWithDeviceSync, sameFileIdentity, storagePath } from "../src/file-identity.mjs";
import { readRegularConfigFile } from "../src/project-policy.mjs";

const HIGH = 2n ** 60n;

it("validates storage paths before looking up file identities", async () => {
  const directory = path.join(process.cwd(), "src");
  assert.equal(storagePath("settings..local.json", directory), path.join(directory, "settings..local.json"));
  assert.throws(() => storagePath(path.join(directory + "-other", "settings.json"), directory), /storage path/);
  assert.throws(() => storagePath("settings.json", "relative"), /storage path/);
  const file = [process.cwd(), "src", "..", "package.json"].join(path.sep);
  assert.throws(() => lstatWithDeviceSync(file), /storage path/);
  await assert.rejects(lstatWithDevice(file), /storage path/);
  assert.throws(() => readRegularConfigFile(file), /storage path/);
});

it("detects a replaced path while recovering a missing Windows volume", { skip: process.platform !== "win32" }, async () => {
  const file = new URL("../package.json", import.meta.url);
  let reads = 0;
  let closed = false;
  const filesystem = {
    async lstat() {
      const entry = fs.lstatSync(file, { bigint: true });
      entry.dev = 0n;
      if (reads++) entry.ino++;
      return entry;
    },
    async open() {
      return { stat: async () => fs.statSync(file, { bigint: true }), close: async () => { closed = true; } };
    },
  };
  await assert.rejects(lstatWithDevice(file, { bigint: true }, filesystem), { code: "ESTALE" });
  assert.equal(closed, true);
});

it("preserves the configuration label when an optional file vanishes after inspection", t => {
  const file = new URL("../package.json", import.meta.url);
  const open = fs.openSync;
  t.mock.method(fs, "openSync", (candidate, ...args) => {
    if (candidate === fileURLToPath(file)) throw Object.assign(new Error("missing"), { code: "ENOENT" });
    return open(candidate, ...args);
  });
  assert.throws(() => readRegularConfigFile(file, { missing: true, label: "Project policy" }), /Project policy changed during access/);
});

it("reads a stable file even when Windows path stats omit the device", { skip: process.platform !== "win32" }, t => {
  const file = new URL("../package.json", import.meta.url);
  const named = fs.lstatSync;
  t.mock.method(fs, "lstatSync", (target, options) => {
    const info = named(target, options);
    if (target === fileURLToPath(file)) info.dev = 0n;
    return info;
  });
  assert.equal(readRegularConfigFile(file), fs.readFileSync(file, "utf8"));
});

it("rejects conflicting file identities even if the named device was omitted", { skip: process.platform !== "win32" }, t => {
  const file = new URL("../package.json", import.meta.url);
  const named = fs.lstatSync;
  t.mock.method(fs, "lstatSync", (target, options) => {
    const info = named(target, options);
    if (target === fileURLToPath(file)) { info.dev = 0n; info.ino += 1n; }
    return info;
  });
  assert.throws(() => readRegularConfigFile(file), /changed/);
});

it("serializes exact bigint identities as decimal strings that survive JSON", () => {
  const identity = fileIdentity(fs.lstatSync(os.tmpdir(), { bigint: true }));
  assert.equal(typeof identity.dev, "string");
  assert.equal(typeof identity.ino, "string");
  assert.deepEqual(JSON.parse(JSON.stringify(identity)), identity);
  assert.equal(sameFileIdentity(JSON.parse(JSON.stringify(identity)), identity), true);
  assert.throws(() => fileIdentity(fs.lstatSync(os.tmpdir())), /bigint stats/);
});

it("distinguishes identities that differ only below Number precision", () => {
  assert.equal(Number(HIGH), Number(HIGH + 1n), "Number stats would report these inodes as equal");
  const left = fileIdentity({ dev: 7n, ino: HIGH });
  const right = fileIdentity({ dev: 7n, ino: HIGH + 1n });
  assert.equal(sameFileIdentity(left, right), false);
  assert.equal(sameFileIdentity(fileIdentity({ dev: HIGH, ino: 7n }), fileIdentity({ dev: HIGH + 1n, ino: 7n })), false);
  assert.equal(sameFileIdentity(left, fileIdentity({ dev: 7n, ino: HIGH })), true);
});

it("accepts a legacy numeric identity only when it is exactly representable", () => {
  const exact = fileIdentity({ dev: 16777233n, ino: 71197354n });
  assert.equal(sameFileIdentity({ dev: 16777233, ino: 71197354 }, exact), true);
  assert.equal(sameFileIdentity({ dev: 16777233, ino: 71197355 }, exact), false);
  const rounded = { dev: 7, ino: Number(HIGH + 1n) };
  assert.equal(sameFileIdentity(rounded, fileIdentity({ dev: 7n, ino: HIGH })), false);
  assert.equal(sameFileIdentity(rounded, fileIdentity({ dev: 7n, ino: HIGH + 1n })), false);
});

it("rejects missing, fractional and non-decimal identity values", () => {
  const exact = fileIdentity({ dev: 1n, ino: 2n });
  for (const candidate of [undefined, null, {}, { dev: "1" }, { dev: "1", ino: "2.0" }, { dev: "1", ino: "0x2" },
    { dev: "1", ino: "2 " }, { dev: "1", ino: 2.5 }, { dev: "1", ino: "" }, { dev: true, ino: "2" }]) {
    assert.equal(sameFileIdentity(candidate, exact), false, JSON.stringify(candidate));
    assert.equal(sameFileIdentity(exact, candidate), false, JSON.stringify(candidate));
  }
});
