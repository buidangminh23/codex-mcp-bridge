#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isMainModule } from "../src/install-paths.mjs";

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

export function checkSupervisorArtifacts(directory, { collect = false, hostOnly = false, run = execFileSync } = {}) {
  const host = targets.find(({ platform, arch }) => platform === process.platform && arch === process.arch);
  if (!host) throw new Error("Unsupported supervisor check host");
  const checked = [];
  for (const target of targets) {
    const { platform, arch, triple, name, file } = target;
    if (hostOnly && target !== host || collect && platform !== host.platform) continue;
    const installed = path.join(directory, file);
    if (collect) {
      fs.mkdirSync(path.dirname(installed), { recursive: true });
      fs.copyFileSync(path.join(directory, "supervisor", "target", triple, "release", name), installed);
    }
    if (!fs.lstatSync(installed).isFile()) throw new Error(file + " must be a regular file");
    if (platform !== "win32") fs.chmodSync(installed, 0o755);
    if (collect && platform === "darwin") {
      run("codesign", ["--force", "--sign", "-", installed], { timeout: 15000 });
      run("codesign", ["--verify", "--strict", installed], { timeout: 15000 });
    }
    const bytes = fs.readFileSync(installed);
    if (!validators[platform](bytes, arch)) throw new Error(file + " is not a valid executable for " + triple);
    const digest = createHash("sha256").update(bytes).digest("hex");
    const checksum = installed + ".sha256";
    if (collect) fs.writeFileSync(checksum, digest + "\n");
    if (!fs.lstatSync(checksum).isFile() || ![digest, digest + "\n"].includes(fs.readFileSync(checksum, "utf8"))) {
      throw new Error(file + " SHA-256 mismatch");
    }
    checked.push(file + " " + bytes.length + " bytes");
  }
  const version = run(path.join(directory, host.file), ["--version"], { encoding: "utf8", timeout: 10000, windowsHide: true });
  if (version.replace(/\r?\n$/, "") !== "mcp-supervisor 1.0.0") throw new Error("Unexpected supervisor version");
  return checked;
}

export function checkSupervisorPackage(report) {
  if (!Array.isArray(report) || report.length !== 1 || !Array.isArray(report[0].files)) throw new Error("Invalid npm pack report");
  const files = new Map(report[0].files.map((entry) => [entry.path, entry]));
  if (files.size !== report[0].files.length) throw new Error("Duplicate files in npm pack report");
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
