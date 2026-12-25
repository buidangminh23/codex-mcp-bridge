import { PUBLIC_KEY, logFailure, retentionStart, utcDay, withDeadline } from "./shared.mjs";

const MAX_BODY_BYTES = 1024;
const BODY_DEADLINE_MS = 3000;
const STORE_DEADLINE_MS = 5000;
const DAILY_CAPACITY = 10000;
const CLEANUP_BATCH_ROWS = 1000;
const CLEANUP_MAX_BATCHES = 40;
const PLATFORMS = ["windows", "macos", "linux"];
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const versionPattern = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*)?(?:\+[0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*)?$/;

const INSERT_USAGE = `INSERT INTO bridge_usage_daily (day, install_id, version, platform, slot)
SELECT ?, ?, ?, ?, next.slot
FROM (SELECT coalesce(max(slot), 0) + 1 AS slot FROM bridge_usage_daily WHERE day = ?) AS next
WHERE next.slot <= ${DAILY_CAPACITY}
ON CONFLICT (day, install_id) DO NOTHING`;
const FIND_USAGE = "SELECT 1 AS found FROM bridge_usage_daily WHERE day = ? AND install_id = ?";
const DELETE_EXPIRED = `DELETE FROM bridge_usage_daily WHERE (day, install_id) IN (
  SELECT day, install_id FROM bridge_usage_daily WHERE day < ? ORDER BY day, install_id LIMIT ${CLEANUP_BATCH_ROWS}
)`;

function reply(status, result) {
  return new Response(JSON.stringify({ status: result }), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
}

async function readBody(request) {
  if (!request.body) throw new Error("invalid_body");
  const reader = request.body.getReader();
  const read = async () => {
    const chunks = [];
    let length = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > MAX_BODY_BYTES) throw new Error("body_too_large");
      chunks.push(value);
    }
    const data = new Uint8Array(length);
    let offset = 0;
    for (const chunk of chunks) { data.set(chunk, offset); offset += chunk.byteLength; }
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(data));
  };
  try { return await withDeadline(read(), BODY_DEADLINE_MS, "body_timeout"); }
  catch (error) {
    void reader.cancel().catch(() => {});
    throw error;
  }
}

function validReport(body, today) {
  return Object.keys(body).sort().join(",") === "day,install_id,platform,version"
    && typeof body.install_id === "string" && uuidPattern.test(body.install_id)
    && body.day === today
    && typeof body.version === "string" && body.version.length <= 64 && versionPattern.test(body.version)
    && PLATFORMS.includes(body.platform);
}

async function recordUsage(db, { day, install_id, version, platform }) {
  const installId = install_id.toLowerCase();
  const inserted = await db.prepare(INSERT_USAGE).bind(day, installId, version, platform, day).run();
  if (inserted.meta.changes > 0) return "recorded";
  return await db.prepare(FIND_USAGE).bind(day, installId).first() ? "duplicate" : "capacity";
}

export async function handleUsage(request, env, now = Date.now) {
  if (request.method !== "POST") return reply(405, "method_not_allowed");
  if (request.headers.get("apikey") !== PUBLIC_KEY) return reply(401, "unauthorized");
  if (request.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase() !== "application/json") {
    return reply(415, "unsupported_media_type");
  }
  const declaredSize = request.headers.get("content-length");
  if (declaredSize !== null && (!/^\d+$/.test(declaredSize) || Number(declaredSize) > MAX_BODY_BYTES)) {
    return reply(413, "body_too_large");
  }
  let body;
  try { body = await readBody(request); }
  catch (error) {
    if (error.message === "body_timeout") return reply(408, "body_timeout");
    return reply(error.message === "body_too_large" ? 413 : 400, "invalid_payload");
  }
  if (!body || typeof body !== "object" || Array.isArray(body) || !validReport(body, utcDay(now()))) {
    return reply(400, "invalid_payload");
  }
  try {
    const result = await withDeadline(recordUsage(env.DB, body), STORE_DEADLINE_MS);
    return result === "capacity" ? reply(429, "daily_capacity_reached") : reply(200, result);
  } catch (error) {
    logFailure("usage_store_failed", error);
    return reply(503, "unavailable");
  }
}

export async function deleteExpiredUsage(db, time) {
  let deleted = 0;
  for (let batch = 0; batch < CLEANUP_MAX_BATCHES; batch++) {
    const { meta } = await db.prepare(DELETE_EXPIRED).bind(retentionStart(time)).run();
    deleted += meta.changes;
    if (meta.changes < CLEANUP_BATCH_ROWS) break;
  }
  return deleted;
}
