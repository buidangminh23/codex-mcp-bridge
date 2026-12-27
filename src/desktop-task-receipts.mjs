import { lstatWithDevice } from "./file-identity.mjs";
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import * as fs from "node:fs/promises";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { homeDir } from "./platform.mjs";
import { desktopDirectory } from "./desktop-workspace.mjs";
import { isSharingViolation, replaceFile } from "./file-replace.mjs";

const CHANGED = new Error("The receipt changed while it was being read");
const MAX_REPLACEMENTS = 64;
const REPLACEMENT_WINDOW_MS = 2000;
const HASH = /^[a-f0-9]{64}$/;
const REQUEST_ID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const FIELDS = new Set(["version", "key", "cwd", "promptHash", "state", "startedAt", "threadId", "projectId", "projectName", "name", "accountContext", "requestId", "deliveryId"]);
const digest = (value) => createHash("sha256").update(value).digest("hex");
const normalizedName = (name) => name?.normalize("NFC").trim().replace(/\s+/g, " ");
const canonicalCwd = (cwd) => process.platform === "win32" ? path.normalize(cwd).toLowerCase() : path.normalize(cwd);
const nonemptyString = (value) => typeof value === "string" && value.trim().length > 0 && value.length <= 8192 && !/[\u0000-\u001f]/.test(value);
const receiptKey = ({ cwd, name, promptHash, requestId }) => digest(JSON.stringify(requestId
  ? [canonicalCwd(cwd), "request", requestId.toLowerCase()]
  : [canonicalCwd(cwd), normalizedName(name) || promptHash]));

function assertKey(key) {
  if (typeof key !== "string" || !HASH.test(key)) throw new Error("Invalid Desktop task receipt key; refusing unsafe filesystem access.");
}

function unsafeReceipt(key, cause) {
  return new Error(`Desktop task receipt ${key} is unsafe or corrupt. Do not resend creation; inspect the existing Desktop task and repair the receipt first.`, { cause });
}

function validateReceipt(key, receipt) {
  const valid = receipt && typeof receipt === "object" && !Array.isArray(receipt)
    && Object.keys(receipt).every((field) => FIELDS.has(field))
    && receipt.version === 1 && receipt.key === key && HASH.test(receipt.promptHash)
    && (receipt.deliveryId === undefined || typeof receipt.deliveryId === "string" && REQUEST_ID.test(receipt.deliveryId))
    && (receipt.requestId === undefined || typeof receipt.requestId === "string" && REQUEST_ID.test(receipt.requestId))
    && nonemptyString(receipt.cwd) && path.isAbsolute(receipt.cwd)
    && ["pending", "unknown", "known", "not_sent"].includes(receipt.state)
    && (receipt.state !== "not_sent" || (receipt.requestId && receipt.accountContext && receipt.projectId && !receipt.threadId && !receipt.deliveryId))
    && Number.isSafeInteger(receipt.startedAt) && receipt.startedAt >= 0
    && (receipt.accountContext === undefined || receipt.accountContext && typeof receipt.accountContext === "object" && !Array.isArray(receipt.accountContext)
      && Object.keys(receipt.accountContext).length === 2 && ["claude", "codex"].every((provider) => typeof receipt.accountContext[provider] === "string" && HASH.test(receipt.accountContext[provider])))
    && ["threadId", "projectId", "projectName", "name"].every((field) => receipt[field] === undefined || nonemptyString(receipt[field]))
    && (receipt.state !== "known" || nonemptyString(receipt.threadId));
  if (!valid) throw unsafeReceipt(key);
  const expected = receiptKey(receipt);
  if (expected !== key) throw unsafeReceipt(key);
  return receipt;
}

export class DesktopReceiptStore {
  constructor(directory, validate) {
    this.directory = desktopDirectory(directory);
    this.validate = validate;
  }

  async ensureDirectory(create = false) {
    if (create) await fs.mkdir(this.directory, { recursive: true, mode: 0o700 });
    try {
      const info = await fs.lstat(this.directory);
      if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("Desktop task receipt directory is unsafe; refusing creation or resend.");
      return true;
    } catch (err) {
      if (!create && err.code === "ENOENT") return false;
      throw err;
    }
  }

  async read(key) {
    let transient, deadline;
    for (let attempt = 1; ; attempt += 1) {
      let receipt;
      try {
        receipt = await this.#readOnce(key);
      } catch (error) {
        const replaced = error.cause === CHANGED;
        if (!replaced && !isSharingViolation(error.cause)) throw error;
        transient = error;
        const now = performance.now();
        deadline ??= now + REPLACEMENT_WINDOW_MS;
        const delay = replaced ? Math.min(2 ** (attempt - 1), 32) : 20 * attempt;
        if (attempt >= (replaced ? MAX_REPLACEMENTS : 5) || now + delay >= deadline) throw error;
        await sleep(delay);
        continue;
      }
      if (!receipt && transient) throw transient;
      return receipt;
    }
  }

  async #readOnce(key) {
    assertKey(key);
    if (!await this.ensureDirectory()) return null;
    const file = path.join(this.directory, `${key}.json`);
    let handle, observed = false;
    try {
      const info = await lstatWithDevice(file, { bigint: true });
      observed = true;
      if (info.nlink === 0n) throw CHANGED;
      if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1n) throw unsafeReceipt(key);
      handle = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      const opened = await handle.stat({ bigint: true });
      const fields = ["dev", "ino", "size", "mtimeNs", "ctimeNs"];
      const matches = (left, right) => fields.every((field) => left[field] === right[field]);
      if (opened.nlink === 0n) throw CHANGED;
      if (!opened.isFile() || opened.nlink !== 1n || opened.size > 65536n) throw unsafeReceipt(key);
      if (!matches(info, opened)) throw CHANGED;
      const data = Buffer.alloc(Number(opened.size));
      let offset = 0;
      while (offset < data.length) {
        const { bytesRead } = await handle.read(data, offset, data.length - offset, offset);
        if (!bytesRead) throw unsafeReceipt(key);
        offset += bytesRead;
      }
      const after = await handle.stat({ bigint: true });
      const current = await lstatWithDevice(file, { bigint: true });
      if (current.nlink === 0n) throw CHANGED;
      if (!current.isFile() || current.isSymbolicLink() || current.nlink !== 1n) throw unsafeReceipt(key);
      if (!matches(opened, after) || !matches(after, current)) throw CHANGED;
      return this.validate(key, JSON.parse(data.toString("utf8")));
    } catch (err) {
      if (err.code === "ENOENT" && !observed) return null;
      if (err.code === "ENOENT" || err.code === "ESTALE") throw unsafeReceipt(key, CHANGED);
      throw unsafeReceipt(key, err);
    } finally {
      await handle?.close();
    }
  }

  async write(key, receipt) {
    assertKey(key);
    this.validate(key, receipt);
    await this.ensureDirectory(true);
    await this.read(key);
    const temporary = path.join(this.directory, `${key}.${randomUUID()}.tmp`);
    let handle;
    try {
      handle = await fs.open(temporary, "wx", 0o600);
      await handle.writeFile(`${JSON.stringify(receipt)}\n`, "utf8");
      await handle.sync();
      await handle.close();
      handle = undefined;
      await replaceFile(temporary, path.join(this.directory, `${key}.json`), { maxDelayMs: 120 });
      if (process.platform !== "win32") {
        const directory = await fs.open(this.directory, "r");
        try {
          await directory.sync();
        } finally {
          await directory.close();
        }
      }
    } finally {
      await handle?.close();
      await fs.unlink(temporary).catch((err) => { if (err.code !== "ENOENT") throw err; });
    }
  }

  async withLock(key, callback) {
    assertKey(key);
    await this.ensureDirectory(true);
    const file = path.join(this.directory, `${key}.lock`);
    const token = randomUUID();
    let handle;
    try {
      handle = await fs.open(file, "wx+", 0o600);
    } catch (err) {
      if (err.code === "EEXIST") {
        throw new Error(`Desktop task creation ${key} is already in progress or a previous process left its lock. Do not resend; inspect the existing task. Locks never expire automatically.`, { cause: err });
      }
      throw err;
    }
    let failure = null;
    try {
      await handle.writeFile(token, "utf8");
      await handle.sync();
      return await callback();
    } catch (error) {
      failure = { error };
      throw error;
    } finally {
      try {
        const owned = await handle.stat({ bigint: true });
        const data = Buffer.alloc(Buffer.byteLength(token));
        const { bytesRead } = await handle.read(data, 0, data.length, 0);
        const current = await lstatWithDevice(file, { bigint: true });
        if (!current.isFile() || current.isSymbolicLink() || current.nlink !== 1n || owned.dev !== current.dev || owned.ino !== current.ino || owned.size !== BigInt(data.length) || current.size !== BigInt(data.length) || bytesRead !== data.length || data.toString("utf8") !== token) {
          throw new Error("Desktop task creation lock changed; inspect the existing task before repairing the lock");
        }
        await fs.unlink(file);
      } catch (error) {
        if (!failure && error.code === "ESTALE") throw new Error("Desktop task creation lock changed; inspect the existing task before repairing the lock", { cause: error });
        if (!failure) throw error;
      } finally {
        await handle.close();
      }
    }
  }

  async releaseStaleLock(key, maxAgeMs) {
    assertKey(key);
    if (!await this.ensureDirectory()) return false;
    const file = path.join(this.directory, `${key}.lock`);
    const aside = `${file}.${randomUUID()}.stale`;
    try {
      const observed = await fs.lstat(file, { bigint: true });
      if (!observed.isFile() || Date.now() - Number(observed.mtimeMs) < maxAgeMs) return false;
      await fs.rename(file, aside);
      const moved = await fs.lstat(aside, { bigint: true });
      if (moved.dev !== observed.dev || moved.ino !== observed.ino) {
        await fs.link(aside, file).catch(() => {});
        await fs.unlink(aside);
        return false;
      }
      await fs.unlink(aside);
      return true;
    } catch (error) {
      if (error.code === "ENOENT") return false;
      throw error;
    }
  }
}

export class DesktopTaskReceipts extends DesktopReceiptStore {
  constructor({ directory = path.join(desktopDirectory(process.env.CODEX_HOME ?? path.join(homeDir(), ".codex")), "bridge-task-receipts") } = {}) {
    super(directory, validateReceipt);
  }

  key({ cwd, prompt, name, requestId }) {
    if (!nonemptyString(cwd) || !path.isAbsolute(cwd) || typeof prompt !== "string" || (name !== undefined && typeof name !== "string")) {
      throw new Error("Desktop task receipts require an absolute validated cwd, a prompt string, and an optional name string.");
    }
    if (requestId !== undefined && (typeof requestId !== "string" || !REQUEST_ID.test(requestId))) {
      throw new Error("Desktop task creation requestId must be a stable UUID; use a fresh UUID only for independent new work.");
    }
    const promptHash = digest(prompt);
    return { key: receiptKey({ cwd, name, promptHash, requestId }), promptHash, ...(requestId ? { requestId: requestId.toLowerCase() } : {}) };
  }
}
