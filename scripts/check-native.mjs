#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const targets = [
  { arch: "x64", triple: "x86_64-pc-windows-msvc", machine: 0x8664 },
  { arch: "arm64", triple: "aarch64-pc-windows-msvc", machine: 0xaa64 },
];

for (const { arch, triple, machine } of targets) {
  const file = path.join(root, "src", "native", `win32-${arch}`, "bridge-native.exe");
  if (process.argv.includes("--collect")) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.copyFileSync(path.join(root, "native", "target", triple, "release", "bridge-native.exe"), file);
  }
  const bytes = fs.readFileSync(file);
  const header = bytes.readUInt32LE(0x3c);
  if (bytes.toString("latin1", 0, 2) !== "MZ" || bytes.toString("latin1", header, header + 4) !== "PE\0\0" || bytes.readUInt16LE(header + 4) !== machine) {
    throw new Error(`${path.relative(root, file)} is not a ${arch} Windows executable`);
  }
  process.stdout.write(`${path.relative(root, file)} ${bytes.length} bytes\n`);
}
