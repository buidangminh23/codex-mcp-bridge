import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { monitorRelaySource, runBackgroundDaemon } from "../src/background-relay-daemon.mjs";
import { desktopRelayEnvironments, relayHostEnabled } from "../src/desktop-relay-host.mjs";
import { BackgroundRelay, serveBackgroundRelay } from "../src/background-relay.mjs";
import { callBackgroundRelay, relayConnection } from "../src/background-relay-client.mjs";
import { BACKGROUND_AGENTS, configureRelay, readRelayConfiguration, relayFailure, relayPaths, writeRelayJson } from "../src/background-relay-config.mjs";

const next = () => new Promise(setImmediate);

async function until(predicate, timeout = 1500) {
  const deadline = Date.now() + timeout;
  while (!predicate()) {
    if (Date.now() >= deadline) assert.fail("Timed out waiting for fixture state");
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

async function fixture(t, options = {}) {
  const directory = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "worker-relay-")));
  const project = path.join(directory, "project");
  const otherProject = path.join(directory, "other-project");
  fs.mkdirSync(project);
  fs.mkdirSync(otherProject);
  const env = { AGENT_RELAY_DIRECTORY: path.join(directory, "relay"), USERPROFILE: directory, HOME: directory,
    CODEX_APP_TOOLS_PIPE_PATH: "unavailable-native-host", CODEX_THREAD_ID: randomUUID(), CLAUDE_CODE_ENTRYPOINT: "claude-desktop", ELECTRON_RUN_AS_NODE: "1", ...options.env };
  const config = configureRelay({ env, projectPolicy: path.join(directory, "project-policy.json") });
  const revoked = new Set();
  const scope = {
    capture(candidate) {
      const target = fs.realpathSync.native(candidate);
      if (![project, otherProject].includes(target) || revoked.has(target)) throw relayFailure("WORKER_PROJECT_DENIED", "The fixture project is not authorized");
      return { path: target, identity: `fixture:${target}` };
    },
    recheck(binding) {
      if (revoked.has(binding.path) || binding.identity !== `fixture:${binding.path}`) throw relayFailure("WORKER_PROJECT_REVOKED", "The fixture project was revoked");
      return binding;
    },
  };
  const runs = [];
  const relays = [];
  const adapters = Object.fromEntries(BACKGROUND_AGENTS.map(agent => [agent, {
    inspect: async (settings) => options.inspect?.[agent]?.(settings) ?? { agent, available: true, authenticated: true, ready: true, version: "fixture", executable: process.execPath },
    run: async (settings) => {
      let finish;
      let reject;
      const pending = new Promise((resolve, fail) => { finish = resolve; reject = fail; });
      const record = { agent, ...settings, finish: value => finish(value ?? { output: `${agent} completed`, sessionId: settings.sessionId, deliveryState: "sent" }), reject };
      runs.push(record);
      if (options.run?.[agent]) return options.run[agent](settings, record);
      const abort = () => reject(relayFailure("FIXTURE_CANCELLED", "The fixture worker was cancelled", "unknown"));
      settings.signal?.addEventListener("abort", abort, { once: true });
      if (!options.hold) {
        await settings.onEvent({ type: "session", sessionId: settings.sessionId });
        await settings.onEvent({ type: "accepted", sessionId: settings.sessionId });
        record.finish();
      }
      try { return await pending; }
      finally { settings.signal?.removeEventListener("abort", abort); }
    },
  }]));
  const makeRelay = (extra = {}) => {
    const relay = new BackgroundRelay({ config, adapters, scope, env, ...options.limits, ...extra });
    relays.push(relay);
    return relay;
  };
  const relay = makeRelay();
  t.after(async () => {
    for (const instance of relays) {
      instance.schedule = () => {};
      for (const job of instance.jobs.values()) if (job.status === "queued") job.status = "failed";
      for (const active of instance.active.values()) active.controller.abort();
    }
    for (const run of runs) run.finish();
    await until(() => relays.every(instance => instance.active.size === 0));
    fs.rmSync(directory, { recursive: true, force: true });
  });
  if (options.initialize !== false) { await relay.initialize(); await relay.refreshHealth(); }
  const request = (method, params = {}, credentials = {}) => ({ schemaVersion: 1, id: randomUUID(), method, params, token: config.token, ...credentials });
  const call = (method, params, credentials) => relay.handle(request(method, params, credentials));
  const send = (params = {}, credentials) => call("send", { agent: "claude", requestId: randomUUID(), prompt: "Authorized fixture task", cwd: project, ...params }, credentials);
  const credentials = (run) => ({ token: run.relayMcp.env.AGENT_RELAY_TOKEN, workerId: run.relayMcp.env.AGENT_RELAY_WORKER_ID });
  const wait = async (requestId) => { await until(() => ["completed", "failed", "unknown"].includes(relay.jobs.get(requestId)?.status) && !relay.active.has(requestId)); return call("read", { requestId }); };
  return { directory, project, otherProject, env, config, scope, revoked, runs, adapters, relay, makeRelay, request, call, send, credentials, wait };
}

test("relay configuration is private stable and preserves an intentional disabled provider", async (t) => {
  const box = await fixture(t);
  assert.match(box.config.token, /^[A-Za-z0-9_-]{43}$/);
  const saved = JSON.parse(fs.readFileSync(box.config.paths.config, "utf8"));
  saved.providers.claude.enabled = false;
  saved.providers.codex.executable = process.execPath;
  writeRelayJson(box.config.paths.config, saved);
  const updated = configureRelay({ env: box.env });
  assert.equal(updated.token, box.config.token);
  assert.equal(updated.providers.claude.enabled, false);
  assert.equal(updated.providers.codex.executable, process.execPath);
  assert.equal(updated.projectPolicy, box.config.projectPolicy);
  assert.equal(relayPaths(box.env).endpoint, updated.endpoint);
  if (process.platform !== "win32") {
    assert.equal(fs.statSync(updated.paths.root).mode & 0o777, 0o700);
    assert.equal(fs.statSync(updated.paths.config).mode & 0o777, 0o600);
  }
  const status = await box.call("status");
  assert.equal(JSON.stringify(status).includes(box.config.token), false);
  assert.equal(readRelayConfiguration({ env: box.env }).providers.claude.enabled, false);
});

test("standalone jobs complete with absent native hosts and scrub native IPC environment", async (t) => {
  const box = await fixture(t);
  const created = await box.send();
  const result = await box.wait(created.requestId);
  assert.equal(result.status, "completed");
  assert.equal(result.surface, "background-cli");
  assert.equal(result.source.kind, "local-client");
  assert.equal(result.output, "claude completed");
  const run = box.runs[0];
  for (const key of ["CODEX_APP_TOOLS_PIPE_PATH", "CODEX_THREAD_ID", "CLAUDE_CODE_ENTRYPOINT", "ELECTRON_RUN_AS_NODE"]) assert.equal(run.env[key], undefined);
  assert.equal(run.relayMcp.env.AGENT_RELAY_TOKEN === box.config.token, false);
  assert.equal(run.relayMcp.env.AGENT_RELAY_REQUEST_ID, created.requestId);
  assert.ok(run.prompt.includes("not a Desktop chat"));
  const status = await box.call("status");
  assert.equal(status.desktopRequired, false);
  assert.equal(status.opensApps, false);
  assert.equal(status.opensChats, false);
  assert.equal(JSON.stringify(status).includes(run.relayMcp.env.AGENT_RELAY_TOKEN), false);
});

test("all background agents complete while a native host accepts connections without replying", async t => {
  const sockets = new Set();
  let connections = 0;
  const host = net.createServer(socket => {
    connections++;
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise((resolve, reject) => {
    host.once("error", reject);
    host.listen(0, "127.0.0.1", resolve);
  });
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise(resolve => host.close(resolve));
  });
  const endpoint = `http://127.0.0.1:${host.address().port}`;
  const probe = net.createConnection({ port: host.address().port, host: "127.0.0.1" });
  probe.on("error", () => {});
  t.after(() => probe.destroy());
  await until(() => connections === 1);
  const box = await fixture(t, { env: { CODEX_APP_SERVER_URL: endpoint, CLAUDE_BRIDGE_URL: endpoint,
    CODEX_APP_TOOLS_PIPE_PATH: "unresponsive-native-host" } });
  for (const agent of BACKGROUND_AGENTS) {
    const request = await box.send({ agent });
    assert.equal((await box.wait(request.requestId)).status, "completed");
  }
  assert.equal(connections, 1);
  assert.equal(probe.destroyed, false);
  for (const run of box.runs) {
    assert.equal(run.env.CODEX_APP_SERVER_URL, undefined);
    assert.equal(run.env.CLAUDE_BRIDGE_URL, undefined);
    assert.equal(run.env.CODEX_APP_TOOLS_PIPE_PATH, undefined);
  }
});

test("wrong master credentials and incomplete worker credentials fail closed", async (t) => {
  const box = await fixture(t);
  await assert.rejects(box.call("status", {}, { token: "wrong" }), { code: "WORKER_IDENTITY_INVALID", deliveryState: "not_sent" });
  await assert.rejects(box.call("status", {}, { token: box.config.token, workerId: randomUUID() }), { code: "WORKER_IDENTITY_INVALID" });
  assert.throws(() => relayConnection({ AGENT_RELAY_TOKEN: box.config.token }), { code: "WORKER_IDENTITY_INCOMPLETE" });
  assert.equal(box.runs.length, 0);
});

test("active worker capabilities permit only their project and delegation tree", async (t) => {
  const box = await fixture(t, { hold: true });
  const root = await box.send({ agent: "codex" });
  await until(() => box.runs.length === 1);
  const credentials = box.credentials(box.runs[0]);
  const unrelated = await box.send({ cwd: box.otherProject, prompt: "Unrelated project" });
  await assert.rejects(box.send({ agent: "antigravity", cwd: box.otherProject }, credentials), { code: "WORKER_PROJECT_MISMATCH", sent: false });
  const child = await box.send({ agent: "claude", prompt: "Delegated same-project task" }, credentials);
  assert.equal(child.rootId, root.requestId);
  assert.equal(child.parentRequestId, root.requestId);
  assert.equal(child.source.kind, "background-worker");
  assert.equal(child.source.agent, "codex");
  assert.equal((await box.call("read", { requestId: child.requestId }, credentials)).requestId, child.requestId);
  await assert.rejects(box.call("read", { requestId: unrelated.requestId }, credentials), { code: "WORKER_RECEIPT_NOT_FOUND" });
  const list = await box.call("list", {}, credentials);
  assert.deepEqual(new Set(list.tasks.map(item => item.requestId)), new Set([root.requestId, child.requestId]));
  await assert.rejects(box.call("drain", {}, credentials), { code: "WORKER_METHOD_NOT_ALLOWED" });
});

test("worker tokens expire after completion and cannot be reused for new work", async (t) => {
  const box = await fixture(t, { hold: true });
  const root = await box.send();
  await until(() => box.runs.length === 1);
  const run = box.runs[0];
  const credentials = box.credentials(run);
  await assert.rejects(box.call("status", {}, { ...credentials, token: "wrong-worker-token" }), { code: "WORKER_IDENTITY_INVALID" });
  await assert.rejects(box.call("status", {}, { ...credentials, workerId: randomUUID() }), { code: "WORKER_IDENTITY_INVALID" });
  assert.equal((await box.call("status", {}, credentials)).transportReady, true);
  run.finish();
  await box.wait(root.requestId);
  await assert.rejects(box.send({}, credentials), { code: "WORKER_IDENTITY_INVALID" });
  const disk = fs.readFileSync(path.join(box.config.paths.jobs, `${root.requestId}.json`), "utf8");
  assert.equal(disk.includes(credentials.token), false);
});

test("stable request IDs deduplicate queued running and completed deliveries", async (t) => {
  const box = await fixture(t, { hold: true });
  const requestId = randomUUID();
  const params = { requestId, prompt: "Once only" };
  const first = await box.send(params);
  assert.equal((await box.send(params)).workerId, first.workerId);
  await until(() => box.runs.length === 1);
  assert.equal((await box.send(params)).workerId, first.workerId);
  await assert.rejects(box.send({ ...params, prompt: "Different work" }), { code: "WORKER_REQUEST_CONFLICT" });
  await assert.rejects(box.send({ ...params, agent: "codex" }), { code: "WORKER_REQUEST_CONFLICT" });
  box.runs[0].finish();
  await box.wait(requestId);
  assert.equal((await box.send(params)).status, "completed");
  assert.equal(box.runs.length, 1);
});

test("queue and per-provider concurrency limits bound dispatch while dedupe still works", async (t) => {
  const box = await fixture(t, { hold: true, limits: { maxConcurrent: 1, maxQueued: 1 } });
  const first = await box.send();
  await until(() => box.runs.length === 1);
  const queuedId = randomUUID();
  const queued = await box.send({ requestId: queuedId, agent: "codex" });
  assert.equal(queued.status, "queued");
  await assert.rejects(box.send({ agent: "antigravity" }), { code: "WORKER_QUEUE_FULL", sent: false });
  assert.equal((await box.send({ requestId: queuedId, agent: "codex" })).workerId, queued.workerId);
  box.runs[0].finish();
  await box.wait(first.requestId);
  await until(() => box.runs.length === 2);
  box.runs[1].finish();
  await box.wait(queuedId);
  const parallel = await fixture(t, { hold: true });
  await parallel.send();
  await parallel.send();
  await parallel.send();
  await until(() => parallel.runs.length === 2);
  await next();
  assert.equal(parallel.runs.length, 2);
  assert.equal([...parallel.relay.jobs.values()].filter(job => job.status === "queued").length, 1);
});

test("delegation depth and total tree limits prevent worker fanout loops", async (t) => {
  const depth = await fixture(t, { hold: true });
  let job = await depth.send({ agent: "codex" });
  for (const agent of ["claude", "antigravity", "codex", "claude"]) {
    await until(() => depth.runs.some(run => run.requestId === job.requestId));
    const parent = depth.runs.find(run => run.requestId === job.requestId);
    job = await depth.send({ agent }, depth.credentials(parent));
  }
  await until(() => depth.runs.some(run => run.requestId === job.requestId));
  const leaf = depth.runs.find(run => run.requestId === job.requestId);
  await assert.rejects(depth.send({ agent: "antigravity" }, depth.credentials(leaf)), { code: "WORKER_DELEGATION_LIMIT" });
  const fanout = await fixture(t, { hold: true });
  await fanout.send({ agent: "codex" });
  await until(() => fanout.runs.length === 1);
  const credentials = fanout.credentials(fanout.runs[0]);
  for (let index = 0; index < 15; index++) await fanout.send({ prompt: `Authorized child ${index}` }, credentials);
  await assert.rejects(fanout.send({ prompt: "Too many children" }, credentials), { code: "WORKER_DELEGATION_LIMIT" });
});

test("denied and revoked projects never reach a CLI adapter", async (t) => {
  const box = await fixture(t);
  box.revoked.add(box.otherProject);
  await assert.rejects(box.send({ cwd: box.otherProject }), { code: "WORKER_PROJECT_NOT_AUTHORIZED", deliveryState: "not_sent" });
  const queued = await box.send();
  box.revoked.add(box.project);
  const result = await box.wait(queued.requestId);
  assert.equal(result.status, "failed");
  assert.equal(result.sent, false);
  assert.equal(result.diagnostic.code, "WORKER_PROJECT_REVOKED");
  assert.equal(box.runs.length, 0);
});

test("an explicitly disabled provider cannot resume its queued job after restart", async t => {
  const box = await fixture(t, { limits: { maxConcurrent: 0 } });
  const { requestId } = await box.send();
  box.config.providers.claude.enabled = false;
  const restarted = box.makeRelay({ maxConcurrent: 1 });
  await restarted.initialize();
  await until(() => ["failed", "completed"].includes(restarted.jobs.get(requestId)?.status));
  const receipt = await restarted.handle(box.request("read", { requestId }));
  assert.equal(receipt.diagnostic?.code, "WORKER_DISABLED");
  assert.equal(receipt.deliveryState, "not_sent");
  assert.equal(restarted.health.get("claude").canAcceptWork, false);
  assert.equal(box.runs.length, 0);
});

test("a queued checkpoint stays bound to a clean revision across restarts", async t => {
  const expectedRevision = "a".repeat(40);
  for (const state of [{ clean: true, revision: "b".repeat(40) }, { clean: false, revision: expectedRevision }, { clean: true, revision: expectedRevision }]) {
    const box = await fixture(t, { limits: { maxConcurrent: 0 } });
    const { requestId } = await box.send({ expectedRevision });
    const restarted = box.makeRelay({ maxConcurrent: 1, checkout: async path => { assert.equal(path, box.project); return state; } });
    await restarted.initialize();
    await until(() => ["failed", "completed"].includes(restarted.jobs.get(requestId)?.status));
    const receipt = await restarted.handle(box.request("read", { requestId }));
    const valid = state.clean && state.revision === expectedRevision;
    assert.equal(box.runs.length, valid ? 1 : 0);
    if (valid) assert.equal(receipt.status, "completed");
    else {
      assert.equal(receipt.diagnostic?.code, "FLEET_CHECKOUT_CHANGED");
      assert.equal(receipt.deliveryState, "not_sent");
    }
  }
});

test("local status returns every in-flight ID independently of the 50-row detail limit", async t => {
  const box = await fixture(t, { hold: true, limits: { maxConcurrent: 1 } });
  const running = await box.send();
  await until(() => box.runs.length === 1);
  const queued = await box.send();
  for (let i = 0; i < 50; i++) {
    const requestId = randomUUID();
    box.relay.jobs.set(requestId, { requestId, agent: "codex", status: "completed", createdAt: "2099-01-01T00:00:00Z" });
  }
  const summary = await box.call("status", { summary: true });
  assert.equal(summary.active + summary.queued, 2);
  assert.deepEqual(new Set(summary.activeRequestIds), new Set([running.requestId, queued.requestId]));
  assert.equal(summary.activeTasks, undefined);
  const options = { summary: true, includeActiveTasks: true };
  const dashboard = await box.call("status", options);
  assert.deepEqual(dashboard.activeTasks.map(row => [row.requestId, row.status]), [[running.requestId, "running"], [queued.requestId, "queued"]]);
  assert.equal(dashboard.activeTasks.some(row => "prompt" in row || "binding" in row || "output" in row), false);
  const recent = await box.call("list", options);
  assert.equal(recent.tasks.length, 50);
  assert.equal(recent.tasks.every(row => row.status === "completed"), true);
  const scoped = await box.call("status", options, box.credentials(box.runs[0]));
  assert.equal(scoped.activeRequestIds, undefined);
  assert.equal(scoped.activeTasks, undefined);
});

test("worker launch rechecks the pin, provider and project after asynchronous preparation", async t => {
  const expectedRevision = "a".repeat(40);
  for (const code of ["FLEET_CHECKOUT_CHANGED", "WORKER_DISABLED", "WORKER_PROJECT_REVOKED"]) {
    let clean = true;
    let sent = false;
    const box = await fixture(t, {
      limits: { checkout: async () => ({ revision: expectedRevision, clean }) },
      run: { codex: async ({ beforeDispatch }) => {
        if (code === "FLEET_CHECKOUT_CHANGED") clean = false;
        if (code === "WORKER_DISABLED") box.config.providers.codex.enabled = false;
        if (code === "WORKER_PROJECT_REVOKED") box.revoked.add(box.project);
        await beforeDispatch();
        sent = true;
        return { output: "unexpected" };
      } },
    });
    const receipt = await box.wait((await box.send({ agent: "codex", expectedRevision })).requestId);
    assert.equal(receipt.diagnostic?.code, code);
    assert.equal(receipt.deliveryState, "not_sent");
    assert.equal(sent, false);
  }
});

test("a late preflight error cannot make an accepted task safe to resend", async t => {
  const box = await fixture(t, { run: { codex: async ({ onEvent }) => {
    await onEvent({ type: "accepted" });
    throw relayFailure("FLEET_CHECKOUT_CHANGED", "Checkout changed after acceptance");
  } } });
  const params = { agent: "codex", requestId: randomUUID() };
  const receipt = await box.wait((await box.send(params)).requestId);
  assert.equal(receipt.deliveryState, "unknown");
  assert.equal(receipt.diagnostic.retrySafe, false);
  assert.equal((await box.send(params)).status, "unknown");
  assert.equal(box.runs.length, 1);
});

test("worker deduplication binds the checkpoint revision and rejects malformed pins", async t => {
  const box = await fixture(t, { limits: { maxConcurrent: 0 } });
  const requestId = randomUUID();
  const expectedRevision = "a".repeat(40);
  await box.send({ requestId, expectedRevision });
  await assert.rejects(box.send({ requestId }), { code: "WORKER_REQUEST_CONFLICT" });
  await assert.rejects(box.send({ requestId, expectedRevision: "b".repeat(40) }), { code: "WORKER_REQUEST_CONFLICT" });
  await assert.rejects(box.send({ expectedRevision: "bad" }), { code: "WORKER_REQUEST_INVALID" });
});

test("workers get the pinned MCP entry and a missing entry fails before dispatch", async t => {
  const box = await fixture(t);
  const directory = path.join(box.directory, "snapshot");
  const entry = path.join(directory, "src", "background-relay-mcp.mjs");
  fs.mkdirSync(path.dirname(entry), { recursive: true });
  fs.writeFileSync(entry, "export {};");
  box.relay.workerRuntime = Promise.resolve({ directory });
  const first = await box.send();
  assert.equal((await box.wait(first.requestId)).status, "completed");
  assert.deepEqual(box.runs[0].relayMcp.args, [entry]);
  fs.unlinkSync(entry);
  const second = await box.send();
  const result = await box.wait(second.requestId);
  assert.equal(result.diagnostic.code, "WORKER_RUNTIME_UNAVAILABLE");
  assert.equal(result.sent, false);
  assert.equal(box.runs.length, 1);
});

test("missing authentication fails before dispatch and persists a report readable after restart", async (t) => {
  const box = await fixture(t, { inspect: { claude: async () => ({ available: true, authenticated: false, ready: false, code: "CLAUDE_CLI_AUTH_REQUIRED", reason: "CLI login required" }) } });
  const job = await box.send();
  const receipt = await box.wait(job.requestId);
  assert.equal(receipt.deliveryState, "not_sent");
  assert.equal(receipt.diagnostic.code, "CLAUDE_CLI_AUTH_REQUIRED");
  assert.equal(box.runs.length, 0);
  const status = await box.call("status");
  assert.equal(status.recentErrors[0].diagnostic.reportId, receipt.diagnostic.reportId);
  const restarted = box.makeRelay();
  await restarted.initialize();
  const restored = await restarted.handle(box.request("read", { requestId: job.requestId }));
  assert.equal(restored.diagnostic.reportId, receipt.diagnostic.reportId);
  assert.equal(restored.diagnostic.timestamp, receipt.diagnostic.timestamp);
  assert.equal(restored.sent, false);
});

test("healthy CLI inspection notes are not mislabeled as failure diagnostics", async t => {
  const box = await fixture(t, { inspect: { codex: async () => ({ available: true, authenticated: true, ready: true, reason: "Model access is not verified" }) } });
  const status = await box.call("status");
  assert.equal(status.workers.find(worker => worker.agent === "codex").diagnostic, null);
});

test("unready providers are blocked except explicitly unverified Antigravity authentication", async (t) => {
  for (const readiness of [
    { agent: "claude", available: true, authenticated: null, code: "CLAUDE_CLI_AUTH_CHECK_FAILED" },
    { agent: "claude", available: true, authenticated: null, code: "CLAUDE_CLI_AUTH_UNVERIFIED" },
    { agent: "antigravity", available: false, authenticated: null, code: "ANTIGRAVITY_CLI_AUTH_UNVERIFIED" },
    { agent: "antigravity", available: true, authenticated: false, code: "ANTIGRAVITY_CLI_AUTH_UNVERIFIED" },
    { agent: "antigravity", available: true, authenticated: null, code: "ANTIGRAVITY_CLI_AUTH_CHECK_FAILED" },
  ]) {
    const blocked = await fixture(t, { inspect: { [readiness.agent]: async () => ({ ...readiness, ready: false, reason: "Worker readiness could not be established" }) } });
    const denied = await blocked.send({ agent: readiness.agent });
    const result = await blocked.wait(denied.requestId);
    assert.equal(result.status, "failed");
    assert.equal(result.sent, false);
    assert.equal(blocked.runs.length, 0);
  }
  const deferred = await fixture(t, { hold: true, inspect: { antigravity: async () => ({ available: true, authenticated: null, ready: false, code: "ANTIGRAVITY_CLI_AUTH_UNVERIFIED", reason: "No non-inference auth probe is available" }) } });
  const created = await deferred.send({ agent: "antigravity" });
  await until(() => deferred.runs.length === 1);
  const status = await deferred.call("status");
  assert.equal(status.workers.find(worker => worker.agent === "antigravity").ready, false);
  assert.equal(status.workers.find(worker => worker.agent === "antigravity").authenticated, null);
  assert.equal(status.workers.find(worker => worker.agent === "antigravity").canAcceptWork, true);
  assert.equal(status.workers.find(worker => worker.agent === "antigravity").readiness, "authentication-unverified");
  assert.equal(status.workers.find(worker => worker.agent === "antigravity").diagnostic, null);
  deferred.runs[0].finish();
  assert.equal((await deferred.wait(created.requestId)).status, "completed");
});

test("post-dispatch crashes remain unknown with no replay while explicit preflight failures remain unsent", async (t) => {
  for (const accepted of [false, true]) {
    const box = await fixture(t, { run: { claude: async settings => { if (accepted) await settings.onEvent({ type: "accepted", sessionId: settings.sessionId }); throw new Error("Unexpected process failure"); } } });
    const params = { requestId: randomUUID(), prompt: "Do not replay" };
    const job = await box.send(params);
    const result = await box.wait(job.requestId);
    assert.equal(result.status, "unknown");
    assert.equal(result.deliveryState, "unknown");
    assert.equal(result.sent, null);
    assert.equal((await box.send(params)).status, "unknown");
    assert.equal(box.runs.length, 1);
  }
  const beforeWrite = await fixture(t, { run: { claude: async () => { throw relayFailure("CLAUDE_WORKER_SPAWN_FAILED", "No process was created"); } } });
  const job = await beforeWrite.send();
  const receipt = await beforeWrite.wait(job.requestId);
  assert.equal(receipt.status, "failed");
  assert.equal(receipt.deliveryState, "not_sent");
  assert.equal(receipt.sent, false);
});

test("restart preserves uncertain work and resumes only receipts that were still queued", async (t) => {
  const box = await fixture(t, { initialize: false });
  box.relay.schedule = () => {};
  const interrupted = await box.send({ prompt: "Previously running" });
  const untouched = await box.send({ prompt: "Still queued" });
  const running = box.relay.jobs.get(interrupted.requestId);
  running.status = "running";
  running.deliveryState = "sent";
  box.relay.persist(running);
  const restarted = box.makeRelay();
  await restarted.initialize();
  await until(() => restarted.jobs.get(untouched.requestId)?.status === "completed" && restarted.active.size === 0);
  assert.deepEqual(box.runs.map(run => run.requestId), [untouched.requestId]);
  const unknown = await restarted.handle(box.request("read", { requestId: interrupted.requestId }));
  assert.equal(unknown.status, "unknown");
  assert.equal(unknown.sent, null);
  assert.equal(unknown.diagnostic.code, "WORKER_INTERRUPTED");
  assert.equal((await restarted.handle(box.request("status"))).recentErrors[0].requestId, interrupted.requestId);
  const secondRestart = box.makeRelay();
  await secondRestart.initialize();
  await next();
  assert.equal(box.runs.length, 1);
  assert.equal((await secondRestart.handle(box.request("read", { requestId: interrupted.requestId }))).diagnostic.reportId, unknown.diagnostic.reportId);
});

test("activity summaries fit the relay transport while individual receipts retain the full output", async t => {
  const box = await fixture(t);
  const output = "x".repeat(256 * 1024);
  const { requestId } = await box.send();
  await box.wait(requestId);
  const original = box.relay.jobs.get(requestId);
  original.output = output;
  for (let i = 0; i < 20; i++) {
    const id = randomUUID();
    box.relay.jobs.set(id, { ...original, requestId: id });
  }
  const serving = await serveBackgroundRelay(box.relay, { protectPipe: async () => {} });
  t.after(() => serving.close());
  const connection = { endpoint: box.config.endpoint, token: box.config.token, workerId: null };
  const list = await callBackgroundRelay("list", { summary: true }, { connection });
  assert.equal(list.tasks.length, 21);
  assert.ok(list.tasks.every(task => task.output.length === 600 && task.outputTruncated));
  const full = await callBackgroundRelay("read", { requestId }, { connection });
  assert.equal(full.output, output);
  assert.equal(full.outputTruncated, false);
});

test("malformed durable receipts fail visibly without replacing their evidence", async (t) => {
  const box = await fixture(t, { initialize: false });
  const file = path.join(box.config.paths.jobs, `${randomUUID()}.json`);
  fs.writeFileSync(file, "malformed receipt", { mode: 0o600 });
  await assert.rejects(box.relay.initialize(), { code: "WORKER_RECEIPT_INVALID" });
  assert.equal(fs.readFileSync(file, "utf8"), "malformed receipt");
});

test("draining refuses new work while finishing queued work already accepted", async (t) => {
  const box = await fixture(t, { hold: true, limits: { maxConcurrent: 1 } });
  const first = await box.send();
  assert.equal(box.relay.idle, false);
  await until(() => box.runs.length === 1);
  const second = await box.send({ agent: "codex" });
  assert.equal((await box.call("drain")).queued, 1);
  assert.equal((await box.send({ requestId: first.requestId })).requestId, first.requestId);
  assert.equal(box.runs.length, 1);
  await assert.rejects(box.send(), { code: "WORKER_RELAY_DRAINING", sent: false });
  box.runs[0].finish();
  await box.wait(first.requestId);
  await until(() => box.runs.length === 2);
  box.runs[1].finish();
  assert.equal((await box.wait(second.requestId)).status, "completed");
  assert.equal(box.relay.idle, true);
});

test("relay shutdown flushes an authenticated receipt that is still being read", { timeout: 30000 }, async t => {
  const box = await fixture(t, { hold: true });
  const task = await box.send();
  await until(() => box.runs.length === 1);
  const serving = await serveBackgroundRelay(box.relay, { protectPipe: async () => {} });
  const original = box.relay.handle.bind(box.relay);
  let close;
  let entered = false;
  box.relay.handle = async request => {
    const result = await original(request);
    if (request.method === "read") {
      entered = true;
      close = serving.close();
      await new Promise(resolve => setTimeout(resolve, 30));
    }
    return result;
  };
  t.after(() => close ?? serving.close());
  const connection = { endpoint: box.config.endpoint, token: box.config.token, workerId: null };
  const receipt = callBackgroundRelay("read", { requestId: task.requestId, waitSec: 3 }, { connection });
  box.runs[0].finish();
  const result = await receipt;
  assert.equal(entered, true);
  assert.equal(result.status, "completed");
  assert.equal(result.requestId, task.requestId);
  await close;
});

test("Windows background relay protects its real pipe before accepting authenticated calls", { skip: process.platform !== "win32" }, async t => {
  const box = await fixture(t);
  assert.match(box.config.endpoint, /^\\\\\.\\pipe\\LOCAL\\minhspark-agent-relay-[a-f0-9]{24}$/);
  const serving = await serveBackgroundRelay(box.relay);
  t.after(() => serving.close());
  const status = await callBackgroundRelay("status", {}, { connection: { endpoint: box.config.endpoint, token: box.config.token, workerId: null } });
  assert.equal(status.transportReady, true);
  assert.equal(status.desktopRequired, false);
});

test("daemon source checks ignore incomplete npm trees and detect a finished replacement", t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "relay-publish-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const root = path.join(directory, "package");
  const src = path.join(root, "src");
  const manifest = path.join(root, "package.json");
  const service = path.join(src, "background-relay-service.mjs");
  const daemon = path.join(src, "background-relay-daemon.mjs");
  const adapter = path.join(src, "background-antigravity-worker.mjs");
  fs.mkdirSync(src, { recursive: true });
  fs.writeFileSync(manifest, JSON.stringify({ version: "1.0.0" }));
  for (const file of [service, daemon, adapter]) fs.writeFileSync(file, "export {};");
  let installing = false;
  const changed = monitorRelaySource(root, () => installing);
  assert.equal(changed(), false);
  fs.renameSync(root, path.join(directory, "old"));
  assert.equal(changed(), false);
  fs.mkdirSync(src, { recursive: true });
  fs.writeFileSync(manifest, JSON.stringify({ version: "1.0.1" }));
  fs.writeFileSync(service, "export {};");
  assert.equal(changed(), false);
  installing = true;
  fs.writeFileSync(daemon, "export {};");
  assert.equal(changed(), false);
  fs.writeFileSync(adapter, "export {};");
  assert.equal(changed(), false);
  installing = false;
  assert.equal(changed(), true);
});

test("the running daemon hosts a Codex account that enables its relay later", { skip: process.platform !== "win32", timeout: 60000 }, async t => {
  const directory = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "relay-daemon-")));
  const primary = path.join(directory, ".codex");
  const second = path.join(directory, ".codex-acc2");
  const env = { ...process.env, AGENT_RELAY_DIRECTORY: path.join(directory, "relay"), USERPROFILE: directory, HOME: directory, CODEX_HOME: primary };
  delete env.CODEX_BRIDGE_HARDENED;
  const { paths, ...config } = configureRelay({ env });
  writeRelayJson(paths.config, { ...config, providers: Object.fromEntries(BACKGROUND_AGENTS.map(name => [name, { enabled: false, executable: null }])) });
  const started = [];
  const stopped = [];
  const relayHosts = { desktopRelayEnvironments, relayHostEnabled, startDesktopRelayHost({ env: hostEnv }) {
    if (relayHostEnabled(hostEnv)) started.push(hostEnv.CODEX_HOME);
    return { async stop() { stopped.push(hostEnv.CODEX_HOME); } };
  } };
  let exited;
  const exit = new Promise(resolve => { exited = resolve; });
  const daemon = await runBackgroundDaemon({ env, exit: exited, relayHosts });
  t.after(async () => { daemon.stop(); await exit; fs.rmSync(directory, { recursive: true, force: true, maxRetries: 5 }); });
  assert.deepEqual(started, []);
  for (const home of [primary, second]) {
    fs.mkdirSync(home);
    fs.writeFileSync(path.join(home, "native-relay.json"), JSON.stringify({ relayThreadId: randomUUID(), desktopTasks: true }));
  }
  await until(() => started.length === 2, 15000);
  assert.deepEqual([...started].sort(), [primary, second].sort());
  await new Promise(resolve => setTimeout(resolve, 2500));
  assert.equal(started.length, 2);
  assert.equal(daemon.relay.accepting, true);
  daemon.stop();
  assert.equal(await exit, 0);
  for (const home of [primary, second]) assert.ok(stopped.includes(home));
});

test("cross-agent capacity returns an unsent error instead of deadlocking behind parent workers", async t => {
  const box = await fixture(t, { hold: true });
  await box.send({ agent: "codex" });
  await box.send({ agent: "codex" });
  await until(() => box.runs.length === 2);
  await box.send({ agent: "claude" }, box.credentials(box.runs[0]));
  await box.send({ agent: "claude" }, box.credentials(box.runs[1]));
  await until(() => box.runs.length === 4);
  const requestId = randomUUID();
  await assert.rejects(box.send({ agent: "codex", requestId }, box.credentials(box.runs[2])), { code: "WORKER_DELEGATION_CAPACITY", sent: false });
  assert.equal(box.relay.jobs.has(requestId), false);
  assert.equal(box.relay.active.size, 4);
});

test("idle updates allow bounded children of already active work to complete", async t => {
  const box = await fixture(t, { hold: true });
  await box.send({ agent: "codex" });
  await until(() => box.runs.length === 1);
  await box.call("drain");
  const child = await box.send({ agent: "claude" }, box.credentials(box.runs[0]));
  await until(() => box.runs.length === 2);
  box.runs[1].finish();
  assert.equal((await box.wait(child.requestId)).status, "completed");
  await assert.rejects(box.send(), { code: "WORKER_RELAY_DRAINING" });
});

test("private IPC serves independently while callers disconnect and native endpoints stay frozen", async (t) => {
  const box = await fixture(t, { hold: true, limits: { maxConcurrent: 1 } });
  const frozenEndpoint = process.platform === "win32" ? `\\\\.\\pipe\\fixture-frozen-native-${randomUUID()}` : path.join(box.directory, "native.sock");
  let nativeConnections = 0;
  const frozen = net.createServer(socket => { nativeConnections++; socket.on("error", () => {}); });
  await new Promise((resolve, reject) => { frozen.once("error", reject); frozen.listen(frozenEndpoint, resolve); });
  t.after(() => new Promise(resolve => frozen.close(resolve)));
  box.relay.env.CODEX_APP_TOOLS_PIPE_PATH = frozenEndpoint;
  let protectedPipe = false;
  const serving = await serveBackgroundRelay(box.relay, { protectPipe: async () => { protectedPipe = true; } });
  t.after(() => serving.close());
  if (process.platform === "win32") assert.equal(protectedPipe, true);
  else assert.equal(fs.statSync(box.config.endpoint).mode & 0o777, 0o600);
  const connection = { endpoint: box.config.endpoint, token: box.config.token, workerId: null };
  const status = await callBackgroundRelay("status", {}, { connection });
  assert.equal(status.transportReady, true);
  assert.equal(status.desktopRequired, false);
  const firstId = randomUUID();
  const secondId = randomUUID();
  const first = await callBackgroundRelay("send", { agent: "claude", requestId: firstId, prompt: "First IPC task", cwd: box.project }, { connection });
  await until(() => box.runs.length === 1);
  const second = await callBackgroundRelay("send", { agent: "codex", requestId: secondId, prompt: "Queued IPC task", cwd: box.project }, { connection });
  assert.equal(first.requestId, firstId);
  assert.equal(second.status, "queued");
  box.runs[0].finish();
  await box.wait(firstId);
  await until(() => box.runs.length === 2);
  box.runs[1].finish();
  await box.wait(secondId);
  assert.equal((await callBackgroundRelay("read", { requestId: secondId }, { connection })).status, "completed");
  assert.equal(nativeConnections, 0);
  await assert.rejects(callBackgroundRelay("status", {}, { connection: { ...connection, token: "incorrect" } }), { code: "WORKER_RELAY_AUTH_FAILED", deliveryState: "not_sent" });
});

test("client transport keeps failed connect and interrupted authentication unsent", async (t) => {
  const box = await fixture(t);
  const connection = { endpoint: box.config.endpoint, token: box.config.token, workerId: null };
  await assert.rejects(callBackgroundRelay("send", {}, { connection, connect() { throw new Error("unavailable"); } }), { code: "WORKER_RELAY_UNAVAILABLE", deliveryState: "not_sent" });
  const dropping = net.createServer(socket => { socket.once("data", () => socket.destroy()); socket.on("error", () => {}); });
  await new Promise((resolve, reject) => { dropping.once("error", reject); dropping.listen(box.config.endpoint, resolve); });
  t.after(() => new Promise(resolve => dropping.close(resolve)));
  await assert.rejects(callBackgroundRelay("send", { requestId: randomUUID() }, { connection, timeoutMs: 100 }), { code: "WORKER_RELAY_TIMEOUT", deliveryState: "not_sent", sent: false });
  await assert.rejects(callBackgroundRelay("status", {}, { connection, timeoutMs: 100 }), { code: "WORKER_RELAY_TIMEOUT", deliveryState: "not_sent" });
});

test("old finished receipts make room for new work and never block a restart", async t => {
  const box = await fixture(t, { limits: { maxRecords: 4 } });
  await box.relay.initialize();
  const ids = [];
  for (let index = 0; index < 7; index += 1) {
    const receipt = await box.send({ prompt: `task ${index}` });
    ids.push(receipt.requestId);
    await until(() => box.relay.jobs.get(receipt.requestId)?.status === "completed");
  }
  assert.ok(box.relay.jobs.size <= 4);
  assert.equal(box.relay.jobs.has(ids[0]), false);
  assert.equal(box.relay.jobs.has(ids.at(-1)), true);
  const stored = fs.readdirSync(box.config.paths.jobs).filter(name => name.endsWith(".json"));
  assert.equal(stored.length, box.relay.jobs.size);
  const restarted = box.makeRelay({ maxRecords: 2 });
  await restarted.initialize();
  assert.ok(restarted.jobs.size <= 2);
});

test("retired worker receipts block replay before and after restart without retaining project or payload", async t => {
  const box = await fixture(t, { limits: { maxRecords: 1 } });
  const params = { requestId: randomUUID(), prompt: "private retired prompt" };
  const original = await box.send(params);
  await box.wait(original.requestId);
  const fresh = await box.send();
  await box.wait(fresh.requestId);
  const retry = { ...params, requestId: params.requestId.toUpperCase() };
  const expired = { code: "WORKER_RECEIPT_EXPIRED", deliveryState: "sent" };
  await assert.rejects(box.send(retry), expired);
  await assert.rejects(box.send({ ...params, requestId: [params.requestId] }), { code: "WORKER_REQUEST_INVALID" });
  const marker = path.join(box.config.paths.jobs, "retired", params.requestId + ".json");
  const raw = fs.readFileSync(marker, "utf8");
  assert.doesNotMatch(raw, /private retired prompt|claude completed|worker-relay-|Authorized fixture task/);
  if (process.platform !== "win32") assert.equal(fs.statSync(marker).mode & 0o777, 0o600);
  const restarted = box.makeRelay({ maxRecords: 8 });
  await restarted.initialize();
  const send = extra => restarted.handle(box.request("send", { agent: "claude", cwd: box.project, ...retry, ...extra }));
  await assert.rejects(send({}), expired);
  await assert.rejects(send({ prompt: "changed" }), { code: "WORKER_REQUEST_CONFLICT" });
  await assert.rejects(send({ cwd: box.otherProject }), { code: "WORKER_REQUEST_CONFLICT" });
  const receipt = await restarted.handle(box.request("read", { requestId: retry.requestId }));
  assert.equal(receipt.workerId, original.workerId);
  assert.equal(receipt.status, "unknown");
  assert.equal(receipt.sent, true);
  assert.equal(receipt.diagnostic.code, expired.code);
  assert.equal(receipt.diagnostic.deliveryState, "sent");
  assert.equal(fs.readFileSync(marker, "utf8"), raw);
  assert.equal(box.runs.length, 2);
});

test("expired uncertain receipts stay scoped to their original delegation tree", async t => {
  const box = await fixture(t, { hold: true, limits: { maxRecords: 1 } });
  const previous = await box.send();
  await until(() => box.runs.length === 1);
  box.runs[0].reject(relayFailure("FIXTURE_LOST", "No reply", "unknown"));
  await box.wait(previous.requestId);
  await box.send();
  await until(() => box.runs.length === 2);
  const id = { requestId: previous.requestId };
  const credentials = box.credentials(box.runs[1]);
  await assert.rejects(box.call("read", id, credentials), { code: "WORKER_RECEIPT_NOT_FOUND" });
  await assert.rejects(box.send(id, credentials), { code: "WORKER_REQUEST_CONFLICT" });
  await assert.rejects(box.send(id), { code: "WORKER_RECEIPT_EXPIRED", deliveryState: "unknown" });
  assert.equal((await box.call("read", id)).sent, null);
  assert.equal(box.runs.length, 2);
});

test("a failed retirement batch preserves every full receipt and interrupted cleanup cannot restart a queued alias", async t => {
  const box = await fixture(t);
  const first = await box.send();
  await box.wait(first.requestId);
  const second = await box.send();
  await box.wait(second.requestId);
  const jobs = box.config.paths.jobs;
  const files = [first, second].map(job => path.join(jobs, job.requestId + ".json"));
  const original = files.map(file => fs.readFileSync(file, "utf8"));
  const retired = path.join(jobs, "retired");
  box.relay.maxRecords = 1;
  let writes = 0;
  const rename = fs.renameSync;
  const mock = t.mock.method(fs, "renameSync", (from, to) => {
    if (path.dirname(to) === retired && ++writes === 2) throw Object.assign(new Error("No space"), { code: "ENOSPC" });
    return rename(from, to);
  });
  try { assert.throws(() => box.relay.prune()); }
  finally { mock.mock.restore(); }
  assert.deepEqual(files.map(file => fs.readFileSync(file, "utf8")), original);
  const marker = path.join(retired, fs.readdirSync(retired)[0]);
  const saved = fs.readFileSync(marker, "utf8");
  fs.writeFileSync(marker, "{}");
  assert.throws(() => box.relay.prune(), { code: "WORKER_RECEIPT_INVALID" });
  assert.deepEqual(files.map(file => fs.readFileSync(file, "utf8")), original);
  assert.equal(fs.readFileSync(marker, "utf8"), "{}");
  fs.writeFileSync(marker, saved);
  const restarted = box.makeRelay();
  await restarted.initialize();
  const index = files.findIndex(file => path.basename(file) === path.basename(marker));
  assert.equal(fs.existsSync(files[index]), false);
  assert.equal(fs.existsSync(files[1 - index]), true);
  const queued = { ...JSON.parse(original[index]), status: "queued", deliveryState: "not_sent" };
  writeRelayJson(files[index], queued);
  await assert.rejects(box.makeRelay().initialize(), { code: "WORKER_RECEIPT_CONFLICT" });
  await next();
  assert.equal(box.runs.length, 2);
  assert.equal(JSON.parse(fs.readFileSync(files[index], "utf8")).status, "queued");
});

test("a legacy uppercase worker receipt retains its identity and a duplicate case alias stops recovery", async t => {
  const box = await fixture(t, { limits: { maxConcurrent: 0 } });
  const first = await box.send();
  const lower = path.join(box.config.paths.jobs, first.requestId + ".json");
  const requestId = first.requestId.toUpperCase();
  const upper = path.join(box.config.paths.jobs, requestId + ".json");
  const queued = JSON.parse(fs.readFileSync(lower, "utf8"));
  fs.unlinkSync(lower);
  writeRelayJson(upper, { ...queued, requestId, rootId: requestId, status: "completed", deliveryState: "sent" });
  const single = box.makeRelay({ maxConcurrent: 1 });
  await single.initialize();
  const duplicate = await single.handle(box.request("send", { agent: "claude", cwd: box.project, requestId: first.requestId, prompt: queued.prompt }));
  assert.equal(duplicate.workerId, first.workerId);
  assert.equal(duplicate.requestId, requestId);
  assert.equal(duplicate.status, "completed");
  if (!fs.existsSync(lower)) {
    writeRelayJson(lower, queued);
    await assert.rejects(box.makeRelay({ maxConcurrent: 1 }).initialize(), { code: "WORKER_RECEIPT_CONFLICT" });
    assert.equal(JSON.parse(fs.readFileSync(lower, "utf8")).status, "queued");
  }
  await next();
  assert.equal(box.runs.length, 0);
});

test("one request ID spelled in upper and lower case runs once", async t => {
  const f = await fixture(t);
  await f.relay.initialize();
  const requestId = randomUUID();
  const actor = { kind: "local-client", id: "user" };
  const input = { agent: "codex", cwd: f.project, prompt: "once" };
  const first = f.relay.enqueue(actor, { ...input, requestId: requestId.toUpperCase() });
  const second = f.relay.enqueue(actor, { ...input, requestId });
  assert.throws(() => f.relay.enqueue(actor, { ...input, requestId: [requestId] }), { code: "WORKER_REQUEST_INVALID" });
  assert.equal(first.requestId, requestId);
  assert.equal(second.workerId, first.workerId);
  await until(() => f.relay.jobs.get(requestId).status === "completed");
  assert.equal(f.runs.length, 1);
});

test("configureRelay validates ANTIGRAVITY_CLI_BIN and drops stale saved antigravity executable", async (t) => {
  const box = await fixture(t);
  const missing = path.join(box.directory, process.platform === "win32" ? "missing-agy.exe" : "missing-agy");
  const withMissingEnv = configureRelay({ env: { ...box.env, ANTIGRAVITY_CLI_BIN: missing } });
  assert.equal(withMissingEnv.providers.antigravity.executable, null);

  const valid = path.join(box.directory, process.platform === "win32" ? "agy.exe" : "agy");
  fs.writeFileSync(valid, "stub", { mode: 0o755 });
  const withValidEnv = configureRelay({ env: { ...box.env, ANTIGRAVITY_CLI_BIN: valid } });
  assert.equal(withValidEnv.providers.antigravity.executable, fs.realpathSync.native(valid));

  fs.unlinkSync(valid);
  const afterDeleted = configureRelay({ env: box.env });
  assert.equal(afterDeleted.providers.antigravity.executable, null);
});
