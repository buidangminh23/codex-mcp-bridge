import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import crypto from "node:crypto";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { antigravityDesktopDeliveryDigest, captureAntigravityObservation, DESKTOP_STOP_CODES, listAntigravityConversations, observeAntigravityDelivery, readAntigravityTranscript, runAgentApi, sanitizeAntigravityMetadata } from "../src/antigravity-desktop.mjs";

const ID = "11111111-1111-4111-8111-111111111111";
const OTHER_ID = "22222222-2222-4222-8222-222222222222";
const RESTART_NOTICE = "[Notice] All your subagents and background tasks have been stopped due to server restart. If you want a subagent to continue working, it needs to be revived by sending it a new message. If resuming work, please check on status and restart as needed.";
const RESUME_NOTICE = "[Notice] All your background tasks have been stopped due to server restart. Interrupted subagents are being resumed automatically and may report back on their own. Please resume your work and restart tasks as needed.";

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "antigravity-desktop-"));
  const cleanup = [];
  t.after(() => { for (const close of cleanup) close(); fs.rmSync(home, { recursive: true, force: true }); });
  const cwd = process.platform === "win32" ? fs.realpathSync.native(home).toLowerCase() : fs.realpathSync.native(home);
  const uri = pathToFileURL(home).href;
  const env = { ANTIGRAVITY_LS_ADDRESS: "fixture", ANTIGRAVITY_CSRF_TOKEN: "fixture", ANTIGRAVITY_AGENTAPI_EXE: path.join(home, "language_server.exe") };
  const row = { conversationId: ID, cwd, projectId: "project", title: "Test", status: "CASCADE_RUN_STATUS_IDLE", surface: "desktop" };
  return { home, cwd, uri, env, row, cleanup };
}

test("inventory excludes mirrored records, killed conversations, and multiple workspaces", async (t) => {
  const f = fixture(t);
  for (const surface of ["antigravity", "antigravity-cli"]) {
    const directory = path.join(f.home, ".gemini", surface);
    fs.mkdirSync(directory, { recursive: true });
    const db = new DatabaseSync(path.join(directory, "conversation_summaries.db"));
    db.exec("CREATE TABLE conversation_summaries (conversation_id TEXT, title TEXT, workspace_uris TEXT, project_id TEXT, status TEXT, not_fully_idle INTEGER, killed INTEGER, app_data_dir TEXT, last_modified_time TEXT, source TEXT DEFAULT '')");
    const add = db.prepare("INSERT INTO conversation_summaries VALUES (?, 'Test', ?, 'project', 'CASCADE_RUN_STATUS_IDLE', 0, ?, ?, '2026-10-28', '')");
    add.run(ID, JSON.stringify([f.uri]), 0, "antigravity");
    add.run(OTHER_ID, JSON.stringify([f.uri, f.uri]), 0, surface);
    add.run("33333333-3333-4333-8333-333333333333", JSON.stringify([f.uri]), 1, surface);
    db.prepare("INSERT INTO conversation_summaries VALUES (?, 'CLI mirror', ?, 'project', 'CASCADE_RUN_STATUS_IDLE', 0, 0, 'antigravity', '2026-10-28', 'CORTEX_TRAJECTORY_SOURCE_CLI')").run("44444444-4444-4444-8444-444444444444", JSON.stringify([f.uri]));
    db.close();
  }
  const rows = await listAntigravityConversations({ home: f.home });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].conversationId, ID);
  assert.equal(rows[0].surface, "desktop");
  assert.equal(rows[0].cwd, f.cwd);
  assert.equal((await listAntigravityConversations({ home: f.home, surface: "cli" })).length, 0);
});

test("background work cannot turn a waiting or unknown conversation into a running target", async (t) => {
  const f = fixture(t);
  const directory = path.join(f.home, ".gemini", "antigravity");
  fs.mkdirSync(directory, { recursive: true });
  const db = new DatabaseSync(path.join(directory, "conversation_summaries.db"));
  const states = ["CASCADE_RUN_STATUS_IDLE", "CASCADE_RUN_STATUS_RUNNING", "CASCADE_RUN_STATUS_WAITING_FOR_APPROVAL", "unknown"];
  try {
    db.exec("CREATE TABLE conversation_summaries (conversation_id TEXT, title TEXT, workspace_uris TEXT, project_id TEXT, status TEXT, not_fully_idle INTEGER, killed INTEGER, app_data_dir TEXT, last_modified_time TEXT, source TEXT)");
    const add = db.prepare("INSERT INTO conversation_summaries VALUES (?, ?, ?, 'project', ?, 1, 0, 'antigravity', '2026-10-28', '')");
    for (const state of states) add.run(crypto.randomUUID(), state, JSON.stringify([f.uri]), state);
  } finally { db.close(); }
  const rows = await listAntigravityConversations({ home: f.home, surface: "desktop" });
  assert.deepEqual(states.map((state) => rows.find(({ title }) => title === state).status), ["busy", "busy", states[2], "unknown"]);
  for (const row of rows.filter(({ status }) => status !== "busy")) {
    await assert.rejects(runAgentApi({
      command: "send", conversationId: row.conversationId, prompt: "Wait", expectedCwd: f.cwd, env: f.env,
      list: async () => [row], run: async () => assert.fail("No native action expected"),
    }), { code: "ANTIGRAVITY_RECIPIENT_STATE_UNKNOWN" });
  }
});

test("inventory keeps older project conversations behind newer rows from other projects", async (t) => {
  const f = fixture(t);
  const other = path.join(f.home, "other");
  fs.mkdirSync(other);
  const directory = path.join(f.home, ".gemini", "antigravity");
  fs.mkdirSync(directory, { recursive: true });
  const db = new DatabaseSync(path.join(directory, "conversation_summaries.db"));
  db.exec("CREATE TABLE conversation_summaries (conversation_id TEXT, title TEXT, workspace_uris TEXT, project_id TEXT, status TEXT, not_fully_idle INTEGER, killed INTEGER, app_data_dir TEXT, last_modified_time TEXT, source TEXT DEFAULT '')");
  const add = db.prepare("INSERT INTO conversation_summaries VALUES (?, 'Test', ?, 'project', 'CASCADE_RUN_STATUS_IDLE', 0, ?, 'antigravity', ?, '')");
  add.run(ID, JSON.stringify([f.uri]), 0, "2026-10-01");
  for (let index = 0; index < 120; index++) add.run(crypto.randomUUID(), JSON.stringify([pathToFileURL(other).href]), index % 2, "2026-10-28");
  db.close();
  const rows = await listAntigravityConversations({ home: f.home, surface: "desktop" });
  assert.equal(rows.length, 61);
  assert.equal(rows.at(-1).conversationId, ID);
  assert.equal((await listAntigravityConversations({ home: f.home, surface: "desktop", limit: 61 })).at(-1).conversationId, ID);
  assert.equal((await listAntigravityConversations({ home: f.home, surface: "desktop", limit: 5 })).length, 5);
});

test("native send rechecks metadata and idle state and treats prompts as single arguments", async (t) => {
  const f = fixture(t);
  const calls = [];
  let inventories = 0;
  const prompt = "Literal $(whoami) & \"quote\"\nsecond line";
  const result = await runAgentApi({ command: "send", conversationId: ID, prompt, expectedCwd: f.cwd, env: f.env, list: async () => { inventories++; return [f.row]; }, run: async (file, args, options) => {
    calls.push({ file, args, options });
    return { stdout: JSON.stringify(args[1] === "get-conversation-metadata" ? { metadata: { workspaceUris: [f.uri], projectId: "project" } } : { success: true }) };
  } });
  assert.equal(inventories, 2);
  assert.deepEqual(calls[1].args, ["agentapi", "send-message", ID, prompt]);
  assert.equal(calls[1].options.shell, false);
  assert.equal(calls[1].options.env, f.env);
  assert.equal(result.status, "accepted");
  assert.equal(result.completed, false);
});

test("native send refuses changed workspace or project metadata before mutation", async (t) => {
  const f = fixture(t);
  let calls = 0;
  await assert.rejects(runAgentApi({ command: "send", conversationId: ID, prompt: "test", expectedCwd: f.cwd, env: f.env, list: async () => [f.row], run: async () => { calls++; return { stdout: JSON.stringify({ metadata: { workspaceUris: [f.uri], projectId: "changed" } }) }; } }), { code: "ANTIGRAVITY_METADATA_MISMATCH" });
  assert.equal(calls, 1);
});

test("native send refuses unavailable recipients and unknown state", async (t) => {
  const f = fixture(t);
  let calls = 0;
  await assert.rejects(runAgentApi({ command: "send", conversationId: ID, prompt: "test", expectedCwd: f.cwd, env: f.env, list: async () => [], run: async () => { calls++; } }), { code: "ANTIGRAVITY_RECIPIENT_MISSING" });
  await assert.rejects(runAgentApi({ command: "send", conversationId: ID, prompt: "test", expectedCwd: f.cwd, env: f.env, list: async () => [{ ...f.row, status: "unknown" }], run: async () => { calls++; } }), { code: "ANTIGRAVITY_RECIPIENT_STATE_UNKNOWN" });
  assert.equal(calls, 0);
});

test("native send accepts a recipient that becomes busy after metadata lookup", async (t) => {
  const f = fixture(t);
  let inventories = 0;
  const commands = [];
  const result = await runAgentApi({
    command: "send",
    conversationId: ID,
    prompt: "test",
    expectedCwd: f.cwd,
    env: f.env,
    list: async () => [{ ...f.row, status: ++inventories === 1 ? "CASCADE_RUN_STATUS_IDLE" : "busy" }],
    run: async (_exe, args) => {
      commands.push(args[1]);
      if (args[1] === "get-conversation-metadata") return { stdout: JSON.stringify({ metadata: { workspaceUris: [f.uri], projectId: "project" } }) };
      return { stdout: JSON.stringify({ success: true }) };
    },
  });
  assert.equal(result.status, "accepted");
  assert.equal(result.deliveredWhileBusy, true);
  assert.deepEqual(commands, ["get-conversation-metadata", "send-message"]);
});

test("a busy conversation that starts waiting during the receipt check receives no write", async (t) => {
  const f = fixture(t);
  const calls = [];
  let status = "busy";
  await assert.rejects(runAgentApi({
    command: "send", conversationId: ID, prompt: "Wait", expectedCwd: f.cwd, env: f.env, home: f.home,
    list: async () => [{ ...f.row, status }],
    beforeDispatch: () => { status = "CASCADE_RUN_STATUS_WAITING_FOR_APPROVAL"; },
    run: async (_exe, args) => {
      calls.push(args[1]);
      return { stdout: JSON.stringify({ metadata: { workspaceUris: [f.uri], projectId: "project" } }) };
    },
  }), { code: "ANTIGRAVITY_RECIPIENT_STATE_UNKNOWN", deliveryState: "not_sent" });
  assert.deepEqual(calls, ["get-conversation-metadata"]);
});

test("native API requires managed sidecar context and rejects shell shims", async (t) => {
  const f = fixture(t);
  await assert.rejects(runAgentApi({ command: "metadata", conversationId: ID, env: {} }), { code: "ANTIGRAVITY_SIDECAR_REQUIRED" });
  await assert.rejects(runAgentApi({ command: "metadata", conversationId: ID, env: f.env, executable: path.join(f.home, "agentapi.bat") }), { code: "ANTIGRAVITY_EXECUTABLE_INVALID" });
});

test("native errors redact child command output and never retry", async (t) => {
  const f = fixture(t);
  let calls = 0;
  await assert.rejects(runAgentApi({ command: "metadata", conversationId: ID, env: f.env, run: async () => { calls++; throw Object.assign(new Error("private prompt and token"), { killed: true }); } }), (error) => error.code === "ANTIGRAVITY_OUTCOME_UNKNOWN" && !error.message.includes("private"));
  assert.equal(calls, 1);
});

test("metadata sanitizer omits native private fields and supports event envelopes", (t) => {
  const f = fixture(t);
  const result = sanitizeAntigravityMetadata({ payload: { conversationMetadata: { metadata: { workspaceUris: [f.uri], projectId: "project", staticConfig: { private: "secret" } } } } }, ID);
  assert.deepEqual(result, { conversationId: ID, cwd: f.cwd, projectId: "project", surface: "desktop" });
  assert.deepEqual(sanitizeAntigravityMetadata({ response: { conversationMetadata: { metadata: { workspaceUris: [f.uri], projectId: "project" } } } }, ID), result);
  assert.throws(() => sanitizeAntigravityMetadata({}, ID), { code: "ANTIGRAVITY_METADATA_UNSUPPORTED" });
  assert.throws(() => sanitizeAntigravityMetadata({ conversationId: OTHER_ID, metadata: { workspaceUris: [f.uri] } }, ID), { code: "ANTIGRAVITY_METADATA_MISMATCH" });
});

test("metadata failure diagnostics redact context and preserve not-sent state", async (t) => {
  const f = fixture(t);
  f.env.ANTIGRAVITY_CSRF_TOKEN = "sensitive-csrf";
  await assert.rejects(runAgentApi({ command: "metadata", conversationId: ID, env: f.env, run: async () => {
    throw Object.assign(new Error("private command"), { code: 1, stdout: JSON.stringify({ error: `native rejection sensitive-csrf ${ID} https://localhost:1234/private` }) });
  } }), (error) => error.deliveryState === "not_sent" && error.message.includes("exit 1") && !error.message.includes("sensitive-csrf") && !error.message.includes(ID) && !error.message.includes("localhost"));
});

test("dispatch failures retain unknown outcome while preflight failures are not sent", async (t) => {
  const f = fixture(t);
  await assert.rejects(runAgentApi({ command: "send", conversationId: ID, prompt: "test", expectedCwd: "relative", env: f.env }), { deliveryState: "not_sent" });
  await assert.rejects(runAgentApi({ command: "send", conversationId: ID, prompt: "test", expectedCwd: f.cwd, env: f.env, list: async () => [f.row], run: async (_file, args) => {
    if (args[1] === "get-conversation-metadata") return { stdout: JSON.stringify({ metadata: { workspaceUris: [f.uri], projectId: "project" } }) };
    throw Object.assign(new Error("lost acknowledgement"), { killed: true });
  } }), { deliveryState: "unknown" });
});

test("a native process that never starts leaves the prompt not sent", async (t) => {
  const f = fixture(t);
  const send = (prompt, executable) => runAgentApi({ command: "send", conversationId: ID, prompt, expectedCwd: f.cwd, home: f.home, env: f.env, list: async () => [f.row], run: async (_file, args, options) => {
    if (args[1] === "get-conversation-metadata") return { stdout: JSON.stringify({ metadata: { workspaceUris: [f.uri], projectId: "project" } }) };
    return promisify(execFile)(executable, args, { ...options, env: process.env });
  } });
  await assert.rejects(send("test", path.join(f.home, "missing.exe")), (error) => error.code === "ANTIGRAVITY_NATIVE_FAILED" && error.deliveryState === "not_sent" && /ENOENT.*no message was sent/.test(error.message));
  if (process.platform === "win32") await assert.rejects(send('"a"'.repeat(9800), process.execPath), (error) => error.deliveryState === "not_sent" && /ENAMETOOLONG.*shorten the prompt/.test(error.message));
  await assert.rejects(send("test", process.execPath), { deliveryState: "unknown" });
});

function varint(value) {
  const bytes = [];
  let remaining = BigInt(value);
  do {
    const byte = Number(remaining & 127n);
    remaining >>= 7n;
    bytes.push(byte | (remaining ? 128 : 0));
  } while (remaining);
  return Buffer.from(bytes);
}

function field(number, value) {
  if (typeof value === "number") return Buffer.concat([varint(number * 8), varint(value)]);
  const bytes = Buffer.from(value);
  return Buffer.concat([varint(number * 8 + 2), varint(bytes.length), bytes]);
}

function nativeStep({ index, type = 15, status = 3, executionId = OTHER_ID, time = 1793706600000, prompt = "fixture handoff", response = "native reply", userContent = "another user message", tools = false, hidden = false, sender = "system", recipient = ID, messageId = crypto.randomUUID(), stopReason = 2 }) {
  const timestamp = Buffer.concat([field(1, Math.floor(time / 1000)), field(2, time % 1000 * 1000000)]);
  const metadata = Buffer.concat([field(1, timestamp), field(7, timestamp), field(8, timestamp), field(12, executionId)]);
  const payload = type === 101 && sender === null ? field(114, field(1, prompt)) : type === 101 ? field(114, field(4, Buffer.concat([field(1, messageId), field(2, recipient), field(3, sender), field(4, prompt), field(11, hidden ? 1 : 0)])))
    : type === 15 ? field(20, Buffer.concat([field(1, response), field(3, "PRIVATE_THINKING"), ...(tools ? [field(7, "PRIVATE_TOOL_CALL")] : []), field(12, stopReason)])) : type === 14 ? field(19, field(2, userContent)) : type === 132 && response !== "native reply" ? field(140, response) : Buffer.alloc(0);
  return { idx: index, step_type: type, status, step_format: 0, metadata, step_payload: Buffer.concat([field(1, type), field(4, status), field(5, metadata), payload]) };
}

function transcriptFixture(t) {
  const f = fixture(t);
  const directory = path.join(f.home, ".gemini", "antigravity", "conversations");
  fs.mkdirSync(directory, { recursive: true });
  const filename = path.join(directory, `${ID}.db`);
  const db = new DatabaseSync(filename);
  db.exec("CREATE TABLE trajectory_meta (trajectory_id TEXT, cascade_id TEXT); CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_format INTEGER, metadata BLOB, step_payload BLOB)");
  db.prepare("INSERT INTO trajectory_meta VALUES (?, ?)").run(OTHER_ID, ID);
  f.cleanup.push(() => db.close());
  const insert = (step) => db.prepare("INSERT OR REPLACE INTO steps VALUES (?, ?, ?, ?, ?, ?)").run(step.idx, step.step_type, step.status, step.step_format, step.metadata, step.step_payload);
  const prompt = "fixture handoff";
  const identity = { surface: "desktop", conversationId: ID, cwd: f.cwd, sender: { provider: "codex", id: OTHER_ID }, prompt };
  const digest = crypto.createHash("sha256").update(JSON.stringify(identity)).digest("hex");
  const record = { ...identity, requestId: crypto.randomUUID(), digest, status: "accepted", createdAt: new Date(1793706599500).toISOString(), finishedAt: new Date(1793706600500).toISOString(), result: { status: "accepted", completed: false } };
  delete record.prompt;
  const observe = (receipt = record) => observeAntigravityDelivery(receipt, { home: f.home, list: async () => [f.row] });
  return { ...f, db, filename, prompt, insert, record, observe };
}

test("native reply observation recovers exact legacy dispatch and exposes only the public reply", async (t) => {
  const f = transcriptFixture(t);
  f.insert(nativeStep({ index: 0, response: "old unrelated reply", time: 1793706500000 }));
  f.insert(nativeStep({ index: 1, type: 101 }));
  f.insert(nativeStep({ index: 2, type: 101, hidden: true, prompt: RESTART_NOTICE }));
  f.insert(nativeStep({ index: 3, tools: true, response: "still working" }));
  f.insert(nativeStep({ index: 4, response: "exact native reply", time: 1793706601000 }));
  const result = await f.observe();
  assert.equal(result.status, "reply_received");
  assert.equal(result.result.completed, true);
  assert.equal(result.result.response, "exact native reply");
  assert.equal(result.result.rootStepIndex, 1);
  assert.equal(result.result.replyStepIndex, 4);
  assert.equal(result.result.source, "native-transcript");
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE_|old unrelated|still working/);
});

test("native reply observation scans multiple pages of steps without losing a turn boundary", async t => {
  const f = transcriptFixture(t);
  f.db.exec("BEGIN");
  f.insert(nativeStep({ index: 0, type: 101 }));
  for (let i = 1; i <= 512; i++) f.insert(nativeStep({ index: i * 2, type: 132 }));
  f.insert(nativeStep({ index: 1026, response: "complete reply" }));
  f.insert(nativeStep({ index: 1028, type: 14 }));
  f.insert(nativeStep({ index: 1030, response: "other response" }));
  f.db.exec("COMMIT");
  const result = await f.observe();
  assert.equal(result.status, "reply_received");
  assert.equal(result.result.response, "complete reply");
  assert.equal(result.result.replyStepIndex, 1026);
});

function interruptedDelivery(t) {
  const f = transcriptFixture(t);
  f.insert(nativeStep({ index: 79, type: 101 }));
  f.insert(nativeStep({ index: 80, type: 101, hidden: true, prompt: RESTART_NOTICE }));
  f.insert(nativeStep({ index: 81, tools: true }));
  f.insert(nativeStep({ index: 82, type: 132 }));
  f.insert(nativeStep({ index: 97, tools: true }));
  f.insert(nativeStep({ index: 98, type: 132, status: 6 }));
  const executionId = crypto.randomUUID();
  const resume = { index: 99, type: 101, hidden: true, prompt: RESUME_NOTICE, executionId };
  return { ...f, resume, executionId };
}

test("a restart resumes an interrupted delivery in a new execution", async (t) => {
  const f = interruptedDelivery(t);
  f.insert(nativeStep(f.resume));
  f.insert(nativeStep({ index: 100, tools: true, executionId: f.executionId }));
  f.insert(nativeStep({ index: 103, type: 132, status: 7, executionId: f.executionId }));
  f.insert(nativeStep({ index: 104, executionId: f.executionId }));
  const observed = await f.observe();
  assert.equal(observed.status, "reply_received");
  assert.equal(observed.result.rootStepIndex, 79);
  assert.equal(observed.result.replyStepIndex, 104);
  assert.equal(observed.result.executionId, OTHER_ID);
  assert.equal(observed.result.response, "native reply");
});

test("successive restarts each require a new interruption", async (t) => {
  const f = interruptedDelivery(t);
  const executionId = crypto.randomUUID();
  f.insert(nativeStep(f.resume));
  f.insert(nativeStep({ index: 100, executionId: f.executionId, tools: true }));
  f.insert(nativeStep({ ...f.resume, index: 101, executionId }));
  f.insert(nativeStep({ index: 102, executionId }));
  assert.equal((await f.observe()).result.response, undefined);
  f.insert(nativeStep({ index: 100, type: 132, status: 6, executionId: f.executionId }));
  assert.equal((await f.observe()).result.replyStepIndex, 102);
});

test("a restart without resumed work settles after the idle grace period from the notice", async (t) => {
  const f = interruptedDelivery(t);
  const time = 1793706610000;
  f.insert(nativeStep({ ...f.resume, time }));
  const observe = (now) => observeAntigravityDelivery(f.record, { home: f.home, list: async () => [f.row], now });
  assert.equal((await observe(time + 4999)).replyObservation.code, "ANTIGRAVITY_REPLY_NOT_OBSERVED");
  assert.equal((await observe(time + 5000)).replyObservation.code, "ANTIGRAVITY_TURN_ENDED_WITHOUT_REPLY");
});

test("only an exact hidden system restart for this conversation can resume a canceled execution", async (t) => {
  const f = interruptedDelivery(t);
  f.insert(nativeStep({ index: 100, executionId: f.executionId }));
  for (const change of [{ sender: "another agent" }, { sender: `${ID}/task-82` }, { recipient: OTHER_ID }, { hidden: false }, { prompt: RESUME_NOTICE + " " }, { status: 2 }]) {
    f.insert(nativeStep({ ...f.resume, ...change }));
    assert.equal((await f.observe()).result.response, undefined, JSON.stringify(change));
  }
  f.insert(nativeStep(f.resume));
  for (const change of [{ status: 3 }, { status: 7 }, { status: 6, executionId: crypto.randomUUID() }]) {
    f.insert(nativeStep({ index: 98, type: 132, ...change }));
    assert.equal((await f.observe()).result.response, undefined, JSON.stringify(change));
  }
});

test("a restart after a finished reply cannot replace it", async (t) => {
  const f = interruptedDelivery(t);
  f.insert(nativeStep({ index: 98, response: "finished" }));
  f.insert(nativeStep(f.resume));
  f.insert(nativeStep({ index: 100, executionId: f.executionId }));
  assert.equal((await f.observe()).result.response, "finished");
  f.insert(nativeStep({ index: 97, response: "finished" }));
  f.insert(nativeStep({ index: 98, type: 132, status: 6 }));
  assert.equal((await f.observe()).result.replyStepIndex, 97);
});

test("a restart cannot claim replies or interruptions from an earlier execution", async (t) => {
  const f = interruptedDelivery(t);
  f.insert(nativeStep(f.resume));
  f.insert(nativeStep({ index: 100 }));
  assert.equal((await f.observe()).result.response, undefined);
  const executionId = crypto.randomUUID();
  f.insert(nativeStep({ index: 100, type: 132, status: 6 }));
  f.insert(nativeStep({ ...f.resume, index: 101, executionId }));
  f.insert(nativeStep({ index: 102, executionId }));
  assert.equal((await f.observe()).result.response, undefined);
});

test("a different user or agent message on either side of a restart prevents attribution", async (t) => {
  for (const type of [14, 101]) for (const before of [true, false]) {
    const f = interruptedDelivery(t);
    f.insert(nativeStep({ index: before ? 99 : 100, type, sender: "another agent", prompt: "other request", executionId: before ? OTHER_ID : f.executionId }));
    f.insert(nativeStep({ ...f.resume, index: before ? 100 : 99 }));
    f.insert(nativeStep({ index: 101, executionId: f.executionId }));
    const result = await f.observe();
    assert.equal(result.replyObservation.code, "ANTIGRAVITY_REPLY_INTERLEAVED");
    assert.equal(result.result.response, undefined);
  }
});

test("multi-root reply observation stays bound to the original ordered native folders", async (t) => {
  const f = transcriptFixture(t);
  f.row.workspacePaths = [f.cwd, path.join(f.cwd, "test")];
  const boundary = await captureAntigravityObservation({ home: f.home, conversationId: ID, prompt: f.prompt, projectId: f.row.projectId, workspacePaths: f.row.workspacePaths });
  f.insert(nativeStep({ index: 1, type: 101 }));
  f.insert(nativeStep({ index: 2 }));
  const receipt = { ...f.record, nativeObservation: boundary };
  assert.equal((await f.observe(receipt)).status, "reply_received");
  f.row.workspacePaths[1] = path.join(f.cwd, "different");
  assert.equal((await f.observe(receipt)).replyObservation.code, "ANTIGRAVITY_REPLY_SCOPE_CHANGED");
  delete f.row.workspacePaths;
  assert.equal((await f.observe(receipt)).replyObservation.code, "ANTIGRAVITY_REPLY_SCOPE_CHANGED");
});

test("native acceptance and an idle conversation cannot confirm an unrelated or incomplete response", async (t) => {
  const f = transcriptFixture(t);
  f.insert(nativeStep({ index: 0, response: "unrelated reply" }));
  assert.equal((await f.observe()).status, "accepted");
  f.insert(nativeStep({ index: 1, type: 101 }));
  for (const change of [{ tools: true }, { status: 2 }, { stopReason: 3 }, { executionId: crypto.randomUUID() }, { response: "" }]) {
    f.insert(nativeStep({ index: 2, ...change }));
    const result = await f.observe();
    assert.equal(result.status, "accepted", JSON.stringify(change));
    assert.equal(result.result.response, undefined);
  }
  f.insert(nativeStep({ index: 2 }));
  let inspections = 0;
  const running = await observeAntigravityDelivery(f.record, { home: f.home, list: async () => [{ ...f.row, status: ++inspections === 1 ? f.row.status : "busy" }] });
  assert.equal(running.status, "accepted");
  assert.equal(running.replyObservation.code, "ANTIGRAVITY_REPLY_STILL_RUNNING");
});

test("native reply observation requires exact prompt, sender, timestamps and recipient", async (t) => {
  const f = transcriptFixture(t);
  f.insert(nativeStep({ index: 1, type: 101 }));
  f.insert(nativeStep({ index: 2 }));
  for (const change of [{ digest: "0".repeat(64) }, { sender: { provider: "codex", id: crypto.randomUUID() } }, { createdAt: "2026-11-04T00:00:00Z" }, { createdAt: "2026-11-01T00:00:00Z", finishedAt: "2026-11-01T00:00:01Z" }]) {
    assert.equal((await f.observe({ ...f.record, ...change })).status, "accepted");
  }
  f.insert(nativeStep({ index: 1, type: 101, recipient: OTHER_ID }));
  assert.equal((await f.observe()).status, "accepted");
});

test("legacy observations cannot claim an identical handoff immediately before the new receipt", async (t) => {
  const f = transcriptFixture(t);
  f.insert(nativeStep({ index: 1, type: 101, time: 1793706600000 }));
  f.insert(nativeStep({ index: 2, response: "previous identical handoff reply", time: 1793706600250 }));
  const record = { ...f.record, createdAt: new Date(1793706600500).toISOString(), finishedAt: new Date(1793706600700).toISOString() };
  for (const nativeObservation of [undefined, { version: 1, status: "unavailable", promptSha256: crypto.createHash("sha256").update(f.prompt).digest("hex"), projectId: f.row.projectId }]) {
    const result = await f.observe({ ...record, ...(nativeObservation ? { nativeObservation } : {}) });
    assert.equal(result.status, "accepted");
    assert.equal(result.replyObservation.code, "ANTIGRAVITY_MESSAGE_NOT_OBSERVED");
    assert.equal(result.result.response, undefined);
  }
});

test("duplicate roots and interleaved prompts cannot claim a later native reply", async (t) => {
  const f = transcriptFixture(t);
  f.insert(nativeStep({ index: 1, type: 101 }));
  f.insert(nativeStep({ index: 2, type: 101 }));
  f.insert(nativeStep({ index: 3 }));
  assert.equal((await f.observe()).replyObservation.code, "ANTIGRAVITY_REPLY_AMBIGUOUS");
  for (const change of [{ type: 14 }, { type: 101, prompt: "other handoff" }, { type: 101, hidden: true, prompt: "[Agent handoff from another sender]" }, { type: 101, hidden: true, prompt: "[Notice] A different native command" }]) {
    f.insert(nativeStep({ index: 2, ...change }));
    assert.equal((await f.observe()).status, "accepted");
  }
});

test("a reply given while background work was still running is replaced by the final one", async (t) => {
  const nextId = "33333333-3333-4333-8333-333333333333";
  const subagent = "44444444-4444-4444-8444-444444444444";
  const wakeUps = {
    command: { launch: {}, notice: { sender: `${ID}/task-2`, prompt: "finished with result" } },
    subagent: { launch: { response: `started ${subagent}` }, notice: { sender: subagent, prompt: "COMPLETED" } },
    subagentFailure: { launch: { response: `started ${subagent}` }, notice: { prompt: `The subagent Reviewer (research) with id "${subagent}" encountered an error` } },
    browserFacts: { launch: { response: `started ${subagent}` }, notice: { hidden: true, prompt: `[BROWSER_HOST_FACTS subagent=${subagent}] Host-observed facts.` } },
  };
  for (const [name, { launch, notice }] of Object.entries(wakeUps)) for (const executionId of [OTHER_ID, nextId]) {
    const f = transcriptFixture(t);
    f.insert(nativeStep({ index: 1, type: 101 }));
    f.insert(nativeStep({ index: 2, type: 132, ...launch }));
    f.insert(nativeStep({ index: 3, response: "waiting for the command" }));
    f.insert(nativeStep({ index: 4, type: 101, executionId, ...notice }));
    const waiting = await f.observe();
    assert.equal(waiting.status, "accepted", name);
    assert.equal(waiting.replyObservation.code, "ANTIGRAVITY_REPLY_NOT_OBSERVED", name);
    f.insert(nativeStep({ index: 5, tools: true, executionId, response: "still working" }));
    f.insert(nativeStep({ index: 6, executionId, response: "final report" }));
    const final = await f.observe();
    assert.equal(final.status, "reply_received", name);
    assert.equal(final.result.response, "final report", name);
    assert.equal(final.result.replyStepIndex, 6, name);
    assert.equal(final.result.executionId, OTHER_ID, name);
  }
});

test("background results that arrive in the middle of a turn do not hide its reply", async (t) => {
  const f = transcriptFixture(t);
  f.insert(nativeStep({ index: 1, type: 101 }));
  f.insert(nativeStep({ index: 2, type: 132 }));
  f.insert(nativeStep({ index: 3, type: 101, sender: `${ID}/task-2`, prompt: "finished with result" }));
  f.insert(nativeStep({ index: 4, type: 101, sender: null, prompt: "Reminder: work efficiently." }));
  f.insert(nativeStep({ index: 5, type: 101, sender: `${ID}/task-2`, hidden: true, prompt: "was canceled with result" }));
  f.insert(nativeStep({ index: 6, response: "final report" }));
  assert.equal((await f.observe()).result.response, "final report");
  f.insert(nativeStep({ index: 7, type: 101, sender: `${ID}/task-2`, hidden: true, prompt: "was canceled with result" }));
  assert.equal((await f.observe()).result.response, "final report");
});

test("only background work started by the handoff can continue its reply", async (t) => {
  const unknown = "44444444-4444-4444-8444-444444444444";
  const senders = [`${ID}/task-0`, `${ID}/task-1`, `${ID}/task-9`, `${ID}/task-02`, `${unknown}/task-2`, unknown];
  for (const sender of senders) {
    const f = transcriptFixture(t);
    f.insert(nativeStep({ index: 0, type: 132 }));
    f.insert(nativeStep({ index: 1, type: 101 }));
    f.insert(nativeStep({ index: 2, type: 132 }));
    f.insert(nativeStep({ index: 3, response: "own reply" }));
    f.insert(nativeStep({ index: 4, type: 101, sender, prompt: "finished with result" }));
    f.insert(nativeStep({ index: 5, response: "reply to other work" }));
    assert.equal((await f.observe()).result.response, "own reply", sender);
  }
});

test("UUID mentions and failed launches cannot link another subagent's reply", async (t) => {
  const subagent = crypto.randomUUID();
  for (const step of [
    { response: `started ${subagent}` },
    { tools: true, response: subagent },
    { type: 132, response: `previous task: ${subagent}` },
    { type: 132, status: 4, response: `started ${subagent}` },
  ]) {
    const f = transcriptFixture(t);
    f.insert(nativeStep({ index: 1, type: 101 }));
    f.insert(nativeStep({ index: 2, ...step }));
    f.insert(nativeStep({ index: 3, response: "own reply" }));
    const executionId = crypto.randomUUID();
    f.insert(nativeStep({ index: 4, type: 101, executionId, sender: subagent, prompt: "COMPLETED" }));
    f.insert(nativeStep({ index: 5, executionId, response: "unrelated reply" }));
    assert.equal((await f.observe()).result.response, "own reply");
  }
});

test("another message sent while background work was running leaves the reply unconfirmed", async (t) => {
  for (const other of [{ type: 101, prompt: "other handoff" }, { type: 14 }]) {
    const f = transcriptFixture(t);
    f.insert(nativeStep({ index: 1, type: 101 }));
    f.insert(nativeStep({ index: 2, type: 132 }));
    f.insert(nativeStep({ index: 3, response: "waiting for the command" }));
    f.insert(nativeStep({ index: 4, ...other }));
    f.insert(nativeStep({ index: 5, response: "reply to the other message" }));
    f.insert(nativeStep({ index: 6, type: 101, sender: `${ID}/task-2`, prompt: "finished with result" }));
    f.insert(nativeStep({ index: 7, response: "mixed report" }));
    const result = await f.observe();
    assert.equal(result.status, "accepted");
    assert.equal(result.replyObservation.code, "ANTIGRAVITY_REPLY_INTERLEAVED");
    assert.equal(result.result.response, undefined);
  }
});

test("legacy observation searches exact roots across long history instead of selecting the latest match", async (t) => {
  const f = transcriptFixture(t);
  f.db.exec("BEGIN");
  for (let index = 0; index < 4100; index++) f.insert(nativeStep({ index, type: 132 }));
  f.insert(nativeStep({ index: 4100, type: 101 }));
  f.insert(nativeStep({ index: 4101, response: "new exact reply" }));
  f.db.exec("COMMIT");
  assert.equal((await f.observe()).result.response, "new exact reply");
  f.insert(nativeStep({ index: 0, type: 101 }));
  const duplicate = await f.observe();
  assert.equal(duplicate.status, "accepted");
  assert.equal(duplicate.replyObservation.code, "ANTIGRAVITY_REPLY_AMBIGUOUS");
});

test("legacy root selection and reply inspection share one SQLite snapshot during concurrent writes", async (t) => {
  const f = transcriptFixture(t);
  f.db.exec("PRAGMA journal_mode=WAL");
  f.insert(nativeStep({ index: 0, type: 101, prompt: "unrelated older handoff" }));
  f.insert(nativeStep({ index: 1, type: 101 }));
  f.insert(nativeStep({ index: 2, response: "original snapshot reply" }));
  const prepare = DatabaseSync.prototype.prepare;
  let changed = false;
  t.mock.method(DatabaseSync.prototype, "prepare", function (sql, ...args) {
    const statement = prepare.call(this, sql, ...args);
    if (sql.includes("metadata, step_payload FROM steps") && sql.includes("AND step_type = 101")) {
      const all = statement.all;
      t.mock.method(statement, "all", function (...parameters) {
        const rows = all.apply(this, parameters);
        if (!changed) {
          changed = true;
          f.insert(nativeStep({ index: 0, type: 101 }));
          f.insert(nativeStep({ index: 2, response: "different later reply" }));
        }
        return rows;
      });
    }
    return statement;
  });
  const result = await f.observe();
  assert.equal(changed, true);
  assert.equal(result.status, "reply_received");
  assert.equal(result.result.response, "original snapshot reply");
  const later = await f.observe();
  assert.equal(later.status, "accepted");
  assert.equal(later.replyObservation.code, "ANTIGRAVITY_REPLY_AMBIGUOUS");
});

test("native dispatch stops if its durable observation boundary cannot be saved", async (t) => {
  const f = transcriptFixture(t);
  let sends = 0;
  await assert.rejects(runAgentApi({ command: "send", conversationId: ID, prompt: f.prompt, expectedCwd: f.cwd, home: f.home, env: f.env, list: async () => [f.row],
    beforeDispatch: () => { throw new Error("Could not persist boundary"); },
    run: async (_file, args) => {
      if (args[1] === "send-message") sends++;
      return { stdout: JSON.stringify({ metadata: { workspaceUris: [f.uri], projectId: f.row.projectId } }) };
    } }), { deliveryState: "not_sent" });
  assert.equal(sends, 0);
});

test("new native sends capture and persist their boundary before dispatch", async (t) => {
  const f = transcriptFixture(t);
  f.insert(nativeStep({ index: 0, type: 101 }));
  f.insert(nativeStep({ index: 1, response: "old reply" }));
  let boundary;
  let sends = 0;
  const result = await runAgentApi({ command: "send", conversationId: ID, prompt: f.prompt, expectedCwd: f.cwd, home: f.home, env: f.env, list: async () => [f.row],
    beforeDispatch: (observation) => { assert.equal(sends, 0); boundary = observation; },
    run: async (_file, args) => {
      if (args[1] === "get-conversation-metadata") return { stdout: JSON.stringify({ metadata: { workspaceUris: [f.uri], projectId: f.row.projectId } }) };
      sends++;
      assert.equal(boundary.beforeStepIndex, 1);
      f.insert(nativeStep({ index: 2, type: 101 }));
      f.insert(nativeStep({ index: 3, response: "new reply" }));
      return { stdout: "{\"success\":true}" };
    } });
  assert.equal(result.status, "accepted");
  assert.equal(sends, 1);
  const observed = await f.observe({ ...f.record, nativeObservation: boundary });
  assert.equal(observed.result.response, "new reply");
  f.db.prepare("UPDATE trajectory_meta SET trajectory_id = ?").run(crypto.randomUUID());
  assert.equal((await f.observe({ ...f.record, nativeObservation: boundary })).replyObservation.code, "ANTIGRAVITY_TRANSCRIPT_REPLACED");
});

test("native observation refuses unknown schemas and malformed protobuf without exposing content", async (t) => {
  const f = transcriptFixture(t);
  f.insert(nativeStep({ index: 1, type: 101 }));
  f.insert({ ...nativeStep({ index: 2 }), step_payload: Buffer.from("PRIVATE_BROKEN_PAYLOAD") });
  let result = await f.observe();
  assert.equal(result.status, "accepted");
  assert.equal(result.replyObservation.status, "unavailable");
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE_/);
  f.db.exec("DROP TABLE steps");
  result = await f.observe();
  assert.equal(result.replyObservation.status, "unavailable");
  const boundary = await captureAntigravityObservation({ home: f.home, conversationId: ID, prompt: f.prompt, projectId: "project" });
  assert.equal(boundary.status, "unavailable");
});

test("native observation verifies current project and rejects oversized or linked transcript files", async (t) => {
  const f = transcriptFixture(t);
  f.insert(nativeStep({ index: 1, type: 101 }));
  f.insert(nativeStep({ index: 2 }));
  const boundary = await captureAntigravityObservation({ home: f.home, conversationId: ID, prompt: f.prompt, projectId: "foreign-project" });
  assert.equal((await f.observe({ ...f.record, nativeObservation: boundary })).replyObservation.status, "unavailable");
  f.db.prepare("UPDATE steps SET step_payload = zeroblob(?) WHERE idx=2").run(2 * 1024 * 1024 + 1);
  assert.equal((await f.observe()).replyObservation.code, "ANTIGRAVITY_TRANSCRIPT_LIMIT");
  fs.linkSync(f.filename, path.join(f.home, "linked.db"));
  assert.equal((await f.observe()).replyObservation.status, "unavailable");
});

test("native observation rejects symlinked conversation directories", async (t) => {
  const f = transcriptFixture(t);
  f.insert(nativeStep({ index: 1, type: 101 }));
  f.insert(nativeStep({ index: 2 }));
  const aliasHome = path.join(f.home, "alias-home");
  const aliasRoot = path.join(aliasHome, ".gemini", "antigravity");
  fs.mkdirSync(aliasRoot, { recursive: true });
  fs.symlinkSync(path.dirname(f.filename), path.join(aliasRoot, "conversations"), process.platform === "win32" ? "junction" : "dir");
  const result = await observeAntigravityDelivery(f.record, { home: aliasHome, list: async () => [f.row] });
  assert.equal(result.status, "accepted");
  assert.equal(result.replyObservation.status, "unavailable");
});

test("readAntigravityTranscript extracts public user, handoff, and assistant messages without internals", async (t) => {
  const f = transcriptFixture(t);
  f.insert(nativeStep({ index: 0, type: 14 }));
  f.insert(nativeStep({ index: 1, type: 101, prompt: "handoff ask" }));
  f.insert(nativeStep({ index: 2, type: 101, hidden: true, prompt: "hidden system notice" }));
  f.insert(nativeStep({ index: 3, tools: true, response: "intermediate tool text" }));
  f.insert(nativeStep({ index: 4, response: "public assistant answer" }));
  const transcript = await readAntigravityTranscript({ home: f.home, conversationId: ID, limit: 10 });
  assert.equal(transcript.available, true);
  assert.equal(transcript.lastStepIndex, 4);
  assert.deepEqual(transcript.messages.map((m) => [m.role, m.content]), [
    ["user", "another user message"],
    ["user", "handoff ask"],
    ["assistant", "public assistant answer"],
  ]);
  assert.doesNotMatch(JSON.stringify(transcript), /PRIVATE_|hidden system notice|intermediate tool text/);
  f.insert(nativeStep({ index: 5, response: "X".repeat(40000) }));
  const capped = await readAntigravityTranscript({ home: f.home, conversationId: ID, limit: 10 });
  assert.match(capped.messages.at(-1).content, /\[Message truncated\]$/);
  assert.ok(Buffer.byteLength(capped.messages.at(-1).content, "utf8") < 34000);
});

test("readAntigravityTranscript pages past tool steps to older public messages", async (t) => {
  const f = transcriptFixture(t);
  f.insert(nativeStep({ index: 0, type: 14, userContent: "first" }));
  f.insert(nativeStep({ index: 1, type: 14, userContent: "second" }));
  f.db.exec("BEGIN");
  for (let index = 2; index < 202; index++) f.insert(nativeStep({ index, tools: true }));
  f.db.exec("COMMIT");
  f.insert(nativeStep({ index: 202, response: "answer" }));
  const read = (limit) => readAntigravityTranscript({ home: f.home, conversationId: ID, limit });
  const transcript = await read(10);
  assert.deepEqual(transcript.messages.map((message) => message.content), ["first", "second", "answer"]);
  assert.equal(transcript.truncated, undefined);
  assert.deepEqual((await read(2)).messages.map((message) => message.content), ["second", "answer"]);
});

test("readAntigravityTranscript reports truncation when its scan cap hides older messages", async (t) => {
  const f = transcriptFixture(t);
  f.insert(nativeStep({ index: 0, type: 14 }));
  f.db.exec("BEGIN");
  for (let index = 1; index <= 4200; index++) f.insert(nativeStep({ index, tools: true }));
  f.db.exec("COMMIT");
  f.insert(nativeStep({ index: 4201, response: "answer" }));
  const read = (limit) => readAntigravityTranscript({ home: f.home, conversationId: ID, limit });
  const transcript = await read(10);
  assert.equal(transcript.available, true);
  assert.deepEqual(transcript.messages.map((message) => message.content), ["answer"]);
  assert.equal(transcript.truncated, true);
  assert.equal((await read(1)).truncated, undefined);
  f.db.prepare("DELETE FROM steps WHERE idx BETWEEN 1 AND 4000").run();
  f.db.prepare("UPDATE steps SET step_payload = zeroblob(?) WHERE idx = 0").run(2 * 1024 * 1024 + 1);
  const oversized = await read(10);
  assert.deepEqual(oversized.messages.map((message) => message.content), ["answer"]);
  assert.equal(oversized.truncated, true);
});

function createdReply(t, model, names) {
  const f = transcriptFixture(t);
  f.insert(nativeStep({ index: 0, type: 14, userContent: f.prompt }));
  f.insert(nativeStep({ index: 1 }));
  f.db.exec("CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB)");
  names.forEach((name, index) => f.db.prepare("INSERT INTO gen_metadata VALUES (?, ?)").run(index, Buffer.concat([field(1, field(21, name)), field(4, OTHER_ID)])));
  const record = { ...f.record, operation: "create", model, digest: antigravityDesktopDeliveryDigest({ operation: "create", cwd: f.cwd, sender: f.record.sender, prompt: f.prompt, model }) };
  return async (change) => {
    const observed = await f.observe({ ...record, ...change });
    assert.equal(observed.status, "reply_received", JSON.stringify(observed.replyObservation));
    return observed.result;
  };
}

test("a create receipt recovered from an unknown outcome reports its requested model", async (t) => {
  const recovered = { status: "unknown", result: undefined };
  const confirmed = await createdReply(t, "gemini-4-neon-low", ["Gemini Neon (Low)"])(recovered);
  assert.deepEqual([confirmed.modelRequested, confirmed.modelApplied, confirmed.model], ["gemini-4-neon-low", true, "gemini-4-neon-low"]);
  const unread = await createdReply(t, "gemini-4-neon-low", [])(recovered);
  assert.deepEqual([unread.modelRequested, unread.modelApplied, unread.model], ["gemini-4-neon-low", false, undefined]);
});

test("a tier alias reports the model that answered without claiming whether it was applied", async (t) => {
  const result = { status: "accepted", completed: false, modelRequested: "pro", modelApplied: false };
  const answered = await createdReply(t, "pro", ["Gemini Carbon (Low)", "Gemini Neon (High)"])({ result });
  assert.equal(answered.modelRequested, "pro");
  assert.equal(answered.model, "Gemini Neon (High)");
  assert.equal(Object.hasOwn(answered, "modelApplied"), false);
});

test("model comparison keeps the major version of dotted model names", async (t) => {
  const other = await createdReply(t, "gemini-5-flash", ["Gemini 4.5 Flash"])({});
  assert.deepEqual([other.modelApplied, other.model], [false, "Gemini 4.5 Flash"]);
  const same = await createdReply(t, "gemini-4.5-flash", ["Gemini 4.5 Flash"])({});
  assert.deepEqual([same.modelApplied, same.model], [true, "gemini-4.5-flash"]);
});

test("idle turn ended without a final reply settles after the grace period with a stop code", async (t) => {
  assert.equal(DESKTOP_STOP_CODES.has("ANTIGRAVITY_TURN_ENDED_WITHOUT_REPLY"), true);
  for (const variant of [{ stopReason: 11 }, { stopReason: 18 }, { response: "" }, { tools: true }]) {
    const f = transcriptFixture(t);
    const stepTime = 1793706601000;
    f.insert(nativeStep({ index: 1, type: 101 }));
    f.insert(nativeStep({ index: 2, time: stepTime, ...variant }));
    const withinGrace = await observeAntigravityDelivery(f.record, { home: f.home, list: async () => [f.row], now: stepTime + 2000 });
    assert.equal(withinGrace.replyObservation.code, "ANTIGRAVITY_REPLY_NOT_OBSERVED", JSON.stringify(variant));
    const afterGrace = await observeAntigravityDelivery(f.record, { home: f.home, list: async () => [f.row], now: stepTime + 6000 });
    assert.equal(afterGrace.status, "accepted", JSON.stringify(variant));
    assert.equal(afterGrace.replyObservation.code, "ANTIGRAVITY_TURN_ENDED_WITHOUT_REPLY", JSON.stringify(variant));
  }

  const fInProgress = transcriptFixture(t);
  const stepTime = 1793706601000;
  fInProgress.insert(nativeStep({ index: 1, type: 101 }));
  fInProgress.insert(nativeStep({ index: 2, time: stepTime, status: 2, response: "" }));
  const stillRunningStep = await observeAntigravityDelivery(fInProgress.record, { home: fInProgress.home, list: async () => [fInProgress.row], now: stepTime + 60000 });
  assert.equal(stillRunningStep.replyObservation.code, "ANTIGRAVITY_REPLY_NOT_OBSERVED");
  const staleRunningStep = await observeAntigravityDelivery(fInProgress.record, { home: fInProgress.home, list: async () => [fInProgress.row], now: stepTime + 5 * 60 * 1000 + 1000 });
  assert.equal(staleRunningStep.replyObservation.code, "ANTIGRAVITY_TURN_ENDED_WITHOUT_REPLY");

  for (const status of [4, 5, 6, 7]) {
    const fTerminal = transcriptFixture(t);
    fTerminal.insert(nativeStep({ index: 1, type: 101 }));
    fTerminal.insert(nativeStep({ index: 2, type: 132, time: stepTime, status }));
    const settled = await observeAntigravityDelivery(fTerminal.record, { home: fTerminal.home, list: async () => [fTerminal.row], now: stepTime + 6000 });
    assert.equal(settled.replyObservation.code, "ANTIGRAVITY_TURN_ENDED_WITHOUT_REPLY", `status=${status}`);
  }

  const fStatus8 = transcriptFixture(t);
  fStatus8.insert(nativeStep({ index: 1, type: 101 }));
  fStatus8.insert(nativeStep({ index: 2, time: stepTime, status: 8, response: "" }));
  const recent8 = await observeAntigravityDelivery(fStatus8.record, { home: fStatus8.home, list: async () => [fStatus8.row], now: stepTime + 60000 });
  assert.equal(recent8.replyObservation.code, "ANTIGRAVITY_REPLY_NOT_OBSERVED");
  const stale8 = await observeAntigravityDelivery(fStatus8.record, { home: fStatus8.home, list: async () => [fStatus8.row], now: stepTime + 5 * 60 * 1000 + 1000 });
  assert.equal(stale8.replyObservation.code, "ANTIGRAVITY_TURN_ENDED_WITHOUT_REPLY");

  const fEndedEarly = transcriptFixture(t);
  fEndedEarly.insert(nativeStep({ index: 1, type: 101 }));
  fEndedEarly.insert(nativeStep({ index: 2, type: 14, time: stepTime, executionId: crypto.randomUUID() }));
  const endedWithinGrace = await observeAntigravityDelivery(fEndedEarly.record, { home: fEndedEarly.home, list: async () => [fEndedEarly.row], now: stepTime });
  assert.equal(endedWithinGrace.replyObservation.code, "ANTIGRAVITY_REPLY_NOT_OBSERVED");

  const fRace = transcriptFixture(t);
  fRace.insert(nativeStep({ index: 1, type: 101 }));
  fRace.insert(nativeStep({ index: 2, time: stepTime, tools: true }));
  let lookups = 0;
  const raced = await observeAntigravityDelivery(fRace.record, {
    home: fRace.home,
    now: stepTime + 60000,
    list: async () => {
      lookups += 1;
      if (lookups === 2) fRace.insert(nativeStep({ index: 3, time: stepTime + 100, response: "reply written before idle check" }));
      return [fRace.row];
    },
  });
  assert.equal(raced.replyObservation.code, "ANTIGRAVITY_REPLY_NOT_OBSERVED");

  const fFinishedBetweenReads = transcriptFixture(t);
  const start5m = stepTime;
  const finishNow = start5m + 5 * 60 * 1000 + 2000;
  fFinishedBetweenReads.insert(nativeStep({ index: 1, type: 101 }));
  fFinishedBetweenReads.insert(nativeStep({ index: 2, type: 25, status: 2, time: start5m }));
  let finishLookups = 0;
  const finishedBetween = await observeAntigravityDelivery(fFinishedBetweenReads.record, {
    home: fFinishedBetweenReads.home,
    now: finishNow + 500,
    list: async () => {
      finishLookups += 1;
      if (finishLookups === 2) {
        fFinishedBetweenReads.insert(nativeStep({ index: 2, type: 25, status: 3, time: finishNow }));
      }
      return [fFinishedBetweenReads.row];
    },
  });
  assert.equal(finishedBetween.replyObservation.code, "ANTIGRAVITY_REPLY_NOT_OBSERVED");
});

test("oversized non-message steps and oversized later turns do not break reply observation", async (t) => {
  const f = transcriptFixture(t);
  const laterExecution = crypto.randomUUID();
  f.insert(nativeStep({ index: 1, type: 101 }));
  const hugeTool = nativeStep({ index: 2, type: 25 });
  f.insert({ ...hugeTool, step_payload: Buffer.alloc(2 * 1024 * 1024 + 64, 7) });
  f.insert(nativeStep({ index: 3, response: "reply after huge tool" }));
  const laterReply = nativeStep({ index: 4, type: 15, executionId: laterExecution });
  f.insert({ ...laterReply, step_payload: Buffer.alloc(2 * 1024 * 1024 + 64, 9) });
  const observed = await f.observe();
  assert.equal(observed.status, "reply_received");
  assert.equal(observed.result.response, "reply after huge tool");

  const fDeferred = transcriptFixture(t);
  fDeferred.insert(nativeStep({ index: 1, type: 101 }));
  fDeferred.insert({ ...nativeStep({ index: 2, type: 15 }), step_payload: Buffer.alloc(2 * 1024 * 1024 + 64, 5) });
  fDeferred.insert(nativeStep({ index: 3, response: "reply after oversized intermediate type-15" }));
  assert.equal((await fDeferred.observe()).result.response, "reply after oversized intermediate type-15");

  const fAfterTurn101 = transcriptFixture(t);
  fAfterTurn101.insert(nativeStep({ index: 1, type: 101 }));
  fAfterTurn101.insert(nativeStep({ index: 2, type: 132 }));
  fAfterTurn101.insert(nativeStep({ index: 3, response: "reply before later huge 101" }));
  fAfterTurn101.insert(nativeStep({ index: 4, type: 14, executionId: laterExecution }));
  fAfterTurn101.insert({ ...nativeStep({ index: 5, type: 101, executionId: laterExecution }), step_payload: Buffer.alloc(2 * 1024 * 1024 + 64, 6) });
  assert.equal((await fAfterTurn101.observe()).replyObservation.code, "ANTIGRAVITY_REPLY_AMBIGUOUS");

  const fAfterTurnNoLaunch = transcriptFixture(t);
  fAfterTurnNoLaunch.insert(nativeStep({ index: 1, type: 101 }));
  fAfterTurnNoLaunch.insert(nativeStep({ index: 2, response: "reply before later huge 101 without launch" }));
  fAfterTurnNoLaunch.insert(nativeStep({ index: 3, type: 14, executionId: laterExecution }));
  fAfterTurnNoLaunch.insert({ ...nativeStep({ index: 4, type: 101, executionId: laterExecution }), step_payload: Buffer.alloc(2 * 1024 * 1024 + 64, 6) });
  assert.equal((await fAfterTurnNoLaunch.observe()).result.response, "reply before later huge 101 without launch");

  const fHugeBeforeRoot = transcriptFixture(t);
  fHugeBeforeRoot.insert({ ...nativeStep({ index: 0, type: 101, executionId: laterExecution }), step_payload: Buffer.alloc(2 * 1024 * 1024 + 64, 4) });
  fHugeBeforeRoot.insert(nativeStep({ index: 1, type: 101 }));
  fHugeBeforeRoot.insert(nativeStep({ index: 2, response: "reply after earlier huge 101" }));
  assert.equal((await fHugeBeforeRoot.observe()).result.response, "reply after earlier huge 101");

  const fRunningOversized = transcriptFixture(t);
  const runTime = 1793706601000;
  fRunningOversized.row.status = "CASCADE_RUN_STATUS_RUNNING";
  fRunningOversized.insert(nativeStep({ index: 1, type: 101 }));
  fRunningOversized.insert({ ...nativeStep({ index: 2, type: 15, time: runTime }), step_payload: Buffer.alloc(2 * 1024 * 1024 + 64, 5) });
  fRunningOversized.insert(nativeStep({ index: 3, type: 25, status: 2, time: runTime + 100 }));
  const whileRunning = await observeAntigravityDelivery(fRunningOversized.record, { home: fRunningOversized.home, list: async () => [fRunningOversized.row], now: runTime + 1000 });
  assert.equal(whileRunning.replyObservation.code, "ANTIGRAVITY_REPLY_NOT_OBSERVED");
  fRunningOversized.row.status = "CASCADE_RUN_STATUS_IDLE";
  const whileUnfinished = await observeAntigravityDelivery(fRunningOversized.record, { home: fRunningOversized.home, list: async () => [fRunningOversized.row], now: runTime + 1000 });
  assert.equal(whileUnfinished.replyObservation.code, "ANTIGRAVITY_REPLY_NOT_OBSERVED");
  fRunningOversized.db.prepare("UPDATE steps SET status = 3 WHERE idx = 3").run();
  const idleWithinGrace = await observeAntigravityDelivery(fRunningOversized.record, { home: fRunningOversized.home, list: async () => [fRunningOversized.row], now: runTime + 1000 });
  assert.equal(idleWithinGrace.replyObservation.code, "ANTIGRAVITY_REPLY_NOT_OBSERVED");
  let raceLookups = 0;
  const idleRacedReply = await observeAntigravityDelivery(fRunningOversized.record, {
    home: fRunningOversized.home,
    now: runTime + 10000,
    list: async () => {
      raceLookups += 1;
      if (raceLookups === 2) fRunningOversized.insert(nativeStep({ index: 4, time: runTime + 9000, response: "reply written before recheck" }));
      return [fRunningOversized.row];
    },
  });
  assert.equal(idleRacedReply.replyObservation.code, "ANTIGRAVITY_REPLY_NOT_OBSERVED");
  fRunningOversized.db.prepare("DELETE FROM steps WHERE idx = 4").run();
  const onceIdle = await observeAntigravityDelivery(fRunningOversized.record, { home: fRunningOversized.home, list: async () => [fRunningOversized.row], now: runTime + 10000 });
  assert.equal(onceIdle.replyObservation.code, "ANTIGRAVITY_TRANSCRIPT_LIMIT");

  const fOversizedLaunch = transcriptFixture(t);
  fOversizedLaunch.insert(nativeStep({ index: 1, type: 101 }));
  fOversizedLaunch.insert({ ...nativeStep({ index: 2, type: 132, status: 3 }), step_payload: Buffer.alloc(2 * 1024 * 1024 + 64, 3) });
  fOversizedLaunch.insert(nativeStep({ index: 3, response: "interim text before unknown subagent" }));
  assert.equal((await fOversizedLaunch.observe()).replyObservation.code, "ANTIGRAVITY_REPLY_AMBIGUOUS");

  const fDirectHuge101AfterReply = transcriptFixture(t);
  fDirectHuge101AfterReply.insert(nativeStep({ index: 1, type: 101 }));
  fDirectHuge101AfterReply.insert(nativeStep({ index: 2, response: "finished reply before direct huge 101" }));
  fDirectHuge101AfterReply.insert({ ...nativeStep({ index: 3, type: 101, executionId: laterExecution }), step_payload: Buffer.alloc(2 * 1024 * 1024 + 64, 6) });
  assert.equal((await fDirectHuge101AfterReply.observe()).result.response, "finished reply before direct huge 101");

  for (const heavyType of [132, 15]) {
    const fHeavy = transcriptFixture(t);
    fHeavy.insert(nativeStep({ index: 1, type: 101 }));
    const padField = Buffer.concat([varint(99 * 8 + 2), varint(1850 * 1024), Buffer.alloc(1850 * 1024, 65)]);
    for (let i = 2; i < 20; i++) {
      const base = nativeStep({ index: i, type: heavyType, ...(heavyType === 15 ? { tools: true, response: "" } : {}) });
      fHeavy.insert({ ...base, step_payload: Buffer.concat([base.step_payload, padField]) });
    }
    fHeavy.insert(nativeStep({ index: 20, response: `reply after 18 heavy type-${heavyType} steps` }));
    assert.equal((await fHeavy.observe()).result.response, `reply after 18 heavy type-${heavyType} steps`);
  }

  const fCreateLater = transcriptFixture(t);
  const createIdentity = { surface: "desktop", cwd: fCreateLater.cwd, sender: { provider: "codex", id: OTHER_ID }, prompt: "another user message" };
  const createRecord = { ...fCreateLater.record, operation: "create", digest: crypto.createHash("sha256").update(JSON.stringify(createIdentity)).digest("hex") };
  fCreateLater.insert(nativeStep({ index: 0, type: 14 }));
  fCreateLater.insert(nativeStep({ index: 1, response: "created conversation reply" }));
  fCreateLater.insert({ ...nativeStep({ index: 2, type: 14, executionId: laterExecution }), step_payload: Buffer.alloc(2 * 1024 * 1024 + 64, 8) });
  assert.equal((await fCreateLater.observe(createRecord)).result.response, "created conversation reply");

  const fManyTools = transcriptFixture(t);
  fManyTools.insert(nativeStep({ index: 1, type: 101 }));
  const payload19 = Buffer.alloc(1900 * 1024, 3);
  for (let i = 2; i < 20; i++) {
    fManyTools.insert({ ...nativeStep({ index: i, type: 25 }), step_payload: payload19 });
  }
  fManyTools.insert(nativeStep({ index: 20, response: "reply after 18 large tool steps" }));
  assert.equal((await fManyTools.observe()).result.response, "reply after 18 large tool steps");
});

test("varints above MAX_SAFE_INTEGER are tolerated in unconsumed fields and rejected in consumed integer fields", async (t) => {
  const f = transcriptFixture(t);
  const bigVarint = (number, value) => Buffer.concat([varint(number * 8), varint(value)]);
  const maxPlus = BigInt(Number.MAX_SAFE_INTEGER) + 99n;
  const root = nativeStep({ index: 1, type: 101 });
  const reply = nativeStep({ index: 2, response: "bigint tolerant reply" });
  f.insert(root);
  f.insert({ ...reply, step_payload: Buffer.concat([reply.step_payload, bigVarint(99, 0xffffffffffffffffn)]) });
  const ok = await f.observe();
  assert.equal(ok.status, "reply_received");
  assert.equal(ok.result.response, "bigint tolerant reply");

  const timestamp = Buffer.concat([field(1, Math.floor(1793706600000 / 1000)), field(2, 0)]);
  const metadata = Buffer.concat([field(1, timestamp), field(7, timestamp), field(8, timestamp), field(12, OTHER_ID)]);
  const badResponse = field(20, Buffer.concat([field(1, "bad"), bigVarint(12, maxPlus)]));
  f.insert({ idx: 2, step_type: 15, status: 3, step_format: 0, metadata, step_payload: Buffer.concat([field(1, 15), field(4, 3), field(5, metadata), badResponse]) });
  const bad = await f.observe();
  assert.equal(bad.status, "accepted");
  assert.equal(bad.replyObservation.code, "ANTIGRAVITY_TRANSCRIPT_UNSUPPORTED");
});

test("native reply observation seeds prior background launches in the same execution for mid-turn deliveries", async (t) => {
  const f = transcriptFixture(t);
  f.insert(nativeStep({ index: 0, type: 14, executionId: OTHER_ID, time: 1793706599000 }));
  f.insert(nativeStep({ index: 1, type: 132, status: 3, executionId: OTHER_ID, time: 1793706599200 }));
  f.insert(nativeStep({ index: 2, type: 101, executionId: OTHER_ID, time: 1793706600000 }));
  f.insert(nativeStep({ index: 3, type: 101, executionId: OTHER_ID, sender: `${ID}/task-1`, prompt: "background task finished", time: 1793706600400 }));
  f.insert(nativeStep({ index: 4, type: 15, status: 3, executionId: OTHER_ID, response: "mid-turn reply", time: 1793706601000 }));
  const ok = await f.observe();
  assert.equal(ok.status, "reply_received", JSON.stringify(ok.replyObservation));
  assert.equal(ok.result.response, "mid-turn reply");

  const control = transcriptFixture(t);
  control.insert(nativeStep({ index: 0, type: 14, executionId: OTHER_ID, time: 1793706599000 }));
  control.insert(nativeStep({ index: 2, type: 101, executionId: OTHER_ID, time: 1793706600000 }));
  control.insert(nativeStep({ index: 3, type: 101, executionId: OTHER_ID, sender: `${ID}/task-1`, prompt: "background task finished", time: 1793706600400 }));
  control.insert(nativeStep({ index: 4, type: 15, status: 3, executionId: OTHER_ID, response: "mid-turn reply", time: 1793706601000 }));
  const interleaved = await control.observe();
  assert.equal(interleaved.status, "accepted");
  assert.equal(interleaved.replyObservation.code, "ANTIGRAVITY_REPLY_INTERLEAVED");
});
