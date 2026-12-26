import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { checkSupervisorArtifacts, checkSupervisorPackage } from "../scripts/check-supervisor.mjs";

function pe(machine) {
  const data = Buffer.alloc(512);
  data.write("MZ");
  data.writeUInt32LE(64, 0x3c);
  data.write("PE", 64);
  data.writeUInt16LE(machine, 68);
  data.writeUInt16LE(1, 70);
  data.writeUInt16LE(240, 84);
  data.writeUInt16LE(2, 86);
  data.writeUInt16LE(0x20b, 88);
  return data;
}

function mach(cpu) {
  const data = Buffer.alloc(128);
  data.writeUInt32LE(0xfeedfacf);
  data.writeUInt32LE(cpu, 4);
  data.writeUInt32LE(2, 12);
  data.writeUInt32LE(1, 16);
  data.writeUInt32LE(16, 20);
  data.writeUInt32LE(0x1d, 32);
  data.writeUInt32LE(16, 36);
  data.writeUInt32LE(64, 40);
  data.writeUInt32LE(64, 44);
  return data;
}

function elf(machine) {
  const data = Buffer.alloc(256);
  data.writeUInt32LE(0x464c457f);
  data[4] = 2;
  data[5] = 1;
  data.writeUInt16LE(3, 16);
  data.writeUInt16LE(machine, 18);
  data.writeBigUInt64LE(64n, 32);
  data.writeUInt16LE(56, 54);
  data.writeUInt16LE(2, 56);
  data.writeUInt32LE(1, 64);
  data.writeUInt32LE(5, 68);
  data.writeBigUInt64LE(256n, 96);
  data.writeUInt32LE(2, 120);
  data.writeBigUInt64LE(192n, 128);
  data.writeBigUInt64LE(32n, 152);
  return data;
}

const targets = [
  ["win32-x64", "x86_64-pc-windows-msvc", pe(0x8664)],
  ["win32-arm64", "aarch64-pc-windows-msvc", pe(0xaa64)],
  ["darwin-x64", "x86_64-apple-darwin", mach(0x01000007)],
  ["darwin-arm64", "aarch64-apple-darwin", mach(0x0100000c)],
  ["linux-x64", "x86_64-unknown-linux-musl", elf(62)],
  ["linux-arm64", "aarch64-unknown-linux-musl", elf(183)],
];
const host = process.platform + "-" + process.arch;
const binary = (target) => target.startsWith("win32") ? "mcp-supervisor.exe" : "mcp-supervisor";
const filename = (target) => "libexec/" + target + "/" + binary(target);
const digest = (data) => createHash("sha256").update(data).digest("hex");

function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "supervisor-packaging-"));
  t.after(() => fs.rmSync(directory, { force: true, recursive: true }));
  const file = (target) => path.join(directory, filename(target));
  const write = (target, bytes) => {
    fs.mkdirSync(path.dirname(file(target)), { recursive: true });
    fs.writeFileSync(file(target), bytes, { mode: 0o644 });
    fs.writeFileSync(file(target) + ".sha256", digest(bytes));
  };
  const calls = [];
  const run = (command, args) => {
    if (command === "codesign") {
      assert.equal(process.platform, "darwin");
      if (args.includes("--sign")) fs.appendFileSync(args.at(-1), "signed");
      return;
    }
    calls.push([command, args]);
    return "mcp-supervisor 1.0.0\n";
  };
  return { directory, file, write, calls, run };
}

test("collect copies only the selected Cargo releases and hashes the final binaries", (t) => {
  const { directory, file, calls, run } = fixture(t);
  for (const [target, triple, bytes] of targets) {
    const build = path.join(directory, "supervisor", "target", triple, "release");
    fs.mkdirSync(build, { recursive: true });
    fs.writeFileSync(path.join(build, binary(target)), bytes);
  }
  checkSupervisorArtifacts(directory, { collect: true, hostOnly: true, run });
  assert.deepEqual(fs.readdirSync(path.join(directory, "libexec")), [host]);
  checkSupervisorArtifacts(directory, { collect: true, run });
  for (const [target] of targets) {
    if (!target.startsWith(process.platform + "-")) {
      assert.equal(fs.existsSync(file(target)), false);
      continue;
    }
    assert.equal(fs.readFileSync(file(target) + ".sha256", "utf8"), digest(fs.readFileSync(file(target))) + "\n");
  }
  assert.deepEqual(calls, [[file(host), ["--version"]], [file(host), ["--version"]]]);
});

test("release checks restore POSIX modes and run only the host supervisor with the exact version", (t) => {
  const { directory, write, calls, run, file } = fixture(t);
  for (const [target, , bytes] of targets) write(target, bytes);
  checkSupervisorArtifacts(directory, { run });
  assert.deepEqual(calls, [[file(host), ["--version"]]]);
  for (const [target] of targets) {
    if (process.platform !== "win32" && !target.startsWith("win32")) assert.equal(fs.statSync(file(target)).mode & 0o777, 0o755);
  }
  assert.throws(() => checkSupervisorArtifacts(directory, { run: () => "mcp-supervisor 0.9.0\n" }), /version/);
  fs.appendFileSync(file(host), "changed");
  assert.throws(() => checkSupervisorArtifacts(directory, { run }), /SHA-256/);
  assert.equal(calls.length, 1);
});

test("matching digests cannot mask swapped, unsigned, dynamic or truncated binaries", (t) => {
  const { directory, write, calls, run } = fixture(t);
  for (const [target, , bytes] of targets) write(target, bytes);
  for (const [target, , original] of targets) {
    const sibling = targets.find(([id]) => id !== target && id.split("-")[0] === target.split("-")[0]);
    for (const invalid of [sibling[2], original.subarray(0, 20)]) {
      write(target, invalid);
      assert.throws(() => checkSupervisorArtifacts(directory, { run }), /valid executable/);
    }
    write(target, original);
  }
  const unsigned = mach(0x0100000c);
  unsigned.writeUInt32LE(0, 32);
  write("darwin-arm64", unsigned);
  assert.throws(() => checkSupervisorArtifacts(directory, { run }), /valid executable/);
  write("darwin-arm64", mach(0x0100000c));
  const interpreter = elf(183);
  interpreter.writeUInt32LE(3, 120);
  const dependency = elf(183);
  dependency.writeBigUInt64LE(1n, 192);
  for (const dynamic of [interpreter, dependency]) {
    write("linux-arm64", dynamic);
    assert.throws(() => checkSupervisorArtifacts(directory, { run }), /valid executable/);
  }
  assert.deepEqual(calls, []);
});

test("npm pack must include every target and checksum, keep POSIX execution and exclude development files", () => {
  const files = targets.flatMap(([target, , bytes]) => [
    { path: filename(target), mode: 0o755, size: bytes.length },
    { path: filename(target) + ".sha256", mode: 0o644, size: 65 },
  ]);
  for (const arch of ["arm64", "x64"]) files.push({ path: "src/native/win32-" + arch + "/bridge-native.exe", size: 128 });
  checkSupervisorPackage([{ files }]);
  for (const removed of files) {
    assert.throws(() => checkSupervisorPackage([{ files: files.filter((entry) => entry !== removed) }]), /Missing packaged artifact/);
  }
  for (const file of ["scripts/check-supervisor.mjs", "scripts/check-native.mjs", "supervisor/Cargo.lock", "src/native/linux-x64/build.pdb", "libexec/linux-x64/build.pdb"]) {
    assert.throws(() => checkSupervisorPackage([{ files: [...files, { path: file }] }]), /Unexpected packaged file/);
  }
  const manifest = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url)));
  assert.ok(manifest.files.includes("!scripts/check-supervisor.mjs"));
  files.find((item) => item.path === filename("linux-arm64")).mode = 0o644;
  assert.throws(() => checkSupervisorPackage([{ files }]), /executable/);
});
