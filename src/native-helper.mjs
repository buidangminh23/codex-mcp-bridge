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

function removeStale(directory, current) {
  for (const name of fs.readdirSync(directory)) {
    if (name === current || !REVISION.test(name)) continue;
    const old = path.join(directory, name);
    try {
      const info = fs.lstatSync(old);
      if (!info.isDirectory() || Date.now() - info.mtimeMs < STALE_MS) continue;
      for (const file of fs.readdirSync(old)) fs.unlinkSync(path.join(old, file));
      fs.rmdirSync(old);
    } catch {}
  }
}

export function installNativeHelper({ source = packagedHelper(process.arch), root = path.join(process.env.CODEX_HOME || path.join(os.homedir(), ".codex"), "bridge-native") } = {}) {
  const helper = readHelper(source, { shared: true });
  if (!helper) return null;
  const directory = path.join(root, helper.revision);
  const target = path.join(directory, NAME);
  if (matches(target, helper.revision)) return target;
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const temporary = path.join(directory, `.${process.pid}-${randomUUID()}.tmp`);
  try {
    fs.writeFileSync(temporary, helper.bytes, { flag: "wx", mode: 0o700 });
    fs.renameSync(temporary, target);
  } catch (error) {
    if (!matches(target, helper.revision)) throw error;
  } finally { fs.rmSync(temporary, { force: true }); }
  if (!matches(target, helper.revision)) return null;
  removeStale(root, helper.revision);
  return target;
}

function nativeHelperPath() {
  const key = helperKey();
  if (blockedKeys.has(key) || process.platform !== "win32" || process.env.CODEX_BRIDGE_NATIVE === "0") return null;
  if (!located.has(key)) {
    let target = null;
    try { target = installNativeHelper(); } catch {}
    located.set(key, target);
  }
  return located.get(key);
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
