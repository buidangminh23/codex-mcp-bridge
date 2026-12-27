import { execFile, execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const NAME = "bridge-native.exe";
const MAX_BYTES = 16 * 1024 * 1024;
const STALE_MS = 7 * 24 * 60 * 60 * 1000;
const REVISION = /^[a-f0-9]{64}$/;
const UNUSABLE = new Set(["ENOENT", "EACCES", "EPERM", "EINVAL", "UNKNOWN", "ENOEXEC", "EFTYPE"]);
const located = new Map();
const verified = new Set();
const blockedKeys = new Set();
const helperKey = () => `${process.env.CODEX_HOME ?? ""}\0${os.homedir()}`;

const packagedHelper = (arch) => fileURLToPath(new URL(`./native/win32-${arch}/${NAME}`, import.meta.url));

function readHelper(file, { shared = false } = {}) {
  if (fs.lstatSync(file).isSymbolicLink()) return null;
  const descriptor = fs.openSync(file, "r");
  try {
    const info = fs.fstatSync(descriptor);
    if (!info.isFile() || !shared && info.nlink !== 1 || info.size === 0 || info.size > MAX_BYTES) return null;
    const bytes = fs.readFileSync(descriptor);
    return { bytes, revision: createHash("sha256").update(bytes).digest("hex") };
  } finally { fs.closeSync(descriptor); }
}

function matches(file, revision) {
  try { return readHelper(file)?.revision === revision; } catch { return false; }
}

function helperRoot() {
  const home = process.env.CODEX_HOME || path.join(os.homedir(), ".codex");
  if (!path.isAbsolute(home) || /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(home)) throw new Error("Unsafe native helper directory");
  return path.resolve(home, "bridge-native");
}

function helperDirectory(input, create = false, parent = path.dirname(input)) {
  if (!path.isAbsolute(input) || /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(input)) throw new Error("Unsafe native helper directory");
  const root = path.resolve(parent);
  const directory = path.resolve(root, input);
  const prefix = root.endsWith(path.sep) ? root : root + path.sep;
  if (!directory.startsWith(prefix) || path.dirname(directory) !== root) throw new Error("Unsafe native helper directory");
  if (create) fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const info = fs.lstatSync(directory);
  if (info.isSymbolicLink() || !info.isDirectory()) throw new Error("Unsafe native helper directory");
  return fs.realpathSync.native(directory);
}

function removeStale(directory, current) {
  for (const name of fs.readdirSync(directory)) {
    if (name === current || !REVISION.test(name)) continue;
    const old = path.join(directory, name);
    try {
      const info = fs.lstatSync(old);
      if (!info.isDirectory() || Date.now() - info.mtimeMs < STALE_MS) continue;
      for (const file of fs.readdirSync(old)) {
        if (file === NAME || /^\.\d+-[a-f0-9-]{36}\.tmp$/.test(file)) fs.unlinkSync(path.join(old, file));
      }
      fs.rmdirSync(old);
    } catch {}
  }
}

export function installNativeHelper({ source = packagedHelper(process.arch), root = helperRoot() } = {}) {
  const helper = readHelper(source, { shared: true });
  if (!helper) return null;
  const base = helperDirectory(root, true);
  const directory = helperDirectory(path.join(base, helper.revision), true, base);
  if (path.dirname(directory) !== base) throw new Error("Unsafe native helper directory");
  const target = path.join(directory, NAME);
  if (matches(target, helper.revision)) return target;
  const temporary = path.join(directory, `.${process.pid}-${randomUUID()}.tmp`);
  try {
    fs.writeFileSync(temporary, helper.bytes, { flag: "wx", mode: 0o700 });
    fs.renameSync(temporary, target);
  } catch (error) {
    if (!matches(target, helper.revision)) throw error;
  } finally { fs.rmSync(temporary, { force: true }); }
  if (!matches(target, helper.revision)) return null;
  removeStale(base, helper.revision);
  return target;
}

function nativeHelperPath() {
  const key = helperKey();
  if (blockedKeys.has(key) || process.platform !== "win32" || process.env.CODEX_BRIDGE_NATIVE === "0") return null;
  try {
    if (!located.has(key)) located.set(key, installNativeHelper());
    const target = located.get(key);
    if (!target) return null;
    const base = helperDirectory(helperRoot());
    const revision = path.basename(path.dirname(target));
    if (REVISION.test(revision) && target === path.join(base, revision, NAME)) {
      const directory = helperDirectory(path.dirname(target), false, base);
      const file = fs.realpathSync.native(target);
      if (directory === path.join(base, revision) && file === target && matches(file, revision)) return file;
    }
  } catch {
    if (!located.has(key)) located.set(key, null);
    else located.delete(key);
    return null;
  }
  located.delete(key);
  return null;
}

function failed(error, key) {
  if (verified.has(key)) {
    if (error?.code === "ENOENT") located.delete(key);
    return;
  }
  if (typeof error?.status !== "number" && typeof error?.code === "string" && UNUSABLE.has(error.code)) blockedKeys.add(key);
}

const settings = ({ timeout = 10000, maxBuffer = 1024 * 1024 }) => ({ timeout, maxBuffer, encoding: "utf8", windowsHide: true, shell: false });

export function nativeCallSync(args, { input, ...options } = {}) {
  const key = helperKey();
  const helper = nativeHelperPath();
  if (!helper) return undefined;
  let failedCall = false;
  try {
    return JSON.parse(execFileSync(helper, args, { ...settings(options), input, stdio: [input === undefined ? "ignore" : "pipe", "pipe", "ignore"] }));
  } catch (error) { failedCall = true; failed(error, key); return undefined; }
  finally { if (!failedCall) verified.add(key); }
}

export function nativeCall(args, options = {}) {
  const key = helperKey();
  const helper = nativeHelperPath();
  if (!helper) return Promise.resolve(undefined);
  return new Promise((resolve) => {
    const unusable = (error) => { failed(error, key); resolve(undefined); };
    try {
      execFile(helper, args, settings(options), (error, stdout) => {
        if (error) return unusable(error);
        try {
          const parsed = JSON.parse(stdout);
          verified.add(key);
          resolve(parsed);
        } catch { resolve(undefined); }
      });
    } catch (error) { unusable(error); }
  });
}

export async function nativeProcesses(names, options) {
  const rows = await nativeCall(names ? ["processes", names.join(",")] : ["processes"], { maxBuffer: 64 * 1024 * 1024, ...options });
  return Array.isArray(rows) ? rows : undefined;
}
