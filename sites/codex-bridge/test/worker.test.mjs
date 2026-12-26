import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { randomBytes, randomUUID } from "node:crypto";
import { createWorker, tokenHash } from "../worker/index.mjs";

const migrations = JSON.parse(readFileSync(new URL("../drizzle/meta/_journal.json", import.meta.url), "utf8")).entries
  .map(({ tag }) => readFileSync(new URL(`../drizzle/${tag}.sql`, import.meta.url), "utf8"));
const mixedId = "aa234567-89AB-4cde-8f01-23456789ABCD";

function fixture({ legacy = false } = {}) {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(migrations[0]);
  const upgrade = () => { for (const migration of migrations.slice(1)) sqlite.exec(migration); };
  if (!legacy) upgrade();
  const queries = [];
  const prepare = (sql) => {
    queries.push(sql);
    const statement = sqlite.prepare(sql);
    let args = [];
    const wrapper = { bind(...values) { args = values; return wrapper; }, async first() { return statement.get(...args) ?? null; }, async run() { const result = statement.run(...args); return { meta: { changes: Number(result.changes) } }; } };
    return wrapper;
  };
  const db = { prepare, async batch(statements) { sqlite.exec("BEGIN"); try { const results = []; for (const statement of statements) results.push(await statement.run()); sqlite.exec("COMMIT"); return results; } catch (error) { sqlite.exec("ROLLBACK"); throw error; } } };
  let clock = 1000000;
  const worker = createWorker({ now: () => clock });
  const call = async (pathname, data, headers = {}, method = "POST") => {
    const response = await worker.fetch(new Request(`https://bridge.example${pathname}`, { method, headers: { "Content-Type": "application/json", ...headers }, ...(method === "POST" ? { body: JSON.stringify(data) } : {}) }), { DB: db });
    const raw = await response.text();
    return { status: response.status, value: raw ? JSON.parse(raw) : null };
  };
  const user = (id) => ({ "oai-authenticated-user-id": id, Origin: "https://bridge.example" });
  const rpc = (owner, name, arguments_ = {}) => call("/mcp", { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: arguments_ } }, user(owner));
  async function pair(owner) {
    const id = randomUUID();
    const token = randomBytes(32).toString("base64url");
    const headers = { Authorization: `Bearer ${token}`, "X-Codex-Connector-ID": id };
    const started = await call("/agent/pair/start", { connectorId: id, connectorToken: token });
    assert.equal(started.status, 200);
    const url = new URL(started.value.pairingUrl);
    const pairing = { connectorId: id, challenge: url.searchParams.get("challenge"), issued: Number(url.searchParams.get("issued")) };
    assert.equal((await call("/api/pair", pairing, user(owner))).status, 400);
    pairing.confirmation = `${pairing.challenge.slice(0, 4)}-${pairing.challenge.slice(4, 8)}`.toUpperCase();
    assert.equal((await call("/api/pair", pairing, user(owner))).status, 200);
    assert.equal((await call("/agent/poll", {}, headers)).value.paired, true);
    return { id, token, headers, pairing };
  }
  const seed = async (connector, requestId, status = "queued", result = null) => {
    const id = await tokenHash("a:" + requestId);
    const args = JSON.stringify({ prompt: "Original", requestId, threadId: "task" });
    sqlite.prepare("INSERT INTO bridge_jobs (id, owner_id, connector_id, request_id, tool, arguments, status, created_at, expires_at, result) VALUES (?, 'a', ?, ?, 'send_to_codex_thread', ?, ?, ?, ?, ?)")
      .run(id, connector.id, requestId, args, status, clock, clock + 120000, result && JSON.stringify(result));
    return id;
  };
  return { call, pair, rpc, user, sqlite, seed, upgrade, queries, advance: (ms) => { clock += ms; }, close: () => sqlite.close() };
}

test("MCP discovery contains no private data and protected calls require identity", async () => {
  const f = fixture();
  try {
    const response = await f.call("/mcp", { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25" } });
    assert.equal(response.value.result.protocolVersion, "2025-11-25");
    assert.equal((await f.call("/mcp", { jsonrpc: "2.0", id: 2, method: "tools/list" })).value.result.tools.length, 7);
    assert.equal((await f.call("/mcp", { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "codex_bridge_status" } })).status, 401);
    assert.equal((await f.call("/mcp", {}, {}, "GET")).status, 405);
  } finally { f.close(); }
});

test("pairing binds one account, rejects CSRF, expiry and token replacement", async () => {
  const f = fixture();
  try {
    const id = randomUUID(), token = randomBytes(32).toString("base64url");
    const started = await f.call("/agent/pair/start", { connectorId: id, connectorToken: token });
    const url = new URL(started.value.pairingUrl);
    const pairing = { connectorId: id, challenge: url.searchParams.get("challenge"), issued: Number(url.searchParams.get("issued")) };
    assert.equal((await f.call("/api/pair", { connectorId: id }, { "oai-authenticated-user-id": "a" })).status, 403);
    assert.equal((await f.call("/agent/poll", {}, { Authorization: `Bearer ${token}`, "X-Codex-Connector-ID": id })).value.paired, false);
    f.advance(600001);
    assert.equal((await f.call("/api/pair", pairing, f.user("a"))).status, 400);
    const paired = await f.pair("a");
    assert.equal((await f.call("/api/pair", paired.pairing, f.user("b"))).status, 409);
    assert.equal((await f.call("/agent/pair/start", { connectorId: paired.id, connectorToken: randomBytes(32).toString("base64url") })).status, 409);
  } finally { f.close(); }
});

test("users and connectors cannot consume or read each other's work", async () => {
  const f = fixture();
  try {
    const a = await f.pair("a"), b = await f.pair("b");
    const queued = (await f.rpc("a", "list_codex_projects")).value.result.structuredContent;
    assert.equal((await f.call("/agent/poll", {}, b.headers)).value.job, null);
    assert.equal((await f.rpc("b", "read_codex_request", { id: queued.id })).value.result.isError, true);
    const job = (await f.call("/agent/poll", {}, a.headers)).value.job;
    assert.equal(job.id, queued.id);
    assert.equal((await f.call("/agent/result", { id: job.id, result: { content: [] } }, b.headers)).status, 400);
    assert.equal((await f.call("/agent/poll", {}, { ...a.headers, Authorization: `Bearer ${b.token}` })).status, 401);
  } finally { f.close(); }
});

test("mutation request IDs are durable, content-bound and claimed once", async () => {
  const f = fixture();
  try {
    const a = await f.pair("a");
    const args = { threadId: "selected-thread", prompt: "Do the approved work", requestId: randomUUID() };
    const first = (await f.rpc("a", "send_to_codex_thread", args)).value.result.structuredContent;
    const retry = (await f.rpc("a", "send_to_codex_thread", args)).value.result.structuredContent;
    assert.equal(first.id, retry.id);
    assert.equal((await f.rpc("a", "send_to_codex_thread", { ...args, prompt: "Different work" })).value.result.isError, true);
    assert.equal((await f.call("/agent/poll", {}, a.headers)).value.job.id, first.id);
    assert.equal((await f.call("/agent/poll", {}, a.headers)).value.job, null);
    const result = { content: [{ type: "text", text: "accepted" }] };
    assert.equal((await f.call("/agent/result", { id: first.id, result }, a.headers)).status, 200);
    assert.equal((await f.call("/agent/result", { id: first.id, result }, a.headers)).status, 200);
    const conflict = await f.call("/agent/result", { id: first.id, result: { content: [] } }, a.headers);
    assert.equal(conflict.status, 409);
    assert.equal(conflict.value.code, "RESULT_CONFLICT");
    assert.equal((await f.rpc("a", "read_codex_request", { id: first.id })).value.result.structuredContent.status, "completed");
  } finally { f.close(); }
});

test("concurrent UUID case variants create one canonical mutation per owner and reuse its result", async () => {
  const f = fixture();
  try {
    const a = await f.pair("a");
    const b = await f.pair("b");
    const send = async (owner, requestId, prompt = "Original") =>
      (await f.rpc(owner, "send_to_codex_thread", { threadId: "task", prompt, requestId })).value.result;
    const [first, retry] = await Promise.all([send("a", mixedId), send("a", mixedId.toUpperCase())]);
    const id = first.structuredContent.id;
    assert.equal(retry.structuredContent.id, id);
    assert.equal(first.structuredContent.requestId, mixedId.toLowerCase());
    assert.equal((await send("a", mixedId.toLowerCase(), "Edited")).isError, true);
    assert.notEqual((await send("b", mixedId)).structuredContent.id, id);
    const job = (await f.call("/agent/poll", {}, a.headers)).value.job;
    assert.equal(job.id, id);
    assert.equal(job.arguments.requestId, mixedId.toLowerCase());
    assert.equal((await f.call("/agent/poll", {}, a.headers)).value.job, null);
    assert.equal((await f.call("/agent/poll", {}, b.headers)).value.job.requestId, mixedId.toLowerCase());
    const result = { content: [{ type: "text", text: "accepted" }] };
    assert.equal((await f.call("/agent/result", { id, result }, a.headers)).status, 200);
    const done = (await send("a", mixedId.toLowerCase())).structuredContent;
    assert.equal(done.status, "completed");
    assert.equal(done.id, id);
    assert.deepEqual(done.result, result);
    assert.equal(f.sqlite.prepare("SELECT COUNT(*) AS n FROM bridge_jobs").get().n, 2);
  } finally { f.close(); }
});

test("concurrent admission honors the ten-job limit and reuses receipts even when full or offline", async () => {
  const f = fixture();
  try {
    await f.pair("a");
    const send = async requestId => (await f.rpc("a", "send_to_codex_thread", { threadId: "task", prompt: "Original", requestId })).value.result;
    const results = await Promise.all(Array.from({ length: 12 }, () => send(randomUUID())));
    const accepted = results.filter(item => !item.isError);
    assert.equal(accepted.length, 10);
    assert.equal(f.sqlite.prepare("SELECT COUNT(*) AS n FROM bridge_jobs").get().n, 10);
    const { requestId, id } = accepted[0].structuredContent;
    assert.equal((await send(requestId.toUpperCase())).structuredContent.id, id);
    f.advance(15000);
    assert.equal((await send(requestId.toUpperCase())).structuredContent.id, id);
    assert.match((await send(randomUUID())).content[0].text, /offline/);
  } finally { f.close(); }
});

test("upgraded mixed-case receipts use the owner and UUID index and retain original IDs and results", async () => {
  const f = fixture({ legacy: true });
  try {
    const a = await f.pair("a");
    const result = { content: [{ type: "text", text: "original" }] };
    const id = await f.seed(a, mixedId, "completed", result);
    f.upgrade();
    f.queries.length = 0;
    const args = { prompt: "Original", threadId: "task", requestId: mixedId.toLowerCase() };
    const retried = (await f.rpc("a", "send_to_codex_thread", args)).value.result.structuredContent;
    assert.equal(retried.id, id);
    assert.equal(retried.status, "completed");
    assert.deepEqual(retried.result, result);
    assert.equal((await f.rpc("a", "send_to_codex_thread", { ...args, prompt: "Edited" })).value.result.isError, true);
    assert.equal((await f.call("/agent/poll", {}, a.headers)).value.job, null);
    assert.equal(f.sqlite.prepare("SELECT COUNT(*) AS n FROM bridge_jobs").get().n, 1);
    const queries = f.queries.filter(sql => /COLLATE NOCASE/i.test(sql));
    assert.ok(queries.some(sql => /^SELECT/i.test(sql)));
    assert.ok(queries.some(sql => /^UPDATE/i.test(sql)));
    for (const sql of queries) {
      const plan = f.sqlite.prepare("EXPLAIN QUERY PLAN " + sql).all(...sql.match(/\?/g).map(() => null)).map(row => row.detail).join("\n");
      assert.match(plan, /idx_bridge_jobs_request \(owner_id=\? AND request_id=\?\)/);
      assert.doesNotMatch(plan, /\bSCAN\b/);
    }
  } finally { f.close(); }
});

test("legacy UUID collisions fail closed without consuming either receipt or blocking unrelated jobs", async () => {
  const f = fixture({ legacy: true });
  try {
    const a = await f.pair("a");
    const original = { content: [{ type: "text", text: "original" }] };
    const done = await f.seed(a, mixedId, "completed", original);
    const queued = await f.seed(a, mixedId.toLowerCase());
    f.upgrade();
    const args = { prompt: "Original", threadId: "task", requestId: mixedId.toLowerCase() };
    for (const requestId of [mixedId, mixedId.toLowerCase(), mixedId.toUpperCase()]) {
      assert.equal((await f.rpc("a", "send_to_codex_thread", { ...args, requestId })).value.result.isError, true);
    }
    const next = (await f.rpc("a", "list_codex_projects")).value.result.structuredContent;
    assert.equal((await f.call("/agent/poll", {}, a.headers)).value.job.id, next.id);
    assert.equal((await f.call("/agent/poll", {}, a.headers)).value.job, null);
    const read = async id => (await f.rpc("a", "read_codex_request", { id })).value.result.structuredContent;
    assert.deepEqual((await read(done)).result, original);
    assert.equal((await read(queued)).status, "conflict_not_dispatched");
    assert.equal(f.sqlite.prepare("SELECT COUNT(*) AS n FROM bridge_jobs").get().n, 3);
  } finally { f.close(); }
});

test("expired queued work never executes and a lost claimed mutation stays uncertain", async () => {
  const f = fixture();
  try {
    const a = await f.pair("a");
    const queued = (await f.rpc("a", "list_codex_projects")).value.result.structuredContent;
    f.advance(120001);
    assert.equal((await f.call("/agent/poll", {}, a.headers)).value.job, null);
    assert.equal((await f.rpc("a", "read_codex_request", { id: queued.id })).value.result.structuredContent.status, "expired_not_dispatched");
    const mutation = (await f.rpc("a", "send_to_codex_thread", { threadId: "x", prompt: "approved", requestId: randomUUID() })).value.result.structuredContent;
    await f.call("/agent/poll", {}, a.headers);
    f.advance(120001);
    assert.equal((await f.call("/agent/poll", {}, a.headers)).value.job, null);
    assert.equal((await f.rpc("a", "read_codex_request", { id: mutation.id })).value.result.structuredContent.status, "uncertain");
  } finally { f.close(); }
});

test("disconnect revokes credentials and cancels work that has not dispatched", async () => {
  const f = fixture();
  try {
    const a = await f.pair("a");
    const queued = (await f.rpc("a", "list_codex_projects")).value.result.structuredContent;
    assert.equal((await f.call("/api/disconnect", {}, f.user("b"))).status, 200);
    assert.equal((await f.call("/agent/poll", {}, a.headers)).status, 200);
    await f.call("/api/disconnect", {}, f.user("a"));
    assert.equal((await f.call("/agent/poll", {}, a.headers)).status, 401);
    assert.equal((await f.rpc("a", "read_codex_request", { id: queued.id })).value.result.structuredContent.status, "uncertain");
    assert.equal((await f.rpc("a", "list_codex_projects")).value.result.isError, true);
  } finally { f.close(); }
});

test("invalid and oversized calls are rejected without queuing work", async () => {
  const f = fixture();
  try {
    await f.pair("a");
    assert.equal((await f.rpc("a", "send_to_codex_thread", { threadId: "x", prompt: "x", requestId: "invalid" })).value.result.isError, true);
    assert.equal((await f.rpc("a", "list_codex_projects", { arbitraryMethod: "execute" })).value.result.isError, true);
    assert.equal((await f.call("/mcp", { padding: "x".repeat(100001) })).status, 400);
  } finally { f.close(); }
});

test("a prompt at the advertised length is accepted in any language", async () => {
  const f = fixture();
  try {
    await f.pair("owner");
    const prompt = "\u1ebf".repeat(48000);
    const sent = await f.rpc("owner", "send_to_codex_thread", { threadId: "task", prompt, requestId: randomUUID() });
    assert.equal(sent.status, 200);
    assert.notEqual(sent.value.result.isError, true);
    const long = await f.rpc("owner", "send_to_codex_thread", { threadId: "task", prompt: `${prompt}a`, requestId: randomUUID() });
    assert.equal(long.value.result.isError, true);
  } finally { f.close(); }
});
