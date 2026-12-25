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
const WRITING_KINDS = new Set(["backend", "frontend", "debugging", "tests", "docs", "visual"]);
const REASONING_KINDS = new Set(["review", "architecture", "debugging"]);
const ABSOLUTE = /^(?:\/|~\/|[a-z]:)/;
const REASONING_TIER = "complex";
const OMIT_MODEL = "No model could be chosen because the model list is unavailable. Omit the model and effort so the agent uses its default.";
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
  const plain = file.trim().normalize("NFC").replaceAll("\\", "/").replace(/^file:\/\/(?=\/)/i, "");
  const glob = plain.search(/[*?[{]/);
  const fixed = glob < 0 ? plain : plain.slice(0, Math.max(0, plain.lastIndexOf("/", glob)));
  const normal = path.posix.normalize(fixed).replace(/\/+$/, "").toLowerCase().replace(/^\/([a-z]):?(?=\/|$)/, "$1:");
  return /^\.{1,2}(?:\/\.\.)*$/.test(normal) ? "" : normal;
}

function outermost(files) {
  const kept = [];
  for (const file of files.sort()) if (!kept.length || !file.startsWith(kept.at(-1))) kept.push(file);
  return kept;
}

function markNested(entries, mark, mayMeet = () => true) {
  entries.sort((a, b) => a.file < b.file ? -1 : a.file > b.file ? 1 : 0);
  const outer = [];
  for (const entry of entries) {
    while (outer.length && !entry.file.startsWith(outer.at(-1).file)) outer.pop();
    for (const other of outer) if (mayMeet(entry, other)) mark(entry.id, other.id);
    outer.push(entry);
  }
}

const head = (file) => file.slice(0, file.indexOf("/") + 1);

function pathTails(file, heads) {
  const tails = [file];
  for (let index = file.indexOf("/") + 1; index > 0 && index < file.length; index = file.indexOf("/", index) + 1) {
    if (heads.has(file.slice(index, file.indexOf("/", index) + 1))) tails.push(file.slice(index));
  }
  return tails;
}

const mayHoldProject = (raw, file) => ABSOLUTE.test(`${file}/`) && (/[*?[{]|[\\/]\s*$/.test(raw) || !/[^/]\.[a-z][a-z0-9]*$/.test(file));
const unknownScope = (task) => task.files === undefined && WRITING_KINDS.has(task.kind);

function fileConflicts(tasks) {
  const conflicts = new Map(tasks.map(({ id }) => [id, new Set()]));
  const mark = (left, right) => { conflicts.get(left).add(right); conflicts.get(right).add(left); };
  const absolute = [];
  const relative = [];
  const inside = [];
  const writers = [];
  const wide = new Set();
  for (const task of tasks) {
    const normal = (task.files ?? []).map(normalizeFile);
    if (normal.some((file, index) => mayHoldProject(task.files[index], file))) wide.add(task.id);
    const files = [...new Set(normal)].map((file) => file && `${file}/`);
    const add = (list, own) => list.push(...outermost(own).map((file) => ({ id: task.id, file })));
    add(absolute, files.filter((file) => ABSOLUTE.test(file)));
    add(relative, files.filter((file) => !ABSOLUTE.test(file)));
    add(inside, files.filter((file) => !ABSOLUTE.test(file)).map((file) => file.replace(/^(?:\.\.\/)+/, "")));
    if (files.length || unknownScope(task)) writers.push(task);
  }
  markNested([...absolute], mark);
  markNested(relative, mark);
  if (absolute.length && inside.length) {
    const heads = new Set(inside.map(({ file }) => head(file)));
    const tails = tasks.flatMap((task) => outermost(absolute.filter(({ id }) => id === task.id).flatMap(({ file }) => pathTails(file, heads))).map((file) => ({ id: task.id, file, tail: true })));
    markNested([...inside, ...tails], mark, (left, right) => left.tail !== right.tail);
  }
  for (const left of wide) for (const right of new Set(relative.map(({ id }) => id))) mark(left, right);
  for (const task of writers.filter(unknownScope)) for (const other of writers) mark(task.id, other.id);
  return conflicts;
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
  const conflicts = fileConflicts(tasks);
  const done = new Set();
  const waves = [];
  while (done.size < tasks.length) {
    const wave = [];
    for (const task of tasks) {
      if (done.has(task.id) || [...needs.get(task.id)].some((id) => !done.has(id))) continue;
      if (!wave.some((other) => conflicts.get(task.id).has(other.id))) wave.push(task);
    }
    if (!wave.length) throw invalid("The task dependencies form a cycle");
    for (const task of wave) done.add(task.id);
    waves.push(wave);
  }
  return waves;
}

export function chooseCodexModel(catalog, difficulty, stated = difficulty) {
  const visible = (catalog ?? []).filter((model) => model.visibility === "list").sort((a, b) => a.priority - b.priority);
  if (!visible.length) return { model: null, effort: EFFORT[stated] };
  const current = visible.filter((model) => !/\b(?:previous|legacy)\b/i.test(model.description));
  const strongest = current[0] ?? visible[0];
  const everyday = current.find((model) => /\b(?:everyday|go-to)\b/i.test(model.description)) ?? strongest;
  const light = current.find((model) => /\b(?:affordable|easier|simpler)\b/i.test(model.description)) ?? everyday;
  const selected = { critical: strongest, complex: strongest, routine: everyday, mechanical: light }[difficulty];
  let index = EFFORT_ORDER.indexOf(EFFORT[stated]);
  while (index > 0 && !selected.efforts.includes(EFFORT_ORDER[index])) index -= 1;
  const effort = selected.efforts.includes(EFFORT_ORDER[index]) ? EFFORT_ORDER[index] : selected.efforts[0] ?? null;
  return { model: selected.slug, effort };
}

export function chooseClaudeModel(quota, difficulty, stated = difficulty) {
  let model = CLAUDE_MODEL[difficulty];
  const windows = quota?.windows;
  if (model === "fable" && windows && !(windows.fable?.remaining > 0)) model = "opus";
  if (model !== "opus" && windows?.[model]?.remaining === 0) model = "opus";
  return { model, effort: EFFORT[stated] };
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

const CHOOSE = {
  claude: ({ quota }, tier, stated) => chooseClaudeModel(quota, tier, stated),
  codex: ({ catalog }, tier, stated) => chooseCodexModel(catalog, tier, stated),
  antigravity: ({ catalog }, tier, stated) => chooseAntigravityModel(catalog, stated),
};

function chooseModel(worker, { kind, difficulty }) {
  const tier = REASONING_KINDS.has(kind) && DIFFICULTIES.indexOf(difficulty) > DIFFICULTIES.indexOf(REASONING_TIER) ? REASONING_TIER : difficulty;
  const chosen = CHOOSE[worker.agent](worker, tier, difficulty);
  return { chosen, raised: chosen.model !== CHOOSE[worker.agent](worker, difficulty, difficulty).model };
}

export function headroom(quota, now = Date.now()) {
  const windows = Object.entries(quota?.windows ?? {}).filter(([name]) => ACCOUNT_WINDOW.test(name)).map(([, window]) => window);
  if (!windows.length) return { remaining: null, resetsAt: null };
  const remaining = Math.min(...windows.map((window) => window.remaining));
  const blocking = windows.filter((window) => window.remaining <= 0).map((window) => window.resetsAt).filter(Boolean).sort();
  if (quota.stale && !blocking.some((resetsAt) => Date.parse(resetsAt) > now)) return { remaining: null, resetsAt: null, lastKnown: remaining };
  return { remaining, resetsAt: remaining <= 0 ? blocking.at(-1) ?? null : null };
}

export function quotaStatus(workers, quotaAvailable) {
  if (!quotaAvailable) return "unavailable: Quota Control is not running here, so accounts were ranked by fit only";
  const unread = workers.filter((worker) => headroom(worker.quota).remaining === null).map(({ id }) => id);
  if (!unread.length) return "live";
  return unread.length < workers.length ? `partial: Quota Control is running but has no current reading for ${unread.join(", ")}`
    : "unavailable: Quota Control is running but has no current reading for any account here";
}

const known = (room) => room.remaining ?? room.lastKnown ?? null;
const isOut = (room) => room.remaining !== null && room.remaining <= 0;
const percentLeft = (room) => `${known(room)}% quota left${room.lastKnown === undefined ? "" : " (last known)"}`;

function skipReason(agent, { ranked, others, author, load }) {
  const entries = ranked.filter(({ worker }) => worker.agent === agent);
  if (!entries.length) return `${agent} is not available here`;
  if (entries.every(({ room }) => isOut(room))) {
    const until = entries.map(({ room }) => room.resetsAt).filter(Boolean).sort()[0];
    const subject = others.some((other) => other.agent === agent && !isOut(other.room)) ? `the ${agent} account this conversation can use` : agent;
    return `${subject} is out of quota${until ? ` until ${until}` : ""}`;
  }
  if (author === agent) return `${agent} wrote the work under review`;
  const { worker, room } = entries.find((entry) => !isOut(entry.room));
  const count = load.get(worker.id);
  return [known(room) !== null && known(room) < LOW_REMAINING ? `${agent} has only ${percentLeft(room)}` : null,
    count ? `${agent} already has ${count} task${count === 1 ? "" : "s"} in this plan` : null].filter(Boolean).join(" and ");
}

function accountNotes(chosen, { ranked, others, author, order }) {
  return others.filter(({ agent, room }) => {
    if (isOut(room) || author === agent && chosen?.agent !== agent) return false;
    if (chosen && (author !== chosen.agent || agent === author) && order.indexOf(agent) > order.indexOf(chosen.agent)) return false;
    const rooms = ranked.filter(({ worker }) => worker.agent === agent).map((entry) => known(entry.room));
    const best = rooms.includes(null) ? null : Math.max(-1, ...rooms);
    return known(room) === null ? best !== null && best <= 0 : best === null || known(room) > best;
  }).map(({ id, room, why }) => `${id} has ${known(room) === null ? "an unknown amount of quota left" : percentLeft(room)}, but ${why}`);
}

function preferLive(ranked) {
  const live = new Set(ranked.filter(({ room }) => room.remaining > 0).map(({ worker }) => worker.agent));
  return ranked.filter(({ worker, room }) => room.lastKnown === undefined || !live.has(worker.agent));
}

function candidates(ranked, author, order, strict) {
  const available = ranked.filter(({ room }) => !isOut(room));
  const independent = available.filter(({ worker }) => worker.agent !== author);
  const usable = independent.length ? independent : available;
  const leader = order.find((agent) => usable.some(({ worker }) => worker.agent === agent));
  return strict ? usable.filter(({ worker }) => worker.agent === leader) : usable;
}

export function planWork({ tasks, workers, others: unreachable = [] }) {
  const waves = scheduleWaves(tasks);
  if (!workers.length) throw Object.assign(new Error("No signed-in agent is available here"), { code: "WORK_PLAN_NO_AGENT", deliveryState: "not_sent" });
  const others = unreachable.map((other) => ({ ...other, room: headroom(other.quota) }));
  const load = new Map(workers.map((worker) => [worker.id, 0]));
  const assigned = new Map();
  const assignments = [];
  for (const [index, wave] of waves.entries()) for (const task of wave) {
    const author = task.reviewOf ? assigned.get(task.reviewOf)?.agent ?? null : null;
    const order = PREFERENCES[task.kind];
    const ranked = preferLive(workers.map((worker) => {
      const room = headroom(worker.quota);
      const score = FIT[order.indexOf(worker.agent)] - load.get(worker.id) * LOAD_PENALTY - (known(room) !== null && known(room) < LOW_REMAINING ? LOW_PENALTY : 0);
      return { worker, room, score };
    }).sort((a, b) => b.score - a.score || (known(b.room) ?? -1) - (known(a.room) ?? -1)));
    const context = { ranked, others, author, load, order };
    const base = { taskId: task.id, title: task.title, kind: task.kind, difficulty: task.difficulty, wave: index + 1, ...(task.irreversible ? { needsApproval: true } : {}) };
    const fileNotes = unknownScope(task) ? ["No files were listed, so this task runs apart from every other writing task. List its files to let it run in parallel."] : [];
    const withNotes = (row, notes) => assignments.push(notes.length ? { ...row, notes } : row);
    const [first] = candidates(ranked, author, order, STRICT_ORDER.has(task.kind));
    if (!first) {
      const resetsAt = ranked.map(({ room }) => room.resetsAt).filter(Boolean).sort()[0] ?? null;
      const reason = others.some(({ room }) => !isOut(room)) ? "Every account this conversation can use is out of quota" : "Every available account is out of quota";
      withNotes({ ...base, action: "wait", agent: null, reason: `${reason}${task.irreversible ? "; this task still needs the user's approval before it runs" : ""}`, resetsAt }, [...accountNotes(null, context), ...fileNotes]);
      continue;
    }
    const { worker, room } = first;
    const rank = order.indexOf(worker.agent);
    const reasons = [rank === 0 ? `${worker.agent} is the first choice for ${task.kind} work` : `${worker.agent} is choice ${rank + 1} for ${task.kind} work`,
      ...order.slice(0, rank).map((agent) => skipReason(agent, context))];
    if (author === worker.agent) reasons.push("no other agent has usable quota here, so the author reviews its own work");
    reasons.push(room.lastKnown !== undefined ? `the quota reading is out of date (last known ${room.lastKnown}%)` : room.remaining === null ? "quota is unknown" : `${room.remaining}% quota left`);
    const { chosen, raised } = chooseModel(worker, task);
    const notes = [...accountNotes(worker, context), ...fileNotes,
      ...(raised ? [`${task.kind} work uses at least the ${REASONING_TIER} model tier, so the model was raised to ${chosen.model}; effort still follows ${task.difficulty}.`] : [])];
    load.set(worker.id, load.get(worker.id) + 1);
    assigned.set(task.id, worker);
    withNotes({ ...base, action: task.irreversible ? "ask_user" : "dispatch", agent: worker.agent, account: worker.id, ...chosen,
      route: chosen.model === null ? { ...worker.route, modelApplied: false, how: OMIT_MODEL } : worker.route, remainingPercent: room.remaining, reason: reasons.join("; ") }, notes);
  }
  return assignments;
}
