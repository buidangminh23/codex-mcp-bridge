import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport, getDefaultEnvironment } from "@modelcontextprotocol/sdk/client/stdio.js";
import { antigravityBridgeDirectory, antigravitySocket } from "../src/antigravity-ipc.mjs";
import { AntigravityDeliveries } from "../src/antigravity-deliveries.mjs";
import { antigravityDesktopDeliveryDigest } from "../src/antigravity-desktop.mjs";
import { bridgeDiagnostic } from "../src/recipient-preflight.mjs";
import { readCodexAccountContext } from "../src/codex-account-context.mjs";
import { accountRelaySocketPath } from "../src/native-relay.mjs";
import { RelaySocketServer } from "../src/native-relay-companion.mjs";

const entry = fileURLToPath(new URL("../src/antigravity-bridge.mjs", import.meta.url));
const TOOLS = [
  "antigravity_bridge_status", "create_antigravity_conversation", "list_antigravity_conversations", "read_antigravity_conversation",
  "send_to_antigravity_conversation", "start_antigravity_cli_session", "read_antigravity_delivery",
  "list_antigravity_deliveries", "close_antigravity_cli_session",
];

function payload(response) {
  assert.ok(response.content?.[0]?.type === "text");
  return JSON.parse(response.content[0].text);
}

const teardowns = new WeakMap();

function teardown(t, step) {
  if (!teardowns.has(t)) {
    const steps = [];
    teardowns.set(t, steps);
    t.after(async () => {
      const errors = [];
      for (const run of steps.reverse()) {
        try { await run(); } catch (error) { errors.push(error); }
      }
      if (errors.length) throw new AggregateError(errors, "Fixture cleanup failed");
    });
  }
  teardowns.get(t).push(step);
}

async function fixture(t, { caller, verified = false, sidecarAvailable = true, sidecarResponse, cliScript, cliTurnTimeoutMs, cwd: customCwd, extraEnv } = {}) {
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(process.platform === "darwin" ? "/tmp" : os.tmpdir(), "antigravity-mcp-")));
  const cwd = customCwd ?? path.join(home, "project");
  const otherCwd = path.join(home, "other-project");
  const bridgeDirectory = antigravityBridgeDirectory(home);
  const sessions = path.join(home, ".codex", "sessions", "2026", "10", "28");
  for (const directory of [cwd, otherCwd, bridgeDirectory, sessions]) fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const threadId = crypto.randomUUID();
  const turnId = crypto.randomUUID();
  const metadata = { "x-codex-turn-metadata": { thread_id: threadId, turn_id: turnId, thread_source: "user", auto_review_enabled: false, node_repl_auto_review_required: false } };
  const rollout = path.join(sessions, `rollout-2026-10-28T00-00-00-${threadId}.jsonl`);
  const records = [
    { type: "session_meta", payload: { id: threadId, originator: "Codex Desktop", source: "vscode", cwd } },
    { type: "event_msg", payload: { type: "task_started", turn_id: turnId } },
    { type: "turn_context", payload: { turn_id: turnId, cwd, approval_policy: "never", approvals_reviewer: "user", permission_profile: { type: "disabled" }, sandbox_policy: { type: "danger-full-access" } } },
  ];
  const writeRollout = () => fs.writeFileSync(rollout, `${records.map((record) => JSON.stringify(record)).join("\n")}\n`);
  if (verified) writeRollout();
  const authFile = path.join(home, ".codex", "auth.json");
  const writeAccount = (accountId = "fixture-account", userId = "fixture-user") => {
    const claims = Buffer.from(JSON.stringify({ sub: userId, "https://api.openai.com/auth": { chatgpt_account_id: accountId } })).toString("base64url");
    fs.writeFileSync(authFile, JSON.stringify({ auth_mode: "chatgpt", tokens: { account_id: accountId, id_token: `e30.${claims}.c2ln` } }));
    return readCodexAccountContext({ root: path.dirname(authFile) }).fingerprint;
  };
  const accountFingerprint = verified && caller === "codex" ? writeAccount() : undefined;
  const signOut = () => fs.rmSync(authFile, { force: true });
  const sidecarRequests = [];
  const sockets = new Set();
  const sidecar = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("error", () => {});
    socket.on("close", () => sockets.delete(socket));
    let buffer = "";
    socket.on("data", (chunk) => {
      buffer += chunk;
      const newline = buffer.indexOf("\n");
      if (newline < 0) return;
      const request = JSON.parse(buffer.slice(0, newline));
      sidecarRequests.push(request);
      const response = sidecarResponse ? sidecarResponse(request) : { result: { available: true, transport: "native-agentapi", permissionPolicy: "native-unchanged" } };
      if (response === null) return socket.end();
      socket.end(`${JSON.stringify(response)}\n`);
    });
  });
  if (sidecarAvailable) await new Promise((resolve, reject) => { sidecar.once("error", reject); sidecar.listen(antigravitySocket(bridgeDirectory), resolve); });
  const env = Object.fromEntries(Object.entries(getDefaultEnvironment()).filter(([name]) => !/^(?:CODEX|CLAUDE|ANTHROPIC|MCP_|ANTIGRAVITY)/i.test(name)));
  Object.assign(env, {
    HOME: home, USERPROFILE: home, APPDATA: path.join(home, "AppData", "Roaming"), LOCALAPPDATA: path.join(home, "AppData", "Local"),
    CODEX_HOME: path.join(home, ".codex"), ANTIGRAVITY_CLI_BIN: path.join(home, process.platform === "win32" ? "never-launch.exe" : "never-launch"),
  });
  if (caller) env.ANTIGRAVITY_BRIDGE_CALLER = caller;
  if (extraEnv) Object.assign(env, extraEnv);
  const nodeArgs = [];
  if (cliScript) {
    const script = path.join(home, "fake-cli.mjs");
    const preload = path.join(home, "fake-cli-preload.mjs");
    fs.writeFileSync(script, cliScript);
    fs.writeFileSync(preload, `import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
const spawn = childProcess.spawn;
childProcess.spawn = (binary, args, options) => args?.[0] === "--input-format" ? spawn(process.execPath, [${JSON.stringify(script)}, ...args], options) : spawn(binary, args, options);
syncBuiltinESMExports();
`);
    if (cliTurnTimeoutMs) {
      const cli = pathToFileURL(path.join(path.dirname(entry), "antigravity-cli.mjs")).href;
      fs.appendFileSync(preload, `const { AntigravityCliSession } = await import(${JSON.stringify(cli)});
const send = AntigravityCliSession.prototype.send;
AntigravityCliSession.prototype.send = function(...args) {
  this.turnTimeoutMs = ${cliTurnTimeoutMs};
  return send.apply(this, args);
};
`);
    }
    env.ANTIGRAVITY_CLI_BIN = process.execPath;
    nodeArgs.push("--import", pathToFileURL(preload).href);
  }
  const clients = [];
  const connect = async () => {
    const transport = new StdioClientTransport({ command: process.execPath, args: [...nodeArgs, entry], cwd: customCwd ? home : cwd, env, stderr: "pipe" });
    const client = new Client({ name: "antigravity-fixture", version: "1.0.0" });
    transport.stderr.resume();
    clients.push(client);
    await client.connect(transport);
    return { client, call: (name, args, meta) => client.callTool({ name, arguments: args, ...(meta ? { _meta: meta } : {}) }, undefined, { timeout: 10000 }) };
  };
  teardown(t, async () => {
    await Promise.all(clients.map((client) => client.close()));
    for (const socket of sockets) socket.destroy();
    if (sidecar.listening) await new Promise((resolve) => sidecar.close(resolve));
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 });
  });
  const { client, call } = await connect();
  const receipts = () => fs.readdirSync(path.join(bridgeDirectory, "cli-deliveries"));
  return { client, call, connect, home, cwd, otherCwd, metadata, threadId, records, writeRollout, sidecarRequests, receipts, bridgeDirectory, accountFingerprint, writeAccount, signOut };
}

test("a failing cleanup step never skips the shutdown of the remaining fixtures", async () => {
  const hooks = [];
  const context = { after: (hook) => hooks.push(hook) };
  const order = [];
  teardown(context, () => { order.push("topology"); throw new Error("EBUSY topology"); });
  teardown(context, async () => { order.push("first client"); });
  teardown(context, async () => { order.push("second client"); throw new Error("EBUSY home"); });
  assert.equal(hooks.length, 1);
  await assert.rejects(hooks[0](), (error) => error instanceof AggregateError && error.errors.length === 2);
  assert.deepEqual(order, ["second client", "first client", "topology"]);
});

test("real stdio bridge advertises all tools and reads status without starting a CLI", { timeout: 20000 }, async (t) => {
  const f = await fixture(t);
  const inventory = await f.client.listTools();
  assert.deepEqual(inventory.tools.map((tool) => tool.name).sort(), [...TOOLS].sort());
  for (const name of ["antigravity_bridge_status", "list_antigravity_conversations", "read_antigravity_conversation", "read_antigravity_delivery", "list_antigravity_deliveries"]) {
    assert.equal(inventory.tools.find((tool) => tool.name === name).annotations.readOnlyHint, true);
  }
  const response = await f.call("antigravity_bridge_status", {});
  assert.equal(response.isError, undefined);
  const status = payload(response);
  assert.equal(status.caller, "unconfigured");
  assert.equal(status.desktop.available, true);
  assert.equal(status.cli.activeSessions, 0);
  assert.equal(status.cli.interactiveTerminalAttachment, false);
  assert.deepEqual(f.sidecarRequests, [{ operation: "status" }]);
  assert.deepEqual(f.receipts(), []);
});

test("inbound clients discover the separate outbound Desktop bridge and its limits", { timeout: 20000 }, async (t) => {
  const f = await fixture(t);
  const instructions = f.client.getInstructions();
  assert.match(instructions, /Antigravity Desktop and Antigravity CLI can send authorized handoffs back to existing or newly created Codex Desktop tasks and to already-open Claude Desktop Code sessions in the same project/);
  for (const name of ["agent-bridge", "agent_bridge_status", "list_agent_tasks", "send_to_agent_task", "create_agent_task", "read_agent_delivery", "create_antigravity_conversation"]) assert.ok(instructions.includes(name), name);
  assert.match(instructions, /Automatic App reply forwarding is not supported/);
  assert.match(instructions, /Never use Computer Use, open an old chat/);
  assert.doesNotMatch(instructions, /Do not claim support for Antigravity-origin handoffs/);
  const status = payload(await f.call("antigravity_bridge_status", {}));
  assert.equal(status.outbound.supported, true);
  assert.equal(status.outbound.server, "agent-bridge");
  assert.equal(status.outbound.surface, "desktop");
  assert.deepEqual(status.outbound.surfaces, ["desktop", "cli"]);
  assert.deepEqual(status.outbound.targets, ["codex-desktop", "claude-desktop"]);
  assert.equal(status.outbound.scope, "same-project-existing-and-new-conversations");
  assert.equal(status.outbound.createsConversations, true);
  assert.equal(status.outbound.readiness, "not_checked");
  assert.equal(status.outbound.statusTool, "agent_bridge_status");
  assert.equal(status.outbound.cliSupported, true);
  assert.equal(status.outbound.automaticReplyForwarding, false);
  assert.deepEqual(f.sidecarRequests, [{ operation: "status" }]);
  assert.deepEqual(f.receipts(), []);
});

test("an unreachable sidecar does not imply a closed App or unsupported outbound routing", { timeout: 20000 }, async (t) => {
  const f = await fixture(t, { sidecarAvailable: false });
  const response = await f.call("antigravity_bridge_status", {});
  assert.equal(response.isError, true);
  const status = payload(response);
  assert.equal(status.desktop.available, false);
  assert.equal(status.desktop.code, "ANTIGRAVITY_SIDECAR_UNAVAILABLE");
  assert.match(status.desktop.reason, /does not prove that the App is closed/);
  assert.match(status.desktop.reason, /Inspect its codex-bridge sidecar/);
  assert.doesNotMatch(status.desktop.reason, /Open Antigravity/);
  assert.equal(response.structuredContent.diagnostic.code, "ANTIGRAVITY_SIDECAR_UNAVAILABLE");
  assert.equal(response.structuredContent.diagnostic.deliveryState, "not_applicable");
  assert.equal(response.structuredContent.diagnostic.reportId, status.desktop.diagnostic.reportId);
  assert.match(response.content[1].text, /Bridge diagnostic/);
  assert.equal(status.outbound.supported, true);
  assert.equal(status.outbound.readiness, "not_checked");
  assert.equal(status.cli.activeSessions, 0);
  assert.deepEqual(f.sidecarRequests, []);
  assert.deepEqual(f.receipts(), []);
});

for (const caller of [undefined, "codex", "claude"]) {
  test(`missing ${caller ?? "unconfigured"} sender identity blocks all scoped operations before dispatch`, { timeout: 20000 }, async (t) => {
    const f = await fixture(t, { caller });
    const shared = { requestId: crypto.randomUUID(), cwd: f.cwd, prompt: "Fixture only; must never reach a model" };
    const conversationId = crypto.randomUUID();
    const operations = [
      ["list_antigravity_conversations", { surface: "desktop" }],
      ["list_antigravity_conversations", { surface: "cli" }],
      ["start_antigravity_cli_session", shared],
      ["send_to_antigravity_conversation", { ...shared, surface: "desktop", conversationId }],
      ["send_to_antigravity_conversation", { ...shared, surface: "cli", conversationId }],
      ["read_antigravity_delivery", { surface: "desktop", requestId: shared.requestId }],
      ["read_antigravity_delivery", { surface: "cli", requestId: shared.requestId }],
      ["close_antigravity_cli_session", { conversationId }],
    ];
    for (const [name, args] of operations) {
      const response = await f.call(name, args);
      assert.equal(response.isError, true, name);
      const state = name.startsWith("read_") || name.startsWith("list_") ? "not_applicable" : "not_sent";
      assert.equal(payload(response).deliveryState, state, name);
      assert.equal(response.structuredContent.diagnostic.deliveryState, state, name);
      assert.ok(response.structuredContent.diagnostic.code);
      assert.equal(response.structuredContent.diagnostic.operation, name);
      assert.match(response.content[1].text, /Bridge diagnostic/);
      assert.match(payload(response).error, caller === "codex" ? /host-supplied Codex/ : caller === "claude" ? /account is not verified/ : /unknown callers/, name);
    }
    assert.deepEqual(f.sidecarRequests, []);
    assert.deepEqual(f.receipts(), []);
  });
}

test("verified fixture sender can list owned CLI sessions but cannot send outside its project", { timeout: 20000 }, async (t) => {
  const f = await fixture(t, { caller: "codex", verified: true });
  const response = await f.call("list_antigravity_conversations", { surface: "cli" }, f.metadata);
  assert.equal(response.isError, undefined, JSON.stringify(response));
  assert.deepEqual(payload(response), []);
  const request = { requestId: crypto.randomUUID(), cwd: f.otherCwd, prompt: "Fixture only; must never reach a model" };
  for (const [name, args] of [
    ["start_antigravity_cli_session", request],
    ["send_to_antigravity_conversation", { ...request, surface: "desktop", conversationId: crypto.randomUUID() }],
    ["send_to_antigravity_conversation", { ...request, surface: "cli", conversationId: crypto.randomUUID() }],
  ]) {
    const denied = await f.call(name, args, f.metadata);
    assert.equal(denied.isError, true, name);
    assert.match(payload(denied).error, /match the verified sender's project directory/);
    assert.equal(payload(denied).deliveryState, "not_sent");
  }
  assert.deepEqual(f.sidecarRequests, []);
  assert.deepEqual(f.receipts(), []);
});

test("completed caller turns cannot reuse old metadata for a native send", { timeout: 20000 }, async (t) => {
  const f = await fixture(t, { caller: "codex", verified: true });
  f.records[1].payload.type = "task_complete";
  f.writeRollout();
  const denied = await f.call("send_to_antigravity_conversation", {
    requestId: crypto.randomUUID(), cwd: f.cwd, prompt: "Fixture only", surface: "desktop", conversationId: crypto.randomUUID(),
  }, f.metadata);
  assert.equal(denied.isError, true);
  assert.match(payload(denied).error, /no longer the latest active Codex turn/);
  assert.deepEqual(f.sidecarRequests, []);
  assert.deepEqual(f.receipts(), []);
});

test("fixture receipts are scoped to exact sender identity and workspace", { timeout: 20000 }, async (t) => {
  const f = await fixture(t, { caller: "codex", verified: true });
  const requestId = crypto.randomUUID();
  const record = { requestId, status: "completed", cwd: f.cwd, sender: { provider: "codex", id: f.threadId }, result: { response: "fixture receipt" } };
  const file = path.join(f.bridgeDirectory, "cli-deliveries", `${requestId}.json`);
  const read = () => f.call("read_antigravity_delivery", { surface: "cli", requestId }, f.metadata);
  const write = () => fs.writeFileSync(file, JSON.stringify(record));
  const missing = payload(await read());
  assert.match(missing.error, /missing or does not belong to this sending conversation/);
  write();
  assert.equal(payload(await read()).result.response, "fixture receipt");
  record.sender.id = crypto.randomUUID();
  write();
  assert.equal(payload(await read()).error, missing.error);
  record.sender.id = f.threadId;
  record.sender.provider = "claude";
  write();
  assert.match(payload(await read()).error, /does not belong to this sending conversation/);
  record.sender.provider = "codex";
  record.cwd = f.otherCwd;
  write();
  assert.match(payload(await read()).error, /match the verified sender's project directory/);
  assert.deepEqual(f.sidecarRequests, []);
});

test("native receipt observation retains acceptance when unavailable and checks ownership first", { timeout: 20000 }, async (t) => {
  let record;
  const f = await fixture(t, { caller: "codex", verified: true, sidecarResponse: () => ({ result: record }) });
  const requestId = crypto.randomUUID();
  record = { requestId, digest: "a".repeat(64), status: "accepted", surface: "desktop", conversationId: crypto.randomUUID(),
    cwd: f.cwd, sender: { provider: "codex", id: f.threadId, cwd: f.cwd, accountFingerprint: f.accountFingerprint }, createdAt: new Date().toISOString(), finishedAt: new Date().toISOString(), result: { completed: false } };
  const read = () => f.call("read_antigravity_delivery", { surface: "desktop", requestId }, f.metadata);
  const accepted = payload(await read());
  assert.equal(accepted.status, "accepted");
  assert.equal(accepted.result.completed, false);
  assert.equal(accepted.replyObservation.status, "unavailable");
  record.sender.id = crypto.randomUUID();
  const denied = await read();
  assert.equal(denied.isError, true);
  assert.match(payload(denied).error, /does not belong/);
  assert.equal(payload(denied).replyObservation, undefined);
  assert.deepEqual(f.sidecarRequests.map(request => request.operation), ["receipt", "receipt"]);
});

test("native sends bind the verified Codex account without requiring another provider login", { timeout: 20000 }, async (t) => {
  const f = await fixture(t, { caller: "codex", verified: true, sidecarResponse: request => ({ result: { ...request, status: "pending" } }) });
  const response = await f.call("send_to_antigravity_conversation", {
    requestId: crypto.randomUUID(), cwd: f.cwd, prompt: "Fixture account binding", surface: "desktop", conversationId: crypto.randomUUID(),
  }, f.metadata);
  assert.equal(response.isError, undefined);
  assert.equal(f.sidecarRequests.length, 1);
  assert.equal(f.sidecarRequests[0].sender.accountFingerprint, f.accountFingerprint);
  assert.equal(payload(response).sender.accountFingerprint, f.accountFingerprint);
  assert.doesNotMatch(JSON.stringify(response), /fixture-account|fixture-user|id_token|tokens/);
  assert.equal(fs.existsSync(path.join(f.home, "AppData", "Roaming", "Claude")), false);
});

test("agent-created Codex tasks prove ownership with Codex alone and reject stale turns or account switches", { timeout: 20000 }, async (t) => {
  const extraEnv = { CODEX_NATIVE_RELAY_SOCKET: process.platform === "win32"
    ? "\\\\.\\pipe\\LOCAL\\antigravity-test-" + crypto.randomUUID()
    : path.join(process.platform === "darwin" ? "/tmp" : os.tmpdir(), "ag-" + crypto.randomUUID()) };
  const f = await fixture(t, { caller: "codex", verified: true, extraEnv, sidecarResponse: request => ({ result: { ...request, status: "pending" } }) });
  const metadata = f.metadata["x-codex-turn-metadata"];
  metadata.thread_source = "agent_created_thread";
  const thread = { id: f.threadId, kind: "codex", hostId: "local", cwd: f.cwd };
  let turnId = metadata.turn_id;
  let switchAccount = false;
  const proofs = [];
  const relay = new RelaySocketServer({
    socketPath: accountRelaySocketPath(extraEnv),
    requireAccountContext: true,
    resolveExecutor: () => ({ threadId: "relay-thread" }),
    assertAccount: identity => assert.deepEqual(identity, { codex: f.accountFingerprint }),
    dispatchDesktop({ operation, arguments: args }) {
      proofs.push({ operation, args });
      if (switchAccount) f.writeAccount("other-account");
      return { success: true, contentItems: [{ type: "inputText", text: JSON.stringify({ thread, turns: [{ id: turnId }] }) }] };
    },
  });
  teardown(t, () => relay.stop());
  await relay.start();
  const send = () => f.call("send_to_antigravity_conversation", {
    requestId: crypto.randomUUID(), cwd: f.cwd, prompt: "Fixture account binding", surface: "desktop", conversationId: crypto.randomUUID(),
  }, f.metadata);
  const accepted = await send();
  assert.equal(accepted.isError, undefined, payload(accepted).error);
  assert.equal(payload(accepted).sender.accountFingerprint, f.accountFingerprint);
  assert.ok(proofs.length > 0);
  assert.deepEqual(proofs[0], { operation: "read_thread", args: { threadId: f.threadId, hostId: "local", turnLimit: 1, includeOutputs: false, maxOutputCharsPerItem: 1 } });
  turnId = crypto.randomUUID();
  const stale = payload(await send());
  assert.equal(stale.code, "ANTIGRAVITY_SENDER_UNVERIFIED");
  assert.match(stale.error, /active-turn confirmation/);
  turnId = metadata.turn_id;
  switchAccount = true;
  const changed = payload(await send());
  assert.equal(changed.code, "ANTIGRAVITY_SENDER_UNVERIFIED");
  assert.match(changed.error, /Codex account changed/);
  assert.equal(f.sidecarRequests.length, 1);
});

test("a signed-out Codex sender cannot send or inspect a receipt using an active local rollout", { timeout: 20000 }, async (t) => {
  const f = await fixture(t, { caller: "codex", verified: true });
  f.signOut();
  for (const [name, args] of [
    ["send_to_antigravity_conversation", { requestId: crypto.randomUUID(), cwd: f.cwd, prompt: "Must not be sent", surface: "desktop", conversationId: crypto.randomUUID() }],
    ["read_antigravity_delivery", { surface: "desktop", requestId: crypto.randomUUID() }],
  ]) {
    const response = await f.call(name, args, f.metadata);
    assert.equal(response.isError, true);
    assert.equal(payload(response).code, "ANTIGRAVITY_SENDER_UNVERIFIED");
    assert.match(payload(response).error, /Codex account is not verified/);
  }
  assert.deepEqual(f.sidecarRequests, []);
  assert.deepEqual(f.receipts(), []);
});

test("a cached native send reply is withheld if the account changes while IPC is pending", { timeout: 20000 }, async (t) => {
  const f = await fixture(t, { caller: "codex", verified: true, sidecarResponse: request => {
    f.writeAccount("other-account");
    return { result: { ...request, status: "reply_received", result: { status: "reply_received", completed: true, reply: "PRIVATE_CACHED_REPLY" } } };
  } });
  const denied = await f.call("send_to_antigravity_conversation", {
    requestId: crypto.randomUUID(), cwd: f.cwd, prompt: "Fixture cached receipt", surface: "desktop", conversationId: crypto.randomUUID(),
  }, f.metadata);
  assert.equal(denied.isError, true);
  assert.equal(payload(denied).code, "ANTIGRAVITY_SENDER_CHANGED");
  assert.equal(payload(denied).deliveryState, "unknown");
  assert.equal(denied.structuredContent.diagnostic.retrySafe, false);
  assert.doesNotMatch(JSON.stringify(denied), /PRIVATE_CACHED_REPLY/);
  assert.deepEqual(f.sidecarRequests.map(request => request.operation), ["send"]);
});

test("a bound native reply is withheld after the sender account changes", { timeout: 20000 }, async (t) => {
  let record;
  const f = await fixture(t, { caller: "codex", verified: true, sidecarResponse: () => ({ result: record }) });
  const requestId = crypto.randomUUID();
  record = { requestId, status: "reply_received", surface: "desktop", cwd: f.cwd, conversationId: crypto.randomUUID(),
    sender: { provider: "codex", id: f.threadId, cwd: f.cwd, accountFingerprint: f.accountFingerprint },
    result: { status: "reply_received", completed: true, response: "PRIVATE_NATIVE_REPLY", reply: "PRIVATE_NATIVE_REPLY" } };
  const read = () => f.call("read_antigravity_delivery", { surface: "desktop", requestId }, f.metadata);
  const owned = await read();
  assert.equal(owned.isError, undefined);
  assert.equal(payload(owned).result.reply, "PRIVATE_NATIVE_REPLY");
  assert.notEqual(f.writeAccount("other-account"), f.accountFingerprint);
  const denied = await read();
  assert.equal(denied.isError, true);
  assert.equal(payload(denied).code, "ANTIGRAVITY_RECEIPT_ACCOUNT_MISMATCH");
  assert.doesNotMatch(JSON.stringify(denied), /PRIVATE_NATIVE_REPLY/);
  assert.deepEqual(f.sidecarRequests.map(request => request.operation), ["receipt", "receipt"]);
});

test("read-only failures never claim that the inspected delivery was not sent", { timeout: 20000 }, async (t) => {
  let record;
  const f = await fixture(t, { caller: "codex", verified: true, sidecarResponse: () => ({ result: record }) });
  const requestId = crypto.randomUUID();
  const conversationId = crypto.randomUUID();
  const sender = { provider: "codex", id: f.threadId, cwd: f.cwd, accountFingerprint: f.accountFingerprint };
  const delivered = { requestId, status: "reply_received", surface: "desktop", cwd: f.cwd, conversationId, sender, result: { status: "reply_received", completed: true, reply: "done" } };
  const expectInspectionFailure = async (name, args, code) => {
    const denied = await f.call(name, args, f.metadata);
    assert.equal(denied.isError, true, code);
    assert.equal(payload(denied).code, code);
    assert.equal(payload(denied).deliveryState, "not_applicable", code);
    assert.equal(denied.structuredContent.diagnostic.deliveryState, "not_applicable", code);
    assert.equal(denied.structuredContent.diagnostic.sent, null, code);
    assert.doesNotMatch(JSON.stringify(denied), /no message was sent|not_sent/i, code);
  };
  record = { ...delivered, sender: { ...sender, accountFingerprint: "b".repeat(64) } };
  await expectInspectionFailure("read_antigravity_delivery", { surface: "desktop", requestId }, "ANTIGRAVITY_RECEIPT_ACCOUNT_MISMATCH");
  record = { ...delivered, cwd: f.otherCwd };
  await expectInspectionFailure("read_antigravity_delivery", { surface: "desktop", requestId }, "ANTIGRAVITY_PROJECT_SCOPE_INVALID");
  await expectInspectionFailure("read_antigravity_conversation", { surface: "desktop", conversationId }, "ANTIGRAVITY_PROJECT_SCOPE_INVALID");
});

for (const change of ["switch", "signout"]) {
  test(`native receipt observation rechecks the sender account after ${change}`, { timeout: 20000 }, async (t) => {
    let record;
    const f = await fixture(t, { caller: "codex", verified: true, sidecarResponse: () => {
      if (change === "switch") f.writeAccount("other-account");
      else f.signOut();
      return { result: record };
    } });
    const requestId = crypto.randomUUID();
    record = { requestId, status: "reply_received", surface: "desktop", cwd: f.cwd, conversationId: crypto.randomUUID(),
      sender: { provider: "codex", id: f.threadId, cwd: f.cwd, accountFingerprint: f.accountFingerprint },
      result: { status: "reply_received", completed: true, response: "PRIVATE_NATIVE_REPLY", reply: "PRIVATE_NATIVE_REPLY" } };
    const denied = await f.call("read_antigravity_delivery", { surface: "desktop", requestId }, f.metadata);
    assert.equal(denied.isError, true);
    assert.equal(payload(denied).code, change === "switch" ? "ANTIGRAVITY_SENDER_CHANGED" : "ANTIGRAVITY_SENDER_UNVERIFIED");
    assert.doesNotMatch(JSON.stringify(denied), /PRIVATE_NATIVE_REPLY/);
    assert.deepEqual(f.sidecarRequests.map(request => request.operation), ["receipt"]);
  });
}

for (const status of ["accepted", "unknown", "sent_unconfirmed", "reply_received"]) {
  test(`legacy native ${status} receipts remain account-unbound and never expose recovered reply text`, { timeout: 20000 }, async (t) => {
    let record;
    const f = await fixture(t, { caller: "codex", verified: true, sidecarResponse: () => ({ result: record }) });
    const requestId = crypto.randomUUID();
    record = { requestId, digest: "a".repeat(64), status, surface: "desktop", cwd: f.cwd, conversationId: crypto.randomUUID(),
      sender: { provider: "codex", id: f.threadId, cwd: f.cwd },
      result: { status, completed: status === "reply_received", response: "PRIVATE_LEGACY_REPLY", reply: "PRIVATE_LEGACY_REPLY" },
      ...(status === "reply_received" ? { replyObservation: { status, source: "native-transcript", stepId: "PRIVATE_STEP_ID" } } : {}) };
    const original = JSON.stringify(record);
    for (let attempt = 0; attempt < 2; attempt++) {
      const response = await f.call("read_antigravity_delivery", { surface: "desktop", requestId }, f.metadata);
      assert.equal(response.isError, ["unknown", "reply_received"].includes(status) ? true : undefined);
      const receipt = payload(response);
      assert.equal(receipt.status, status === "reply_received" ? "unknown" : status);
      assert.equal(receipt.result.completed, false);
      assert.equal(receipt.replyObservation.status, "unavailable");
      assert.equal(receipt.replyObservation.code, "ANTIGRAVITY_RECEIPT_ACCOUNT_UNBOUND");
      assert.equal(receipt.replyObservation.retrySafe, false);
      assert.equal(receipt.sender.accountFingerprint, undefined);
      assert.doesNotMatch(JSON.stringify(response), /PRIVATE_LEGACY_REPLY|PRIVATE_STEP_ID/);
    }
    assert.equal(JSON.stringify(record), original);
    assert.deepEqual(f.sidecarRequests.map(request => request.operation), ["receipt", "receipt"]);
  });
}

test("native sidecar failures expose typed diagnostics without dispatching a replacement", { timeout: 20000 }, async (t) => {
  const f = await fixture(t, { caller: "codex", verified: true, sidecarResponse: () => ({ error: "Native outcome is unknown; token=PRIVATE_TOKEN", code: "ANTIGRAVITY_OUTCOME_UNKNOWN", phase: "dispatch", deliveryState: "unknown" }) });
  const request = { requestId: crypto.randomUUID(), cwd: f.cwd, prompt: "PRIVATE_PROMPT", surface: "desktop", conversationId: crypto.randomUUID() };
  const response = await f.call("send_to_antigravity_conversation", request, f.metadata);
  assert.equal(response.isError, true);
  assert.equal(payload(response).code, "ANTIGRAVITY_OUTCOME_UNKNOWN");
  assert.equal(payload(response).deliveryState, "unknown");
  assert.equal(response.structuredContent.diagnostic.phase, "dispatch");
  assert.equal(response.structuredContent.diagnostic.ids.requestId, request.requestId);
  assert.equal(response.structuredContent.diagnostic.ids.conversationId, request.conversationId);
  assert.equal(response.structuredContent.diagnostic.sent, null);
  assert.equal(response.structuredContent.diagnostic.retrySafe, false);
  assert.doesNotMatch(JSON.stringify(response), /PRIVATE_/);
  assert.equal(f.sidecarRequests.length, 1);
  assert.equal(f.sidecarRequests[0].operation, "send");
});

test("owned failed receipts retain the original diagnostic and foreign receipts reveal none", { timeout: 20000 }, async (t) => {
  const f = await fixture(t, { caller: "codex", verified: true });
  const requestId = crypto.randomUUID();
  const diagnostic = bridgeDiagnostic(Object.assign(new Error("Native recipient refused delivery"), { code: "ANTIGRAVITY_NATIVE_REJECTED", phase: "preflight", deliveryState: "not_sent" }), { component: "antigravity-sidecar", operation: "send", requestId });
  const record = { requestId, status: "failed", cwd: f.cwd, sender: { provider: "codex", id: f.threadId }, reason: diagnostic.reason, diagnostic };
  const file = path.join(f.bridgeDirectory, "cli-deliveries", `${requestId}.json`);
  fs.writeFileSync(file, JSON.stringify(record));
  const read = () => f.call("read_antigravity_delivery", { surface: "cli", requestId }, f.metadata);
  const response = await read();
  assert.equal(response.isError, true);
  assert.equal(payload(response).status, "failed");
  assert.equal(response.structuredContent.diagnostic.reportId, diagnostic.reportId);
  assert.equal(response.structuredContent.diagnostic.deliveryState, "not_sent");
  assert.equal(response.structuredContent.diagnostic.operation, "send");
  record.sender.id = crypto.randomUUID();
  fs.writeFileSync(file, JSON.stringify(record));
  const denied = await read();
  assert.equal(denied.isError, true);
  assert.equal(denied.structuredContent.diagnostic.code, "ANTIGRAVITY_RECEIPT_OWNER_MISMATCH");
  assert.notEqual(denied.structuredContent.diagnostic.reportId, diagnostic.reportId);
  assert.equal(payload(denied).diagnostic, undefined);
  assert.deepEqual(f.sidecarRequests, []);
});

test("CLI initialization failure is durably not sent without launching a substitute", { timeout: 20000 }, async (t) => {
  const f = await fixture(t, { caller: "codex", verified: true });
  const request = { requestId: crypto.randomUUID(), cwd: f.cwd, prompt: "Fixture only; executable is deliberately absent" };
  await f.call("start_antigravity_cli_session", request, f.metadata);
  const response = await f.call("read_antigravity_delivery", { surface: "cli", requestId: request.requestId }, f.metadata);
  assert.equal(response.isError, true);
  assert.equal(payload(response).status, "failed");
  assert.equal(payload(response).sender.accountFingerprint, f.accountFingerprint);
  assert.equal(response.structuredContent.diagnostic.code, "ANTIGRAVITY_CLI_START_FAILED");
  assert.equal(response.structuredContent.diagnostic.phase, "startup");
  assert.equal(response.structuredContent.diagnostic.deliveryState, "not_sent");
  assert.equal(response.structuredContent.diagnostic.sent, false);
  const repeated = await f.call("start_antigravity_cli_session", request, f.metadata);
  assert.equal(repeated.isError, true);
  assert.equal(repeated.structuredContent.diagnostic.reportId, response.structuredContent.diagnostic.reportId);
  assert.deepEqual(f.sidecarRequests, []);
});

test("retrying a CLI send after its session ended returns the saved receipt", { timeout: 20000 }, async (t) => {
  const f = await fixture(t, { caller: "codex", verified: true });
  const requestId = crypto.randomUUID();
  const conversationId = crypto.randomUUID();
  const send = (args = {}) => f.call("send_to_antigravity_conversation", { requestId, cwd: f.cwd, prompt: "Fixture only", surface: "cli", conversationId, ...args }, f.metadata);
  const missing = await send();
  assert.equal(missing.structuredContent.diagnostic.code, "ANTIGRAVITY_SESSION_OWNER_MISMATCH");
  assert.equal(missing.structuredContent.diagnostic.deliveryState, "not_sent");
  const sender = { provider: "codex", id: f.threadId, cwd: f.cwd, accountFingerprint: f.accountFingerprint };
  const prompt = `[Agent handoff from codex conversation ${f.threadId}. Native Antigravity permissions remain in effect.]\n\nFixture only`;
  const identity = { cwd: f.cwd, prompt, surface: "cli", conversationId, sender };
  const digest = crypto.createHash("sha256").update(JSON.stringify(identity)).digest("hex");
  const directory = path.join(f.bridgeDirectory, "cli-deliveries");
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, `${requestId}.json`), JSON.stringify({ requestId, digest, status: "completed", surface: "cli", conversationId, cwd: f.cwd, sender, result: { response: "done" } }));
  const repeated = await send();
  assert.equal(payload(repeated).status, "completed", JSON.stringify(payload(repeated)));
  assert.equal(payload(repeated).result.response, "done");
  const changed = await send({ prompt: "Different" });
  assert.equal(changed.isError, true);
  assert.match(payload(changed).error, /already used for a different delivery/);
  assert.deepEqual(f.receipts(), [`${requestId}.json`]);
});

test("list filtering, conversation reading, auto-selection and waitSec work cleanly", { timeout: 20000 }, async (t) => {
  const convA = crypto.randomUUID();
  const convB = crypto.randomUUID();
  const sentReceipts = new Map();
  let listRows = [];
  const f = await fixture(t, {
    caller: "codex",
    verified: true,
    sidecarResponse: (request) => {
      if (request.operation === "status") return { result: { available: true, transport: "native-agentapi" } };
      if (request.operation === "list") return { result: listRows };
      if (request.operation === "read") {
        return { result: { conversationId: request.conversationId, cwd: f.cwd, projectId: "p1", surface: "desktop", status: "CASCADE_RUN_STATUS_IDLE", lastStepIndex: 4, messages: [{ index: 1, role: "user", content: "hi" }, { index: 2, role: "assistant", content: "hello" }] } };
      }
      if (request.operation === "send") {
        const prev = sentReceipts.get(request.requestId);
        if (prev) return { result: prev.record };
        const record = { requestId: request.requestId, digest: antigravityDesktopDeliveryDigest(request), status: "accepted", surface: "desktop", conversationId: request.conversationId, cwd: f.cwd, sender: request.sender, createdAt: new Date().toISOString(), finishedAt: new Date().toISOString(), result: { status: "accepted", completed: false } };
        sentReceipts.set(request.requestId, { reads: 0, record });
        return { result: record };
      }
      if (request.operation === "receipt") {
        const entry = sentReceipts.get(request.requestId);
        if (!entry) return { result: null };
        entry.reads++;
        const done = entry.reads >= 2;
        return {
          result: {
            ...entry.record,
            status: done ? "reply_received" : "accepted",
            result: done ? { status: "reply_received", completed: true, response: "final answer", reply: "final answer" } : { status: "accepted", completed: false },
          },
        };
      }
      return { result: {} };
    },
  });
  const { DatabaseSync } = await import("node:sqlite");
  const agDir = path.join(f.home, ".gemini", "antigravity");
  fs.mkdirSync(agDir, { recursive: true });
  const db = new DatabaseSync(path.join(agDir, "conversation_summaries.db"));
  db.exec("CREATE TABLE conversation_summaries (conversation_id TEXT, title TEXT, workspace_uris TEXT, project_id TEXT, status TEXT, not_fully_idle INTEGER, killed INTEGER, app_data_dir TEXT, last_modified_time TEXT, source TEXT DEFAULT '')");
  db.prepare("INSERT INTO conversation_summaries VALUES (?, 'Target Alpha', ?, 'p1', 'CASCADE_RUN_STATUS_IDLE', 0, 0, 'antigravity', '2026-12-24', '')").run(convA, JSON.stringify([pathToFileURL(f.cwd).href]));
  db.close();
  listRows = [
    { conversationId: convA, cwd: f.cwd, title: "Target Alpha", status: "CASCADE_RUN_STATUS_IDLE", surface: "desktop" },
    { conversationId: convB, cwd: f.cwd, title: "Target Beta", status: "CASCADE_RUN_STATUS_RUNNING", surface: "desktop" },
    { conversationId: crypto.randomUUID(), cwd: f.otherCwd, title: "Other Project", status: "CASCADE_RUN_STATUS_IDLE", surface: "desktop" },
  ];
  const listed = payload(await f.call("list_antigravity_conversations", { idleOnly: true, searchTerm: "alpha", limit: 5 }, f.metadata));
  assert.equal(listed.length, 1);
  assert.equal(listed[0].conversationId, convA);

  const read = payload(await f.call("read_antigravity_conversation", { surface: "desktop", conversationId: convA, limit: 5 }, f.metadata));
  assert.equal(read.messages.length, 2);
  assert.equal(read.messages[1].content, "hello");

  const waited = payload(await f.call("send_to_antigravity_conversation", { requestId: crypto.randomUUID(), cwd: f.cwd, prompt: "Auto pick", surface: "desktop", waitSec: 3 }, f.metadata));
  assert.equal(waited.conversationId, convA);
  assert.equal(waited.status, "reply_received");
  assert.equal(waited.result.reply, "final answer");

  const retryReqId = crypto.randomUUID();
  await f.call("send_to_antigravity_conversation", { requestId: retryReqId, cwd: f.cwd, prompt: "Idempotent auto", surface: "desktop" }, f.metadata);
  listRows[0].status = "CASCADE_RUN_STATUS_RUNNING";
  const retriedBusy = payload(await f.call("send_to_antigravity_conversation", { requestId: retryReqId, cwd: f.cwd, prompt: "Idempotent auto", surface: "desktop" }, f.metadata));
  assert.equal(retriedBusy.conversationId, convA);
  assert.equal(f.sidecarRequests.filter((request) => request.operation === "send" && request.requestId === retryReqId).length, 1);
  const busyRequestId = crypto.randomUUID();
  const ambiguousBusy = await f.call("send_to_antigravity_conversation", { requestId: busyRequestId, cwd: f.cwd, prompt: "Ambiguous", surface: "desktop" }, f.metadata);
  assert.equal(payload(ambiguousBusy).code, "ANTIGRAVITY_RECIPIENT_AMBIGUOUS");
  assert.equal(f.sidecarRequests.some((request) => request.operation === "send" && request.requestId === busyRequestId), false);
  listRows[0].status = "CASCADE_RUN_STATUS_IDLE";

  listRows[1].status = "CASCADE_RUN_STATUS_IDLE";
  const ambiguous = await f.call("send_to_antigravity_conversation", { requestId: crypto.randomUUID(), cwd: f.cwd, prompt: "Ambiguous", surface: "desktop" }, f.metadata);
  assert.equal(ambiguous.isError, true);
  assert.equal(payload(ambiguous).code, "ANTIGRAVITY_RECIPIENT_AMBIGUOUS");

  const statusWithSummary = payload(await f.call("antigravity_bridge_status", { includeSummary: true }, f.metadata));
  assert.equal(statusWithSummary.projectSummary.desktop.total, 2);
  assert.equal(statusWithSummary.projectSummary.desktop.idle, 2);
});

test("list_antigravity_deliveries withholds previews when the sender changes during lookup", { timeout: 20000 }, async (t) => {
  const f = await fixture(t, { caller: "codex", verified: true, sidecarResponse: (request) => {
    f.writeAccount("other-account");
    return { result: [{
      requestId: crypto.randomUUID(), status: "reply_received", surface: "desktop", conversationId: crypto.randomUUID(),
      cwd: f.cwd, sender: request.sender, createdAt: new Date().toISOString(), result: { reply: "PRIVATE_DESKTOP_PREVIEW" },
    }] };
  } });
  const record = { requestId: crypto.randomUUID(), surface: "cli", status: "completed", cwd: f.cwd,
    sender: { provider: "codex", id: f.threadId, cwd: f.cwd, accountFingerprint: f.accountFingerprint },
    result: { response: "PRIVATE_CLI_PREVIEW" } };
  fs.writeFileSync(path.join(f.bridgeDirectory, "cli-deliveries", `${record.requestId}.json`), JSON.stringify(record));
  const denied = await f.call("list_antigravity_deliveries", {}, f.metadata);
  assert.equal(payload(denied).code, "ANTIGRAVITY_SENDER_CHANGED");
  assert.doesNotMatch(JSON.stringify(denied), /PRIVATE_DESKTOP_PREVIEW|PRIVATE_CLI_PREVIEW/);
});

test("list_antigravity_deliveries returns only owned receipts across CLI and Desktop", { timeout: 20000 }, async (t) => {
  const desktopReqId = crypto.randomUUID();
  const cliReqId = crypto.randomUUID();
  const foreignReqId = crypto.randomUUID();
  const convId = crypto.randomUUID();
  let desktopReceipts = [];
  const f = await fixture(t, {
    caller: "codex",
    verified: true,
    sidecarResponse: (request) => {
      if (request.operation === "list-receipts") return { result: desktopReceipts };
      return { result: {} };
    },
  });
  desktopReceipts = [
    { requestId: desktopReqId, status: "reply_received", surface: "desktop", conversationId: convId, cwd: f.cwd, sender: { provider: "codex", id: f.threadId, cwd: f.cwd, accountFingerprint: f.accountFingerprint }, createdAt: "2026-12-24T10:00:00Z", result: { reply: "desktop answer" } },
    { requestId: foreignReqId, status: "reply_received", surface: "desktop", conversationId: convId, cwd: f.cwd, sender: { provider: "codex", id: crypto.randomUUID(), cwd: f.cwd, accountFingerprint: f.accountFingerprint }, createdAt: "2026-12-24T11:00:00Z", result: { reply: "SECRET_FOREIGN" } },
  ];
  const cliDir = path.join(f.bridgeDirectory, "cli-deliveries");
  fs.mkdirSync(cliDir, { recursive: true });
  fs.writeFileSync(path.join(cliDir, `${cliReqId}.json`), JSON.stringify({ requestId: cliReqId, status: "completed", surface: "cli", conversationId: convId, cwd: f.cwd, sender: { provider: "codex", id: f.threadId, cwd: f.cwd, accountFingerprint: f.accountFingerprint }, createdAt: "2026-12-24T09:00:00Z", result: { response: "cli answer" } }));
  const listed = payload(await f.call("list_antigravity_deliveries", { surface: "all", limit: 10 }, f.metadata));
  assert.deepEqual(listed.map((r) => r.requestId), [desktopReqId, cliReqId]);
  assert.equal(listed[0].replyPreview, "desktop answer");
  assert.equal(listed[1].replyPreview, "cli answer");
  assert.doesNotMatch(JSON.stringify(listed), /SECRET_FOREIGN/);
});

test("D2: an unreachable sidecar reports partial unavailability across listing tools and summary status instead of an empty list", { timeout: 20000 }, async (t) => {
  const f = await fixture(t, { caller: "codex", verified: true, sidecarAvailable: false });
  const cliReqId = crypto.randomUUID();
  const convId = crypto.randomUUID();
  const cliDir = path.join(f.bridgeDirectory, "cli-deliveries");
  fs.mkdirSync(cliDir, { recursive: true });
  fs.writeFileSync(path.join(cliDir, `${cliReqId}.json`), JSON.stringify({ requestId: cliReqId, status: "completed", surface: "cli", conversationId: convId, cwd: f.cwd, sender: { provider: "codex", id: f.threadId, cwd: f.cwd, accountFingerprint: f.accountFingerprint }, createdAt: "2026-12-24T09:00:00Z", result: { response: "cli preserved" } }));

  const convResponse = await f.call("list_antigravity_conversations", {}, f.metadata);
  assert.equal(convResponse.isError, undefined);
  const convPayload = payload(convResponse);
  assert.equal(convPayload.partial, true);
  assert.deepEqual(convPayload.items, []);
  assert.equal(convPayload.unavailable.length, 1);
  assert.equal(convPayload.unavailable[0].source, "desktop");
  assert.equal(convPayload.unavailable[0].code, "ANTIGRAVITY_SIDECAR_UNAVAILABLE");
  assert.match(convPayload.unavailable[0].reason, /could not be reached/i);

  const delivResponse = await f.call("list_antigravity_deliveries", {}, f.metadata);
  assert.equal(delivResponse.isError, undefined);
  const delivPayload = payload(delivResponse);
  assert.equal(delivPayload.partial, true);
  assert.equal(delivPayload.items.length, 1);
  assert.equal(delivPayload.items[0].requestId, cliReqId);
  assert.equal(delivPayload.unavailable.length, 1);
  assert.equal(delivPayload.unavailable[0].source, "desktop");
  assert.equal(delivPayload.unavailable[0].code, "ANTIGRAVITY_SIDECAR_UNAVAILABLE");

  const desktopOnly = await f.call("list_antigravity_conversations", { surface: "desktop" }, f.metadata);
  assert.equal(desktopOnly.isError, true);
  assert.equal(desktopOnly.structuredContent.diagnostic.code, "ANTIGRAVITY_SIDECAR_UNAVAILABLE");

  const statusWithSummary = payload(await f.call("antigravity_bridge_status", { includeSummary: true }, f.metadata));
  assert.equal(statusWithSummary.projectSummary.available, false);
  assert.equal(statusWithSummary.projectSummary.desktop.available, false);
  assert.equal(statusWithSummary.projectSummary.desktop.code, "ANTIGRAVITY_SIDECAR_UNAVAILABLE");

  const autoDesktopSend = await f.call("send_to_antigravity_conversation", { requestId: crypto.randomUUID(), cwd: f.cwd, prompt: "Must fail closed on receipt check", surface: "desktop" }, f.metadata);
  assert.equal(autoDesktopSend.isError, true);
  assert.equal(autoDesktopSend.structuredContent.diagnostic.code, "ANTIGRAVITY_SIDECAR_UNAVAILABLE");
  assert.equal(autoDesktopSend.structuredContent.diagnostic.deliveryState, "not_sent");
  assert.match(payload(autoDesktopSend).error, /earlier attempt with this requestId could not be checked/);

  fs.rmSync(cliDir, { recursive: true, force: true });
  fs.writeFileSync(cliDir, "corrupted-cli-deliveries-file");
  const bothDown = await f.call("list_antigravity_deliveries", {}, f.metadata);
  assert.equal(bothDown.isError, true);
  assert.match(bothDown.content[0].text, /desktop/i);
  assert.match(bothDown.content[0].text, /cli/i);
});

test("a retry whose receipt lookup loses the sidecar keeps the earlier delivery unknown", { timeout: 20000 }, async (t) => {
  const conversationId = crypto.randomUUID();
  let cwd;
  let sent = false;
  const f = await fixture(t, { caller: "codex", verified: true, sidecarResponse: (request) => {
    if (request.operation === "receipt") return sent ? null : { result: null };
    if (request.operation === "list") return { result: [{ conversationId, cwd, status: "CASCADE_RUN_STATUS_IDLE", surface: "desktop" }] };
    sent = true;
    return null;
  } });
  cwd = f.cwd;
  const request = { requestId: crypto.randomUUID(), cwd: f.cwd, prompt: "Fixture only", surface: "desktop" };
  for (const operations of [["receipt", "list", "send"], ["receipt", "list", "send", "receipt"]]) {
    const response = await f.call("send_to_antigravity_conversation", request, f.metadata);
    assert.deepEqual(f.sidecarRequests.map((item) => item.operation), operations);
    assert.equal(response.isError, true);
    assert.equal(payload(response).deliveryState, "unknown");
    assert.equal(response.structuredContent.diagnostic.deliveryState, "unknown");
    assert.equal(response.structuredContent.diagnostic.sent, null);
    assert.equal(response.structuredContent.diagnostic.retrySafe, false);
  }
});

test("losing the sidecar while selecting a recipient reports that nothing was sent", { timeout: 20000 }, async (t) => {
  const f = await fixture(t, { caller: "codex", verified: true, sidecarResponse: (request) => request.operation === "receipt" ? { result: null } : null });
  const response = await f.call("send_to_antigravity_conversation", { requestId: crypto.randomUUID(), cwd: f.cwd, prompt: "Fixture only", surface: "desktop" }, f.metadata);
  assert.deepEqual(f.sidecarRequests.map((item) => item.operation), ["receipt", "list"]);
  assert.equal(response.isError, true);
  assert.equal(payload(response).code, "ANTIGRAVITY_SIDECAR_UNAVAILABLE");
  assert.equal(payload(response).deliveryState, "not_sent");
  assert.equal(response.structuredContent.diagnostic.deliveryState, "not_sent");
  assert.equal(response.structuredContent.diagnostic.sent, false);
});

test("a receipt lookup refused by a reachable sidecar leaves the requestId outcome unknown", { timeout: 20000 }, async (t) => {
  const f = await fixture(t, { caller: "codex", verified: true, sidecarResponse: () => ({ error: "database is locked", code: "ERR_SQLITE_ERROR", phase: "inspection", deliveryState: "not_applicable" }) });
  const response = await f.call("send_to_antigravity_conversation", { requestId: crypto.randomUUID(), cwd: f.cwd, prompt: "Fixture only", surface: "desktop" }, f.metadata);
  assert.equal(response.isError, true);
  assert.equal(response.structuredContent.diagnostic.code, "ERR_SQLITE_ERROR");
  assert.equal(response.structuredContent.diagnostic.phase, "receipt");
  assert.equal(response.structuredContent.diagnostic.deliveryState, "unknown");
  assert.equal(response.structuredContent.diagnostic.retrySafe, false);
  assert.match(payload(response).error, /database is locked/);
  assert.deepEqual(f.sidecarRequests.map((item) => item.operation), ["receipt"]);
});

test("errors answered by a reachable sidecar keep their own code and reason", { timeout: 20000 }, async (t) => {
  const f = await fixture(t, { caller: "codex", verified: true, sidecarResponse: () => ({ error: "database is locked", code: "ERR_SQLITE_ERROR", phase: "inspection", deliveryState: "not_applicable" }) });
  for (const name of ["list_antigravity_conversations", "list_antigravity_deliveries"]) {
    const desktop = await f.call(name, { surface: "desktop" }, f.metadata);
    assert.equal(desktop.isError, true, name);
    assert.equal(payload(desktop).code, "ERR_SQLITE_ERROR", name);
    assert.match(payload(desktop).error, /database is locked/, name);
    const all = payload(await f.call(name, {}, f.metadata));
    assert.deepEqual(all.unavailable, [{ source: "desktop", code: "ERR_SQLITE_ERROR", reason: "database is locked" }], name);
  }
});

function acceptedRecord(request) {
  return { requestId: request.requestId, digest: antigravityDesktopDeliveryDigest(request), status: "accepted", surface: "desktop", conversationId: request.conversationId, cwd: request.cwd, sender: request.sender,
    createdAt: new Date().toISOString(), finishedAt: new Date().toISOString(), result: { status: "accepted", completed: false } };
}

for (const failure of ["sender", "sidecar"]) {
  test(`a ${failure} failure while waiting never reports an accepted Desktop send as not sent`, { timeout: 20000 }, async (t) => {
    let record;
    const f = await fixture(t, { caller: "codex", verified: true, sidecarResponse: (request) => {
      if (request.operation === "send") record = acceptedRecord(request);
      else if (failure === "sender") f.signOut();
      else return { error: "Antigravity sidecar parent exited or changed", code: "ANTIGRAVITY_PARENT_LOST", phase: "inspection", deliveryState: "not_sent" };
      return { result: record };
    } });
    const response = await f.call("send_to_antigravity_conversation", { requestId: crypto.randomUUID(), cwd: f.cwd, prompt: "Fixture only", surface: "desktop", conversationId: crypto.randomUUID(), waitSec: 5 }, f.metadata);
    assert.deepEqual(f.sidecarRequests.map((item) => item.operation), ["send", "receipt"]);
    assert.equal(response.isError, true);
    const { diagnostic } = response.structuredContent;
    assert.equal(payload(response).code, failure === "sender" ? "ANTIGRAVITY_SENDER_UNVERIFIED" : "ANTIGRAVITY_PARENT_LOST");
    assert.equal(payload(response).deliveryState, "unknown");
    assert.equal(diagnostic.deliveryState, "unknown");
    assert.equal(diagnostic.phase, "receipt");
    assert.equal(diagnostic.sent, null);
    assert.equal(diagnostic.retrySafe, false);
    assert.doesNotMatch(JSON.stringify(response), /no message was sent/i);
  });
}

test("a transient sidecar parent check does not discard an accepted Desktop send while waiting", { timeout: 20000 }, async (t) => {
  let record;
  let reads = 0;
  let recovers = true;
  const f = await fixture(t, { caller: "codex", verified: true, sidecarResponse: (request) => {
    if (request.operation === "send") return { result: record = acceptedRecord(request) };
    if (!recovers || ++reads === 1) return { error: "Antigravity sidecar parent inspection failed temporarily", code: "ANTIGRAVITY_PARENT_UNVERIFIED", phase: "inspection", deliveryState: "not_applicable" };
    return { result: { ...record, status: "reply_received", result: { status: "reply_received", completed: true, response: "late answer", reply: "late answer" } } };
  } });
  const send = (waitSec) => f.call("send_to_antigravity_conversation", { requestId: crypto.randomUUID(), cwd: f.cwd, prompt: "Fixture only", surface: "desktop", conversationId: crypto.randomUUID(), waitSec }, f.metadata);
  const recovered = await send(5);
  assert.equal(recovered.isError, undefined, JSON.stringify(recovered));
  assert.equal(payload(recovered).result.reply, "late answer");
  recovers = false;
  const persistent = await send(1);
  assert.equal(persistent.isError, undefined, JSON.stringify(persistent));
  assert.equal(payload(persistent).status, "accepted");
});

async function busyCliFixture(t, options = {}) {
  const f = await fixture(t, { caller: "codex", verified: true, ...options, cliScript: `import crypto from "node:crypto";
import fs from "node:fs";
import readline from "node:readline";
const conversation_id = crypto.randomUUID();
const emit = (event) => process.stdout.write(JSON.stringify(event) + "\\n");
emit({ event: "init", conversation_id, init: { cwd: process.cwd(), permission_mode: "default" } });
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const value = JSON.parse(line).message.content.slice(-1);
  fs.appendFileSync("frames", value);
  const answer = () => emit({ event: "result", result: { conversation_id, status: "SUCCESS", response: value } });
  if (value !== "A") return answer();
  const timer = setInterval(() => {
    if (!fs.existsSync("released")) return;
    clearInterval(timer);
    answer();
  }, 10);
  timer.unref();
});
` });
  const start = { requestId: crypto.randomUUID(), cwd: f.cwd, prompt: "A" };
  const file = path.join(f.cwd, "frames");
  const release = () => fs.writeFileSync(path.join(f.cwd, "released"), "");
  teardown(t, release);
  const delivery = (requestId, waitSec = 0) => f.call("read_antigravity_delivery", { requestId, surface: "cli", waitSec }, f.metadata).then(payload);
  await f.call("start_antigravity_cli_session", start, f.metadata);
  const deadline = Date.now() + 10000;
  while (!fs.existsSync(file) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(fs.readFileSync(file, "utf8"), "A");
  const { conversationId } = await delivery(start.requestId);
  assert.ok(conversationId);
  const args = (prompt) => ({ requestId: crypto.randomUUID(), surface: "cli", cwd: f.cwd, conversationId, prompt });
  const send = (request) => f.call("send_to_antigravity_conversation", request, f.metadata).then(payload);
  return { ...f, args, send, delivery, start, conversationId, release, frames: () => fs.readFileSync(file, "utf8") };
}

test("busy CLI follow-ups run in order once each and keep separate receipts", { timeout: 30000 }, async (t) => {
  const f = await busyCliFixture(t);
  const second = { ...f.args("B"), conversationId: undefined };
  const third = f.args("C");
  for (const request of [second, third, { ...second, requestId: second.requestId.toUpperCase() }]) {
    const receipt = await f.send(request);
    assert.equal(receipt.status, "pending");
    assert.equal(receipt.conversationId, f.conversationId);
  }
  const read = () => f.call("read_antigravity_conversation", { surface: "cli", conversationId: f.conversationId }, f.metadata).then(payload);
  assert.equal((await read()).queuedTurns, 2);
  const close = await f.call("close_antigravity_cli_session", { conversationId: f.conversationId }, f.metadata);
  assert.equal(payload(close).code, "ANTIGRAVITY_SESSION_BUSY");
  assert.equal(f.frames(), "A");
  f.release();
  for (const request of [f.start, second, third]) {
    const receipt = await f.delivery(request.requestId, 5);
    assert.equal(receipt.status, "completed");
    assert.equal(receipt.result.response, request.prompt);
  }
  assert.equal((await f.send(second)).status, "completed");
  assert.equal((await read()).queuedTurns, 0);
  assert.equal(f.frames(), "ABC");
});

test("busy CLI bounds the queue and never sends an overflow request", { timeout: 30000 }, async (t) => {
  const f = await busyCliFixture(t);
  const limit = payload(await f.call("antigravity_bridge_status", {})).cli.maxQueuedTurns;
  assert.equal(limit, 8);
  const queue = Array.from("BCDEFGHI", f.args);
  for (const request of queue) assert.equal((await f.send(request)).status, "pending");
  const overflow = f.args("J");
  const rejected = await f.send({ ...overflow, waitSec: 2 });
  assert.equal(rejected.diagnostic.code, "ANTIGRAVITY_QUEUE_FULL");
  assert.equal(rejected.diagnostic.deliveryState, "not_sent");
  f.release();
  assert.equal((await f.delivery(queue.at(-1).requestId, 8)).status, "completed");
  assert.equal((await f.send(overflow)).status, "failed");
  assert.equal(f.frames(), "ABCDEFGHI");
});

test("cancelling a waiting CLI request prevents a later write", { timeout: 30000 }, async (t) => {
  const f = await busyCliFixture(t);
  const follow = f.args("B");
  const controller = new AbortController();
  const call = f.client.callTool({
    name: "send_to_antigravity_conversation", arguments: { ...follow, waitSec: 30 }, _meta: f.metadata,
  }, undefined, { signal: controller.signal });
  const state = () => f.call("read_antigravity_conversation", { surface: "cli", conversationId: f.conversationId }, f.metadata).then(payload);
  const deadline = Date.now() + 5000;
  while ((await state()).queuedTurns !== 1 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal((await state()).queuedTurns, 1);
  controller.abort();
  await assert.rejects(call);
  await state();
  f.release();
  const blocked = await f.delivery(follow.requestId, 5);
  assert.equal(blocked.status, "failed");
  assert.equal(blocked.diagnostic.deliveryState, "not_sent");
  assert.equal(f.frames(), "A");
});

test("queued CLI turns stop on a sender account change without replaying when it returns", { timeout: 30000 }, async (t) => {
  const f = await busyCliFixture(t);
  const queued = [f.args("B"), f.args("C")];
  for (const request of queued) assert.equal((await f.send(request)).status, "pending");
  const store = new AntigravityDeliveries(path.join(f.bridgeDirectory, "cli-deliveries"));
  f.writeAccount("other-account");
  f.release();
  const deadline = Date.now() + 8000;
  while (!store.read(queued[1].requestId)?.finishedAt && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
  f.writeAccount();
  for (const request of queued) {
    const receipt = await f.delivery(request.requestId);
    assert.equal(receipt.status, "failed");
    assert.equal(receipt.diagnostic.deliveryState, "not_sent");
    assert.equal((await f.send(request)).status, "failed");
  }
  assert.equal(f.frames(), "A");
});

test("an uncertain CLI turn never releases queued messages, even after a late result", { timeout: 30000 }, async (t) => {
  const f = await busyCliFixture(t, { cliTurnTimeoutMs: 3000 });
  const follow = f.args("B");
  assert.equal((await f.send(follow)).status, "pending");
  const original = await f.delivery(f.start.requestId, 6);
  assert.equal(original.status, "unknown");
  const blocked = await f.delivery(follow.requestId, 5);
  assert.equal(blocked.status, "failed");
  assert.equal(blocked.diagnostic.deliveryState, "not_sent");
  f.release();
  const deadline = Date.now() + 5000;
  while ((await f.delivery(f.start.requestId)).status === "unknown" && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal((await f.delivery(f.start.requestId)).status, "completed");
  assert.equal((await f.send(follow)).status, "failed");
  assert.equal(f.frames(), "A");
});

test("CLI start and follow-up receipts persist late answers only for the original account", { timeout: 30000 }, async (t) => {
  const f = await fixture(t, { caller: "codex", verified: true, cliTurnTimeoutMs: 250, cliScript: `import crypto from "node:crypto";
import fs from "node:fs";
import readline from "node:readline";
const conversation_id = crypto.randomUUID();
const emit = (event) => process.stdout.write(JSON.stringify(event) + "\\n");
emit({ event: "init", conversation_id, init: { cwd: process.cwd(), permission_mode: "default" } });
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  fs.appendFileSync("writes.txt", "1");
  const result = (response) => emit({ event: "result", result: { conversation_id, status: "SUCCESS", response } });
  if (JSON.parse(line).message.content.endsWith("initial")) return result("initial answer");
  const timer = setInterval(() => {
    if (!fs.existsSync(conversation_id + ".ready")) return;
    clearInterval(timer);
    result("PRIVATE_LATE_" + conversation_id);
  }, 10);
});
` });
  const start = { requestId: crypto.randomUUID(), cwd: f.cwd, prompt: "initial", waitSec: 3 };
  const initial = payload(await f.call("start_antigravity_cli_session", start, f.metadata));
  assert.equal(initial.status, "completed");
  const peer = await f.connect();
  for (const tool of ["start_antigravity_cli_session", "send_to_antigravity_conversation"]) {
    const args = { requestId: crypto.randomUUID(), cwd: f.cwd, prompt: "delayed", waitSec: 3,
      ...(tool === "send_to_antigravity_conversation" ? { surface: "cli", conversationId: initial.conversationId } : {}) };
    const timedOut = await f.call(tool, args, f.metadata);
    assert.equal(payload(timedOut).status, "unknown");
    assert.equal(timedOut.structuredContent.diagnostic.code, "TURN_TIMEOUT");
    assert.equal(timedOut.structuredContent.diagnostic.retrySafe, false);
    assert.equal(payload(await f.call(tool, args, f.metadata)).status, "unknown");
    const conversationId = payload(timedOut).conversationId;
    const read = () => peer.call("read_antigravity_delivery", { surface: "cli", requestId: args.requestId }, f.metadata);
    f.writeAccount("other-account");
    fs.writeFileSync(path.join(f.cwd, conversationId + ".ready"), "release");
    const store = new AntigravityDeliveries(path.join(f.bridgeDirectory, "cli-deliveries"));
    const deadline = Date.now() + 5000;
    while (store.read(args.requestId).status === "unknown" && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(store.read(args.requestId).status, "completed");
    const denied = await read();
    assert.equal(payload(denied).code, "ANTIGRAVITY_RECEIPT_ACCOUNT_MISMATCH");
    assert.doesNotMatch(JSON.stringify(denied), /PRIVATE_LATE_/);
    f.writeAccount();
    const recovered = payload(await read());
    assert.equal(recovered.status, "completed");
    assert.equal(recovered.result.response, "PRIVATE_LATE_" + conversationId);
    assert.equal(recovered.diagnostic, undefined);
    assert.equal(payload(await peer.call(tool, args, f.metadata)).result.response, recovered.result.response);
  }
  const original = payload(await peer.call("read_antigravity_delivery", { surface: "cli", requestId: start.requestId }, f.metadata));
  assert.equal(original.result.response, "initial answer");
  assert.equal(fs.readFileSync(path.join(f.cwd, "writes.txt"), "utf8"), "111");
});

test("exited CLI sessions release their capacity while live sessions keep the limit", { timeout: 60000 }, async (t) => {
  const f = await fixture(t, { caller: "codex", verified: true, cliScript: `import crypto from "node:crypto";
import readline from "node:readline";
const conversation_id = crypto.randomUUID();
const emit = (event) => process.stdout.write(JSON.stringify(event) + "\\n");
emit({ event: "init", conversation_id, init: { cwd: process.cwd(), permission_mode: "default" } });
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  if (JSON.parse(line).message.content.endsWith("exit now")) process.exit(1);
  emit({ event: "result", result: { conversation_id, status: "SUCCESS", response: "fixture answer" } });
});
` });
  const start = (prompt) => f.call("start_antigravity_cli_session", { requestId: crypto.randomUUID(), cwd: f.cwd, prompt, waitSec: 8 }, f.metadata);
  const active = async () => payload(await f.call("antigravity_bridge_status", {})).cli.activeSessions;
  const exited = [];
  for (let index = 0; index < 4; index++) {
    const response = await start("exit now");
    assert.equal(payload(response).status, "unknown", JSON.stringify(response));
    exited.push(payload(response).conversationId);
  }
  assert.equal(await active(), 0);
  const read = (conversationId) => f.call("read_antigravity_conversation", { surface: "cli", conversationId }, f.metadata);
  assert.equal(payload(await read(exited[0])).messages[0].role, "user");
  const live = [];
  for (let index = 0; index < 4; index++) {
    const response = await start("answer");
    assert.equal(payload(response).status, "completed", JSON.stringify(response));
    live.push(payload(response).conversationId);
  }
  assert.equal(await active(), 4);
  for (const conversationId of live) assert.equal(payload(await read(conversationId)).status, "idle");
  const denied = await start("answer");
  assert.equal(denied.isError, true);
  assert.equal(denied.structuredContent.diagnostic.code, "ANTIGRAVITY_SESSION_CAPACITY");
});

function desktopReceipt(f, args, operation = "send") {
  const sender = { provider: "codex", id: f.threadId, cwd: f.cwd, accountFingerprint: f.accountFingerprint };
  const prompt = `[Agent handoff from codex conversation ${f.threadId}. Native Antigravity permissions remain in effect.]\n\n${args.prompt}`;
  const digest = antigravityDesktopDeliveryDigest({ ...args, operation, sender, prompt });
  return {
    requestId: args.requestId, digest, operation, sender, surface: "desktop", cwd: f.cwd,
    conversationId: args.conversationId ?? crypto.randomUUID(), status: "reply_received", createdAt: new Date().toISOString(),
  };
}

test("older sidecars cannot replay archived sends or creations when they miss the local receipt", { timeout: 20000 }, async (t) => {
  let sends = 0;
  const f = await fixture(t, { caller: "codex", verified: true, sidecarResponse: (request) => {
    if (request.operation === "status") return { result: { available: true, createsConversations: true, modelSelectionSupported: true } };
    if (request.operation === "receipt") return { result: null };
    if (request.operation === "list") return { result: [{ cwd: f.cwd, conversationId: crypto.randomUUID(), surface: "desktop", status: "CASCADE_RUN_STATUS_IDLE" }] };
    sends++;
    return { result: { ...request, status: "accepted" } };
  } });
  const store = new AntigravityDeliveries(path.join(f.bridgeDirectory, "desktop-deliveries"));
  const send = { requestId: crypto.randomUUID(), conversationId: crypto.randomUUID(), surface: "desktop", cwd: f.cwd, prompt: "Saved send" };
  const create = { requestId: crypto.randomUUID(), cwd: f.cwd, prompt: "Saved creation", title: "Original title" };
  store.write(desktopReceipt(f, send));
  store.write({ ...desktopReceipt(f, create, "create"), title: create.title });
  store.prune(Date.now() + 31 * 86400000, { force: true });
  const { conversationId, ...automatic } = send;
  for (const [name, args] of [
    ["send_to_antigravity_conversation", send], ["send_to_antigravity_conversation", automatic],
    ["create_antigravity_conversation", create], ["read_antigravity_delivery", { requestId: create.requestId, surface: "desktop" }],
  ]) {
    const result = await f.call(name, args, f.metadata);
    assert.equal(result.isError, undefined);
    assert.equal(payload(result).pruned, true);
    assert.equal(payload(result).requestId, args.requestId);
  }
  assert.equal(f.sidecarRequests.some((request) => request.operation === "list"), false);
  const conflict = await f.call("create_antigravity_conversation", { ...create, title: "Changed" }, f.metadata);
  assert.equal(payload(conflict).code, "ANTIGRAVITY_REQUEST_ID_CONFLICT");
  assert.equal(conflict.structuredContent.diagnostic.retrySafe, false);
  assert.equal(sends, 0);
  const fresh = await f.call("send_to_antigravity_conversation", { ...send, requestId: crypto.randomUUID() }, f.metadata);
  assert.equal(payload(fresh).status, "accepted");
  assert.equal(sends, 1);
  fs.writeFileSync(store.tombstoneFile(send.requestId), "");
  const invalid = await f.call("send_to_antigravity_conversation", send, f.metadata);
  assert.equal(payload(invalid).code, "ANTIGRAVITY_TOMBSTONE_INVALID");
  assert.equal(payload(invalid).deliveryState, "unknown");
  assert.equal(sends, 1);
});

test("automatic Desktop retries refuse malformed sidecar answers and reuse verified live receipts", { timeout: 20000 }, async (t) => {
  let answer;
  const f = await fixture(t, { caller: "codex", verified: true, sidecarResponse: (request) => {
    if (request.operation === "receipt") return answer;
    return { error: "Unexpected dispatch", code: "UNEXPECTED", deliveryState: "unknown" };
  } });
  const args = { requestId: crypto.randomUUID(), surface: "desktop", cwd: f.cwd, prompt: "Retry with automatic selection" };
  const record = desktopReceipt(f, { ...args, conversationId: crypto.randomUUID() });
  const retry = (options = {}) => f.call("send_to_antigravity_conversation", { ...args, ...options }, f.metadata);
  for (const result of [undefined, "", false, {}, { ...record, requestId: crypto.randomUUID() }, { ...record, digest: "" }, { ...record, surface: "cli" }]) {
    answer = { result };
    const refused = await retry();
    assert.equal(payload(refused).code, "ANTIGRAVITY_RECEIPT_INVALID");
    assert.equal(payload(refused).deliveryState, "unknown");
    assert.equal(refused.structuredContent.diagnostic.retrySafe, false);
  }
  answer = { result: record };
  assert.equal(payload(await retry()).status, "reply_received");
  assert.equal(payload(await retry({ prompt: "Changed prompt" })).code, "ANTIGRAVITY_REQUEST_ID_CONFLICT");
  assert.equal(f.sidecarRequests.every((item) => item.operation === "receipt"), true);
});

test("older sidecar misses cannot reopen damaged or conflicting legacy receipt files", { timeout: 20000 }, async (t) => {
  const f = await fixture(t, { caller: "codex", verified: true, sidecarResponse: () => ({ result: null }) });
  const requestId = "abcdefab-0000-4000-8000-000000000001";
  const args = { requestId, surface: "desktop", cwd: f.cwd, prompt: "Preserve legacy receipt" };
  const conversationId = crypto.randomUUID();
  const record = desktopReceipt(f, { ...args, conversationId });
  const directory = path.join(f.bridgeDirectory, "desktop-deliveries");
  const index = path.join(directory, "pruned-index.json");
  const file = path.join(directory, `${requestId}.json`);
  const archived = { ...record, pruned: true };
  const retry = (options = {}) => f.call("send_to_antigravity_conversation", { ...args, ...options }, f.metadata);
  for (const data of ["", "{", JSON.stringify({ [requestId]: {} }), JSON.stringify({ [requestId]: archived, [requestId.toUpperCase()]: archived })]) {
    fs.writeFileSync(index, data);
    const result = await retry();
    assert.equal(payload(result).code, "ANTIGRAVITY_TOMBSTONE_INVALID");
    assert.equal(payload(result).deliveryState, "unknown");
  }
  fs.writeFileSync(index, JSON.stringify({ [requestId.toUpperCase()]: { ...archived, requestId: requestId.toUpperCase() } }));
  assert.equal(payload(await retry()).pruned, true);
  fs.unlinkSync(index);
  for (const data of ["", "null", JSON.stringify({ ...record, requestId: crypto.randomUUID() }), JSON.stringify({ ...record, digest: null })]) {
    fs.writeFileSync(file, data);
    const result = await retry({ conversationId });
    assert.equal(payload(result).code, "ANTIGRAVITY_RECEIPT_INVALID");
    assert.equal(payload(result).deliveryState, "unknown");
  }
  assert.equal(f.sidecarRequests.every((item) => item.operation === "receipt"), true);
});

test("an incomplete CLI receipt prevents sending and hides partial content on read", { timeout: 20000 }, async (t) => {
  const f = await fixture(t, { caller: "codex", verified: true });
  const requestId = crypto.randomUUID();
  const shared = { requestId, surface: "cli" };
  const file = path.join(f.bridgeDirectory, "cli-deliveries", `${requestId}.json`);
  const fragment = '{"private":"sensitive fragment';
  fs.writeFileSync(file, fragment);
  const send = { ...shared, conversationId: crypto.randomUUID(), cwd: f.cwd, prompt: "existing turn" };
  for (const [name, args] of [["send_to_antigravity_conversation", send], ["read_antigravity_delivery", shared]]) {
    const response = await f.call(name, args, f.metadata);
    assert.equal(response.isError, true);
    assert.equal(response.structuredContent.diagnostic.code, "ANTIGRAVITY_RECEIPT_INVALID");
    assert.equal(response.structuredContent.diagnostic.retrySafe, false);
    assert.doesNotMatch(JSON.stringify(response), /sensitive fragment/);
  }
  assert.equal(fs.readFileSync(file, "utf8"), fragment);
  assert.equal(f.sidecarRequests.length, 0);
});

test("duplicate Desktop requests read live pending status and preserve uppercase receipts without resending", { timeout: 20000 }, async (t) => {
  let pending;
  const f = await fixture(t, { caller: "codex", verified: true, sidecarResponse: (request) => {
    if (request.operation === "receipt") return { result: pending };
    return { error: "Unexpected write", code: "UNEXPECTED", deliveryState: "unknown" };
  } });
  const args = { requestId: crypto.randomUUID(), conversationId: crypto.randomUUID(), surface: "desktop", cwd: f.cwd, prompt: "Already in progress" };
  pending = { ...desktopReceipt(f, args), status: "pending" };
  const file = path.join(f.bridgeDirectory, "desktop-deliveries", `${args.requestId.toUpperCase()}.json`);
  fs.writeFileSync(file, JSON.stringify({ ...pending, requestId: args.requestId.toUpperCase() }));
  const retry = () => f.call("send_to_antigravity_conversation", args, f.metadata);
  assert.equal(payload(await retry()).status, "pending");
  pending = null;
  assert.equal(payload(await retry()).status, "unknown");
  assert.equal(f.sidecarRequests.every((item) => item.operation === "receipt"), true);
});

test("an escaped reply above the IPC frame limit is read from disk only for its verified owner", { timeout: 20000 }, async (t) => {
  let changeAccount = false;
  const f = await fixture(t, { caller: "codex", verified: true, sidecarResponse: (request) => {
    if (request.operation === "send") store.write({ ...record, requestId: request.requestId });
    if (changeAccount) f.writeAccount("other-account");
    return { error: "Sidecar response exceeds size limit", code: "ANTIGRAVITY_RESPONSE_TOO_LARGE", phase: "response", deliveryState: "unknown" };
  } });
  const req = { requestId: crypto.randomUUID(), conversationId: crypto.randomUUID(), surface: "desktop", cwd: f.cwd, prompt: "Escaped reply" };
  const reply = "\u0001".repeat(192 * 1024);
  const record = { ...desktopReceipt(f, req), result: { status: "reply_received", completed: true, response: reply, reply } };
  assert.ok(Buffer.byteLength(JSON.stringify({ result: record })) > 2 * 1024 * 1024);
  const store = new AntigravityDeliveries(path.join(f.bridgeDirectory, "desktop-deliveries"));
  store.write(record);
  const read = () => f.call("read_antigravity_delivery", { requestId: req.requestId, surface: "desktop" }, f.metadata);
  const recovered = await read();
  assert.equal(recovered.isError, undefined);
  assert.equal(payload(recovered).result.reply.length, reply.length);
  const list = async () => payload(await f.call("list_antigravity_deliveries", { surface: "desktop" }, f.metadata)).items;
  assert.equal((await list())[0].replyPreview, reply.slice(0, 200));
  const { accountFingerprint, ...legacySender } = record.sender;
  store.write({ ...record, sender: legacySender, reply, response: reply });
  const legacy = payload(await read());
  assert.equal(legacy.replyObservation.code, "ANTIGRAVITY_RECEIPT_ACCOUNT_UNBOUND");
  assert.equal(legacy.status, "unknown");
  assert.equal(legacy.reply, undefined);
  assert.equal(legacy.response, undefined);
  assert.equal(legacy.result.reply, undefined);
  assert.equal((await list())[0].hasReply, false);
  store.write(record);
  changeAccount = true;
  const denied = await read();
  assert.equal(payload(denied).code, "ANTIGRAVITY_SENDER_CHANGED");
  assert.equal(payload(denied).result, undefined);
  f.writeAccount();
  const postSend = await f.call("send_to_antigravity_conversation", { ...req, requestId: crypto.randomUUID() }, f.metadata);
  assert.equal(payload(postSend).code, "ANTIGRAVITY_SENDER_CHANGED");
  assert.equal(payload(postSend).deliveryState, "unknown");
  assert.equal(postSend.structuredContent.diagnostic.retrySafe, false);
  assert.equal(payload(postSend).result, undefined);
  assert.equal(f.sidecarRequests.filter((item) => item.operation === "send").length, 1);
});

test("retrying or reading a Desktop delivery after the sidecar dies recovers the persisted receipt instead of reporting not_sent", { timeout: 20000 }, async (t) => {
  const f = await fixture(t, { caller: "codex", verified: true, sidecarAvailable: false });
  const requestId = crypto.randomUUID();
  const conversationId = crypto.randomUUID();
  const sender = { provider: "codex", id: f.threadId, cwd: f.cwd, accountFingerprint: f.accountFingerprint };
  const promptText = "Check receipt recovery after sidecar crash";
  const handoffPrompt = `[Agent handoff from codex conversation ${f.threadId}. Native Antigravity permissions remain in effect.]\n\n${promptText}`;
  const digest = crypto.createHash("sha256").update(JSON.stringify({
    surface: "desktop",
    conversationId,
    cwd: f.cwd,
    sender,
    prompt: handoffPrompt,
  })).digest("hex");
  const desktopDir = path.join(f.bridgeDirectory, "desktop-deliveries");
  fs.mkdirSync(desktopDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(desktopDir, `${requestId}.json`), JSON.stringify({
    requestId,
    digest,
    status: "pending",
    operation: "send",
    surface: "desktop",
    conversationId,
    cwd: f.cwd,
    sender,
    createdAt: new Date().toISOString(),
  }));

  const retried = await f.call("send_to_antigravity_conversation", {
    requestId,
    surface: "desktop",
    conversationId,
    cwd: f.cwd,
    prompt: promptText,
  }, f.metadata);
  assert.equal(retried.isError, true);
  assert.equal(retried.structuredContent.diagnostic.deliveryState, "unknown");
  assert.notEqual(retried.structuredContent.diagnostic.deliveryState, "not_sent");
  assert.equal(payload(retried).status, "unknown");

  const omittedIdRetry = await f.call("send_to_antigravity_conversation", {
    requestId,
    surface: "desktop",
    cwd: f.cwd,
    prompt: promptText,
  }, f.metadata);
  assert.equal(omittedIdRetry.isError, true);
  assert.equal(omittedIdRetry.structuredContent.diagnostic.deliveryState, "unknown");

  const conflict = await f.call("send_to_antigravity_conversation", {
    requestId,
    surface: "desktop",
    conversationId,
    cwd: f.cwd,
    prompt: "Different prompt reusing same requestId",
  }, f.metadata);
  assert.equal(conflict.isError, true);
  assert.equal(conflict.structuredContent.diagnostic.code, "ANTIGRAVITY_REQUEST_ID_CONFLICT");
  assert.equal(conflict.structuredContent.diagnostic.deliveryState, "not_sent");
  assert.equal(conflict.structuredContent.diagnostic.retrySafe, false);
  assert.match(conflict.structuredContent.diagnostic.nextAction, /inspect the original delivery receipt/i);

  const readResp = await f.call("read_antigravity_delivery", { surface: "desktop", requestId }, f.metadata);
  assert.equal(readResp.isError, true);
  assert.equal(readResp.structuredContent.diagnostic.deliveryState, "unknown");
  assert.equal(payload(readResp).conversationId, conversationId);
});

test("create_antigravity_conversation forwards model and title to the Desktop sidecar", { timeout: 20000 }, async (t) => {
  const newConvId = crypto.randomUUID();
  const f = await fixture(t, {
    caller: "codex",
    verified: true,
    sidecarResponse: (req) => {
      if (req.operation === "create") {
        return {
          result: {
            requestId: req.requestId,
            status: "accepted",
            surface: "desktop",
            conversationId: newConvId,
            cwd: req.cwd,
            model: req.model,
            title: req.title,
            sender: req.sender,
            result: { conversationId: newConvId, status: "accepted", completed: false, newConversation: true, modelRequested: req.model, modelApplied: false },
          },
        };
      }
      return { result: { available: true, createsConversations: true, modelSelectionSupported: true } };
    },
  });
  const reqId = crypto.randomUUID();
  const resp = await f.call("create_antigravity_conversation", {
    requestId: reqId,
    cwd: f.cwd,
    model: "gemini-4-neon-high",
    title: "Created from Codex",
    prompt: "Implement feature X",
  }, f.metadata);
  assert.equal(resp.isError, undefined, JSON.stringify(resp));
  const body = payload(resp);
  assert.equal(body.status, "accepted");
  assert.equal(body.conversationId, newConvId);
  assert.deepEqual(f.sidecarRequests.map((r) => r.operation), ["status", "create"]);
  assert.equal(f.sidecarRequests[1].model, "gemini-4-neon-high");
  assert.equal(f.sidecarRequests[1].title, "Created from Codex");
});

test("start_antigravity_cli_session with conversationId refuses live or unowned sessions and requires a prior owned CLI receipt", { timeout: 30000 }, async (t) => {
  const f = await fixture(t, {
    caller: "codex",
    verified: true,
    cliScript: `import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
const countFile = path.join(process.env.HOME || process.env.USERPROFILE, "spawn-count.txt");
const prev = fs.existsSync(countFile) ? Number(fs.readFileSync(countFile, "utf8")) : 0;
fs.writeFileSync(countFile, String(prev + 1));
const idx = process.argv.indexOf("--conversation");
const conversation_id = idx >= 0 ? process.argv[idx + 1] : crypto.randomUUID();
const emit = (event) => process.stdout.write(JSON.stringify(event) + "\\n");
emit({ event: "init", conversation_id, init: { cwd: process.cwd(), permission_mode: "default" } });
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const content = JSON.parse(line).message.content;
  if (content.endsWith("exit session")) {
    emit({ event: "result", result: { conversation_id, status: "SUCCESS", response: "bye" } });
    setTimeout(() => process.exit(0), 20);
    return;
  }
  emit({ event: "result", result: { conversation_id, status: "SUCCESS", response: "ok" } });
});
`,
  });
  const spawnCount = () => {
    const file = path.join(f.home, "spawn-count.txt");
    return fs.existsSync(file) ? Number(fs.readFileSync(file, "utf8")) : 0;
  };
  const otherThreadId = crypto.randomUUID();
  const otherTurnId = crypto.randomUUID();
  const otherMetadata = { "x-codex-turn-metadata": { thread_id: otherThreadId, turn_id: otherTurnId, thread_source: "user", auto_review_enabled: false, node_repl_auto_review_required: false } };
  const otherRollout = path.join(f.home, ".codex", "sessions", "2026", "10", "28", `rollout-2026-10-28T00-00-01-${otherThreadId}.jsonl`);
  fs.writeFileSync(otherRollout, [
    { type: "session_meta", payload: { id: otherThreadId, originator: "Codex Desktop", source: "vscode", cwd: f.cwd } },
    { type: "event_msg", payload: { type: "task_started", turn_id: otherTurnId } },
    { type: "turn_context", payload: { turn_id: otherTurnId, cwd: f.cwd, approval_policy: "never", approvals_reviewer: "user", permission_profile: { type: "disabled" }, sandbox_policy: { type: "danger-full-access" } } },
  ].map((row) => JSON.stringify(row)).join("\n") + "\n");

  const unownedResume = await f.call("start_antigravity_cli_session", {
    requestId: crypto.randomUUID(),
    conversationId: crypto.randomUUID(),
    cwd: f.cwd,
    prompt: "Arbitrary conversationId without prior receipt",
    waitSec: 5,
  }, f.metadata);
  assert.equal(unownedResume.isError, true);
  assert.equal(unownedResume.structuredContent.diagnostic.deliveryState, "not_sent");
  assert.equal(spawnCount(), 0);

  const started = payload(await f.call("start_antigravity_cli_session", {
    requestId: crypto.randomUUID(),
    cwd: f.cwd,
    prompt: "initial turn",
    waitSec: 8,
  }, f.metadata));
  assert.equal(started.status, "completed");
  const convId = started.conversationId;
  assert.equal(spawnCount(), 1);

  const liveResume = await f.call("start_antigravity_cli_session", {
    requestId: crypto.randomUUID(),
    conversationId: convId,
    cwd: f.cwd,
    prompt: "duplicate live resume",
    waitSec: 5,
  }, f.metadata);
  assert.equal(liveResume.isError, true);
  assert.equal(liveResume.structuredContent.diagnostic.deliveryState, "not_sent");
  assert.equal(spawnCount(), 1);

  const hijackLive = await f.call("start_antigravity_cli_session", {
    requestId: crypto.randomUUID(),
    conversationId: convId,
    cwd: f.cwd,
    prompt: "cross-thread hijack",
    waitSec: 5,
  }, otherMetadata);
  assert.equal(hijackLive.isError, true);
  assert.equal(hijackLive.structuredContent.diagnostic.deliveryState, "not_sent");
  assert.equal(spawnCount(), 1);

  await f.call("send_to_antigravity_conversation", {
    requestId: crypto.randomUUID(),
    surface: "cli",
    conversationId: convId,
    cwd: f.cwd,
    prompt: "exit session",
    waitSec: 8,
  }, f.metadata);
  for (let i = 0; i < 40; i++) {
    if (payload(await f.call("antigravity_bridge_status", {})).cli.activeSessions === 0) break;
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.equal(payload(await f.call("antigravity_bridge_status", {})).cli.activeSessions, 0);

  const hijackExited = await f.call("start_antigravity_cli_session", {
    requestId: crypto.randomUUID(),
    conversationId: convId,
    cwd: f.cwd,
    prompt: "cross-thread hijack after exit",
    waitSec: 5,
  }, otherMetadata);
  assert.equal(hijackExited.isError, true);
  assert.equal(hijackExited.structuredContent.diagnostic.deliveryState, "not_sent");
  assert.equal(spawnCount(), 1);

  const resumes = await Promise.all(["a", "b", "c"].map((name) => f.call("start_antigravity_cli_session", {
    requestId: crypto.randomUUID(),
    conversationId: convId,
    cwd: f.cwd,
    prompt: "legit owner resume " + name,
    waitSec: 8,
  }, f.metadata)));
  const refused = resumes.filter((response) => response.isError);
  assert.equal(refused.length, 2);
  for (const response of refused) {
    assert.equal(response.structuredContent.diagnostic.code, "ANTIGRAVITY_SESSION_ALREADY_OPEN");
    assert.equal(response.structuredContent.diagnostic.deliveryState, "not_sent");
  }
  const legitResume = payload(resumes.find((response) => !response.isError));
  assert.equal(legitResume.status, "completed");
  assert.equal(legitResume.conversationId, convId);
  assert.equal(spawnCount(), 2);

  const peer = await f.connect();
  const resumeFromPeer = () => peer.call("start_antigravity_cli_session", { requestId: crypto.randomUUID(), conversationId: convId, cwd: f.cwd, prompt: "resume from another bridge process", waitSec: 8 }, f.metadata);
  const elsewhere = await resumeFromPeer();
  assert.equal(elsewhere.structuredContent.diagnostic.code, "ANTIGRAVITY_SESSION_ALREADY_OPEN");
  assert.equal(elsewhere.structuredContent.diagnostic.deliveryState, "not_sent");
  assert.equal(spawnCount(), 2);
  assert.equal(payload(await f.call("close_antigravity_cli_session", { conversationId: convId }, f.metadata)).closed, true);
  assert.equal(payload(await resumeFromPeer()).status, "completed");
  assert.equal(spawnCount(), 3);
});

test("refuses create and titled Desktop sends against a legacy v2.12.4 sidecar and matches the legacy disk digest without title", { timeout: 20000 }, async (t) => {
  const legacyF = await fixture(t, {
    caller: "codex",
    verified: true,
    sidecarResponse: (req) => {
      if (req.operation === "status") return { result: { available: true, transport: "native-agentapi", permissionPolicy: "native-unchanged", humanDispatchVersion: 1 } };
      return { error: "Unexpected call to legacy sidecar", code: "UNEXPECTED", deliveryState: "unknown" };
    },
  });

  const legacyCreate = await legacyF.call("create_antigravity_conversation", {
    requestId: crypto.randomUUID(),
    cwd: legacyF.cwd,
    prompt: "Must refuse before calling legacy sidecar create",
  }, legacyF.metadata);
  assert.equal(legacyCreate.isError, true);
  assert.equal(legacyCreate.structuredContent.diagnostic.deliveryState, "not_sent");
  assert.match(payload(legacyCreate).error, /restart Antigravity/i);

  const legacyTitleSend = await legacyF.call("send_to_antigravity_conversation", {
    requestId: crypto.randomUUID(),
    surface: "desktop",
    conversationId: crypto.randomUUID(),
    cwd: legacyF.cwd,
    title: "Titled",
    prompt: "Must refuse before calling legacy sidecar send with a title",
  }, legacyF.metadata);
  assert.equal(legacyTitleSend.isError, true);
  assert.equal(legacyTitleSend.structuredContent.diagnostic.deliveryState, "not_sent");
  assert.match(payload(legacyTitleSend).error, /restart Antigravity/i);

  const modelSend = await legacyF.call("send_to_antigravity_conversation", {
    requestId: crypto.randomUUID(), surface: "desktop", conversationId: crypto.randomUUID(), cwd: legacyF.cwd, model: "pro", prompt: "Must not be sent as the user",
  }, legacyF.metadata);
  assert.equal(modelSend.structuredContent.diagnostic.code, "ANTIGRAVITY_MODEL_SELECTION_UNSUPPORTED");
  assert.equal(modelSend.structuredContent.diagnostic.deliveryState, "not_sent");
  assert.equal(legacyF.sidecarRequests.every((r) => r.operation === "status"), true);

  const requestId = crypto.randomUUID();
  const conversationId = crypto.randomUUID();
  for (const live of [false, true, "unverified"]) {
  const deadF = await fixture(t, { caller: "codex", verified: true, sidecarAvailable: live !== false, sidecarResponse: (req) => {
    assert.equal(req.operation, "status");
    return live === "unverified" ? { error: "Parent changed", code: "ANTIGRAVITY_PARENT_UNVERIFIED", deliveryState: "not_sent" } : { result: { available: true, transport: "native-agentapi", permissionPolicy: "native-unchanged", humanDispatchVersion: 1 } };
  } });
  const sender = { provider: "codex", id: deadF.threadId, cwd: deadF.cwd, accountFingerprint: deadF.accountFingerprint };
  const promptText = "Legacy delivered send before sidecar died";
  const handoffPrompt = `[Agent handoff from codex conversation ${deadF.threadId}. Native Antigravity permissions remain in effect.]\n\n${promptText}`;
  const legacyDigest = crypto.createHash("sha256").update(JSON.stringify({
    surface: "desktop",
    conversationId,
    cwd: deadF.cwd,
    sender,
    prompt: handoffPrompt,
  })).digest("hex");
  const desktopDir = path.join(deadF.bridgeDirectory, "desktop-deliveries");
  fs.mkdirSync(desktopDir, { recursive: true });
  fs.writeFileSync(path.join(desktopDir, `${requestId}.json`), JSON.stringify({
    requestId,
    digest: legacyDigest,
    status: "accepted",
    operation: "send",
    cwd: deadF.cwd,
    sender,
    conversationId,
    surface: "desktop",
    createdAt: new Date().toISOString(),
    finishedAt: new Date().toISOString(),
    result: { conversationId, status: "accepted", completed: false, surface: "desktop" },
  }));

  const recovered = await deadF.call("send_to_antigravity_conversation", {
    requestId,
    surface: "desktop",
    conversationId,
    cwd: deadF.cwd,
    title: "Title dropped by legacy sidecar",
    prompt: promptText,
  }, deadF.metadata);
  assert.equal(recovered.isError, undefined, JSON.stringify(recovered));
  assert.equal(payload(recovered).status, "accepted");
  assert.equal(payload(recovered).conversationId, conversationId);
  }
});

test("a failed capability check and a reused creation requestId both report that nothing was sent", { timeout: 20000 }, async (t) => {
  let silent = true;
  const f = await fixture(t, { caller: "codex", verified: true, sidecarResponse: (req) => {
    if (silent) return null;
    if (req.operation === "receipt") return { result: { ...pendingCreate, sender: req.sender ?? pendingCreate.sender } };
    return { error: "Unexpected " + req.operation, code: "UNEXPECTED", deliveryState: "unknown" };
  } });
  const pendingCreate = {
    requestId: crypto.randomUUID(), digest: "a".repeat(64), status: "unknown", operation: "create", surface: "desktop", cwd: f.cwd, conversationId: null,
    sender: { provider: "codex", id: f.threadId, cwd: f.cwd, accountFingerprint: f.accountFingerprint }, createdAt: new Date().toISOString(),
  };
  const create = await f.call("create_antigravity_conversation", { requestId: crypto.randomUUID(), cwd: f.cwd, prompt: "Never dispatched" }, f.metadata);
  assert.equal(create.isError, true);
  assert.equal(create.structuredContent.diagnostic.deliveryState, "not_sent");
  assert.deepEqual(f.sidecarRequests.map((request) => request.operation), ["status"]);

  silent = false;
  const reused = await f.call("send_to_antigravity_conversation", { requestId: pendingCreate.requestId, surface: "desktop", cwd: f.cwd, prompt: "A different message" }, f.metadata);
  assert.equal(reused.isError, true, JSON.stringify(reused));
  assert.equal(reused.structuredContent.diagnostic.code, "ANTIGRAVITY_REQUEST_ID_CONFLICT");
  assert.equal(reused.structuredContent.diagnostic.deliveryState, "not_sent");
  assert.equal(reused.structuredContent.diagnostic.retrySafe, false);
  assert.doesNotMatch(reused.structuredContent.diagnostic.reason, /use a fresh requestId/);
  assert.deepEqual(f.sidecarRequests.map((request) => request.operation), ["status", "receipt"]);
});

test("list_antigravity_deliveries with surface desktop returns partial fallback rows when the sidecar is unreachable", { timeout: 20000 }, async (t) => {
  const f = await fixture(t, { caller: "codex", verified: true, sidecarAvailable: false });
  const requestId = crypto.randomUUID();
  const conversationId = crypto.randomUUID();
  const desktopDir = path.join(f.bridgeDirectory, "desktop-deliveries");
  fs.mkdirSync(desktopDir, { recursive: true });
  fs.writeFileSync(path.join(desktopDir, `${requestId}.json`), JSON.stringify({
    requestId,
    digest: "a".repeat(64),
    status: "accepted",
    operation: "send",
    cwd: f.cwd,
    sender: { provider: "codex", id: f.threadId, cwd: f.cwd, accountFingerprint: f.accountFingerprint },
    conversationId,
    surface: "desktop",
    createdAt: new Date().toISOString(),
    finishedAt: new Date().toISOString(),
    result: { conversationId, status: "accepted", completed: false, surface: "desktop" },
  }));

  const resp = await f.call("list_antigravity_deliveries", { surface: "desktop" }, f.metadata);
  assert.equal(resp.isError, undefined, JSON.stringify(resp));
  const body = payload(resp);
  assert.equal(body.partial, true);
  assert.equal(body.items.length, 1);
  assert.equal(body.items[0].requestId, requestId);
  assert.equal(body.unavailable.length, 1);
  assert.equal(body.unavailable[0].source, "desktop");
});

test("start_antigravity_cli_session rejects a reused requestId when effort differs", { timeout: 20000 }, async (t) => {
  const f = await fixture(t, {
    caller: "codex",
    verified: true,
    cliScript: `import crypto from "node:crypto";
import readline from "node:readline";
const conversation_id = crypto.randomUUID();
const emit = (event) => process.stdout.write(JSON.stringify(event) + "\\n");
emit({ event: "init", conversation_id, init: { cwd: process.cwd(), permission_mode: "default" } });
readline.createInterface({ input: process.stdin }).on("line", () => {
  emit({ event: "result", result: { conversation_id, status: "SUCCESS", response: "ok" } });
});
`,
  });
  const requestId = crypto.randomUUID();
  const first = await f.call("start_antigravity_cli_session", {
    requestId,
    cwd: f.cwd,
    prompt: "Same prompt",
    model: "gemini-4-neon-high",
    effort: "medium",
    waitSec: 8,
  }, f.metadata);
  assert.equal(first.isError, undefined, JSON.stringify(first));

  const conflict = await f.call("start_antigravity_cli_session", {
    requestId,
    cwd: f.cwd,
    prompt: "Same prompt",
    model: "gemini-4-neon-high",
    effort: "xhigh",
    waitSec: 8,
  }, f.metadata);
  assert.equal(conflict.isError, true);
  assert.equal(conflict.structuredContent.diagnostic.code, "ANTIGRAVITY_REQUEST_ID_CONFLICT");
  assert.equal(conflict.structuredContent.diagnostic.deliveryState, "unknown");
});

function gitExec(cwd, ...args) {
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")));
  const env = { ...inherited, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: path.join(cwd, ".empty-gitconfig"), GIT_TERMINAL_PROMPT: "0" };
  return execFileSync("git", [
    "-c", "user.name=Antigravity Tests",
    "-c", "user.email=antigravity-tests@example.invalid",
    "-c", "commit.gpgsign=false",
    "-c", "core.hooksPath=",
    ...args,
  ], { cwd, env, encoding: "utf8", stdio: "pipe", timeout: 30000 }).trim();
}

function createWorktreeTopology() {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(process.platform === "darwin" ? "/tmp" : os.tmpdir(), "antigravity-wt-")));
  const cleanup = () => fs.rmSync(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 });
  const initRepo = (dir) => {
    fs.mkdirSync(dir, { recursive: true });
    gitExec(dir, "init", "--quiet", "--initial-branch=main");
    fs.writeFileSync(path.join(dir, "README.md"), "fixture\n");
    gitExec(dir, "add", "--", "README.md");
    gitExec(dir, "commit", "--quiet", "-m", "init");
    return fs.realpathSync.native(dir);
  };
  const main = initRepo(path.join(root, "repo"));
  const wtAPath = path.join(main, ".claude", "worktrees", "alpha");
  fs.mkdirSync(path.dirname(wtAPath), { recursive: true });
  gitExec(main, "worktree", "add", "--quiet", "--detach", wtAPath, "HEAD");
  const wtA = fs.realpathSync.native(wtAPath);
  const wtBPath = path.join(root, "sibling-beta");
  gitExec(main, "worktree", "add", "--quiet", "--detach", wtBPath, "HEAD");
  const wtB = fs.realpathSync.native(wtBPath);
  const unrelated = initRepo(path.join(root, "unrelated"));
  const nested = initRepo(path.join(main, "nested-repo"));
  const subdir = path.join(main, "subdir");
  fs.mkdirSync(subdir, { recursive: true });
  const tampered = path.join(root, "tampered-wt");
  fs.mkdirSync(tampered, { recursive: true });
  const fakeGitDir = path.join(root, "fake-gitdir");
  fs.mkdirSync(fakeGitDir, { recursive: true });
  fs.writeFileSync(path.join(fakeGitDir, "HEAD"), "ref: refs/heads/main\n");
  fs.writeFileSync(path.join(fakeGitDir, "commondir"), `${path.join(main, ".git")}\n`);
  fs.writeFileSync(path.join(fakeGitDir, "gitdir"), `${path.join(tampered, ".git")}\n`);
  fs.writeFileSync(path.join(tampered, ".git"), `gitdir: ${fakeGitDir}\n`);
  const plain = path.join(root, "plain-non-git");
  fs.mkdirSync(plain, { recursive: true });
  return { root, main, wtA, wtB, unrelated, nested, subdir, tampered, plain, cleanup };
}

test("inbound worktree handoffs work across main checkout and sibling worktrees while keeping exact auto-selection and sender receipt isolation", { timeout: 30000 }, async (t) => {
  const topo = createWorktreeTopology();
  teardown(t, topo.cleanup);
  const convMain = crypto.randomUUID();
  const convWtA = crypto.randomUUID();
  const convWtB = crypto.randomUUID();
  const convOther = crypto.randomUUID();
  const createdConv = crypto.randomUUID();
  const storedReceipts = new Map();
  const listRows = [
    { conversationId: convMain, cwd: topo.main, title: "Main Chat", status: "CASCADE_RUN_STATUS_IDLE", surface: "desktop" },
    { conversationId: convWtA, cwd: topo.wtA, title: "Worktree Alpha Chat", status: "CASCADE_RUN_STATUS_IDLE", surface: "desktop" },
    { conversationId: convWtB, cwd: topo.wtB, title: "Worktree Beta Chat", status: "CASCADE_RUN_STATUS_IDLE", surface: "desktop" },
    { conversationId: convOther, cwd: topo.unrelated, title: "Unrelated Chat", status: "CASCADE_RUN_STATUS_IDLE", surface: "desktop" },
    { conversationId: crypto.randomUUID(), cwd: path.join(topo.root, "missing-dir"), title: "Unverifiable Chat", status: "CASCADE_RUN_STATUS_IDLE", surface: "desktop" },
  ];
  const f = await fixture(t, {
    caller: "codex",
    verified: true,
    cwd: topo.wtA,
    sidecarResponse: (req) => {
      if (req.operation === "status") return { result: { available: true, createsConversations: true, modelSelectionSupported: true } };
      if (req.operation === "list") return { result: listRows };
      if (req.operation === "read") {
        const row = listRows.find((item) => item.conversationId === req.conversationId);
        return { result: { ...row, projectId: "p1", lastStepIndex: 2, messages: [{ index: 1, role: "assistant", content: "ok" }] } };
      }
      if (req.operation === "create") {
        const record = { requestId: req.requestId, digest: antigravityDesktopDeliveryDigest(req), status: "accepted", operation: "create", surface: "desktop", conversationId: createdConv, cwd: req.cwd, sender: req.sender, createdAt: new Date().toISOString(), finishedAt: new Date().toISOString(), result: { conversationId: createdConv, status: "accepted", completed: false } };
        storedReceipts.set(req.requestId, record);
        return { result: record };
      }
      if (req.operation === "send") {
        const record = { requestId: req.requestId, digest: antigravityDesktopDeliveryDigest(req), status: "accepted", operation: "send", surface: "desktop", conversationId: req.conversationId, cwd: req.cwd, sender: req.sender, createdAt: new Date().toISOString(), finishedAt: new Date().toISOString(), result: { conversationId: req.conversationId, status: "accepted", completed: false } };
        storedReceipts.set(req.requestId, record);
        return { result: record };
      }
      if (req.operation === "receipt") return { result: storedReceipts.get(req.requestId) ?? null };
      if (req.operation === "list-receipts") return { result: [...storedReceipts.values()] };
      return { result: {} };
    },
  });

  const listed = payload(await f.call("list_antigravity_conversations", { surface: "desktop" }, f.metadata));
  assert.deepEqual(listed.map((row) => [row.conversationId, row.cwd]), [
    [convMain, topo.main],
    [convWtA, topo.wtA],
    [convWtB, topo.wtB],
  ]);

  const status = payload(await f.call("antigravity_bridge_status", { includeSummary: true }, f.metadata));
  assert.equal(status.projectSummary.available, true);
  assert.equal(status.projectSummary.desktop.total, 3);
  assert.equal(status.projectSummary.desktop.idle, 3);

  const readMain = payload(await f.call("read_antigravity_conversation", { surface: "desktop", conversationId: convMain }, f.metadata));
  assert.equal(readMain.cwd, topo.main);

  const sendMainReqId = crypto.randomUUID();
  const sentMain = payload(await f.call("send_to_antigravity_conversation", {
    requestId: sendMainReqId,
    surface: "desktop",
    conversationId: convMain,
    cwd: topo.main,
    prompt: "From worktree A to main",
  }, f.metadata));
  assert.equal(sentMain.status, "accepted");
  assert.equal(sentMain.cwd, topo.main);
  const sendMainCall = f.sidecarRequests.find((req) => req.operation === "send" && req.requestId === sendMainReqId);
  assert.equal(sendMainCall.cwd, topo.main);
  assert.equal(sendMainCall.projectScope.sender.path, topo.wtA);
  assert.equal(sendMainCall.projectScope.recipient.path, topo.main);

  const sendSiblingReqId = crypto.randomUUID();
  const sentSibling = payload(await f.call("send_to_antigravity_conversation", {
    requestId: sendSiblingReqId,
    surface: "desktop",
    conversationId: convWtB,
    cwd: topo.wtB,
    prompt: "From worktree A to sibling B",
  }, f.metadata));
  assert.equal(sentSibling.status, "accepted");
  assert.equal(sentSibling.cwd, topo.wtB);
  const sendSiblingCall = f.sidecarRequests.find((req) => req.operation === "send" && req.requestId === sendSiblingReqId);
  assert.equal(sendSiblingCall.cwd, topo.wtB);
  assert.equal(sendSiblingCall.projectScope.recipient.path, topo.wtB);

  const createMainReqId = crypto.randomUUID();
  const created = payload(await f.call("create_antigravity_conversation", {
    requestId: createMainReqId,
    cwd: topo.main,
    prompt: "Create in main checkout from worktree A",
  }, f.metadata));
  assert.equal(created.status, "accepted");
  assert.equal(created.cwd, topo.main);
  const createCall = f.sidecarRequests.find((req) => req.operation === "create" && req.requestId === createMainReqId);
  assert.equal(createCall.cwd, topo.main);
  assert.equal(createCall.projectScope.sender.path, topo.wtA);
  assert.equal(createCall.projectScope.recipient.path, topo.main);

  const autoReqId = crypto.randomUUID();
  const autoSelected = payload(await f.call("send_to_antigravity_conversation", {
    requestId: autoReqId,
    surface: "desktop",
    cwd: topo.wtA,
    prompt: "Auto select must stay in exact args.cwd",
  }, f.metadata));
  assert.equal(autoSelected.conversationId, convWtA);
  assert.equal(autoSelected.cwd, topo.wtA);

  listRows[1].status = "CASCADE_RUN_STATUS_RUNNING";
  const autoBusy = payload(await f.call("send_to_antigravity_conversation", {
    requestId: crypto.randomUUID(),
    surface: "desktop",
    cwd: topo.wtA,
    prompt: "Auto select must stay in exact args.cwd when running",
  }, f.metadata));
  assert.equal(autoBusy.conversationId, convWtA);
  assert.equal(autoBusy.cwd, topo.wtA);

  listRows[1].status = "unknown";
  const autoMissing = await f.call("send_to_antigravity_conversation", {
    requestId: crypto.randomUUID(),
    surface: "desktop",
    cwd: topo.wtA,
    prompt: "Must not pick main checkout when worktree A has no deliverable conversation",
  }, f.metadata);
  assert.equal(autoMissing.isError, true);
  assert.equal(payload(autoMissing).code, "ANTIGRAVITY_RECIPIENT_MISSING");
  assert.equal(payload(autoMissing).deliveryState, "not_sent");
  listRows[1].status = "CASCADE_RUN_STATUS_IDLE";

  const ownReceipt = payload(await f.call("read_antigravity_delivery", { surface: "desktop", requestId: sendMainReqId }, f.metadata));
  assert.equal(ownReceipt.cwd, topo.main);

  const otherThreadId = crypto.randomUUID();
  const otherTurnId = crypto.randomUUID();
  const otherMetadata = { "x-codex-turn-metadata": { thread_id: otherThreadId, turn_id: otherTurnId, thread_source: "user", auto_review_enabled: false, node_repl_auto_review_required: false } };
  fs.writeFileSync(path.join(f.home, ".codex", "sessions", "2026", "10", "28", `rollout-2026-10-28T00-00-02-${otherThreadId}.jsonl`), [
    { type: "session_meta", payload: { id: otherThreadId, originator: "Codex Desktop", source: "vscode", cwd: topo.main } },
    { type: "event_msg", payload: { type: "task_started", turn_id: otherTurnId } },
    { type: "turn_context", payload: { turn_id: otherTurnId, cwd: topo.main, approval_policy: "never", approvals_reviewer: "user", permission_profile: { type: "disabled" }, sandbox_policy: { type: "danger-full-access" } } },
  ].map((row) => JSON.stringify(row)).join("\n") + "\n");

  const foreignRead = await f.call("read_antigravity_delivery", { surface: "desktop", requestId: sendMainReqId }, otherMetadata);
  assert.equal(foreignRead.isError, true);
  assert.equal(payload(foreignRead).code, "ANTIGRAVITY_RECEIPT_OWNER_MISMATCH");

  const mainToWtReqId = crypto.randomUUID();
  const mainToWt = payload(await f.call("send_to_antigravity_conversation", {
    requestId: mainToWtReqId,
    surface: "desktop",
    conversationId: convWtA,
    cwd: topo.wtA,
    prompt: "Reverse direction: main to worktree A",
  }, otherMetadata));
  assert.equal(mainToWt.status, "accepted");
  assert.equal(mainToWt.cwd, topo.wtA);
  const reverseCall = f.sidecarRequests.find((req) => req.operation === "send" && req.requestId === mainToWtReqId);
  assert.equal(reverseCall.projectScope.sender.path, topo.main);
  assert.equal(reverseCall.projectScope.recipient.path, topo.wtA);
});

test("receipts stay readable by their sender after the destination worktree is removed", { timeout: 30000 }, async (t) => {
  const topo = createWorktreeTopology();
  teardown(t, topo.cleanup);
  let records = [];
  const f = await fixture(t, { caller: "codex", verified: true, cwd: topo.wtA, sidecarResponse: (request) => {
    if (request.operation === "receipt") return { result: records.find((record) => record.requestId === request.requestId) ?? null };
    return { result: records };
  } });
  const sender = { provider: "codex", id: f.threadId, cwd: topo.wtA, accountFingerprint: f.accountFingerprint };
  const receipt = (surface, overrides = {}) => ({ requestId: crypto.randomUUID(), status: surface === "cli" ? "completed" : "reply_received", surface, cwd: topo.wtB, conversationId: crypto.randomUUID(), sender: { ...sender, ...overrides },
    createdAt: new Date().toISOString(), result: { completed: true, response: "saved reply", reply: "saved reply" } });
  const owned = { desktop: receipt("desktop"), cli: receipt("cli") };
  const refused = [
    [receipt("desktop", { id: crypto.randomUUID() }), "ANTIGRAVITY_RECEIPT_OWNER_MISMATCH"],
    [receipt("desktop", { accountFingerprint: "b".repeat(64) }), "ANTIGRAVITY_RECEIPT_ACCOUNT_MISMATCH"],
    [receipt("desktop", { cwd: topo.main }), "ANTIGRAVITY_PROJECT_SCOPE_INVALID"],
    [receipt("desktop", { cwd: undefined }), "ANTIGRAVITY_PROJECT_SCOPE_INVALID"],
  ];
  records = [owned.desktop, ...refused.map(([record]) => record)];
  fs.writeFileSync(path.join(f.bridgeDirectory, "cli-deliveries", `${owned.cli.requestId}.json`), JSON.stringify(owned.cli));
  gitExec(topo.main, "worktree", "remove", "--force", topo.wtB);
  assert.equal(fs.existsSync(topo.wtB), false);

  for (const surface of ["desktop", "cli"]) {
    const response = await f.call("read_antigravity_delivery", { surface, requestId: owned[surface].requestId }, f.metadata);
    assert.equal(response.isError, undefined, JSON.stringify(response));
    assert.equal(payload(response).result.reply, "saved reply");
  }
  const listed = payload(await f.call("list_antigravity_deliveries", {}, f.metadata));
  assert.deepEqual(listed.map((item) => item.requestId).sort(), [owned.desktop.requestId, owned.cli.requestId].sort());
  for (const [record, code] of refused) {
    const denied = await f.call("read_antigravity_delivery", { surface: "desktop", requestId: record.requestId }, f.metadata);
    assert.equal(denied.isError, true, code);
    assert.equal(payload(denied).code, code);
    assert.doesNotMatch(JSON.stringify(denied), /saved reply/);
  }
});

test("inbound refuses unrelated, nested, subdirectory, tampered worktrees and outside-rootPolicy destinations before dispatch", { timeout: 30000 }, async (t) => {
  const topo = createWorktreeTopology();
  teardown(t, topo.cleanup);
  const f = await fixture(t, {
    caller: "codex",
    verified: true,
    cwd: topo.main,
    sidecarResponse: () => ({ result: { available: true, createsConversations: true, modelSelectionSupported: true } }),
  });

  for (const badCwd of [topo.unrelated, topo.nested, topo.subdir, topo.tampered]) {
    for (const [tool, args] of [
      ["create_antigravity_conversation", { requestId: crypto.randomUUID(), cwd: badCwd, prompt: "Must not create" }],
      ["send_to_antigravity_conversation", { requestId: crypto.randomUUID(), surface: "desktop", conversationId: crypto.randomUUID(), cwd: badCwd, prompt: "Must not send" }],
      ["start_antigravity_cli_session", { requestId: crypto.randomUUID(), cwd: badCwd, prompt: "Must not start CLI" }],
    ]) {
      const denied = await f.call(tool, args, f.metadata);
      assert.equal(denied.isError, true, `${tool} should reject ${badCwd}`);
      assert.equal(payload(denied).code, "ANTIGRAVITY_PROJECT_SCOPE_INVALID", `${tool} code for ${badCwd}`);
      assert.equal(payload(denied).deliveryState, "not_sent", `${tool} deliveryState for ${badCwd}`);
    }
  }
  assert.deepEqual(f.sidecarRequests, []);

  const hardened = await fixture(t, {
    caller: "codex",
    verified: true,
    cwd: topo.main,
    extraEnv: {
      CODEX_BRIDGE_HARDENED: "1",
      CODEX_BRIDGE_ALLOWED_ROOTS: topo.main,
      CODEX_BRIDGE_DESKTOP_TASKS: "1",
      CODEX_BRIDGE_THREAD_POLICY: "roots",
      CODEX_BRIDGE_REMAP: "0",
      CODEX_BRIDGE_AUTOSTART: "0",
    },
    sidecarResponse: () => ({ result: { available: true, createsConversations: true, modelSelectionSupported: true } }),
  });
  const outsideRoot = await hardened.call("send_to_antigravity_conversation", {
    requestId: crypto.randomUUID(),
    surface: "desktop",
    conversationId: crypto.randomUUID(),
    cwd: topo.wtB,
    prompt: "Sibling worktree outside allowed roots must fail",
  }, hardened.metadata);
  assert.equal(outsideRoot.isError, true);
  assert.equal(payload(outsideRoot).code, "ANTIGRAVITY_PROJECT_SCOPE_INVALID");
  assert.equal(payload(outsideRoot).deliveryState, "not_sent");
  assert.deepEqual(hardened.sidecarRequests, []);
});

test("inbound CLI supports worktree destinations, rechecks scope before dispatch, and keeps plain non-git folders working", { timeout: 30000 }, async (t) => {
  const topo = createWorktreeTopology();
  teardown(t, topo.cleanup);
  const cliScript = `import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
const conversation_id = crypto.randomUUID();
const emit = (event) => process.stdout.write(JSON.stringify(event) + "\\n");
emit({ event: "init", conversation_id, init: { cwd: process.cwd(), permission_mode: "default" } });
const rl = readline.createInterface({ input: process.stdin });
rl.on("close", () => process.exit(0));
rl.on("line", (line) => {
  const content = JSON.parse(line).message.content;
  const log = path.join(process.env.HOME || process.env.USERPROFILE, "cli-prompts.log");
  fs.appendFileSync(log, content + "\\n---\\n");
  emit({ event: "result", result: { conversation_id, status: "SUCCESS", response: "cli ok in " + process.cwd() } });
});
`;
  const f = await fixture(t, { caller: "codex", verified: true, cwd: topo.wtA, cliScript });
  const started = payload(await f.call("start_antigravity_cli_session", {
    requestId: crypto.randomUUID(),
    cwd: topo.wtB,
    prompt: "Start CLI in sibling worktree B",
    waitSec: 8,
  }, f.metadata));
  assert.equal(started.status, "completed");
  assert.equal(started.cwd, topo.wtB);
  const convId = started.conversationId;

  const listed = payload(await f.call("list_antigravity_conversations", { surface: "cli" }, f.metadata));
  assert.equal(listed.length, 1);
  assert.equal(listed[0].conversationId, convId);
  assert.equal(listed[0].cwd, topo.wtB);

  const followUp = payload(await f.call("send_to_antigravity_conversation", {
    requestId: crypto.randomUUID(),
    surface: "cli",
    conversationId: convId,
    cwd: topo.wtB,
    prompt: "Follow up in sibling worktree B",
    waitSec: 8,
  }, f.metadata));
  assert.equal(followUp.status, "completed");

  const wtBGitFile = path.join(topo.wtB, ".git");
  const originalGitFile = fs.readFileSync(wtBGitFile, "utf8");
  fs.rmSync(wtBGitFile, { force: true });
  fs.writeFileSync(wtBGitFile, "gitdir: /nonexistent/tampered\n");
  try {
    const scopeChanged = await f.call("send_to_antigravity_conversation", {
      requestId: crypto.randomUUID(),
      surface: "cli",
      conversationId: convId,
      cwd: topo.wtB,
      prompt: "Must not send after worktree tampered",
      waitSec: 5,
    }, f.metadata);
    assert.equal(scopeChanged.isError, true);
    assert.equal(payload(scopeChanged).code, "ANTIGRAVITY_PROJECT_SCOPE_INVALID");
    assert.equal(payload(scopeChanged).deliveryState, "not_sent");
  } finally {
    fs.rmSync(wtBGitFile, { force: true });
    fs.writeFileSync(wtBGitFile, originalGitFile);
  }
  const promptLog = fs.readFileSync(path.join(f.home, "cli-prompts.log"), "utf8");
  assert.doesNotMatch(promptLog, /Must not send after worktree tampered/);

  const closed = payload(await f.call("close_antigravity_cli_session", { conversationId: convId }, f.metadata));
  assert.equal(closed.closed, true);

  const midFlightCli = `import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
const conversation_id = crypto.randomUUID();
const marker = path.join(process.cwd(), ".git");
fs.rmSync(marker, { force: true });
fs.writeFileSync(marker, "gitdir: /nonexistent/midflight\\n");
const emit = (event) => process.stdout.write(JSON.stringify(event) + "\\n");
emit({ event: "init", conversation_id, init: { cwd: process.cwd(), permission_mode: "default" } });
const rl = readline.createInterface({ input: process.stdin });
rl.on("close", () => process.exit(0));
rl.on("line", (line) => {
  const log = path.join(process.env.HOME || process.env.USERPROFILE, "midflight-prompts.log");
  fs.appendFileSync(log, JSON.parse(line).message.content + "\\n");
  emit({ event: "result", result: { conversation_id, status: "SUCCESS", response: "should not run" } });
});
`;
  const midF = await fixture(t, { caller: "codex", verified: true, cwd: topo.wtA, cliScript: midFlightCli });
  try {
    const midDenied = await midF.call("start_antigravity_cli_session", {
      requestId: crypto.randomUUID(),
      cwd: topo.wtB,
      prompt: "Must stop before sending prompt when scope changes during startup",
      waitSec: 5,
    }, midF.metadata);
    assert.equal(midDenied.isError, true);
    assert.equal(payload(midDenied).status, "failed");
    assert.equal(midDenied.structuredContent.diagnostic.code, "ANTIGRAVITY_PROJECT_SCOPE_INVALID");
    assert.equal(midDenied.structuredContent.diagnostic.deliveryState, "not_sent");
    assert.equal(fs.existsSync(path.join(midF.home, "midflight-prompts.log")), false);
  } finally {
    fs.rmSync(wtBGitFile, { force: true });
    fs.writeFileSync(wtBGitFile, originalGitFile);
  }

  const plainF = await fixture(t, { caller: "codex", verified: true, cwd: topo.plain, cliScript });
  const plainStarted = payload(await plainF.call("start_antigravity_cli_session", {
    requestId: crypto.randomUUID(),
    cwd: topo.plain,
    prompt: "Plain non-git directory still works",
    waitSec: 8,
  }, plainF.metadata));
  assert.equal(plainStarted.status, "completed");
  assert.equal(plainStarted.cwd, topo.plain);
  assert.equal(payload(await plainF.call("close_antigravity_cli_session", { conversationId: plainStarted.conversationId }, plainF.metadata)).closed, true);
});

test("send describes which surfaces accept model and title, and a CLI refusal names the option passed", { timeout: 20000 }, async (t) => {
  const f = await fixture(t, { caller: "codex", verified: true });
  const { properties } = (await f.client.listTools()).tools.find((tool) => tool.name === "send_to_antigravity_conversation").inputSchema;
  assert.match(properties.model.description ?? "", /only by create_antigravity_conversation/);
  assert.match(properties.title.description ?? "", /Desktop only; refused for CLI sessions/);
  for (const options of [{ model: "pro" }, { title: "Named" }, { model: "pro", title: "Named" }]) {
    const denied = await f.call("send_to_antigravity_conversation", {
      requestId: crypto.randomUUID(), surface: "cli", conversationId: crypto.randomUUID(), cwd: f.cwd, prompt: "Must not be sent", ...options,
    }, f.metadata);
    assert.equal(denied.isError, true);
    assert.equal(payload(denied).code, "ANTIGRAVITY_CLI_OPTION_UNSUPPORTED");
    assert.equal(payload(denied).deliveryState, "not_sent");
    for (const name of ["model", "title"]) assert.equal(new RegExp(`\\b${name} is\\b`).test(payload(denied).error), name in options, `${name}: ${payload(denied).error}`);
  }
  assert.deepEqual(f.sidecarRequests, []);
});

test("prompt limits: create advertises 30000 max, send describes 30000 Desktop limit including header while keeping 65536 CLI limit", { timeout: 20000 }, async (t) => {
  const f = await fixture(t, { caller: "codex", verified: true });
  const inventory = await f.client.listTools();
  const createTool = inventory.tools.find((tool) => tool.name === "create_antigravity_conversation");
  const sendTool = inventory.tools.find((tool) => tool.name === "send_to_antigravity_conversation");
  const cliTool = inventory.tools.find((tool) => tool.name === "start_antigravity_cli_session");
  assert.equal(createTool.inputSchema.properties.prompt.maxLength, 30000);
  assert.equal(sendTool.inputSchema.properties.prompt.maxLength, 65536);
  assert.match(sendTool.inputSchema.properties.prompt.description ?? "", /30000.*header|header.*30000/i);
  assert.equal(cliTool.inputSchema.properties.prompt.maxLength, 65536);

  const tooLongAfterHeader = "a".repeat(29990);
  const desktopDenied = await f.call("send_to_antigravity_conversation", {
    requestId: crypto.randomUUID(),
    surface: "desktop",
    conversationId: crypto.randomUUID(),
    cwd: f.cwd,
    prompt: tooLongAfterHeader,
  }, f.metadata);
  assert.equal(desktopDenied.isError, true);
  assert.equal(payload(desktopDenied).code, "ANTIGRAVITY_PROMPT_INVALID");
  assert.equal(payload(desktopDenied).deliveryState, "not_sent");
});
