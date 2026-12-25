import { PUBLIC_KEY, logFailure, retentionStart, utcDay, withDeadline } from "./shared.mjs";

const FRESH_MS = 300000;
const RETRY_MS = 60000;
const SOURCE_DEADLINE_MS = 5000;
const WAIT_DEADLINE_MS = 6000;
const ARCHIVE_STALE_MS = 3 * 60 * 60 * 1000;
const MAX_SOURCE_BYTES = 8 * 1024 * 1024;
const MAX_VERSION_ROWS = 1000;
const ARCHIVE_URL = "https://raw.githubusercontent.com/buidangminh23/codex-mcp-bridge/analytics/data.json";
const REPOSITORY_URL = "https://api.github.com/repos/buidangminh23/codex-mcp-bridge";
const NPM_URL = "https://api.npmjs.org/downloads/point/last-month/@minhspark%2Fcodex-mcp-bridge";
const SHARED_CACHE_URL = "https://bridge-stats.minhspark.com/internal-cache/v1/";
const SOURCES = ["usage", "repository", "npm", "views", "clones", "releases"];
const headers = {
  "content-type": "application/json",
  "cache-control": "no-store",
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, OPTIONS",
  "access-control-allow-headers": "apikey",
};

const ACTIVE_USAGE = `SELECT count(DISTINCT CASE WHEN day = ? THEN install_id END) AS day,
  count(DISTINCT CASE WHEN day >= ? THEN install_id END) AS week,
  count(DISTINCT install_id) AS month
FROM bridge_usage_daily WHERE day >= ?`;
const DAILY_USAGE = "SELECT day, count(*) AS installations FROM bridge_usage_daily WHERE day >= ? GROUP BY day ORDER BY day";
const PLATFORM_USAGE = "SELECT platform, count(DISTINCT install_id) AS installations FROM bridge_usage_daily WHERE day >= ? GROUP BY platform ORDER BY platform";
const VERSION_USAGE = `SELECT version, installations FROM (
  SELECT version, count(DISTINCT install_id) AS installations FROM bridge_usage_daily
  WHERE day >= ? GROUP BY version ORDER BY installations DESC, version LIMIT ${MAX_VERSION_ROWS}
) ORDER BY version`;

function reply(value, status) {
  return new Response(JSON.stringify(value), { status, headers });
}

function object(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid source");
  return value;
}

function count(value) {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error("Invalid count");
  return value;
}

function timestamp(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T/.test(value) || !Number.isFinite(Date.parse(value))) throw new Error("Invalid timestamp");
  return value;
}

function date(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value) || !Number.isFinite(Date.parse(value))) throw new Error("Invalid date");
  return value;
}

async function readUsage(db, time) {
  const month = utcDay(time, 29);
  const [active, daily, platforms, versions] = await db.batch([
    db.prepare(ACTIVE_USAGE).bind(utcDay(time), utcDay(time, 6), month),
    db.prepare(DAILY_USAGE).bind(retentionStart(time)),
    db.prepare(PLATFORM_USAGE).bind(month),
    db.prepare(VERSION_USAGE).bind(month),
  ]);
  const rows = (result, field) => result.results.map((row) => ({ [field]: row[field], installations: count(row.installations) }));
  const [totals] = active.results;
  return {
    collectedAt: `${new Date(time).toISOString().slice(0, 19)}Z`,
    active: { day: count(totals.day), week: count(totals.week), month: count(totals.month) },
    daily: rows(daily, "day"),
    platforms: rows(platforms, "platform"),
    versions: rows(versions, "version"),
  };
}

async function readJson(response) {
  if (!response.ok || !response.body) throw new Error(`Source unavailable (HTTP ${response.status})`);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let size = 0;
  let source = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_SOURCE_BYTES) {
      void reader.cancel().catch(() => {});
      throw new Error("Source too large");
    }
    source += decoder.decode(value, { stream: true });
  }
  return JSON.parse(source + decoder.decode());
}

function archivedTraffic(snapshots, source) {
  const snapshot = snapshots.find((row) => row[source]);
  if (!snapshot) throw new Error("Unavailable");
  const row = object(snapshot[source]);
  const output = { count: count(row.count), uniques: count(row.uniques), collectedAt: timestamp(snapshot.sourceCollectedAt?.[source] ?? snapshot.collectedAt) };
  if (Array.isArray(row[source]) && row[source].length) {
    const days = row[source].map((entry) => timestamp(object(entry).timestamp).slice(0, 10)).sort();
    output.start = days[0];
    output.end = days.at(-1);
  }
  return output;
}

function archivedReleases(snapshots) {
  const snapshot = snapshots.find((row) => Array.isArray(row.releases));
  if (!snapshot) throw new Error("Unavailable");
  const releases = snapshot.releases.map((entry) => {
    const release = object(entry);
    if (typeof release.tag !== "string" || release.tag.length > 256 || !Array.isArray(release.assets)) throw new Error("Invalid release");
    return { tag: release.tag, assets: release.assets.map((item) => {
      const asset = object(item);
      if (typeof asset.name !== "string" || asset.name.length > 256) throw new Error("Invalid asset");
      return { name: asset.name, downloads: count(asset.downloads) };
    }) };
  });
  return { releases, collectedAt: timestamp(snapshot.sourceCollectedAt?.releases ?? snapshot.collectedAt) };
}

function buildStats(states, time, timedOut) {
  const output = { collectedAt: new Date(time).toISOString() };
  const errors = [];
  const traffic = {};
  const sourceCollectedAt = {};
  for (const source of SOURCES) {
    const { value } = states[source];
    const failed = states[source].failed || timedOut.has(source);
    const archived = ["views", "clones", "releases"].includes(source);
    if (value && source === "releases") {
      output.releases = value.releases;
      output.releasesCollectedAt = value.collectedAt;
    } else if (value && archived) {
      const { collectedAt, ...metric } = value;
      traffic[source] = metric;
      traffic[`${source}CollectedAt`] = collectedAt;
    } else if (value) output[source] = value;
    if (value && archived) sourceCollectedAt[source] = value.collectedAt;
    if (failed || !value) errors.push({ source, error: "source_unavailable", stale: Boolean(value) });
    else if (archived && time - Date.parse(value.collectedAt) > ARCHIVE_STALE_MS) errors.push({ source, error: "archive_stale", stale: true });
  }
  const trafficTimes = [traffic.viewsCollectedAt, traffic.clonesCollectedAt].filter(Boolean);
  if (trafficTimes.length) {
    traffic.collectedAt = trafficTimes.sort((a, b) => Date.parse(a) - Date.parse(b))[0];
    output.traffic = traffic;
  }
  if (Object.keys(sourceCollectedAt).length) output.sourceCollectedAt = sourceCollectedAt;
  if (errors.length) output.errors = errors;
  return output;
}

export function createStatsHandler({ fetcher = fetch, now = Date.now, sharedCache = () => globalThis.caches?.default } = {}) {
  const states = Object.fromEntries(SOURCES.map((source) => [source, { checkedAt: -Infinity, failed: false }]));
  const get = async (url, init = {}) => readJson(await fetcher(url, { ...init, signal: AbortSignal.timeout(SOURCE_DEADLINE_MS) }));
  const readArchive = async () => {
    const { snapshots } = object(await get(ARCHIVE_URL));
    if (!Array.isArray(snapshots)) throw new Error("Unavailable");
    return snapshots.map(object).sort((a, b) => timestamp(b.collectedAt).localeCompare(timestamp(a.collectedAt)));
  };
  const loaders = {
    usage: ({ env }) => withDeadline(readUsage(env.DB, now()), SOURCE_DEADLINE_MS),
    async repository() {
      const value = object(await get(REPOSITORY_URL, { headers: { accept: "application/vnd.github+json", "user-agent": "codex-mcp-bridge-stats" } }));
      return { stars: count(value.stargazers_count), forks: count(value.forks_count), subscribers: count(value.subscribers_count), collectedAt: new Date(now()).toISOString() };
    },
    async npm() {
      const value = object(await get(NPM_URL));
      return { start: date(value.start), end: date(value.end), downloads: count(value.downloads), collectedAt: new Date(now()).toISOString() };
    },
    views: async ({ archive }) => archivedTraffic(await archive(), "views"),
    clones: async ({ archive }) => archivedTraffic(await archive(), "clones"),
    releases: async ({ archive }) => archivedReleases(await archive()),
  };
  const fresh = (state) => now() - state.checkedAt < (state.failed ? RETRY_MS : FRESH_MS);
  const adoptShared = async (source, state) => {
    try {
      const response = await sharedCache()?.match(SHARED_CACHE_URL + source);
      if (!response) return;
      const { value, checkedAt, failed } = await response.json();
      if (checkedAt > state.checkedAt) Object.assign(state, { value: value ?? state.value, checkedAt, failed });
    } catch (error) { logFailure("shared_cache_read_failed", error); }
  };
  const share = async (source, { value, checkedAt, failed }) => {
    try {
      await sharedCache()?.put(SHARED_CACHE_URL + source, new Response(JSON.stringify({ value, checkedAt, failed }), {
        headers: { "content-type": "application/json", "cache-control": "public, max-age=86400" },
      }));
    } catch (error) { logFailure("shared_cache_write_failed", error); }
  };
  const reload = async (source, context) => {
    const state = states[source];
    await adoptShared(source, state);
    if (fresh(state)) return;
    try {
      state.value = await loaders[source](context);
      state.failed = false;
    } catch (error) {
      state.failed = true;
      logFailure(`${source}_unavailable`, error);
    }
    state.checkedAt = now();
    await share(source, state);
  };
  const refresh = async (source, context) => {
    const state = states[source];
    if (!state.pending) {
      if (fresh(state)) return;
      const pending = reload(source, context).finally(() => { if (state.pending === pending) state.pending = undefined; });
      state.pending = pending;
      context.waitUntil(pending);
    }
    const { pending } = state;
    try { await withDeadline(pending, WAIT_DEADLINE_MS); }
    catch {
      if (state.pending === pending) state.pending = undefined;
      context.timedOut.add(source);
    }
  };
  return async (request, env, ctx) => {
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers });
    if (request.method !== "GET") return reply({ error: "method_not_allowed" }, 405);
    if (request.headers.get("apikey") !== PUBLIC_KEY) return reply({ error: "unauthorized" }, 401);
    let archive;
    const context = { env, timedOut: new Set(), waitUntil: (work) => ctx?.waitUntil(work), archive: () => archive ??= readArchive() };
    await Promise.all(SOURCES.map((source) => refresh(source, context)));
    return reply(buildStats(states, now(), context.timedOut), SOURCES.some((source) => states[source].value) ? 200 : 503);
  };
}
