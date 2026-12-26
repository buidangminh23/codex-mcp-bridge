import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { lstatWithDeviceSync } from "./file-identity.mjs";
import { isNodeLauncher, stableNodeBin } from "./install-paths.mjs";
import { homeDir, windowsPowerShell } from "./platform.mjs";

const WORKERS = new Set(["index.mjs", "claude-bridge.mjs", "native-relay-companion.mjs", "antigravity-bridge.mjs", "antigravity-outbound-bridge.mjs"]);
const TARGET = `${process.platform}-${process.arch}`;
const SUPPORTED = /^(win32|darwin|linux)-(x64|arm64)$/.test(TARGET);
const WINDOWS = process.platform === "win32";
const FILE = WINDOWS ? "mcp-supervisor.exe" : "mcp-supervisor";
const SCRIPT = "mcp-supervisor.mjs";
const DIGEST = /^[a-f0-9]{64}$/;
const MAX_BYTES = 32 * 1024 * 1024;
const digest = bytes => createHash("sha256").update(bytes).digest("hex");
const absolute = value => typeof value === "string" && !value.includes("\0") && path.isAbsolute(value);
const trustedParent = stat => WINDOWS || Number(stat.uid) === process.getuid() && !(Number(stat.mode) & 0o022);
const trustedMode = stat => WINDOWS || Number(stat.uid) === process.getuid() && (Number(stat.mode) & 0o7777) === 0o700;

function runtimeAllowed(node, entry, env) {
  return isNodeLauncher(node) || absolute(node) && (node === process.execPath || node === env.NODE_EXE
    || entry === "native-relay-companion.mjs" && [env.CODEX_NATIVE_RELAY_NODE, env.CODEX_MCP_NODE_PATH, env.CODEX_BROWSER_USE_NODE_PATH].includes(node));
}

function directory(file, trusted) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return false;
  if (stat.isSymbolicLink() || !stat.isDirectory() || trusted && !trusted(stat)) throw new Error(`Unsafe supervisor directory: ${file}`);
  return true;
}

function readBytes(file, { limit = MAX_BYTES, installed = false } = {}) {
  const stat = lstatWithDeviceSync(file, { bigint: true });
  if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1n || stat.size < 1n || stat.size > BigInt(limit)
      || installed && !trustedMode(stat)) throw new Error(`Unsafe supervisor file: ${file}`);
  const check = current => {
    if (!current.isFile() || ["dev", "ino", "size", "mtimeNs", "ctimeNs", "nlink"].some(key => current[key] !== stat[key])) throw new Error("Supervisor file changed during verification");
  };
  const descriptor = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    check(fs.fstatSync(descriptor, { bigint: true }));
    const bytes = Buffer.alloc(Number(stat.size));
    let offset = 0;
    while (offset < bytes.length) {
      const count = fs.readSync(descriptor, bytes, offset, bytes.length - offset, offset);
      if (!count) throw new Error("Supervisor file changed during verification");
      offset += count;
    }
    check(fs.fstatSync(descriptor, { bigint: true }));
    check(lstatWithDeviceSync(file, { bigint: true }));
    return bytes;
  } finally { fs.closeSync(descriptor); }
}

function packaged(root) {
  const native = path.join(root, "libexec");
  const target = path.join(native, TARGET);
  if (!directory(native) || !directory(target)) return null;
  const file = path.join(target, FILE);
  if (!fs.lstatSync(file, { throwIfNoEntry: false })) return null;
  const hash = readBytes(file + ".sha256", { limit: 66 }).toString("utf8").replace(/\r?\n$/, "");
  const bytes = readBytes(file);
  if (!DIGEST.test(hash) || digest(bytes) !== hash) throw new Error("Packaged MCP supervisor failed its SHA-256 integrity check");
  return { hash, bytes };
}

function privateDirectory(file) {
  if (directory(file, trustedMode)) return;
  if (!WINDOWS) {
    try { fs.mkdirSync(file, { mode: 0o700 }); }
    catch (error) { if (error.code !== "EEXIST") throw error; }
  } else {
    const temporary = fs.mkdtempSync(file + "-");
    try {
      const system = path.resolve(path.dirname(windowsPowerShell()), "..", "..");
      const run = (name, args) => execFileSync(path.join(system, name), args, { encoding: "utf8", windowsHide: true, timeout: 10000 });
      const sid = run("whoami.exe", ["/user", "/fo", "csv", "/nh"]).match(/S-1-\d+(?:-\d+)+/)?.[0];
      if (!sid) throw new Error("Unable to verify supervisor owner");
      run("icacls.exe", [temporary, "/inheritance:r", "/grant:r", `*${sid}:(OI)(CI)(F)`]);
      fs.renameSync(temporary, file);
    } catch (error) {
      fs.rmdirSync(temporary);
      if (!directory(file, trustedMode)) throw error;
    }
  }
  if (!directory(file, trustedMode)) throw new Error("Missing private supervisor directory");
}

function locations(home, hash) {
  if (!absolute(home)) throw new Error("Supervisor home must be absolute");
  const cache = path.join(home, ".codex-bridge", "supervisors");
  const target = path.join(cache, TARGET);
  const version = path.join(target, hash);
  return { cache, target, version, command: path.join(version, FILE) };
}

function verifyCopy(file, hash) {
  if (digest(readBytes(file, { installed: true })) !== hash) throw new Error("Installed MCP supervisor failed its SHA-256 integrity check");
}

function publish(home, paths, { hash, bytes }) {
  if (!directory(home)) throw new Error("Supervisor home directory does not exist");
  const parent = path.dirname(paths.cache);
  if (!directory(parent)) {
    try { fs.mkdirSync(parent, { mode: 0o700 }); }
    catch (error) { if (error.code !== "EEXIST") throw error; }
  }
  if (!directory(parent, trustedParent)) throw new Error("Missing supervisor parent directory");
  privateDirectory(paths.cache);
  privateDirectory(paths.target);
  const existing = directory(paths.version, trustedMode);
  if (existing && fs.lstatSync(paths.command, { throwIfNoEntry: false })) return verifyCopy(paths.command, hash);
  const temporary = fs.mkdtempSync(path.join(paths.target, ".pending-"));
  const file = path.join(temporary, FILE);
  try {
    fs.writeFileSync(file, bytes, { flag: "wx", mode: 0o700, flush: true });
    if (!WINDOWS) fs.chmodSync(file, 0o700);
    verifyCopy(file, hash);
    if (existing) {
      try { fs.rmdirSync(paths.version); }
      catch (error) { if (error.code !== "ENOENT") throw error; }
    }
    fs.renameSync(temporary, paths.version);
  } catch (error) {
    fs.rmSync(file, { force: true });
    fs.rmdirSync(temporary);
    if (!directory(paths.version, trustedMode)) throw error;
  }
  verifyCopy(paths.command, hash);
}

export function supervisorCommand({ root, entry, env = process.env, home = homeDir(env), node = stableNodeBin(env), dryRun = false, registration, platform = process.platform }) {
  if (!WORKERS.has(entry)) throw new Error("Unsupported MCP supervisor worker");
  if (!absolute(root) || !absolute(node)) throw new Error("Bridge package and Node paths must be absolute");
  const args = [path.join(root, "src", SCRIPT), entry];
  const requiresAppSignature = platform === "darwin" && entry === "native-relay-companion.mjs";
  const artifact = SUPPORTED && !requiresAppSignature && env.CODEX_BRIDGE_SUPERVISOR !== "node" && registration?.env?.CODEX_BRIDGE_SUPERVISOR !== "node" && packaged(root);
  if (!artifact) return { command: node, args };
  if (!runtimeAllowed(node, entry, env)) throw new Error("Expected a Node runtime for the MCP supervisor");
  const paths = locations(home, artifact.hash);
  if (!dryRun) publish(home, paths, artifact);
  return { command: paths.command, args: [...args, node] };
}

export function supervisorNode(registration, entry, { env = process.env, home = homeDir(env), allowMissing = false } = {}) {
  const { command, args } = registration ?? {};
  if (!WORKERS.has(entry) || !Array.isArray(args) || !absolute(args[0]) || path.basename(args[0]) !== SCRIPT || args[1] !== entry) return null;
  if (args.length === 2) return runtimeAllowed(command, entry, env) ? command : null;
  if (args.length !== 3 || !absolute(command) || !absolute(args[2]) || !runtimeAllowed(args[2], entry, env)) return null;
  const hash = path.basename(path.dirname(command));
  if (!DIGEST.test(hash)) return null;
  try {
    const paths = locations(home, hash);
    if (paths.command !== command || !directory(home)) return null;
    if (!directory(path.dirname(paths.cache), trustedParent)
      || ![paths.cache, paths.target, paths.version].every(file => directory(file, trustedMode))
      || allowMissing && !fs.lstatSync(command, { throwIfNoEntry: false })) return allowMissing ? args[2] : null;
    verifyCopy(command, hash);
    return args[2];
  } catch { return null; }
}
