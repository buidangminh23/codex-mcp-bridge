import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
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
    assert.deepEqual(agents(planWork({ tasks: [task("a", "backend", { files: ["api"] }), task("b", "frontend", { files: ["ui"] }), task("c", "research")], workers: all })), ["codex", "claude", "antigravity"]);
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

  it("gives a backend review to another agent before the strict backend order", () => {
    const tasks = [task("a"), task("check", "backend", { reviewOf: "a" })];
    const [, review] = planWork({ tasks, workers: all });
    assert.equal(review.agent, "claude");
    assert.match(review.reason, /codex wrote the work under review/);
    const [, fallback] = planWork({ tasks, workers: [all[0], worker("codex", "codex", quota(0)), all[2]] });
    assert.equal(fallback.agent, "antigravity");
    assert.match(fallback.reason, /codex is out of quota; claude wrote the work under review/);
  });

  it("never lets load or low quota send a review back to its author", () => {
    const backend = (count) => Array.from({ length: count }, (_, index) => task(`b${index}`));
    for (const [count, left] of [[7, 80], [4, 15]]) {
      const rows = planWork({ tasks: [...backend(count), task("ui", "frontend"), task("rv", "review", { reviewOf: "ui" })], workers: [all[0], worker("codex", "codex", quota(left))] });
      const review = rows.find(({ taskId }) => taskId === "rv");
      assert.equal(review.agent, "codex");
      assert.doesNotMatch(review.reason, /own work/);
    }
    const [, self] = planWork({ tasks: [task("ui", "frontend"), task("rv", "review", { reviewOf: "ui" })], workers: [all[0], worker("codex", "codex", quota(0))] });
    assert.equal(self.agent, "claude");
    assert.match(self.reason, /no other agent has usable quota here, so the author reviews its own work/);
  });

  it("explains every better-placed agent that was skipped", () => {
    const [last] = planWork({ tasks: [task("a")], workers: [worker("claude", "claude", quota(0)), worker("codex", "codex", quota(0)), all[2]] });
    assert.match(last.reason, /codex is out of quota; claude is out of quota/);
    const [low] = planWork({ tasks: [task("a", "debugging")], workers: [worker("claude", "claude", quota(5)), worker("codex", "codex", quota(0)), all[2]] });
    assert.match(low.reason, /codex is out of quota; claude has only 5% quota left/);
    const busy = planWork({ tasks: Array.from({ length: 4 }, (_, index) => task(`t${index}`, "debugging")), workers: all }).find(({ agent }) => agent === "claude");
    assert.match(busy.reason, /codex already has 3 tasks in this plan/);
    assert.doesNotMatch(busy.reason, /low on quota| or /);
  });

  it("treats a stale empty window as empty until it resets and prefers live readings", () => {
    const empty = worker("codex", "codex", { ...quota(0, "2130-01-05T00:00:00.000Z"), stale: true });
    const second = worker("codex-acc2", "codex", quota(15));
    assert.equal(planWork({ tasks: [task("a")], workers: [all[0], empty, second] })[0].account, "codex-acc2");
    const [moved] = planWork({ tasks: [task("a")], workers: [all[0], empty] });
    assert.equal(moved.agent, "claude");
    assert.match(moved.reason, /codex is out of quota until 2130-01-05/);
    const old = worker("codex", "codex", { ...quota(90), stale: true });
    assert.equal(planWork({ tasks: [task("a")], workers: [old, second] })[0].account, "codex-acc2");
    const [penalized] = planWork({ tasks: [task("a", "debugging")], workers: [all[0], worker("codex", "codex", { ...quota(4), stale: true })] });
    assert.equal(penalized.agent, "claude");
    assert.match(penalized.reason, /codex has only 4% quota left \(last known\)/);
    const [mixed] = planWork({ tasks: [task("a", "debugging")], workers: [all[0], old, worker("codex-acc2", "codex", quota(5))] });
    assert.match(mixed.reason, /codex has only 5% quota left/);
  });

  it("names a signed-in account with more quota that this conversation cannot use", () => {
    const others = [{ id: "codex-acc2", agent: "codex", quota: quota(90), why: "plan from that account" }, { id: "claude-acc2", agent: "claude", quota: quota(40), why: "switch accounts" }];
    const [row] = planWork({ tasks: [task("a")], workers: [worker("claude", "claude", quota(10)), worker("codex", "codex", quota(0))], others });
    assert.equal(row.account, "claude");
    assert.match(row.reason, /the codex account this conversation can use is out of quota/);
    assert.deepEqual(row.notes.slice(0, 2), ["codex-acc2 has 90% quota left, but plan from that account", "claude-acc2 has 40% quota left, but switch accounts"]);
    const [wait] = planWork({ tasks: [task("a", "review")], workers: [worker("claude", "claude", quota(0))], others });
    assert.equal(wait.action, "wait");
    assert.match(wait.reason, /this conversation can use/);
    assert.equal(wait.notes.length, 2);
    const [plain] = planWork({ tasks: [task("a", "review")], workers: all, others });
    assert.equal(plain.notes, undefined);
  });

  it("names an account that could review independently when the author reviews its own work", () => {
    const tasks = [task("ui", "frontend", { files: ["ui"] }), task("rv", "review", { reviewOf: "ui" })];
    const workers = [worker("claude", "claude", quota(80)), worker("codex", "codex", quota(0))];
    const other = (value) => [{ id: "codex-acc2", agent: "codex", quota: value, why: "plan from that account" }];
    const [ui, review] = planWork({ tasks, workers, others: other(quota(60)) });
    assert.equal(review.agent, "claude");
    assert.match(review.reason, /author reviews its own work/);
    assert.deepEqual(review.notes, ["codex-acc2 has 60% quota left, but plan from that account"]);
    assert.equal(ui.notes, undefined);
    assert.match(planWork({ tasks, workers, others: other(null) })[1].notes.join(), /codex-acc2 has an unknown amount/);
    assert.equal(planWork({ tasks, workers, others: other(quota(0)) })[1].notes, undefined);
  });

  it("runs a writing task without files apart from every other writer", () => {
    const ids = (tasks) => scheduleWaves(tasks).map((wave) => wave.map(({ id }) => id));
    const api = { files: ["src/a.js"] };
    assert.deepEqual(ids([task("a"), task("b"), task("c", "docs", api)]), [["a"], ["b"], ["c"]]);
    assert.deepEqual(ids([task("a", "review"), task("b"), task("c", "research"), task("d", "architecture")]), [["a", "b", "c", "d"]]);
    assert.deepEqual(ids([task("a", "debugging", { files: [] }), task("b")]), [["a", "b"]]);
    assert.deepEqual(ids([task("a", "architecture", api), task("b")]), [["a"], ["b"]]);
    const rows = planWork({ tasks: [task("a"), task("b", "docs", api)], workers: all });
    assert.match(rows[0].notes.join(), /No files were listed/);
    assert.equal(rows[1].notes, undefined);
  });

  it("matches globs and absolute paths to the files they cover", () => {
    const apart = (left, right) => scheduleWaves([task("a", "docs", { files: [left] }), task("b", "docs", { files: [right] })]).length === 2;
    for (const [left, right] of [["src/**", "src/a.js"], ["src/*.js", "src/a.js"], ["**", "x.js"], ["src/{a,b}/x.js", "src/b"], ["C:\\repo\\src\\a.js", "src/a.js"], ["/repo/src/a.js", "src/a.js"],
      ["/src/a.js", "src/a.js"], ["/repo/src", "src/a.js"], ["/repo/src/**", "src/a.js"], ["C:/repo/src/a.js", "src"], ["/c/repo/a.js", "C:/repo/a.js"], ["file:///C:/repo/a.js", "C:/repo/a.js"],
      [" src/a.js", "src/a.js"], ["docs/\u00e9.md", "docs/e\u0301.md"], ["..", "src/a.js"], ["/repo/lib/a.js", "../lib/a.js"],
      ["C:/repo/**", "src/a.js"], ["C:/repo", "src/a.js"], ["C:/repo/*.js", "a.js"], ["/src/repo/**", "src/a.js"], ["C:/work/next.js/", "src/a.js"], ["~/repo", "src"], ["C:/", "src/a.js"], ["C:/work/.app", "src/a.js"]]) {
      assert.equal(apart(left, right), true, `${left} and ${right}`);
      assert.equal(apart(right, left), true, `${right} and ${left}`);
    }
    for (const [left, right] of [["src/**", "src-old/a.js"], ["/repo/my-src/a.js", "src/a.js"], ["/repo/src/ab.js", "src/a.js"], ["/one/a.js", "/two/a.js"], ["C:/repo/api/**", "C:/repo/ui/**"], ["C:/repo/api", "C:/repo/ui/a.js"]]) assert.equal(apart(left, right), false, `${left} and ${right}`);
    const mixed = scheduleWaves([task("a", "docs", { files: ["/one/a.js"] }), task("b", "docs", { files: ["/two/a.js"] }), task("c", "docs", { files: ["a.js"] })]);
    assert.deepEqual(mixed.map((wave) => wave.map(({ id }) => id)), [["a", "b"], ["c"]]);
  });

  it("plans the largest allowed input quickly", () => {
    const pad = (text) => text + "x/y".repeat(200).slice(0, 496 - text.length) + "z.js";
    const tasks = Array.from({ length: 30 }, (_, index) => task(`t${index}`, "docs", { files: Array.from({ length: 200 }, (__, file) => pad(`${index % 2 ? "C:/repo/" : ""}src/t${index}/f${file}/`)) }));
    assert.equal(tasks[1].files[0].length, 500);
    const started = performance.now();
    assert.equal(scheduleWaves(tasks).length, 1);
    assert.ok(performance.now() - started < 500);
  });

  it("keeps reasoning-heavy work off light models and says when it raised one", () => {
    const [review] = planWork({ tasks: [task("a", "review", { difficulty: "mechanical" })], workers: all });
    assert.deepEqual([review.model, review.effort], ["opus", "low"]);
    assert.match(review.notes.join(), /review work uses at least the complex model tier/);
    const [fix] = planWork({ tasks: [task("a", "debugging", { difficulty: "routine" })], workers: all });
    assert.deepEqual([fix.model, fix.effort], ["gpt-7-top", "medium"]);
    const [design] = planWork({ tasks: [task("a", "architecture")], workers: all });
    assert.deepEqual([design.model, design.notes], ["opus", undefined]);
    assert.equal(planWork({ tasks: [task("a", "docs", { difficulty: "mechanical", files: ["a"] })], workers: all })[0].model, "haiku");
  });

  it("tells the agent to omit the model when none could be chosen", () => {
    const route = { tool: "delegate_to_codex", modelApplied: true, how: "Pass this model and effort with a fresh requestId." };
    const [row] = planWork({ tasks: [task("a")], workers: [worker("codex", "codex", quota(80), { catalog: [], route })] });
    assert.deepEqual([row.model, row.route.tool, row.route.modelApplied], [null, "delegate_to_codex", false]);
    assert.match(row.route.how, /Omit the model/);
    assert.equal(route.modelApplied, true);
  });

  it("keeps the approval mark on irreversible work that has to wait", () => {
    const [row, ask] = [quota(0), quota(80)].map((value) => planWork({ tasks: [task("a", "backend", { irreversible: true })], workers: [worker("codex", "codex", value)] })[0]);
    assert.deepEqual([row.action, row.needsApproval], ["wait", true]);
    assert.match(row.reason, /still needs the user's approval/);
    assert.deepEqual([ask.action, ask.needsApproval], ["ask_user", true]);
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
    assert.equal((await readQuota({ request: response("not json") })).size, 0);
    assert.equal((await readQuota({ request: async () => new Response("", { status: 500 }) })).size, 0);
    assert.equal((await readQuota({ request: async () => { throw new DOMException("slow", "TimeoutError"); } })).size, 0);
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
    const options = { env, accounts: {}, quota: async () => new Map([[id, quota(33)]]), antigravityModels: async () => ["gemini-9-x-high"] };
    const { workers } = await readWorkers({ caller: "claude", ...options });
    assert.deepEqual(workers.map(({ id: name }) => name), ["claude", "codex", "codex-acc2"]);
    config.mcpServers["antigravity-bridge"] = { args: ["/pkg/src/mcp-supervisor.mjs", "antigravity-bridge.mjs"] };
    fs.writeFileSync(path.join(home, ".claude.json"), JSON.stringify(config));
    assert.deepEqual((await readWorkers({ caller: "claude", ...options })).workers.at(-1).route.surface, "desktop");
    for (const models of [[], ["sign", "claude-x-high"]]) {
      const missing = await readWorkers({ caller: "claude", ...options, antigravityModels: async () => models });
      assert.equal(missing.workers.some(({ agent }) => agent === "antigravity"), false);
      const [row] = planWork({ tasks: [task("a", "research")], ...missing });
      assert.match(row.reason, /antigravity is not available here/);
      assert.equal((await readWorkers({ caller: "antigravity", ...options, antigravityModels: async () => models })).workers.at(-1).id, "antigravity");
    }
    const geminis = (...values) => async () => new Map(values.map((value, index) => [`antigravity@${index}`, { windows: { geminiPro: { remaining: value, resetsAt: null } }, stale: false }]));
    assert.equal(headroom((await readWorkers({ caller: "claude", ...options, quota: geminis(0, 0) })).workers.at(-1).quota).remaining, 0);
    assert.equal((await readWorkers({ caller: "claude", ...options, quota: geminis(0, 50) })).workers.at(-1).quota, null);
    assert.equal(workers[1].quota.windows.weekly.remaining, 33);
    assert.equal(workers[2].route.server, "codex-bridge-acc2");
    assert.deepEqual(workers.length + (await readWorkers({ caller: "claude", ...options })).others.length, 4);
    assert.deepEqual((await readWorkers({ caller: "claude", ...options })).others.map(({ id: name }) => name), ["codex-acc3"]);
    const fromCodex = await readWorkers({ caller: "codex", ...options });
    assert.deepEqual(fromCodex.workers.map(({ id: name }) => name), ["codex"]);
    assert.deepEqual(fromCodex.others.map(({ id: name }) => name), ["codex-acc2", "codex-acc3"]);
    fs.copyFileSync(path.join(home, ".codex", "auth.json"), path.join(home, ".codex-acc3", "auth.json"));
    assert.deepEqual((await readWorkers({ caller: "codex", ...options })).others.map(({ id: name }) => name), ["codex-acc2"]);
    const signedIn = { status: "verified", fingerprint: "f", accountId: "a", root: home };
    const twice = await readWorkers({ caller: "codex", ...options, accounts: { claude: signedIn, claudeProfiles: [signedIn] } });
    assert.deepEqual(twice.workers.map(({ id: name }) => name), ["claude", "codex"]);
    const outbound = await readWorkers({ caller: "antigravity", ...options, accounts: { claude: signedIn, claudeProfiles: [] } });
    assert.deepEqual(outbound.workers.map(({ agent, route }) => [agent, route.target]), [["claude", "claude"], ["codex", "codex"], ["antigravity", undefined]]);
    fs.writeFileSync(path.join(home, ".codex", "auth.json"), JSON.stringify({ OPENAI_API_KEY: null, auth_mode: "apikey" }));
    const own = (await readWorkers({ caller: "codex", ...options })).workers;
    assert.deepEqual(own.map(({ id: name, quota: value }) => [name, value]), [["codex", null]]);
  });

  it("keeps the Claude account that receives the work and lists the others once", async (t) => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "work-router-accounts-"));
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    const account = (name, digit, parent = "") => ({ status: "verified", fingerprint: name, accountId: `${digit.repeat(8)}-1111-4111-8111-111111111111`, root: path.join(home, parent, name) });
    const main = account("Claude", "1");
    const second = account("Claude-Acc2", "2");
    const organization = "22222222-2222-4222-8222-222222222222";
    for (const item of [main, second]) fs.mkdirSync(path.join(item.root, "claude-code-sessions", item.accountId, organization), { recursive: true });
    const key = ({ accountId }) => `claude@${createHash("sha256").update(`${accountId}|${organization}`).digest("hex")}`;
    const read = (caller, extra = {}) => readWorkers({ caller, env: { HOME: home, USERPROFILE: home, CODEX_HOME: path.join(home, ".codex") }, accounts: { claude: main, claudeProfiles: [account("Claude-Acc2", "2", "copy"), second] },
      quota: async () => new Map([[key(main), quota(10)], [key(second), quota(40)]]), antigravityModels: async () => [], ...extra });
    const view = ({ workers, others }) => [workers, others].map((list) => list.filter(({ agent }) => agent === "claude").map(({ id, quota: value }) => [id, value.windows.weekly.remaining]));
    for (const caller of ["codex", "antigravity"]) assert.deepEqual(view(await read(caller)), [[["claude", 10]], [["claude-acc2", 40]]]);
    assert.deepEqual(view(await read("claude", { claudeFingerprint: "Claude-Acc2" })), [[["claude-acc2", 40]], [["claude", 10]]]);
    assert.deepEqual((await read("claude")).others, []);
    const signedOut = { accounts: { claude: { status: "signed_out" }, claudeProfiles: [second] } };
    assert.deepEqual(view(await read("codex", signedOut)), [[], [["claude-acc2", 40]]]);
    assert.deepEqual(view(await read("antigravity", signedOut)), [[["claude-acc2", 40]], []]);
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

describe("plan_work tool", () => {
  const plan = async (workers, quotaAvailable = true, others = []) => {
    let handler;
    registerWorkRouterTools((name, config, run) => { handler = run; }, { caller: "claude", load: async () => ({ workers, others, quotaAvailable }) });
    return (await handler({ tasks: [task("a")] })).structuredContent;
  };

  it("reports quota as live only when every account was read", async () => {
    const codex = worker("codex", "codex", quota(50));
    const unread = worker("claude", "claude", null);
    assert.equal((await plan([codex])).quota, "live");
    assert.match((await plan([codex, unread])).quota, /^partial: .*claude/);
    assert.match((await plan([unread])).quota, /^unavailable: Quota Control is running/);
    assert.match((await plan([unread], false)).quota, /^unavailable: Quota Control is not running/);
  });

  it("passes the accounts this conversation cannot use on to the plan", async () => {
    const others = [{ id: "codex-acc2", agent: "codex", quota: quota(90), why: "plan from that account" }];
    const { assignments } = await plan([worker("codex", "codex", quota(30))], true, others);
    assert.ok(assignments[0].notes.includes("codex-acc2 has 90% quota left, but plan from that account"));
  });

  it("rejects unknown task fields by name", async (t) => {
    const server = new McpServer({ name: "router", version: "1.0.0" });
    registerWorkRouterTools((...args) => server.registerTool(...args), { caller: "claude", load: async () => ({ workers: [worker("codex", "codex", quota(50))], quotaAvailable: true }) });
    const client = new Client({ name: "test", version: "1.0.0" });
    const [left, right] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(left), client.connect(right)]);
    t.after(() => client.close());
    const call = (extra) => client.callTool({ name: "plan_work", arguments: { tasks: [task("api"), task("ui", "frontend", extra)] } });
    const failed = await call({ depends_on: ["api"], isIrreversible: true });
    assert.equal(failed.isError, true);
    assert.match(failed.content[0].text, /Task ui has unknown fields: depends_on, isIrreversible/);
    assert.equal((await call({ dependsOn: ["api"] })).isError, undefined);
  });
});
