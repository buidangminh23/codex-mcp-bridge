import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const STALE_MS = 45 * 60 * 1000;
const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"];

function running(pid) {
  if (!Number.isSafeInteger(pid) || pid < 1) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) { return error.code !== "ESRCH"; }
}

function owner(file) {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return null; }
}

function heldByUpdater(file, observed, now) {
  const age = now() - Number(observed.mtimeMs);
  if (age >= STALE_MS) return false;
  const held = owner(file);
  return held ? running(held.pid) : age < 5000;
}

export function updateInProgress({ directory = path.join(os.homedir(), ".config", "GptClaudeBridge"), now = Date.now } = {}) {
  const file = path.join(directory, "update.lock");
  try {
    const observed = fs.lstatSync(file, { throwIfNoEntry: false });
    return Boolean(observed?.isFile() && observed.size <= 4096 && heldByUpdater(file, observed, now));
  } catch { return false; }
}

export function acquireUpdateLock({ directory = path.join(os.homedir(), ".config", "GptClaudeBridge"), now = Date.now } = {}) {
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const file = path.join(directory, "update.lock");
  const token = randomUUID();
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      fs.writeFileSync(file, JSON.stringify({ pid: process.pid, token }), { flag: "wx", mode: 0o600 });
      const release = () => {
        for (const signal of SIGNALS) process.removeListener(signal, stop);
        if (owner(file)?.token === token) fs.rmSync(file, { force: true });
      };
      const stop = () => { release(); process.exit(1); };
      for (const signal of SIGNALS) process.once(signal, stop);
      return release;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
    }
    const observed = fs.statSync(file, { bigint: true, throwIfNoEntry: false });
    if (!observed) continue;
    if (heldByUpdater(file, observed, now)) return null;
    const aside = `${file}.${token}.stale`;
    try { fs.renameSync(file, aside); } catch { continue; }
    const moved = fs.statSync(aside, { bigint: true });
    if (moved.dev !== observed.dev || moved.ino !== observed.ino) { try { fs.linkSync(aside, file); } catch {} }
    fs.rmSync(aside, { force: true });
  }
  return null;
}
