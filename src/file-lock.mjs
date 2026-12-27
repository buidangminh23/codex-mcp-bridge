import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { storagePath } from "./file-identity.mjs";

const EMPTY_MS = 60 * 1000;
const FOREIGN_MS = 10 * 60 * 1000;

function processEnded(pid) {
  try { process.kill(pid, 0); return false; }
  catch (error) { return error.code === "ESRCH"; }
}

function abandoned(file, protectLiveOwner, unownedTimeoutMs) {
  let text, info, descriptor;
  try {
    descriptor = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
    info = fs.fstatSync(descriptor);
    if (!info.isFile() || info.nlink !== 1 || info.size > 1024) return null;
    text = fs.readFileSync(descriptor, "utf8");
  } catch { return null; }
  finally { if (descriptor !== undefined) fs.closeSync(descriptor); }
  const age = Date.now() - info.mtimeMs;
  if (!text) return age > EMPTY_MS ? { text } : null;
  let owner;
  try { owner = JSON.parse(text); } catch {}
  if (Number.isSafeInteger(owner?.pid) && owner.pid > 0) return (!protectLiveOwner && age > FOREIGN_MS) || processEnded(owner.pid) ? { text } : null;
  return age > unownedTimeoutMs ? { text } : null;
}

function discard(file, { text }, protectLiveOwner, unownedTimeoutMs) {
  const reaper = storagePath(`${path.basename(file)}.reap`, path.dirname(file));
  try { fs.closeSync(fs.openSync(reaper, "wx", 0o600)); }
  catch {
    try {
      const info = fs.lstatSync(reaper);
      if (info.isFile() && info.nlink === 1 && Date.now() - info.mtimeMs > EMPTY_MS) fs.rmSync(reaper, { force: true });
    } catch {}
    return false;
  }
  try {
    if (abandoned(file, protectLiveOwner, unownedTimeoutMs)?.text !== text) return false;
    fs.rmSync(file, { force: true });
    return true;
  } catch (error) {
    if (process.platform === "win32" && ["EPERM", "EACCES", "EBUSY"].includes(error.code)) return false;
    throw error;
  } finally { fs.rmSync(reaper, { force: true }); }
}

export function acquireFileLock(input, { waitMs = 2000, protectLiveOwner = false, unownedTimeoutMs = FOREIGN_MS, skipIf } = {}) {
  const file = storagePath(input);
  const content = JSON.stringify({ pid: process.pid, token: randomUUID() });
  const held = () => { try { return fs.readFileSync(file, "utf8") === content; } catch { return false; } };
  const deadline = Date.now() + waitMs;
  let sleeper;
  for (;;) {
    if (skipIf?.()) return null;
    let descriptor;
    try { descriptor = fs.openSync(file, "wx", 0o600); }
    catch (error) {
      if (error.code !== "EEXIST" && !(process.platform === "win32" && error.code === "EPERM")) throw error;
      const stale = abandoned(file, protectLiveOwner, unownedTimeoutMs);
      const cleared = stale && discard(file, stale, protectLiveOwner, unownedTimeoutMs);
      if (cleared) continue;
      if (Date.now() >= deadline) {
        throw Object.assign(new Error(`EEXIST: another bridge process is updating ${path.basename(file)}; retry shortly, or remove ${file} if no bridge command is running`, { cause: error }), { code: "EEXIST" });
      }
      sleeper ??= new Int32Array(new SharedArrayBuffer(4));
      Atomics.wait(sleeper, 0, 0, 50);
      continue;
    }
    try { fs.writeFileSync(descriptor, content); }
    catch (error) {
      fs.closeSync(descriptor);
      fs.rmSync(file, { force: true });
      throw error;
    }
    fs.closeSync(descriptor);
    return { held, release() { if (held()) fs.rmSync(file, { force: true }); } };
  }
}
