import assert from "node:assert/strict";
import fs from "node:fs";
import crypto from "node:crypto";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { test } from "node:test";
import { listAntigravityConversations, runAgentApi } from "../src/antigravity-desktop.mjs";
import { callAntigravityDesktop } from "../src/antigravity-ipc.mjs";
import { createAntigravityParentGuard, startAntigravitySidecar } from "../src/antigravity-sidecar.mjs";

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
    for (let attempt = 0; attempt < 200; attempt++) {
      const receipt = await state.handler({ operation: "receipt", requestId });
      if (receipt.status !== "pending") return receipt;
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    assert.fail("Native delivery did not finish");
  };
  assert.equal((await send()).status, "failed");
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
  assert.equal(sent.length, 0);
  const delivered = await send();
  assert.equal(delivered.status, "accepted");
  assert.equal(delivered.nativeObservation.workspaceSha256, crypto.createHash("sha256").update(JSON.stringify(paths)).digest("hex"));
  assert.deepEqual(sent, [["agentapi", "send-message", conversationId, "test the native route"]]);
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
    let result = await state.handler({ ...request, requestId, expectedProjectId });
    for (let i = 0; i < 30 && result.status === "pending"; i++) {
      await new Promise(resolve => setTimeout(resolve, 10));
      result = await state.handler({ operation: "receipt", requestId, instanceId });
    }
    return result;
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
