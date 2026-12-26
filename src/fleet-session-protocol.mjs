import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { BACKGROUND_AGENTS, privateRelayDirectory, relayFailure, RELAY_UUID } from "./background-relay-config.mjs";
import { assertPrivateRelayFile } from "./background-relay-storage.mjs";

export const fail = (code, message) => relayFailure("FLEET_SESSION_" + code, message);
export const hash = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");
export const validName = id => typeof id === "string" && /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(id);
export const validDigest = value => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
export const validText = (value, max) => typeof value === "string" && value.length > 0 && value.length <= max && !/[\0\r\n]/.test(value);
export const terminal = status => status === "completed" || status === "failed";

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
export const MAX_PROMPT_BYTES = 65536;
export const MAX_FLEET_PROMPT_CHARS = 30000;

export function fleetHandoffHeader(sender, requestId) {
  return "[From " + sender.agent + " on " + sender.host + " · session " + sender.id + " · request " + requestId + "]\n\n";
}

export const targetSlot = (cwd, target) => {
  const { scopeFingerprint, ...identity } = targetIdentity(target);
  return hash([cwd, identity]);
};

function withoutPrompt(result) {
  if (result?.adapterReceipt?.prompt === undefined) return result;
  const { prompt, ...adapterReceipt } = result.adapterReceipt;
  return { ...result, adapterReceipt };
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
    ...(result.output === undefined ? {} : { output: result.output }) };
}

export class SessionReceipts {
  constructor(role, directory = path.join(os.userInfo().homedir, ".config", "GptClaudeBridge", "agent-relay", "session-deliveries")) {
    this.role = role;
    privateRelayDirectory(directory);
    const file = path.join(directory, role === "source" ? "outbox.db" : "inbox.db");
    try { fs.closeSync(fs.openSync(file, "wx", 0o600)); } catch (error) { if (error.code !== "EEXIST") throw error; }
    assertPrivateRelayFile(file);
    this.db = new DatabaseSync(file);
    this.db.exec("PRAGMA busy_timeout=5000; CREATE TABLE IF NOT EXISTS deliveries (id TEXT PRIMARY KEY, owner TEXT NOT NULL, digest TEXT NOT NULL, route TEXT NOT NULL, destination TEXT, state TEXT NOT NULL, result TEXT); CREATE UNIQUE INDEX IF NOT EXISTS occupied ON deliveries(destination) WHERE state NOT IN ('completed','failed');");
    if (role !== "source") this.db.exec("CREATE TABLE IF NOT EXISTS recovery (id TEXT PRIMARY KEY, checked INTEGER NOT NULL); CREATE TABLE IF NOT EXISTS creators (id TEXT PRIMARY KEY, token TEXT, beat INTEGER NOT NULL, attempts INTEGER NOT NULL); CREATE TABLE IF NOT EXISTS unreadable (id TEXT PRIMARY KEY, since INTEGER NOT NULL)");
  }
  resolveId(id) {
    if (typeof id !== "string") return null;
    const exact = this.db.prepare("SELECT id FROM deliveries WHERE id=?").get(id);
    if (exact) return exact.id;
    const matches = this.db.prepare("SELECT id FROM deliveries WHERE lower(id)=lower(?)").all(id);
    if (matches.length > 1) throw fail("RECEIPT", "Multiple session receipts match this request ID with different casing");
    return matches[0]?.id ?? null;
  }
  get(id, owner, digest) {
    const storedId = this.resolveId(id);
    if (!storedId) return null;
    const row = this.db.prepare("SELECT * FROM deliveries WHERE id=?").get(storedId);
    if (!row) return null;
    if (row.owner !== owner || digest !== undefined && row.digest !== digest) throw fail("OWNER", "The session or request content differs from the original receipt");
    return { ...row, route: JSON.parse(row.route), result: JSON.parse(row.result ?? "null") };
  }
  creation(id) {
    const storedId = this.resolveId(id);
    if (!storedId) return null;
    const row = this.db.prepare("SELECT * FROM deliveries WHERE id=?").get(storedId);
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
    this.db.prepare("INSERT OR IGNORE INTO creators VALUES(?,NULL,0,0)").run(key);
    return this.db.prepare("UPDATE creators SET token=?,beat=?,attempts=attempts+1 WHERE id=? AND beat<? AND attempts<?")
      .run(token, now, key, now - CREATOR_STALE_MS, CREATOR_ATTEMPTS).changes ? token : null;
  }
  creatorAttempts(id) {
    const key = this.resolveId(id) ?? id;
    return this.db.prepare("SELECT attempts FROM creators WHERE id=?").get(key)?.attempts ?? 0;
  }
  beat(id, token, now = Date.now()) {
    const key = this.resolveId(id) ?? id;
    return Boolean(this.db.prepare("UPDATE creators SET beat=? WHERE id=? AND token=?").run(now, key, token).changes);
  }
  releaseCreation(id, token) {
    const key = this.resolveId(id) ?? id;
    this.db.prepare("UPDATE creators SET token=NULL WHERE id=? AND token=?").run(key, token);
    const row = this.creation(key);
    if (!row || row.state === "reserved" || row.route.prompt === undefined) return;
    const { prompt, ...route } = row.route;
    this.db.prepare("UPDATE deliveries SET route=? WHERE id=?").run(JSON.stringify(route), key);
  }
  bindCreation(id, target, result, destination = null) {
    const row = this.creation(id);
    if (!row || terminal(row.state) || row.route.target) throw fail("RECEIPT", "The session creation receipt was already bound");
    const { prompt, ...route } = row.route;
    this.db.prepare("UPDATE deliveries SET route=?,state='uncertain',result=?,destination=? WHERE id=?").run(JSON.stringify({ ...route, target: targetIdentity(target) }), JSON.stringify(result), destination, row.id);
  }
  occupied() {
    return new Set(this.db.prepare("SELECT destination FROM deliveries WHERE destination IS NOT NULL AND state NOT IN ('completed','failed')").all().map(row => row.destination));
  }
  readable(id) {
    const key = this.resolveId(id) ?? id;
    this.db.prepare("DELETE FROM unreadable WHERE id=?").run(key);
  }
  releaseUnreadable(id, now = Date.now()) {
    const key = this.resolveId(id) ?? id;
    this.db.prepare("INSERT OR IGNORE INTO unreadable VALUES(?,?)").run(key, now);
    if (now - this.db.prepare("SELECT since FROM unreadable WHERE id=?").get(key).since < UNREADABLE_RELEASE_MS) return;
    this.release(key);
  }
  release(id) {
    const key = this.resolveId(id) ?? id;
    this.db.prepare("UPDATE deliveries SET destination=NULL WHERE id=? AND state NOT IN ('completed','failed')").run(key);
    this.db.prepare("DELETE FROM unreadable WHERE id=?").run(key);
  }
  claimIdleChecks(destinations) {
    if (!destinations.length) return [];
    const slots = destinations.map(() => "?").join(",");
    const now = Date.now();
    const due = this.db.prepare(`SELECT d.id, d.owner FROM deliveries d LEFT JOIN recovery r ON r.id=d.id WHERE d.destination IN (${slots}) AND d.state NOT IN ('completed','failed') AND (r.checked IS NULL OR r.checked<?) ORDER BY COALESCE(r.checked,0), d.id LIMIT 3`).all(...destinations, now - 15000);
    const claim = this.db.prepare("INSERT INTO recovery VALUES(?,?) ON CONFLICT(id) DO UPDATE SET checked=excluded.checked WHERE recovery.checked<?");
    return due.filter(row => claim.run(row.id, now, now - 15000).changes).map(row => this.get(row.id, row.owner));
  }
  reserve(id, owner, digest, route, destination = null) {
    if (this.get(id, owner, digest)) return false;
    const inserted = this.db.prepare("INSERT OR IGNORE INTO deliveries(id,owner,digest,route,destination,state) VALUES(?,?,?,?,?,'reserved')").run(id, owner, digest, JSON.stringify(route), destination);
    if (!inserted.changes && !this.get(id, owner, digest)) throw fail("BUSY", "Another outstanding handoff already owns this receiving AI session");
    return Boolean(inserted.changes);
  }
  update(id, status, result, from = null) {
    const key = this.resolveId(id) ?? id;
    const data = JSON.stringify(terminal(status) ? withoutPrompt(result) : result);
    if (Buffer.byteLength(data) > 1024 * 1024) throw fail("RECEIPT", "The session receipt exceeds its size limit");
    this.db.prepare("UPDATE deliveries SET state=?,result=? WHERE id=? AND state NOT IN ('completed','failed') AND (? IS NULL OR state=?)").run(status, data, key, from, from);
    if (terminal(status)) this.prune();
  }
  prune(keep = RETAINED_RECEIPTS) {
    this.db.prepare("DELETE FROM deliveries WHERE state IN ('completed','failed') AND rowid <= (SELECT MAX(rowid) FROM deliveries) - ?").run(keep);
    if (this.role === "source") return;
    this.db.exec("DELETE FROM recovery WHERE id NOT IN (SELECT id FROM deliveries); DELETE FROM creators WHERE id NOT IN (SELECT id FROM deliveries); DELETE FROM unreadable WHERE id NOT IN (SELECT id FROM deliveries);");
  }
  close() { this.db.close(); }
}
