import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { BACKGROUND_AGENTS, privateRelayDirectory, relayFailure, RELAY_UUID } from "./background-relay-config.mjs";
import { assertPrivateRelayFile } from "./background-relay-storage.mjs";

export const fail = (code, message) => relayFailure("FLEET_SESSION_" + code, message);

export function unconfirmedDelivery(cause) {
  const reason = String(cause?.preflight?.reason ?? cause?.message ?? "").replace(/\b(?:No message|Nothing) was sent(?:[.;]|$)/gi, "").trim();
  return Object.assign(relayFailure(cause?.code ?? "FLEET_SESSION_UNCONFIRMED", reason || "The remote delivery could not be confirmed", "unknown", "delivery"), { cause });
}

export const hash = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");
export const validName = id => typeof id === "string" && /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(id);
export const validDigest = value => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
export const sameRequestId = (actual, expected) => typeof actual === "string" && typeof expected === "string" && actual.toLowerCase() === expected.toLowerCase();
export const canReceiveFollowup = status => status === "idle" || status === "running";
export const validText = (value, max) => typeof value === "string" && value.length > 0 && value.length <= max && !/[\0\r\n]/.test(value);
export const terminal = status => status === "completed" || status === "failed";
export const settled = row => terminal(row.state) || row.state === "uncertain" && row.result?.final === true;
export const RESEND_MS = 60 * 60 * 1000;

export function senderIdentity(sender) {
  if (!BACKGROUND_AGENTS.includes(sender?.agent) || !RELAY_UUID.test(sender.id || "") || !validDigest(sender.account)
    || !["prompting", "bypass"].includes(sender.mode) || !/^[A-Za-z0-9_.-]{1,255}$/.test(sender.host || "")
    || !validText(sender.cwd, 4096) || !(path.win32.isAbsolute(sender.cwd) || path.posix.isAbsolute(sender.cwd))) {
    throw fail("SENDER", "The calling AI session must have a verified identity, project and permission mode");
  }
  return { agent: sender.agent, id: sender.id, host: sender.host, account: sender.account, cwd: sender.cwd, mode: sender.mode };
}

export function targetIdentity(target) {
  if (!BACKGROUND_AGENTS.includes(target?.agent) || !RELAY_UUID.test(target.id || "") || !validDigest(target.accountFingerprint)
    || !validText(target.taskId, 512) || target.scopeFingerprint !== undefined && !validDigest(target.scopeFingerprint)) throw fail("TARGET", "The native destination identity is incomplete");
  return { agent: target.agent, id: target.id, accountFingerprint: target.accountFingerprint, taskId: target.taskId,
    ...(target.scopeFingerprint ? { scopeFingerprint: target.scopeFingerprint } : {}) };
}

export const CREATE_CAPABILITY = "create-session-v1";
export const CREATABLE_AGENTS = Object.freeze(["codex"]);
const CREATOR_STALE_MS = 45000;
const CREATOR_ATTEMPTS = 3;
const RETAINED_RECEIPTS = 1000;
const UNREADABLE_RELEASE_MS = 120000;
const MAX_RECEIPT_BYTES = 1024 * 1024;
export const MAX_PROMPT_BYTES = 65536;
export const MAX_FLEET_PROMPT_CHARS = 30000;

export function fleetHandoffHeader(sender, requestId) {
  return "[From " + sender.agent + " on " + sender.host + " · session " + sender.id + " · request " + requestId + "]\n\n";
}

export const targetSlot = (_cwd, target) => {
  const { agent, id, accountFingerprint, taskId } = targetIdentity(target);
  return JSON.stringify([agent, id.toLowerCase(), accountFingerprint, taskId]);
};

const nativeSlot = "json_array(json_extract(route,'$.target.agent'),lower(json_extract(route,'$.target.id')),json_extract(route,'$.target.accountFingerprint'),json_extract(route,'$.target.taskId'))";
const occupied = "destination IS NOT NULL AND state NOT IN ('completed','failed') AND closedAt IS NULL";
const blockingDelivery = `SELECT 1 FROM active_slots s JOIN deliveries d ON d.id=s.id WHERE s.slot=?
  AND (d.state!='running' OR json_extract(d.result,'$.confirmed.owner') IS NOT ?
    OR length(json_extract(d.result,'$.confirmed.digest')) IS NOT 64 OR json_extract(d.result,'$.confirmed.digest') IS ?)`;

function withoutPrompt(result) {
  if (result?.adapterReceipt?.prompt === undefined) return result;
  const { prompt, ...adapterReceipt } = result.adapterReceipt;
  return { ...result, adapterReceipt };
}

function encodeReceipt(result) {
  const data = JSON.stringify(result);
  if (Buffer.byteLength(data) <= MAX_RECEIPT_BYTES) return data;
  if (typeof result.output === "string") {
    const suffix = "\n[Reply truncated to fit the receipt]";
    const remaining = MAX_RECEIPT_BYTES - Buffer.byteLength(JSON.stringify({ ...result, output: suffix }));
    if (remaining >= 0) {
      let lower = 0, upper = result.output.length;
      while (lower < upper) {
        const middle = Math.ceil((lower + upper) / 2);
        if (Buffer.byteLength(JSON.stringify(result.output.slice(0, middle))) - 2 <= remaining) lower = middle;
        else upper = middle - 1;
      }
      const prefix = result.output.slice(0, lower).replace(/[\ud800-\udbff]$/, "");
      return JSON.stringify({ ...result, output: prefix + suffix });
    }
  }
  throw fail("RECEIPT", "The session receipt exceeds its size limit");
}

export function creationRequest(create) {
  const previous = create?.previous;
  if (!CREATABLE_AGENTS.includes(create?.agent) || previous !== undefined && (!RELAY_UUID.test(previous?.id ?? "")
    || typeof previous.title !== "string" || previous.title.length > 256 || /[\u0000-\u001f\u007f]/.test(previous.title))) throw fail("INPUT", "New sessions can be created directly only in Codex Desktop");
  return { agent: create.agent, ...(previous ? { previous: { id: previous.id, title: previous.title } } : {}) };
}

export function publicResult(requestId, target, host, result) {
  if (!["running", "completed", "failed", "uncertain"].includes(result?.status)
    || result.output !== undefined && (typeof result.output !== "string" || Buffer.byteLength(result.output) > 256 * 1024)) {
    throw fail("RECEIPT", "The destination returned an invalid session result");
  }
  return { requestId, host, target: { agent: target.agent, id: target.id }, status: result.status,
    ...(result.status === "uncertain" && result.final === true ? { final: true } : {}),
    ...(result.status === "uncertain" && result.resumeRequired === true && !result.final ? { resumeRequired: true } : {}),
    ...(result.status === "completed" && target.agent === "claude" && result.replyAbsorbed === true ? { replyAbsorbed: true } : {}),
    ...(result.status === "completed" && target.agent === "codex" && result.responseScope === "same_turn_final" ? { responseScope: result.responseScope } : {}),
    ...(result.output === undefined ? {} : { output: result.output }) };
}

export class SessionReceipts {
  constructor(role, directory = path.join(os.userInfo().homedir, ".config", "GptClaudeBridge", "agent-relay", "session-deliveries")) {
    const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
    this.role = role;
    privateRelayDirectory(directory);
    const file = path.join(directory, role === "source" ? "outbox.db" : "inbox.db");
    try { fs.closeSync(fs.openSync(file, "wx", 0o600)); } catch (error) { if (error.code !== "EEXIST") throw error; }
    assertPrivateRelayFile(file);
    this.db = new DatabaseSync(file);
    try {
      this.db.exec("PRAGMA busy_timeout=5000; CREATE TABLE IF NOT EXISTS deliveries (id TEXT PRIMARY KEY, owner TEXT NOT NULL, digest TEXT NOT NULL, route TEXT NOT NULL, destination TEXT, state TEXT NOT NULL, result TEXT, closedAt INTEGER); CREATE UNIQUE INDEX IF NOT EXISTS occupied ON deliveries(destination) WHERE state NOT IN ('completed','failed');");
      const needsUpgrade = () => !this.db.prepare("SELECT 1 FROM pragma_table_info('deliveries') WHERE name='closedAt'").get();
      if (needsUpgrade()) {
        this.db.exec("BEGIN IMMEDIATE");
        if (needsUpgrade()) {
          this.db.exec("ALTER TABLE deliveries ADD COLUMN closedAt INTEGER");
          this.db.prepare("UPDATE deliveries SET closedAt=?,destination=NULL WHERE state IN ('completed','failed') OR (state='uncertain' AND json_extract(result,'$.final')=1)").run(Date.now());
        }
        this.db.exec("COMMIT");
      }
      this.db.exec(`CREATE INDEX IF NOT EXISTS request_ids ON deliveries(id COLLATE NOCASE);
        CREATE INDEX IF NOT EXISTS finished ON deliveries(closedAt) WHERE closedAt IS NOT NULL;
        CREATE TABLE IF NOT EXISTS retired (id TEXT PRIMARY KEY COLLATE NOCASE) WITHOUT ROWID;
        CREATE TRIGGER IF NOT EXISTS retire_receipt AFTER DELETE ON deliveries WHEN OLD.closedAt IS NOT NULL BEGIN
          INSERT OR IGNORE INTO retired VALUES (OLD.id);
        END;`);
      if (role !== "source") this.db.exec(`CREATE TABLE IF NOT EXISTS recovery (id TEXT PRIMARY KEY, checked INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS creators (id TEXT PRIMARY KEY, token TEXT, beat INTEGER NOT NULL, attempts INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS unreadable (id TEXT PRIMARY KEY, since INTEGER NOT NULL);
        CREATE TRIGGER IF NOT EXISTS clear_receipt AFTER DELETE ON deliveries BEGIN
          DELETE FROM recovery WHERE id=OLD.id;
          DELETE FROM creators WHERE id=OLD.id;
          DELETE FROM unreadable WHERE id=OLD.id;
        END;
        CREATE INDEX IF NOT EXISTS native_slots ON deliveries(${nativeSlot}) WHERE ${occupied};
        CREATE VIEW IF NOT EXISTS active_slots AS SELECT id,owner,${nativeSlot} AS slot FROM deliveries WHERE ${occupied};`);
    } catch (error) {
      this.db.close();
      throw error;
    }
  }
  lookup(id, keyOnly = false) {
    if (typeof id !== "string") return null;
    const rows = this.db.prepare(`SELECT ${keyOnly ? "id" : "*"} FROM deliveries WHERE id=? COLLATE NOCASE LIMIT 2`).all(id);
    if (rows.length > 1 || rows.length && this.db.prepare("SELECT 1 FROM retired WHERE id=?").get(id)) {
      throw fail("COLLISION", "Several receipts use this request UUID. Inspect the original destination before continuing.");
    }
    return rows[0];
  }
  resolveId(id) {
    return this.lookup(id, true)?.id ?? null;
  }
  get(id, owner, digest) {
    const row = this.lookup(id);
    if (!row) return null;
    if (row.owner !== owner || digest !== undefined && row.digest !== digest) throw fail("OWNER", "The session or request content differs from the original receipt");
    return { ...row, route: JSON.parse(row.route), result: JSON.parse(row.result ?? "null") };
  }
  creation(id) {
    const row = this.lookup(id);
    if (!row) return null;
    const route = JSON.parse(row.route);
    return route.create ? { ...row, route, result: JSON.parse(row.result ?? "null") } : null;
  }
  creatorActive(id, now = Date.now()) {
    const key = this.resolveId(id) ?? id;
    const row = this.db.prepare("SELECT token,beat FROM creators WHERE id=?").get(key);
    return Boolean(row?.token && now - row.beat < CREATOR_STALE_MS);
  }
  claimCreator(id, now = Date.now()) {
    const key = this.resolveId(id) ?? id;
    const token = randomUUID();
    return this.db.prepare(`INSERT INTO creators SELECT id,?,?,1 FROM deliveries WHERE id=? AND state='reserved'
      ON CONFLICT(id) DO UPDATE SET token=excluded.token,beat=excluded.beat,attempts=attempts+1 WHERE (creators.token IS NULL OR beat<=?) AND attempts<?`)
      .run(token, now, key, now - CREATOR_STALE_MS, CREATOR_ATTEMPTS).changes ? token : null;
  }
  creatorAttempts(id) {
    const key = this.resolveId(id) ?? id;
    return this.db.prepare("SELECT attempts FROM creators WHERE id=?").get(key)?.attempts ?? 0;
  }
  markCreationAttempt(id, token) {
    id = this.resolveId(id);
    const marked = this.db.prepare(`UPDATE deliveries SET route=json_set(route,'$.nativeAttempted',json('true'))
      WHERE id=? AND state='reserved' AND COALESCE(json_extract(route,'$.nativeAttempted'),0)=0
      AND EXISTS (SELECT 1 FROM creators WHERE id=? AND token=?)`).run(id, id, token);
    if (!marked.changes) throw fail("BUSY", "The session creator changed or a native attempt was already recorded");
  }
  failUnstartedCreator(id, token, output, retry) {
    id = this.resolveId(id);
    const changed = this.db.prepare(`UPDATE deliveries SET state=?,result=?,closedAt=?,route=json_remove(route,'$.prompt')
      WHERE id=? AND state='reserved' AND json_extract(route,'$.nativeAttempted')=0
      AND EXISTS (SELECT 1 FROM creators WHERE id=? AND token=?)`)
      .run(retry ? "uncertain" : "failed", JSON.stringify({ output, ...(retry ? { final: true } : {}) }), Date.now(), id, id, token);
    if (changed.changes) {
      this.releaseCreation(id, token);
      this.prune();
    }
  }
  deferCreation(id, token, output) {
    id = this.resolveId(id);
    return Boolean(this.db.prepare(`UPDATE deliveries SET route=json_set(route,'$.nativeAttempted',json('true')),result=?
      WHERE id=? AND state='reserved' AND EXISTS (SELECT 1 FROM creators WHERE id=? AND token=? AND attempts<?)`)
      .run(JSON.stringify({ output }), id, id, token, CREATOR_ATTEMPTS).changes);
  }
  exhaustCreator(id, output, now = Date.now()) {
    id = this.resolveId(id);
    const changed = this.db.prepare(`UPDATE deliveries SET state='uncertain',result=?,closedAt=?,route=json_remove(route,'$.prompt')
      WHERE id=? AND state='reserved' AND EXISTS (SELECT 1 FROM creators WHERE id=? AND beat<=? AND attempts>=?)`)
      .run(JSON.stringify({ output, final: true }), now, id, id, now - CREATOR_STALE_MS, CREATOR_ATTEMPTS);
    if (changed.changes) this.prune();
  }
  beat(id, token, now = Date.now()) {
    id = this.resolveId(id);
    return Boolean(this.db.prepare(`UPDATE creators SET beat=? WHERE id=? AND token=?
      AND EXISTS (SELECT 1 FROM deliveries WHERE id=? AND closedAt IS NULL)`).run(now, id, token, id).changes);
  }
  releaseCreation(id, token) {
    id = this.resolveId(id);
    this.db.prepare(`UPDATE deliveries SET route=json_remove(route,'$.prompt') WHERE id=? AND state!='reserved'
      AND json_type(route,'$.prompt') IS NOT NULL AND EXISTS (SELECT 1 FROM creators WHERE id=? AND token=?)`).run(id, id, token);
    this.db.prepare("UPDATE creators SET token=NULL WHERE id=? AND token=?").run(id, token);
  }
  bindCreation(id, target, result, token) {
    const row = this.creation(id);
    if (row?.state !== "reserved" || row.route.target) throw fail("RECEIPT", "The session creation receipt was already bound");
    const { prompt, ...route } = row.route;
    const destination = targetSlot(route.cwd, target);
    const changed = this.db.prepare(`UPDATE deliveries SET route=?,state='uncertain',result=?,destination=? WHERE id=? AND state='reserved'
      AND EXISTS (SELECT 1 FROM creators WHERE id=? AND token=?) AND NOT EXISTS (SELECT 1 FROM active_slots WHERE slot=?)`)
      .run(JSON.stringify({ ...route, target: targetIdentity(target) }), JSON.stringify(result), destination, row.id, row.id, token, destination);
    if (!changed.changes) throw fail("BUSY", "The creator lease or the target session is already held by another request");
  }
  occupied() {
    return new Set(this.db.prepare("SELECT slot FROM active_slots").all().map(row => row.slot));
  }
  canFollowUp(destination, owner) {
    return !this.db.prepare(blockingDelivery).get(destination, owner, null);
  }
  pendingClaudeAcceptance(destination, owner) {
    const row = this.db.prepare(`SELECT d.id FROM active_slots s JOIN deliveries d ON d.id=s.id
      WHERE s.slot=? AND d.owner=? AND d.state='running' AND json_type(d.result,'$.confirmed') IS NULL
        AND json_type(d.result,'$.adapterReceipt.deliveryProof')='text' LIMIT 1`).get(destination, owner);
    return row ? this.get(row.id, owner) : null;
  }
  readable(id) {
    const key = this.resolveId(id) ?? id;
    this.db.prepare("DELETE FROM unreadable WHERE id=?").run(key);
  }
  releaseUnreadable(id, now = Date.now()) {
    id = this.resolveId(id);
    if (!id) return;
    this.db.prepare("INSERT OR IGNORE INTO unreadable VALUES(?,?)").run(id, now);
    const released = this.db.prepare(`UPDATE deliveries SET destination=NULL WHERE id=? AND closedAt IS NULL
      AND EXISTS (SELECT 1 FROM unreadable WHERE id=? AND since<=?)`).run(id, id, now - UNREADABLE_RELEASE_MS);
    if (released.changes) this.readable(id);
  }
  claimIdleChecks(destinations) {
    if (!destinations.length) return [];
    const slots = destinations.map(() => "?").join(",");
    const now = Date.now();
    const due = this.db.prepare(`SELECT d.id, d.owner FROM active_slots d LEFT JOIN recovery r ON r.id=d.id WHERE d.slot IN (${slots}) AND (r.checked IS NULL OR r.checked<?) ORDER BY COALESCE(r.checked,0), d.id LIMIT 3`).all(...destinations, now - 15000);
    const claim = this.db.prepare("INSERT INTO recovery VALUES(?,?) ON CONFLICT(id) DO UPDATE SET checked=excluded.checked WHERE recovery.checked<?");
    return due.filter(row => claim.run(row.id, now, now - 15000).changes).map(row => this.get(row.id, row.owner));
  }
  reserve(id, owner, digest, route, destination = null, running = false) {
    const sharing = running && destination !== null;
    const blockers = sharing ? blockingDelivery : "SELECT 1 FROM active_slots WHERE slot=?";
    const guard = destination === null ? "" : ` AND NOT EXISTS (${blockers})`;
    const lease = sharing ? JSON.stringify([destination, id.toLowerCase()]) : destination;
    const params = destination === null ? [] : sharing ? [destination, owner, digest] : [destination];
    const inserted = this.db.prepare(`INSERT OR IGNORE INTO deliveries(id,owner,digest,route,destination,state) SELECT ?,?,?,?,?,'reserved'
      WHERE NOT EXISTS (SELECT 1 FROM deliveries WHERE id=? COLLATE NOCASE) AND NOT EXISTS (SELECT 1 FROM retired WHERE id=?)${guard}`)
      .run(id.toLowerCase(), owner, digest, JSON.stringify(route), lease, id, id, ...params);
    if (!inserted.changes && !this.get(id, owner, digest)) {
      if (this.db.prepare("SELECT 1 FROM retired WHERE id=?").get(id)) throw fail("EXPIRED", "This receipt has expired. The original request will not be replayed.");
      if (sharing) throw fail("BUSY", "An identical or unconfirmed handoff, or another sender, still owns this session. Inspect the earlier receipt.");
      throw fail("BUSY", "Another outstanding handoff already owns this receiving AI session");
    }
    return Boolean(inserted.changes);
  }
  claimRetry(id) {
    id = this.resolveId(id);
    return Boolean(this.db.prepare(`UPDATE deliveries SET state='reserved',result=NULL WHERE id=? AND closedAt IS NULL
      AND state='uncertain' AND json_extract(result,'$.deliveryState')='not_sent'`).run(id).changes);
  }
  update(id, status, result, from = null, token = null) {
    id = this.resolveId(id);
    const done = settled({ state: status, result });
    const release = done || (status === "uncertain" && result?.releaseSlot === true);
    const data = encodeReceipt(done ? withoutPrompt(result) : result);
    const owned = token === null ? "" : " AND EXISTS (SELECT 1 FROM creators WHERE id=? AND token=?)";
    const pinned = this.role === "source" && result?.newSession
      ? " AND (json_extract(result,'$.target.id') IS NULL OR json_extract(result,'$.target.id')=?)" : "";
    const updated = this.db.prepare(`UPDATE deliveries SET state=?,result=?,closedAt=?,destination=CASE WHEN ? THEN NULL ELSE destination END
      WHERE id=? AND closedAt IS NULL AND state NOT IN ('completed','failed') AND (? IS NULL OR state=?)${owned}${pinned}`)
      .run(status, data, done ? Date.now() : null, Number(release), id, from, from, ...token === null ? [] : [id, token], ...pinned ? [result.target?.id ?? null] : []);
    if (done && updated.changes) this.prune();
    return Boolean(updated.changes);
  }
  prune(keep = RETAINED_RECEIPTS) {
    if (!keep) return this.db.exec("DELETE FROM deliveries WHERE closedAt IS NOT NULL");
    this.db.prepare(`DELETE FROM deliveries WHERE closedAt < MIN(?,(SELECT closedAt FROM deliveries
      WHERE closedAt IS NOT NULL ORDER BY closedAt DESC LIMIT 1 OFFSET ?))`).run(Date.now() - RESEND_MS, keep - 1);
  }
  close() { this.db.close(); }
}
