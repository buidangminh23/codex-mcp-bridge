import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import crypto from "node:crypto";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";
import { test } from "node:test";
import { antigravityDesktopDeliveryDigest, captureAntigravityObservation, createAntigravityDesktopConversation, listAntigravityConversations, observeAntigravityDelivery, runAgentApi } from "../src/antigravity-desktop.mjs";
import { antigravityBridgeDirectory, callAntigravityDesktop } from "../src/antigravity-ipc.mjs";
import { createAntigravityParentGuard, startAntigravitySidecar } from "../src/antigravity-sidecar.mjs";
import { captureCheckoutScope } from "../src/project-scope.mjs";
import { planWork } from "../src/work-router.mjs";
import { readWorkers } from "../src/work-router-sources.mjs";

test("parent guard binds process creation identity and rejects orphan startup", async () => {
  for (const parentPid of [0, 1, -1, NaN, 0x100000000]) {
    await assert.rejects(createAntigravityParentGuard({ parentPid, inspect: async () => { assert.fail("Invalid parent must not be inspected"); } }), /parent is unavailable/);
  }
  for (const rows of [[], [{ pid: 99, processStart: "1" }], [{ pid: 100, processStart: "" }]]) {
    await assert.rejects(createAntigravityParentGuard({ parentPid: 100, inspect: async () => rows }), /parent is unavailable/);
  }
  let row = { pid: 100, processStart: "one" };
  const guard = await createAntigravityParentGuard({ parentPid: 100, inspect: async (args) => {
    assert.deepEqual(args, { parentPid: 100, maxDepth: 1 });
    return row ? [row] : [];
  } });
  await guard();
  row = { pid: 100, processStart: "two" };
  await assert.rejects(guard(), (error) => error.deliveryState === "not_sent");
  row = { pid: 100, processStart: "one" };
  await assert.rejects(guard(), /parent exited or changed/);
});

test("parent guard fails closed on process death or inspection error", async () => {
  for (const failure of ["gone", "error"]) {
    let calls = 0;
    const guard = await createAntigravityParentGuard({ parentPid: 100, inspect: async () => {
      if (++calls === 1) return [{ pid: 100, processStart: "one" }];
      if (failure === "error") throw new Error("Private inspection details");
      return [];
    } });
    await assert.rejects(guard(), (error) => error.deliveryState === "not_sent" && !error.message.includes("Private"));
  }
});

function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "antigravity-sidecar-"));
  fs.chmodSync(directory, 0o700);
  t.after(() => {
    const resolved = fs.realpathSync.native(directory);
    assert.equal(path.dirname(resolved), fs.realpathSync.native(os.tmpdir()));
    assert.ok(path.basename(resolved).startsWith("antigravity-sidecar-"));
    fs.rmSync(resolved, { recursive: true, force: true });
  });
  const state = { alive: true, closed: 0, lost: 0, checks: 0 };
  const options = {
    directory,
    env: { ANTIGRAVITY_AGENTAPI_EXE: "native", ANTIGRAVITY_LS_ADDRESS: "native-address" },
    createParentGuard: async () => async () => { state.checks++; if (!state.alive) throw Object.assign(new Error("Parent unavailable"), { deliveryState: "not_sent" }); },
    serve: async (handler) => { state.handler = handler; return { close: async () => { state.closed++; } }; },
    onParentLost: () => { state.lost++; },
    parentCheckIntervalMs: 10,
  };
  return { state, options };
}

async function settledReceipt(state, request) {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const receipt = await state.handler({ operation: "receipt", ...request });
    if (receipt.status !== "pending") return receipt;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail("Native delivery did not finish");
}

test("multi-root Desktop conversations support verified senders and automatic delivery to the primary folder", async (t) => {
  let db;
  t.after(() => db?.close());
  const { state, options } = fixture(t);
  const home = fs.realpathSync.native(options.directory);
  const directory = path.join(home, ".gemini", "antigravity");
  const child = path.join(home, "child project");
  fs.mkdirSync(directory, { recursive: true });
  fs.mkdirSync(child);
  const conversationId = crypto.randomUUID();
  const projectId = crypto.randomUUID();
  const uris = [home, child].map(folder => pathToFileURL(folder).href);
  const paths = [home, child].map(folder => process.platform === "win32" ? folder.toLowerCase() : folder);
  const projects = path.join(home, ".gemini", "config", "projects");
  fs.mkdirSync(projects, { recursive: true });
  const save = (resources, id = projectId) => fs.writeFileSync(path.join(projects, projectId + ".json"), JSON.stringify({ id, projectResources: { resources } }));
  const resources = [{ gitFolder: { folderUri: uris[0] } }, { folderUri: uris[1] }];
  db = new DatabaseSync(path.join(directory, "conversation_summaries.db"));
  db.exec("CREATE TABLE conversation_summaries (conversation_id TEXT, title TEXT, workspace_uris TEXT, project_id TEXT, status TEXT, not_fully_idle INTEGER, killed INTEGER, app_data_dir TEXT, last_modified_time TEXT, source TEXT)");
  db.prepare("INSERT INTO conversation_summaries VALUES (?, 'Test', ?, ?, 'CASCADE_RUN_STATUS_RUNNING', 1, 0, 'antigravity', '2026-12-20', '')").run(conversationId, JSON.stringify(uris), projectId);
  const metadata = { workspaceUris: uris, projectId };
  options.list = args => listAntigravityConversations({ ...args, home });
  const sent = [];
  options.observeDelivery = record => record;
  options.runNative = async args => {
    assert.equal(args.conversationId, conversationId);
    return runAgentApi({ ...args, home, list: options.list, env: { ...options.env, ANTIGRAVITY_AGENTAPI_EXE: path.join(home, "native"), ANTIGRAVITY_CSRF_TOKEN: "fixture" },
      run: async (_file, argv) => {
        if (argv[1] === "get-conversation-metadata") return { stdout: JSON.stringify({ conversationId, metadata }) };
        sent.push(argv);
        return { stdout: JSON.stringify({ success: true }) };
      } });
  };
  const sidecar = await startAntigravitySidecar(options);
  t.after(() => sidecar.close());
  const request = { operation: "read", conversationId };
  const read = () => state.handler(request);
  assert.deepEqual(await options.list({ surface: "desktop" }), []);
  save(resources.slice(0, 1));
  await assert.rejects(read, /not found/);
  save(resources, crypto.randomUUID());
  await assert.rejects(read, /not found/);
  save(resources);
  const inventory = await state.handler({ operation: "list" });
  assert.equal(inventory.length, 1);
  assert.equal(inventory[0].cwd, paths[0]);
  assert.equal(inventory[0].workspacePaths, undefined);
  const sender = await read();
  assert.equal(sender.cwd, paths[0]);
  assert.deepEqual(sender.workspacePaths, paths);
  assert.equal(sender.projectId, projectId);
  assert.equal(sender.status, "busy");
  const send = async (cwd = paths[0]) => {
    const requestId = crypto.randomUUID();
    await state.handler({ operation: "send", requestId, conversationId, cwd, prompt: "test the native route", sender: { provider: "codex", id: "source" } });
    return settledReceipt(state, { requestId });
  };
  const busyDelivery = await send();
  assert.equal(busyDelivery.status, "accepted");
  assert.equal(busyDelivery.result.deliveredWhileBusy, true);
  assert.equal(sent.length, 1);
  db.exec("UPDATE conversation_summaries SET status = 'CASCADE_RUN_STATUS_IDLE', not_fully_idle = 0");
  assert.equal((await send(paths[1])).status, "failed");
  for (const changed of [[uris[1], uris[0]], [uris[0]], [uris[0], uris[0]], [uris[0], "https://example.invalid/"]]) {
    metadata.workspaceUris = changed;
    await assert.rejects(read);
    assert.equal((await send()).status, "failed");
  }
  metadata.workspaceUris = uris;
  metadata.projectId = crypto.randomUUID();
  await assert.rejects(read, { code: "ANTIGRAVITY_METADATA_MISMATCH" });
  metadata.projectId = projectId;
  assert.equal(sent.length, 1);
  const delivered = await send();
  assert.equal(delivered.status, "accepted");
  assert.equal(delivered.result.deliveredWhileBusy, undefined);
  assert.equal(delivered.nativeObservation.workspaceSha256, crypto.createHash("sha256").update(JSON.stringify(paths)).digest("hex"));
  assert.deepEqual(sent, [
    ["agentapi", "send-message", conversationId, "test the native route"],
    ["agentapi", "send-message", conversationId, "test the native route"],
  ]);
  const inspection = await state.handler({ operation: "human-inspect", conversationId, cwd: paths[0] });
  assert.equal(inspection.cwd, paths[0]);
  assert.equal(inspection.workspacePaths, undefined);
  db.exec("UPDATE conversation_summaries SET source = 'CORTEX_TRAJECTORY_SOURCE_CLI'");
  await assert.rejects(read, /not found/);
  db.exec("UPDATE conversation_summaries SET source = '', killed = 1");
  await assert.rejects(read, /not found/);
});

test("sidecar rejects stale requests and releases socket once without retargeting native environment", async (t) => {
  const { state, options } = fixture(t);
  const sidecar = await startAntigravitySidecar(options);
  t.after(() => sidecar.close());
  assert.equal((await state.handler({ operation: "status" })).available, true);
  state.alive = false;
  await assert.rejects(state.handler({ operation: "status" }), /Parent unavailable/);
  await assert.rejects(state.handler({ operation: "send" }), (error) => error.deliveryState === "not_sent");
  await sidecar.close();
  assert.equal(state.closed, 1);
  assert.equal(state.lost, 1);
  assert.equal(options.env.ANTIGRAVITY_LS_ADDRESS, "native-address");
});

test("sidecar closes on parent death while idle and stops monitoring after close", async (t) => {
  const { state, options } = fixture(t);
  let lost;
  const parentLost = new Promise((resolve) => { lost = resolve; });
  options.onParentLost = lost;
  const sidecar = await startAntigravitySidecar(options);
  t.after(() => sidecar.close());
  state.alive = false;
  const timeout = setTimeout(() => assert.fail("Orphan sidecar remained open"), 1000);
  try { await parentLost; } finally { clearTimeout(timeout); }
  assert.equal(state.closed, 1);
  const checks = state.checks;
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(state.checks, checks);
});

test("sidecar lists bounded reply previews after ownership filtering and preserves complete receipts", async (t) => {
  const { state, options } = fixture(t);
  options.observeDelivery = async (record) => record;
  const sidecar = await startAntigravitySidecar(options);
  t.after(() => sidecar.close());
  const sender = { provider: "codex", id: crypto.randomUUID(), accountFingerprint: "a".repeat(64) };
  const reply = "Preview ".repeat(8192);
  const requestId = crypto.randomUUID();
  const record = {
    requestId, sender, surface: "desktop", cwd: options.directory, conversationId: crypto.randomUUID(), status: "reply_received",
    createdAt: "2026-12-24T09:00:00Z", reply, response: reply, nativeObservation: { status: "ready" },
    result: { status: "reply_received", completed: true, reply, response: reply, assistantItems: [{ text: reply }] },
  };
  const save = (row) => fs.writeFileSync(path.join(options.directory, "desktop-deliveries", `${row.requestId}.json`), JSON.stringify(row));
  save(record);
  save({ ...record, requestId: crypto.randomUUID(), createdAt: "2026-12-24T10:00:00Z", sender: { ...sender, accountFingerprint: "b".repeat(64) } });
  const listed = await state.handler({ operation: "list-receipts", sender, limit: 1 });
  const preview = reply.slice(0, 256);
  assert.equal(listed.length, 1);
  assert.equal(listed[0].requestId, requestId);
  assert.equal(listed[0].reply, preview);
  assert.equal(listed[0].response, preview);
  assert.equal(listed[0].nativeObservation, undefined);
  assert.deepEqual(listed[0].result, { status: "reply_received", completed: true, reply: preview, response: preview });
  assert.deepEqual(await state.handler({ operation: "receipt", requestId }), record);
});

for (const outcome of ["accepted", "unknown", "closed", "project changed"]) {
  test(`overlapping sidecar writes preserve order and stop safely when the first delivery is ${outcome}`, { timeout: 20000 }, async (t) => {
    const { state, options } = fixture(t);
    const conversationId = crypto.randomUUID();
    const opened = Promise.withResolvers();
    const release = Promise.withResolvers();
    const writes = [];
    let projectId = "initial";
    options.observeDelivery = (record) => record;
    options.list = async () => [{ conversationId, cwd: options.directory, surface: "desktop", status: "busy", projectId }];
    options.runNative = async (args) => {
      if (args.command === "metadata") return { metadata: { workspaceUris: [pathToFileURL(options.directory).href], projectId } };
      await args.beforeDispatch?.({ version: 1, status: "unavailable", projectId, promptSha256: "b".repeat(64) });
      writes.push(args.prompt);
      if (args.prompt === "first") {
        opened.resolve();
        await release.promise;
        if (outcome === "unknown") throw Object.assign(new Error("Lost acknowledgement"), { deliveryState: "unknown" });
      }
      return { conversationId: args.conversationId, status: "accepted", completed: false, deliveredWhileBusy: true };
    };
    const sidecar = await startAntigravitySidecar(options);
    t.after(async () => { release.resolve(); await sidecar.close(); });
    const request = (prompt, provider) => ({ operation: "send", requestId: crypto.randomUUID(), conversationId, cwd: options.directory,
      sender: { provider, id: crypto.randomUUID() }, prompt, expectedProjectId: projectId });
    const first = request("first", "codex");
    const second = request("second", "claude");
    const human = { operation: "human-send", requestId: crypto.randomUUID(), conversationId, cwd: options.directory, prompt: "third" };
    const other = { ...request("separate", "codex"), conversationId: crypto.randomUUID() };
    const receipt = ({ requestId }) => settledReceipt(state, { requestId });
    await state.handler(first);
    await opened.promise;
    await state.handler(second);
    await state.handler({ ...second, requestId: second.requestId.toUpperCase() });
    await state.handler(human);
    await state.handler(other);
    assert.equal((await receipt(other)).status, "accepted");
    assert.deepEqual(writes, ["first", "separate"]);
    if (outcome === "closed") await sidecar.close();
    if (outcome === "project changed") projectId = "changed";
    release.resolve();
    assert.equal((await receipt(first)).status, outcome === "unknown" ? "unknown" : "accepted");
    for (const target of [second, human]) {
      const result = await receipt(target);
      if (outcome === "accepted") assert.equal(result.status, "accepted");
      else {
        assert.equal(result.status, "failed");
        assert.equal(result.diagnostic.deliveryState, "not_sent");
      }
    }
    assert.deepEqual(writes, outcome === "accepted" ? ["first", "separate", "second", "third"] : ["first", "separate"]);
  });
}

test("sidecar persists the pre-send boundary and refreshes native replies without resending", async (t) => {
  const { state, options } = fixture(t);
  const requestId = crypto.randomUUID();
  const conversationId = crypto.randomUUID();
  let sends = 0;
  let observations = 0;
  options.runNative = async (args) => {
    sends++;
    await args.beforeDispatch({ version: 1, status: "ready", trajectoryId: crypto.randomUUID(), beforeStepIndex: 12, promptSha256: "b".repeat(64), projectId: "project" });
    const persisted = JSON.parse(fs.readFileSync(path.join(options.directory, "desktop-deliveries", `${requestId}.json`), "utf8"));
    assert.equal(persisted.nativeObservation.beforeStepIndex, 12);
    assert.equal(persisted.status, "pending");
    return { status: "accepted", completed: false, conversationId };
  };
  options.observeDelivery = async (record) => {
    observations++;
    assert.equal(record.nativeObservation.beforeStepIndex, 12);
    return { ...record, status: "reply_received", result: { status: "reply_received", completed: true, response: "native exact reply" } };
  };
  const sidecar = await startAntigravitySidecar(options);
  t.after(() => sidecar.close());
  const request = { operation: "send", requestId, conversationId, cwd: options.directory, sender: { provider: "codex", id: crypto.randomUUID() }, prompt: "Fixture message" };
  assert.equal((await state.handler(request)).status, "pending");
  await new Promise((resolve) => setImmediate(resolve));
  const receipt = await state.handler({ operation: "receipt", requestId });
  assert.equal(receipt.status, "reply_received");
  assert.equal(receipt.result.response, "native exact reply");
  assert.equal((await state.handler(request)).status, "reply_received");
  assert.equal(sends, 1);
  assert.equal(observations, 1);
});

test("fleet sidecar binds the native instance and project before dispatching an Antigravity-authored prompt", async t => {
  const { state, options } = fixture(t);
  const conversationId = crypto.randomUUID();
  let writes = 0;
  options.runNative = async args => {
    await args.beforeDispatch({ version: 1, status: "ready", trajectoryId: crypto.randomUUID(), beforeStepIndex: 12, promptSha256: "b".repeat(64), projectId: "original" });
    writes++;
    return { status: "accepted", completed: false, conversationId };
  };
  const server = await startAntigravitySidecar(options);
  t.after(() => server.close());
  const { instanceId } = await state.handler({ operation: "fleet-status" });
  const request = { operation: "send", instanceId, requestId: crypto.randomUUID(), conversationId, cwd: options.directory,
    prompt: "echo the platform", sender: { id: crypto.randomUUID(), provider: "antigravity", host: "other", accountFingerprint: "c".repeat(64) } };
  await assert.rejects(state.handler({ ...request, instanceId: crypto.randomUUID() }), /sidecar changed/);
  async function submit(expectedProjectId) {
    const requestId = crypto.randomUUID();
    const result = await state.handler({ ...request, requestId, expectedProjectId });
    return result.status === "pending" ? settledReceipt(state, { requestId, instanceId }) : result;
  }
  assert.equal((await submit("different")).status, "failed");
  assert.equal(writes, 0);
  const accepted = await submit("original");
  assert.equal(accepted.sender.provider, "antigravity");
  assert.equal(accepted.status, "accepted");
  assert.equal(writes, 1);
});

test("sidecar keeps unknown reply observations unconfirmed", async (t) => {
  const { state, options } = fixture(t);
  options.runNative = async () => ({ status: "accepted", completed: false });
  options.observeDelivery = async (record) => ({ ...record, replyObservation: { status: "unavailable", code: "ANTIGRAVITY_TRANSCRIPT_UNSUPPORTED" } });
  const sidecar = await startAntigravitySidecar(options);
  t.after(() => sidecar.close());
  const requestId = crypto.randomUUID();
  await state.handler({ operation: "send", requestId, conversationId: crypto.randomUUID(), cwd: options.directory, sender: { provider: "codex", id: crypto.randomUUID() }, prompt: "Fixture message" });
  await new Promise((resolve) => setImmediate(resolve));
  const receipt = await state.handler({ operation: "receipt", requestId });
  assert.equal(receipt.status, "accepted");
  assert.equal(receipt.result.completed, false);
  assert.equal(receipt.replyObservation.status, "unavailable");
});

test("D1: parent guard and sidecar survive transient inspection failures, bound consecutive failures, and close on real death or PID reuse", async (t) => {
  let step = 0;
  const transientGuard = await createAntigravityParentGuard({
    parentPid: 100,
    maxInspectionFailures: 3,
    inspect: async () => {
      step++;
      if (step === 2) throw Object.assign(new Error("Process inspection deadline elapsed"), { code: "ETIMEDOUT" });
      return [{ pid: 100, processStart: "one" }];
    },
  });
  await assert.rejects(transientGuard(), (error) => error.deliveryState === "not_sent" && error.parentOutcome === "failed");
  await transientGuard();

  for (const platform of ["win32", "darwin"]) {
    let calls = 0;
    const posixDeadGuard = await createAntigravityParentGuard({
      parentPid: 100,
      platform,
      inspect: async () => {
        if (++calls === 1) return [{ pid: 100, processStart: "one" }];
        if (platform === "win32") return [];
        throw Object.assign(new Error("Command failed: /bin/ps"), { code: 1, killed: false, signal: null, stdout: "", stderr: "" });
      },
    });
    await assert.rejects(posixDeadGuard(), (error) => error.deliveryState === "not_sent" && error.parentOutcome === "lost");
    await assert.rejects(posixDeadGuard(), (error) => error.parentOutcome === "lost");
    assert.equal(calls, 2);
  }

  const { state, options } = fixture(t);
  let mode = "alive";
  let inspected = 0;
  let inspectionExhausted = 0;
  let sends = 0;
  options.parentCheckIntervalMs = 15;
  options.onInspectionFailure = () => { inspectionExhausted++; };
  options.runNative = async () => { sends++; return { status: "accepted", completed: false }; };
  options.createParentGuard = () => createAntigravityParentGuard({
    parentPid: 100,
    maxInspectionFailures: 3,
    inspect: async () => {
      inspected++;
      if (mode === "alive") return [{ pid: 100, processStart: "start-1" }];
      if (mode === "transient") throw Object.assign(new Error("Timeout"), { code: "ETIMEDOUT" });
      if (mode === "reused") return [{ pid: 100, processStart: "start-2" }];
      return [];
    },
  });
  const sidecar = await startAntigravitySidecar(options);
  t.after(() => sidecar.close());

  mode = "transient";
  await assert.rejects(
    state.handler({ operation: "send", requestId: crypto.randomUUID(), conversationId: crypto.randomUUID(), cwd: options.directory, sender: { provider: "codex", id: crypto.randomUUID() }, prompt: "Must not dispatch" }),
    (error) => error.deliveryState === "not_sent",
  );
  assert.equal(sends, 0);
  assert.equal(state.closed, 0);
  assert.equal(state.lost, 0);

  mode = "transient";
  await assert.rejects(state.handler({ operation: "status" }), (error) => error.deliveryState === "not_sent");
  assert.equal(state.closed, 0);

  mode = "alive";
  assert.equal((await state.handler({ operation: "status" })).available, true);
  assert.equal(state.closed, 0);

  mode = "transient";
  await assert.rejects(state.handler({ operation: "status" }), (error) => error.deliveryState === "not_sent");
  await assert.rejects(state.handler({ operation: "status" }), (error) => error.deliveryState === "not_sent");
  assert.equal(state.closed, 0);
  assert.equal(inspectionExhausted, 0);
  await assert.rejects(state.handler({ operation: "status" }), (error) => error.deliveryState === "not_sent" && error.parentOutcome === "exhausted");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(state.closed, 1);
  assert.equal(inspectionExhausted, 1);
  assert.equal(state.lost, 0);

  const reused = fixture(t);
  let reusedStep = 0;
  let reusedExhausted = 0;
  reused.options.onInspectionFailure = () => { reusedExhausted++; };
  reused.options.createParentGuard = () => createAntigravityParentGuard({
    parentPid: 100,
    maxInspectionFailures: 3,
    inspect: async () => [{ pid: 100, processStart: ++reusedStep <= 2 ? "start-1" : "start-2" }],
  });
  const reusedSidecar = await startAntigravitySidecar(reused.options);
  t.after(() => reusedSidecar.close());
  await assert.rejects(reused.state.handler({ operation: "status" }), (error) => error.deliveryState === "not_sent" && error.parentOutcome === "lost");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(reused.state.closed, 1);
  assert.equal(reused.state.lost, 1);
  assert.equal(reusedExhausted, 0);
});

test("parent guard treats empty ancestry as transient while parent PID is alive and lost when dead", async (t) => {
  let alive = true;
  let empty = false;
  let exhausted = 0;
  const { state, options } = fixture(t);
  options.onInspectionFailure = () => { exhausted++; };
  options.createParentGuard = () => createAntigravityParentGuard({
    parentPid: 100,
    maxInspectionFailures: 3,
    probeAlive: () => alive,
    inspect: async () => empty ? [] : [{ pid: 100, processStart: "start-1" }],
  });
  const sidecar = await startAntigravitySidecar(options);
  t.after(() => sidecar.close());

  empty = true;
  await assert.rejects(
    state.handler({ operation: "status" }),
    (error) => error.code === "ANTIGRAVITY_PARENT_UNVERIFIED" && error.deliveryState === "not_sent" && error.parentOutcome === "failed",
  );
  assert.equal(state.closed, 0);
  assert.equal(state.lost, 0);

  empty = false;
  assert.equal((await state.handler({ operation: "status" })).available, true);

  empty = true;
  await assert.rejects(state.handler({ operation: "status" }), (error) => error.parentOutcome === "failed");
  await assert.rejects(state.handler({ operation: "status" }), (error) => error.parentOutcome === "failed");
  assert.equal(state.closed, 0);
  await assert.rejects(state.handler({ operation: "status" }), (error) => error.parentOutcome === "exhausted");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(state.closed, 1);
  assert.equal(exhausted, 1);
  assert.equal(state.lost, 0);

  const dead = fixture(t);
  let deadCalls = 0;
  dead.options.createParentGuard = () => createAntigravityParentGuard({
    parentPid: 100,
    probeAlive: () => false,
    inspect: async () => ++deadCalls <= 2 ? [{ pid: 100, processStart: "start-1" }] : [],
  });
  const deadSidecar = await startAntigravitySidecar(dead.options);
  t.after(() => deadSidecar.close());
  await assert.rejects(
    dead.state.handler({ operation: "status" }),
    (error) => error.code === "ANTIGRAVITY_PARENT_LOST" && error.parentOutcome === "lost",
  );
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(dead.state.closed, 1);
  assert.equal(dead.state.lost, 1);
});

for (const outcome of ["lost", "exhausted"]) {
  test(`a request that finds the parent ${outcome} is answered as not sent before the socket closes`, { timeout: 20000 }, async (t) => {
    const { state, options } = fixture(t);
    delete options.serve;
    let mode = "alive";
    let stopped;
    const closed = new Promise((resolve) => { stopped = resolve; });
    options.parentCheckIntervalMs = 60000;
    options.onParentLost = () => stopped("lost");
    options.onInspectionFailure = () => stopped("exhausted");
    options.createParentGuard = () => createAntigravityParentGuard({ parentPid: 100, maxInspectionFailures: 1, inspect: async () => {
      if (mode === "exhausted") throw Object.assign(new Error("Timeout"), { code: "ETIMEDOUT" });
      return mode === "lost" ? [] : [{ pid: 100, processStart: "start-1" }];
    } });
    const sidecar = await startAntigravitySidecar(options);
    t.after(() => sidecar.close());
    mode = outcome;
    await assert.rejects(
      callAntigravityDesktop({ operation: "send", requestId: crypto.randomUUID(), conversationId: crypto.randomUUID(), cwd: options.directory, sender: { provider: "codex", id: crypto.randomUUID() }, prompt: "Must not dispatch" }, { directory: options.directory, timeoutMs: 5000 }),
      (error) => {
        assert.equal(error.code, outcome === "lost" ? "ANTIGRAVITY_PARENT_LOST" : "ANTIGRAVITY_PARENT_INSPECTION_EXHAUSTED");
        assert.equal(error.deliveryState, "not_sent");
        assert.equal(error.diagnostic.retrySafe, true);
        return true;
      },
    );
    assert.equal(await closed, outcome);
    assert.equal(state.closed, 0);
  });
}

test("a transient parent refusal makes no claim about an earlier delivery", async () => {
  let calls = 0;
  const guard = await createAntigravityParentGuard({ parentPid: 100, inspect: async () => {
    if (++calls > 1) throw Object.assign(new Error("Timeout"), { code: "ETIMEDOUT" });
    return [{ pid: 100, processStart: "start-1" }];
  } });
  await assert.rejects(guard(), (error) => {
    assert.equal(error.code, "ANTIGRAVITY_PARENT_UNVERIFIED");
    assert.doesNotMatch(error.message, /no message was sent/i);
    return true;
  });
});

test("the idle parent watch outlives a transient failure and still notices parent death", { timeout: 5000 }, async (t) => {
  const { state, options } = fixture(t);
  const outcomes = ["alive", "alive", "transient", "alive"];
  let lost;
  const parentLost = new Promise((resolve) => { lost = resolve; });
  options.parentCheckIntervalMs = 5;
  options.onParentLost = lost;
  options.onInspectionFailure = () => assert.fail("One transient failure must not exhaust the guard");
  options.createParentGuard = () => createAntigravityParentGuard({ parentPid: 100, maxInspectionFailures: 3, inspect: async () => {
    const outcome = outcomes.shift();
    if (outcome === "transient") throw Object.assign(new Error("Timeout"), { code: "ETIMEDOUT" });
    return outcome === "alive" ? [{ pid: 100, processStart: "start-1" }] : [];
  } });
  const keepAlive = setInterval(() => {}, 1000);
  t.after(() => clearInterval(keepAlive));
  const sidecar = await startAntigravitySidecar(options);
  t.after(() => sidecar.close());
  await parentLost;
  assert.deepEqual(outcomes, []);
  assert.equal(state.closed, 1);
});

test("a transient failure of the startup parent check does not stop the sidecar", async (t) => {
  const { state, options } = fixture(t);
  let calls = 0;
  options.parentCheckIntervalMs = 60000;
  options.createParentGuard = () => createAntigravityParentGuard({ parentPid: 100, maxInspectionFailures: 3, inspect: async () => {
    if (++calls === 2) throw Object.assign(new Error("Timeout"), { code: "ETIMEDOUT" });
    return [{ pid: 100, processStart: "start-1" }];
  } });
  const sidecar = await startAntigravitySidecar(options);
  t.after(() => sidecar.close());
  assert.equal(calls, 2);
  assert.equal(state.closed, 0);
  assert.equal((await state.handler({ operation: "status" })).available, true);
});

test("sidecar creates a Desktop conversation on a requested model and never sends to an existing one as the user", async (t) => {
  let db;
  t.after(() => db?.close());
  const { state, options } = fixture(t);
  const home = fs.realpathSync.native(options.directory);
  const projectId = crypto.randomUUID();
  const createdConversationId = crypto.randomUUID();
  const existingConversationId = crypto.randomUUID();
  const projectsDir = path.join(home, ".gemini", "config", "projects");
  const desktopDir = path.join(home, ".gemini", "antigravity");
  fs.mkdirSync(projectsDir, { recursive: true });
  fs.mkdirSync(desktopDir, { recursive: true });
  const uri = pathToFileURL(home).href;
  fs.writeFileSync(path.join(projectsDir, `${projectId}.json`), JSON.stringify({ id: projectId, projectResources: { resources: [{ folderUri: uri }] } }));
  db = new DatabaseSync(path.join(desktopDir, "conversation_summaries.db"));
  db.exec("CREATE TABLE conversation_summaries (conversation_id TEXT, title TEXT, workspace_uris TEXT, project_id TEXT, status TEXT, not_fully_idle INTEGER, killed INTEGER, app_data_dir TEXT, last_modified_time TEXT, source TEXT)");
  db.prepare("INSERT INTO conversation_summaries VALUES (?, 'Existing', ?, ?, 'CASCADE_RUN_STATUS_IDLE', 0, 0, 'antigravity', '2026-12-25', '')").run(existingConversationId, JSON.stringify([uri]), projectId);

  const createCalls = [];
  const nativeArgs = [];
  options.env = { ANTIGRAVITY_AGENTAPI_EXE: path.join(home, "native.exe"), ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:59404", ANTIGRAVITY_CSRF_TOKEN: "csrf-secret", HOME: home, USERPROFILE: home };
  options.list = (args) => listAntigravityConversations({ ...args, home });
  options.createNative = (args) => createAntigravityDesktopConversation({
    ...args,
    home,
    env: options.env,
    request: async (url, init) => {
      createCalls.push({ url, headers: init.headers, body: JSON.parse(init.body) });
      return new Response(JSON.stringify({ conversation: { id: createdConversationId, metadata: { projectId } } }), { status: 200 });
    },
  });
  options.runNative = (args) => runAgentApi({
    ...args,
    home,
    list: options.list,
    env: options.env,
    run: async (_exe, argv) => {
      if (argv[1] === "get-conversation-metadata") return { stdout: JSON.stringify({ conversationId: argv[2], metadata: { workspaceUris: [uri], projectId } }) };
      nativeArgs.push(argv);
      return { stdout: JSON.stringify({ success: true }) };
    },
  });
  options.observeDelivery = (record) => record;

  const sidecar = await startAntigravitySidecar(options);
  t.after(() => sidecar.close());
  const status = await state.handler({ operation: "status" });
  assert.equal(status.createsConversations, true);
  assert.equal(status.modelSelectionSupported, true);

  const createReqId = crypto.randomUUID();
  await state.handler({
    operation: "create",
    requestId: createReqId,
    cwd: home,
    model: "gemini-4-neon-high",
    title: "New Desktop Handoff",
    prompt: "Build the feature",
    sender: { provider: "claude", id: "session-1", accountFingerprint: "a".repeat(64) },
  });
  const createdReceipt = await settledReceipt(state, { requestId: createReqId });
  assert.equal(createdReceipt.status, "accepted");
  assert.equal(createdReceipt.conversationId, createdConversationId);
  assert.equal(createdReceipt.result.modelRequested, "gemini-4-neon-high");
  assert.equal(createdReceipt.result.modelApplied, false);
  assert.equal(createCalls.length, 1);
  assert.equal(createCalls[0].body.projectId, projectId);
  assert.equal(createCalls[0].body.model, "gemini-4-neon-high");
  assert.equal(createCalls[0].body.title, "New Desktop Handoff");

  const sendReqId = crypto.randomUUID();
  await assert.rejects(state.handler({
    operation: "send", requestId: crypto.randomUUID(), conversationId: existingConversationId, cwd: home, model: "pro", prompt: "Continue on pro",
    sender: { provider: "claude", id: "session-1", accountFingerprint: "a".repeat(64) },
  }), (error) => error.code === "ANTIGRAVITY_MODEL_SELECTION_UNSUPPORTED" && error.deliveryState === "not_sent");
  await assert.rejects(runAgentApi({ command: "send", conversationId: existingConversationId, expectedCwd: home, prompt: "x", model: "pro", home, env: options.env, run: async () => assert.fail("nothing may be sent") }),
    (error) => error.code === "ANTIGRAVITY_MODEL_SELECTION_UNSUPPORTED" && error.deliveryState === "not_sent");
  await state.handler({
    operation: "send",
    requestId: sendReqId,
    conversationId: existingConversationId,
    cwd: home,
    title: "Follow-up turn",
    prompt: "Continue on pro",
    sender: { provider: "claude", id: "session-1", accountFingerprint: "a".repeat(64) },
  });
  const sendReceipt = await settledReceipt(state, { requestId: sendReqId });
  assert.equal(sendReceipt.status, "accepted");
  assert.deepEqual(nativeArgs, [["agentapi", "send-message", "--title=Follow-up turn", existingConversationId, "Continue on pro"]]);
});

test("sidecar runs as the main module when launched through a linked directory", (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "antigravity-sidecar-link-"));
  const link = path.join(directory, "src");
  t.after(() => {
    fs.unlinkSync(link);
    fs.rmdirSync(directory);
  });
  fs.symlinkSync(fileURLToPath(new URL("../src", import.meta.url)), link, "junction");
  const { version } = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  const output = execFileSync(process.execPath, [path.join(link, "antigravity-sidecar.mjs"), "--version"], { encoding: "utf8", windowsHide: true, timeout: 30_000 });
  assert.equal(output, `${version}\n`);
});

test("real sidecar main process exits with code 1 after repeated parent inspection failures and code 0 on parent loss", { timeout: 20000 }, async (t) => {
  const sidecarEntry = fileURLToPath(new URL("../src/antigravity-sidecar.mjs", import.meta.url));
  const senderContextUrl = new URL("../src/claude-sender-context.mjs", import.meta.url).href;

  for (const [mode, expectedExit] of [["exhaust", 1], ["lost", 0]]) {
    const home = fs.realpathSync.native(fs.mkdtempSync(path.join(process.platform === "darwin" ? "/tmp" : os.tmpdir(), `sidecar-exit-${mode}-`)));
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    const bridgeDir = antigravityBridgeDirectory(home);
    fs.mkdirSync(bridgeDir, { recursive: true, mode: 0o700 });
    const loaderPath = path.join(home, "loader.mjs");
    const registerPath = path.join(home, "register.mjs");
    fs.writeFileSync(loaderPath, `
export async function load(url, context, nextLoad) {
  if (url === ${JSON.stringify(senderContextUrl)}) {
    return {
      format: "module",
      shortCircuit: true,
      source: \`
        let calls = 0;
        export async function readProcessAncestry({ parentPid }) {
          calls += 1;
          if (calls <= 2) return [{ pid: parentPid, parentPid: 1, processStart: "initial-parent" }];
          if (${JSON.stringify(mode)} === "lost") return [{ pid: parentPid, parentPid: 1, processStart: "reused-parent" }];
          throw Object.assign(new Error("Simulated parent inspector failure"), { code: "ETIMEDOUT" });
        }
        export async function runProcessInspector() { throw new Error("unused"); }
        export async function stopProcessInspectors() {}
      \`,
    };
  }
  return nextLoad(url, context);
}
`);
    fs.writeFileSync(registerPath, `import { register } from "node:module"; register(${JSON.stringify(pathToFileURL(loaderPath).href)});\n`);

    const child = spawn(process.execPath, ["--import", pathToFileURL(registerPath).href, sidecarEntry], {
      env: {
        ...process.env,
        HOME: home,
        USERPROFILE: home,
        ANTIGRAVITY_AGENTAPI_EXE: process.execPath,
        ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:59999",
      },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    child.stdout.resume();
    child.stderr.resume();
    const exited = new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", (code, signal) => resolve({ code, signal }));
    });
    t.after(() => { if (child.exitCode === null) child.kill(); });

    const deadline = Date.now() + 8000;
    let connected = false;
    while (Date.now() < deadline && child.exitCode === null) {
      try {
        await callAntigravityDesktop({ operation: "status" }, { directory: bridgeDir, timeoutMs: 500 });
        connected = true;
      } catch (error) {
        if (error?.fromSidecar) {
          connected = true;
          if (error.code === "ANTIGRAVITY_PARENT_INSPECTION_EXHAUSTED" || error.code === "ANTIGRAVITY_PARENT_LOST") break;
        } else if (!connected) {
          await new Promise((r) => setTimeout(r, 40));
        }
      }
    }
    const outcome = await exited;
    assert.equal(connected, true, `sidecar subprocess (${mode}) should accept IPC before exiting`);
    assert.equal(outcome.signal, null);
    assert.equal(outcome.code, expectedExit);
  }
});

test("refuses CreateConversation when cwd is only a secondary multi-root project folder and reports unknown on post-create workspace mismatch", async (t) => {
  const { options } = fixture(t);
  const home = fs.realpathSync.native(options.directory);
  const folderA = path.join(home, "folder-a");
  const folderB = path.join(home, "folder-b");
  const projectsDir = path.join(home, ".gemini", "config", "projects");
  fs.mkdirSync(folderA, { recursive: true });
  fs.mkdirSync(folderB, { recursive: true });
  fs.mkdirSync(projectsDir, { recursive: true });
  const projectId = crypto.randomUUID();
  const uriA = pathToFileURL(folderA).href;
  const uriB = pathToFileURL(folderB).href;
  fs.writeFileSync(path.join(projectsDir, `${projectId}.json`), JSON.stringify({
    id: projectId,
    projectResources: { resources: [{ folderUri: uriA }, { folderUri: uriB }] },
  }));
  const env = { ANTIGRAVITY_AGENTAPI_EXE: path.join(home, "native.exe"), ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:59404", ANTIGRAVITY_CSRF_TOKEN: "csrf-secret", HOME: home, USERPROFILE: home };
  let createCalls = 0;
  await assert.rejects(
    createAntigravityDesktopConversation({
      cwd: folderB,
      prompt: "Must refuse secondary folder",
      home,
      env,
      request: async () => { createCalls++; return new Response("{}", { status: 200 }); },
    }),
    (error) => error.code === "ANTIGRAVITY_PROJECT_MISSING" && error.deliveryState === "not_sent",
  );
  assert.equal(createCalls, 0);

  const misplaced = crypto.randomUUID();
  await assert.rejects(
    createAntigravityDesktopConversation({
      cwd: folderA, prompt: "Another project answered", home, env,
      request: async () => new Response(JSON.stringify({ conversation: { id: misplaced, metadata: { projectId: crypto.randomUUID(), workspaceUris: [uriA] } } }), { status: 200 }),
    }),
    (error) => error.code === "ANTIGRAVITY_METADATA_MISMATCH" && error.deliveryState === "unknown" && error.conversationId === misplaced,
  );

  const createdId = crypto.randomUUID();
  await assert.rejects(
    createAntigravityDesktopConversation({
      cwd: folderA,
      prompt: "Primary folder create with mismatched native workspace",
      home,
      env,
      request: async () => new Response(JSON.stringify({ conversation: { id: createdId, metadata: { projectId } } }), { status: 200 }),
      run: async () => ({ stdout: JSON.stringify({ conversationId: createdId, metadata: { workspaceUris: [uriB, uriA], projectId } }) }),
    }),
    (error) => error.deliveryState === "unknown" && error.conversationId === createdId,
  );
});

function pbVarint(value) {
  const bytes = [];
  let remaining = BigInt(value);
  do {
    const byte = Number(remaining & 127n);
    remaining >>= 7n;
    bytes.push(byte | (remaining ? 128 : 0));
  } while (remaining);
  return Buffer.from(bytes);
}

function pbField(number, value) {
  if (typeof value === "number") return Buffer.concat([pbVarint(number * 8), pbVarint(value)]);
  const bytes = Buffer.from(value);
  return Buffer.concat([pbVarint(number * 8 + 2), pbVarint(bytes.length), bytes]);
}

function pbStep({ index, type, status = 3, executionId, time, userContent = "hello", response = "done", recipient }) {
  const timestamp = Buffer.concat([pbField(1, Math.floor(time / 1000)), pbField(2, time % 1000 * 1000000)]);
  const metadata = Buffer.concat([pbField(1, timestamp), pbField(7, timestamp), pbField(8, timestamp), pbField(12, executionId)]);
  const payload = type === 14
    ? pbField(19, pbField(2, userContent))
    : type === 101
      ? pbField(114, pbField(4, Buffer.concat([pbField(1, crypto.randomUUID()), pbField(2, recipient), pbField(3, "system"), pbField(4, userContent), pbField(11, 0)])))
      : pbField(20, Buffer.concat([pbField(1, response), pbField(12, 2)]));
  return { idx: index, step_type: type, status, step_format: 0, metadata, step_payload: Buffer.concat([pbField(1, type), pbField(4, status), pbField(5, metadata), payload]) };
}

test("sidecar Desktop send with a title observes native reply_received", async (t) => {
  let summariesDb;
  let convDb;
  t.after(() => { summariesDb?.close(); convDb?.close(); });
  const { state, options } = fixture(t);
  const home = fs.realpathSync.native(options.directory);
  const projectId = crypto.randomUUID();
  const conversationId = crypto.randomUUID();
  const trajectoryId = crypto.randomUUID();
  const executionId = crypto.randomUUID();
  const projectsDir = path.join(home, ".gemini", "config", "projects");
  const convDir = path.join(home, ".gemini", "antigravity", "conversations");
  fs.mkdirSync(projectsDir, { recursive: true });
  fs.mkdirSync(convDir, { recursive: true });
  const uri = pathToFileURL(home).href;
  fs.writeFileSync(path.join(projectsDir, `${projectId}.json`), JSON.stringify({ id: projectId, projectResources: { resources: [{ folderUri: uri }] } }));
  summariesDb = new DatabaseSync(path.join(home, ".gemini", "antigravity", "conversation_summaries.db"));
  summariesDb.exec("CREATE TABLE conversation_summaries (conversation_id TEXT, title TEXT, workspace_uris TEXT, project_id TEXT, status TEXT, not_fully_idle INTEGER, killed INTEGER, app_data_dir TEXT, last_modified_time TEXT, source TEXT)");
  summariesDb.prepare("INSERT INTO conversation_summaries VALUES (?, 'Existing', ?, ?, 'CASCADE_RUN_STATUS_IDLE', 0, 0, 'antigravity', '2026-12-25', '')").run(conversationId, JSON.stringify([uri]), projectId);
  convDb = new DatabaseSync(path.join(convDir, `${conversationId}.db`));
  convDb.exec("CREATE TABLE trajectory_meta (trajectory_id TEXT, cascade_id TEXT); CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_format INTEGER, metadata BLOB, step_payload BLOB)");
  convDb.prepare("INSERT INTO trajectory_meta VALUES (?, ?)").run(trajectoryId, conversationId);

  const promptText = "Run turn with a title";
  options.env = { ANTIGRAVITY_AGENTAPI_EXE: path.join(home, "native.exe"), ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:59404", ANTIGRAVITY_CSRF_TOKEN: "csrf", HOME: home, USERPROFILE: home };
  options.list = (args) => listAntigravityConversations({ ...args, home });
  options.observeDelivery = (record) => observeAntigravityDelivery(record, { home, list: options.list });
  options.runNative = (args) => runAgentApi({
    ...args,
    home,
    list: options.list,
    env: options.env,
    run: async (_exe, argv) => {
      if (argv[1] === "get-conversation-metadata") return { stdout: JSON.stringify({ conversationId, metadata: { workspaceUris: [uri], projectId } }) };
      const now = Date.now();
      const s1 = pbStep({ index: 0, type: 101, executionId, time: now, userContent: promptText, recipient: conversationId });
      const s2 = pbStep({ index: 1, type: 15, executionId, time: now + 50, response: "titled reply" });
      convDb.prepare("INSERT INTO steps VALUES (?, ?, ?, ?, ?, ?)").run(s1.idx, s1.step_type, s1.status, s1.step_format, s1.metadata, s1.step_payload);
      convDb.prepare("INSERT INTO steps VALUES (?, ?, ?, ?, ?, ?)").run(s2.idx, s2.step_type, s2.status, s2.step_format, s2.metadata, s2.step_payload);
      return { stdout: JSON.stringify({ success: true }) };
    },
  });

  const sidecar = await startAntigravitySidecar(options);
  t.after(() => sidecar.close());
  const requestId = crypto.randomUUID();
  await state.handler({
    operation: "send",
    requestId,
    conversationId,
    cwd: home,
    title: "Custom Turn Title",
    prompt: promptText,
    sender: { provider: "codex", id: crypto.randomUUID(), accountFingerprint: "b".repeat(64) },
  });
  const receipt = await settledReceipt(state, { requestId });
  assert.equal(receipt.status, "reply_received");
  assert.equal(receipt.result.reply, "titled reply");
});

test("reports modelRequested and sets modelApplied only on readback while plan_work names the model and keeps modelApplied false", async (t) => {
  const { options } = fixture(t);
  const home = fs.realpathSync.native(options.directory);
  const projectId = crypto.randomUUID();
  const projectsDir = path.join(home, ".gemini", "config", "projects");
  fs.mkdirSync(projectsDir, { recursive: true });
  const uri = pathToFileURL(home).href;
  fs.writeFileSync(path.join(projectsDir, `${projectId}.json`), JSON.stringify({ id: projectId, projectResources: { resources: [{ folderUri: uri }] } }));
  const env = { ANTIGRAVITY_AGENTAPI_EXE: path.join(home, "native.exe"), ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:59404", ANTIGRAVITY_CSRF_TOKEN: "csrf", HOME: home, USERPROFILE: home };

  const idConfirmed = crypto.randomUUID();
  const confirmed = await createAntigravityDesktopConversation({
    cwd: home,
    prompt: "Confirmed model readback",
    model: "gemini-4-neon-high",
    home,
    env,
    request: async () => new Response(JSON.stringify({ conversation: { id: idConfirmed, metadata: { projectId, workspaceUris: [uri], model: "gemini-4-neon-high" } } }), { status: 200 }),
  });
  assert.equal(confirmed.modelRequested, "gemini-4-neon-high");
  assert.equal(confirmed.model, "gemini-4-neon-high");
  assert.equal(confirmed.modelApplied, true);

  const idFallback = crypto.randomUUID();
  const fallback = await createAntigravityDesktopConversation({
    cwd: home,
    prompt: "Flash fallback readback",
    model: "gemini-4-neon-high",
    home,
    env,
    request: async () => new Response(JSON.stringify({ conversation: { id: idFallback, metadata: { projectId, workspaceUris: [uri], model: "flash" } } }), { status: 200 }),
  });
  assert.equal(fallback.modelRequested, "gemini-4-neon-high");
  assert.equal(fallback.model, "flash");
  assert.equal(fallback.modelApplied, false);

  fs.writeFileSync(path.join(home, ".claude.json"), JSON.stringify({
    mcpServers: { "antigravity-bridge": { args: ["/pkg/src/mcp-supervisor.mjs", "antigravity-bridge.mjs"] } },
  }));
  const antigravityWorker = async (models) => (await readWorkers({
    caller: "claude",
    env: { HOME: home, USERPROFILE: home, CODEX_HOME: path.join(home, ".codex") },
    accounts: {},
    quota: async () => null,
    antigravityModels: async () => models,
  })).workers.find((w) => w.agent === "antigravity");
  assert.equal(await antigravityWorker([]), undefined);
  const agWorker = await antigravityWorker(["gemini-4-neon-high"]);
  const [assignment] = planWork({
    tasks: [{ id: "r1", title: "Research", kind: "research", difficulty: "complex" }],
    workers: [agWorker],
  });
  assert.equal(assignment.model, "gemini-4-neon-high");
  assert.equal(assignment.route.tool, "create_antigravity_conversation");
  assert.equal(assignment.route.modelApplied, false);
  assert.match(assignment.route.how, /Check modelApplied on the receipt/);
});

test("observeAntigravityDelivery returns pending ANTIGRAVITY_MESSAGE_NOT_OBSERVED for create while summary row is not yet visible and fails after the bounded window", async (t) => {
  const { options } = fixture(t);
  const home = fs.realpathSync.native(options.directory);
  const conversationId = crypto.randomUUID();
  const sender = { provider: "codex", id: crypto.randomUUID(), accountFingerprint: "a".repeat(64) };
  const prompt = "create prompt";
  const digest = crypto.createHash("sha256").update(JSON.stringify({ surface: "desktop", cwd: home, sender, prompt })).digest("hex");
  const createdMs = 1793706600000;
  const record = {
    requestId: crypto.randomUUID(),
    digest,
    status: "accepted",
    operation: "create",
    surface: "desktop",
    conversationId,
    cwd: home,
    sender,
    createdAt: new Date(createdMs).toISOString(),
    finishedAt: new Date(createdMs + 200).toISOString(),
    result: { conversationId, status: "accepted", completed: false },
  };
  const early = await observeAntigravityDelivery(record, { home, list: async () => [], now: createdMs + 500 });
  assert.equal(early.status, "accepted");
  assert.equal(early.replyObservation.status, "pending");
  assert.equal(early.replyObservation.code, "ANTIGRAVITY_MESSAGE_NOT_OBSERVED");

  const slow = await observeAntigravityDelivery({ ...record, finishedAt: new Date(createdMs + 40000).toISOString() }, { home, list: async () => [], now: createdMs + 41000 });
  assert.equal(slow.replyObservation.code, "ANTIGRAVITY_MESSAGE_NOT_OBSERVED");

  const expired = await observeAntigravityDelivery(record, { home, list: async () => [], now: createdMs + 30000 });
  assert.equal(expired.replyObservation.status, "unavailable");
  assert.equal(expired.replyObservation.code, "ANTIGRAVITY_REPLY_SCOPE_CHANGED");
});

test("observeAntigravityDelivery enforces strict workspacePaths equality for sends when a single-root conversation gains a second folder", async (t) => {
  let convDb;
  t.after(() => convDb?.close());
  const { options } = fixture(t);
  const home = fs.realpathSync.native(options.directory);
  const secondFolder = path.join(home, "second");
  const convDir = path.join(home, ".gemini", "antigravity", "conversations");
  fs.mkdirSync(secondFolder, { recursive: true });
  fs.mkdirSync(convDir, { recursive: true });
  const conversationId = crypto.randomUUID();
  const trajectoryId = crypto.randomUUID();
  const executionId = crypto.randomUUID();
  convDb = new DatabaseSync(path.join(convDir, `${conversationId}.db`));
  convDb.exec("CREATE TABLE trajectory_meta (trajectory_id TEXT, cascade_id TEXT); CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_format INTEGER, metadata BLOB, step_payload BLOB)");
  convDb.prepare("INSERT INTO trajectory_meta VALUES (?, ?)").run(trajectoryId, conversationId);

  const prompt = "single root send";
  const boundary = await captureAntigravityObservation({ home, conversationId, prompt, projectId: "proj-1" });
  const s1 = pbStep({ index: 0, type: 101, executionId, time: 1793706600000, userContent: prompt, recipient: conversationId });
  const s2 = pbStep({ index: 1, type: 15, executionId, time: 1793706600500, response: "reply" });
  convDb.prepare("INSERT INTO steps VALUES (?, ?, ?, ?, ?, ?)").run(s1.idx, s1.step_type, s1.status, s1.step_format, s1.metadata, s1.step_payload);
  convDb.prepare("INSERT INTO steps VALUES (?, ?, ?, ?, ?, ?)").run(s2.idx, s2.step_type, s2.status, s2.step_format, s2.metadata, s2.step_payload);

  const sender = { provider: "codex", id: crypto.randomUUID(), accountFingerprint: "a".repeat(64) };
  const cwd = process.platform === "win32" ? home.toLowerCase() : home;
  const secondCanonical = process.platform === "win32" ? secondFolder.toLowerCase() : secondFolder;
  const digest = crypto.createHash("sha256").update(JSON.stringify({ surface: "desktop", conversationId, cwd, sender, prompt })).digest("hex");
  const record = {
    requestId: crypto.randomUUID(),
    digest,
    status: "accepted",
    operation: "send",
    surface: "desktop",
    conversationId,
    cwd,
    sender,
    nativeObservation: boundary,
    createdAt: new Date(1793706599500).toISOString(),
    finishedAt: new Date(1793706600200).toISOString(),
    result: { conversationId, status: "accepted", completed: false },
  };
  const expanded = await observeAntigravityDelivery(record, {
    home,
    list: async () => [{ conversationId, cwd, workspacePaths: [cwd, secondCanonical], projectId: "proj-1", status: "CASCADE_RUN_STATUS_IDLE", surface: "desktop" }],
  });
  assert.equal(expanded.status, "accepted");
  assert.equal(expanded.replyObservation.code, "ANTIGRAVITY_REPLY_SCOPE_CHANGED");
});

test("a created conversation's receipt reports the model Antigravity recorded for that reply", async (t) => {
  const { options } = fixture(t);
  const home = fs.realpathSync.native(options.directory);
  const directory = path.join(home, ".gemini", "antigravity", "conversations");
  fs.mkdirSync(directory, { recursive: true });
  const sender = { provider: "claude", id: crypto.randomUUID(), accountFingerprint: "a".repeat(64) };
  const prompt = "create prompt";
  const createdMs = 1793706600000;
  const generation = (executionId, { name, slug }) => Buffer.concat([
    pbField(1, Buffer.concat([pbField(19, "backend-name"), ...(name ? [pbField(21, name)] : [])])),
    ...(slug ? [pbField(3, Buffer.concat([pbField(28, slug)]))] : []),
    pbField(4, executionId),
  ]);
  const receipt = async (requested, generations) => {
    const conversationId = crypto.randomUUID();
    const executionId = crypto.randomUUID();
    const db = new DatabaseSync(path.join(directory, `${conversationId}.db`));
    try {
      db.exec("CREATE TABLE trajectory_meta (trajectory_id TEXT, cascade_id TEXT); CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_format INTEGER, metadata BLOB, step_payload BLOB)");
      db.prepare("INSERT INTO trajectory_meta VALUES (?, ?)").run(crypto.randomUUID(), conversationId);
      for (const step of [pbStep({ index: 0, type: 14, executionId, time: createdMs, userContent: prompt }), pbStep({ index: 1, type: 15, executionId, time: createdMs + 50, response: "reply" })]) {
        db.prepare("INSERT INTO steps VALUES (?, ?, ?, ?, ?, ?)").run(step.idx, step.step_type, step.status, step.step_format, step.metadata, step.step_payload);
      }
      if (generations) {
        db.exec("CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB, size INTEGER)");
        generations.forEach((value, index) => {
          const data = value instanceof Uint8Array ? value : generation(value.later ? crypto.randomUUID() : executionId, value);
          db.prepare("INSERT INTO gen_metadata VALUES (?, ?, ?)").run(index, data, data.length);
        });
      }
    } finally { db.close(); }
    const record = {
      requestId: crypto.randomUUID(), status: "accepted", operation: "create", surface: "desktop", conversationId, cwd: home, sender, ...(requested ? { model: requested } : {}),
      digest: antigravityDesktopDeliveryDigest({ operation: "create", cwd: home, sender, prompt, model: requested }),
      createdAt: new Date(createdMs).toISOString(), finishedAt: new Date(createdMs + 200).toISOString(),
      result: { conversationId, status: "accepted", completed: false, ...(requested ? { modelRequested: requested, modelApplied: false } : {}) },
    };
    const observed = await observeAntigravityDelivery(record, { home, list: async () => [{ conversationId, cwd: home, workspacePaths: [home], projectId: "p", status: "CASCADE_RUN_STATUS_IDLE", surface: "desktop" }] });
    assert.equal(observed.status, "reply_received", JSON.stringify(observed.replyObservation));
    return [observed.result.modelApplied, observed.result.model];
  };

  assert.deepEqual(await receipt("gemini-4-neon-low", [{ name: "Gemini Neon (Low)", slug: "gemini-4-neon-low" }]), [true, "gemini-4-neon-low"]);
  assert.deepEqual(await receipt("gemini-4-neon-low", [{ name: "Gemini 4 Neon (Low)" }]), [true, "gemini-4-neon-low"]);
  assert.deepEqual(await receipt("gemini-4-hydrogen-high", [{ name: "Gemini Hydrogen (High)", slug: "gemini-4-hydrogen-tiered-high" }]), [true, "gemini-4-hydrogen-high"]);
  assert.deepEqual(await receipt("claude-opus-5-5-medium", [{ name: "Claude Opus 5.5 (Medium)" }]), [true, "claude-opus-5-5-medium"]);
  assert.deepEqual(await receipt("gemini-4-neon-low", [{ name: "Gemini Neon (Low)" }, { name: "Gemini Carbon (Medium)", later: true }]), [true, "gemini-4-neon-low"]);
  assert.deepEqual(await receipt("gemini-4-neon-low", [{ name: "Gemini Carbon (Low)" }]), [false, "Gemini Carbon (Low)"]);
  assert.deepEqual(await receipt("gemini-4-neon-low", [{ name: "Gemini Neon (High)", slug: "gemini-4-neon-high" }]), [false, "gemini-4-neon-high"]);
  assert.deepEqual(await receipt("gemini-4-neon-low", [{ name: "Gemini 3.8 Flash (High)" }, { name: "Gemini Neon (Low)" }]), [false, "Gemini 3.8 Flash (High)"]);
  for (const unreadable of [undefined, [], [{}], [Buffer.from([255])], [{ name: "Gemini Neon (Low)", later: true }]]) assert.deepEqual(await receipt("gemini-4-neon-low", unreadable), [false, undefined]);
  assert.deepEqual(await receipt(undefined, [{ name: "Gemini Neon (Low)" }]), [undefined, undefined]);
});

test("sidecar refuses create and send before dispatch when projectScope changes", async (t) => {
  const { state, options } = fixture(t);
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "antigravity-sidecar-scope-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }));
  const git = (cwd, ...args) => {
    const inherited = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")));
    const env = { ...inherited, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: path.join(root, ".empty-gitconfig"), GIT_TERMINAL_PROMPT: "0" };
    return execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=", ...args], { cwd, env, encoding: "utf8", stdio: "pipe", timeout: 30000 }).trim();
  };
  const main = path.join(root, "repo");
  fs.mkdirSync(main, { recursive: true });
  git(main, "init", "--quiet", "--initial-branch=main");
  fs.writeFileSync(path.join(main, "README.md"), "scope\n");
  git(main, "add", "--", "README.md");
  git(main, "commit", "--quiet", "-m", "init");
  const wtPath = path.join(root, "wt");
  git(main, "worktree", "add", "--quiet", "--detach", wtPath, "HEAD");
  const wt = fs.realpathSync.native(wtPath);
  const scope = captureCheckoutScope(wt, main);
  const wtGit = path.join(wt, ".git");
  const originalGit = fs.readFileSync(wtGit, "utf8");
  let dispatched = 0;
  const sidecar = await startAntigravitySidecar({
    ...options,
    observeDelivery: (record) => record,
    createNative: async ({ beforeDispatch }) => {
      fs.rmSync(wtGit, { force: true });
      fs.writeFileSync(wtGit, "gitdir: /nonexistent/changed\n");
      await beforeDispatch({ version: 1, status: "unavailable", promptSha256: "a".repeat(64), projectId: "p1" });
      dispatched++;
      return { conversationId: crypto.randomUUID(), status: "accepted" };
    },
    runNative: async ({ beforeDispatch }) => {
      fs.rmSync(wtGit, { force: true });
      fs.writeFileSync(wtGit, "gitdir: /nonexistent/changed\n");
      await beforeDispatch({ version: 1, status: "unavailable", promptSha256: "a".repeat(64), projectId: "p1" });
      dispatched++;
      return { conversationId: crypto.randomUUID(), status: "accepted" };
    },
  });
  t.after(() => sidecar.close());
  const sender = { provider: "codex", id: crypto.randomUUID(), cwd: wt, accountFingerprint: "a".repeat(64) };
  for (const request of [
    { operation: "create", requestId: crypto.randomUUID(), surface: "desktop", cwd: main, projectScope: scope, prompt: "Must not create", sender },
    { operation: "send", requestId: crypto.randomUUID(), surface: "desktop", conversationId: crypto.randomUUID(), cwd: main, projectScope: scope, prompt: "Must not send", sender },
  ]) {
    fs.rmSync(wtGit, { force: true });
    fs.writeFileSync(wtGit, originalGit);
    await state.handler(request);
    const receipt = await settledReceipt(state, { requestId: request.requestId });
    assert.equal(receipt.status, "failed");
    assert.equal(receipt.diagnostic.code, "ANTIGRAVITY_PROJECT_SCOPE_INVALID");
    assert.equal(receipt.diagnostic.deliveryState, "not_sent");
  }
  assert.equal(dispatched, 0);
});

test("sidecar status reports the running bridge package version", async (t) => {
  const { state, options } = fixture(t);
  const server = await startAntigravitySidecar(options);
  t.after(() => server.close());
  const status = await state.handler({ operation: "status" });
  const expected = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
  assert.equal(status.available, true);
  assert.equal(status.version, expected);
});
