#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { lstatWithDeviceSync } from "../src/file-identity.mjs";
import { isBridgePackage, isMainModule } from "../src/install-paths.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const platforms = { win32: "pc-windows-msvc", darwin: "apple-darwin", linux: "unknown-linux-musl" };
const architectures = { x64: "x86_64", arm64: "aarch64" };
const targets = Object.entries(platforms).flatMap(([platform, suffix]) => Object.entries(architectures).map(([arch, cpu]) => {
  const name = platform === "win32" ? "mcp-supervisor.exe" : "mcp-supervisor";
  return { platform, arch, triple: cpu + "-" + suffix, name, file: "libexec/" + platform + "-" + arch + "/" + name };
}));

function windowsExecutable(bytes, arch) {
  if (bytes.length < 64 || bytes.readUInt16LE(0) !== 0x5a4d) return false;
  const header = bytes.readUInt32LE(0x3c);
  if (header < 64 || header + 26 > bytes.length || bytes.readUInt32LE(header) !== 0x4550) return false;
  const sections = bytes.readUInt16LE(header + 6);
  const optionalSize = bytes.readUInt16LE(header + 20);
  return bytes.readUInt16LE(header + 4) === (arch === "x64" ? 0x8664 : 0xaa64)
    && (bytes.readUInt16LE(header + 22) & 0x2002) === 0x0002
    && optionalSize >= 112 && bytes.readUInt16LE(header + 24) === 0x20b
    && sections > 0 && header + 24 + optionalSize + sections * 40 < bytes.length;
}

function macExecutable(bytes, arch) {
  if (bytes.length < 32 || bytes.readUInt32LE(0) !== 0xfeedfacf
      || bytes.readUInt32LE(4) !== (arch === "x64" ? 0x01000007 : 0x0100000c)
      || bytes.readUInt32LE(12) !== 2) return false;
  const commands = bytes.readUInt32LE(16);
  const end = 32 + bytes.readUInt32LE(20);
  if (end > bytes.length) return false;
  let offset = 32;
  let signed = false;
  for (let i = 0; i < commands; i++) {
    if (offset + 8 > end) return false;
    const size = bytes.readUInt32LE(offset + 4);
    if (size < 8 || offset + size > end) return false;
    if (bytes.readUInt32LE(offset) === 0x1d && size >= 16) {
      const start = bytes.readUInt32LE(offset + 8);
      const length = bytes.readUInt32LE(offset + 12);
      signed = start >= end && length > 0 && start + length <= bytes.length;
    }
    offset += size;
  }
  return signed && offset === end;
}

function staticLinuxExecutable(bytes, arch) {
  if (bytes.length < 64 || bytes.readUInt32LE(0) !== 0x464c457f || bytes[4] !== 2 || bytes[5] !== 1
      || ![2, 3].includes(bytes.readUInt16LE(16)) || bytes.readUInt16LE(18) !== (arch === "x64" ? 62 : 183)) return false;
  const start = Number(bytes.readBigUInt64LE(32));
  const count = bytes.readUInt16LE(56);
  if (start < 64 || bytes.readUInt16LE(54) !== 56 || start + count * 56 > bytes.length) return false;
  let executable = false;
  for (let offset = start; offset < start + count * 56; offset += 56) {
    const type = bytes.readUInt32LE(offset);
    if (type === 3) return false;
    const position = Number(bytes.readBigUInt64LE(offset + 8));
    const size = Number(bytes.readBigUInt64LE(offset + 32));
    if (position + size > bytes.length) return false;
    if (type === 1 && size && (bytes.readUInt32LE(offset + 4) & 1)) executable = true;
    if (type === 2) {
      if (size % 16) return false;
      for (let entry = position; entry < position + size; entry += 16) {
        if (bytes.readBigUInt64LE(entry) === 1n) return false;
      }
    }
  }
  return executable;
}

const validators = { win32: windowsExecutable, darwin: macExecutable, linux: staticLinuxExecutable };
const digest = bytes => createHash("sha256").update(bytes).digest("hex");

function artifactDirectory(directory, parts, create = false) {
  for (const part of parts) {
    directory = path.join(directory, part);
    if (create) {
      try { fs.mkdirSync(directory); }
      catch (error) { if (error.code !== "EEXIST") throw error; }
    }
    const stat = fs.lstatSync(directory);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("Unsafe artifact directory: " + directory);
  }
  return directory;
}

function outputPath(directory, target, create = false) {
  const output = artifactDirectory(directory, ["libexec", target.platform + "-" + target.arch], create);
  return path.join(output, target.name);
}

function artifactStat(file, { cargo = false, optional = false } = {}) {
  const stat = lstatWithDeviceSync(file, { bigint: true, throwIfNoEntry: !optional });
  if (stat && (!stat.isFile() || stat.isSymbolicLink() || !cargo && stat.nlink !== 1n)) {
    throw new Error("Refusing linked or nonregular file: " + file);
  }
  return stat;
}

function unchanged(before, after, modeChanged = false) {
  if (!after.isFile() || ["dev", "ino", "size", "mtimeNs", "nlink"].some(key => before[key] !== after[key])
      || !modeChanged && before.ctimeNs !== after.ctimeNs) throw new Error("Supervisor artifact changed during verification");
}

function readArtifact(file, { cargo = false, limit = 32n * 1024n * 1024n, target, checksum } = {}) {
  const before = artifactStat(file, { cargo });
  if (before.size > limit) throw new Error("Oversized supervisor artifact: " + file);
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
  try {
    unchanged(before, fs.fstatSync(fd, { bigint: true }));
    const bytes = Buffer.alloc(Number(before.size));
    for (let offset = 0; offset < bytes.length;) {
      const count = fs.readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (!count) throw new Error("Supervisor artifact changed during verification");
      offset += count;
    }
    unchanged(before, fs.fstatSync(fd, { bigint: true }));
    unchanged(before, artifactStat(file, { cargo }));
    if (target && !validators[target.platform](bytes, target.arch)) throw new Error(target.file + " is not a valid executable for " + target.triple);
    if (checksum !== undefined) {
      const hash = digest(bytes);
      if (checksum !== hash && checksum !== hash + "\n") throw new Error(file + " SHA-256 mismatch");
    }
    const restore = target && target.platform !== "win32" && process.platform !== "win32" && (before.mode & 0o7777n) !== 0o755n;
    if (restore) fs.fchmodSync(fd, 0o755);
    const stat = fs.fstatSync(fd, { bigint: true });
    unchanged(before, stat, restore);
    unchanged(stat, artifactStat(file, { cargo }));
    return { bytes, stat };
  } finally { fs.closeSync(fd); }
}

function collectArtifact(directory, temporary, target, run) {
  const build = artifactDirectory(directory, ["supervisor", "target", target.triple, "release"]);
  const source = readArtifact(path.join(build, target.name), { cargo: true });
  const staged = path.join(temporary, target.name);
  fs.writeFileSync(staged, source.bytes, { flag: "wx", mode: 0o755 });
  if (target.platform === "darwin") {
    run("codesign", ["--force", "--sign", "-", staged], { timeout: 15000 });
    run("codesign", ["--verify", "--strict", staged], { timeout: 15000 });
  }
  const { bytes } = readArtifact(staged, { target });
  fs.writeFileSync(staged + ".sha256", digest(bytes) + "\n", { flag: "wx", mode: 0o644 });
  const installed = outputPath(directory, target, true);
  artifactStat(installed, { optional: true });
  artifactStat(installed + ".sha256", { optional: true });
  fs.renameSync(staged, installed);
  fs.renameSync(staged + ".sha256", installed + ".sha256");
}

export function checkSupervisorArtifacts(directory, { collect = false, hostOnly = false, run = execFileSync } = {}) {
  const host = targets.find(({ platform, arch }) => platform === process.platform && arch === process.arch);
  if (!host) throw new Error("Unsupported supervisor check host");
  directory = artifactDirectory(path.resolve(directory), ["."]);
  const temporary = fs.mkdtempSync(path.join(directory, ".supervisor-"));
  const checked = [];
  const verified = [];
  let executable;
  try {
    for (const target of targets) {
      if (hostOnly && target !== host || collect && target.platform !== host.platform) continue;
      if (collect) collectArtifact(directory, temporary, target, run);
      const installed = outputPath(directory, target);
      const manifest = readArtifact(installed + ".sha256", { limit: 65n });
      const artifact = readArtifact(installed, { target, checksum: manifest.bytes.toString("utf8") });
      verified.push({ target, manifest: manifest.stat, artifact: artifact.stat });
      if (target === host) executable = artifact.bytes;
      checked.push(target.file + " " + artifact.bytes.length + " bytes");
    }
    const probe = path.join(temporary, host.name);
    fs.writeFileSync(probe, executable, { flag: "wx", mode: 0o700 });
    const version = run(probe, ["--version"], { encoding: "utf8", timeout: 10000, windowsHide: true });
    if (version.replace(/\r?\n$/, "") !== "mcp-supervisor 1.0.0") throw new Error("Unexpected supervisor version");
    for (const { target, manifest, artifact } of verified) {
      const installed = outputPath(directory, target);
      unchanged(artifact, artifactStat(installed));
      unchanged(manifest, artifactStat(installed + ".sha256"));
    }
    return checked;
  } finally { fs.rmSync(temporary, { recursive: true, force: true }); }
}

export function checkSupervisorPackage(report) {
  const packages = Array.isArray(report) ? report : Object.values(report ?? {});
  const [pkg] = packages;
  if (packages.length !== 1 || !Array.isArray(pkg?.files) ||
      !Array.isArray(report) && (!isBridgePackage(pkg.name) || !Object.hasOwn(report, pkg.name))) {
    throw new Error("Invalid npm pack report");
  }
  const files = new Map(pkg.files.map((entry) => [entry.path, entry]));
  if (files.size !== pkg.files.length) throw new Error("Duplicate files in npm pack report");
  const expected = new Set(["src/native/win32-x64/bridge-native.exe", "src/native/win32-arm64/bridge-native.exe"]);
  for (const { platform, file } of targets) {
    expected.add(file);
    expected.add(file + ".sha256");
    if (platform !== "win32" && files.has(file) && (files.get(file).mode & 0o111) !== 0o111) {
      throw new Error(file + " must be executable in the npm package");
    }
  }
  for (const file of expected) {
    if (!files.get(file)?.size) throw new Error("Missing packaged artifact: " + file);
  }
  for (const file of files.keys()) {
    if (/^(?:native|supervisor)\//.test(file) || /^scripts\/(?:check-native|check-supervisor|run-tests)\.mjs$/.test(file)
        || (file.startsWith("src/native/") || file.startsWith("libexec/")) && !expected.has(file)) throw new Error("Unexpected packaged file: " + file);
  }
}

if (isMainModule(process.argv[1], import.meta.url)) {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === "--check-pack") {
    checkSupervisorPackage(JSON.parse(fs.readFileSync(0, "utf8")));
  } else {
    if (args.some((arg) => !["--host-only", "--collect"].includes(arg))) throw new Error("Unknown supervisor check option");
    const entries = checkSupervisorArtifacts(root, { collect: args.includes("--collect"), hostOnly: args.includes("--host-only") });
    process.stdout.write(entries.join("\n") + "\n");
  }
}
