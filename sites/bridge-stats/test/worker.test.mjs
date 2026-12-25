import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import worker, { createWorker } from "../worker/index.mjs";
import { PUBLIC_KEY } from "../worker/shared.mjs";
import { enableTelemetry, reportUsage } from "../../../src/telemetry.mjs";
import { TELEMETRY_ENDPOINT, TELEMETRY_PUBLIC_KEY, TELEMETRY_STATS_URL } from "../../../src/telemetry-config.mjs";
import { refreshHostedAnalytics } from "../../../scripts/refresh-hosted-analytics.mjs";

const { DatabaseSync } = await import("node:sqlite").catch((cause) => {
  throw new Error(`These tests need node:sqlite without a flag (Node 22.13 or newer); this is Node ${process.version}.`, { cause });
});
const migration = await readFile(new URL("../migrations/0001_usage.sql", import.meta.url), "utf8");
const config = JSON.parse(await readFile(new URL("../wrangler.jsonc", import.meta.url), "utf8"));
const START = Date.parse("2026-09-15T02:00:00Z");
const TODAY = "2026-09-15";
const SOURCE_TIME = "2026-09-15T01:00:00Z";
const DAY_MS = 86400000;
const installId = (index) => `00000000-0000-4000-8000-${index.toString(16).padStart(12, "0")}`;

function localD1() {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(migration);
  const queries = [];
  const statement = (sql, params = []) => {
    const execute = () => {
      queries.push(sql);
      const prepared = sqlite.prepare(sql);
      if (/^\s*SELECT/i.test(sql)) return { success: true, results: prepared.all(...params), meta: { changes: 0 } };
      return { success: true, results: [], meta: { changes: Number(prepared.run(...params).changes) } };
    };
    return {
      execute,
      bind: (...values) => statement(sql, values),
      run: async () => execute(),
      first: async () => execute().results[0] ?? null,
    };
  };
  return { sqlite, queries, prepare: (sql) => statement(sql), batch: async (statements) => statements.map((entry) => entry.execute()) };
}

function memoryCache() {
  const entries = new Map();
  return {
    entries,
    match: async (key) => entries.get(key)?.clone(),
    put: async (key, response) => { entries.set(key, response); },
  };
}

function seed(DB, rows) {
  const slots = new Map();
  const insert = DB.sqlite.prepare("INSERT INTO bridge_usage_daily (day, install_id, version, platform, slot) VALUES (?, ?, ?, ?, ?)");
  DB.sqlite.exec("BEGIN");
  for (const [day, index, version = "2.13.0", platform = "windows"] of rows) {
    slots.set(day, (slots.get(day) ?? 0) + 1);
    insert.run(day, installId(index), version, platform, slots.get(day));
  }
  DB.sqlite.exec("COMMIT");
}

async function pendingUntil(t, work, milliseconds) {
  let settled = false;
  const outcome = work.finally(() => { settled = true; });
  await nextTurn();
  t.mock.timers.tick(milliseconds - 1);
  await nextTurn();
  assert.equal(settled, false);
  t.mock.timers.tick(1);
  await nextTurn();
  assert.equal(settled, true);
  return outcome;
}

const total = (DB) => DB.sqlite.prepare("SELECT count(*) AS count FROM bridge_usage_daily").get().count;
const report = (overrides = {}) => ({ install_id: "12345678-1234-4234-8234-123456789abc", day: TODAY, version: "1.16.0", platform: "windows", ...overrides });
const post = (value, headers = {}) => new Request(TELEMETRY_ENDPOINT, {
  method: "POST", headers: { "content-type": "application/json", apikey: PUBLIC_KEY, ...headers }, body: JSON.stringify(value),
});
const stats = (init = {}) => new Request(TELEMETRY_STATS_URL, { headers: { apikey: PUBLIC_KEY }, ...init });
const snapshot = (overrides = {}) => ({
  collectedAt: SOURCE_TIME, views: { count: 8, uniques: 2 }, clones: { count: 9, uniques: 3 }, releases: [], ...overrides,
});

function upstream(overrides = {}, respond = () => undefined) {
  const calls = [];
  const agents = {};
  const bodies = {
    repository: { stargazers_count: 4, forks_count: 5, subscribers_count: 6, owner: "secret" },
    npm: { start: "2026-08-15", end: "2026-09-14", downloads: 7, token: "secret" },
    archive: { snapshots: [snapshot()] },
    ...overrides,
  };
  return { calls, agents, bodies, fetcher: async (url, init) => {
    calls.push(url);
    agents[url] = new Headers(init.headers).get("user-agent");
    assert.ok(init.signal instanceof AbortSignal);
    if (bodies.broken) throw new Error("secret upstream error");
    return respond(url) ?? Response.json({ "api.github.com": bodies.repository, "api.npmjs.org": bodies.npm }[new URL(url).hostname] ?? bodies.archive);
  } };
}

function service(t, { DB = localD1(), sources = upstream(), sharedCache = () => undefined, clock = { now: START } } = {}) {
  const logs = [];
  const background = [];
  for (const method of ["error", "log"]) if (!console[method].mock) t.mock.method(console, method, (line) => logs.push(String(line)));
  const isolate = createWorker({ now: () => clock.now, fetcher: sources.fetcher, sharedCache });
  const send = (request) => isolate.fetch(request, { DB }, { waitUntil: (work) => { background.push(work); } });
  return { DB, sources, clock, logs, background, isolate, send, async outcome(request) {
    const response = await send(request);
    return [response.status, await response.json()];
  } };
}

test("unknown paths are not found and the deployed module exposes both handlers", async (t) => {
  const { send, DB, sources } = service(t);
  assert.equal((await send(new Request(new URL("/", TELEMETRY_ENDPOINT)))).status, 404);
  assert.equal((await send(new Request(new URL("/internal-cache/v1/usage", TELEMETRY_ENDPOINT)))).status, 404);
  assert.equal(DB.queries.length + sources.calls.length, 0);
  assert.equal(typeof worker.fetch, "function");
  assert.equal(typeof worker.scheduled, "function");
});

test("the client, Worker and deployment configuration name the same service", () => {
  assert.equal(TELEMETRY_PUBLIC_KEY, PUBLIC_KEY);
  assert.equal(new URL(TELEMETRY_ENDPOINT).host, config.routes[0].pattern);
  assert.equal(new URL(TELEMETRY_STATS_URL).host, config.routes[0].pattern);
  assert.equal(config.routes[0].custom_domain, true);
  assert.equal(config.workers_dev, false);
  assert.equal(config.preview_urls, false);
  assert.equal(config.observability.logs.invocation_logs, false);
  assert.equal(config.triggers.crons.length, 1);
});

test("usage rejects methods, keys, media types and invalid reports before reaching storage", async (t) => {
  const { DB, outcome } = service(t);
  assert.deepEqual(await outcome(new Request(TELEMETRY_ENDPOINT)), [405, { status: "method_not_allowed" }]);
  assert.deepEqual(await outcome(post(report(), { apikey: "" })), [401, { status: "unauthorized" }]);
  assert.deepEqual(await outcome(post(report(), { apikey: "wrong" })), [401, { status: "unauthorized" }]);
  assert.deepEqual(await outcome(post(report(), { "content-type": "text/plain" })), [415, { status: "unsupported_media_type" }]);
  assert.deepEqual(await outcome(post(report(), { "content-length": "1025" })), [413, { status: "body_too_large" }]);
  assert.deepEqual(await outcome(post(report(), { "content-length": "abc" })), [413, { status: "body_too_large" }]);
  const { platform, ...incomplete } = report();
  for (const value of [null, [], {}, "text", incomplete, report({ chat: "excluded" }), report({ install_id: "invalid" }), report({ install_id: 1 }),
    report({ install_id: "12345678-1234-0234-8234-123456789abc" }), report({ install_id: "12345678-1234-4234-c234-123456789abc" }),
    report({ day: "2026-09-14" }), report({ day: "2026-09-16" }), report({ version: "01.2.3" }), report({ version: `1.2.3-${"a".repeat(60)}` }),
    report({ platform: "other" }), report({ platform: ["windows"] })]) {
    assert.deepEqual(await outcome(post(value)), [400, { status: "invalid_payload" }]);
  }
  const malformed = (body) => new Request(TELEMETRY_ENDPOINT, { method: "POST", headers: { "content-type": "application/json", apikey: PUBLIC_KEY }, body });
  assert.deepEqual(await outcome(malformed("{")), [400, { status: "invalid_payload" }]);
  assert.deepEqual(await outcome(malformed(new Uint8Array([0xff, 0xfe]))), [400, { status: "invalid_payload" }]);
  const invalidText = Buffer.from(`{"platform":"?",${JSON.stringify(report()).slice(1)}`);
  invalidText[invalidText.indexOf("?")] = 0xff;
  assert.deepEqual(await outcome(malformed(invalidText)), [400, { status: "invalid_payload" }]);
  assert.deepEqual(await outcome(malformed(undefined)), [400, { status: "invalid_payload" }]);
  assert.equal(DB.queries.length, 0);
});

test("usage limits streamed bodies without trusting content-length and cancels slow ones", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { outcome } = service(t);
  const padded = (length) => new Request(TELEMETRY_ENDPOINT, {
    method: "POST", headers: { "content-type": "application/json", apikey: PUBLIC_KEY }, body: JSON.stringify(report()).padEnd(length),
  });
  assert.deepEqual(await outcome(padded(1024)), [200, { status: "recorded" }]);
  assert.deepEqual(await outcome(padded(1025)), [413, { status: "invalid_payload" }]);
  const streamed = (start) => {
    const state = { cancelled: false };
    const body = new ReadableStream({ start, cancel() { state.cancelled = true; } });
    state.request = new Request(TELEMETRY_ENDPOINT, { method: "POST", duplex: "half", headers: { "content-type": "application/json", apikey: PUBLIC_KEY }, body });
    return state;
  };
  const large = streamed((controller) => controller.enqueue(new Uint8Array(1025)));
  assert.deepEqual(await outcome(large.request), [413, { status: "invalid_payload" }]);
  assert.equal(large.cancelled, true);
  const slow = streamed(() => {});
  assert.deepEqual(await pendingUntil(t, outcome(slow.request), 3000), [408, { status: "body_timeout" }]);
  assert.equal(slow.cancelled, true);
});

test("the first report wins per installation and day, whatever the UUID casing", async (t) => {
  const { DB, clock, outcome, send } = service(t);
  const first = await send(post(report({ version: "1.2.3-beta.1+build.2" }), { "content-type": "Application/JSON; charset=utf-8" }));
  assert.equal(first.headers.get("cache-control"), "no-store");
  assert.deepEqual([first.status, await first.json()], [200, { status: "recorded" }]);
  assert.deepEqual(await outcome(post(report({ install_id: report().install_id.toUpperCase(), platform: "linux" }))), [200, { status: "duplicate" }]);
  assert.deepEqual({ ...DB.sqlite.prepare("SELECT * FROM bridge_usage_daily").get() }, { ...report({ version: "1.2.3-beta.1+build.2" }), slot: 1 });
  clock.now += DAY_MS;
  assert.deepEqual(await outcome(post(report({ day: "2026-09-16" }))), [200, { status: "recorded" }]);
  assert.equal(total(DB), 2);
});

test("the daily cap admits exactly 10000 installations, keeps duplicates and resets the next day", async (t) => {
  const { DB, clock, outcome } = service(t);
  seed(DB, Array.from({ length: 9999 }, (_, index) => [TODAY, index]));
  assert.deepEqual(await outcome(post(report({ install_id: installId(5) }))), [200, { status: "duplicate" }]);
  assert.deepEqual(await outcome(post(report({ install_id: installId(20000) }))), [200, { status: "recorded" }]);
  assert.deepEqual(await outcome(post(report({ install_id: installId(20001) }))), [429, { status: "daily_capacity_reached" }]);
  assert.deepEqual(await outcome(post(report({ install_id: installId(20000) }))), [200, { status: "duplicate" }]);
  assert.equal(total(DB), 10000);
  clock.now += DAY_MS;
  assert.deepEqual(await outcome(post(report({ install_id: installId(20001), day: "2026-09-16" }))), [200, { status: "recorded" }]);
});

test("recording uses one insert statement whose cap check takes the highest slot from the index", async (t) => {
  const { DB, outcome } = service(t);
  await outcome(post(report()));
  assert.equal(DB.queries.length, 1);
  assert.match(DB.queries[0], /max\(slot\)/);
  const plan = DB.sqlite.prepare(`EXPLAIN QUERY PLAN ${DB.queries[0]}`).all(TODAY, installId(1), "1.0.0", "linux", TODAY).map((row) => row.detail).join("\n");
  assert.match(plan, /SEARCH bridge_usage_daily USING COVERING INDEX \S+ \(day=\?\)/);
  assert.doesNotMatch(plan, /SCAN bridge_usage_daily/);
});

test("storage failures answer 503 without details or identifiers", async (t) => {
  const { DB, isolate, logs, outcome } = service(t);
  DB.sqlite.exec("DROP TABLE bridge_usage_daily");
  assert.deepEqual(await outcome(post(report())), [503, { status: "unavailable" }]);
  assert.equal((await isolate.fetch(post(report()), {})).status, 503);
  assert.equal(logs.length, 2);
  assert.ok(!logs.join().includes(report().install_id));
});

test("a database that never answers gives 503 after five seconds", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { DB, outcome } = service(t);
  DB.prepare = () => ({ bind: () => ({ run: () => new Promise(() => {}) }) });
  assert.deepEqual(await pendingUntil(t, outcome(post(report())), 5000), [503, { status: "unavailable" }]);
});

test("the daily cleanup removes only rows older than 90 days, in batches", async (t) => {
  const { DB, isolate, logs } = service(t);
  seed(DB, [...Array.from({ length: 2500 }, (_, index) => ["2026-06-17", index]), ["2026-06-18", 1], [TODAY, 1]]);
  await isolate.scheduled({}, { DB });
  assert.deepEqual(DB.sqlite.prepare("SELECT day FROM bridge_usage_daily ORDER BY day").all().map((row) => row.day), ["2026-06-18", TODAY]);
  assert.equal(DB.queries.length, 3);
  assert.deepEqual(JSON.parse(logs[0]), { event: "usage_cleanup", deleted: 2500 });
  DB.sqlite.exec("DROP TABLE bridge_usage_daily");
  await assert.rejects(isolate.scheduled({}, { DB }));
});

test("one cleanup run stops after 40 full batches", async (t) => {
  const { isolate, logs } = service(t);
  let statements = 0;
  const run = async () => ({ meta: { changes: ++statements > 100 ? 0 : 1000 } });
  await isolate.scheduled({}, { DB: { prepare: () => ({ bind: () => ({ run }) }) } });
  assert.equal(statements, 40);
  assert.deepEqual(JSON.parse(logs[0]), { event: "usage_cleanup", deleted: 40000 });
});

test("stats counts distinct installations per window and never exposes identifiers", async (t) => {
  const { DB, send } = service(t);
  seed(DB, [
    [TODAY, 1, "2.13.0"], ["2026-09-14", 1, "2.12.0"], ["2026-09-13", 1, "2.13.0"], ["2026-09-09", 2, "2.13.0", "macos"], ["2026-09-08", 3, "2.13.0", "linux"],
    ["2026-08-17", 4, "2.13.0", "linux"], ["2026-08-16", 5, "1.0.0", "linux"], ["2026-06-18", 6], ["2026-06-17", 7],
  ]);
  const response = await send(stats());
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("access-control-allow-origin"), "*");
  assert.equal(response.headers.get("cache-control"), "no-store");
  const text = await response.text();
  assert.doesNotMatch(text, /00000000-0000|install_id|slot|secret|"id"/);
  const body = JSON.parse(text);
  assert.deepEqual(body.usage, {
    collectedAt: "2026-09-15T02:00:00Z",
    active: { day: 1, week: 2, month: 4 },
    daily: ["2026-06-18", "2026-08-16", "2026-08-17", "2026-09-08", "2026-09-09", "2026-09-13", "2026-09-14", TODAY].map((day) => ({ day, installations: 1 })),
    platforms: [{ platform: "linux", installations: 2 }, { platform: "macos", installations: 1 }, { platform: "windows", installations: 1 }],
    versions: [{ version: "2.12.0", installations: 1 }, { version: "2.13.0", installations: 4 }],
  });
  assert.deepEqual(body, {
    collectedAt: "2026-09-15T02:00:00.000Z",
    usage: body.usage,
    repository: { stars: 4, forks: 5, subscribers: 6, collectedAt: "2026-09-15T02:00:00.000Z" },
    npm: { start: "2026-08-15", end: "2026-09-14", downloads: 7, collectedAt: "2026-09-15T02:00:00.000Z" },
    releases: [], releasesCollectedAt: SOURCE_TIME,
    traffic: { views: { count: 8, uniques: 2 }, viewsCollectedAt: SOURCE_TIME, clones: { count: 9, uniques: 3 }, clonesCollectedAt: SOURCE_TIME, collectedAt: SOURCE_TIME },
    sourceCollectedAt: { views: SOURCE_TIME, clones: SOURCE_TIME, releases: SOURCE_TIME },
  });
});

test("version statistics keep the 1000 most used versions", async (t) => {
  const { DB, outcome } = service(t);
  seed(DB, [...Array.from({ length: 1001 }, (_, index) => [TODAY, index, `1.0.${index}`]), [TODAY, 2000, "1.0.1000"]]);
  const [, { usage }] = await outcome(stats());
  assert.equal(usage.versions.length, 1000);
  assert.deepEqual(usage.versions.find((row) => row.version === "1.0.1000"), { version: "1.0.1000", installations: 2 });
});

test("an empty database reports real zeros", async (t) => {
  const { outcome } = service(t);
  const [status, body] = await outcome(stats());
  assert.equal(status, 200);
  assert.deepEqual(body.usage, { collectedAt: "2026-09-15T02:00:00Z", active: { day: 0, week: 0, month: 0 }, daily: [], platforms: [], versions: [] });
});

test("stats authenticates before any source and answers CORS preflight", async (t) => {
  const { DB, sources, outcome, send } = service(t);
  assert.deepEqual(await outcome(stats({ headers: {} })), [401, { error: "unauthorized" }]);
  assert.equal((await send(stats({ headers: {} }))).headers.get("access-control-allow-origin"), "*");
  assert.deepEqual(await outcome(stats({ method: "POST" })), [405, { error: "method_not_allowed" }]);
  const preflight = await send(stats({ method: "OPTIONS", headers: {} }));
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get("access-control-allow-methods"), "GET, OPTIONS");
  assert.equal(preflight.headers.get("access-control-allow-headers"), "apikey");
  assert.equal(DB.queries.length + sources.calls.length, 0);
});

test("a flood across isolates shares one D1 read and one call per upstream", async (t) => {
  const shared = { DB: localD1(), sources: upstream(), clock: { now: START } };
  const cache = memoryCache();
  const isolates = Array.from({ length: 5 }, () => service(t, { ...shared, sharedCache: () => cache }));
  for (const { send } of isolates) {
    const responses = await Promise.all(Array.from({ length: 50 }, () => send(stats())));
    assert.ok(responses.every((response) => response.status === 200));
  }
  assert.equal(shared.DB.queries.length, 4);
  assert.deepEqual([...shared.sources.calls].sort(), [
    "https://api.github.com/repos/buidangminh23/codex-mcp-bridge",
    "https://api.npmjs.org/downloads/point/last-month/@minhspark%2Fcodex-mcp-bridge",
    "https://raw.githubusercontent.com/buidangminh23/codex-mcp-bridge/analytics/data.json",
  ]);
  assert.equal(shared.sources.agents["https://api.github.com/repos/buidangminh23/codex-mcp-bridge"], "codex-mcp-bridge-stats");
  for (const response of cache.entries.values()) assert.equal(response.headers.get("cache-control"), "public, max-age=86400");
  shared.clock.now += 299999;
  for (const { send } of isolates) await send(stats());
  assert.equal(shared.DB.queries.length, 4);
  assert.equal(shared.sources.calls.length, 3);
  shared.clock.now += 1;
  for (const { send } of isolates) await send(stats());
  assert.equal(shared.DB.queries.length, 8);
  assert.equal(shared.sources.calls.length, 6);
});

test("failures are shared too, keep the last good values and recover", async (t) => {
  const shared = { DB: localD1(), sources: upstream(), clock: { now: START } };
  const cache = memoryCache();
  const options = { ...shared, sharedCache: () => cache };
  await service(t, options).send(stats());
  const read = shared.DB.batch;
  shared.DB.batch = async () => { throw new Error("secret database error"); };
  shared.sources.bodies.broken = true;
  shared.clock.now += 300000;
  const response = await service(t, options).send(stats());
  const text = await response.text();
  const body = JSON.parse(text);
  assert.equal(response.status, 200);
  assert.equal(body.usage.collectedAt, "2026-09-15T02:00:00Z");
  assert.equal(body.repository.stars, 4);
  assert.deepEqual(body.errors.map((row) => row.source), ["usage", "repository", "npm", "views", "clones", "releases"]);
  assert.ok(body.errors.every((row) => row.error === "source_unavailable" && row.stale));
  assert.ok(!text.includes("secret"));
  const calls = shared.sources.calls.length;
  shared.clock.now += 59999;
  await service(t, options).send(stats());
  assert.equal(shared.sources.calls.length, calls);
  shared.DB.batch = read;
  shared.sources.bodies.broken = false;
  shared.clock.now += 1;
  const [, recovered] = await service(t, options).outcome(stats());
  assert.equal(recovered.errors, undefined);
  assert.equal(recovered.usage.collectedAt, "2026-09-15T02:06:00Z");
});

test("refreshes outlive the request that started them", async (t) => {
  const { background, send } = service(t);
  await send(stats());
  assert.equal(background.length, 6);
  assert.ok(background.every((work) => work instanceof Promise));
  await send(stats());
  assert.equal(background.length, 6);
});

test("a refresh that outlasts the request is reported as unavailable with the previous value", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const cache = memoryCache();
  const { clock, outcome } = service(t, { sharedCache: () => cache });
  await outcome(stats());
  const { match } = cache;
  cache.match = (key) => key.endsWith("/usage") ? new Promise(() => {}) : match(key);
  clock.now += 300000;
  const [status, body] = await pendingUntil(t, outcome(stats()), 6000);
  assert.equal(status, 200);
  assert.equal(body.usage.collectedAt, "2026-09-15T02:00:00Z");
  assert.deepEqual(body.errors, [{ source: "usage", error: "source_unavailable", stale: true }]);
  cache.match = match;
  const [, recovered] = await outcome(stats());
  assert.equal(recovered.errors, undefined);
  assert.equal(recovered.usage.collectedAt, "2026-09-15T02:05:00Z");
});

test("a usage read that never answers is given up after five seconds", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { DB, outcome } = service(t);
  DB.batch = () => new Promise(() => {});
  const [status, body] = await pendingUntil(t, outcome(stats()), 5000);
  assert.equal(status, 200);
  assert.equal(body.usage, undefined);
  assert.deepEqual(body.errors, [{ source: "usage", error: "source_unavailable", stale: false }]);
});

test("unsuccessful and oversized upstream responses are not used", async (t) => {
  const limit = 8 * 1024 * 1024;
  const npm = JSON.stringify({ start: "2026-08-15", end: "2026-09-14", downloads: 7 });
  const read = async (respond) => (await service(t, { sources: upstream({}, (url) => new URL(url).hostname === "api.npmjs.org" ? respond() : undefined) }).outcome(stats()))[1];
  assert.equal((await read(() => new Response(npm.padEnd(limit)))).npm.downloads, 7);
  for (const respond of [() => new Response(npm, { status: 500 }), () => new Response(npm.padEnd(limit + 1))]) {
    const body = await read(respond);
    assert.equal(body.npm, undefined);
    assert.deepEqual(body.errors, [{ source: "npm", error: "source_unavailable", stale: false }]);
  }
});

test("public sources answer while usage is unavailable", async (t) => {
  const { DB, outcome } = service(t);
  DB.sqlite.exec("DROP TABLE bridge_usage_daily");
  const [status, body] = await outcome(stats());
  assert.equal(status, 200);
  assert.equal(body.usage, undefined);
  assert.equal(body.repository.stars, 4);
  assert.equal(body.traffic.views.count, 8);
  assert.deepEqual(body.errors, [{ source: "usage", error: "source_unavailable", stale: false }]);
});

test("views and clones keep different source times and windows", async (t) => {
  const early = "2026-09-15T00:00:00Z";
  for (const [views, clones] of [[early, SOURCE_TIME], [SOURCE_TIME, early]]) {
    const archive = { snapshots: [snapshot({
      sourceCollectedAt: { views, clones },
      views: { count: 8, uniques: 2, views: [{ timestamp: "2026-09-13T00:00:00Z" }, { timestamp: "2026-09-14T00:00:00Z" }] },
      clones: { count: 9, uniques: 3, clones: [{ timestamp: "2026-09-14T00:00:00Z" }] },
    })] };
    const [, body] = await service(t, { sources: upstream({ archive }) }).outcome(stats());
    assert.deepEqual(body.traffic, {
      views: { count: 8, uniques: 2, start: "2026-09-13", end: "2026-09-14" }, viewsCollectedAt: views,
      clones: { count: 9, uniques: 3, start: "2026-09-14", end: "2026-09-14" }, clonesCollectedAt: clones, collectedAt: early,
    });
    assert.deepEqual(body.sourceCollectedAt, { views, clones, releases: SOURCE_TIME });
  }
});

test("an invalid archived metric keeps its last good value while other sources update", async (t) => {
  const { sources, clock, outcome } = service(t);
  const archive = (views, clones) => ({ snapshots: [snapshot({ collectedAt: new Date(clock.now).toISOString(), views: { count: views, uniques: 2 }, clones: { count: clones, uniques: 3 } })] });
  sources.bodies.archive = archive(8, 9);
  await outcome(stats());
  clock.now += 300000;
  sources.bodies.archive = archive(-1, 20);
  sources.bodies.repository.stargazers_count = 10;
  const [, partial] = await outcome(stats());
  assert.equal(partial.traffic.views.count, 8);
  assert.equal(partial.traffic.viewsCollectedAt, "2026-09-15T02:00:00.000Z");
  assert.equal(partial.traffic.clones.count, 20);
  assert.equal(partial.repository.stars, 10);
  assert.deepEqual(partial.errors, [{ source: "views", error: "source_unavailable", stale: true }]);
  clock.now += 60000;
  sources.bodies.archive = archive(11, 21);
  const [, recovered] = await outcome(stats());
  assert.equal(recovered.traffic.views.count, 11);
  assert.equal(recovered.traffic.viewsCollectedAt, "2026-09-15T02:06:00.000Z");
  assert.equal(recovered.errors, undefined);
});

test("an unusable shared cache does not break stats", async (t) => {
  const failing = { match: async () => { throw new Error("cache down"); }, put: async () => { throw new Error("cache down"); } };
  const { outcome } = service(t, { sharedCache: () => failing });
  const [status, body] = await outcome(stats());
  assert.equal(status, 200);
  assert.equal(body.errors, undefined);
});

test("a first failure of every source is unavailable rather than zero", async (t) => {
  const { DB, outcome } = service(t, { sources: upstream({ broken: true }) });
  DB.sqlite.exec("DROP TABLE bridge_usage_daily");
  const [status, body] = await outcome(stats());
  assert.equal(status, 503);
  assert.equal(body.usage, undefined);
  assert.equal(body.errors.length, 6);
  assert.ok(body.errors.every((row) => row.stale === false));
});

test("archived sources stay independent, keep their own times and are marked stale", async (t) => {
  const early = "2026-09-15T00:00:00Z";
  const archive = { snapshots: [
    snapshot({ collectedAt: "2026-09-14T00:00:00Z", views: undefined, clones: undefined, releases: [{ tag: "v1", id: 123, assets: [{ name: "package.tgz", downloads: 4, id: 123 }] }] }),
    snapshot({ sourceCollectedAt: { views: early }, releases: undefined, clones: { count: -1, uniques: 3 },
      views: { count: 0, uniques: 0, private: "secret", views: [{ timestamp: "2026-09-14T00:00:00Z" }, { timestamp: "2026-09-13T00:00:00Z" }] } }),
  ] };
  const { outcome } = service(t, { sources: upstream({ archive }) });
  const [, body] = await outcome(stats());
  assert.deepEqual(body.traffic, { views: { count: 0, uniques: 0, start: "2026-09-13", end: "2026-09-14" }, viewsCollectedAt: early, collectedAt: early });
  assert.deepEqual(body.releases, [{ tag: "v1", assets: [{ name: "package.tgz", downloads: 4 }] }]);
  assert.deepEqual(body.errors, [{ source: "clones", error: "source_unavailable", stale: false }, { source: "releases", error: "archive_stale", stale: true }]);
});

test("the bridge's own report is recorded once and hosted analytics accepts the resulting stats", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "bridge-stats-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const { DB, clock, send } = service(t);
  const outcomes = [];
  const fetcher = async (url, init) => {
    const response = await send(new Request(url, init));
    if (url === TELEMETRY_ENDPOINT) outcomes.push((await response.clone().json()).status);
    return response;
  };
  const { version } = JSON.parse(await readFile(new URL("../../../package.json", import.meta.url), "utf8"));
  const options = { directory, env: {}, platform: "darwin", version, now: new Date(clock.now), fetcher };
  await enableTelemetry(options);
  assert.equal(await reportUsage(options), true);
  assert.equal(await reportUsage(options), false);
  const settingsPath = path.join(directory, "telemetry.json");
  const { installId: id } = JSON.parse(await readFile(settingsPath, "utf8"));
  const repeated = await fetcher(TELEMETRY_ENDPOINT, { method: "POST", headers: { "Content-Type": "application/json", apikey: TELEMETRY_PUBLIC_KEY }, body: JSON.stringify({ install_id: id, version, platform: "macos", day: TODAY }) });
  assert.equal(repeated.status, 200);
  assert.deepEqual(outcomes, ["recorded", "duplicate"]);
  assert.equal(total(DB), 1);

  const history = { schemaVersion: 1, repo: "buidangminh23/codex-mcp-bridge", package: "@minhspark/codex-mcp-bridge", snapshots: [], daily: { views: {}, clones: {}, npm: {} } };
  const output = path.join(directory, "public");
  const result = await refreshHostedAnalytics({
    env: {}, fetcher, directory: output,
    api: async (endpoint) => endpoint.includes("/contents/") ? { content: Buffer.from(JSON.stringify(history)).toString("base64") } : { sha: "new-sha", object: { sha: "new-sha" } },
    collect: async () => ({ collectedAt: new Date(clock.now).toISOString(), errors: [] }),
  });
  assert.equal(result.usageFailed, false);
  const published = JSON.parse(await readFile(path.join(output, "data.json"), "utf8"));
  assert.deepEqual(published.usage, {
    collectedAt: "2026-09-15T02:00:00Z", active: { day: 1, week: 1, month: 1 },
    daily: [{ day: TODAY, installations: 1 }], platforms: [{ platform: "macos", installations: 1 }], versions: [{ version, installations: 1 }],
  });
});
