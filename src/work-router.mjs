import path from "node:path";

export const AGENTS = Object.freeze(["claude", "codex", "antigravity"]);
export const WORK_KINDS = Object.freeze(["architecture", "backend", "frontend", "debugging", "review", "tests", "docs", "research", "visual"]);
export const DIFFICULTIES = Object.freeze(["critical", "complex", "routine", "mechanical"]);

const PREFERENCES = Object.freeze({
  architecture: ["claude", "codex", "antigravity"],
  backend: ["codex", "claude", "antigravity"],
  frontend: ["claude", "antigravity", "codex"],
  debugging: ["codex", "claude", "antigravity"],
  review: ["claude", "codex", "antigravity"],
  tests: ["codex", "claude", "antigravity"],
  docs: ["claude", "antigravity", "codex"],
  research: ["antigravity", "claude", "codex"],
  visual: ["antigravity", "claude", "codex"],
});
const ACCOUNT_WINDOW = /^(?:session|weekly|gemini\w*)$/i;
const STRICT_ORDER = new Set(["backend"]);
const FIT = [100, 70, 50];
const LOW_REMAINING = 20;
const LOW_PENALTY = 40;
const LOAD_PENALTY = 12;
const EFFORT = Object.freeze({ critical: "xhigh", complex: "high", routine: "medium", mechanical: "low" });
const EFFORT_ORDER = ["low", "medium", "high", "xhigh"];
const CLAUDE_MODEL = Object.freeze({ critical: "fable", complex: "opus", routine: "sonnet", mechanical: "haiku" });

function invalid(message) {
  return Object.assign(new Error(message), { code: "WORK_PLAN_INVALID", deliveryState: "not_sent" });
}

function normalizeFile(file) {
  const normal = path.posix.normalize(file.replaceAll("\\", "/")).replace(/\/+$/, "").toLowerCase();
  return normal === "." ? "" : normal;
}

function overlaps(left, right) {
  return (left.files ?? []).map(normalizeFile).some((a) => (right.files ?? []).map(normalizeFile)
    .some((b) => a === b || a === "" || b === "" || a.startsWith(`${b}/`) || b.startsWith(`${a}/`)));
}

export function scheduleWaves(tasks) {
  const byId = new Map(tasks.map((task) => [task.id, task]));
  if (byId.size !== tasks.length) throw invalid("Every task needs a unique id");
  const needs = new Map();
  for (const task of tasks) {
    const required = new Set([...(task.dependsOn ?? []), ...(task.reviewOf ? [task.reviewOf] : [])]);
    for (const id of required) {
      if (!byId.has(id)) throw invalid(`Task ${task.id} depends on ${id}, which is not in this plan`);
      if (id === task.id) throw invalid(`Task ${task.id} depends on itself`);
    }
    needs.set(task.id, required);
  }
  const done = new Set();
  const waves = [];
  while (done.size < tasks.length) {
    const wave = [];
    for (const task of tasks) {
      if (done.has(task.id) || [...needs.get(task.id)].some((id) => !done.has(id))) continue;
      if (!wave.some((other) => overlaps(task, other))) wave.push(task);
    }
    if (!wave.length) throw invalid("The task dependencies form a cycle");
    for (const task of wave) done.add(task.id);
    waves.push(wave);
  }
  return waves;
}

export function chooseCodexModel(catalog, difficulty) {
  const visible = (catalog ?? []).filter((model) => model.visibility === "list").sort((a, b) => a.priority - b.priority);
  if (!visible.length) return { model: null, effort: EFFORT[difficulty] };
  const current = visible.filter((model) => !/\b(?:previous|legacy)\b/i.test(model.description));
  const strongest = current[0] ?? visible[0];
  const everyday = current.find((model) => /\b(?:everyday|go-to)\b/i.test(model.description)) ?? strongest;
  const light = current.find((model) => /\b(?:affordable|easier|simpler)\b/i.test(model.description)) ?? everyday;
  const selected = { critical: strongest, complex: strongest, routine: everyday, mechanical: light }[difficulty];
  let index = EFFORT_ORDER.indexOf(EFFORT[difficulty]);
  while (index > 0 && !selected.efforts.includes(EFFORT_ORDER[index])) index -= 1;
  const effort = selected.efforts.includes(EFFORT_ORDER[index]) ? EFFORT_ORDER[index] : selected.efforts[0] ?? null;
  return { model: selected.slug, effort };
}

export function chooseClaudeModel(quota, difficulty) {
  let model = CLAUDE_MODEL[difficulty];
  const windows = quota?.windows;
  if (model === "fable" && windows && !(windows.fable?.remaining > 0)) model = "opus";
  if (model !== "opus" && windows?.[model]?.remaining === 0) model = "opus";
  return { model, effort: EFFORT[difficulty] };
}

export function chooseAntigravityModel(catalog, difficulty) {
  const gemini = (catalog ?? []).filter((slug) => /^gemini-.+-(?:low|medium|high|xhigh)$/.test(slug));
  const family = gemini[0]?.replace(/-(?:low|medium|high|xhigh)$/, "");
  if (!family) return { model: null, effort: EFFORT[difficulty] };
  for (let index = EFFORT_ORDER.indexOf(EFFORT[difficulty]); index >= 0; index -= 1) {
    if (gemini.includes(`${family}-${EFFORT_ORDER[index]}`)) return { model: `${family}-${EFFORT_ORDER[index]}`, effort: EFFORT_ORDER[index] };
  }
  return { model: gemini[0], effort: null };
}

const CHOOSE = { claude: ({ quota }, difficulty) => chooseClaudeModel(quota, difficulty), codex: ({ catalog }, difficulty) => chooseCodexModel(catalog, difficulty), antigravity: ({ catalog }, difficulty) => chooseAntigravityModel(catalog, difficulty) };

export function headroom(quota) {
  const windows = Object.entries(quota?.windows ?? {}).filter(([name]) => ACCOUNT_WINDOW.test(name)).map(([, window]) => window);
  if (!windows.length) return { remaining: null, resetsAt: null };
  if (quota.stale) return { remaining: null, resetsAt: null, lastKnown: Math.min(...windows.map((window) => window.remaining)) };
  const remaining = Math.min(...windows.map((window) => window.remaining));
  const blocking = windows.filter((window) => window.remaining <= 0).map((window) => window.resetsAt).filter(Boolean).sort();
  return { remaining, resetsAt: remaining <= 0 ? blocking.at(-1) ?? null : null };
}

export function planWork({ tasks, workers }) {
  const waves = scheduleWaves(tasks);
  if (!workers.length) throw Object.assign(new Error("No signed-in agent is available here"), { code: "WORK_PLAN_NO_AGENT", deliveryState: "not_sent" });
  const load = new Map(workers.map((worker) => [worker.id, 0]));
  const assigned = new Map();
  const assignments = [];
  for (const [index, wave] of waves.entries()) for (const task of wave) {
    const author = task.reviewOf ? assigned.get(task.reviewOf)?.agent : null;
    const order = PREFERENCES[task.kind];
    const ranked = workers.map((worker) => {
      const room = headroom(worker.quota);
      const score = FIT[order.indexOf(worker.agent)] - load.get(worker.id) * LOAD_PENALTY
        - (room.remaining !== null && room.remaining < LOW_REMAINING ? LOW_PENALTY : 0) - (author === worker.agent ? 100 : 0);
      return { worker, room, score };
    }).sort((a, b) => b.score - a.score || (b.room.remaining ?? -1) - (a.room.remaining ?? -1));
    const available = ranked.filter(({ room }) => room.remaining === null || room.remaining > 0);
    const leader = order.find((agent) => available.some(({ worker }) => worker.agent === agent));
    const open = STRICT_ORDER.has(task.kind) ? available.filter(({ worker }) => worker.agent === leader) : available;
    const base = { taskId: task.id, title: task.title, kind: task.kind, difficulty: task.difficulty, wave: index + 1 };
    if (!open.length) {
      const resetsAt = ranked.map(({ room }) => room.resetsAt).filter(Boolean).sort()[0] ?? null;
      assignments.push({ ...base, action: "wait", agent: null, reason: "Every available account is out of quota", resetsAt });
      continue;
    }
    const { worker, room } = open[0];
    const best = order[0];
    const reasons = [worker.agent === best ? `${worker.agent} is the first choice for ${task.kind} work` : `${worker.agent} is choice ${order.indexOf(worker.agent) + 1} for ${task.kind} work`];
    if (worker.agent !== best) {
      const first = ranked.filter((entry) => entry.worker.agent === best);
      if (!first.length) reasons.push(`${best} is not available here`);
      else if (first.every((entry) => entry.room.remaining !== null && entry.room.remaining <= 0)) reasons.push(`${best} is out of quota${first[0].room.resetsAt ? ` until ${first.map((entry) => entry.room.resetsAt).filter(Boolean).sort()[0]}` : ""}`);
      else if (author === best) reasons.push(`${best} wrote the work under review`);
      else reasons.push(`${best} is low on quota or already has tasks in this plan`);
    }
    if (author === worker.agent) reasons.push(`${STRICT_ORDER.has(task.kind) ? `${task.kind} work stays on ${worker.agent}` : "no other agent is available"}, so the author reviews its own work`);
    reasons.push(room.lastKnown !== undefined ? `the quota reading is out of date (last known ${room.lastKnown}%)` : room.remaining === null ? "quota is unknown" : `${room.remaining}% quota left`);
    load.set(worker.id, load.get(worker.id) + 1);
    assigned.set(task.id, worker);
    assignments.push({ ...base, action: task.irreversible ? "ask_user" : "dispatch", agent: worker.agent, account: worker.id,
      ...CHOOSE[worker.agent](worker, task.difficulty), route: worker.route, remainingPercent: room.remaining, reason: reasons.join("; ") });
  }
  return assignments;
}
