import fs from "node:fs";
import * as fsPromises from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";

const ATTEMPTS = 6;
const ASYNC_ATTEMPTS = 120;
const BUSY = new Set(["EPERM", "EBUSY", "EACCES"]);

export function isSharingViolation(error, platform = process.platform) {
  return platform === "win32" && BUSY.has(error?.code);
}

export function replaceFileSync(from, to, { platform = process.platform, delayMs = 50 } = {}) {
  for (let attempt = 1; ; attempt += 1) {
    try { return fs.renameSync(from, to); }
    catch (error) {
      if (attempt === ATTEMPTS || !isSharingViolation(error, platform)) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delayMs * attempt);
    }
  }
}

export async function replaceFile(from, to, { platform = process.platform, delayMs = 50, maxDelayMs = delayMs, rename = fsPromises.rename, wait = sleep } = {}) {
  const jitter = Math.min(delayMs, maxDelayMs);
  for (let attempt = 1; ; attempt += 1) {
    try { return await rename(from, to); }
    catch (error) {
      if (attempt === ASYNC_ATTEMPTS || !isSharingViolation(error, platform)) throw error;
      const backoff = Math.min(maxDelayMs - jitter, Math.floor((attempt - 1) / 8) * jitter);
      await wait(backoff + jitter * Math.random());
    }
  }
}
