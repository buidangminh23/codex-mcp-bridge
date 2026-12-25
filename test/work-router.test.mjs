import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { chooseAntigravityModel, chooseClaudeModel, chooseCodexModel, headroom, planWork, scheduleWaves } from "../src/work-router.mjs";
import { claudeQuotaId, readQuota, readWorkers, registeredServers } from "../src/work-router-sources.mjs";
import { registerWorkRouterTools } from "../src/work-router-tools.mjs";

const model = (slug, priority, description, visibility = "list", efforts = ["low", "medium", "high", "xhigh"]) => ({ slug, priority, description, visibility, efforts });
const catalog = [
  model("gpt-5-light", 9, "Fast and affordable model for easier tasks."),
  model("gpt-7-top", 1, "Our most capable model."),
  model("gpt-6-top", 2, "Previous generation model for complex coding."),
  model("gpt-7-day", 3, "Fast, go-to model for coding and everyday work.", "list", ["low", "medium"]),
  model("gpt-hidden", 0, "Internal.", "hide"),
  model("gpt-4-light", 12, "Legacy fast model for simpler tasks."),
];
const quota = (remaining, resetsAt = null) => ({ windows: { weekly: { remaining, resetsAt } } });
const worker = (id, agent, value, extra = {}) => ({ id, agent, quota: value, catalog: agent === "codex" ? catalog : ["gemini-9-x-high", "gemini-9-x-low"], route: { tool: agent }, ...extra });
const task = (id, kind = "backend", extra = {}) => ({ id, title: id, kind, difficulty: "complex", ...extra });
const agents = (assignments) => assignments.map(({ agent }) => agent);

describe("model choice", () => {
  it("takes the newest current Codex model for each difficulty", () => {
    assert.deepEqual(chooseCodexModel(catalog, "critical"), { model: "gpt-7-top", effort: "xhigh" });
    assert.deepEqual(chooseCodexModel(catalog, "routine"), { model: "gpt-7-day", effort: "medium" });
    assert.deepEqual(chooseCodexModel(catalog, "mechanical"), { model: "gpt-5-light", effort: "low" });
    assert.deepEqual(chooseCodexModel([model("only", 1, "x", "list", ["low", "medium"])], "critical"), { model: "only", effort: "medium" });
    assert.equal(chooseCodexModel([], "routine").model, null);
  });

  it("uses fable only when the account has quota for it", () => {
    const windows = (fable) => ({ windows: { weekly: { remaining: 50 }, ...(fable === undefined ? {} : { fable: { remaining: fable } }) } });
    assert.equal(chooseClaudeModel(null, "critical").model, "fable");
    assert.equal(chooseClaudeModel(windows(40), "critical").model, "fable");
    assert.equal(chooseClaudeModel(windows(0), "critical").model, "opus");
    assert.equal(chooseClaudeModel(windows(), "critical").model, "opus");
    assert.equal(chooseClaudeModel(null, "mechanical").model, "haiku");
  });

  it("recommends the first Gemini family the app lists", () => {
    const listed = ["gemini-9-new-high", "gemini-9-new-low", "gemini-8-old-medium", "gemini-pro-orchestrator", "claude-x-high"];
    assert.equal(chooseAntigravityModel(listed, "critical").model, "gemini-9-new-high");
    assert.equal(chooseAntigravityModel(listed, "routine").model, "gemini-9-new-low");
    assert.equal(chooseAntigravityModel(["claude-x-high"], "routine").model, null);
  });
});

describe("planning", () => {
  const all = [worker("claude", "claude", quota(80)), worker("codex", "codex", quota(80)), worker("antigravity", "antigravity", quota(80))];

  it("matches the kind of work to its first agent", () => {
    assert.deepEqual(agents(planWork({ tasks: [task("a"), task("b", "frontend"), task("c", "research")], workers: all })), ["codex", "claude", "antigravity"]);
  });

  it("moves work off an exhausted account and says when it returns", () => {
    const reset = "2030-01-01T00:00:00.000Z";
    const [row] = planWork({ tasks: [task("a")], workers: [all[0], worker("codex", "codex", quota(0, reset)), all[2]] });
    assert.equal(row.agent, "claude");
    assert.match(row.reason, /codex is out of quota until 2030-01-01/);
  });

  it("uses the second account of the same agent before another agent", () => {
    const [row] = planWork({ tasks: [task("a")], workers: [all[0], worker("codex", "codex", quota(0)), worker("codex-acc2", "codex", quota(60))] });
    assert.equal(row.account, "codex-acc2");
  });

  it("keeps backend on Codex while any Codex account has quota", () => {
    const workers = [all[0], worker("codex", "codex", quota(0)), worker("codex-acc2", "codex", quota(3)), all[2]];
    const rows = planWork({ tasks: Array.from({ length: 6 }, (_, index) => task(`t${index}`)), workers });
    assert.deepEqual([...new Set(rows.map(({ account }) => account))], ["codex-acc2"]);
  });

  it("moves backend to Claude, not Antigravity, while Claude has any quota", () => {
    const out = worker("codex", "codex", quota(0));
    const several = planWork({ tasks: [task("ui", "frontend"), ...Array.from({ length: 6 }, (_, index) => task(`t${index}`))], workers: [all[0], out, all[2]] });
    assert.deepEqual([...new Set(agents(several))], ["claude"]);
    const [low] = planWork({ tasks: [task("a")], workers: [worker("claude", "claude", quota(1)), out, all[2]] });
    assert.equal(low.agent, "claude");
    const accounts = planWork({ tasks: [task("a")], workers: [worker("claude", "claude", quota(0)), worker("claude-2", "claude", quota(5)), out, all[2]] });
    assert.equal(accounts[0].account, "claude-2");
    const [last] = planWork({ tasks: [task("a")], workers: [worker("claude", "claude", quota(0)), out, all[2]] });
    assert.equal(last.agent, "antigravity");
  });

  it("keeps a backend review on Claude and says why the author reviews it", () => {
    const [, review] = planWork({ tasks: [task("a"), task("check", "backend", { reviewOf: "a" })], workers: [all[0], worker("codex", "codex", quota(0)), all[2]] });
    assert.equal(review.agent, "claude");
    assert.match(review.reason, /backend work stays on claude, so the author reviews its own work/);
  });

  it("waits when every account is exhausted", () => {
    const [row] = planWork({ tasks: [task("a")], workers: [worker("codex", "codex", quota(0, "2030-01-02T00:00:00.000Z")), worker("claude", "claude", quota(0, "2030-01-01T00:00:00.000Z"))] });
    assert.deepEqual([row.action, row.agent, row.resetsAt], ["wait", null, "2030-01-01T00:00:00.000Z"]);
  });

  it("spreads many tasks and still plans when quota is unknown", () => {
    const rows = planWork({ tasks: Array.from({ length: 6 }, (_, index) => task(`t${index}`, "debugging")), workers: all.map((item) => ({ ...item, quota: null })) });
    assert.ok(new Set(agents(rows)).size > 1);
    assert.match(rows[0].reason, /quota is unknown/);
  });

  it("gives a review to a different agent and asks before irreversible work", () => {
    const rows = planWork({ tasks: [task("ui", "frontend"), task("check", "review", { reviewOf: "ui" }), task("ship", "tests", { irreversible: true })], workers: all });
    const byId = Object.fromEntries(rows.map((row) => [row.taskId, row]));
    assert.notEqual(byId.check.agent, byId.ui.agent);
    assert.equal(byId.check.wave, 2);
    assert.equal(byId.ship.action, "ask_user");
    const [, alone] = planWork({ tasks: [task("ui", "frontend"), task("check", "review", { reviewOf: "ui" })], workers: [all[0]] });
    assert.match(alone.reason, /author reviews its own work/);
  });

  it("separates tasks that share files and rejects bad dependencies", () => {
    const waves = scheduleWaves([task("a", "backend", { files: ["src/api/"] }), task("b", "backend", { files: ["./SRC\\api\\x.js"] }), task("c", "docs", { files: ["src/api-docs.md"] })]);
    assert.deepEqual(waves.map((wave) => wave.map(({ id }) => id)), [["a", "c"], ["b"]]);
    assert.throws(() => scheduleWaves([task("a", "docs", { dependsOn: ["b"] }), task("b", "docs", { dependsOn: ["a"] })]), /cycle/);
    assert.throws(() => scheduleWaves([task("a", "docs", { dependsOn: ["x"] })]), /not in this plan/);
    assert.throws(() => scheduleWaves([task("a"), task("a")]), /unique/);
  });

  it("treats . and .. paths as the files they name", () => {
    const waves = scheduleWaves([task("a", "docs", { files: ["."] }), task("b", "docs", { files: ["src/x.js"] }), task("c", "docs", { files: ["src/../src/x.js"] })]);
    assert.equal(waves.length, 3);
  });

  it("keeps an account whose limit for one model ran out, and does not trust stale numbers", () => {
    const limited = { windows: { weekly: { remaining: 80 }, sonnet: { remaining: 0 } } };
    const [row] = planWork({ tasks: [task("a", "frontend", { difficulty: "routine" })], workers: [worker("claude", "claude", limited)] });
    assert.deepEqual([row.action, row.model], ["dispatch", "opus"]);
    const [stale] = planWork({ tasks: [task("a")], workers: [worker("codex", "codex", { ...quota(0), stale: true })] });
    assert.equal(stale.action, "dispatch");
    assert.match(stale.reason, /out of date \(last known 0%\)/);
    assert.throws(() => planWork({ tasks: [task("a")], workers: [] }), /No signed-in agent/);
  });

  it("reports the reset that actually frees an account", () => {
    assert.deepEqual(headroom({ windows: { session: { remaining: 0, resetsAt: "2030-01-01T00:00:00.000Z" }, weekly: { remaining: 0, resetsAt: "2030-01-05T00:00:00.000Z" }, fable: { remaining: 0 } } }),
      { remaining: 0, resetsAt: "2030-01-05T00:00:00.000Z" });
  });
});

describe("sources", () => {
  const response = (value) => async () => new Response(typeof value === "string" ? value : JSON.stringify(value));
  const now = Date.parse("2030-01-01T00:00:00Z");

  it("reads percent windows, treats a passed reset as full and never fails", async () => {
    const percent = (remaining, resetsAt) => ({ unit: "percent", remaining, resetsAt });
    const read = await readQuota({ now, request: response({ providers: { "codex@a": { displayName: "private-label", resources: { weekly: percent(12.4, "2030-01-03T00:00:00Z"), session: percent(0, "2029-12-31T00:00:00Z"), credits: { unit: "usd", remaining: 0 } } } } }) });
    assert.deepEqual(read.get("codex@a").windows, { weekly: { remaining: 12, resetsAt: "2030-01-03T00:00:00.000Z" }, session: { remaining: 100, resetsAt: null } });
    assert.equal(JSON.stringify([...read]).includes("private-label"), false);
    assert.equal(await readQuota({ request: response("not json") }), null);
    assert.equal(await readQuota({ request: async () => { throw new Error("refused"); } }), null);
  });

  it("finds registered servers and only the Codex accounts the caller can reach", async (t) => {
    const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "work-router-")));
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    const token = (user) => `e30.${Buffer.from(JSON.stringify({ sub: user, "https://api.openai.com/auth": { chatgpt_user_id: user } })).toString("base64url")}.x`;
    for (const name of [".codex", ".codex-acc2", ".codex-acc3"]) {
      fs.mkdirSync(path.join(home, name));
      fs.writeFileSync(path.join(home, name, "auth.json"), JSON.stringify({ auth_mode: "chatgpt", tokens: { account_id: `w${name}`, id_token: token(`u${name}`) } }));
      fs.writeFileSync(path.join(home, name, "models_cache.json"), JSON.stringify({ models: [{ slug: "m", priority: 1, visibility: "list", description: "d", supported_reasoning_levels: [{ effort: "low" }] }] }));
    }
    const entry = (codexHome) => ({ args: ["/pkg/src/mcp-supervisor.mjs", "index.mjs"], env: { CODEX_HOME: codexHome } });
    const config = { mcpServers: { "codex-bridge-acc2": entry(path.join(home, ".codex-acc2")), stranger: { args: ["/elsewhere/index.mjs"] } } };
    fs.writeFileSync(path.join(home, ".claude.json"), JSON.stringify(config));
    assert.deepEqual(registeredServers(config, "index.mjs", home).map(({ name }) => name), ["codex-bridge-acc2"]);
    const id = `codex@${createHash("sha256").update("w.codex|u.codex").digest("hex")}`;
    const env = { HOME: home, USERPROFILE: home, CODEX_HOME: path.join(home, ".codex") };
    const options = { env, accounts: {}, quota: async () => new Map([[id, quota(33)]]), antigravityModels: async () => [] };
    const { workers } = await readWorkers({ caller: "claude", ...options });
    assert.deepEqual(workers.map(({ id: name }) => name), ["claude", "codex", "codex-acc2"]);
    config.mcpServers["antigravity-bridge"] = { args: ["/pkg/src/mcp-supervisor.mjs", "antigravity-bridge.mjs"] };
    fs.writeFileSync(path.join(home, ".claude.json"), JSON.stringify(config));
    assert.deepEqual((await readWorkers({ caller: "claude", ...options })).workers.at(-1).route.surface, "desktop");
    assert.equal(workers[1].quota.windows.weekly.remaining, 33);
    assert.equal(workers[2].route.server, "codex-bridge-acc2");
    assert.deepEqual((await readWorkers({ caller: "codex", ...options })).workers.map(({ id: name }) => name), ["codex"]);
    const signedIn = { status: "verified", fingerprint: "f", accountId: "a", root: home };
    const twice = await readWorkers({ caller: "codex", ...options, accounts: { claude: signedIn, claudeProfiles: [signedIn] } });
    assert.deepEqual(twice.workers.map(({ id: name }) => name), ["claude", "codex"]);
    const outbound = await readWorkers({ caller: "antigravity", ...options, accounts: { claude: signedIn, claudeProfiles: [] } });
    assert.deepEqual(outbound.workers.map(({ agent, route }) => [agent, route.target]), [["claude", "claude"], ["codex", "codex"], ["antigravity", undefined]]);
    fs.writeFileSync(path.join(home, ".codex", "auth.json"), JSON.stringify({ OPENAI_API_KEY: null, auth_mode: "apikey" }));
    const own = (await readWorkers({ caller: "codex", ...options })).workers;
    assert.deepEqual(own.map(({ id: name, quota: value }) => [name, value]), [["codex", null]]);
  });

  it("matches a Claude account to its quota through its organization", (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "work-router-claude-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const account = "11111111-1111-4111-8111-111111111111";
    const organization = "22222222-2222-4222-8222-222222222222";
    fs.mkdirSync(path.join(root, "claude-code-sessions", account, organization), { recursive: true });
    const id = `claude@${createHash("sha256").update(`${account}|${organization}`).digest("hex")}`;
    assert.equal(claudeQuotaId({ root, accountId: account }, new Map([[id, {}]])), id);
    assert.equal(claudeQuotaId({ root, accountId: account }, new Map()), null);
  });
});

it("returns a readable error for an invalid plan", async () => {
  let handler;
  registerWorkRouterTools((name, config, run) => { assert.equal(config.annotations.readOnlyHint, true); handler = run; }, { caller: "claude", load: async () => ({ workers: [], quotaAvailable: true }) });
  const failed = await handler({ tasks: [task("a", "docs", { dependsOn: ["a"] })] });
  assert.equal(failed.isError, true);
  assert.equal(failed.structuredContent.error.code, "WORK_PLAN_INVALID");
});
