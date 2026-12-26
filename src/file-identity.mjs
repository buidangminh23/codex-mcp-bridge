import fs from "node:fs";

function needsVolume(info) {
  return process.platform === "win32" && (info?.dev === 0n || info?.dev === 0) && info.isFile() && !info.isSymbolicLink();
}

function staleVolume() {
  return Object.assign(new Error("File changed during volume verification"), { code: "ESTALE" });
}

function withVolume(info, opened) {
  const fields = typeof info.ino === "bigint" ? ["ino", "birthtimeNs", "nlink"] : ["ino", "birthtimeMs", "nlink"];
  if (!opened.isFile()) throw new Error("Expected a regular file during volume verification");
  if (!fields.every(key => info[key] === opened[key])) throw staleVolume();
  info.dev = opened.dev;
  return info;
}

function completeVolumeSync(file, info) {
  if (!needsVolume(info)) return info;
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    return withVolume(info, fs.fstatSync(fd, { bigint: typeof info.ino === "bigint" }));
  } catch (error) {
    if (error.code === "ENOENT") throw staleVolume();
    throw error;
  } finally { if (fd !== undefined) fs.closeSync(fd); }
}

export function lstatWithDeviceSync(file, options) {
  return completeVolumeSync(file, fs.lstatSync(file, options));
}

export function statWithDeviceSync(file, options) {
  return completeVolumeSync(file, fs.statSync(file, options));
}

export async function lstatWithDevice(file, options, filesystem = fs.promises) {
  const info = await filesystem.lstat(file, options);
  if (!needsVolume(info)) return info;
  let handle;
  try {
    handle = await filesystem.open(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    return withVolume(info, await handle.stat({ bigint: typeof info.ino === "bigint" }));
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
