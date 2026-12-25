import path from "node:path";

const WRITING_KINDS = new Set(["backend", "frontend", "debugging", "tests", "docs", "visual"]);
const ABSOLUTE = /^(?:\/|~\/|[a-z]:)/;
const MASK_BITS = 31;

export function invalid(message) {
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

function foldersIn(files) {
  const sorted = [...new Set(files)].sort();
  return new Set(sorted.filter((file, index) => sorted[index + 1]?.startsWith(file)));
}

function markNested(entries, mark) {
  entries.sort((a, b) => a.file < b.file ? -1 : a.file > b.file ? 1 : 0);
  const outer = [];
  for (const entry of entries) {
    while (outer.length && !entry.file.startsWith(outer.at(-1).file)) outer.pop();
    for (const other of outer) mark(entry.id, other.id);
    outer.push(entry);
  }
}

function numberSegments(names, file, start, unknown) {
  const numbers = [];
  for (let from = start, to = file.indexOf("/", from); to >= 0; from = to + 1, to = file.indexOf("/", from)) {
    const name = file.slice(from, to);
    let number = names.get(name);
    if (number === undefined) {
      number = unknown ?? names.size + 1;
      if (unknown === undefined) names.set(name, number);
    }
    numbers.push(number);
  }
  return numbers;
}

function byDepth(depth, count) {
  const starts = new Int32Array(depth.reduce((most, value) => Math.max(most, value), 0) + 2);
  for (let node = 0; node < count; node += 1) starts[depth[node] + 1] += 1;
  for (let level = 1; level < starts.length; level += 1) starts[level] += starts[level - 1];
  const ordered = new Int32Array(count);
  for (let node = 0; node < count; node += 1) ordered[starts[depth[node]]++] = node;
  return ordered.subarray(1);
}

function pathTree(paths) {
  const size = paths.reduce((sum, { segments }) => sum + segments.length, 1);
  let capacity = 16;
  while (capacity < size * 2) capacity *= 2;
  const slots = new Int32Array(capacity);
  const [parent, segment, depth, fallback, inside, covering] = Array.from({ length: 6 }, () => new Int32Array(size));
  const slotOf = (node, number) => {
    let slot = Math.imul(Math.imul(node, 0x9e3779b1) ^ number, 0x85ebca6b);
    slot = (slot ^ slot >>> 15) & capacity - 1;
    while (slots[slot] && (parent[slots[slot]] !== node || segment[slots[slot]] !== number)) slot = slot + 1 & capacity - 1;
    return slot;
  };
  let count = 1;
  for (const { segments, bit } of paths) {
    let node = 0;
    for (const number of segments) {
      const slot = slotOf(node, number);
      if (!slots[slot]) {
        parent[count] = node;
        segment[count] = number;
        depth[count] = depth[node] + 1;
        slots[slot] = count;
        count += 1;
      }
      node = slots[slot];
      inside[node] |= bit;
    }
    covering[node] |= bit;
  }
  const step = (from, number) => {
    let node = from;
    while (node && !slots[slotOf(node, number)]) node = fallback[node];
    return slots[slotOf(node, number)];
  };
  for (const node of byDepth(depth, count)) {
    if (parent[node]) fallback[node] = step(fallback[parent[node]], segment[node]);
    inside[node] |= inside[fallback[node]];
    covering[node] |= covering[fallback[node]];
  }
  return (segments) => {
    let node = 0;
    let mask = covering[0];
    for (const number of segments) {
      node = step(node, number);
      mask |= covering[node];
    }
    return mask | inside[node];
  };
}

function markTails(absolute, relative, mark) {
  const names = new Map();
  const ids = [...new Set(relative.map(({ id }) => id))];
  const bits = new Map(ids.map((id, index) => [id, 1 << index % MASK_BITS]));
  const covered = pathTree(relative.map(({ id, file }) => ({ segments: numberSegments(names, file, 0), bit: bits.get(id) })));
  const masks = new Map();
  for (const { id, file } of absolute) masks.set(id, masks.get(id) | covered(numberSegments(names, file, file.indexOf("/") + 1, 0)));
  for (const [id, mask] of masks) for (const other of ids) if (mask & bits.get(other)) mark(id, other);
}

const mayHoldProject = (raw, file) => ABSOLUTE.test(`${file}/`) && (/[*?[{]|[\\/]\s*$/.test(raw) || !/[^/]\.[a-z][a-z0-9]*$/.test(file));
export const unknownScope = (task) => task.files === undefined && WRITING_KINDS.has(task.kind);

function fileConflicts(tasks) {
  const conflicts = new Map(tasks.map(({ id }) => [id, new Set()]));
  const mark = (left, right) => { conflicts.get(left).add(right); conflicts.get(right).add(left); };
  const absolute = [];
  const listed = [];
  const relative = [];
  const inside = [];
  const writers = [];
  const wide = new Set();
  for (const task of tasks) {
    const normal = (task.files ?? []).map(normalizeFile);
    if (normal.some((file, index) => mayHoldProject(task.files[index], file))) wide.add(task.id);
    const files = [...new Set(normal)].map((file) => file && `${file}/`);
    const add = (list, own) => list.push(...outermost(own).map((file) => ({ id: task.id, file })));
    const rooted = files.filter((file) => ABSOLUTE.test(file));
    listed.push(...rooted);
    add(absolute, rooted);
    add(relative, files.filter((file) => !ABSOLUTE.test(file)));
    add(inside, files.filter((file) => !ABSOLUTE.test(file)).map((file) => file.replace(/^(?:\.\.\/)+/, "")));
    if (files.length || unknownScope(task)) writers.push(task);
  }
  const parents = foldersIn(listed);
  for (const { id, file } of absolute) if (parents.has(file)) wide.add(id);
  markNested(absolute, mark);
  markNested(relative, mark);
  if (absolute.length && inside.length) markTails(absolute, inside, mark);
  for (const left of wide) for (const right of new Set(relative.map(({ id }) => id))) mark(left, right);
  for (const task of writers.filter(unknownScope)) for (const other of writers) mark(task.id, other.id);
  return conflicts;
}

function cycleIn(tasks, needs) {
  let left = tasks;
  for (let size = Infinity; left.length < size;) {
    size = left.length;
    left = left.filter(({ id }) => left.some((other) => needs.get(other.id).has(id)));
  }
  return left.map(({ id }) => id).join(", ");
}

export function scheduleWaves(tasks) {
  const byId = new Map(tasks.map((task) => [task.id, task]));
  const repeated = tasks.find((task) => byId.get(task.id) !== task);
  if (repeated) throw invalid(`Every task needs a unique id, but ${repeated.id} is used more than once`);
  const needs = new Map();
  for (const task of tasks) {
    const required = new Set([...(task.dependsOn ?? []), ...(task.reviewOf ? [task.reviewOf] : [])]);
    for (const id of required) {
      if (!byId.has(id)) throw invalid(`Task ${task.id} depends on ${id}, which is not in this plan. Send every task of the job again and mark finished ones with status "done" and doneBy`);
      if (id === task.id) throw invalid(`Task ${task.id} depends on itself`);
    }
    needs.set(task.id, required);
  }
  const open = tasks.filter(({ status }) => status !== "done");
  const conflicts = fileConflicts(open);
  const done = new Set(tasks.filter(({ status }) => status === "done").map(({ id }) => id));
  const waves = [];
  while (done.size < tasks.length) {
    const wave = [];
    for (const task of open) {
      if (done.has(task.id) || [...needs.get(task.id)].some((id) => !done.has(id))) continue;
      if (!wave.some((other) => conflicts.get(task.id).has(other.id))) wave.push(task);
    }
    if (!wave.length) throw invalid(`These task dependencies form a cycle: ${cycleIn(open.filter(({ id }) => !done.has(id)), needs)}`);
    for (const task of wave) done.add(task.id);
    waves.push(wave);
  }
  return waves;
}
