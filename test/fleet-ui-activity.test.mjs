import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as settle } from "node:timers/promises";

const host = { id: "local", hostname: "Local", online: true, agents: [] };
const task = { requestId: "example", agent: "codex", status: "running" };

class Element {
  constructor(tag) {
    this.tag = tag;
    this.children = [];
    this.dataset = {};
    this.listeners = {};
    this.classList = { add() {}, remove() {}, toggle() {} };
    this.value = "";
    this.style = { setProperty() {} };
  }
  get options() { return this.children; }
  get childNodes() { return this.children; }
  append(...items) { this.children.push(...items); }
  replaceChildren(...items) { this.children = items; }
  addEventListener(name, listener) { this.listeners[name] = listener; }
  setAttribute(key, value) { this[key] = value; }
  cloneNode() { return new Element(this.tag); }
  querySelector(selector) {
    const [first, ...rest] = selector.split(" ");
    for (const child of this.children) {
      if (!(child instanceof Element)) continue;
      const matches = first === child.tag || (first.startsWith(".") && child.className?.split(" ").includes(first.slice(1)));
      if (matches && !rest.length) return child;
      const found = child.querySelector(matches ? rest.join(" ") : selector);
      if (found) return found;
    }
    return null;
  }
  insertBefore(item, next) {
    item.remove();
    item.parent = this;
    this.children.splice(next ? this.children.indexOf(next) : this.children.length, 0, item);
  }
  remove() {
    if (this.parent) this.parent.children.splice(this.parent.children.indexOf(this), 1);
    this.parent = null;
  }
  querySelectorAll() { return []; }
  focus() { this.focused = true; }
}

async function dashboard(t, load) {
  const elements = new Map();
  const el = id => {
    if (!elements.has(id)) elements.set(id, new Element(id));
    return elements.get(id);
  };
  const failed = new Set();
  for (const id of ["agent-filter", "status-filter", "bg-agent-filter", "bg-status-filter"]) el(id).value = "all";
  const state = { hosts: [{ ...host }], jobs: [] };
  const activity = { tasks: [task], processes: [], relay: { active: 1, queued: 0 } };
  const pruned = [];
  let poll;
  const globals = {
    location: new URL("http://localhost/"),
    localStorage: { getItem() { return null; } },
    document: {
      documentElement: el("html"), getElementById: el, createElement: tag => new Element(tag),
      createElementNS: (_ns, tag) => new Element(tag), addEventListener() {}, querySelectorAll() { return []; },
    },
    window: { addEventListener() {} }, setInterval() {}, clearTimeout() {},
    setTimeout(callback, ms) { if (ms === 4000 && !poll) poll = callback; },
    Option: class { constructor(_title, value) { this.value = value; } },
    fetch: async (url, options) => {
      if (url === "/api/state") return { ok: true, json: async () => state };
      if (url === "/api/jobs/prune") {
        pruned.push(JSON.parse(options.body));
        return { ok: true, json: async () => ({ removed: 1 }) };
      }
      const part = url.split("/").at(-1);
      const ok = !failed.has(part);
      const data = part === "activity" ? activity
        : { sessions: [{ id: "local-ai", agent: "codex", status: "running" }] };
      return { ok, status: ok ? 200 : 503, json: async () => ok ? data : { error: "Unavailable" } };
    },
  };
  for (const [key, value] of Object.entries(globals)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => previous ? Object.defineProperty(globalThis, key, previous) : delete globalThis[key]);
  }
  await load();
  await settle();
  assert.equal(el("connection").dataset.online, "true", el("page-error").textContent);
  return { el, failed, state, activity, pruned, poll: async () => {
    await poll();
    assert.equal(el("connection").dataset.online, "true", el("page-error").textContent);
  }, scan: async () => { el("activity-refresh").listeners.click(); await settle(); } };
}

const job = { id: "one", title: "Fixture", agent: task.agent, createdAt: "2026-01-01T00:00:00Z", steps: ["step"], stepIndex: 0, status: "running", hostId: host.id,
  target: "auto", history: [{ hostId: host.id, requestId: task.requestId, status: "running" }], updatedAt: "2026-01-01T00:00:00Z" };

test("the dashboard counts the same queue and relay receipt once without hiding worker details", async t => {
  const box = await dashboard(t, () => import("../src/fleet-ui/app.js?counts"));
  box.state.jobs.push({ ...job });
  await box.scan();
  assert.equal(box.el("stat-active").textContent, "1");
  assert.equal(box.el("tab-count-live").textContent, "2");
  assert.equal(box.el("bg-task-list").children.length, 1);
  box.state.jobs[0].history = [{ hostId: host.id, requestId: "different" }];
  await box.scan();
  assert.equal(box.el("stat-active").textContent, "2");
});

test("active counts use the relay status snapshot even when recent tasks omit a long-running receipt", async t => {
  const box = await dashboard(t, () => import("../src/fleet-ui/app.js?long-running"));
  box.state.jobs.push({ ...job });
  box.activity.relay.activeRequestIds = [task.requestId];
  box.activity.tasks = Array.from({ length: 50 }, (_, i) => ({ ...task, requestId: "recent-" + i, status: "completed" }));
  await box.scan();
  assert.equal(box.el("stat-active").textContent, "1");
  box.activity.relay.activeRequestIds = ["another"];
  box.activity.tasks = [task];
  await box.scan();
  assert.equal(box.el("stat-active").textContent, "2");
  assert.equal(box.el("tab-count-live").textContent, "3");
  const rows = box.el("live-work-list").children.filter(item => item.className?.includes("live-item"));
  assert.equal(rows.at(-1).tag, "div");
  assert.match(rows.at(-1).querySelector(".live-item-title").textContent, /another/);
});

test("live workers stay visible past 50 recent entries and stale status rows remain hidden", async t => {
  const box = await dashboard(t, () => import("../src/fleet-ui/app.js?many-workers"));
  const activeTasks = Array.from({ length: 55 }, (_, i) => ({ ...task, requestId: "active-" + i, status: i === 0 ? "running" : "queued" }));
  box.activity.relay = { active: 1, queued: 54, activeRequestIds: activeTasks.map(item => item.requestId), activeTasks };
  box.activity.tasks = Array.from({ length: 50 }, (_, i) => ({ ...task, requestId: "recent-" + i, status: "completed" }));
  box.state.jobs.push({ ...job, history: [{ hostId: host.id, requestId: "ACTIVE-0" }] });
  await box.scan();
  assert.equal(box.el("stat-active").textContent, "55");
  assert.equal(box.el("tab-count-live").textContent, "56");
  assert.equal(box.el("tab-count-bg").textContent, "105");
  const buttons = box.el("live-work-list").children.filter(row => row.tag === "button");
  const details = box.el("bg-task-list");
  const queued = buttons.find(row => row.querySelector(".live-item-title")?.textContent.includes("active-5"));
  queued.listeners.click();
  assert.equal(details.children.find(item => item.dataset.requestId === "active-5").open, true);
  box.el("bg-status-filter").value = "queued";
  box.el("bg-status-filter").listeners.change();
  assert.equal(details.children.length, 54);
  box.activity.tasks = [activeTasks[0], { ...task, requestId: "stale" }];
  box.activity.relay = { active: 1, queued: 0, activeRequestIds: [activeTasks[0].requestId], activeTasks: [activeTasks[0]] };
  await box.scan();
  assert.equal(box.el("stat-active").textContent, "1");
  assert.equal(box.el("tab-count-live").textContent, "2");
  assert.equal(box.el("tab-count-bg").textContent, "1");
  assert.equal(details.children[0].tag, "p");
});

test("worker receipt deduplication and live details stay scoped to the selected host", async t => {
  const box = await dashboard(t, () => import("../src/fleet-ui/app.js?host-workers"));
  box.state.hosts.push({ ...host, id: "office", hostname: "Office" });
  box.state.jobs.push({ ...job });
  box.activity.relay = { active: 1, queued: 0, activeRequestIds: [task.requestId], activeTasks: [task] };
  box.activity.tasks = [];
  await box.scan();
  assert.equal(box.el("stat-active").textContent, "2");
  assert.equal(box.el("tab-count-live").textContent, "4");
  assert.equal(box.el("tab-count-bg").textContent, "2");
  const selectHost = box.el("activity-host-filter");
  for (const id of ["office", "local"]) {
    selectHost.value = id;
    selectHost.listeners.change();
    assert.equal(box.el("tab-count-live").textContent, "2");
    assert.equal(box.el("tab-count-bg").textContent, "1");
    const details = box.el("bg-task-list").children[0];
    assert.equal(details.dataset.hostId, id);
    const row = box.el("live-work-list").children.find(item => item.tag === "button");
    assert.equal(row.querySelector(".live-item-title").textContent, id === "office" ? "Tác vụ chạy ngầm #example" : job.title);
  }
});

test("the dashboard submits only the IDs shown at the first prune click", async t => {
  const box = await dashboard(t, () => import("../src/fleet-ui/app.js?confirm"));
  box.state.jobs.push({ ...job, status: "completed" });
  await box.scan();
  box.el("prune-jobs").listeners.click();
  box.state.jobs.push({ ...job, id: "two", status: "completed" });
  await box.poll();
  box.el("prune-jobs").listeners.click();
  await settle();
  assert.deepEqual(box.pruned, [{ ids: ["one"] }]);
});

test("pruning honors every active job filter and disarms when the filter changes", async t => {
  const box = await dashboard(t, () => import("../src/fleet-ui/app.js?filtered-prune"));
  box.state.jobs.push({ ...job, status: "completed" },
    { ...job, id: "other", title: "Another", status: "completed" },
    { ...job, id: "hidden-agent", agent: "claude", status: "completed" },
    { ...job, id: "hidden-status", status: "failed" },
    { ...job, id: "active" });
  await box.poll();
  const button = box.el("prune-jobs");
  button.listeners.click();
  box.el("job-search").value = "fixture";
  box.el("job-search").listeners.input();
  assert.equal(button.dataset.armed, "false");
  box.el("agent-filter").value = "codex";
  box.el("agent-filter").listeners.change();
  box.el("status-filter").value = "running";
  box.el("status-filter").listeners.change();
  assert.equal(button.hidden, true);
  box.el("status-filter").value = "completed";
  box.el("status-filter").listeners.change();
  assert.equal(box.el("job-list").children.length, 1);
  button.listeners.click();
  button.listeners.click();
  await settle();
  assert.deepEqual(box.pruned, [{ ids: ["one"] }]);
});

test("a poll that replaces a confirmed job with another one requires a fresh confirmation", async t => {
  const box = await dashboard(t, () => import("../src/fleet-ui/app.js?replaced-prune"));
  box.state.jobs.push({ ...job, status: "completed" });
  await box.poll();
  const button = box.el("prune-jobs");
  button.listeners.click();
  box.state.jobs[0] = { ...job, id: "replacement", status: "completed" };
  await box.poll();
  assert.equal(button.dataset.armed, "false");
  button.listeners.click();
  assert.deepEqual(box.pruned, []);
  button.listeners.click();
  await settle();
  assert.deepEqual(box.pruned, [{ ids: ["replacement"] }]);
});

test("failed activity scans discard only unavailable live data and offline hosts discard all snapshots", async t => {
  const box = await dashboard(t, () => import("../src/fleet-ui/app.js?scans"));
  await box.scan();
  assert.equal(box.el("tab-count-live").textContent, "2");
  const success = box.el("activity-stamp").textContent;
  box.failed.add("sessions");
  await box.scan();
  assert.equal(box.el("tab-count-live").textContent, "1");
  assert.equal(box.el("bg-notes").hidden, false);
  assert.equal(box.el("activity-stamp").textContent, success);
  box.failed.add("activity");
  await box.scan();
  assert.equal(box.el("tab-count-live").textContent, "0");
  assert.match(box.el("toast").textContent, /0\/1/);
  box.failed.clear();
  await box.scan();
  assert.equal(box.el("tab-count-live").textContent, "2");
  assert.equal(box.el("bg-notes").hidden, true);
  box.state.hosts[0].online = false;
  await box.poll();
  assert.equal(box.el("tab-count-live").textContent, "0");
  assert.equal(box.el("activity-refresh").disabled, true);
});

test("opening a live worker reveals its rendered details even under an incompatible background filter", async t => {
  const box = await dashboard(t, () => import("../src/fleet-ui/app.js?navigation"));
  await box.scan();
  const list = box.el("bg-task-list");
  for (const query of ["", "another task"]) {
    box.el("bg-search").value = query;
    box.el("bg-search").listeners.input();
    if (query) assert.equal(list.children[0].tag, "p");
    const button = box.el("live-work-list").children.find(child => child.tag === "button");
    button.listeners.click();
    const details = list.children[0];
    assert.equal(box.el("panel-background").hidden, false);
    assert.equal(box.el("bg-search").value, "");
    assert.equal(details.dataset.requestId, task.requestId);
    assert.equal(details.open, true);
    assert.equal(details.querySelector("summary").focused, true);
  }
});
