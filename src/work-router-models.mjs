export const DIFFICULTIES = Object.freeze(["critical", "complex", "routine", "mechanical"]);
export const REASONING_TIER = "complex";
const REASONING_KINDS = new Set(["review", "architecture", "debugging"]);
const EFFORT = Object.freeze({ critical: "xhigh", complex: "high", routine: "medium", mechanical: "low" });
const EFFORT_ORDER = ["low", "medium", "high", "xhigh"];
const CLAUDE_MODEL = Object.freeze({ critical: "fable", complex: "opus", routine: "sonnet", mechanical: "haiku" });
const TIERS = [...DIFFICULTIES].reverse();
const TOP_TIER = TIERS.at(-1);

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

function modelTier({ kind, difficulty }) {
  return REASONING_KINDS.has(kind) && TIERS.indexOf(difficulty) < TIERS.indexOf(REASONING_TIER) ? REASONING_TIER : difficulty;
}

const baseTier = ({ agent }, task) => agent === "antigravity" ? task.difficulty : modelTier(task);

function lastTier(worker, model) {
  if (!model) return -1;
  if (worker.agent === "claude") return previousTier(worker, null, model);
  return TIERS.findIndex((tier) => CHOOSE[worker.agent](worker, tier, tier).model === model);
}

export function chooseModel(worker, task, previous = null) {
  const { difficulty } = task;
  const reached = previous ? TIERS[lastTier(previous, task.doneBy.model)] : undefined;
  if (TIERS.indexOf(reached) > TIERS.indexOf(baseTier(worker, task))) return { chosen: CHOOSE[worker.agent](worker, reached, reached), kept: true };
  const chosen = CHOOSE[worker.agent](worker, modelTier(task), difficulty);
  return { chosen, floored: chosen.model !== CHOOSE[worker.agent](worker, difficulty, difficulty).model };
}

export const strongestModel = (worker) => CHOOSE[worker.agent](worker, TOP_TIER, TOP_TIER);

function previousTier({ agent }, ladder, model) {
  if (!model) return -1;
  if (agent === "claude") return TIERS.findIndex((tier) => model.toLowerCase().includes(CLAUDE_MODEL[tier]));
  return ladder.findLastIndex((rung) => rung.model === model);
}

export function strongerModel(worker, task, model) {
  const ladder = TIERS.map((tier) => CHOOSE[worker.agent](worker, tier, tier));
  const floor = TIERS.indexOf(modelTier(task));
  const base = TIERS.indexOf(baseTier(worker, task));
  const known = previousTier(worker, ladder, model);
  const from = known < 0 ? ladder[base].model : worker.agent === "claude" ? CLAUDE_MODEL[TIERS[known]] : model;
  const chosen = ladder.find((rung, index) => index > (known < 0 ? base : known) && index >= floor && rung.model !== null && rung.model !== from);
  return { from: model ?? from, chosen: chosen ?? null };
}
