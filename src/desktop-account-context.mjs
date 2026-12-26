import { lstatWithDeviceSync } from "./file-identity.mjs";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { homeDir, claudeDesktopConfigPath } from "./platform.mjs";

const ACCOUNT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PACKAGE_NAME = /^Claude_[a-z0-9._-]+$/i;
const MAX_CONFIG_BYTES = 1024 * 1024;
const MAX_PACKAGES = 512;
const MAX_ROOTS = 16;
const PROFILE_NAME = /^Claude[-_ ].+/i;
const READ_ATTEMPTS = 4;
const READ_RETRY_MS = 25;
const VERSION_FIELDS = ["size", "mtimeNs", "ctimeNs", "ino", "dev"];
const sameVersion = (left, right) => VERSION_FIELDS.every((field) => left[field] === right[field]);
const sameDirectory = (left, right) => left.ino === right.ino && left.dev === right.dev;
const isMissing = (error) => error.code === "ENOENT";

function result(status, reason, root = null, accountId = null) {
  return {
    status,
    accountId,
    fingerprint: accountId ? createHash("sha256").update(`claude-desktop\0${accountId}`).digest("hex") : null,
    root,
    reason,
  };
}

function absoluteDirectory(value) {
  if (typeof value !== "string" || !value || !path.isAbsolute(value)) throw new Error("invalid root");
  return path.resolve(value);
}

function directoryStat(directory) {
  const stat = fs.lstatSync(directory, { bigint: true });
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("invalid directory");
  return stat;
}

function retiredRoot(root, candidates) {
  let initial;
  try { initial = fs.lstatSync(root, { bigint: true }); }
  catch (error) { if (isMissing(error)) return false; throw error; }
  let directory = root;
  let destination;
  if (initial.isSymbolicLink()) {
    destination = fs.realpathSync.native(root);
    directory = candidates.find((candidate) => {
      if (candidate === root) return false;
      try {
        directoryStat(candidate);
        return fs.realpathSync.native(candidate).toLowerCase() === destination.toLowerCase();
      } catch (error) { if (isMissing(error) || error.message === "invalid directory") return false; throw error; }
    });
    if (!directory) throw new Error("invalid directory");
  }
  const before = directoryStat(directory);
  const entries = fs.readdirSync(directory, { withFileTypes: true });
  const retired = entries.length > 0 && entries.every((entry) => entry.isFile() && /^\.user-data-left(?:\.|$)/i.test(entry.name));
  if (!sameVersion(before, directoryStat(directory)) || !sameVersion(initial, fs.lstatSync(root, { bigint: true }))
      || destination !== undefined && fs.realpathSync.native(root) !== destination) throw new Error("root changed");
  return retired;
}

function candidateRoots({ platform, env, root }) {
  const selected = root !== undefined ? root : env.CLAUDE_DESKTOP_USER_DATA;
  if (selected !== undefined) return [absoluteDirectory(selected)];
  const home = homeDir(env);
  const config = platform === "darwin" ? path.join(home, "Library", "Application Support")
    : platform === "win32" ? env.APPDATA || path.join(home, "AppData", "Roaming")
      : env.XDG_CONFIG_HOME || path.join(home, ".config");
  const roots = [absoluteDirectory(path.join(config, "Claude"))];
  if (platform === "win32") {
    const local = absoluteDirectory(env.LOCALAPPDATA || path.join(home, "AppData", "Local"));
    for (const [name, suffix] of [["Packages", ["LocalCache", "Roaming", "Claude"]], ["Claude-Data", []]]) {
      const parent = path.resolve(local, name);
      const relative = path.relative(local, parent);
      if (path.isAbsolute(relative) || relative === ".." || relative.startsWith(`..${path.sep}`)) throw new Error("invalid package directory");
      let entries;
      try {
        directoryStat(parent);
        entries = fs.readdirSync(parent, { withFileTypes: true });
      } catch (error) {
        if (!isMissing(error)) throw error;
        entries = [];
      }
      if (entries.length > MAX_PACKAGES) throw new Error("package scan limit");
      for (const entry of entries) {
        if (!PACKAGE_NAME.test(entry.name)) continue;
        const packageRoot = path.join(parent, entry.name);
        directoryStat(packageRoot);
        roots.push(path.join(packageRoot, ...suffix));
      }
    }
  }
  const unique = [...new Map(roots.map((value) => [platform === "win32" ? value.toLowerCase() : value, value])).values()].sort();
  if (unique.length > MAX_ROOTS) throw new Error("root scan limit");
  if (platform !== "win32") return unique;
  const active = unique.filter((candidate) => !retiredRoot(candidate, unique));
  if (active.length === unique.length) return active;
  return active.filter((candidate) => {
    try { directoryStat(candidate); return true; }
    catch (error) { if (isMissing(error)) return false; throw error; }
  });
}

export function resolveClaudeDesktopConfigRoot({ platform = process.platform, env = process.env } = {}) {
  const roots = candidateRoots({ platform, env });
  if (!roots.length) throw Object.assign(new Error("No active Claude Desktop data root remains after migration. Start Claude Desktop or set CLAUDE_DESKTOP_USER_DATA to its active data directory, then rerun setup."), { code: "CLAUDE_DESKTOP_DATA_ROOT_UNAVAILABLE" });
  if (roots.length === 1) return roots[0];
  const account = readClaudeAccountContext({ platform, env });
  if (account.status === "verified" || account.status === "signed_out") return account.root;
  const existing = roots.filter((root) => {
    try { directoryStat(root); return true; }
    catch (error) { if (isMissing(error)) return false; throw error; }
  });
  if (existing.length === 1) return existing[0];
  if (!existing.length && roots.length === 2) {
    const home = homeDir(env);
    const ordinary = path.resolve(env.APPDATA || path.join(home, "AppData", "Roaming"), "Claude");
    return roots.find((root) => root.toLowerCase() !== ordinary.toLowerCase());
  }
  throw Object.assign(new Error("Multiple Claude Desktop data roots exist. Set CLAUDE_DESKTOP_USER_DATA to the application's active data directory, then rerun setup."), { code: "CLAUDE_DESKTOP_DATA_ROOT_AMBIGUOUS" });
}

export function activeClaudeDesktopConfigPath() {
  return process.platform === "win32" ? path.join(resolveClaudeDesktopConfigRoot(), "claude_desktop_config.json") : claudeDesktopConfigPath();
}

function readConfig(root) {
  let rootStat;
  try { rootStat = directoryStat(root); }
  catch (error) {
    if (isMissing(error)) return { kind: "missing-root" };
    throw error;
  }
  const file = path.join(root, "config.json");
  let initial;
  try { initial = lstatWithDeviceSync(file, { bigint: true }); }
  catch (error) {
    if (isMissing(error)) return { kind: "missing-config", rootStat };
    throw error;
  }
  if (!initial.isFile() || initial.isSymbolicLink() || initial.size > BigInt(MAX_CONFIG_BYTES)) throw new Error("invalid config");
  const descriptor = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  let bytes;
  let current;
  try {
    const before = fs.fstatSync(descriptor, { bigint: true });
    if (!before.isFile() || !sameVersion(initial, before)) throw new Error("config changed");
    bytes = Buffer.alloc(Number(before.size));
    if (fs.readSync(descriptor, bytes, 0, bytes.length, 0) !== bytes.length) throw new Error("short read");
    const after = fs.fstatSync(descriptor, { bigint: true });
    current = lstatWithDeviceSync(file, { bigint: true });
    if (!current.isFile() || current.isSymbolicLink() || !sameVersion(before, after) || !sameVersion(after, current)) throw new Error("config changed");
  } finally {
    fs.closeSync(descriptor);
  }
  if (!sameDirectory(rootStat, directoryStat(root))) throw new Error("root changed");
  const config = JSON.parse(bytes.toString("utf8"));
  if (!config || typeof config !== "object" || Array.isArray(config)) throw new Error("invalid config");
  const hasAccount = Object.hasOwn(config, "lastKnownAccountUuid");
  const hasSignedIn = Object.hasOwn(config, "windowSizeWasSignedIn");
  if (!hasAccount && !hasSignedIn) return { kind: "unrelated", rootStat, fileStat: current, bytes };
  if (!hasAccount || !hasSignedIn || typeof config.windowSizeWasSignedIn !== "boolean" ||
      typeof config.lastKnownAccountUuid !== "string" || !ACCOUNT_ID.test(config.lastKnownAccountUuid)) throw new Error("invalid account state");
  return {
    kind: config.windowSizeWasSignedIn ? "verified" : "signed_out",
    accountId: config.lastKnownAccountUuid.toLowerCase(),
    rootStat,
    fileStat: current,
    bytes,
  };
}

function sameSnapshot(left, right) {
  return left.kind === right.kind &&
    (!left.rootStat || right.rootStat && sameDirectory(left.rootStat, right.rootStat)) &&
    (!left.fileStat || right.fileStat && sameVersion(left.fileStat, right.fileStat)) &&
    (!left.bytes || right.bytes && left.bytes.equals(right.bytes));
}

function inspectClaudeAccountContext({ platform, env, root }) {
  let roots;
  try {
    roots = candidateRoots({ platform, env, root });
    const snapshots = roots.map((candidate) => readConfig(candidate));
    const currentRoots = candidateRoots({ platform, env, root });
    if (roots.length !== currentRoots.length || roots.some((candidate, index) => candidate !== currentRoots[index]) ||
        roots.some((candidate, index) => !sameSnapshot(snapshots[index], readConfig(candidate)))) {
      return { ...result("unavailable", "Claude Desktop account state changed during inspection; inspect the existing session again.", roots.length === 1 ? roots[0] : null), transient: true };
    }
    const credible = snapshots.map((snapshot, index) => ({ ...snapshot, root: roots[index] }))
      .filter((snapshot) => snapshot.kind === "verified" || snapshot.kind === "signed_out");
    if (credible.length > 1) return result("ambiguous", "Multiple Claude Desktop data roots contain account state; no current account or metadata root is selected.");
    if (!credible.length) return result("unavailable", "Claude Desktop account state is unavailable; no current account is confirmed.", roots.length === 1 ? roots[0] : null);
    const selected = credible[0];
    if (selected.kind === "signed_out") return result("signed_out", "Claude Desktop's persisted account state reports signed out; no destination is confirmed.", selected.root);
    return result("verified", "Claude Desktop's persisted signed-in account state identifies this account; destination session identity still requires verification.", selected.root, selected.accountId);
  } catch {
    return { ...result("unavailable", "Claude Desktop account state could not be read completely and consistently; no current account is confirmed.", roots?.length === 1 ? roots[0] : null), transient: true };
  }
}

export function readClaudeAccountContext({ platform = process.platform, env = process.env, root } = {}) {
  for (let attempt = 1; ; attempt += 1) {
    const { transient, ...context } = inspectClaudeAccountContext({ platform, env, root });
    if (!transient || attempt >= READ_ATTEMPTS) return context;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, READ_RETRY_MS);
  }
}

function profileParents({ platform, env }) {
  const home = homeDir(env);
  if (platform === "darwin") return [path.join(home, "Library", "Application Support")];
  if (platform !== "win32") return [env.XDG_CONFIG_HOME || path.join(home, ".config")];
  const packages = path.join(env.LOCALAPPDATA || path.join(home, "AppData", "Local"), "Packages");
  let entries = [];
  try { entries = fs.readdirSync(packages, { withFileTypes: true }); } catch {}
  return [env.APPDATA || path.join(home, "AppData", "Roaming"),
    ...entries.filter((entry) => entry.isDirectory() && PACKAGE_NAME.test(entry.name))
      .map((entry) => path.join(packages, entry.name, "LocalCache", "Roaming"))];
}

export function readClaudeAccountProfiles({ platform = process.platform, env = process.env, parents = profileParents({ platform, env }) } = {}) {
  const roots = [];
  for (const parent of parents) {
    if (!path.isAbsolute(parent)) continue;
    let entries;
    try { entries = fs.readdirSync(parent, { withFileTypes: true }); }
    catch { continue; }
    for (const entry of entries) {
      if (entry.isDirectory() && PROFILE_NAME.test(entry.name)) roots.push(path.join(parent, entry.name));
    }
  }
  return roots.sort().slice(0, MAX_ROOTS)
    .map((root) => readClaudeAccountContext({ platform, env, root }))
    .filter((account) => account.status === "verified");
}
