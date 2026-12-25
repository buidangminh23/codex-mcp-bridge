import { DIFFICULTIES, REASONING_TIER, chooseAntigravityModel, chooseClaudeModel, chooseCodexModel, chooseModel, strongerModel, strongestModel } from "./work-router-models.mjs";
import { invalid, scheduleWaves, unknownScope } from "./work-router-waves.mjs";

export { DIFFICULTIES, chooseAntigravityModel, chooseClaudeModel, chooseCodexModel, scheduleWaves };
export const AGENTS = Object.freeze(["claude", "codex", "antigravity"]);
export const WORK_KINDS = Object.freeze(["architecture", "backend", "frontend", "debugging", "review", "tests", "docs", "research", "visual"]);
export const SIZES = Object.freeze(["small", "medium", "large"]);
export const AREAS = Object.freeze(["backend", "frontend"]);
export const STATUSES = Object.freeze(["done", "failed"]);
export const FAILURES = Object.freeze(["quota", "poor_result", "error"]);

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
const AREA_KINDS = new Set(["debugging", "tests"]);
const OMIT_MODEL = "No model could be chosen because the model list is unavailable. Omit the model and effort so the agent uses its default.";
const FIT = [100, 70, 50];
const LOW_REMAINING = 20;
const LOW_PENALTY = 40;
const LOAD_PENALTY = 12;
const DIFFICULTY_COST = Object.freeze({ critical: 10, complex: 5, routine: 2, mechanical: 1 });
const SIZE_FACTOR = Object.freeze({ small: 0.5, medium: 1, large: 2 });
const RESULT = "its result answers the task";
const CHECKS = Object.freeze({ docs: "its text is correct", visual: "its result looks right", architecture: RESULT, research: RESULT });
const NAMED_FILES = 3;
const NO_LOAD = Object.freeze({ tasks: 0, cost: 0 });

const isReview = (task) => task.kind === "review" || Boolean(task.reviewOf);
const taskCost = ({ size = "medium", difficulty }) => DIFFICULTY_COST[difficulty] * SIZE_FACTOR[size];
const percent = (value) => Math.round(value * 10) / 10;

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
  const names = (list) => list.map(({ id }) => id).join(", ");
  const unread = workers.filter((worker) => headroom(worker.quota).remaining === null);
  const shared = unread.filter(({ sharedQuota }) => sharedQuota);
  const missing = unread.filter(({ sharedQuota }) => !sharedQuota);
  if (!unread.length) return "live";
  if (missing.length === workers.length) return "unavailable: Quota Control is running but has no current reading for any account here";
  return `partial: Quota Control is running but ${[missing.length ? `has no current reading for ${names(missing)}` : null,
    shared.length ? `reads several accounts for ${names(shared)} and cannot tell which one the app uses` : null].filter(Boolean).join(", and ")}`;
}

const known = (room) => room.remaining ?? room.lastKnown ?? null;
const isOut = (room) => room.remaining !== null && room.remaining <= 0;
const isLow = (room) => known(room) !== null && known(room) < LOW_REMAINING;
const isUnlisted = (worker) => strongestModel(worker).model === null;
const listed = (names) => names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
const percentLeft = (room) => `${known(room)}% quota left${room.lastKnown === undefined ? "" : " (last known)"}`;
const earliestReset = (entries) => entries.map(({ room }) => room.resetsAt).filter(Boolean).sort()[0] ?? null;

function checkHistory(tasks, accounts) {
  for (const { id, status, doneBy, failure } of tasks) {
    if (!status && (doneBy || failure)) throw invalid(`Task ${id} has ${doneBy ? "doneBy" : "failure"} but no status`);
    if (status && !AGENTS.includes(doneBy?.agent)) throw invalid(`Task ${id} is ${status}, so it needs doneBy.agent`);
    if (status === "failed" && !failure) throw invalid(`Task ${id} is failed, so it needs failure: ${FAILURES.join(", ")}`);
    if (status === "done" && failure) throw invalid(`Task ${id} is done, so it cannot have a failure`);
    const account = accounts.find((entry) => entry.id === doneBy?.account);
    if (account && account.agent !== doneBy.agent) throw invalid(`Task ${id} names account ${account.id}, which belongs to ${account.agent}, not ${doneBy.agent}`);
  }
}

function routing({ kind, area }) {
  const byArea = area !== undefined && AREA_KINDS.has(kind);
  return { order: PREFERENCES[byArea ? area : kind], strict: STRICT_ORDER.has(byArea ? area : kind), byArea };
}

function failedAccount({ status, doneBy }, workers) {
  if (status !== "failed") return null;
  if (doneBy.account) return doneBy.account;
  const own = workers.filter(({ agent }) => agent === doneBy.agent);
  return own.length === 1 ? own[0].id : null;
}

function spentAccounts({ spentAccounts: earlier = [], failure }, failedId) {
  return [...new Set([...earlier, ...(failure === "quota" && failedId ? [failedId] : [])])];
}

function preferLive(entries) {
  const live = new Set(entries.filter(({ room }) => room.remaining > 0).map(({ worker }) => worker.agent));
  return entries.filter(({ worker, room }) => room.lastKnown === undefined || !live.has(worker.agent));
}

function candidates(entries, { difficulty }) {
  const healthy = difficulty === "critical" ? entries.filter(({ room }) => !isLow(room)) : [];
  return preferLive(healthy.length ? healthy : entries);
}

function usableEntries({ entries, author, order, strict }) {
  const available = entries.filter(({ room }) => !isOut(room));
  const independent = available.filter(({ worker }) => worker.agent !== author);
  const usable = independent.length ? independent : available;
  const leader = order.find((agent) => usable.some(({ worker }) => worker.agent === agent));
  return strict ? usable.filter(({ worker }) => worker.agent === leader) : usable;
}

function createLedger() {
  let wave = new Map();
  const plan = new Map();
  const add = (loads, id, cost) => {
    const load = loads.get(id) ?? NO_LOAD;
    loads.set(id, { tasks: load.tasks + 1, cost: load.cost + cost });
  };
  return {
    nextWave: () => { wave = new Map(); },
    record: (id, cost) => { add(wave, id, cost); add(plan, id, cost); },
    inWave: (id) => wave.get(id) ?? NO_LOAD,
    planned: (id) => plan.get(id) ?? NO_LOAD,
  };
}

function bestAgent(entries, { order, ledger }) {
  const ranked = order.map((agent, rank) => {
    const own = entries.filter(({ worker }) => worker.agent === agent);
    if (!own.length) return null;
    const healthy = own.filter(({ room }) => !isLow(room));
    const busy = own.reduce((sum, { worker }) => sum + ledger.inWave(worker.id).tasks, 0);
    const load = Math.floor(busy / (healthy.length || own.length));
    return { agent, score: FIT[rank] - load * LOAD_PENALTY - (healthy.length ? 0 : LOW_PENALTY), room: Math.max(...own.map(({ room }) => known(room) ?? -1)) };
  }).filter(Boolean);
  return ranked.sort((a, b) => b.score - a.score || b.room - a.room)[0].agent;
}

function bestAccount(entries, cost, ledger) {
  const readings = entries.map(({ room }) => known(room)).filter((value) => value !== null);
  const assumed = readings.length ? Math.min(...readings) : 100;
  return entries.map((entry) => {
    const { id } = entry.worker;
    const { cost: running } = ledger.inWave(id);
    const left = (known(entry.room) ?? assumed) - ledger.planned(id).cost;
    return { entry, share: Math.max(0, left + running) / (running + cost / 2), left, read: known(entry.room) === null ? 0 : 1 };
  }).sort((a, b) => b.share - a.share || b.left - a.left || b.read - a.read)[0].entry;
}

function pick(entries, context) {
  if (!entries.length) return null;
  const pool = candidates(entries, context.task);
  const agent = bestAgent(pool, context);
  return bestAccount(pool.filter(({ worker }) => worker.agent === agent), taskCost(context.task), context.ledger);
}

function escalationStages(context) {
  const { task, entries, usable, order, strict, author } = context;
  const { agent: previous, model } = task.doneBy;
  const canRaise = ({ worker }) => strongerModel(worker, task, model).chosen !== null;
  const own = entries.filter(({ worker }) => worker.agent === previous);
  const exhausted = own.length > 0 && !own.some(canRaise);
  const allowed = (entry) => entry.worker.agent === previous ? canRaise(entry)
    : strict || !exhausted || order.indexOf(entry.worker.agent) > order.indexOf(previous);
  const options = usable.filter(allowed);
  const stages = [previous, ...order.filter((agent) => agent !== previous)].map((agent) => options.filter(({ worker }) => worker.agent === agent));
  const leader = strict ? usable[0].worker.agent : null;
  const waitingFor = entries.filter((entry) => isOut(entry.room) && entry.worker.agent !== author && (!leader || entry.worker.agent === leader) && allowed(entry));
  return { stages, waitingFor, exhausted };
}

function choiceStages(context) {
  const { task, usable, failedId } = context;
  if (task.failure === "poor_result") return escalationStages(context);
  if (task.failure !== "error") return { stages: [usable], waitingFor: [] };
  const [others, failed] = [false, true].map((same) => usable.filter(({ worker }) => (worker.id === failedId) === same));
  return { stages: [others, failed], waitingFor: [] };
}

function firstPick(stages, context, without = []) {
  for (const stage of stages) {
    const entry = pick(stage.filter(({ worker }) => !without.includes(worker.id)), context);
    if (entry) return entry;
  }
  return null;
}

function modelFor({ worker }, { task, workers, failedId }) {
  if (task.status !== "failed") return chooseModel(worker, task);
  if (task.failure !== "poor_result") return chooseModel(worker, task, workers.find(({ id }) => id === failedId) ?? workers.find(({ agent }) => agent === task.doneBy.agent) ?? { agent: task.doneBy.agent });
  const { from, chosen } = worker.agent === task.doneBy.agent ? strongerModel(worker, task, task.doneBy.model)
    : { from: task.doneBy.model ?? `the previous ${task.doneBy.agent} model`, chosen: strongestModel(worker) };
  return { chosen, raisedFrom: from };
}

function routeFor({ worker }, chosen) {
  return chosen.model === null ? { ...worker.route, modelApplied: false, how: OMIT_MODEL } : worker.route;
}

function skipReason(agent, chosen, { task, entries, others, author, ledger, order, failedId, exhausted }) {
  const own = entries.filter(({ worker }) => worker.agent === agent);
  if (!own.length) return `${agent} is not available here`;
  if (own.every(({ room }) => isOut(room))) {
    if (own.every(({ room }) => room.spent)) return `${agent} ran out of quota on ${own.every(({ worker }) => worker.id === failedId) ? "the last attempt" : "earlier attempts"}`;
    const until = earliestReset(own);
    const subject = others.some((other) => other.agent === agent && !isOut(other.room)) ? `the ${agent} account this conversation can use` : agent;
    return `${subject} is out of quota${until ? ` until ${until}` : ""}`;
  }
  if (author === agent) return `${agent} wrote the work under review`;
  if (task.failure === "poor_result") {
    if (agent === task.doneBy.agent) return own.every(({ worker }) => isUnlisted(worker)) ? `the ${agent} model list is unavailable` : `${agent} has no stronger model left here`;
    if (chosen === task.doneBy.agent) return `the retry stays with ${chosen}`;
    if (exhausted && order.indexOf(agent) < order.indexOf(task.doneBy.agent)) return `${agent} comes before ${task.doneBy.agent} in the order, so it counts as used`;
  }
  const open = candidates(own.filter(({ worker, room }) => !isOut(room) && !(task.failure === "error" && worker.id === failedId)), task);
  if (!open.length) return `the ${agent} route failed on the last attempt`;
  const { room } = open.find((entry) => !isLow(entry.room)) ?? open[0];
  const count = own.reduce((sum, { worker }) => sum + ledger.inWave(worker.id).tasks, 0);
  return [isLow(room) ? `${agent} has only ${percentLeft(room)}` : null,
    count ? `${agent} already has ${count} task${count === 1 ? "" : "s"} in this wave` : null].filter(Boolean).join(" and ");
}

function quotaReason({ worker, room }) {
  if (room.lastKnown !== undefined) return `the quota reading is out of date (last known ${room.lastKnown}%)`;
  if (room.remaining !== null) return `${room.remaining}% quota left`;
  return worker.sharedQuota ? `several ${worker.agent} accounts are signed in, so the quota of the one in use is unknown` : "quota is unknown";
}

function rowReason(entry, model, context) {
  const { task, author, order, byArea, failedId } = context;
  const { agent } = entry.worker;
  const rank = order.indexOf(agent);
  const work = `${byArea ? `${task.area} ` : ""}${task.kind} work`;
  return [rank === 0 ? `${agent} is the first choice for ${work}` : `${agent} is choice ${rank + 1} for ${work}`,
    byArea ? `the ${task.area} area decided the order` : null,
    ...new Set(order.slice(0, rank).map((other) => skipReason(other, agent, context))),
    author === agent ? "no other agent has usable quota here, so the author reviews its own work" : null,
    model.raisedFrom ? `raised from ${model.raisedFrom} to ${model.chosen.model ?? `the default ${agent} model`} because the previous result was poor` : null,
    model.kept ? `the last attempt already used ${task.doneBy.model}, so the model tier is not lowered` : null,
    task.failure === "error" && entry.worker.id === failedId ? "this route failed on the last attempt, but the rules leave no other usable route" : null,
    quotaReason(entry)].filter(Boolean).join("; ");
}

function accountNotes(chosen, { entries, others, author, order }) {
  return others.filter(({ agent, room }) => {
    if (isOut(room) || author === agent && chosen?.agent !== agent) return false;
    if (chosen && (author !== chosen.agent || agent === author) && order.indexOf(agent) > order.indexOf(chosen.agent)) return false;
    const rooms = preferLive(entries.filter(({ worker }) => worker.agent === agent)).map((entry) => known(entry.room));
    const best = rooms.includes(null) ? null : Math.max(-1, ...rooms);
    return known(room) === null ? best !== null && best <= 0 : best === null || known(room) > best;
  }).map(({ id, room, why }) => `${id} has ${known(room) === null ? "an unknown amount of quota left" : percentLeft(room)}, but ${why}`);
}

function noFallbackReason({ worker }, { task, entries, usable, author, strict, failedId }) {
  const open = entries.filter((entry) => !isOut(entry.room) && entry.worker.id !== worker.id);
  if (task.failure === "poor_result") return "No other stronger option is usable";
  if (open.some((entry) => entry.worker.id === failedId) && usable.some((entry) => entry.worker.id === failedId)) return "The only other usable route failed on the last attempt";
  if (author && author !== worker.agent && open.length && open.every((entry) => entry.worker.agent === author)) return `Only ${author}, the author of the work under review, is left`;
  if (strict && open.some((entry) => entry.worker.agent !== author)) return `Backend work stays on ${worker.agent} while it has quota, and no other ${worker.agent} account is usable. If this account runs out, plan again with failure "quota"`;
  return "No other account here has usable quota";
}

function fallbackFor(entry, stages, context) {
  const next = firstPick(stages, context, [entry.worker.id, ...(context.task.failure === "error" ? [context.failedId] : [])]);
  if (!next) return { fallback: null, fallbackReason: noFallbackReason(entry, context) };
  const { chosen } = modelFor(next, context);
  return { fallback: { agent: next.worker.agent, account: next.worker.id, ...chosen, route: routeFor(next, chosen) } };
}

function checkBeforeNext(task) {
  if (isReview(task)) return `Check that every finding of this review was fixed or answered${task.reviewOf ? ` in ${task.reviewOf}` : ""}.`;
  const result = CHECKS[task.kind] ?? "its tests pass";
  if (unknownScope(task)) return `Check that ${result} and which files it changed, because none were listed.`;
  if (!task.files?.length) return "Check that its result answers the task and that it changed no files.";
  const rest = task.files.length - NAMED_FILES;
  return `Check that ${result} and that only the listed files changed: ${task.files.slice(0, NAMED_FILES).join(", ")}${rest > 0 ? ` and ${rest} more` : ""}.`;
}

function baseRow(task, wave, reviews) {
  const redo = reviews.length ? ` If the fallback did this work, plan again before ${listed(reviews)} ${reviews.length > 1 ? "review" : "reviews"} it.` : "";
  return { taskId: task.id, title: task.title, kind: task.kind, difficulty: task.difficulty, wave, dependsOn: [...(task.dependsOn ?? [])],
    ...(task.reviewOf ? { reviewOf: task.reviewOf } : {}), checkBeforeNext: checkBeforeNext(task) + redo, ...(task.irreversible ? { needsApproval: true } : {}) };
}

function waitRow(blocked, context) {
  const { task, others, usable } = context;
  const reason = usable.length ? "Every stronger option than the previous result is out of quota"
    : others.some(({ room }) => !isOut(room)) ? "Every account this conversation can use is out of quota" : "Every available account is out of quota";
  const ids = blocked.filter(({ room }) => room.spent).map(({ worker }) => worker.id);
  const spent = !ids.length ? "" : task.spentAccounts?.length
    ? `; ${listed(ids)} ran out on earlier attempts, so send this task without status and spentAccounts once ${ids.length > 1 ? "one of them" : "that account"} has quota again`
    : `; ${ids[0]} ran out on the last attempt, so send this task without status once that account has quota again`;
  return { action: "wait", agent: null, reason: `${reason}${spent}${task.irreversible ? "; this task still needs the user's approval before it runs" : ""}`, resetsAt: earliestReset(blocked) };
}

function exhaustedRow({ task, usable, workers, author, strict, order }) {
  const { agent, model } = task.doneBy;
  const leader = usable[0].worker.agent;
  const earlier = order.slice(0, order.indexOf(agent)).filter((other) => other !== author && usable.some(({ worker }) => worker.agent === other));
  const own = workers.filter((worker) => worker.agent === agent);
  const unlisted = own.length > 0 && own.every(isUnlisted);
  return { action: "ask_user", agent: null, account: null, model: null, effort: null, fallback: null, fallbackReason: unlisted ? "No stronger model could be chosen" : "No stronger option is left",
    reason: [`the previous result from ${agent}${model ? ` on ${model}` : ""} was poor ${unlisted ? `but the ${agent} model list is unavailable, so no stronger model could be chosen` : "and every stronger option was used"}`,
      strict ? `backend work stays on ${leader} while it has quota, so only the user can move it to another agent` : null,
      !strict && earlier.length ? `${earlier.join(" and ")} ${earlier.length === 1 ? "comes" : "come"} before ${agent} in the order and ${earlier.length === 1 ? "counts" : "count"} as used` : null,
      "ask the user whether to split the task, change the brief or pick the agent"].filter(Boolean).join("; ") };
}

function assign(context) {
  const { task, usable, entries } = context;
  const { stages, waitingFor, exhausted } = usable.length ? choiceStages(context) : { stages: [], waitingFor: [] };
  const entry = firstPick(stages, context);
  const fileNotes = unknownScope(task) ? ["No files were listed, so this task runs apart from every other writing task. List its files to let it run in parallel."] : [];
  if (!entry && usable.length && !waitingFor.length) return { row: exhaustedRow(context), notes: fileNotes };
  if (!entry) return { row: waitRow(usable.length ? waitingFor : entries, context), notes: [...accountNotes(null, context), ...fileNotes] };
  const { worker, room } = entry;
  const model = modelFor(entry, context);
  const notes = [...accountNotes(worker, context), ...fileNotes,
    ...(model.floored ? [`${task.kind} work uses at least the ${REASONING_TIER} model tier, so the model was raised to ${model.chosen.model}; effort still follows ${task.difficulty}.`] : [])];
  return { worker, notes, row: { action: task.irreversible ? "ask_user" : "dispatch", agent: worker.agent, account: worker.id, ...model.chosen,
    route: routeFor(entry, model.chosen), remainingPercent: room.remaining, reason: rowReason(entry, model, { ...context, exhausted }), ...fallbackFor(entry, stages, context) } };
}

function roomAfter(rooms, ledger, { worker }) {
  const more = rooms.filter(({ worker: other, room }) => other.id !== worker.id && room.remaining !== null)
    .map(({ worker: other, room }) => ({ id: other.id, same: other.agent === worker.agent, left: room.remaining - ledger.planned(other.id).cost })).filter(({ left }) => left > 0);
  const [best] = more.sort((a, b) => b.same - a.same || b.left - a.left);
  return best ? `${best.id} has more room, about ${percent(best.left)}% after this plan` : "no other account here has more room";
}

function historyWarnings(tasks, workers, rooms, accounts) {
  const byId = new Map(tasks.map((task) => [task.id, task]));
  return tasks.flatMap((task) => {
    const warnings = [];
    if (task.status !== "done" && task.kind === "review" && !task.reviewOf && task.dependsOn?.length) warnings.push(`${task.id} is a review without reviewOf, so the plan cannot keep it away from the author of ${task.dependsOn.join(", ")}. Set reviewOf.`);
    if (task.status === "done") {
      const redone = [...new Set([...(task.dependsOn ?? []), ...(task.reviewOf ? [task.reviewOf] : [])])].filter((id) => byId.get(id).status !== "done");
      if (redone.length) warnings.push(`${task.id} is done, but ${redone.join(", ")} still has to run. Send ${task.id} without status if it must be repeated afterwards.`);
    }
    if (task.status === "done") return warnings;
    const failedId = failedAccount(task, workers);
    const signedIn = (id) => accounts.some((account) => account.id === id);
    if (task.status === "failed" && task.failure !== "poor_result") {
      if (!failedId && workers.some(({ agent }) => agent === task.doneBy.agent)) warnings.push(`${task.id} failed on ${task.doneBy.agent}, but doneBy.account is missing, so the plan cannot avoid that account.`);
      else if (failedId && !signedIn(failedId)) warnings.push(`${task.id} names account ${failedId}, which is not signed in here, so no account was avoided.`);
    }
    for (const id of spentAccounts(task, failedId)) {
      const left = rooms.find(({ worker }) => worker.id === id)?.room.remaining;
      if (left > 0) warnings.push(`${id} ran out of quota on ${task.id}, but its reading still shows ${left}% left. Other tasks may fail there too.`);
      else if (id !== failedId && !signedIn(id)) warnings.push(`${task.id} names account ${id}, which is not signed in here, so no account was avoided.`);
    }
    return warnings;
  });
}

function summarize({ tasks, waves, workers, rooms, ledger, accounts }) {
  const over = rooms.filter(({ worker, room }) => room.remaining !== null && ledger.planned(worker.id).tasks && ledger.planned(worker.id).cost > room.remaining);
  return {
    waves: waves.length,
    toDo: tasks.filter(({ status }) => status !== "done").length,
    done: tasks.filter(({ status }) => status === "done").length,
    perAccount: rooms.map(({ worker, room }) => ({ account: worker.id, agent: worker.agent, tasks: ledger.planned(worker.id).tasks,
      estimatedShare: room.remaining === null ? null : percent(ledger.planned(worker.id).cost), remainingPercent: room.remaining })),
    warnings: [...over.map((entry) => `${entry.worker.id} is planned for about ${percent(ledger.planned(entry.worker.id).cost)}% of its quota but has ${entry.room.remaining}% left; ${roomAfter(rooms, ledger, entry)}.`),
      ...historyWarnings(tasks, workers, rooms, accounts)],
  };
}

export function buildPlan({ tasks, workers, others: unreachable = [] }) {
  const accounts = [...workers, ...unreachable];
  checkHistory(tasks, accounts);
  const waves = scheduleWaves(tasks);
  if (waves.length && !workers.length) throw Object.assign(new Error("No signed-in agent is available here"), { code: "WORK_PLAN_NO_AGENT", deliveryState: "not_sent" });
  const now = Date.now();
  const others = unreachable.map((other) => ({ ...other, room: headroom(other.quota, now) }));
  const rooms = workers.map((worker) => ({ worker, room: headroom(worker.quota, now) }));
  const ledger = createLedger();
  const authors = new Map(tasks.filter(({ doneBy }) => doneBy).map(({ id, doneBy }) => [id, doneBy.agent]));
  const assignments = [];
  for (const [index, wave] of waves.entries()) {
    ledger.nextWave();
    for (const task of wave) {
      const failedId = failedAccount(task, workers);
      const spent = spentAccounts(task, failedId);
      const entries = rooms.map((entry) => spent.includes(entry.worker.id) ? { ...entry, room: { remaining: 0, resetsAt: entry.room.resetsAt, spent: true } } : entry);
      const context = { task, workers, entries, others, ledger, failedId, author: authors.get(task.reviewOf) ?? null, ...routing(task) };
      const { worker, row, notes } = assign({ ...context, usable: usableEntries(context) });
      if (worker) {
        ledger.record(worker.id, taskCost(task));
        authors.set(task.id, worker.agent);
      }
      const reviews = row.fallback ? tasks.filter(({ reviewOf, status }) => reviewOf === task.id && status !== "done").map(({ id }) => id) : [];
      assignments.push({ ...baseRow(task, index + 1, reviews), ...row, ...(spent.length ? { spentAccounts: spent } : {}), ...(notes.length ? { notes } : {}) });
    }
  }
  return { assignments, summary: summarize({ tasks, waves, workers, rooms, ledger, accounts }) };
}

export const planWork = (input) => buildPlan(input).assignments;
