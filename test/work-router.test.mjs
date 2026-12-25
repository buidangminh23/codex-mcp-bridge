import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { chooseAntigravityModel, chooseClaudeModel, chooseCodexModel, buildPlan, headroom, planWork, quotaStatus, scheduleWaves } from "../src/work-router.mjs";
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
    const busy = planWork({ tasks: Array.from({ length: 4 }, (_, index) => task(`t${index}`, "debugging", { files: [`src/${index}`] })), workers: all }).find(({ agent }) => agent === "claude");
    assert.match(busy.reason, /codex already has 3 tasks in this wave/);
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
    for (const kind of ["tests", "visual"]) assert.deepEqual(ids([task("a", kind), task("b", "docs", api)]), [["a"], ["b"]], kind);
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
    const fastest = (input, waves) => Math.min(...Array.from({ length: 3 }, () => {
      const started = performance.now();
      assert.equal(new Set(planWork({ tasks: input, workers: all }).map(({ wave }) => wave)).size, waves);
      return performance.now() - started;
    }));
    assert.ok(fastest(tasks, 1) < 300);
    const repeated = (name) => Array.from({ length: 30 }, (_, index) => task(`t${index}`, "docs", { files: Array.from({ length: 200 }, (__, file) => name(index, `${index}x${file}`).slice(0, 495) + "z.js") }));
    for (const [name, waves] of [
      [(index, own) => index % 2 ? `/t/${own}/${"a/".repeat(250)}` : `a/b${own}/${"a/".repeat(250)}`, 1],
      [(index, own) => index ? `/t/${own}/${"a/".repeat(250)}` : `a/b${own}/${"a/".repeat(250)}`, 1],
      [(index, own) => index ? `a/b${own}/${"a/".repeat(250)}` : `/t/${own}/${"a/".repeat(250)}`, 1],
      [(index, own) => `${index % 2 ? "/x/" : ""}${"a/".repeat(240)}b${own}`, 1],
    ]) {
      const input = repeated(name);
      const took = fastest(input, waves);
      assert.ok(took < 300, `${input[1].files[0].slice(0, 20)} took ${took} ms`);
    }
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
    const [plan] = planWork({ tasks: [task("a", "architecture", { difficulty: "routine" })], workers: all });
    assert.deepEqual([plan.model, plan.effort], ["opus", "medium"]);
    assert.match(plan.notes.join(), /architecture work uses at least the complex model tier/);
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
    const rows = planWork({ tasks: Array.from({ length: 6 }, (_, index) => task(`t${index}`, "debugging", { files: [`src/${index}`] })), workers: all.map((item) => ({ ...item, quota: null })) });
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
    const { workers: shared } = await readWorkers({ caller: "claude", ...options, quota: geminis(0, 50) });
    assert.equal(shared.at(-1).quota, null);
    const status = quotaStatus(shared, true);
    assert.match(status, /^partial: .*no current reading for claude, codex, codex-acc2, and reads several accounts for antigravity and cannot tell which one the app uses$/);
    assert.match(planWork({ tasks: [task("a", "research")], workers: shared })[0].reason, /several antigravity accounts are signed in, so the quota of the one in use is unknown/);
    assert.match(quotaStatus([shared.at(-1)], true), /^partial: Quota Control is running but reads several accounts for antigravity/);
    const staleGeminis = async () => new Map([...await geminis(20, 50)()].map(([key, value]) => [key, { ...value, stale: true }]));
    assert.match(quotaStatus((await readWorkers({ caller: "claude", ...options, quota: staleGeminis })).workers, true), /^unavailable: .*no current reading for any account/);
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
    const stale = worker("codex", "codex", { ...quota(70), stale: true });
    assert.match((await plan([stale])).quota, /^unavailable: .*no current reading for any account/);
    assert.match((await plan([stale, worker("claude", "claude", quota(50))])).quota, /^partial: .*for codex$/);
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
    const again = await call({ size: "large", area: "backend", status: "failed", failure: "poor_result", doneBy: { agent: "codex", account: "codex", model: "gpt-7-day" } });
    assert.deepEqual([again.structuredContent.assignments[1].model, again.structuredContent.summary.toDo], ["gpt-7-top", 2]);
    assert.equal((await call({ status: "done", doneBy: { agent: "codex", acount: "codex" } })).isError, true);
    const incomplete = await call({ status: "failed", doneBy: { agent: "codex" } });
    assert.match(incomplete.content[0].text, /Task ui is failed, so it needs failure/);
  });
});

const agentOf = (account) => account.split("-")[0];
const reading = (account, remaining) => remaining === null ? null : { windows: { weekly: { remaining, resetsAt: null }, ...(agentOf(account) === "claude" ? { fable: { remaining, resetsAt: null } } : {}) } };
const team = (levels) => Object.entries(levels).map(([account, remaining]) => worker(account, agentOf(account), reading(account, remaining)));
const FULL = { claude: 80, codex: 80, antigravity: 80 };
const job = (id, work, extra = {}) => {
  const [kind, difficulty = "complex"] = work.split("/");
  return { id, title: id, kind, difficulty, ...(["review", "research", "architecture"].includes(kind) ? {} : { files: [`src/${id}`] }), ...extra };
};
const failed = (failure, account, model, extra = {}) => ({ status: "failed", failure, doneBy: { agent: agentOf(account), account, ...(model ? { model } : {}) }, ...extra });
const done = (account, model, extra = {}) => ({ status: "done", doneBy: { agent: agentOf(account), account, ...(model ? { model } : {}) }, ...extra });
const many = (count, work, extra = () => ({})) => Array.from({ length: count }, (_, index) => job(`t${index}`, work, extra(index)));
const oneFile = () => ({ files: ["src/core.js"] });
const show = ({ taskId, wave, action, account, model: name }) => `${taskId} ${wave} ${action} ${account ?? "-"} ${name ?? "-"}`;
const usage = ({ summary }) => Object.fromEntries(summary.perAccount.map(({ account, tasks }) => [account, tasks]));

describe("planning again", () => {
  const workers = team(FULL);

  it("leaves finished tasks out and uses them as dependencies and authors", () => {
    const { assignments, summary } = buildPlan({ workers, tasks: [job("api", "backend", done("claude")), job("ui", "frontend", { dependsOn: ["api"] }), job("rv", "review", { reviewOf: "api" })] });
    assert.deepEqual(assignments.map(show), ["ui 1 dispatch claude opus", "rv 1 dispatch codex gpt-7-top"]);
    assert.deepEqual([summary.waves, summary.toDo, summary.done], [1, 2, 1]);
    const finished = buildPlan({ workers: [], tasks: [job("api", "backend", done("codex"))] });
    assert.deepEqual([finished.assignments, finished.summary.waves, finished.summary.toDo, finished.summary.done], [[], 0, 0, 1]);
  });

  it("frees the files of a finished task and waits for the new attempt of a failed one", () => {
    const rows = planWork({ workers, tasks: [job("a", "backend", { files: ["x"], ...done("codex") }), job("b", "backend", { files: ["x"], ...failed("error", "codex") }), job("c", "docs", { dependsOn: ["b"] })] });
    assert.deepEqual(rows.map(({ taskId, wave }) => [taskId, wave]), [["b", 1], ["c", 2]]);
  });

  it("excludes the account that ran out for that task only", () => {
    const two = team({ ...FULL, "codex-acc2": 30 });
    const { assignments, summary } = buildPlan({ workers: two, tasks: [job("a", "backend", failed("quota", "codex")), job("b", "backend")] });
    assert.deepEqual(assignments.map(({ account }) => account), ["codex-acc2", "codex"]);
    assert.match(summary.warnings.join(), /codex ran out of quota on a, but its reading still shows 80% left/);
    const [moved] = planWork({ workers, tasks: [job("a", "backend", failed("quota", "codex"))] });
    assert.equal(moved.agent, "claude");
    assert.match(moved.reason, /codex ran out of quota on the last attempt/);
    const [wait] = planWork({ workers: team({ codex: 50 }), tasks: [job("a", "backend", failed("quota", "codex"))] });
    assert.equal(wait.action, "wait");
    assert.match(wait.reason, /send this task without status once that account has quota again/);
  });

  it("puts another allowed route before one that failed", () => {
    const [docs] = planWork({ workers, tasks: [job("a", "docs", failed("error", "claude"))] });
    assert.equal(docs.agent, "antigravity");
    assert.match(docs.reason, /the claude route failed on the last attempt/);
    assert.equal(docs.fallback.agent, "codex");
    const [api] = planWork({ workers, tasks: [job("a", "backend", failed("error", "codex"))] });
    assert.equal(api.account, "codex");
    assert.match(api.reason, /this route failed on the last attempt, but the rules leave no other usable route/);
    const rows = planWork({ workers: team({ claude: 80, codex: 80 }), tasks: [job("a", "backend", done("codex")), job("rv", "review", { reviewOf: "a", ...failed("error", "claude") })] });
    assert.deepEqual([rows[0].agent, rows[0].fallback], ["claude", null]);
    assert.match(rows[0].fallbackReason, /Only codex, the author/);
  });

  it("warns when the failed account is not named or not known", () => {
    const warnings = (doneBy) => buildPlan({ workers: team({ ...FULL, "codex-acc2": 80 }), tasks: [job("a", "backend", { status: "failed", failure: "error", doneBy })] }).summary.warnings.join();
    assert.match(warnings({ agent: "codex" }), /a failed on codex, but doneBy.account is missing/);
    assert.match(warnings({ agent: "codex", account: "codex-old" }), /codex-old, which is not signed in here/);
    assert.equal(warnings({ agent: "codex", account: "codex" }), "");
  });

  it("warns about a finished review of work that runs again", () => {
    const { summary } = buildPlan({ workers, tasks: [job("a", "backend", failed("poor_result", "codex", "gpt-7-day")), job("rv", "review", { reviewOf: "a", ...done("claude") })] });
    assert.match(summary.warnings.join(), /rv is done, but a still has to run/);
  });

  it("rejects incomplete history by task id", () => {
    const plan = (...tasks) => () => planWork({ workers, tasks });
    assert.throws(plan(job("a", "docs", { status: "failed", doneBy: { agent: "codex" } })), /Task a is failed, so it needs failure/);
    assert.throws(plan(job("a", "docs", { status: "done" })), /Task a is done, so it needs doneBy.agent/);
    assert.throws(plan(job("a", "docs", { status: "failed", failure: "error", doneBy: {} })), /Task a is failed, so it needs doneBy.agent/);
    assert.throws(plan(job("a", "docs", { ...done("codex"), failure: "error" })), /Task a is done, so it cannot have a failure/);
    assert.throws(plan(job("a", "docs", { doneBy: { agent: "codex" } })), /Task a has doneBy but no status/);
    assert.throws(plan(job("a", "docs", { status: "done", doneBy: { agent: "claude", account: "codex" } })), /account codex, which belongs to codex/);
    assert.throws(plan(job("a", "docs", { ...done("codex"), dependsOn: ["gone"] })), /Task a depends on gone/);
  });
});

describe("escalation", () => {
  const retry = (work, account, name, levels = FULL, extra = {}) => planWork({ workers: team(levels), tasks: [job("a", work, { ...failed("poor_result", account, name), ...extra })] })[0];

  it("goes up one model tier at a time", () => {
    for (const [work, account, from, to] of [["docs/mechanical", "claude", "haiku", "sonnet"], ["docs/routine", "claude", "sonnet", "opus"], ["docs/complex", "claude", "claude-opus-5-6", "fable"],
      ["backend/mechanical", "codex", "gpt-5-light", "gpt-7-day"], ["backend/routine", "codex", "gpt-7-day", "gpt-7-top"], ["research/routine", "antigravity", "gemini-9-x-low", "gemini-9-x-high"]]) {
      const row = retry(work, account, from);
      assert.deepEqual([row.action, row.agent, row.model], ["dispatch", agentOf(account), to]);
      assert.ok(row.reason.includes(`raised from ${from} to ${to} because the previous result was poor`), row.reason);
    }
  });

  it("starts from the difficulty when the previous model is unknown and never goes below it", () => {
    assert.equal(retry("docs/routine", "claude").model, "opus");
    assert.equal(retry("backend/mechanical", "codex", "gpt-forgotten").model, "gpt-7-day");
    assert.equal(retry("review/mechanical", "claude").model, "fable");
    assert.equal(retry("docs/critical", "claude", "haiku").model, "fable");
  });

  it("moves to the next agent at its strongest model from the top tier", () => {
    const next = retry("frontend", "claude", "fable");
    assert.deepEqual([next.agent, next.model], ["antigravity", "gemini-9-x-high"]);
    assert.match(next.reason, /claude has no stronger model left here/);
    const last = retry("frontend", "antigravity", "gemini-9-x-high");
    assert.deepEqual([last.agent, last.model, last.effort], ["codex", "gpt-7-top", "xhigh"]);
    const noFable = planWork({ workers: [worker("claude", "claude", quota(80)), ...team({ codex: 80 })], tasks: [job("a", "docs", failed("poor_result", "claude", "claude-opus-5-6"))] });
    assert.equal(noFable[0].agent, "codex");
  });

  it("asks the user when no stronger option is left, also when backend rules forbid the next agent", () => {
    for (const row of [retry("frontend", "codex", "gpt-7-top"), retry("backend", "codex", "gpt-7-top"), retry("docs", "claude", "fable", { claude: 80 })]) {
      assert.deepEqual([row.action, row.agent, row.fallback], ["ask_user", null, null]);
      assert.match(row.reason, /every stronger option was used/);
    }
    assert.match(retry("frontend", "codex", "gpt-7-top").reason, /claude and antigravity come before codex in the order and count as used/);
    assert.match(retry("backend", "codex", "gpt-7-top").reason, /only the user can move it to another agent/);
    assert.deepEqual([retry("backend", "codex", "gpt-7-top", { ...FULL, codex: 0 })].map(({ agent, model: name }) => [agent, name]), [["claude", "fable"]]);
  });

  it("waits for a stronger option that is only out of quota", () => {
    const row = retry("frontend", "claude", "fable", { claude: 80, codex: 0 });
    assert.equal(row.action, "wait");
    assert.match(row.reason, /Every stronger option than the previous result is out of quota/);
  });

  it("never escalates a review to the author while another agent is usable", () => {
    const rows = planWork({ workers: team({ claude: 80, codex: 80 }), tasks: [job("w", "backend", done("codex")), job("rv", "review", { reviewOf: "w", ...failed("poor_result", "claude", "fable") })] });
    assert.deepEqual(rows.map(show), ["rv 1 ask_user - -"]);
  });
});

describe("capacity", () => {
  it("splits parallel work in proportion to the remaining quota", () => {
    for (const [levels, count, expected] of [[{ codex: 100, "codex-acc2": 21 }, 10, [8, 2]], [{ codex: 40, "codex-acc2": 10 }, 5, [4, 1]], [{ codex: 50, "codex-acc2": 50 }, 6, [3, 3]], [{ codex: null, "codex-acc2": null }, 4, [2, 2]]]) {
      const plan = buildPlan({ workers: team(levels), tasks: many(count, "backend") });
      assert.deepEqual(Object.values(usage(plan)), expected);
    }
  });

  it("keeps a serial chain with its best agent and account", () => {
    for (const [work, account] of [["debugging", "codex"], ["frontend", "claude"]]) {
      const rows = planWork({ workers: team({ ...FULL, "codex-acc2": 21 }), tasks: many(6, work, oneFile) });
      assert.deepEqual([...new Set(rows.map((row) => row.account))], [account]);
      assert.equal(rows.at(-1).wave, 6);
    }
  });

  it("keeps critical work off a low account when an allowed one is left", () => {
    const rows = planWork({ workers: team({ codex: 1, "codex-acc2": 25, claude: 80 }), tasks: many(4, "backend/critical") });
    assert.deepEqual([...new Set(rows.map(({ account }) => account))], ["codex-acc2"]);
    assert.equal(planWork({ workers: team({ codex: 10, claude: 80 }), tasks: [job("a", "backend/critical")] })[0].account, "codex");
    assert.deepEqual([...new Set(agents(planWork({ workers: team({ codex: 10, claude: 80 }), tasks: many(8, "tests/critical") })))], ["claude"]);
  });

  it("warns about an account planned beyond its quota without blocking it", () => {
    const { assignments, summary } = buildPlan({ workers: team({ codex: 12, claude: 80 }), tasks: many(3, "backend", () => ({ size: "large" })) });
    assert.ok(assignments.every(({ action, account }) => action === "dispatch" && account === "codex"));
    assert.deepEqual(summary.perAccount, [{ account: "codex", agent: "codex", tasks: 3, estimatedShare: 30, remainingPercent: 12 }, { account: "claude", agent: "claude", tasks: 0, estimatedShare: 0, remainingPercent: 80 }]);
    assert.deepEqual(summary.warnings, ["codex is planned for about 30% of its quota but has 12% left; claude has more room, about 80% after this plan."]);
    assert.match(buildPlan({ workers: team({ codex: 1 }), tasks: [job("a", "backend")] }).summary.warnings[0], /no other account here has more room/);
  });

  it("counts size and difficulty and makes no claim about unknown quota", () => {
    const share = (extra) => buildPlan({ workers: team({ codex: 80 }), tasks: [job("a", "backend/routine", extra)] }).summary.perAccount[0].estimatedShare;
    assert.deepEqual([share({ size: "small" }), share({}), share({ size: "medium" }), share({ size: "large" })], [1, 2, 2, 4]);
    const unknown = buildPlan({ workers: team({ codex: null }), tasks: many(30, "backend/critical", () => ({ size: "large" })) }).summary;
    assert.deepEqual([unknown.perAccount[0].estimatedShare, unknown.perAccount[0].remainingPercent, unknown.warnings], [null, null, []]);
  });
});

describe("fallback, area and summary", () => {
  it("names the next usable route for each row", () => {
    const [ui] = planWork({ workers: team(FULL), tasks: [job("a", "frontend")] });
    assert.deepEqual(ui.fallback, { agent: "antigravity", account: "antigravity", model: "gemini-9-x-high", effort: "high", route: { tool: "antigravity" } });
    const [api] = planWork({ workers: team({ ...FULL, "codex-acc2": 30 }), tasks: [job("a", "backend")] });
    assert.equal(api.fallback.account, "codex-acc2");
    const [strict] = planWork({ workers: team(FULL), tasks: [job("a", "backend")] });
    assert.equal(strict.fallback, null);
    assert.match(strict.fallbackReason, /Backend work stays on codex while it has quota.*failure "quota"/);
    const [alone] = planWork({ workers: team({ claude: 80 }), tasks: [job("a", "docs")] });
    assert.match(alone.fallbackReason, /No other account here has usable quota/);
    const [ask] = planWork({ workers: team(FULL), tasks: [job("a", "docs", { irreversible: true })] });
    assert.deepEqual([ask.action, ask.fallback.agent], ["ask_user", "antigravity"]);
  });

  it("lets the area decide the order for debugging and tests only", () => {
    const busy = team({ ...FULL, codex: 5 });
    for (const kind of ["debugging", "tests"]) {
      const [api, ui, plain] = ["backend", "frontend", undefined].map((area) => planWork({ workers: busy, tasks: [job("a", kind, area ? { area } : {})] })[0]);
      assert.deepEqual([api.agent, ui.agent, plain.agent], ["codex", "claude", "claude"]);
      assert.match(api.reason, /the backend area decided the order/);
      assert.match(ui.reason, /the frontend area decided the order/);
      assert.doesNotMatch(plain.reason, /area/);
    }
    for (const [kind, area, agent] of [["backend", "frontend", "codex"], ["frontend", "backend", "claude"], ["docs", "backend", "claude"]]) assert.equal(planWork({ workers: team(FULL), tasks: [job("a", kind, { area })] })[0].agent, agent);
  });

  it("echoes dependencies and says what to check before the next wave", () => {
    const { assignments, summary } = buildPlan({ workers: team(FULL), tasks: [job("a", "backend", { files: ["a", "b", "c", "d", "e"] }), job("rv", "review", { reviewOf: "a", dependsOn: ["a"] }), job("q", "research"), task("z", "docs"), job("n", "tests", { files: [] })] });
    const row = Object.fromEntries(assignments.map((item) => [item.taskId, item]));
    assert.deepEqual([row.a.dependsOn, row.rv.dependsOn, row.rv.reviewOf], [[], ["a"], "a"]);
    assert.equal(row.a.checkBeforeNext, "Check that its tests pass and that only the listed files changed: a, b, c and 2 more.");
    assert.equal(row.rv.checkBeforeNext, "Check that every finding of this review was fixed or answered in a.");
    assert.match(row.q.checkBeforeNext, /answers the task and that it changed no files/);
    assert.match(row.z.checkBeforeNext, /which files it changed, because none were listed/);
    assert.match(row.n.checkBeforeNext, /changed no files/);
    assert.deepEqual([summary.waves, summary.toDo, summary.done, summary.warnings], [2, 5, 0, []]);
  });

  it("warns that a review without reviewOf cannot be kept from its author", () => {
    const { summary } = buildPlan({ workers: team(FULL), tasks: [job("ui", "frontend"), job("rv", "review", { dependsOn: ["ui"] })] });
    assert.match(summary.warnings.join(), /rv is a review without reviewOf, so the plan cannot keep it away from the author of ui/);
  });
});

const outage = { claude: 0, codex: 0, antigravity: 0 };
const pair = { claude: 80, codex: 100, "codex-acc2": 21 };
const T = "gpt-7-top", D = "gpt-7-day", L = "gpt-5-light", G = "gemini-9-x-high", g = "gemini-9-x-low";
const scenarios = [
  ["full-stack feature", FULL, [job("contract", "architecture"), job("api", "backend", { dependsOn: ["contract"] }), job("ui", "frontend", { dependsOn: ["contract"] }), job("e2e", "tests/routine", { dependsOn: ["api", "ui"] }), job("guide", "docs/routine", { dependsOn: ["api"] }), job("rvApi", "review", { reviewOf: "api" }), job("rvUi", "review", { reviewOf: "ui" })],
    ["contract 1 dispatch claude opus", `api 2 dispatch codex ${T}`, "ui 2 dispatch claude opus", `e2e 3 dispatch codex ${D}`, "guide 3 dispatch claude sonnet", "rvApi 3 dispatch claude opus", `rvUi 3 dispatch codex ${T}`]],
  ["bug hunt then regression test", FULL, [job("find", "debugging", { files: [] }), job("fix", "backend", { dependsOn: ["find"] }), job("test", "tests/routine", { dependsOn: ["fix"] }), job("rv", "review/critical", { reviewOf: "fix" })],
    [`find 1 dispatch codex ${T}`, `fix 2 dispatch codex ${T}`, `test 3 dispatch codex ${D}`, "rv 3 dispatch claude fable"]],
  ["serial refactor of one file", FULL, many(5, "debugging", oneFile), Array.from({ length: 5 }, (_, index) => `t${index} ${index + 1} dispatch codex ${T}`)],
  ["serial frontend chain", FULL, many(4, "frontend", oneFile), Array.from({ length: 4 }, (_, index) => `t${index} ${index + 1} dispatch claude opus`)],
  ["research then build", FULL, [job("read", "research/routine"), job("api", "backend", { dependsOn: ["read"] }), job("ui", "frontend", { dependsOn: ["read"] })], [`read 1 dispatch antigravity ${g}`, `api 2 dispatch codex ${T}`, "ui 2 dispatch claude opus"]],
  ["visual exploration", FULL, [job("mock", "visual/routine"), job("ui", "frontend", { dependsOn: ["mock"] })], [`mock 1 dispatch antigravity ${g}`, "ui 2 dispatch claude opus"]],
  ["only claude", { claude: 80 }, [job("api", "backend"), job("ui", "frontend/routine"), job("rv", "review", { reviewOf: "api" })], ["api 1 dispatch claude opus", "ui 1 dispatch claude sonnet", "rv 2 dispatch claude opus"]],
  ["only codex", { codex: 80 }, [job("ui", "frontend/mechanical"), job("plan", "architecture/routine")], [`ui 1 dispatch codex ${L}`, `plan 1 dispatch codex ${T}`]],
  ["only antigravity", { antigravity: 80 }, [job("api", "backend/critical"), job("ui", "docs/routine")], [`api 1 dispatch antigravity ${G}`, `ui 1 dispatch antigravity ${g}`]],
  ["two codex accounts at 100 and 21", pair, many(6, "backend"), [`t0 1 dispatch codex ${T}`, `t1 1 dispatch codex ${T}`, `t2 1 dispatch codex-acc2 ${T}`, `t3 1 dispatch codex ${T}`, `t4 1 dispatch codex ${T}`, `t5 1 dispatch codex ${T}`]],
  ["two claude accounts at 40 and 10", { claude: 40, "claude-acc2": 10 }, many(5, "frontend"), ["t0 1 dispatch claude opus", "t1 1 dispatch claude opus", "t2 1 dispatch claude-acc2 opus", "t3 1 dispatch claude opus", "t4 1 dispatch claude opus"]],
  ["two accounts of both agents", { claude: 100, "claude-acc2": 21, codex: 21, "codex-acc2": 100 }, [job("api", "backend"), job("ui", "frontend"), job("fix", "debugging"), job("rv", "review", { reviewOf: "api" })],
    [`api 1 dispatch codex-acc2 ${T}`, "ui 1 dispatch claude opus", `fix 1 dispatch codex-acc2 ${T}`, "rv 2 dispatch claude opus"]],
  ["a serial chain on 100 and 21", pair, many(3, "backend", oneFile), [`t0 1 dispatch codex ${T}`, `t1 2 dispatch codex ${T}`, `t2 3 dispatch codex ${T}`]],
  ["critical backend avoids the low account", { codex: 1, "codex-acc2": 40, claude: 80 }, many(2, "backend/critical"), [`t0 1 dispatch codex-acc2 ${T}`, `t1 1 dispatch codex-acc2 ${T}`]],
  ["critical backend stays on a low codex", { codex: 5, claude: 80 }, [job("a", "backend/critical")], [`a 1 dispatch codex ${T}`]],
  ["codex out", { ...FULL, codex: 0 }, [job("api", "backend"), job("rv", "review", { reviewOf: "api" }), job("test", "tests/routine", { dependsOn: ["api"] })], ["api 1 dispatch claude opus", `rv 2 dispatch antigravity ${G}`, "test 2 dispatch claude sonnet"]],
  ["claude out", { ...FULL, claude: 0 }, [job("ui", "frontend"), job("plan", "architecture"), job("rv", "review", { reviewOf: "ui" })], [`ui 1 dispatch antigravity ${G}`, `plan 1 dispatch codex ${T}`, `rv 2 dispatch codex ${T}`]],
  ["codex and claude out", { ...outage, antigravity: 80 }, [job("api", "backend"), job("ui", "frontend/routine")], [`api 1 dispatch antigravity ${G}`, `ui 1 dispatch antigravity ${g}`]],
  ["everyone out", outage, [job("api", "backend"), job("ship", "docs", { irreversible: true, dependsOn: ["api"] })], ["api 1 wait - -", "ship 2 wait - -"]],
  ["review of a review", FULL, [job("ui", "frontend"), job("rv", "review", { reviewOf: "ui" }), job("rv2", "review", { reviewOf: "rv" })], ["ui 1 dispatch claude opus", `rv 2 dispatch codex ${T}`, "rv2 3 dispatch claude opus"]],
  ["a backend review", FULL, [job("api", "backend"), job("rv", "backend", { reviewOf: "api" })], [`api 1 dispatch codex ${T}`, "rv 2 dispatch claude opus"]],
  ["a review under heavy load", { claude: 80, codex: 15 }, [...many(4, "backend"), job("ui", "frontend"), job("rv", "review/critical", { reviewOf: "ui" })], [...many(4, "backend").map(({ id }) => `${id} 1 dispatch codex ${T}`), "ui 1 dispatch claude opus", `rv 2 dispatch codex ${T}`]],
  ["dependency diamond", FULL, [job("a", "architecture"), job("b", "backend/routine", { dependsOn: ["a"] }), job("c", "frontend/routine", { dependsOn: ["a"] }), job("d", "tests/routine", { dependsOn: ["b", "c"] })], ["a 1 dispatch claude opus", `b 2 dispatch codex ${D}`, "c 2 dispatch claude sonnet", `d 3 dispatch codex ${D}`]],
  ["release needs approval", FULL, [job("test", "tests/mechanical"), job("ship", "docs/critical", { irreversible: true, dependsOn: ["test"] })], [`test 1 dispatch codex ${L}`, "ship 2 ask_user claude fable"]],
  ["four parallel bug hunts", FULL, many(4, "debugging"), [`t0 1 dispatch codex ${T}`, `t1 1 dispatch codex ${T}`, `t2 1 dispatch codex ${T}`, "t3 1 dispatch claude opus"]],
  ["unknown quota everywhere", { claude: null, codex: null }, many(2, "backend"), [`t0 1 dispatch codex ${T}`, `t1 1 dispatch codex ${T}`]],
  ["unknown quota on two codex accounts", { codex: null, "codex-acc2": null }, many(2, "backend"), [`t0 1 dispatch codex ${T}`, `t1 1 dispatch codex-acc2 ${T}`]],
  ["shared files split into waves", FULL, [job("a", "backend", { files: ["src/pay"] }), job("b", "frontend", { files: ["src/pay/ui.js"] }), job("c", "docs/mechanical", { files: ["docs"] })], [`a 1 dispatch codex ${T}`, "c 1 dispatch claude haiku", "b 2 dispatch claude opus"]],
  ["writers without files", FULL, [task("a"), task("b", "frontend")], [`a 1 dispatch codex ${T}`, "b 2 dispatch claude opus"]],
  ["backend tests on a low codex", { claude: 80, codex: 4 }, [job("a", "tests/routine", { area: "backend" }), job("b", "tests/routine")], [`a 1 dispatch codex ${D}`, "b 1 dispatch claude sonnet"]],
  ["frontend debugging", FULL, [job("a", "debugging", { area: "frontend" }), job("b", "debugging", { area: "backend" })], ["a 1 dispatch claude opus", `b 1 dispatch codex ${T}`]],
  ["backend debugging with codex out", { ...FULL, codex: 0 }, [job("a", "debugging", { area: "backend" })], ["a 1 dispatch claude opus"]],
  ["plan again after the first wave", FULL, [job("api", "backend", done("codex", T)), job("ui", "frontend", { dependsOn: ["api"] }), job("rv", "review", { reviewOf: "api" })], ["ui 1 dispatch claude opus", "rv 1 dispatch claude opus"]],
  ["quota failure with a second account", { ...FULL, "codex-acc2": 30 }, [job("api", "backend", failed("quota", "codex", T)), job("rv", "review", { reviewOf: "api" })], [`api 1 dispatch codex-acc2 ${T}`, "rv 2 dispatch claude opus"]],
  ["quota failure of the only codex account", FULL, [job("api", "backend", failed("quota", "codex", T)), job("rv", "review", { reviewOf: "api" })], ["api 1 dispatch claude opus", `rv 2 dispatch codex ${T}`]],
  ["quota failure of the last account", { claude: 30 }, [job("ui", "frontend", failed("quota", "claude", "opus"))], ["ui 1 wait - -"]],
  ["error with a second account", { ...FULL, "codex-acc2": 30 }, [job("api", "backend", failed("error", "codex", T))], [`api 1 dispatch codex-acc2 ${T}`]],
  ["error on a frontend route", FULL, [job("ui", "frontend/routine", failed("error", "claude", "sonnet"))], [`ui 1 dispatch antigravity ${g}`]],
  ["error on the only route", { claude: 80 }, [job("ui", "frontend/routine", failed("error", "claude", "sonnet"))], ["ui 1 dispatch claude sonnet"]],
  ["poor frontend result", FULL, [job("ui", "frontend/routine", failed("poor_result", "claude", "sonnet")), job("rv", "review", { reviewOf: "ui" })], ["ui 1 dispatch claude opus", `rv 2 dispatch codex ${T}`]],
  ["poor result at the top of claude", FULL, [job("ui", "frontend/critical", failed("poor_result", "claude", "fable")), job("rv", "review", { reviewOf: "ui" })], [`ui 1 dispatch antigravity ${G}`, "rv 2 dispatch claude opus"]],
  ["poor result at the top of the last agent", FULL, [job("ui", "frontend/critical", failed("poor_result", "codex", T))], ["ui 1 ask_user - -"]],
  ["poor backend result on the everyday model", FULL, [job("api", "backend/routine", failed("poor_result", "codex", D))], [`api 1 dispatch codex ${T}`]],
  ["poor backend result at the top of codex", FULL, [job("api", "backend", failed("poor_result", "codex", T)), job("ui", "frontend")], ["api 1 ask_user - -", "ui 1 dispatch claude opus"]],
  ["poor backend result with codex out", { ...FULL, codex: 0 }, [job("api", "backend", failed("poor_result", "codex", T))], ["api 1 dispatch claude fable"]],
  ["poor irreversible result", FULL, [job("ship", "docs/routine", failed("poor_result", "claude", "sonnet", { irreversible: true }))], ["ship 1 ask_user claude opus"]],
  ["poor review", FULL, [job("api", "backend", done("codex")), job("rv", "review", failed("poor_result", "claude", "opus", { reviewOf: "api" }))], ["rv 1 dispatch claude fable"]],
  ["poor review at the top of claude", FULL, [job("api", "backend", done("codex")), job("rv", "review", failed("poor_result", "claude", "fable", { reviewOf: "api" }))], [`rv 1 dispatch antigravity ${G}`]],
];

describe("scenarios", () => {
  it("covers at least forty plans", () => assert.ok(new Set(scenarios.map(([name]) => name)).size >= 40));
  for (const [name, levels, tasks, expected] of scenarios) it(name, () => assert.deepEqual(planWork({ tasks, workers: team(levels) }).map(show), expected));
});

describe("random plans", () => {
  const generator = (seed) => {
    let state = seed;
    return (limit) => {
      state = Math.imul(state ^ state >>> 15, state | 1);
      state ^= state + Math.imul(state ^ state >>> 7, state | 61);
      state = state + 0x6d2b79f5 | 0;
      return ((state ^ state >>> 14) >>> 0) % limit;
    };
  };
  const kinds = ["architecture", "backend", "frontend", "debugging", "review", "tests", "docs", "research", "visual"];
  const names = ["claude", "claude-acc2", "codex", "codex-acc2", "antigravity"];
  const models = { claude: ["haiku", "sonnet", "opus", "fable"], codex: [L, D, T], antigravity: [g, G] };
  const paths = ["src", "src/a.js", "src/b.js", "src/lib", "src/lib/x.js", "docs/a.md", "ui", "ui/x.css"];

  const randomPlan = (random) => {
    const one = (list) => list[random(list.length)];
    const accounts = names.filter(() => random(4));
    const workers = team(Object.fromEntries((accounts.length ? accounts : ["codex"]).map((account) => [account, one([null, 0, 0, 1, 10, 19, 20, 35, 60, 80, 100])])));
    const tasks = Array.from({ length: 1 + random(8) }, (_, index) => {
      const earlier = () => `t${random(index)}`;
      const account = one(names);
      const status = one([undefined, undefined, undefined, "done", "failed"]);
      return { id: `t${index}`, title: "x", kind: one(kinds), difficulty: one(["critical", "complex", "routine", "mechanical"]),
        ...(random(5) ? { files: Array.from({ length: random(3) }, () => one(paths)) } : {}),
        ...(index && !random(3) ? { dependsOn: [earlier()] } : {}), ...(index && !random(3) ? { reviewOf: earlier() } : {}),
        ...(random(6) ? {} : { irreversible: true }), ...(random(2) ? { size: one(["small", "medium", "large"]) } : {}), ...(random(2) ? { area: one(["backend", "frontend"]) } : {}),
        ...(status ? { status, doneBy: { agent: agentOf(account), ...(random(4) ? { account } : {}), ...(random(4) ? { model: one(models[agentOf(account)]) } : {}) } } : {}),
        ...(status === "failed" ? { failure: one(["quota", "poor_result", "error"]) } : {}) };
    });
    return { workers, tasks };
  };

  const covers = (left, right) => left === right || right.startsWith(`${left}/`);
  const writes = ({ kind, files }) => files ? files.length > 0 : !["review", "research", "architecture"].includes(kind);
  const overlap = (left, right) => writes(left) && writes(right) && (!left.files || !right.files || left.files.some((a) => right.files.some((b) => covers(a, b) || covers(b, a))));

  const checkRow = (row, input, plan) => {
    const item = input.tasks.find(({ id }) => id === row.taskId);
    const own = input.workers.filter(({ agent }) => agent === item.doneBy?.agent);
    const ranOut = item.failure === "quota" ? item.doneBy.account ?? (own.length === 1 ? own[0].id : null) : null;
    const usable = input.workers.filter(({ id, quota: value }) => id !== ranOut && headroom(value).remaining !== 0);
    const reviewed = input.tasks.find(({ id }) => id === item.reviewOf);
    const author = reviewed ? plan.assignments.find(({ taskId }) => taskId === reviewed.id)?.agent ?? reviewed.doneBy?.agent ?? null : null;
    const strict = item.kind === "backend" || ["debugging", "tests"].includes(item.kind) && item.area === "backend";
    const independent = usable.filter(({ agent }) => agent !== author);
    const allowed = independent.length ? independent : usable;
    const leader = ["codex", "claude", "antigravity"].find((agent) => allowed.some((entry) => entry.agent === agent));
    for (const choice of [row, row.fallback].filter((entry) => entry?.account)) {
      assert.ok(usable.some(({ id }) => id === choice.account), "an empty account was used");
      assert.ok(allowed.some(({ id }) => id === choice.account), "R3");
      if (strict) assert.equal(choice.agent, leader, "R1");
      assert.ok(choice.model, "a model");
    }
    if (row.agent && ["review", "architecture", "debugging"].includes(item.kind)) assert.ok(!["haiku", "sonnet", D, L].includes(row.model), "R2");
    if (item.irreversible) assert.ok(row.action !== "dispatch" && row.needsApproval, "R5");
    if (row.action === "wait") return assert.ok(item.failure === "poor_result" || !usable.length);
    assert.ok(row.fallback ? row.fallback.account !== row.account && !row.fallbackReason : row.fallbackReason, "fallback");
    if (!row.agent) assert.ok(row.action === "ask_user" && item.failure === "poor_result");
    if (item.failure === "error" && row.account === item.doneBy.account) assert.equal(new Set((strict ? allowed.filter(({ agent }) => agent === leader) : allowed).map(({ id }) => id)).size, 1, "a failed route came first");
    if (item.failure === "poor_result" && row.agent === item.doneBy.agent && item.doneBy.model) assert.ok(models[row.agent].indexOf(row.model) > models[row.agent].indexOf(item.doneBy.model), "a stronger model");
  };

  it("keep every rule and repeat exactly", () => {
    const random = generator(20261225);
    let rows = 0;
    for (let round = 0; round < 4000; round += 1) {
      const input = randomPlan(random);
      const plan = buildPlan(input);
      try {
        assert.equal(JSON.stringify(buildPlan(structuredClone(input))), JSON.stringify(plan));
        const open = input.tasks.filter(({ status }) => status !== "done");
        assert.deepEqual(plan.assignments.map(({ taskId }) => taskId).sort(), open.map(({ id }) => id).sort());
        const waveOf = new Map(plan.assignments.map(({ taskId, wave }) => [taskId, wave]));
        for (const [index, left] of open.entries()) {
          for (const right of open.slice(index + 1)) if (waveOf.get(left.id) === waveOf.get(right.id)) assert.ok(!overlap(left, right), "R4");
          for (const id of [...(left.dependsOn ?? []), left.reviewOf].filter((name) => waveOf.has(name))) assert.ok(waveOf.get(id) < waveOf.get(left.id), "dependencies");
        }
        for (const row of plan.assignments) checkRow(row, input, plan);
        rows += plan.assignments.length;
      } catch (error) {
        error.message = `round ${round}: ${error.message}\n${JSON.stringify({ tasks: input.tasks, workers: input.workers.map(({ id, quota: value }) => [id, value?.windows.weekly.remaining ?? null]), rows: plan.assignments })}`;
        throw error;
      }
    }
    assert.ok(rows > 8000);
  });
});
