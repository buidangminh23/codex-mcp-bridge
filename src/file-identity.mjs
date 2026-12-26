import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export function storagePath(file, directory) {
  const name = file instanceof URL ? fileURLToPath(file) : file;
  if (typeof name !== "string" || !name || name.includes("\0") || /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(name)) {
    throw new TypeError("Invalid storage path");
  }
  if (directory !== undefined && !path.isAbsolute(directory)) throw new TypeError("Invalid storage path root");
  const root = path.resolve(directory ?? (path.isAbsolute(name) ? path.dirname(name) : process.cwd()));
  const target = path.resolve(root, name);
  const prefix = root.endsWith(path.sep) ? root : root + path.sep;
  if (!target.startsWith(prefix)) throw new TypeError("Invalid storage path outside the selected directory");
  return target;
}

function needsVolume(info) {
  return process.platform === "win32" && (info?.dev === 0n || info?.dev === 0) && info.isFile() && !info.isSymbolicLink();
}

function staleVolume() {
  return Object.assign(new Error("File changed during volume verification"), { code: "ESTALE" });
}

function withVolume(info, opened, current) {
  const fields = typeof info.ino === "bigint" ? ["ino", "birthtimeNs", "nlink"] : ["ino", "birthtimeMs", "nlink"];
  if (!opened.isFile()) throw new Error("Expected a regular file during volume verification");
  if (!current?.isFile() || current.isSymbolicLink()) throw staleVolume();
  if (!fields.every(key => info[key] === opened[key] && opened[key] === current[key])) throw staleVolume();
  if (current.dev && current.dev !== opened.dev) throw staleVolume();
  info.dev = opened.dev;
  return info;
}

function completeVolumeSync(file, options, stat) {
  const info = stat(file, options);
  if (!needsVolume(info)) return info;
  let fd;
  try {
    fd = fs.openSync(file, "r");
    const opened = fs.fstatSync(fd, { bigint: typeof info.ino === "bigint" });
    return withVolume(info, opened, stat(file, options));
  } catch (error) {
    if (error.code === "ENOENT") throw staleVolume();
    throw error;
  } finally { if (fd !== undefined) fs.closeSync(fd); }
}

export function lstatWithDeviceSync(file, options) {
  return completeVolumeSync(storagePath(file), options, fs.lstatSync);
}

export function statWithDeviceSync(file, options) {
  return completeVolumeSync(storagePath(file), options, fs.statSync);
}

export async function lstatWithDevice(file, options, filesystem = fs.promises) {
  const name = storagePath(file);
  const info = await filesystem.lstat(name, options);
  return needsVolume(info) ? verifyNamedVolume(name, info, options, filesystem) : info;
}

async function verifyNamedVolume(name, info, options, filesystem) {
  let handle;
  try {
    handle = await filesystem.open(name, "r");
    const opened = await handle.stat({ bigint: typeof info.ino === "bigint" });
    return withVolume(info, opened, await filesystem.lstat(name, options));
  } catch (error) {
    if (error.code === "ENOENT") throw staleVolume();
    throw error;
  } finally { await handle?.close(); }
}

const exact = (value) => typeof value === "bigint" ? String(value)
  : typeof value === "string" ? (/^-?\d+$/.test(value) ? value : null)
    : Number.isSafeInteger(value) ? String(value) : null;

export function fileIdentity(stat) {
  if (typeof stat?.dev !== "bigint" || typeof stat.ino !== "bigint") throw new TypeError("File identity requires bigint stats");
  return { dev: String(stat.dev), ino: String(stat.ino) };
}

export function sameFileIdentity(left, right) {
  const values = [left?.dev, left?.ino, right?.dev, right?.ino].map(exact);
  return values.every((value) => value !== null) && values[0] === values[2] && values[1] === values[3];
}
