import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { accountIdentity, selectClaudeAccount } from "./bridge-account-context.mjs";
import { hardenedBridgeEnabled } from "./hardened-root-policy.mjs";
import { diagnosticText, preflightFailure } from "./recipient-preflight.mjs";
import { replaceFileSync } from "./file-replace.mjs";
import { acquireFileLock } from "./file-lock.mjs";
import { peerDeliveryProof } from "./peer-protocol.mjs";

const SCHEMA_VERSION = 1;
const DAY_MS = 24 * 60 * 60 * 1000;
const ENTRY_FILE = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.json$/;
const UNCERTAIN_AFTER_MS = 5 * 60 * 1000;
const STALE_TEMP_MS = 60 * 60 * 1000;
const PEER_LINGER_MS = 5000;
const ENTRY_UPDATE_HEADROOM_BYTES = 4096;
const MAX_SEND_ATTEMPTS = 8;
const MAX_PROBE_BACKOFF_MS = 5 * 60 * 1000;
const REPLY_WAIT_MS = 30 * 60 * 1000;

export const QUEUE_LIMITS = Object.freeze({
  maxMessageBytes: 256 * 1024,
  maxEntryBytes: 512 * 1024,
  maxActive: 64,
  maxActivePerRecipient: 8,
  ttlMs: 7 * DAY_MS,
  terminalRetentionMs: 7 * DAY_MS,
});

export const QUEUE_STATES = Object.freeze({
  queued: "queued",
  dispatching: "dispatching",
  sentUnconfirmed: "sent_unconfirmed",
  refused: "refused",
  expired: "expired",
  unknown: "unknown",
});

const ACTIVE_STATES = new Set([QUEUE_STATES.queued, QUEUE_STATES.dispatching]);
const NO_RESEND_STATES = new Set([...ACTIVE_STATES, QUEUE_STATES.sentUnconfirmed, QUEUE_STATES.unknown]);
const TERMINAL_CONTROLS = new Set(["refused", "denied", "expired", "dropped"]);
const PEER_CONTROLS = new Set(["delivered", "held", ...TERMINAL_CONTROLS]);
const DELIVERED_DEDUPE_MS = 60 * 60 * 1000;
const LOCK_WAIT_MS = 2000;
const LOCK_STALE_MS = 10000;
const EXPIRED_REASON = "This queued message expired before a bridge inside the session delivered it, and it was not delivered. Either the session did not reopen, or its codex-bridge could not run or verify its identity.";
const UNKNOWN_REASON = "Delivery stopped during dispatch. The message may have reached the session, and it will not be sent again. Inspect the session before any follow-up.";

export function queuedDeliveryEnabled(env = process.env) {
  if (hardenedBridgeEnabled(env)) return false;
  return !["0", "off", "false"].includes(String(env.CLAUDE_BRIDGE_QUEUED_DELIVERY ?? "").toLowerCase());
}

function writeAtomic(file, value) {
  const temp = `${file}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  try {
    const handle = fs.openSync(temp, "wx", 0o600);
    try {
      fs.writeFileSync(handle, JSON.stringify({ ...value, identityHash: deliveryIdentityHash(value) }));
      fs.fsyncSync(handle);
    } finally {
      fs.closeSync(handle);
    }
    replaceFileSync(temp, file);
  } catch (error) {
    fs.rmSync(temp, { force: true });
    throw error;
  }
}

function dedupeKey(entry) {
  return crypto.createHash("sha256").update(JSON.stringify([entry.sender.threadId, entry.recipient.taskId, entry.message])).digest("hex");
}

function deliveryIdentityHash(entry) {
  return crypto.createHash("sha256").update(JSON.stringify([
    entry.id, entry.createdAt, entry.expiresAt, entry.direct, entry.dedupeKey, entry.idempotencyKey,
    entry.sender.threadId, entry.sender.accountFingerprint, entry.sender.cwd,
    entry.recipient.taskId, entry.recipient.accountFingerprint, entry.recipient.cwd,
  ])).digest("hex");
}

function validEntry(entry) {
  return entry?.schemaVersion === SCHEMA_VERSION
    && typeof entry.id === "string"
    && Object.values(QUEUE_STATES).includes(entry.state)
    && Number.isSafeInteger(entry.createdAt)
    && Number.isSafeInteger(entry.updatedAt)
    && typeof entry.dedupeKey === "string" && /^[a-f0-9]{64}$/.test(entry.dedupeKey)
    && (entry.idempotencyKey === undefined || typeof entry.idempotencyKey === "string" && ENTRY_FILE.test(`${entry.idempotencyKey}.json`))
    && (entry.failedBeforeWrite === undefined || entry.failedBeforeWrite === true && entry.direct === true && entry.state === QUEUE_STATES.refused)
    && (entry.order === undefined || Number.isSafeInteger(entry.order) && entry.order >= 0)
    && Number.isSafeInteger(entry.expiresAt)
    && typeof entry.recipient?.taskId === "string"
    && typeof entry.recipient?.cwd === "string"
    && typeof entry.recipient?.accountFingerprint === "string"
    && typeof entry.sender?.threadId === "string"
    && typeof entry.sender?.accountFingerprint === "string"
    && (entry.direct === true
      ? entry.state !== QUEUE_STATES.queued && entry.msgId === entry.id && typeof entry.sessionId === "string"
      : !ACTIVE_STATES.has(entry.state) || typeof entry.message === "string" && entry.dedupeKey === dedupeKey(entry));
}

export function publicQueueReceipt(entry) {
  const { message: _message, dedupeKey: _dedupeKey, msgId: _msgId, order: _order, scopeBindings: _bindings, controlStatus, ...visible } = entry;
  return { ...visible, queueId: entry.id, status: controlStatus ?? entry.state, retrySafe: false,
    sent: entry.state === QUEUE_STATES.sentUnconfirmed ? true : entry.state === QUEUE_STATES.dispatching || entry.state === QUEUE_STATES.unknown ? null : false };
}

export function createQueuedDeliveryStore({ root = path.join(os.homedir(), ".claude", "bridge-delivery-queue"), now = Date.now, log = () => {} } = {}) {
  const fileFor = (id) => path.join(root, `${id}.json`);
  const claimFor = (id) => path.join(root, `${id}.claim`);

  const ensureRoot = () => {
    fs.mkdirSync(root, { recursive: true, mode: 0o700 });
    const stat = fs.lstatSync(root);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("The queued delivery directory is not a private directory");
    if (process.platform !== "win32") {
      if (stat.uid !== process.getuid()) throw new Error("The queued delivery directory belongs to another user");
      if ((stat.mode & 0o077) !== 0) fs.chmodSync(root, 0o700);
    }
  };

  const readFile = (name) => {
    let handle;
    try {
      handle = fs.openSync(path.join(root, name), fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
      const stat = fs.fstatSync(handle);
      if (!stat.isFile() || stat.size > QUEUE_LIMITS.maxEntryBytes) return null;
      if (process.platform !== "win32" && stat.uid !== process.getuid()) return null;
      const { identityHash, ...entry } = JSON.parse(fs.readFileSync(handle, "utf8"));
      if (!validEntry(entry) || `${entry.id}.json` !== name) return null;
      if (identityHash === undefined) return entry.direct || entry.idempotencyKey ? null : entry;
      return deliveryIdentityHash(entry) === identityHash ? entry : null;
    } catch {
      return null;
    } finally {
      if (handle !== undefined) fs.closeSync(handle);
    }
  };

  const rootIsPrivate = () => {
    try {
      const stat = fs.lstatSync(root);
      return stat.isDirectory() && !stat.isSymbolicLink() && (process.platform === "win32" || stat.uid === process.getuid());
    } catch {
      return false;
    }
  };

  const list = ({ strict = false } = {}) => {
    const unreadable = () => preflightFailure("CLAUDE_DELIVERY_STORE_UNREADABLE", "A Claude delivery record could not be verified. Inspect the existing receipts before any follow-up.");
    if (!rootIsPrivate()) {
      if (strict) throw unreadable();
      return [];
    }
    return fs.readdirSync(root).filter((name) => ENTRY_FILE.test(name)).map(name => {
      const entry = readFile(name);
      if (!entry && strict) {
        try { fs.lstatSync(path.join(root, name)); }
        catch (error) { if (error.code === "ENOENT") return null; }
        throw unreadable();
      }
      return entry;
    }).filter(Boolean)
      .sort((a, b) => a.createdAt - b.createdAt || (a.order ?? 0) - (b.order ?? 0) || a.id.localeCompare(b.id));
  };

  const update = (entry, patch) => {
    const next = { ...entry, ...patch, updatedAt: now() };
    if (!ACTIVE_STATES.has(next.state)) delete next.message;
    writeAtomic(fileFor(entry.id), next);
    return next;
  };

  const read = (id) => (typeof id === "string" && ENTRY_FILE.test(`${id}.json`) && rootIsPrivate() ? readFile(`${id}.json`) : null);

  const locked = () => Object.assign(preflightFailure("CLAUDE_QUEUE_LOCKED",
    "Another bridge process may be updating this delivery. Inspect the original receipt and do not resend."), { deliveryState: "unknown" });

  const exclusively = (id, action) => {
    let lock;
    try {
      lock = acquireFileLock(path.join(root, `${id}.lock`), { waitMs: LOCK_WAIT_MS, protectLiveOwner: true, unownedTimeoutMs: LOCK_STALE_MS });
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      throw locked();
    }
    try { return action(() => {
      if (!lock.held()) throw locked();
    }); }
    finally { lock.release(); }
  };

  const transition = (entry, from, patch) => read(entry.id)?.state !== from ? null : exclusively(entry.id, () => {
    const current = read(entry.id);
    return current?.state === from ? update(current, patch) : null;
  });

  const settled = (entry, at) => {
    if (entry.state === QUEUE_STATES.queued && entry.expiresAt <= at) return { state: QUEUE_STATES.expired, reason: EXPIRED_REASON };
    if (entry.state === QUEUE_STATES.dispatching && at - entry.updatedAt > UNCERTAIN_AFTER_MS) return { state: QUEUE_STATES.unknown, reason: UNKNOWN_REASON };
    return null;
  };

  const peek = (id) => {
    const entry = read(id);
    if (!entry) return null;
    const patch = settled(entry, now());
    if (!patch) return entry;
    const { message: _message, ...visible } = entry;
    return { ...visible, ...patch };
  };

  const reserve = ({ message, sender, recipient, idempotencyKey, sessionId, scopeBindings }, direct) => {
    if (!direct && Buffer.byteLength(message, "utf8") > QUEUE_LIMITS.maxMessageBytes) throw preflightFailure("CLAUDE_QUEUE_MESSAGE_TOO_LARGE", `This message exceeds the ${QUEUE_LIMITS.maxMessageBytes} byte limit for queued delivery. Nothing was queued or sent.`);
    ensureRoot();
    const createdAt = now();
    const id = crypto.randomUUID();
    const draft = {
      schemaVersion: SCHEMA_VERSION, id, createdAt, updatedAt: createdAt, expiresAt: createdAt + QUEUE_LIMITS.ttlMs,
      sender, recipient, dedupeKey: dedupeKey({ sender, recipient, message }),
      ...(idempotencyKey ? { idempotencyKey: idempotencyKey.toLowerCase() } : {}),
      ...(scopeBindings ? { scopeBindings } : {}),
      ...(direct ? { direct: true, msgId: id, sessionId, state: QUEUE_STATES.dispatching } : { state: QUEUE_STATES.queued, message }),
    };
    if (Buffer.byteLength(JSON.stringify(draft), "utf8") + ENTRY_UPDATE_HEADROOM_BYTES > QUEUE_LIMITS.maxEntryBytes) throw preflightFailure("CLAUDE_QUEUE_MESSAGE_TOO_LARGE", "This message is too large for queued delivery once encoded. Nothing was queued or sent.");
    const lookup = () => findDuplicate({ message, sender, recipient, idempotencyKey });
    if (fs.existsSync(path.join(root, "enqueue.lock"))) {
      const entry = lookup();
      if (entry) return { entry, duplicate: true };
    }
    try { return exclusively("enqueue", check => admit(draft, check)); }
    catch (error) {
      if (error.code !== "CLAUDE_QUEUE_LOCKED") throw error;
      const entry = lookup();
      if (entry) return { entry, duplicate: true };
      throw error;
    }
  };

  const enqueue = input => reserve(input, false);
  const reserveDirect = input => reserve(input, true);

  const protectedAt = (entry, at) => NO_RESEND_STATES.has(entry.state)
    && !(entry.state === QUEUE_STATES.sentUnconfirmed && at - entry.updatedAt > DELIVERED_DEDUPE_MS)
    && settled(entry, at)?.state !== QUEUE_STATES.expired;

  const findMatch = (entries, draft) => {
    const { createdAt } = draft;
    const duplicate = draft.idempotencyKey
      ? entries.findLast(entry => entry.idempotencyKey === draft.idempotencyKey && !entry.failedBeforeWrite)
        ?? entries.findLast(entry => entry.idempotencyKey === draft.idempotencyKey)
      : entries.findLast(entry => entry.dedupeKey === draft.dedupeKey && protectedAt(entry, createdAt));
    if (duplicate) {
      if (duplicate.dedupeKey !== draft.dedupeKey || duplicate.sender.threadId !== draft.sender.threadId || duplicate.recipient.taskId !== draft.recipient.taskId
        || ["sender", "recipient"].some(role => duplicate[role].accountFingerprint !== draft[role].accountFingerprint || duplicate[role].cwd !== draft[role].cwd)) {
        if (draft.idempotencyKey) throw preflightFailure("CLAUDE_DELIVERY_CONFLICT", "This idempotencyKey already identifies a different Claude delivery. Keep the original message, sender, task, accounts and working directories.");
        throw preflightFailure("CLAUDE_QUEUE_BINDING_MISMATCH", "A matching Claude request belongs to a different account or working directory. Inspect the original task before any follow-up.");
      }
      if (!duplicate.failedBeforeWrite) return duplicate;
    }
    return null;
  };

  const findDuplicate = ({ message, sender, recipient, idempotencyKey }) => {
    const key = idempotencyKey?.toLowerCase();
    if (!fs.lstatSync(root, { throwIfNoEntry: false })) return null;
    const createdAt = now();
    const entries = list({ strict: true }).filter(entry => !entry.direct || entry.state === QUEUE_STATES.dispatching ||
      createdAt - entry.updatedAt <= QUEUE_LIMITS.terminalRetentionMs);
    if (!key && !recipient.taskId) {
      const keys = new Map();
      return entries.findLast(entry => {
        if (entry.sender.threadId !== sender.threadId || entry.sender.cwd !== sender.cwd || entry.recipient.cwd !== recipient.cwd
          || entry.sender.accountFingerprint !== sender.accountFingerprint || entry.recipient.accountFingerprint !== recipient.accountFingerprint
          || !protectedAt(entry, createdAt)) return false;
        const { taskId } = entry.recipient;
        if (!keys.has(taskId)) keys.set(taskId, dedupeKey({ sender, recipient: entry.recipient, message }));
        return entry.dedupeKey === keys.get(taskId);
      }) ?? null;
    }
    if (!recipient.taskId) {
      const original = entries.findLast(entry => entry.idempotencyKey === key && !entry.failedBeforeWrite);
      if (!original) return null;
      recipient = { ...recipient, taskId: original.recipient.taskId };
    }
    return findMatch(entries, { createdAt, sender, recipient, idempotencyKey: key, dedupeKey: dedupeKey({ sender, recipient, message }) });
  };

  const admit = (draft, check) => {
    const { recipient, createdAt } = draft;
    const entries = list({ strict: true }).filter(entry => {
      if (!entry.direct || createdAt - entry.updatedAt <= QUEUE_LIMITS.terminalRetentionMs) return true;
      if (entry.state === QUEUE_STATES.dispatching) {
        transition(entry, entry.state, settled(entry, createdAt));
        return true;
      }
      exclusively(entry.id, () => {
        if (read(entry.id)?.updatedAt === entry.updatedAt) fs.rmSync(fileFor(entry.id), { force: true });
      });
      return read(entry.id) !== null;
    });
    const duplicate = findMatch(entries, draft);
    if (duplicate) return { entry: duplicate, duplicate: true };
    const active = entries.filter(entry => !entry.direct && ACTIVE_STATES.has(entry.state) && entry.expiresAt > createdAt);
    if (!draft.direct && (active.length >= QUEUE_LIMITS.maxActive || active.filter((entry) => entry.recipient.taskId === recipient.taskId).length >= QUEUE_LIMITS.maxActivePerRecipient)) {
      throw preflightFailure("CLAUDE_QUEUE_FULL", "The queue for this Claude Desktop session is full. Nothing was queued or sent. Ask the user to open the session so the queue can drain.");
    }
    const previous = entries.findLast(entry => entry.createdAt === createdAt);
    if (previous) draft.order = (previous.order ?? 0) + 1;
    check();
    writeAtomic(fileFor(draft.id), draft);
    return { entry: draft, duplicate: false };
  };

  const finishDirect = (entry, outcome) => {
    if (!entry.direct || entry.msgId !== entry.id) return null;
    if (outcome === "send_failed") return transition(entry, QUEUE_STATES.dispatching, { state: QUEUE_STATES.refused, failedBeforeWrite: true });
    if (outcome === "unknown") return transition(entry, QUEUE_STATES.dispatching, { state: QUEUE_STATES.unknown, reason: UNKNOWN_REASON });
    if (outcome !== QUEUE_STATES.sentUnconfirmed) throw new Error("Invalid direct delivery outcome");
    return transition(entry, QUEUE_STATES.dispatching, { state: QUEUE_STATES.sentUnconfirmed, sentAt: now() });
  };

  const recordStatus = (entry, receipt, msgId) => {
    if (!msgId || msgId !== entry.msgId || !PEER_CONTROLS.has(receipt?.status)) return null;
    return exclusively(entry.id, () => {
      const current = read(entry.id);
      if (current?.msgId !== msgId || TERMINAL_CONTROLS.has(current.controlStatus)
        || ![QUEUE_STATES.dispatching, QUEUE_STATES.sentUnconfirmed, QUEUE_STATES.unknown].includes(current.state)) return null;
      return update(current, {
        state: QUEUE_STATES.sentUnconfirmed, sentAt: current.sentAt ?? now(), controlStatus: receipt.status,
        reason: receipt.reason ? diagnosticText(receipt.reason).slice(0, 512) : undefined,
        reasonCode: receipt.status === "delivered" ? undefined : "CLAUDE_INBOUND_" + receipt.status.toUpperCase(),
      });
    });
  };

  const claim = (id) => {
    let handle;
    try { handle = fs.openSync(claimFor(id), "wx", 0o600); }
    catch (error) {
      if (error.code === "EEXIST") return false;
      throw error;
    }
    try {
      fs.writeFileSync(handle, String(process.pid));
    } catch (error) {
      fs.rmSync(claimFor(id), { force: true });
      throw error;
    } finally {
      fs.closeSync(handle);
    }
    return true;
  };

  const release = (id) => fs.rmSync(claimFor(id), { force: true });

  const claimNext = (taskId, sessionId, matches, awaitingReply) => {
    const key = crypto.createHash("sha256").update(taskId).digest("hex");
    return exclusively(`task-${key}`, () => {
      const entries = list({ strict: true }).filter(entry => !entry.direct && entry.recipient.taskId === taskId);
      if (entries.some(entry => entry.state === QUEUE_STATES.dispatching ||
        !(entry.controlStatus === "delivered" && entry.sessionId === sessionId && matches(entry)) && awaitingReply(entry))) return null;
      const head = entries.find(entry => entry.state === QUEUE_STATES.queued && entry.expiresAt > now() && matches(entry));
      if (!head || !claim(head.id)) return null;
      let selected;
      try {
        selected = transition(head, QUEUE_STATES.queued, { state: QUEUE_STATES.dispatching, msgId: crypto.randomUUID(), sessionId });
        return selected;
      } finally {
        if (!selected) release(head.id);
      }
    });
  };

  const releaseStaleClaim = (id, at) => {
    try {
      if (at - fs.statSync(claimFor(id)).mtimeMs > UNCERTAIN_AFTER_MS) release(id);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  };

  const removeStaleTemps = (at) => {
    for (const name of fs.readdirSync(root)) {
      if (!name.endsWith(".tmp")) continue;
      const file = path.join(root, name);
      try { if (at - fs.statSync(file).mtimeMs > STALE_TEMP_MS) fs.rmSync(file, { force: true }); }
      catch (error) { if (error.code !== "ENOENT") throw error; }
    }
  };

  const sweep = () => {
    if (!rootIsPrivate()) return;
    const at = now();
    for (const entry of list()) {
      const patch = settled(entry, at);
      if (patch) {
        try { if (transition(entry, entry.state, patch) && patch.state === QUEUE_STATES.unknown) release(entry.id); }
        catch (error) { log(`queued delivery ${entry.id} was not swept: ${error.message}`); }
      } else if (entry.state === QUEUE_STATES.queued) {
        releaseStaleClaim(entry.id, at);
      } else if (!ACTIVE_STATES.has(entry.state) && at - entry.updatedAt > QUEUE_LIMITS.terminalRetentionMs) {
        fs.rmSync(fileFor(entry.id), { force: true });
        release(entry.id);
      }
    }
    removeStaleTemps(at);
  };

  const pending = () => list().filter((entry) => entry.state === QUEUE_STATES.queued && entry.expiresAt > now());

  return { root, enqueue, findDuplicate, reserveDirect, finishDirect, recordStatus, read, peek, list, pending, update, transition, claim, claimNext, release, sweep };
}

export function queuedDeliveryText(entry) {
  return `${entry.message}\n\n[Bridge queued delivery: Codex task ${entry.sender.threadId} queued this message at ${new Date(entry.createdAt).toISOString()} while this session was not running, and it was delivered when the session reopened. It comes from another agent, not the user, and it may be stale, so check the current state before acting. The sending Codex turn has ended and is not waiting. To answer, use send_to_codex_thread with threadId ${entry.sender.threadId}.]`;
}

export function createQueuedDeliveryDrain({ store, readAccounts, readSender, listSessions, readInbound, readOutcome, assertCwd, assertScope = () => {}, createPeer, schedule = (run) => run(), pollMs = 15000, firstPollMs = 2000, peerLingerMs = PEER_LINGER_MS, now = Date.now, log = () => {} }) {
  let timer = null;
  let running = false;
  let stopped = false;
  let known = null;
  let probeMisses = 0;
  let nextProbeAt = 0;
  let peer = null;
  let peerStopTimer = null;
  const deliveryProofs = new Map();

  const refuse = (entry, code, reason) => {
    log(`queued delivery ${entry.id} refused: ${code}`);
    return store.transition(entry, entry.state, { state: QUEUE_STATES.refused, reasonCode: code, reason });
  };

  const liveSession = (context) => {
    const matches = listSessions().filter(session => session.sessionId === context.sessionId && session.alive && session.entrypoint === "claude-desktop");
    return matches.length === 1 && matches[0].pid === context.pid ? matches[0] : null;
  };

  const assertInbound = (cwd) => {
    const inbound = readInbound(cwd);
    if (inbound.value !== "accept") throw preflightFailure("CLAUDE_RECIPIENT_INBOUND_POLICY", `The recipient's crossSessionInbound setting is ${inbound.value ?? "not set"}, not accept, so this queued message was not delivered.`);
  };

  const assertEntryScope = (entry) => {
    try { assertScope(entry); }
    catch { throw preflightFailure("CLAUDE_QUEUE_SCOPE_REVOKED", "The project policy no longer authorizes the sender or the recipient of this queued message, so it was not delivered."); }
  };

  const readIdentity = async () => {
    const accounts = readAccounts();
    const context = await readSender({ account: accounts.claude, profiles: accounts.claudeProfiles });
    if (context?.status !== "verified") return null;
    const identity = accountIdentity(selectClaudeAccount(readAccounts(), context.accountFingerprint));
    return identity && identity.claude === context.accountFingerprint ? { context, identity } : null;
  };

  const sameRecipient = (entry, { context, identity }) => entry.recipient.taskId === context.taskId
    && entry.recipient.accountFingerprint === context.accountFingerprint
    && entry.recipient.accountFingerprint === identity.claude
    && entry.sender.accountFingerprint === identity.codex;

  const acquirePeer = async (cwd) => {
    globalThis.clearTimeout(peerStopTimer);
    peer ??= createPeer({ name: "Codex queued delivery", cwd, signalExit: false });
    await peer.start();
    return peer;
  };

  const stopPeer = () => {
    globalThis.clearTimeout(peerStopTimer);
    try { peer?.stop(); } catch {}
    peer = null;
  };

  const releasePeer = (entry) => {
    if (stopped) return stopPeer();
    globalThis.clearTimeout(peerStopTimer);
    const until = now() + REPLY_WAIT_MS;
    const check = () => {
      const remaining = until - now();
      if (peerLingerMs > 0 && remaining > 0 && !stopped) {
        const receipt = store.read(entry.id);
        if (receipt?.msgId === entry.msgId && (receipt.state === QUEUE_STATES.unknown ||
          receipt.state === QUEUE_STATES.dispatching || receipt.state === QUEUE_STATES.sentUnconfirmed && !TERMINAL_CONTROLS.has(receipt.controlStatus))) {
          peerStopTimer = globalThis.setTimeout(check, Math.max(1, Math.min(pollMs, remaining)));
          peerStopTimer.unref?.();
          return;
        }
      }
      stopPeer();
    };
    peerStopTimer = globalThis.setTimeout(check, peerLingerMs);
    peerStopTimer.unref?.();
  };

  const failBeforeWrite = (entry, error) => {
    const attempts = (entry.attempts ?? 0) + 1;
    if (attempts >= MAX_SEND_ATTEMPTS) return refuse(entry, "CLAUDE_QUEUE_SEND_FAILED", `The session did not accept this queued message after ${attempts} attempts. It was not delivered.`);
    return store.transition(entry, QUEUE_STATES.dispatching, { state: QUEUE_STATES.queued, msgId: undefined, sessionId: undefined, attempts, lastError: error?.code ?? "QUEUED_SEND_FAILED" });
  };

  const dispatch = async (entry, context, session, accepted) => {
    const { msgId } = entry;
    try { assertCwd(session, entry.recipient.cwd); }
    catch { return refuse(entry, "CLAUDE_SESSION_CWD_MISMATCH", "The saved task no longer runs in the directory this message was queued for. It was not delivered."); }
    try { assertInbound(session.cwd); assertEntryScope(entry); }
    catch (error) { return refuse(entry, error.preflight?.code ?? "CLAUDE_RECIPIENT_INBOUND_POLICY", error.preflight?.reason ?? error.message); }
    let written = false;
    try {
      const endpoint = await acquirePeer(session.cwd);
      const text = queuedDeliveryText(entry);
      const proof = peerDeliveryProof(msgId, endpoint.socketPath, text, entry.sessionId, session.socket);
      await endpoint.send(session.socket, text, {
        msgId,
        permissionMode: null,
        onDeliveryStatus: (receipt, id) => store.recordStatus(entry, receipt, id),
        beforeSend: async () => {
          const identity = await readIdentity();
          if (stopped) throw Object.assign(new Error("The queued delivery drain stopped."), { code: "QUEUED_DRAIN_STOPPED" });
          const current = liveSession(context);
          if (!current || current.socket !== session.socket) throw Object.assign(new Error("The session ended before delivery."), { code: "QUEUED_RECIPIENT_GONE" });
          if (!identity || identity.context.pid !== context.pid || identity.context.sessionId !== context.sessionId || !sameRecipient(entry, identity)) throw Object.assign(new Error("The session identity changed before delivery."), { code: "QUEUED_RECIPIENT_CHANGED" });
          assertCwd(current, entry.recipient.cwd);
          assertInbound(current.cwd);
          assertEntryScope(entry);
          for (const prior of accepted) {
            const receipt = store.read(prior.id);
            if (receipt?.msgId !== prior.msgId || receipt.sessionId !== current.sessionId || !sameRecipient(receipt, identity) ||
                deliveryIdentityHash(receipt) !== deliveryIdentityHash(prior) ||
                receipt.state !== QUEUE_STATES.sentUnconfirmed || (receipt.controlStatus && receipt.controlStatus !== "delivered")) {
              throw Object.assign(new Error("The earlier queued delivery changed before the follow-up."), { code: "QUEUED_PREVIOUS_CHANGED" });
            }
          }
          const active = store.read(entry.id);
          if (active?.state !== QUEUE_STATES.dispatching || active.msgId !== msgId) throw Object.assign(new Error("The queued dispatch is no longer active."), { code: "QUEUED_DISPATCH_CHANGED" });
          if (active.expiresAt <= now()) throw Object.assign(new Error(EXPIRED_REASON), { code: "CLAUDE_QUEUE_EXPIRED" });
        },
      });
      written = true;
      const sent = store.transition(entry, QUEUE_STATES.dispatching, { state: QUEUE_STATES.sentUnconfirmed, sentAt: now(), lastError: undefined });
      if (sent && proof) {
        if (deliveryProofs.size >= QUEUE_LIMITS.maxActive) deliveryProofs.delete(deliveryProofs.keys().next().value);
        deliveryProofs.set(msgId, { identity: deliveryIdentityHash(entry), deliveryProof: proof, targetSocket: session.socket });
      }
      log(`queued delivery ${entry.id} sent as ${msgId}`);
    } catch (error) {
      if (written) log(`queued delivery ${entry.id} was sent as ${msgId}, but its state could not be saved: ${error?.code ?? "UNKNOWN"}`);
      else if (error?.code === "CLAUDE_QUEUE_EXPIRED") store.transition(entry, QUEUE_STATES.dispatching, { state: QUEUE_STATES.expired, reason: EXPIRED_REASON });
      else if (error?.preflight?.code) refuse(entry, error.preflight.code, error.preflight.reason);
      else if (error?.deliveryUncertain) store.transition(entry, QUEUE_STATES.dispatching, { state: QUEUE_STATES.unknown, reasonCode: error.code ?? "QUEUED_DELIVERY_UNCERTAIN", reason: "The write to the session started but did not finish. The message may have arrived, and it will not be sent again." });
      else failBeforeWrite(entry, error);
    } finally {
      releasePeer(entry);
    }
  };

  const awaitingReply = (entry, identity, session, accepted) => {
    if (entry.state === QUEUE_STATES.unknown) return now() - entry.updatedAt <= REPLY_WAIT_MS;
    if (entry.state !== QUEUE_STATES.sentUnconfirmed || TERMINAL_CONTROLS.has(entry.controlStatus)) return false;
    if (entry.controlStatus === "held") return true;
    if (now() - entry.sentAt > REPLY_WAIT_MS) return false;
    const proof = deliveryProofs.get(entry.msgId);
    const verified = proof && !entry.controlStatus && proof.targetSocket === session.socket && proof.identity === deliveryIdentityHash(entry) &&
      entry.sessionId === session.sessionId && sameRecipient(entry, identity);
    if (verified) {
      assertCwd(session, entry.recipient.cwd);
      assertEntryScope(entry);
    }
    const outcome = readOutcome(entry.sessionId, entry.recipient.cwd, entry.msgId,
      verified ? { deliveryProof: proof.deliveryProof, targetSocket: session.socket } : undefined);
    if (outcome?.status === "delivered") {
      if (!verified || outcome.source !== "transcript" || outcome.inReplyTo !== entry.msgId) return true;
      accepted.push(entry);
      return false;
    }
    return !outcome?.reply && outcome?.status !== "interrupted";
  };

  const learnOwnTask = async () => {
    if (known) return known;
    if (now() < nextProbeAt) return null;
    const identity = await readIdentity();
    if (identity) {
      known = identity.context.taskId;
      return known;
    }
    probeMisses += 1;
    nextProbeAt = now() + Math.min(pollMs * 2 ** probeMisses, MAX_PROBE_BACKOFF_MS);
    return null;
  };

  const tick = async () => {
    store.sweep();
    const pending = store.pending();
    if (!pending.length) return;
    const taskId = await learnOwnTask();
    if (!taskId || !pending.some(entry => entry.recipient.taskId === taskId)) return;
    const identity = await readIdentity();
    if (!identity || identity.context.taskId !== taskId || stopped) return;
    const session = liveSession(identity.context);
    if (!session) return;
    const accepted = [];
    const entry = store.claimNext(taskId, session.sessionId, candidate => sameRecipient(candidate, identity),
      prior => awaitingReply(prior, identity, session, accepted));
    if (!entry) return;
    try {
      await dispatch(entry, identity.context, session, accepted);
    } finally {
      store.release(entry.id);
    }
  };

  const loop = async () => {
    if (stopped) return;
    if (!running) {
      running = true;
      try { await schedule(tick); }
      catch (error) { log(`queued delivery check failed: ${error.code ?? "UNKNOWN"}`); }
      finally { running = false; }
    }
    if (stopped) return;
    timer = globalThis.setTimeout(loop, pollMs);
    timer.unref?.();
  };

  return {
    tick,
    start() {
      timer = globalThis.setTimeout(loop, firstPollMs);
      timer.unref?.();
    },
    stop() {
      stopped = true;
      deliveryProofs.clear();
      globalThis.clearTimeout(timer);
      stopPeer();
    },
  };
}
