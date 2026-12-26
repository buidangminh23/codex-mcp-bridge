import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { promisify } from "node:util";
import { readTomlString, readTomlStringArray, scanTomlStatements } from "./codex-mcp-toml.mjs";
import { supervisorNode } from "./supervisor-command.mjs";
import { resolveAntigravityCliBinary } from "./antigravity-cli.mjs";
import { claudeAccounts, readBridgeAccounts } from "./bridge-account-context.mjs";
import { readCodexAccountContext } from "./codex-account-context.mjs";
import { homeDir } from "./platform.mjs";
import { readRegularConfigFile } from "./project-policy.mjs";
import { chooseAntigravityModel, headroom } from "./work-router.mjs";

export const QUOTA_URL = "http://127.0.0.1:6736/v1/limits";
const MAX_QUOTA_BYTES = 1024 * 1024;
const MAX_CONFIG_BYTES = 32 * 1024 * 1024;
const ANTIGRAVITY_CATALOG_MS = 60 * 60 * 1000;
const ACCOUNT_HOME = /^\.codex(?:-[a-z0-9][a-z0-9-]{0,31})?$/;
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const run = promisify(execFile);
const digest = (value) => createHash("sha256").update(value).digest("hex");
let antigravityCatalog = null;

function readText(file) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try { return readRegularConfigFile(file, { missing: true, maxBytes: MAX_CONFIG_BYTES }) ?? ""; } catch {}
  }
  return "";
}

function readJson(file) {
  try { return JSON.parse(readText(file)); } catch { return null; }
}

export async function readQuota({ request = fetch, now = Date.now() } = {}) {
  const quota = new Map();
  let response;
  try {
    response = await request(QUOTA_URL, { redirect: "error", signal: AbortSignal.timeout(2500) });
  } catch (error) {
    return error?.name === "TimeoutError" ? quota : null;
  }
  try {
    if (!response.ok) return quota;
    const text = await response.text();
    if (text.length > MAX_QUOTA_BYTES) return quota;
    const providers = JSON.parse(text).providers;
    if (!providers || typeof providers !== "object") return quota;
    for (const [id, provider] of Object.entries(providers)) {
      const windows = {};
      for (const [name, value] of Object.entries(provider?.resources ?? {})) {
        if (value?.unit !== "percent" || !Number.isFinite(value.remaining)) continue;
        const resetsAt = Number.isFinite(Date.parse(value.resetsAt)) ? new Date(value.resetsAt).toISOString() : null;
        windows[name] = resetsAt && Date.parse(resetsAt) <= now ? { remaining: 100, resetsAt: null } : { remaining: Math.max(0, Math.round(value.remaining)), resetsAt };
      }
      if (Object.keys(windows).length) quota.set(id, { windows, stale: provider.stale === true });
    }
    return quota;
  } catch {
    return new Map();
  }
}

export function readCodexCatalog(root) {
  const models = readJson(path.join(root, "models_cache.json"))?.models;
  if (!Array.isArray(models)) return [];
  return models.filter((model) => typeof model?.slug === "string" && Number.isFinite(model.priority)).map((model) => ({
    slug: model.slug, visibility: model.visibility, priority: model.priority, description: String(model.description ?? ""),
    efforts: (model.supported_reasoning_levels ?? []).map((level) => level?.effort).filter((effort) => typeof effort === "string"),
  }));
}

export async function readAntigravityCatalog({ env = process.env, execute = run, now = Date.now() } = {}) {
  if (antigravityCatalog && now - antigravityCatalog.readAt < ANTIGRAVITY_CATALOG_MS) return antigravityCatalog.models;
  try {
    const { stdout } = await execute(resolveAntigravityCliBinary({ env }), ["models"], { env, timeout: 12000, windowsHide: true, maxBuffer: 256 * 1024 });
    const models = stdout.split(/\r?\n/).map((line) => line.split("\t")[0].trim()).filter((slug) => /^[a-z0-9][a-z0-9.-]+$/.test(slug));
    if (models.length) antigravityCatalog = { readAt: now, models };
    return models;
  } catch {
    return [];
  }
}

function sameFile(left, right) {
  const resolve = (value) => {
    try { return fs.realpathSync.native(value); } catch { return path.resolve(value); }
  };
  return typeof left === "string" && typeof right === "string" && path.relative(resolve(left), resolve(right)) === "";
}

function runsBridge(server, entry, home, codex = false) {
  if (!Array.isArray(server?.args) || server.disabled || server.enabled === false) return false;
  if (server.args.length !== 1) return Boolean(supervisorNode({ command: "node", ...server }, entry, { home }));
  const script = server.args[0];
  return typeof script === "string" && path.posix.basename(script.replaceAll("\\", "/")) === entry
    && (codex || path.isAbsolute(script) && fs.existsSync(path.join(path.dirname(script), "mcp-supervisor.mjs")));
}

export function registeredServers(config, entry, home) {
  return Object.entries(config?.mcpServers ?? {}).filter(([, server]) => runsBridge(server, entry, home))
    .map(([name, server]) => ({ name, codexHome: server.env?.CODEX_HOME ?? path.join(home, ".codex") }));
}

function codexRunsAntigravityBridge(root, home) {
  const text = readText(path.join(root, "config.toml"));
  if (!text) return false;
  let statements;
  try { statements = scanTomlStatements(text); }
  catch { return false; }
  const servers = new Map();
  let currentTable = [];
  for (const statement of statements) {
    if (statement.kind === "table") { currentTable = statement.path; continue; }
    if (statement.kind === "array-table") { currentTable = []; continue; }
    const full = [...currentTable, ...statement.path];
    if (full.length !== 3 || full[0] !== "mcp_servers") continue;
    const entry = servers.get(full[1]) ?? { enabled: true, args: null };
    if (full[2] === "enabled") {
      const raw = text.slice(statement.valueStart, statement.valueEnd).trim();
      if (raw === "false") entry.enabled = false;
      else if (raw === "true") entry.enabled = true;
    } else if (full[2] === "command") {
      entry.command = readTomlString(text, statement);
    } else if (full[2] === "args") {
      entry.args = readTomlStringArray(text, statement);
    }
    servers.set(full[1], entry);
  }
  return [...servers.values()].some(server => runsBridge(server, "antigravity-bridge.mjs", home, true));
}

function codexHomes(home, own) {
  let names = [];
  try { names = fs.readdirSync(home, { withFileTypes: true }).filter((item) => item.isDirectory() && ACCOUNT_HOME.test(item.name)).map((item) => path.join(home, item.name)); } catch {}
  return [own, ...names.filter((root) => !sameFile(root, own))];
}

export function claudeQuotaId(account, quota) {
  if (!account?.root || !account.accountId || !quota) return null;
  let organizations = [];
  try { organizations = fs.readdirSync(path.join(account.root, "claude-code-sessions", account.accountId)).filter((name) => UUID.test(name)); } catch {}
  const known = organizations.map((organization) => `claude@${digest(`${account.accountId.toLowerCase()}|${organization.toLowerCase()}`)}`).filter((id) => quota.has(id));
  return known.length === 1 ? known[0] : null;
}

function antigravityQuota(quota) {
  const accounts = [...(quota ?? new Map())].filter(([id]) => id.startsWith("antigravity@"))
    .map(([, value]) => ({ ...value, windows: Object.fromEntries(Object.entries(value.windows).filter(([name]) => /^gemini/i.test(name))) }));
  if (accounts.length === 1) return { quota: Object.keys(accounts[0].windows).length ? accounts[0] : null };
  const rooms = accounts.map((account) => ({ account, room: headroom(account) }));
  if (!rooms.some(({ room }) => room.remaining !== null)) return { quota: null };
  if (rooms.some(({ room }) => room.remaining !== 0)) return { quota: null, sharedQuota: true };
  return { quota: rooms.sort((a, b) => (a.room.resetsAt ?? "~").localeCompare(b.room.resetsAt ?? "~"))[0].account };
}

function accountName(agent, folder) {
  const suffix = folder.toLowerCase().replace(new RegExp(`^\\.?${agent}[-_ ]?`), "").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  return `${agent}-${suffix || "custom"}`;
}

function signedInClaude(accounts, quota) {
  const found = new Map();
  for (const account of claudeAccounts(accounts)) {
    const entry = found.get(account.fingerprint) ?? { id: account === accounts.claude ? "claude" : accountName("claude", path.basename(account.root ?? "")), agent: "claude", fingerprint: account.fingerprint, quota: null };
    entry.quota ??= quota?.get(claudeQuotaId(account, quota)) ?? null;
    found.set(account.fingerprint, entry);
  }
  return [...found.values()];
}

const CLAUDE_ROUTES = Object.freeze({
  claude: { tool: "Agent", modelApplied: true, how: "Run it in this session with the Agent tool and pass this model. Do it yourself when it is only a few steps." },
  codex: { tool: "send_to_claude_session", target: "auto" },
  antigravity: { tool: "send_to_agent_task", target: "claude" },
});
const CLAUDE_SESSION_MODEL = Object.freeze({ modelApplied: false, how: "Send to a Claude Code session that is already open in the project; the bridge cannot create one. Claude Desktop keeps its own session model. Ask the recipient to run the work with the Agent tool on this model." });

function claudeWorkers({ caller, claudeFingerprint, accounts, quota }) {
  const signedIn = signedInClaude(accounts, quota);
  const mainOnly = caller === "codex" && accounts?.claude?.status !== "verified";
  const receiver = caller === "claude" ? signedIn.find(({ fingerprint }) => fingerprint === claudeFingerprint) : mainOnly ? undefined : signedIn[0];
  const why = caller === "claude" ? "the Agent tool runs on the account of this session. Plan from a session on that account to use it."
    : "automatic selection uses the main Claude account. Name one of its open sessions, or switch the main Claude account, to use it.";
  const route = { ...CLAUDE_ROUTES[caller], ...(caller === "claude" ? {} : CLAUDE_SESSION_MODEL) };
  const worker = receiver ?? (caller === "claude" ? { id: "claude", agent: "claude", quota: null } : null);
  return {
    workers: worker ? [{ id: worker.id, agent: "claude", quota: worker.quota, route }] : [],
    others: caller === "claude" && !receiver ? [] : signedIn.filter((account) => account !== receiver).map(({ id, quota: left }) => ({ id, agent: "claude", quota: left, why })),
  };
}

function codexRoute(caller, server) {
  if (caller === "codex") return { tool: "self", modelApplied: false, how: "Run it in this task. Use a subagent on this model when your tools allow choosing one." };
  if (caller === "claude") return { tool: "delegate_to_codex", server, modelApplied: true, how: "Pass this model and effort with a fresh requestId." };
  return { tool: "create_agent_task", server, target: "codex", modelApplied: false, how: "The new Codex task starts on its default model; name the preferred model in the brief." };
}

function codexWorkers({ caller, env, home, own, registered, quota }) {
  const workers = [];
  const others = [];
  const seen = new Set();
  const homes = codexHomes(home, own).map((root) => ({ root, isOwn: sameFile(root, own), server: registered.find((item) => sameFile(item.codexHome, root))?.name ?? null }));
  const reachable = ({ isOwn, server }) => isOwn || caller !== "codex" && server !== null;
  for (const item of [...homes.filter(reachable), ...homes.filter((entry) => !reachable(entry))]) {
    const account = readCodexAccountContext({ env, root: item.root });
    const verified = account.status === "verified";
    if (!verified && !(caller === "codex" && item.isOwn) || verified && seen.has(account.fingerprint)) continue;
    if (verified) seen.add(account.fingerprint);
    const folder = path.basename(item.root);
    const entry = { id: folder === ".codex" ? "codex" : accountName("codex", folder), agent: "codex", quota: verified ? quota?.get(`codex@${digest(`${account.accountId}|${account.userId}`)}`) ?? null : null };
    if (reachable(item)) workers.push({ ...entry, catalog: readCodexCatalog(item.root), route: codexRoute(caller, item.server) });
    else others.push({ ...entry, why: `${caller === "codex" ? "this task runs on its own account" : "no bridge registered here reaches it"}. Plan from a task on that account to use it.` });
  }
  return { workers, others };
}

function antigravityWorkers({ caller, reaches, catalog, quota }) {
  if (caller !== "antigravity" && (!reaches || chooseAntigravityModel(catalog, "routine").model === null)) return [];
  return [{ id: "antigravity", agent: "antigravity", ...antigravityQuota(quota), catalog,
    route: caller === "antigravity" ? { tool: "self", modelApplied: false, how: "Run it in this conversation on the model selected in the app." }
      : { tool: "create_antigravity_conversation", surface: "desktop", modelApplied: false, how: "Pass this model with a fresh requestId. An existing idle conversation takes send_to_antigravity_conversation without a model. Check modelApplied on the receipt; the requested model is not guaranteed." } }];
}

export async function readWorkers({ caller, claudeFingerprint = null, env = process.env, accounts = readBridgeAccounts({ env }), quota: readQuotas = readQuota, antigravityModels = readAntigravityCatalog } = {}) {
  const home = homeDir(env);
  const own = env.CODEX_HOME ?? path.join(home, ".codex");
  const claudeConfig = caller === "claude" ? readJson(path.join(env.CLAUDE_CONFIG_DIR || home, ".claude.json")) : null;
  const registered = caller === "claude" ? registeredServers(claudeConfig, "index.mjs", home)
    : caller === "antigravity" ? registeredServers(readJson(path.join(home, ".gemini", "config", "mcp_config.json")), "antigravity-outbound-bridge.mjs", home) : [];
  const reaches = caller === "antigravity" || (caller === "claude" ? registeredServers(claudeConfig, "antigravity-bridge.mjs", home).length > 0 : codexRunsAntigravityBridge(own, home));
  const [quota, catalog] = await Promise.all([readQuotas(), reaches ? antigravityModels({ env }) : []]);
  const claude = claudeWorkers({ caller, claudeFingerprint, accounts, quota });
  const codex = codexWorkers({ caller, env, home, own, registered, quota });
  return {
    workers: [...claude.workers, ...codex.workers, ...antigravityWorkers({ caller, reaches, catalog, quota })],
    others: [...claude.others, ...codex.others],
    quotaAvailable: quota !== null,
  };
}
