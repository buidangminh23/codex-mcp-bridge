import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile, spawn } from "node:child_process";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { OwnedStdioTransport } from "./helpers/owned-stdio-transport.mjs";
import { encodeFrame, startFakeAppServer } from "./helpers/fake-app-server.mjs";
import { RelaySocketServer } from "../src/native-relay-companion.mjs";
import { NativeCreationReceipts } from "../src/native-creation-receipts.mjs";
import { randomUUID } from "node:crypto";
import { readProcessAncestry } from "../src/claude-sender-context.mjs";
import { readClaudeAccountContext } from "../src/desktop-account-context.mjs";
import { readCodexAccountContext } from "../src/codex-account-context.mjs";
import { assertAccountIdentity } from "../src/bridge-account-context.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const execute = promisify(execFile);
const CLAUDE_ACCOUNT_A = "11111111-1111-4111-8111-111111111111";
const CLAUDE_ACCOUNT_B = "22222222-2222-4222-8222-222222222222";

function claudeFixtureRoot(home) {
  return process.platform === "darwin" ? path.join(home, "Library", "Application Support", "Claude")
    : process.platform === "win32" ? path.join(home, "AppData", "Roaming", "Claude") : path.join(home, ".config", "Claude");
}

const fixtureReceiptsRoot = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-receipts-"));
let fixtureCreationReceiptsStore = null;

function fixtureCreationReceipts() {
  if (fixtureCreationReceiptsStore) return fixtureCreationReceiptsStore;
  const directory = fs.mkdtempSync(path.join(fixtureReceiptsRoot, "store-"));
  const receipts = new NativeCreationReceipts({ directory: path.join(directory, "native-creations") });
  receipts.reserve(randomUUID(), {}, { claude: "fixture", codex: "fixture" }, "executor");
  fixtureCreationReceiptsStore = receipts;
  return receipts;
}

before(() => { try { fixtureCreationReceipts(); } catch {} });
after(() => fs.rmSync(fixtureReceiptsRoot, { recursive: true, force: true }));

function fixtureRelayServer({ home, socketPath, ...options }) {
  const assertAccount = (expected) => assertAccountIdentity(expected, {
    claude: readClaudeAccountContext({ root: claudeFixtureRoot(home) }),
    codex: readCodexAccountContext({ root: path.join(home, ".codex") }),
  });
  const servers = [socketPath, `${socketPath}-accounts-v2`].map((endpoint) => new RelaySocketServer({
    ...options, socketPath: endpoint, assertAccount, creationReceipts: fixtureCreationReceipts(),
  }));
  return { start: () => Promise.all(servers.map((server) => server.start())), stop: () => servers.forEach((server) => server.stop()) };
}

/**
 * This process's own ancestry cannot change while it is running, yet this file
 * builds the Desktop caller fixture eleven times and every build used to read it
 * again. On Windows each read spawns PowerShell and compiles the snapshot type,
 * so the repeats bought nothing and paid that startup cost ten more times.
 *
 * The first read is the expensive one, and it is read here rather than inside
 * whichever test happens to run first. A cold start on a contended Windows CI
 * runner has been measured between 5s and 15s; one reached the old 15s ceiling
 * and failed a run. One test below carries its own timeout - "shares a
 * ten-second budget", measured at 11.7s against its 20s cap - and would have
 * had to absorb that cold start inside that cap had it ever gone first. Priming
 * in a hook keeps the cost out of every test's timeout, so this ceiling and that
 * cap stay independent instead of one holding up the other.
 *
 * A failed read clears the memo so the next caller retries rather than
 * inheriting one rejected promise, which is also what makes a single unlucky
 * cold start survivable.
 *
 * The budget is the fixture's, not the product's: src/claude-sender-context.mjs
 * gives the helper 25s to start and the read itself five seconds, and
 * test/claude-sender-context.test.mjs asserts both.
 */
let callerProcessIdentityPromise = null;

function callerProcessIdentity() {
  callerProcessIdentityPromise ??= readProcessAncestry({ parentPid: process.pid, maxDepth: 1,
    run: (command, args, options) => execute(command, args, {
      ...options, timeout: process.platform === "win32" ? 30000 : options.timeout,
    }),
  }).then(([parent]) => {
    assert.ok(parent?.processStart);
    return parent;
  }).catch((error) => {
    callerProcessIdentityPromise = null;
    throw error;
  });
  return callerProcessIdentityPromise;
}

before(() => callerProcessIdentity().catch(() => {}));

async function desktopCallerFixture(home, env) {
  const accountRoot = claudeFixtureRoot(home);
  Object.assign(env, { CLAUDE_DESKTOP_USER_DATA: accountRoot, APPDATA: path.join(home, "AppData", "Roaming"), LOCALAPPDATA: path.join(home, "AppData", "Local"), XDG_CONFIG_HOME: path.join(home, ".config"), CODEX_HOME: path.join(home, ".codex") });
  fs.mkdirSync(accountRoot, { recursive: true });
  const setAccount = (accountId) => fs.writeFileSync(path.join(accountRoot, "config.json"), JSON.stringify({ lastKnownAccountUuid: accountId, windowSizeWasSignedIn: true }));
  setAccount(CLAUDE_ACCOUNT_A);
  fs.mkdirSync(env.CODEX_HOME, { recursive: true });
  const token = [Buffer.from("{}").toString("base64url"), Buffer.from(JSON.stringify({ sub: "fixture-user", "https://api.openai.com/auth": { chatgpt_account_id: "fixture-codex" } })).toString("base64url"), "fixture"].join(".");
  fs.writeFileSync(path.join(env.CODEX_HOME, "auth.json"), JSON.stringify({ auth_mode: "chatgpt", tokens: { account_id: "fixture-codex", id_token: token } }));
  const registry = path.join(env.CLAUDE_CONFIG_DIR || path.join(home, ".claude"), "sessions");
  fs.mkdirSync(registry, { recursive: true });
  const endpoint = path.join(home, "unused-peer-endpoint");
  fs.writeFileSync(endpoint, "");
  const parent = await callerProcessIdentity();
  const registryFile = path.join(registry, `${process.pid}.json`);
  fs.writeFileSync(registryFile, JSON.stringify({ pid: process.pid, sessionId: "fixture-caller", cwd: home, entrypoint: "claude-desktop", messagingSocketPath: endpoint, [process.platform === "win32" ? "procStartFt" : "procStart"]: parent.processStart }));
  const tasks = path.join(accountRoot, "claude-code-sessions", CLAUDE_ACCOUNT_A, "33333333-3333-4333-8333-333333333333");
  fs.mkdirSync(tasks, { recursive: true });
  const taskId = "local_44444444-4444-4444-8444-444444444444";
  const taskFile = path.join(tasks, `${taskId}.json`);
  fs.writeFileSync(taskFile, JSON.stringify({ sessionId: taskId, cliSessionId: "fixture-caller", cwd: home, title: "Fixture caller", isArchived: false }));
  return { setAccount, registryFile, taskFile };
}

async function withBridge(onRequest, run, extraEnv = () => ({})) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-integration-"));
  let server;
  let client;
  let transport;
  try {
    server = await startFakeAppServer({ onRequest: (message, reply) => onRequest(message, reply, home) });
    const env = {
      PATH: process.env.PATH ?? "", SystemRoot: process.env.SystemRoot ?? "",
      HOME: home, USERPROFILE: home, CODEX_APP_SERVER_URL: server.url,
      CODEX_BRIDGE_AUTOSTART: "0", CODEX_BRIDGE_ALLOWED_ROOTS: home,
      CODEX_BRIDGE_THREAD_POLICY: "roots", CODEX_BRIDGE_OPEN_IN_APP: "0",
      CODEX_BRIDGE_RELEASE_AFTER_TURN: "0", CODEX_BRIDGE_RELAY_KEEPER: "0",
      ...await extraEnv(home),
    };
    const desktopFixture = env.CODEX_BRIDGE_DESKTOP_TASKS === "1" ? await desktopCallerFixture(home, env) : null;
    client = new Client({ name: "bridge-integration", version: "1.0.0" });
    transport = new OwnedStdioTransport({
      command: process.execPath, args: [path.join(root, "src", "index.mjs")],
      cwd: home, env, stderr: "ignore",
    });
    await client.connect(transport);
    await run({ client, home, env, server, desktopFixture });
  } finally {
    try {
      await server?.close();
      await client?.close();
    } finally {
      await transport?.close();
      fs.rmSync(home, { recursive: true, force: true });
    }
  }
}

it("cleans up a temporary bridge when fixture initialization fails", async () => {
  let fixtureHome;
  await assert.rejects(withBridge(() => {}, () => assert.fail("Unexpected initialized fixture"), async (home) => {
    fixtureHome = home;
    throw new Error("Fixture initialization failed");
  }), /Fixture initialization failed/);
  assert.equal(fs.existsSync(fixtureHome), false);
});

async function additionalBridgeProcess({ home, env }) {
  const client = new Client({ name: "bridge-restart-integration", version: "1.0.0" });
  const transport = new OwnedStdioTransport({ command: process.execPath, args: [path.join(root, "src", "index.mjs")], cwd: home, env });
  try { await client.connect(transport); }
  catch (error) { await transport.close(); throw error; }
  return { client, pid: transport.pid };
}

async function offlineBridgeProcess(home, env) {
  const missing = process.platform === "win32" ? env.CODEX_NATIVE_RELAY_SOCKET + "-down" : path.join(path.dirname(env.CODEX_NATIVE_RELAY_SOCKET), "off");
  return additionalBridgeProcess({ home, env: { ...env, CODEX_NATIVE_RELAY_SOCKET: missing, CODEX_BRIDGE_RELAY_WAKE: "0" } });
}

async function withDesktopReceiptBridge(dispatch, run, extraEnv = () => ({}), executorThreadId = "executor") {
  let relay;
  const socketRoot = fs.mkdtempSync(path.join(os.tmpdir(), "dt-"));
  const socketPath = process.platform === "win32" ? `\\\\.\\pipe\\LOCAL\\desktop-receipts-${randomUUID()}` : path.join(socketRoot, "d.sock");
  try {
    await withBridge(() => { throw new Error("Desktop receipt operations must not reach an external app-server"); }, run, async (home) => {
      relay = fixtureRelayServer({ home, socketPath, resolveExecutor: () => ({ threadId: executorThreadId }), dispatchDesktop: async (request) => ({ success: true, contentItems: [{ type: "inputText", text: JSON.stringify(await dispatch(request, home)) }] }) });
      await relay.start();
      return { CODEX_BRIDGE_DESKTOP_TASKS: "1", CODEX_NATIVE_RELAY_SOCKET: socketPath, CODEX_APP_SERVER_URL: "invalid-unused-legacy-endpoint", CODEX_BRIDGE_OPEN_IN_APP: "", ...extraEnv(home) };
    });
  } finally {
    relay?.stop();
    fs.rmSync(socketRoot, { recursive: true, force: true });
  }
}

function creationReceipts(home) {
  const directory = path.join(home, ".codex", "bridge-task-receipts");
  return fs.readdirSync(directory).filter((file) => file.endsWith(".json")).map((file) => JSON.parse(fs.readFileSync(path.join(directory, file), "utf8")));
}

function switchCallerSession({ registryFile, taskFile }) {
  const registry = fs.readFileSync(registryFile, "utf8");
  const task = fs.readFileSync(taskFile, "utf8");
  const sessionId = "local_55555555-5555-4555-8555-555555555555";
  const otherTaskFile = path.join(path.dirname(taskFile), `${sessionId}.json`);
  fs.writeFileSync(registryFile, JSON.stringify({ ...JSON.parse(registry), sessionId: "other-caller" }));
  fs.writeFileSync(otherTaskFile, JSON.stringify({ ...JSON.parse(task), sessionId, cliSessionId: "other-caller" }));
  return () => {
    fs.writeFileSync(registryFile, registry);
    fs.rmSync(otherTaskFile);
  };
}

describe("Desktop task MCP integration", () => {
  it("reports read-only failures without dispatch guidance and keeps delivery reads from resending", async () => {
    await withDesktopReceiptBridge(async ({ operation }) => {
      throw new Error(`A read-only failure reached Desktop: ${operation}`);
    }, async ({ client, home, server }) => {
      const noResend = /do not resend the original message\.$/;
      const waited = await client.callTool({ name: "wait_codex_reply", arguments: { deliveryId: randomUUID(), timeoutSec: 1 } });
      assert.equal(waited.isError, true);
      assert.match(waited.content[0].text, /^Codex bridge error: .*[.!?] Keep the deliveryId and retry wait_codex_reply; do not resend the original message\.$/s);
      assert.doesNotMatch(waited.content[0].text, /Reply content was withheld|No Desktop mutation was dispatched/);
      assert.equal(waited.structuredContent.operation, undefined);
      assert.ok(waited.structuredContent.accountContext);
      const turnRead = await client.callTool({ name: "read_codex_thread", arguments: { threadId: "task", turnId: "turn" } });
      assert.equal(turnRead.isError, true);
      assert.equal(turnRead.structuredContent.operation, undefined);
      assert.ok(turnRead.content.some(({ text }) => /^Retry read_codex_thread with the same turnId; do not resend the original message\.$/.test(text)));
      assert.equal(turnRead.structuredContent.diagnostic.deliveryState, "not_applicable");
      const recentRead = await client.callTool({ name: "read_codex_thread", arguments: { threadId: "task" } });
      assert.equal(recentRead.isError, true);
      assert.equal(recentRead.structuredContent.operation, undefined);
      assert.doesNotMatch(recentRead.content.map(({ text }) => text).join("\n"), /do not resend|No Desktop mutation was dispatched/);
      const absent = await client.callTool({ name: "inspect_bridge_project", arguments: { cwd: path.join(home, "absent") } });
      assert.equal(absent.isError, true);
      assert.equal(absent.structuredContent.operation, undefined);
      assert.equal(absent.structuredContent.onboarding.status, "failed");
      assert.ok(absent.structuredContent.accountContext);
      assert.doesNotMatch(absent.content.map(({ text }) => text).join("\n"), noResend);
      const project = path.join(home, "project");
      fs.mkdirSync(project);
      const inspected = await client.callTool({ name: "inspect_bridge_project", arguments: { cwd: project } });
      assert.equal(inspected.isError, undefined, inspected.content[0].text);
      assert.equal(inspected.structuredContent.onboarding.status, "needs_setup");
      assert.equal(inspected.structuredContent.onboarding.communicationAuthorization.status, "authorized");
      assert.equal(inspected.structuredContent.onboarding.projectPolicy.status, "not_configured");
      assert.equal(server.connections, 0);
    });
  });

  it("dispatches once to a busy chat when verification exceeds the requested reply wait", { timeout: 55000 }, async () => {
    const threadId = "busy-task";
    const thread = { id: threadId, hostId: "local", status: { type: "active" } };
    const turn = { id: "existing-turn", status: "inProgress" };
    let reads = 0;
    let sends = 0;
    await withDesktopReceiptBridge(async ({ operation }, home) => {
      if (operation === "read_thread") {
        if (++reads === 1) await new Promise(resolve => setTimeout(resolve, 10500));
        return { thread: { ...thread, cwd: home }, turns: [turn] };
      }
      if (operation === "send_message_to_thread") {
        sends++;
        return { threadId, status: "accepted" };
      }
      if (operation === "wait_threads") return { polls: [{ thread, latestTurn: turn }] };
      throw new Error(`Unexpected operation ${operation}`);
    }, async ({ client }) => {
      const result = await client.callTool({ name: "send_to_codex_thread", arguments: { threadId, prompt: "Busy delivery", timeoutSec: 10 } });
      assert.equal(sends, 1, JSON.stringify(result));
      assert.equal(result.structuredContent.deliveryStatus, "accepted", JSON.stringify(result));
      assert.equal(result.structuredContent.status, "timeout");
      assert.equal(result.structuredContent.nextAction, "wait_codex_reply");
    });
  });

  it("withholds a completed wait result after an account change and keeps the no-resend guidance", { timeout: 30000 }, async () => {
    const calls = [];
    let changeAccount = null;
    let releaseWait;
    const waitGate = new Promise((resolve) => { releaseWait = resolve; });
    await withDesktopReceiptBridge(async ({ operation, arguments: args }, home) => {
      calls.push(operation);
      if (operation === "read_thread") return { thread: { id: args.threadId, hostId: "local", cwd: home }, turns: [{ id: "previous-turn", status: "completed" }] };
      if (operation === "send_message_to_thread") return { threadId: args.threadId, status: "accepted" };
      if (operation === "wait_threads") {
        if (!changeAccount) return { polls: [{ thread: { id: "original-task", hostId: "local", status: { type: "active" } }, latestTurn: { id: "original-turn", status: "inProgress" } }] };
        changeAccount();
        await waitGate;
        return { polls: [{ thread: { id: "original-task", hostId: "local", status: { type: "idle" } }, latestTurn: { id: "original-turn", status: "completed" }, latestAssistantMessage: { turnId: "original-turn", phase: "final_answer", text: "PRIVATE_WAITED_REPLY" } }] };
      }
      throw new Error(`Unexpected operation ${operation}`);
    }, async ({ client, desktopFixture, env }) => {
      const sent = await client.callTool({ name: "send_to_codex_thread", arguments: { threadId: "original-task", prompt: "Original work", timeoutSec: 10 } });
      assert.equal(sent.isError, undefined, JSON.stringify(sent));
      assert.equal(sent.structuredContent.nextAction, "wait_codex_reply");
      assert.equal(calls.includes("navigate_to_codex_page"), false);
      const sends = calls.filter((operation) => operation === "send_message_to_thread").length;
      changeAccount = () => desktopFixture.setAccount(CLAUDE_ACCOUNT_B);
      const polls = calls.filter((operation) => operation === "wait_threads").length;
      let waited;
      try { waited = await client.callTool({ name: "wait_codex_reply", arguments: { deliveryId: sent.structuredContent.deliveryId, timeoutSec: 5 } }); }
      finally { releaseWait(); }
      assert.equal(calls.filter((operation) => operation === "wait_threads").length, polls + 1, JSON.stringify(calls));
      assert.equal(waited.isError, true, JSON.stringify(waited.content));
      assert.doesNotMatch(JSON.stringify(waited), /PRIVATE_WAITED_REPLY/);
      assert.match(waited.content[0].text, /The read result was withheld\. Keep the deliveryId and retry wait_codex_reply; do not resend the original message\.$/);
      assert.equal(waited.structuredContent.operation, undefined);
      desktopFixture.setAccount(CLAUDE_ACCOUNT_A);
      const authFile = path.join(env.CODEX_HOME, "auth.json");
      const token = [Buffer.from("{}").toString("base64url"), Buffer.from(JSON.stringify({ sub: "other-user", "https://api.openai.com/auth": { chatgpt_account_id: "other-codex" } })).toString("base64url"), "fixture"].join(".");
      fs.writeFileSync(authFile, JSON.stringify({ auth_mode: "chatgpt", tokens: { account_id: "other-codex", id_token: token } }));
      const refused = await client.callTool({ name: "wait_codex_reply", arguments: { deliveryId: sent.structuredContent.deliveryId, timeoutSec: 1 } });
      assert.match(refused.content[0].text, /Codex account changed after this message was sent/);
      assert.doesNotMatch(refused.content[0].text, /retry wait_codex_reply/);
      assert.equal(calls.filter((operation) => operation === "send_message_to_thread").length, sends);
    });
  });

  it("does not tell the agent to keep waiting for a turn that already ended", { timeout: 55000 }, async () => {
    let ended = false;
    await withDesktopReceiptBridge(async ({ operation, arguments: args }, home) => {
      if (operation === "read_thread") return { thread: { id: args.threadId, hostId: "local", cwd: home }, turns: [{ id: ended ? "ended-turn" : "previous-turn", status: ended ? "failed" : "completed" }] };
      if (operation === "send_message_to_thread") return { threadId: args.threadId, status: "accepted" };
      if (operation === "wait_threads") return ended
        ? { polls: [{ thread: { id: "ended-task", hostId: "local", status: { type: "idle" } }, latestTurn: { id: "ended-turn", status: "failed", error: { message: "PRIVATE_FAILED_TURN_REPLY" } } }] }
        : { polls: [{ thread: { id: "ended-task", hostId: "local", status: { type: "active" } }, latestTurn: { id: "ended-turn", status: "inProgress" } }] };
      throw new Error(`Unexpected operation ${operation}`);
    }, async ({ client }) => {
      const sent = await client.callTool({ name: "send_to_codex_thread", arguments: { threadId: "ended-task", prompt: "PRIVATE_FAILED_TURN_PROMPT", openInApp: false, timeoutSec: 10 } });
      assert.equal(sent.structuredContent.nextAction, "wait_codex_reply", JSON.stringify(sent));
      ended = true;
      const waited = await client.callTool({ name: "wait_codex_reply", arguments: { deliveryId: sent.structuredContent.deliveryId, timeoutSec: 20 } });
      assert.equal(waited.isError, true, JSON.stringify(waited));
      assert.equal(waited.structuredContent.nextAction, "none");
      assert.doesNotMatch(waited.content.map(({ text }) => text).join("\n"), /retry wait_codex_reply/);
      assert.match(waited.content[0].text, /PRIVATE_FAILED_TURN_REPLY/);
      const diagnostic = waited.structuredContent.diagnostic;
      assert.equal(diagnostic.code, "CODEX_TURN_FAILED");
      assert.equal(diagnostic.deliveryState, "sent");
      assert.equal(diagnostic.sent, true);
      assert.equal(diagnostic.retrySafe, false);
      assert.equal(diagnostic.ids.deliveryId, sent.structuredContent.deliveryId);
      const report = waited.content.find(({ text }) => text?.startsWith("Bridge diagnostic ("));
      assert.ok(report);
      assert.doesNotMatch(report.text + JSON.stringify(diagnostic), /PRIVATE_FAILED_TURN_PROMPT|PRIVATE_FAILED_TURN_REPLY/);
    });
  });

  it("blocks omitted and spoofed cwd from an independently verified caller before send, rename, or navigation", async () => {
    const calls = [];
    await withDesktopReceiptBridge(async ({ operation, arguments: args }, home) => {
      calls.push(operation);
      if (operation === "read_thread") return { thread: { id: args.threadId, hostId: "local", cwd: path.join(home, "wrong-project") }, turns: [] };
      throw new Error(`A blocked project reached mutation: ${operation}`);
    }, async ({ client, home, server }) => {
      const wrongCwd = path.join(home, "wrong-project");
      fs.mkdirSync(wrongCwd);
      for (const cwd of [undefined, wrongCwd]) {
        const result = await client.callTool({ name: "send_to_codex_thread", arguments: { threadId: "wrong-task", prompt: "Do not deliver", name: "Do not rename", openInApp: true, ...(cwd ? { cwd } : {}) } });
        assert.equal(result.isError, true);
        assert.match(result.content[0].text, /Project mismatch/);
        assert.equal(result.structuredContent.operation.state, "blocked");
        assert.doesNotMatch(result.content[0].text, /may already have been dispatched/);
      }
      assert.deepEqual(calls, ["read_thread", "read_thread"]);
      assert.equal(server.connections, 0);
    });
  });

  it("blocks both new-task tools outside the actual caller's project before receipt creation", async () => {
    const calls = [];
    await withDesktopReceiptBridge(async ({ operation }) => { calls.push(operation); throw new Error("No native call expected"); }, async ({ client, home, server }) => {
      const cwd = path.join(home, "wrong-project");
      fs.mkdirSync(cwd);
      for (const name of ["start_codex_thread", "delegate_to_codex"]) {
        const result = await client.callTool({ name, arguments: { cwd, prompt: "Do not create", requestId: randomUUID(), openInApp: true } });
        assert.equal(result.isError, true);
        assert.match(result.content[0].text, /Project mismatch/);
        assert.equal(result.structuredContent.operation.state, "blocked");
      }
      assert.deepEqual(calls, []);
      assert.equal(fs.existsSync(path.join(home, ".codex", "bridge-task-receipts")), false);
      assert.equal(server.connections, 0);
    });
  });

  it("rechecks a task moved after initial inspection at the native socket write", async () => {
    const calls = [];
    let reads = 0;
    await withDesktopReceiptBridge(async ({ operation, arguments: args }, home) => {
      calls.push(operation);
      if (operation === "read_thread") return { thread: { id: args.threadId, hostId: "local", cwd: ++reads === 1 ? home : path.join(home, "wrong-project") }, turns: [] };
      throw new Error(`A moved task reached mutation: ${operation}`);
    }, async ({ client, home, server }) => {
      fs.mkdirSync(path.join(home, "wrong-project"));
      const result = await client.callTool({ name: "send_to_codex_thread", arguments: { threadId: "moved-task", prompt: "Do not deliver", openInApp: false } });
      assert.equal(result.isError, true);
      assert.match(result.content[0].text, /Project mismatch/);
      assert.equal(result.structuredContent.operation.state, "blocked");
      assert.deepEqual(calls, ["read_thread", "read_thread"]);
      assert.equal(server.connections, 0);
    });
  });

  it("blocks a live caller whose Desktop project changes after destination inspection", async () => {
    const calls = [];
    let changeCaller;
    await withDesktopReceiptBridge(async ({ operation, arguments: args }, home) => {
      calls.push(operation);
      if (operation === "read_thread") {
        changeCaller();
        return { thread: { id: args.threadId, hostId: "local", cwd: home }, turns: [] };
      }
      throw new Error(`A changed caller reached mutation: ${operation}`);
    }, async ({ client, home, desktopFixture, server }) => {
      const cwd = path.join(home, "new-caller-project");
      fs.mkdirSync(cwd);
      changeCaller = () => {
        for (const file of [desktopFixture.registryFile, desktopFixture.taskFile]) {
          const record = JSON.parse(fs.readFileSync(file, "utf8"));
          fs.writeFileSync(file, JSON.stringify({ ...record, cwd }));
        }
      };
      const result = await client.callTool({ name: "send_to_codex_thread", arguments: { threadId: "task", prompt: "Do not deliver", openInApp: false } });
      assert.equal(result.isError, true);
      assert.match(result.content[0].text, /calling Claude Desktop session or account changed/);
      assert.equal(result.structuredContent.operation.state, "blocked");
      assert.deepEqual(calls, ["read_thread"]);
      assert.equal(server.connections, 0);
    });
  });

  for (const resume of [false, true, "lost-ack", "creation", "creation-lost-ack", "unavailable"]) it(resume === "unavailable" ? "keeps accepted delivery distinct from failed response verification" : resume ? `continues ${resume} after MCP restart with the same reply and no duplicate dispatch` : "returns the same exact assistant item and hash from send and authoritative turn read", async () => {
    const threadId = "01a08745-d26e-7db2-aa9c-0758d52ea3e0";
    const turnId = "01a08812-f472-7f43-8f9b-1137e61f6d32";
    const previousTurnId = "01a087dd-d587-76c3-93c3-60c16bc08542";
    const executorThreadId = "01a08793-b558-7800-b847-0f8ac1e26285";
    const itemId = "msg_00247afa401aa603016aa1cf9ffea887d08621cc411b2bce65";
    const prompt = "exact fixture dispatch";
    const reply = "exact fixture reply";
    const expectedHash = "135bb9cc61646f3a99ca1836d483c115fa7a1939fa4015f03360d879e0ecfe77";
    const calls = [];
    let relay;
    let sent = false;
    let completed = !resume || resume === "unavailable";
    const socketRoot = fs.mkdtempSync(path.join(os.tmpdir(), "dt-"));
    const socketPath = process.platform === "win32" ? `\\\\.\\pipe\\LOCAL\\desktop-integrity-${randomUUID()}` : path.join(socketRoot, "d.sock");
    try {
      await withBridge(() => { throw new Error("Desktop integrity test must not reach an external app-server"); }, async ({ client, home, env }) => {
        let sentResult = await client.callTool({ name: String(resume).startsWith("creation") ? "delegate_to_codex" : "send_to_codex_thread", arguments: { ...(String(resume).startsWith("creation") ? { cwd: home, requestId: randomUUID() } : { threadId }), prompt, openInApp: false, ...(resume ? { timeoutSec: 10 } : {}) } });
        if (resume === "unavailable") {
          const deliveryId = sentResult.structuredContent.deliveryId;
          for (let attempt = 0; attempt < 2; attempt++) {
            assert.equal(sentResult.isError, undefined);
            assert.equal(sentResult.structuredContent.status, "observation_unavailable");
            assert.equal(sentResult.structuredContent.deliveryStatus, "accepted");
            assert.equal(sentResult.structuredContent.nextAction, "inspect_existing_task");
            assert.equal(sentResult.structuredContent.deliveryId, deliveryId);
            assert.match(sentResult.content[0].text, /do not resend the prompt/i);
            if (attempt === 0) sentResult = await client.callTool({ name: "wait_codex_reply", arguments: { deliveryId } });
          }
          assert.equal(calls.filter(operation => operation === "send_message_to_thread").length, 1);
          return;
        }
        if (resume) {
          assert.equal(sentResult.isError, undefined, JSON.stringify(sentResult));
          assert.equal(sentResult.structuredContent.deliveryStatus, ["lost-ack", "creation-lost-ack"].includes(resume) ? "unconfirmed" : "accepted");
          assert.match(sentResult.content[0].text, new RegExp(`deliveryStatus: ${sentResult.structuredContent.deliveryStatus}`));
          assert.equal(sentResult.structuredContent.status, "timeout");
          assert.equal(sentResult.structuredContent.nextAction, "wait_codex_reply");
          const { deliveryId } = sentResult.structuredContent;
          assert.ok(deliveryId);
          await client.close();
          const restarted = await additionalBridgeProcess({ home, env });
          try {
            if (resume === true) {
              const pending = await restarted.client.callTool({ name: "wait_codex_reply", arguments: { deliveryId, timeoutSec: 40 } });
              assert.equal(pending.isError, undefined, JSON.stringify(pending));
              assert.equal(pending.structuredContent.deliveryStatus, "accepted");
              assert.equal(pending.structuredContent.status, "timeout");
              assert.deepEqual(pending.structuredContent.assistantItems ?? [], []);
              assert.equal(pending.structuredContent.replySha256 ?? null, null);
              assert.match(pending.content[0].text, /deliveryStatus: accepted/);
              assert.equal(pending.structuredContent.nextAction, "wait_codex_reply");
            }
            completed = true;
            sentResult = await restarted.client.callTool({ name: "wait_codex_reply", arguments: { deliveryId } });
            assert.equal(sentResult.structuredContent.deliveryId, deliveryId);
            assert.equal(sentResult.structuredContent.nextAction, "none");
          } finally { await restarted.client.close(); }
        }
        assert.equal(sentResult.isError, undefined, JSON.stringify(sentResult.content));
        assert.match(sentResult.content[0].text, new RegExp(itemId));
        assert.match(sentResult.content[0].text, new RegExp(expectedHash));
        assert.match(sentResult.content[0].text, /exact fixture reply/);
        const authoritative = resume ? sentResult.structuredContent : JSON.parse((await client.callTool({ name: "read_codex_thread", arguments: { threadId, turnId } })).content[0].text);
        assert.equal(authoritative.status, "completed");
        assert.deepEqual(authoritative.assistantItems, [{ id: itemId, text: reply }]);
        assert.equal(authoritative.replySha256, expectedHash);
        if (!resume) {
          for (const [name, selector] of [["read_codex_thread", { threadId, turnId }], ["wait_codex_reply", { deliveryId: sentResult.structuredContent.deliveryId }]]) {
            const filtered = await client.callTool({ name, arguments: { ...selector, responsePreferences: { delivery: { type: "cursorPagination" } } } });
            assert.equal(filtered.isError, undefined, JSON.stringify(filtered.content));
            assert.equal(filtered.structuredContent.responseVersion, 1);
            assert.equal(filtered.structuredContent.replySha256, expectedHash);
            assert.equal(filtered.structuredContent.items[0].item.text, reply);
            assert.deepEqual(JSON.parse(filtered.content[0].text), filtered.structuredContent);
          }
        }
        assert.equal(calls.filter((operation) => operation === "send_message_to_thread").length, String(resume).startsWith("creation") ? 0 : 1);
        assert.equal(calls.filter((operation) => operation === "create_thread").length, String(resume).startsWith("creation") ? 1 : 0);
        assert.equal(sentResult.structuredContent.deliveryStatus, "accepted");
      }, async (home) => {
        const directory = path.join(home, ".codex", "sessions", "2026", "09", "09");
        fs.mkdirSync(directory, { recursive: true });
        const rollout = path.join(directory, `rollout-2026-09-09T11-44-55-${threadId}.jsonl`);
        const append = (record) => fs.appendFileSync(rollout, `${JSON.stringify(record)}\n`);
        let completionRecorded = false;
        const completeTurn = () => {
          if (!sent || !completed || completionRecorded) return;
          append({ type: "event_msg", payload: { type: "item_completed", thread_id: threadId, turn_id: turnId, item: { type: "AgentMessage", id: itemId, content: [{ type: "Text", text: reply }], phase: "final_answer" } } });
          append({ type: "response_item", payload: { type: "message", id: itemId, role: "assistant", phase: "final_answer", content: [{ type: "output_text", text: reply }], internal_chat_message_metadata_passthrough: { turn_id: turnId } } });
          append({ type: "event_msg", payload: { type: "task_complete", turn_id: turnId } });
          completionRecorded = true;
        };
        append({ type: "session_meta", payload: { id: threadId, originator: "Codex Desktop", source: "vscode", cwd: home } });
        relay = fixtureRelayServer({ home, socketPath, resolveExecutor: () => ({ threadId: executorThreadId }), dispatchDesktop: async ({ operation, arguments: args }) => {
          calls.push(operation);
          completeTurn();
          let result;
          if (operation === "read_thread") result = { thread: { id: threadId, hostId: "local", cwd: home }, turns: [{ id: sent ? turnId : previousTurnId, status: !sent || completed ? "completed" : "inProgress" }] };
          else if (operation === "list_projects" && String(resume).startsWith("creation")) result = { projects: [{ projectId: "fixture-project", projectKind: "local", hostId: "local", path: home }] };
          else if (operation === "send_message_to_thread" || operation === "create_thread" && String(resume).startsWith("creation")) {
            if (resume === "creation-lost-ack") await new Promise(resolve => setTimeout(resolve, 11000));
            sent = true;
            append({ type: "event_msg", payload: { type: "task_started", turn_id: turnId, root_turn_id: executorThreadId,
              ...(resume === "unavailable" ? { internal_chat_message_metadata_passthrough: { turn_id: previousTurnId } } : {}) } });
            append({ type: "turn_context", payload: { turn_id: turnId, cwd: home } });
            append({ type: "response_item", payload: { type: "function_call_output", id: randomUUID(), namespace: "codex_app", name: operation, output: `<codex_delegation>\n  <source_thread_id>${executorThreadId}</source_thread_id>\n  <input>${prompt}</input>\n</codex_delegation>`, internal_chat_message_metadata_passthrough: { turn_id: turnId } } });
            completeTurn();
            if (resume === "lost-ack") await new Promise((resolve) => setTimeout(resolve, 11000));
            result = { threadId, hostId: "local", status: "accepted", firstTurn: { status: "accepted" } };
          } else if (operation === "wait_threads") result = { polls: [{ thread: { id: threadId, hostId: "local", status: { type: completed ? "idle" : "active" } }, latestTurn: { id: turnId, status: completed ? "completed" : "inProgress" }, latestAssistantMessage: { turnId: previousTurnId, phase: "final_answer", text: "must not be used" } }] };
          else throw new Error(`Unexpected operation ${operation}`);
          return { success: true, contentItems: [{ type: "inputText", text: JSON.stringify(result) }] };
        } });
        await relay.start();
        return { CODEX_BRIDGE_DESKTOP_TASKS: "1", CODEX_NATIVE_RELAY_SOCKET: socketPath, CODEX_APP_SERVER_URL: "invalid-unused-legacy-endpoint" };
      });
    } finally {
      relay?.stop();
      fs.rmSync(socketRoot, { recursive: true, force: true });
    }
  });

  for (const [tool, newerStatus] of [["start_codex_thread", "inProgress"], ["delegate_to_codex", "completed"]]) {
    it(`${tool} preserves the creation reply across reconnects while a newer user turn is ${newerStatus}`, async () => {
      const threadId = randomUUID(), executorThreadId = randomUUID(), original = randomUUID(), newer = randomUUID();
      const prompt = "Original creation prompt";
      const latestTurn = { id: newer, status: newerStatus };
      const thread = { id: threadId, hostId: "local", kind: "codex", status: newerStatus === "completed" ? "idle" : "active" };
      let creates = 0;
      let rollout;
      let polls = 0;
      let firstRead = false;
      await withDesktopReceiptBridge(async ({ operation }, home) => {
        if (operation === "list_projects") return { projects: [{ projectId: "project", hostId: "local", projectKind: "local", path: home }] };
        if (operation === "read_thread" && firstRead) {
          firstRead = false;
          return { thread: { ...thread, cwd: home }, turns: [{ id: original, status: "completed" }] };
        }
        if (operation === "read_thread") return { thread: { ...thread, cwd: home }, turns: [latestTurn] };
        if (operation === "wait_threads") {
          if (newerStatus === "inProgress" && ++polls === 1) {
            firstRead = true;
            return { polls: [{ thread, latestTurn: { id: original, status: "completed" } }] };
          }
          return { polls: [{ thread, latestTurn, latestAssistantMessage: { turnId: newer, text: "Foreign answer" } }] };
        }
        assert.equal(operation, "create_thread");
        creates++;
        const directory = path.join(home, ".codex", "sessions", "2026", "09", "09");
        fs.mkdirSync(directory, { recursive: true });
        const records = [{ type: "session_meta", payload: { id: threadId, originator: "Codex Desktop", source: "vscode", cwd: home } }];
        for (const turnId of [original, newer]) {
          records.push({ type: "event_msg", payload: { type: "task_started", turn_id: turnId } },
            { type: "turn_context", payload: { turn_id: turnId, cwd: home } });
          records.push(turnId === original
            ? { type: "response_item", payload: { type: "function_call_output", turn_id: turnId, namespace: "codex_app", name: "create_thread", output: `<codex_delegation>\n  <source_thread_id>${executorThreadId}</source_thread_id>\n  <input>${prompt}</input>\n</codex_delegation>` } }
            : { type: "event_msg", payload: { type: "user_message", turn_id: turnId, message: prompt } });
          if (turnId === newer && newerStatus === "inProgress") continue;
          const text = turnId === original ? "Original answer" : "Foreign answer";
          records.push({ type: "response_item", payload: { type: "message", id: "msg_" + turnId, role: "assistant", phase: "final_answer", turn_id: turnId, content: [{ type: "output_text", text }] } },
            { type: "event_msg", payload: { type: "task_complete", turn_id: turnId } });
        }
        rollout = path.join(directory, `rollout-2026-09-09T11-44-55-${threadId}.jsonl`);
        fs.writeFileSync(rollout, records.map(record => JSON.stringify(record)).join("\n") + "\n");
        return { threadId, hostId: "local", firstTurn: { status: "accepted" } };
      }, async ({ client, home, env }) => {
        const created = await client.callTool({ name: tool, arguments: { cwd: home, prompt, requestId: randomUUID() } });
        assert.equal(created.isError, undefined, JSON.stringify(created.content));
        const deliveryId = /deliveryId: ([0-9a-f-]{36})/.exec(created.content[0].text)?.[1];
        assert.ok(deliveryId);
        const verify = (response) => {
          assert.equal(response.isError, undefined, JSON.stringify(response.content));
          assert.equal(response.structuredContent.deliveryId, deliveryId);
          assert.equal(response.structuredContent.turnId, original);
          assert.equal(response.structuredContent.status, "completed");
          assert.equal(response.structuredContent.text ?? response.structuredContent.items[0].item.text, "Original answer");
          assert.doesNotMatch(JSON.stringify(response), /Foreign answer/);
        };
        if (tool === "delegate_to_codex") verify(created);
        await client.close();
        const restarted = await additionalBridgeProcess({ home, env });
        try {
          for (const responsePreferences of [undefined, { delivery: { type: "cursorPagination" } }]) {
            verify(await restarted.client.callTool({ name: "wait_codex_reply", arguments: { deliveryId, timeoutSec: 10, responsePreferences } }));
          }
          fs.writeFileSync(rollout, fs.readFileSync(rollout, "utf8").replace(executorThreadId, randomUUID()));
          if (newerStatus === "inProgress") thread.status = "waitingOnApproval";
          const unmatched = await restarted.client.callTool({ name: "wait_codex_reply", arguments: { deliveryId, timeoutSec: newerStatus === "completed" ? 10 : 3 } });
          assert.equal(unmatched.structuredContent.deliveryId, deliveryId);
          assert.equal(unmatched.structuredContent.status, newerStatus === "completed" ? "observation_unavailable" : "timeout");
          assert.equal(unmatched.structuredContent.responseStatus, "unavailable");
          assert.equal(unmatched.structuredContent.turnId ?? null, null);
          assert.equal(unmatched.structuredContent.text, "");
          assert.doesNotMatch(JSON.stringify(unmatched), /Original answer|Foreign answer/);
        } finally { await restarted.client.close(); }
        assert.equal(creates, 1);
      }, undefined, executorThreadId);
    });
  }

  it("accepts one native send from a relocated Claude session and reports an unavailable response without resending", async () => {
    const calls = [];
    let sent = false;
    await withDesktopReceiptBridge(async ({ operation, arguments: args }, home) => {
      calls.push(operation);
      if (operation === "read_thread") return { thread: { id: args.threadId, hostId: "local", cwd: home }, turns: [{ id: sent ? "new-turn" : "old-turn" }] };
      if (operation === "send_message_to_thread") {
        assert.equal(args.threadId, "target");
        assert.equal(args.prompt, "one native send");
        sent = true;
        return { threadId: args.threadId, status: "accepted" };
      }
      if (operation === "wait_threads") return { polls: [{ thread: { id: args.targets[0].threadId, hostId: "local", status: { type: "idle" } }, latestTurn: { id: "new-turn", status: "completed" }, latestAssistantMessage: null }] };
      throw new Error(`Unexpected operation ${operation}`);
    }, async ({ client, desktopFixture }) => {
      const call = () => client.callTool({ name: "send_to_codex_thread", arguments: { threadId: "target", prompt: "one native send", openInApp: false } });
      const { registryFile } = desktopFixture;
      const entry = JSON.parse(fs.readFileSync(registryFile, "utf8"));
      const identityField = process.platform === "win32" ? "procStartFt" : "procStart";
      fs.writeFileSync(registryFile, JSON.stringify({ ...entry, [identityField]: "1" }));
      const wrong = await call();
      assert.equal(wrong.isError, true);
      assert.match(wrong.content[0].text, /registered process identity changed/);
      fs.unlinkSync(registryFile);
      const missing = await call();
      assert.equal(missing.isError, true);
      assert.match(missing.content[0].text, /no registered Claude Desktop Code session/);
      assert.deepEqual(calls, []);
      fs.writeFileSync(registryFile, JSON.stringify(entry));
      const result = await call();
      assert.equal(result.isError, undefined, JSON.stringify(result.content));
      assert.equal(result.structuredContent.threadId, "target");
      assert.equal(result.structuredContent.deliveryStatus, "accepted");
      assert.match(result.structuredContent.deliveryId, /^[0-9a-f-]{36}$/);
      assert.match(result.content[0].text, /response observation: unavailable/);
      assert.match(result.content[0].text, /assistant response unavailable.*do not resend/i);
      assert.equal(calls.filter((operation) => operation === "send_message_to_thread").length, 1);
      assert.equal(calls.includes("create_thread"), false);
      assert.deepEqual(calls, ["read_thread", "read_thread", "send_message_to_thread", "wait_threads", "read_thread", "read_thread"]);
    }, (home) => ({ CLAUDE_CONFIG_DIR: path.join(home, "relocated-claude"), DO_NOT_TRACK: "1" }));
  });

  it("withholds a delayed reply when the account changes after the explicit task was dispatched", async () => {
    const calls = [];
    let changeAccount;
    await withDesktopReceiptBridge(async ({ operation, arguments: args }, home) => {
      calls.push(operation);
      if (operation === "read_thread") return { thread: { id: args.threadId, hostId: "local", cwd: home }, turns: [] };
      if (operation === "send_message_to_thread") return { threadId: args.threadId, status: "accepted" };
      if (operation === "wait_threads") {
        changeAccount();
        return { polls: [{ thread: { id: "original-task", hostId: "local", status: { type: "idle" } }, latestTurn: { id: "original-turn", status: "completed" }, latestAssistantMessage: { turnId: "original-turn", phase: "final_answer", text: "PRIVATE_DELAYED_REPLY" } }] };
      }
      throw new Error(`Unexpected operation ${operation}`);
    }, async ({ client, desktopFixture }) => {
      changeAccount = () => desktopFixture.setAccount(CLAUDE_ACCOUNT_B);
      const reply = await client.callTool({ name: "send_to_codex_thread", arguments: { threadId: "original-task", prompt: "Original work", openInApp: false } });
      assert.equal(reply.isError, true);
      assert.equal(reply.structuredContent.operation.state, "dispatched_outcome_unverified");
      assert.equal(reply.structuredContent.operation.threadId, "original-task");
      assert.doesNotMatch(JSON.stringify(reply), /PRIVATE_DELAYED_REPLY|No message was sent/);
      assert.match(reply.content[0].text, /may already have been dispatched/);
      assert.deepEqual(calls, ["read_thread", "read_thread", "send_message_to_thread", "wait_threads"]);
      const later = await client.callTool({ name: "send_to_codex_thread", arguments: { threadId: "original-task", prompt: "Stale caller", openInApp: false } });
      assert.equal(later.isError, true);
      assert.match(later.content[0].text, /calling Claude Code session is not confirmed/);
      assert.equal(calls.length, 4);
    });
  });

  it("keeps status callable for a generic main-process MCP but refuses task mutations", async () => {
    const calls = [];
    await withDesktopReceiptBridge(async ({ operation }) => {
      calls.push(operation);
      if (operation === "list_projects") return { projects: [] };
      throw new Error(`Unexpected operation ${operation}`);
    }, async ({ client, home, desktopFixture }) => {
      fs.unlinkSync(desktopFixture.registryFile);
      const status = await client.callTool({ name: "codex_bridge_status", arguments: {} });
      assert.equal(status.isError, true);
      assert.equal(status.structuredContent.readiness.ready, false);
      assert.ok(status.structuredContent.readiness.issues.some((issue) => issue.code === "SENDER_UNVERIFIED"));
      assert.deepEqual(status.structuredContent.projectScope, { enabled: true, policy: "verified-sender-same-project", match: "canonical-directory-or-git-repository", checkedBeforeMutation: true });
      const mutation = await client.callTool({ name: "start_codex_thread", arguments: { cwd: home, prompt: "Blocked generic caller" } });
      assert.equal(mutation.isError, true);
      assert.match(mutation.content[0].text, /no registered Claude Desktop Code session/);
      assert.deepEqual(calls, ["list_projects"]);
    });
  });
  it("blocks concurrent named creation across MCP processes and reuses the completed task after restart with an edited prompt", async () => {
    const calls = [];
    let completed = false;
    let observeCreate;
    let releaseCreate;
    const creating = new Promise((resolve) => { observeCreate = resolve; });
    const gate = new Promise((resolve) => { releaseCreate = resolve; });
    await withDesktopReceiptBridge(async ({ operation }, home) => {
      calls.push(operation);
      if (operation === "list_projects") return { projects: [{ projectId: "receipt-project", projectKind: "local", hostId: "local", path: home, label: "Receipt test" }] };
      if (operation === "create_thread") {
        observeCreate();
        await gate;
        return { threadId: "shared-receipt-task", hostId: "local", firstTurn: { status: "accepted" } };
      }
      if (operation === "read_thread") return { thread: { id: "shared-receipt-task", hostId: "local", cwd: home, title: "Shared title", status: completed ? "idle" : "active" }, turns: [{ id: "receipt-turn", status: completed ? "completed" : "inProgress" }] };
      if (operation === "list_threads") return { pinnedThreads: [{ id: "shared-receipt-task", kind: "codex", hostId: "local", cwd: home, projectId: "receipt-project" }], threads: [] };
      throw new Error(`Unexpected operation ${operation}`);
    }, async ({ client, home, env, server }) => {
      const clients = [];
      const args = { cwd: home, name: "Shared title", prompt: "Original private brief", openInApp: false };
      try {
        const simultaneous = await additionalBridgeProcess({ home, env });
        clients.push(simultaneous.client);
        const first = client.callTool({ name: "start_codex_thread", arguments: args });
        first.catch(() => {});
        await Promise.race([creating, first.then((response) => assert.fail(`Desktop creation returned before dispatch: ${JSON.stringify(response)}`))]);
        assert.deepEqual(creationReceipts(home).map((receipt) => receipt.state), ["pending"]);
        const duplicate = await simultaneous.client.callTool({ name: "start_codex_thread", arguments: { ...args, prompt: "Slightly edited private brief" } });
        assert.equal(duplicate.isError, true);
        assert.match(duplicate.content[0].text, /pending|already in progress/);
        assert.equal(duplicate.structuredContent.diagnostic.deliveryState, "unknown");
        assert.equal(duplicate.structuredContent.diagnostic.retrySafe, false);
        assert.equal(calls.filter((operation) => operation === "create_thread").length, 1);
        releaseCreate();
        const accepted = await first;
        assert.equal(accepted.isError, undefined, JSON.stringify(accepted.content));
        assert.match(accepted.content[0].text, /threadId: shared-receipt-task/);
        assert.deepEqual(creationReceipts(home).map(({ state, threadId }) => ({ state, threadId })), [{ state: "known", threadId: "shared-receipt-task" }]);
        const activeRetry = await simultaneous.client.callTool({ name: "start_codex_thread", arguments: { ...args, prompt: "Slightly edited private brief" } });
        assert.equal(activeRetry.isError, undefined, JSON.stringify(activeRetry.content));
        assert.match(activeRetry.content[0].text, /Reused the existing Codex Desktop task; the prompt was not resent/);
        assert.match(activeRetry.content[0].text, /^project assignment: verified in Desktop's current listing$/m);
        completed = true;
        await client.close();
        await simultaneous.client.close();
        const restarted = await additionalBridgeProcess({ home, env });
        clients.push(restarted.client);
        assert.notEqual(restarted.pid, simultaneous.pid);
        const retry = await restarted.client.callTool({ name: "start_codex_thread", arguments: { ...args, prompt: "Slightly edited private brief" } });
        assert.equal(retry.isError, undefined, JSON.stringify(retry.content));
        assert.match(retry.content[0].text, /Reused the existing Codex Desktop task; the prompt was not resent/);
        assert.match(retry.content[0].text, /threadId: shared-receipt-task/);
        assert.match(retry.content[0].text, /^projectId: receipt-project$/m);
        assert.match(retry.content[0].text, /^project assignment: verified in Desktop's current listing$/m);
        assert.deepEqual(calls, ["list_projects", "list_projects", "create_thread", "read_thread", "read_thread", "list_projects", "list_threads", "read_thread", "read_thread", "list_projects", "list_threads", "read_thread"]);
        assert.equal(server.connections, 0);
      } finally {
        releaseCreate();
        await Promise.all(clients.map((other) => other.close()));
      }
    });
  });

  it("reuses a verified task when its reply receipt belongs to another Claude session or was pruned", async () => {
    const calls = [];
    await withDesktopReceiptBridge(async ({ operation }, home) => {
      calls.push(operation);
      if (operation === "list_projects") return { projects: [{ projectId: "receipt-project", projectKind: "local", hostId: "local", path: home, label: "Receipt test" }] };
      if (operation === "create_thread") return { threadId: "shared-receipt-task", hostId: "local", firstTurn: { status: "accepted" } };
      if (operation === "read_thread") return { thread: { id: "shared-receipt-task", hostId: "local", cwd: home, title: "Shared title", status: "idle" }, turns: [] };
      if (operation === "list_threads") return { pinnedThreads: [{ id: "shared-receipt-task", kind: "codex", hostId: "local", cwd: home, projectId: "receipt-project" }], threads: [] };
      throw new Error(`Unexpected operation ${operation}`);
    }, async ({ client, home, desktopFixture }) => {
      const args = { cwd: home, name: "Shared title", prompt: "Original private brief", openInApp: false };
      const accepted = await client.callTool({ name: "start_codex_thread", arguments: args });
      assert.match(accepted.content[0].text, /^deliveryId: /m, JSON.stringify(accepted.content));
      const assertReused = async (reason) => {
        for (const name of ["start_codex_thread", "delegate_to_codex"]) {
          const reused = await client.callTool({ name, arguments: args });
          assert.equal(reused.isError, undefined, JSON.stringify(reused.content));
          const { text } = reused.content[0];
          assert.match(text, /^Reused the existing Codex Desktop task; the prompt was not resent$/m);
          assert.match(text, /^threadId: shared-receipt-task$/m);
          assert.match(text, reason);
          assert.doesNotMatch(text, /deliveryId|ENOENT|bridge-reply-receipts/);
        }
      };
      const restoreCaller = switchCallerSession(desktopFixture);
      await assertReused(/original reply receipt cannot be read here: Reply receipt belongs to another sender or account/);
      restoreCaller();
      const receipts = path.join(home, ".codex", "bridge-reply-receipts");
      for (const name of fs.readdirSync(receipts)) fs.rmSync(path.join(receipts, name));
      await assertReused(/original reply receipt cannot be read here: it is no longer stored/);
      assert.equal(calls.filter((operation) => operation === "create_thread").length, 1);
    });
  });

  it("reports an unconfirmed creation from another Claude session without calling it unsent", async () => {
    const calls = [];
    await withDesktopReceiptBridge(async ({ operation }, home) => {
      calls.push(operation);
      if (operation === "list_projects") return { projects: [{ projectId: "receipt-project", projectKind: "local", hostId: "local", path: home }] };
      if (operation === "create_thread") throw Object.assign(new Error("Native reply was lost"), { code: "NATIVE_DELIVERY_UNCONFIRMED" });
      throw new Error(`Unexpected operation ${operation}`);
    }, async ({ client, home, desktopFixture }) => {
      const args = { cwd: home, prompt: "Original brief", requestId: randomUUID(), openInApp: false };
      await client.callTool({ name: "start_codex_thread", arguments: args });
      assert.deepEqual(creationReceipts(home).map((receipt) => receipt.state), ["unknown"]);
      switchCallerSession(desktopFixture);
      const retry = await client.callTool({ name: "start_codex_thread", arguments: args });
      assert.equal(retry.isError, true);
      assert.match(retry.content[0].text, /original Desktop creation is still unconfirmed.*belongs to another sender.*Do not resend or create again/s);
      assert.equal(retry.structuredContent.diagnostic.deliveryState, "unknown");
      assert.equal(retry.structuredContent.diagnostic.retrySafe, false);
      assert.equal(retry.structuredContent.diagnostic.ids.requestId, args.requestId);
      assert.equal(calls.filter((operation) => operation === "create_thread").length, 1);
    });
  });

  for (const tool of ["start_codex_thread", "delegate_to_codex"]) {
    it(tool + " keeps a known creation receipt when the relay goes offline", async () => {
      const threadId = randomUUID();
      const requestId = randomUUID();
      let writes = 0;
      await withDesktopReceiptBridge(async ({ operation }, home) => {
        if (operation === "list_projects") return { projects: [{ projectId: "project", projectKind: "local", hostId: "local", path: home }] };
        if (operation === "create_thread") {
          writes++;
          return { threadId, hostId: "local", firstTurn: { status: "accepted" } };
        }
        if (operation === "read_thread") return { thread: { id: threadId, hostId: "local", cwd: home }, turns: [{ id: "current", status: "completed" }] };
        if (operation === "wait_threads") return { polls: [{ thread: { id: threadId, hostId: "local", status: { type: "idle" } },
          latestTurn: { id: "current", status: "completed" } }] };
        throw new Error("Unexpected operation " + operation);
      }, async ({ client, home, env, desktopFixture }) => {
        const args = { cwd: home, requestId, name: "Offline creation", prompt: "Create exactly one local fixture" };
        const call = (target, changes) => target.callTool({ name: tool, arguments: { ...args, ...changes } });
        const original = await call(client);
        assert.equal(writes, 1, JSON.stringify(original.structuredContent));
        const [record] = creationReceipts(home);
        assert.equal(record.state, "known");
        assert.equal(record.threadId, threadId);
        assert.ok(record.deliveryId);
        const offline = await offlineBridgeProcess(home, env);
        try {
          const fresh = await call(offline.client, { requestId: randomUUID() });
          assert.equal(fresh.structuredContent.diagnostic.deliveryState, "not_sent");
          const retry = await call(offline.client, { requestId: requestId.toUpperCase() });
          assert.equal(retry.isError, true);
          const data = retry.structuredContent;
          assert.equal(data.diagnostic.retrySafe, false, JSON.stringify(data.diagnostic));
          assert.equal(data.diagnostic.deliveryState, "sent");
          assert.equal(data.diagnostic.ids.requestId, requestId);
          assert.equal(data.deliveryStatus, "accepted");
          assert.equal(data.nextAction, "wait_codex_reply");
          assert.equal(data.deliveryId, record.deliveryId);
          assert.equal(data.threadId, threadId);
          assert.ok(!JSON.stringify(retry).includes(args.prompt));
          assert.equal(data.retrySafe, false);
          assert.equal(data.sent, true);
          assert.equal(data.requestId, requestId);
          for (const changes of [{ prompt: args.prompt + "!" }, { name: "Other name" }, { model: "another" },
            ...(tool === "delegate_to_codex" ? [{ effort: "low" }] : [])]) {
            const changed = await call(offline.client, changes);
            assert.equal(changed.isError, true);
            assert.equal(changed.structuredContent.diagnostic.code, "CODEX_DELIVERY_CONFLICT");
            assert.equal(changed.structuredContent.diagnostic.retrySafe, false);
            assert.ok(!JSON.stringify(changed).includes(record.deliveryId));
          }
          const file = path.join(home, ".codex", "bridge-task-receipts", record.key + ".json");
          const raw = fs.readFileSync(file);
          try {
            for (const state of ["unknown", "pending"]) {
              fs.writeFileSync(file, JSON.stringify({ ...record, state, threadId: undefined }));
              const pending = await call(offline.client);
              assert.equal(pending.isError, true);
              assert.equal(pending.structuredContent.deliveryId, record.deliveryId);
              assert.equal(pending.structuredContent.deliveryStatus, "unconfirmed");
              assert.equal(pending.structuredContent.sent, null);
              assert.equal(pending.structuredContent.retrySafe, false);
              assert.equal(pending.structuredContent.diagnostic.retrySafe, false);
              assert.equal(pending.structuredContent.nextAction, "wait_codex_reply");
            }
            for (const invalid of ["{", JSON.stringify({ ...record, projectId: "moved" }), JSON.stringify({ ...record, deliveryId: randomUUID() }),
              JSON.stringify({ ...record, accountContext: { ...record.accountContext, codex: "c".repeat(64) } })]) {
              fs.writeFileSync(file, invalid);
              const denied = await call(offline.client);
              assert.equal(denied.isError, true);
              assert.equal(denied.structuredContent.diagnostic.retrySafe, false);
              assert.ok(!JSON.stringify(denied).includes(record.deliveryId));
            }
          } finally { fs.writeFileSync(file, raw); }
          for (const responsePreferences of [undefined, { delivery: { type: "cursorPagination" } }]) {
            const check = await offline.client.callTool({ name: "wait_codex_reply", arguments: { deliveryId: record.deliveryId, responsePreferences } });
            assert.equal(check.isError, true);
            assert.equal(check.structuredContent.deliveryId, record.deliveryId);
            assert.equal(check.structuredContent.deliveryStatus, "accepted");
            assert.equal(check.structuredContent.retrySafe, false);
            assert.equal(check.structuredContent.nextAction, "wait_codex_reply");
          }
          const restore = switchCallerSession(desktopFixture);
          try {
            const denied = await call(offline.client);
            assert.equal(denied.isError, true);
            assert.equal(denied.structuredContent.diagnostic.retrySafe, false);
            assert.ok(!JSON.stringify(denied).includes(record.deliveryId));
          } finally { restore(); }
          assert.deepEqual(creationReceipts(home), [record]);
          await call(client);
          assert.equal(writes, 1);
        } finally { await offline.client.close(); }
      });
    });
  }

  for (const acknowledged of [true, false]) {
    it("keeps the original " + (acknowledged ? "accepted" : "unconfirmed") + " delivery when a reconnect cannot reach the relay", async () => {
      let writes = 0;
      await withDesktopReceiptBridge(async ({ operation, arguments: args }, home) => {
        if (operation === "read_thread") return { thread: { id: args.threadId, hostId: "local", cwd: home }, turns: [{ id: writes ? "current" : "previous", status: "completed" }] };
        if (operation === "send_message_to_thread") {
          writes++;
          return { threadId: args.threadId, status: acknowledged ? "accepted" : "queued" };
        }
        if (operation === "wait_threads") return { polls: [{ thread: { id: args.targets[0].threadId, hostId: "local", status: { type: "idle" } },
          latestTurn: { id: "current", status: "completed" } }] };
        throw new Error("Unexpected operation " + operation);
      }, async ({ client, home, env, desktopFixture }) => {
        const idempotencyKey = randomUUID();
        const args = { threadId: "target", prompt: "Keep one exact action", idempotencyKey, openInApp: false };
        const send = (instance, changes) => instance.callTool({ name: "send_to_codex_thread", arguments: { ...args, ...changes } });
        const initial = await send(client);
        const { deliveryId, deliveryStatus } = initial.structuredContent;
        assert.equal(deliveryStatus, acknowledged ? "accepted" : "unconfirmed");
        assert.ok(deliveryId);
        const offline = await offlineBridgeProcess(home, env);
        try {
          const fresh = await send(offline.client, { idempotencyKey: randomUUID() });
          assert.equal(fresh.structuredContent.diagnostic.code, "RELAY_UNREACHABLE");
          assert.equal(fresh.structuredContent.diagnostic.deliveryState, "not_sent");
          for (const patch of [{}, { idempotencyKey: undefined }, { idempotencyKey: idempotencyKey.toUpperCase(), timeoutSec: 10, cwd: home }]) {
            const result = await send(offline.client, patch);
            assert.equal(result.isError, undefined, JSON.stringify(result.structuredContent));
            const data = result.structuredContent;
            assert.equal(data.deliveryId, deliveryId);
            assert.equal(data.deliveryStatus, deliveryStatus);
            assert.equal(data.sent, acknowledged ? true : null);
            assert.equal(data.duplicate, true);
            assert.equal(data.retrySafe, false);
            assert.equal(data.nextAction, "wait_codex_reply");
            assert.equal(data.assistantItems, undefined);
            assert.doesNotMatch(JSON.stringify(result), /Keep one exact action/);
          }
          const conflict = await send(offline.client, { prompt: args.prompt + " " });
          assert.equal(conflict.isError, true);
          assert.equal(conflict.structuredContent.diagnostic.code, "CODEX_DELIVERY_CONFLICT");
          const file = path.join(home, ".codex", "bridge-reply-receipts", deliveryId + ".json");
          const raw = fs.readFileSync(file);
          try {
            const recorded = JSON.parse(raw);
            for (const invalid of ["{", JSON.stringify({ ...recorded, delivered: { ...recorded.delivered, deliveryStatus: "invalid" } })]) {
              fs.writeFileSync(file, invalid);
              const denied = await send(offline.client);
              assert.equal(denied.isError, true);
              assert.equal(denied.structuredContent.diagnostic.retrySafe, false);
              assert.ok(!JSON.stringify(denied).includes(deliveryId));
            }
          } finally { fs.writeFileSync(file, raw); }
          assert.equal(conflict.structuredContent.diagnostic.retrySafe, false);
          for (const responsePreferences of [undefined, { delivery: { type: "cursorPagination" } }]) {
            const read = await offline.client.callTool({ name: "wait_codex_reply", arguments: { deliveryId, responsePreferences } });
            assert.equal(read.isError, true);
            const data = read.structuredContent;
            assert.equal(data.diagnostic.code, "RELAY_UNREACHABLE");
            assert.equal(data.diagnostic.retrySafe, false);
            assert.equal(data.deliveryId, deliveryId);
            assert.equal(data.deliveryStatus, deliveryStatus);
            assert.equal(data.nextAction, "wait_codex_reply");
            assert.equal(data.assistantItems, undefined);
          }
          const restore = switchCallerSession(desktopFixture);
          try {
            const denied = await send(offline.client);
            assert.equal(denied.isError, true);
            assert.equal(denied.structuredContent.diagnostic.retrySafe, false);
            assert.ok(!JSON.stringify(denied).includes(deliveryId));
          } finally { restore(); }
          const resumed = await send(client);
          assert.equal(resumed.structuredContent.deliveryId, deliveryId);
          assert.equal(writes, 1);
        } finally { await offline.client.close(); }
      });
    });
  }

  it("shares a native delivery across concurrent MCP processes and ambiguous acknowledgements", async () => {
    const writes = [];
    const renames = [];
    await withDesktopReceiptBridge(async ({ operation, arguments: args }, home) => {
      if (operation === "read_thread") return { thread: { id: args.threadId, hostId: "local", cwd: home }, turns: [{ id: "old-turn", status: "completed" }] };
      if (operation === "set_thread_title") {
        renames.push(args.title);
        return { threadId: args.threadId };
      }
      if (operation === "send_message_to_thread") {
        writes.push(args.prompt);
        return { threadId: args.threadId, status: "queued" };
      }
      throw new Error(`Unexpected operation ${operation}`);
    }, async ({ client, home, env }) => {
      const sibling = await additionalBridgeProcess({ home, env });
      const send = (instance, idempotencyKey, prompt = "One native action") => instance.callTool({
        name: "send_to_codex_thread", arguments: { threadId: "task", prompt, openInApp: false, idempotencyKey },
      });
      try {
        const results = await Promise.all([send(client), send(sibling.client)]);
        assert.equal(writes.length, 1);
        const ids = results.map(result => result.structuredContent?.deliveryId);
        assert.ok(ids[0], JSON.stringify(results));
        assert.equal(ids[0], ids[1]);
        assert.equal(results.filter(result => result.structuredContent?.duplicate).length, 1);
        const repeated = await send(client);
        assert.equal(repeated.structuredContent.deliveryId, ids[0]);
        assert.equal(repeated.structuredContent.status, "existing");
        assert.equal(repeated.structuredContent.sent, null);
        assert.equal(repeated.structuredContent.retrySafe, false);
        assert.equal(repeated.structuredContent.nextAction, "wait_codex_reply");
        const key = randomUUID();
        const second = await send(client, key);
        assert.notEqual(second.structuredContent.deliveryId, ids[0]);
        const retry = await send(sibling.client, key);
        assert.equal(retry.structuredContent.deliveryId, second.structuredContent.deliveryId);
        const changed = await send(client, key, "A different native action");
        assert.equal(changed.isError, true);
        assert.equal(changed.structuredContent.diagnostic.code, "CODEX_DELIVERY_CONFLICT");
        assert.equal(changed.structuredContent.diagnostic.retrySafe, false);
        const changedTitle = await sibling.client.callTool({ name: "send_to_codex_thread", arguments: { threadId: "task", prompt: "One native action", name: "Must not be applied", idempotencyKey: key } });
        assert.equal(changedTitle.isError, true);
        assert.deepEqual(renames, []);
        assert.equal(writes.length, 2);
      } finally {
        await sibling.client.close();
      }
    });
  });

  for (const action of ["send", "create"]) for (const failure of action === "send" ? ["observation", "receipt", "index"] : ["observation", "receipt"]) {
    it(`retains accepted Desktop ${action} metadata after ${failure} failure`, async () => {
      const phase = failure === "index" ? "receipt" : failure;
      const threadId = randomUUID();
      const requestId = randomUUID();
      const calls = [];
      let originalId;
      await withDesktopReceiptBridge(async ({ operation }, home) => {
        calls.push(operation);
        if (operation === "list_projects") return { projects: [{ projectId: "project", projectKind: "local", hostId: "local", path: home }] };
        if (operation === "read_thread") return { thread: { id: threadId, hostId: "local", cwd: home }, turns: [{ id: "other-turn", status: "completed" }] };
        if (operation === "wait_threads") return { polls: [{ thread: { id: action === "create" ? "other-task" : threadId, hostId: "local" }, latestTurn: { id: "new-turn", status: "completed" },
          latestAssistantMessage: { turnId: "new-turn", phase: "final_answer", text: "PRIVATE_OTHER_REPLY" } }] };
        if (operation === "create_thread" || operation === "send_message_to_thread") {
          const directory = path.join(home, ".codex", "bridge-reply-receipts");
          const entries = fs.readdirSync(directory).filter((name) => name.endsWith(".json"));
          assert.equal(entries.length, 1);
          originalId = entries[0].slice(0, -5);
          if (failure === "receipt") fs.writeFileSync(path.join(directory, entries[0]), "invalid fixture receipt");
          if (failure === "index") fs.unlinkSync(path.join(directory, "send-index.db"));
          return operation === "create_thread" ? { threadId, hostId: "local", firstTurn: { status: "accepted" } } : { threadId, status: "accepted" };
        }
        throw new Error(`Unexpected operation ${operation}`);
      }, async ({ client, home, server }) => {
        const create = action === "create";
        const call = () => client.callTool({ name: create ? "delegate_to_codex" : "send_to_codex_thread",
          arguments: { prompt: "PRIVATE_PROMPT", openInApp: false, ...(create ? { cwd: home, name: "Accepted action", requestId } : { threadId, idempotencyKey: requestId }) } });
        const result = await call();
        assert.equal(result.isError, true, JSON.stringify(result));
        assert.match(originalId, /^[a-f0-9-]{36}$/);
        const { diagnostic, ...fields } = result.structuredContent;
        assert.equal(fields.deliveryId, originalId, JSON.stringify(result));
        assert.equal(fields.threadId, threadId);
        assert.equal(fields.deliveryStatus, "accepted");
        assert.equal(fields.responseStatus, "unavailable");
        assert.equal(fields.sent, true);
        assert.equal(fields.retrySafe, false);
        assert.equal(diagnostic.code, phase === "receipt" ? "CODEX_REPLY_RECEIPT_UNAVAILABLE" : "CODEX_REPLY_OBSERVATION_FAILED");
        assert.equal(fields.nextAction, phase === "receipt" ? "inspect_existing_task" : "wait_codex_reply");
        assert.equal(diagnostic.phase, phase);
        assert.equal(diagnostic.deliveryState, "sent");
        assert.equal(diagnostic.sent, true);
        assert.equal(diagnostic.retrySafe, false);
        assert.equal(diagnostic.ids.threadId, threadId);
        assert.equal(diagnostic.ids.deliveryId, originalId);
        if (create) assert.equal(diagnostic.ids.requestId, requestId);
        assert.match(result.content[0].text, /do not resend/i);
        assert.doesNotMatch(JSON.stringify(result), /PRIVATE_PROMPT|PRIVATE_OTHER_REPLY/);
        if (!create) {
          const retry = await call();
          if (phase === "receipt") {
            assert.equal(retry.structuredContent.diagnostic.code, "CODEX_DELIVERY_UNAVAILABLE");
            assert.equal(retry.structuredContent.diagnostic.retrySafe, false);
          } else {
            assert.equal(retry.structuredContent.duplicate, true);
            assert.equal(retry.structuredContent.deliveryId, originalId);
            assert.equal(retry.structuredContent.deliveryStatus, "accepted");
          }
        }
        assert.equal(calls.filter((op) => op === (create ? "create_thread" : "send_message_to_thread")).length, 1);
        assert.equal(calls.includes("wait_threads"), phase === "observation");
        assert.equal(calls.includes("navigate_to_codex_page"), false);
        assert.equal(server.connections, 0);
      });
    });
  }

  it("returns the prepared deliveryId when a send fails after the prompt was written", async () => {
    let answer;
    const calls = [];
    await withDesktopReceiptBridge(async ({ operation, arguments: args }, home) => {
      calls.push(operation);
      if (operation === "read_thread") return { thread: { id: args.threadId, hostId: "local", cwd: home }, turns: [{ id: "old-turn", status: "completed" }] };
      if (operation === "send_message_to_thread") return answer(args);
      if (operation === "wait_threads") return { polls: [{ thread: { id: "task", hostId: "local", status: { type: "idle" } }, latestTurn: { id: "old-turn", status: "completed" } }] };
      throw new Error(`Unexpected operation ${operation}`);
    }, async ({ client }) => {
      const send = () => client.callTool({ name: "send_to_codex_thread", arguments: { threadId: "task", prompt: "Original work", openInApp: false, idempotencyKey: randomUUID() } });
      for (const [respond, reason] of [
        [() => { throw Object.assign(new Error("Malformed relay answer"), { code: "RELAY_BAD_RESPONSE" }); }, /Malformed relay answer/],
        [({ threadId }) => ({ threadId, status: "queued" }), /Desktop send is not confirmed/],
      ]) {
        answer = respond;
        const result = await send();
        assert.equal(result.isError, true);
        assert.match(result.content[0].text, reason);
        const { deliveryId, diagnostic, ...fields } = result.structuredContent;
        assert.match(deliveryId ?? "", /^[0-9a-f-]{36}$/, JSON.stringify(result));
        assert.match(result.content[0].text, new RegExp(`deliveryId: ${deliveryId}`));
        assert.match(result.content[0].text, /Do not resend.*wait_codex_reply/s);
        assert.equal(fields.threadId, "task");
        assert.equal(fields.deliveryStatus, "unconfirmed");
        assert.equal(fields.nextAction, "wait_codex_reply");
        assert.equal(diagnostic.deliveryState, "unknown");
        assert.equal(diagnostic.retrySafe, false);
        assert.equal(diagnostic.ids.deliveryId, deliveryId);
        const waited = await client.callTool({ name: "wait_codex_reply", arguments: { deliveryId, timeoutSec: 1 } });
        assert.equal(waited.structuredContent.deliveryId, deliveryId, JSON.stringify(waited));
        assert.equal(waited.structuredContent.deliveryStatus, "unconfirmed");
      }
      answer = () => { throw Object.assign(new Error("Refused before dispatch"), { code: "NATIVE_PIPE_UNAVAILABLE", sent: false }); };
      const unsent = await send();
      assert.equal(unsent.isError, true);
      assert.match(unsent.content[0].text, /Refused before dispatch/);
      assert.equal(unsent.structuredContent.deliveryId, undefined);
      assert.doesNotMatch(unsent.content[0].text, /wait_codex_reply/);
      assert.equal(calls.filter((operation) => operation === "send_message_to_thread").length, 3);
    });
  });

  it("retains an omitted task across MCP restart without claiming verified project assignment or resending the edited brief", async () => {
    const calls = [];
    await withDesktopReceiptBridge(async ({ operation }, home) => {
      calls.push(operation);
      if (operation === "list_projects") return { projects: [{ projectId: "receipt-project", projectKind: "local", hostId: "local", path: home, label: "Receipt test" }] };
      if (operation === "create_thread") return { threadId: "omitted-receipt-task", hostId: "local", firstTurn: { status: "accepted" } };
      if (operation === "read_thread") return { thread: { id: "omitted-receipt-task", hostId: "local", cwd: home, title: "Omitted title", status: "idle" }, turns: [] };
      if (operation === "list_threads") return { pinnedThreads: [], threads: [] };
      throw new Error(`Unexpected operation ${operation}`);
    }, async ({ client, home, env, server }) => {
      const args = { cwd: home, name: "Omitted title", prompt: "Original private brief", openInApp: false };
      const accepted = await client.callTool({ name: "start_codex_thread", arguments: args });
      assert.equal(accepted.isError, undefined, JSON.stringify(accepted.content));
      await client.close();
      const restarted = await additionalBridgeProcess({ home, env });
      try {
        const reused = await restarted.client.callTool({ name: "delegate_to_codex", arguments: { ...args, prompt: "Edited private brief" } });
        assert.equal(reused.isError, undefined, JSON.stringify(reused.content));
        const text = reused.content[0].text;
        assert.match(text, /Reused the existing Codex Desktop task; the prompt was not resent/);
        assert.match(text, /^threadId: omitted-receipt-task$/m);
        assert.match(text, /^expected projectId: receipt-project$/m);
        assert.match(text, /^project assignment: unverified$/m);
        assert.match(text, /absent from Desktop's recent\/pinned listing/);
        assert.match(text, /^status: existing task retained; project assignment needs inspection$/m);
        assert.doesNotMatch(text, /^projectId:|^project:|project assignment: verified|status: completed/m);
        assert.deepEqual(calls, ["list_projects", "list_projects", "create_thread", "read_thread", "read_thread", "list_projects", "list_threads", "read_thread"]);
        assert.deepEqual(creationReceipts(home).map(({ state, threadId }) => ({ state, threadId })), [{ state: "known", threadId: "omitted-receipt-task" }]);
        assert.equal(server.connections, 0);
      } finally {
        await restarted.client.close();
      }
    });
  });

  it("persists an unknown creation after a lost native reply and blocks retries from a restarted MCP process", async () => {
    const calls = [];
    await withDesktopReceiptBridge(async ({ operation }, home) => {
      calls.push(operation);
      if (operation === "list_projects") return { projects: [{ projectId: "receipt-project", projectKind: "local", hostId: "local", path: home }] };
      if (operation === "create_thread") throw new Error("Native reply was lost after Desktop accepted creation");
      throw new Error(`Unexpected operation ${operation}`);
    }, async ({ client, home, env, server }) => {
      const args = { cwd: home, name: "Lost reply title", prompt: "Original brief", openInApp: false };
      const initial = await client.callTool({ name: "start_codex_thread", arguments: args });
      assert.equal(initial.isError, true);
      assert.match(initial.content[0].text, /Do not resend the prompt.*blocks duplicate tasks even after a bridge restart/);
      assert.equal(initial.structuredContent.diagnostic.deliveryState, "unknown");
      assert.equal(initial.structuredContent.diagnostic.sent, null);
      assert.equal(initial.structuredContent.diagnostic.retrySafe, false);
      assert.deepEqual(creationReceipts(home).map((receipt) => receipt.state), ["unknown"]);
      await client.close();
      const restarted = await additionalBridgeProcess({ home, env });
      try {
        const retry = await restarted.client.callTool({ name: "start_codex_thread", arguments: { ...args, prompt: "Original brief with minor edits" } });
        assert.equal(retry.isError, true);
        assert.match(retry.content[0].text, /Native creation remains unconfirmed.*Do not resend/);
        assert.equal(retry.structuredContent.diagnostic.deliveryState, "unknown");
        assert.equal(retry.structuredContent.diagnostic.sent, null);
        assert.equal(retry.structuredContent.diagnostic.retrySafe, false);
        const report = retry.content.find(({ text }) => text?.startsWith("Bridge diagnostic ("));
        assert.ok(report);
        assert.doesNotMatch(report.text + JSON.stringify(retry.structuredContent.diagnostic), /Original brief|minor edits/);
        assert.deepEqual(calls, ["list_projects", "list_projects", "create_thread"]);
        assert.deepEqual(creationReceipts(home).map((receipt) => receipt.state), ["unknown"]);
        assert.equal(server.connections, 0);
      } finally {
        await restarted.client.close();
      }
    });
  });

  it("excludes private native creation payloads from the shareable failure report", async () => {
    const calls = [];
    await withDesktopReceiptBridge(async ({ operation }, home) => {
      calls.push(operation);
      if (operation === "list_projects") return { projects: [{ projectId: "receipt-project", projectKind: "local", hostId: "local", path: home }] };
      if (operation === "create_thread") return { hostId: "local", status: "outcome-unknown", prompt: "PRIVATE_CREATION_PROMPT", reply: "PRIVATE_CREATION_REPLY" };
      throw new Error(`Unexpected operation ${operation}`);
    }, async ({ client, home, server }) => {
      const result = await client.callTool({ name: "start_codex_thread", arguments: { cwd: home, name: "Unconfirmed fixture", prompt: "PRIVATE_CREATION_PROMPT", openInApp: false } });
      assert.equal(result.isError, true);
      assert.match(result.content[0].text, /Desktop creation is not confirmed/);
      assert.equal(result.structuredContent.diagnostic.deliveryState, "unknown");
      assert.equal(result.structuredContent.diagnostic.sent, null);
      assert.equal(result.structuredContent.diagnostic.retrySafe, false);
      const report = result.content.find(({ text }) => text?.startsWith("Bridge diagnostic ("));
      assert.ok(report);
      assert.doesNotMatch(report.text + JSON.stringify(result.structuredContent.diagnostic), /PRIVATE_CREATION_PROMPT|PRIVATE_CREATION_REPLY/);
      assert.equal(calls.filter((operation) => operation === "create_thread").length, 1);
      assert.equal(calls.includes("navigate_to_codex_page"), false);
      assert.equal(server.connections, 0);
    });
  });

  for (const scenario of ["transient-root", "outside-root"]) {
    it(`reports a confirmed creation with its task identity when Desktop's workspace report is ${scenario}`, { timeout: 20000 }, async () => {
      const calls = [];
      let reads = 0;
      const outside = fs.realpathSync.native(os.tmpdir());
      await withDesktopReceiptBridge(async ({ operation }, home) => {
        calls.push(operation);
        if (operation === "list_projects") return { projects: [{ projectId: "receipt-project", projectKind: "local", hostId: "local", path: home }] };
        if (operation === "create_thread") return { threadId: "unassigned-task", hostId: "local", firstTurn: { status: "accepted" } };
        if (operation === "read_thread") {
          reads += 1;
          const cwd = scenario === "outside-root" ? outside : reads === 1 ? "/" : home;
          return { thread: { id: "unassigned-task", hostId: "local", cwd, title: "Unassigned title", status: "idle" }, turns: [{ id: "unassigned-turn", status: "completed" }] };
        }
        if (operation === "list_threads") return { pinnedThreads: [], threads: [{ id: "unassigned-task", kind: "codex", hostId: "local", cwd: home, projectId: "receipt-project" }] };
        if (operation === "wait_threads") return { polls: [{ thread: { id: "unassigned-task", hostId: "local", status: "idle" }, latestTurn: { id: "unassigned-turn", status: "completed" } }] };
        throw new Error(`Unexpected operation ${operation}`);
      }, async ({ client, home, server }) => {
        const requestId = randomUUID();
        const result = await client.callTool({ name: "delegate_to_codex", arguments: { cwd: home, requestId, name: "Unassigned title", prompt: "Original brief", openInApp: false, timeoutSec: 10 } });
        const text = result.content[0].text;
        assert.doesNotMatch(text, /^Codex bridge error:/);
        assert.match(text, /threadId: unassigned-task/);
        if (scenario === "transient-root") {
          assert.notEqual(result.isError, true, text);
          assert.ok(reads >= 2);
        } else {
          assert.equal(result.isError, true);
          assert.match(text, /outside CODEX_BRIDGE_ALLOWED_ROOTS/);
          assert.match(text, /Task was accepted; do not resend/);
          assert.match(text, /deliveryId: [0-9a-f-]{36}/);
          assert.equal(result.structuredContent.threadId, "unassigned-task");
          assert.equal(result.structuredContent.deliveryStatus, "accepted");
          assert.equal(result.structuredContent.diagnostic.deliveryState, "sent");
          assert.equal(result.structuredContent.diagnostic.sent, true);
          assert.equal(result.structuredContent.diagnostic.retrySafe, false);
          assert.equal(result.structuredContent.diagnostic.ids.requestId, requestId);
          const report = result.content.find(({ text }) => text?.startsWith("Bridge diagnostic ("));
          assert.ok(report);
          assert.doesNotMatch(report.text + JSON.stringify(result.structuredContent.diagnostic), /Original brief/);
          assert.equal(result.structuredContent.nextAction, "wait_codex_reply");
          assert.match(result.structuredContent.deliveryId, /^[0-9a-f-]{36}$/);
          assert.equal(calls.includes("wait_threads"), false);
        }
        assert.equal(calls.filter((operation) => operation === "create_thread").length, 1);
        assert.deepEqual(creationReceipts(home).map(({ state, threadId }) => ({ state, threadId })), [{ state: "known", threadId: "unassigned-task" }]);
        assert.equal(server.connections, 0);
      });
    });
  }

  it("shares a ten-second budget between creation and observation while preserving its task for restart reuse", { timeout: 20000 }, async () => {
    const calls = [];
    let releaseWait;
    const gate = new Promise((resolve) => { releaseWait = resolve; });
    try {
      await withDesktopReceiptBridge(async ({ operation }, home) => {
        calls.push(operation);
        if (operation === "list_projects") return { projects: [{ projectId: "receipt-project", projectKind: "local", hostId: "local", path: home }] };
        if (operation === "create_thread") {
          await new Promise((resolve) => setTimeout(resolve, 1100));
          return { threadId: "timeout-receipt-task", hostId: "local", firstTurn: { status: "accepted" } };
        }
        if (operation === "read_thread") return { thread: { id: "timeout-receipt-task", hostId: "local", cwd: home, title: "Timeout title", status: "active" }, turns: [{ id: "timeout-turn", status: "inProgress" }] };
        if (operation === "list_threads") return { pinnedThreads: [], threads: [{ id: "timeout-receipt-task", kind: "codex", hostId: "local", cwd: home, projectId: "receipt-project" }] };
        if (operation === "wait_threads") {
          assert.deepEqual(creationReceipts(home).map(({ state, threadId }) => ({ state, threadId })), [{ state: "known", threadId: "timeout-receipt-task" }]);
          await gate;
          return { polls: [] };
        }
        throw new Error(`Unexpected operation ${operation}`);
      }, async ({ client, home, env, server }) => {
        const args = { cwd: home, name: "Timeout title", prompt: "Keep working after observation ends", openInApp: false };
        const started = Date.now();
        const result = await client.callTool({ name: "delegate_to_codex", arguments: { ...args, timeoutSec: 10 } });
        const elapsed = Date.now() - started;
        assert.ok(elapsed >= 9500 && elapsed < 11000, `Whole operation took ${elapsed}ms; expected the single 10s budget`);
        assert.equal(result.isError, undefined, JSON.stringify(result.content));
        assert.match(result.content[0].text, /threadId: timeout-receipt-task/);
        assert.match(result.content[0].text, /status: timeout/);
        assert.deepEqual(creationReceipts(home).map(({ state, threadId }) => ({ state, threadId })), [{ state: "known", threadId: "timeout-receipt-task" }]);
        releaseWait();
        await client.close();
        const restarted = await additionalBridgeProcess({ home, env });
        try {
          const retry = await restarted.client.callTool({ name: "start_codex_thread", arguments: args });
          assert.equal(retry.isError, undefined, JSON.stringify(retry.content));
          assert.match(retry.content[0].text, /Reused the existing Codex Desktop task/);
          assert.match(retry.content[0].text, /threadId: timeout-receipt-task/);
          assert.match(retry.content[0].text, /^project assignment: verified in Desktop's current listing$/m);
          assert.deepEqual(calls, ["list_projects", "list_projects", "create_thread", "read_thread", "wait_threads", "read_thread", "list_projects", "list_threads", "read_thread"]);
          assert.equal(server.connections, 0);
        } finally {
          await restarted.client.close();
        }
      });
    } finally {
      releaseWait();
    }
  });

  it("uses only Desktop for status, filtered listing, read, and open even when legacy autostart is requested", async () => {
    const calls = [];
    let oversized = false;
    let relay;
    let savedProjectPath = null;
    const socketRoot = fs.mkdtempSync(path.join(os.tmpdir(), "dt-"));
    const socketPath = process.platform === "win32" ? `\\\\.\\pipe\\LOCAL\\desktop-diagnostics-${randomUUID()}` : path.join(socketRoot, "d.sock");
    try {
      await withBridge(() => { throw new Error("Desktop diagnostics must not contact an external app-server"); }, async ({ client, home, server }) => {
        const status = await client.callTool({ name: "codex_bridge_status", arguments: {} });
        assert.equal(status.isError, undefined, JSON.stringify(status.content));
        assert.match(status.content[0].text, /native relay:   available; verified/);
        assert.match(status.content[0].text, /autostart:      off/);
        assert.doesNotMatch(status.content[0].text, /Start one with/);
        const targeted = await client.callTool({ name: "codex_bridge_status", arguments: { cwd: home } });
        const readiness = targeted.structuredContent.readiness;
        assert.equal(readiness.authorizationMode, "allowed-roots");
        assert.equal(readiness.target.savedProject.status, "matched");
        assert.equal(readiness.target.savedProject.projectId, "project-id");
        assert.equal(targeted.structuredContent.native.targetProject, undefined);
        assert.match(targeted.content[0].text, /authorization:  allowed-roots/);
        assert.match(targeted.content[0].text, /new task target: matched; One saved local project/);
        const unsaved = path.join(home, "unsaved");
        fs.mkdirSync(unsaved);
        savedProjectPath = unsaved;
        const absent = await client.callTool({ name: "codex_bridge_status", arguments: { cwd: home } });
        savedProjectPath = null;
        assert.equal(absent.structuredContent.readiness.target.savedProject.status, "absent");
        const crossProject = await client.callTool({ name: "codex_bridge_status", arguments: { cwd: unsaved } });
        assert.equal(crossProject.structuredContent.readiness.target.sameProject, false);
        assert.equal(crossProject.structuredContent.readiness.target.savedProject.status, "not_checked");
        const outside = await client.callTool({ name: "codex_bridge_status", arguments: { cwd: path.dirname(home) } });
        assert.equal(outside.structuredContent.readiness.target.authorized, false);
        assert.equal(outside.structuredContent.readiness.target.savedProject, undefined);
        assert.equal(outside.structuredContent.native.targetProject, undefined);
        calls.length = 1;
        const listed = await client.callTool({ name: "list_codex_threads", arguments: { cwd: home, searchTerm: "TARGET", limit: 5 } });
        assert.equal(listed.isError, undefined, JSON.stringify(listed.content));
        assert.match(listed.content[0].text, /1 Codex thread\(s\) via Codex Desktop/);
        assert.match(listed.content[0].text, /title: Target task/);
        assert.match(listed.content[0].text, /updated: 2026-09-05/);
        assert.doesNotMatch(listed.content[0].text, /hidden-remote|hidden-chat|hidden-outside|misleading-summary/);
        const loaded = await client.callTool({ name: "list_codex_threads", arguments: { loadedOnly: true } });
        assert.equal(loaded.isError, true);
        assert.match(loaded.content[0].text, /does not expose a loaded-only/);
        const read = await client.callTool({ name: "read_codex_thread", arguments: { threadId: "target" } });
        assert.equal(read.isError, undefined, JSON.stringify(read.content));
        const opened = await client.callTool({ name: "open_codex_thread", arguments: { threadId: "target" } });
        assert.equal(opened.isError, undefined, JSON.stringify(opened.content));
        const stopped = await client.callTool({ name: "stop_codex_app_server", arguments: {} });
        assert.equal(stopped.isError, undefined, JSON.stringify(stopped.content));
        assert.match(stopped.content[0].text, /left unchanged/);
        assert.deepEqual(calls, ["list_projects", "list_threads", "read_thread", "read_thread", "read_thread", "read_thread", "read_thread", "navigate_to_codex_page"]);
        assert.equal(server.connections, 0);
        oversized = true;
        const largeRead = await client.callTool({ name: "read_codex_thread", arguments: { threadId: "target", limit: 1 } });
        assert.equal(largeRead.isError, true);
        assert.equal(largeRead.structuredContent.error.code, "RESPONSE_TOO_LARGE");
        assert.match(largeRead.content[0].text, /Response requires .*limit is 8388608/);
        const { diagnostic, ...structuredContent } = largeRead.structuredContent;
        const content = largeRead.content.filter(({ text }) => !text?.startsWith("Bridge diagnostic ("));
        assert.ok(JSON.stringify({ ...largeRead, content, structuredContent }).length < 1024);
        assert.equal(diagnostic.code, "RESPONSE_TOO_LARGE");
        assert.equal(diagnostic.deliveryState, "not_applicable");
        assert.ok(JSON.stringify(largeRead).length < 8192);
      }, async (home) => {
        relay = fixtureRelayServer({ home, socketPath, resolveExecutor: () => ({ threadId: "executor" }), dispatchDesktop: async ({ operation, arguments: args }) => {
          calls.push(operation);
          const target = { id: "target", kind: "codex", hostId: "local", cwd: home, title: "Target task", summary: "misleading-summary", status: "active", updatedAt: 1788597586 };
          let result;
          if (operation === "list_projects") result = { projects: [{ projectId: "project-id", projectKind: "local", hostId: "local", path: savedProjectPath ?? home }] };
          else if (operation === "list_threads") result = { pinnedThreads: [target], threads: [target, { ...target, id: "hidden-remote", hostId: "remote" }, { ...target, id: "hidden-chat", kind: "chatgpt" }, { ...target, id: "hidden-outside", cwd: root }] };
          else if (operation === "read_thread") {
            assert.equal(args.includeOutputs, false);
            assert.ok([1, 2000].includes(args.maxOutputCharsPerItem));
            result = { thread: target, turns: oversized && args.maxOutputCharsPerItem === 2000 ? Array(1000000).fill({}) : [] };
          }
          else if (operation === "navigate_to_codex_page") result = { navigated: true };
          else throw new Error(`Unexpected operation ${operation}`);
          return { success: true, contentItems: [{ type: "inputText", text: JSON.stringify(result) }] };
        } });
        await relay.start();
        return { CODEX_BRIDGE_DESKTOP_TASKS: "1", CODEX_NATIVE_RELAY_SOCKET: socketPath, CODEX_BRIDGE_AUTOSTART: "1", CODEX_APP_SERVER_URL: "invalid-unused-legacy-endpoint" };
      });
    } finally {
      relay?.stop();
      fs.rmSync(socketRoot, { recursive: true, force: true });
    }
  });

  it("fails clearly when the Desktop relay is absent without falling back for any diagnostic or task operation", async () => {
    await withBridge(() => { throw new Error("Missing native relay must not trigger a legacy request"); }, async ({ client, home, server }) => {
      for (const [name, args] of [
        ["codex_bridge_status", {}], ["list_codex_threads", {}],
        ["read_codex_thread", { threadId: "task" }], ["open_codex_thread", { threadId: "task" }],
        ["interrupt_codex_turn", { threadId: "task", turnId: "turn" }],
        ["send_to_codex_thread", { threadId: "task", prompt: "Do not send externally" }],
        ["delegate_to_codex", { cwd: home, prompt: "Do not create externally" }],
        ["start_codex_thread", { cwd: home, prompt: "Do not create externally" }],
      ]) {
        const result = await client.callTool({ name, arguments: args });
        assert.equal(result.isError, true, name);
        assert.match(result.content[0].text, /Desktop-only mode will not start or use an external app-server/, name);
        assert.doesNotMatch(result.content[0].text, /Start one with/, name);
      }
      assert.equal(server.connections, 0);
    }, (home) => ({ CODEX_BRIDGE_DESKTOP_TASKS: "1", CODEX_BRIDGE_RELAY_WAKE: "0", CODEX_NATIVE_RELAY_SOCKET: process.platform === "win32" ? `\\\\.\\pipe\\LOCAL\\desktop-missing-${randomUUID()}` : path.join(home, "absent.sock"), CODEX_BRIDGE_AUTOSTART: "1", CODEX_APP_SERVER_URL: "invalid-unused-legacy-endpoint" }));
  });

  it("keeps Desktop writes ordered and allows a follow-up during both live and receipt waits", async () => {
    const sends = [];
    const turns = new Map();
    const continuation = Promise.withResolvers();
    let observations = 0;
    let release;
    let observed;
    const firstWaiting = new Promise((resolve) => { observed = resolve; });
    const gate = new Promise((resolve) => { release = resolve; });
    let relay;
    const socketRoot = fs.mkdtempSync(path.join(os.tmpdir(), "dt-"));
    const socketPath = process.platform === "win32" ? `\\\\.\\pipe\\LOCAL\\desktop-concurrency-${randomUUID()}` : path.join(socketRoot, "d.sock");
    try {
      await withBridge(() => { throw new Error("Desktop sends must not reach the app-server"); }, async ({ client, server }) => {
        const send = (threadId, prompt, idempotencyKey = randomUUID()) => client.callTool({ name: "send_to_codex_thread", arguments: { threadId, prompt, openInApp: false, idempotencyKey } });
        const key = randomUUID();
        const first = send("same", "First", key);
        await Promise.race([firstWaiting, first.then((response) => assert.fail(`Desktop send returned before observation: ${JSON.stringify(response)}`))]);
        const original = await send("same", "First", key.toUpperCase());
        assert.equal(original.structuredContent.duplicate, true);
        const deliveryId = original.structuredContent.deliveryId;
        const read = client.callTool({ name: "wait_codex_reply", arguments: { deliveryId, timeoutSec: 15 } });
        await Promise.race([continuation.promise, read.then(result => assert.fail(JSON.stringify(result)))]);
        const second = await send("same", "Follow-up");
        assert.notEqual(second.structuredContent.deliveryId, deliveryId);
        assert.equal(second.isError, undefined, JSON.stringify(second.content));
        const other = await send("other", "Independent");
        assert.equal(other.isError, undefined, JSON.stringify(other.content));
        assert.deepEqual(sends, ["same:1", "same:2", "other:1"]);
        release();
        const results = await Promise.all([first, read]);
        for (const result of results) {
          assert.equal(result.structuredContent.deliveryId, deliveryId);
          assert.doesNotMatch(result.content[0].text, /OTHER REPLY/);
        }
        assert.equal(sends.length, 3);
        assert.equal(server.connections, 0);
      }, async (home) => {
        relay = fixtureRelayServer({ home, socketPath, resolveExecutor: () => ({ threadId: "executor" }), dispatchDesktop: async ({ operation, arguments: args }) => {
          const threadId = args.threadId ?? args.targets?.[0]?.threadId;
          let result;
          if (operation === "read_thread") result = { thread: { id: threadId, hostId: "local", cwd: home }, turns: [{ id: `${threadId}:${turns.get(threadId) ?? 0}` }] };
          else if (operation === "send_message_to_thread") {
            turns.set(threadId, (turns.get(threadId) ?? 0) + 1);
            sends.push(`${threadId}:${turns.get(threadId)}`);
            result = { threadId, status: "accepted" };
          } else if (operation === "wait_threads") {
            if (threadId === "same" && turns.get(threadId) === 1) {
              if (++observations === 1) observed();
              else continuation.resolve();
              await gate;
            }
            const turnId = `${threadId}:${turns.get(threadId)}`;
            result = { polls: [{ thread: { id: threadId, hostId: "local", status: { type: "idle" } }, latestTurn: { id: turnId, status: "completed" }, latestAssistantMessage: { turnId, phase: "final_answer", text: "OTHER REPLY" } }] };
          } else throw new Error(`Unexpected operation ${operation}`);
          return { success: true, contentItems: [{ type: "inputText", text: JSON.stringify(result) }] };
        } });
        await relay.start();
        return { CODEX_BRIDGE_DESKTOP_TASKS: "1", CODEX_NATIVE_RELAY_SOCKET: socketPath, CODEX_BRIDGE_AUTOSTART: "1", CODEX_APP_SERVER_URL: "invalid-unused-legacy-endpoint" };
      });
    } finally {
      release();
      relay?.stop();
      fs.rmSync(socketRoot, { recursive: true, force: true });
    }
  });

  for (const openInApp of [undefined, true]) it(`creates a Desktop task ${openInApp ? "with explicit navigation" : "without implicit navigation"} and withholds an uncorroborated reply`, async () => {
    const calls = [];
    let relay;
    const socketRoot = fs.mkdtempSync(path.join(os.tmpdir(), "dt-"));
    const socketPath = process.platform === "win32" ? `\\\\.\\pipe\\LOCAL\\desktop-task-${randomUUID()}` : path.join(socketRoot, "d.sock");
    try {
      await withBridge(() => { throw new Error("Native delivery must not call the external app-server"); }, async ({ client, home }) => {
        const result = await client.callTool({ name: "delegate_to_codex", arguments: { cwd: home, prompt: "Task", name: "Fixture task", ...(openInApp === undefined ? {} : { openInApp }) } });
        assert.equal(result.isError, undefined, JSON.stringify({ content: result.content, calls: calls.map(([operation]) => operation) }));
        assert.match(result.content[0].text, /projectId: project-id/);
        if (openInApp) assert.match(result.content[0].text, /opened in Codex Desktop while/);
        else assert.doesNotMatch(result.content[0].text, /opened in Codex Desktop/);
        assert.match(result.content[0].text, /response observation: unavailable/);
        assert.doesNotMatch(result.content[0].text, /COMPLETE/);
        assert.deepEqual(calls.map(([op]) => op), ["list_projects", "list_projects", "create_thread", "read_thread", ...(openInApp ? ["read_thread", "read_thread", "navigate_to_codex_page"] : []), "wait_threads", "read_thread", "read_thread"]);
        const empty = await client.callTool({ name: "start_codex_thread", arguments: { cwd: home } });
        assert.equal(empty.isError, true);
        assert.match(empty.content[0].text, /No task was created/);
        assert.equal(calls.length, openInApp ? 10 : 7);
      }, async (home) => {
        relay = fixtureRelayServer({ home, socketPath, resolveExecutor: () => ({ threadId: "executor" }), dispatchDesktop: async ({ operation, arguments: args }) => {
          calls.push([operation, args]);
          let result;
          if (operation === "list_projects") result = { projects: [{ projectId: "project-id", projectKind: "local", hostId: "local", path: home, label: "Test" }] };
          else if (operation === "create_thread") result = { threadId: "new-task", hostId: "local" };
          else if (operation === "read_thread") result = { thread: { id: args.threadId, hostId: "local", cwd: home }, turns: [{ id: "turn", status: "completed" }] };
          else if (operation === "navigate_to_codex_page") result = { navigated: true };
          else if (operation === "wait_threads") result = { polls: [{ thread: { id: "new-task", hostId: "local", status: { type: "idle" } }, latestTurn: { id: "turn", status: "completed" }, latestAssistantMessage: { turnId: "turn", phase: "final_answer", text: "COMPLETE" } }] };
          else throw new Error(`Unexpected operation ${operation}`);
          return { success: true, contentItems: [{ type: "inputText", text: JSON.stringify(result) }] };
        } });
        await relay.start();
        return { CODEX_BRIDGE_DESKTOP_TASKS: "1", CODEX_NATIVE_RELAY_SOCKET: socketPath, CODEX_BRIDGE_OPEN_IN_APP: "" };
      });
    } finally {
      relay?.stop();
      fs.rmSync(socketRoot, { recursive: true, force: true });
    }
  });
});

describe("bridge workspace and listing integration", () => {
  it("sends an absolute cwd to a server running in a different directory", async () => {
    let requestedCwd;
    await withBridge((msg, { respond }, home) => {
      if (msg.method === "thread/start") {
        requestedCwd = msg.params.cwd;
        respond({ thread: { id: "relative-thread", cwd: home } });
      }
    }, async ({ client, home }) => {
      const result = await client.callTool({ name: "start_codex_thread", arguments: { cwd: "." } });
      assert.equal(result.isError, undefined);
      assert.equal(path.isAbsolute(requestedCwd), true);
      assert.equal(fs.realpathSync(requestedCwd), fs.realpathSync(home));
    });
  });

  it("refuses a server-created thread outside the permitted workspace before sending a turn", async () => {
    const calls = [];
    await withBridge((msg, { respond, notify }) => {
      calls.push(msg.method);
      if (msg.method === "thread/start") respond({ thread: { id: "wrong-workspace", cwd: root } });
      if (msg.method === "thread/name/set") respond({});
      if (msg.method === "thread/unsubscribe") respond({ status: "notLoaded" });
      if (msg.method === "turn/start") {
        respond({ turn: { id: "turn" } });
        notify("turn/completed", { threadId: "wrong-workspace", turn: { id: "turn", status: "completed" } });
      }
    }, async ({ client, home }) => {
      const result = await client.callTool({ name: "delegate_to_codex", arguments: {
        cwd: home, prompt: "Do not execute outside this workspace.", openInApp: false, releaseAfterTurn: false,
      } });
      assert.equal(result.isError, true);
      assert.equal(calls.includes("turn/start"), false);
      assert.equal(calls.includes("thread/name/set"), false);
    });
  });

  it("keeps and reports a new legacy thread when naming it fails", async () => {
    const calls = [];
    await withBridge((msg, { respond, notify, socket }, home) => {
      calls.push(msg.method);
      if (msg.method === "thread/start") respond({ thread: { id: "unnamed-thread", cwd: home } });
      if (msg.method === "thread/name/set") socket.write(encodeFrame(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "Rename refused" } })));
      if (msg.method === "turn/start") {
        respond({ turn: { id: "turn" } });
        notify("turn/completed", { threadId: "unnamed-thread", turn: { id: "turn", status: "completed" } });
      }
    }, async ({ client, home }) => {
      for (const [name, args] of [["start_codex_thread", {}], ["delegate_to_codex", { prompt: "Return a short reply.", openInApp: false, releaseAfterTurn: false }]]) {
        const result = await client.callTool({ name, arguments: { cwd: home, name: "Requested title", ...args } });
        assert.equal(result.isError, undefined, JSON.stringify(result.content));
        const { text } = result.content[0];
        assert.match(text, /threadId: unnamed-thread/);
        assert.match(text, /could not name the thread: .*Rename refused/);
        assert.doesNotMatch(text, /name: +Requested title/);
      }
      assert.equal(calls.filter((method) => method === "thread/start").length, 2);
      assert.equal(calls.filter((method) => method === "turn/start").length, 1);
      assert.equal(calls.includes("thread/resume"), false);
    });
  });

  it("hydrates loaded thread IDs and applies title and exact cwd filters", async () => {
    const readIds = [];
    await withBridge((msg, { respond }, home) => {
      if (msg.method === "thread/loaded/list") respond({ data: ["wanted", "other-title", "other-cwd", "outside"], nextCursor: null });
      if (msg.method === "thread/read") {
        const id = msg.params.threadId;
        readIds.push(id);
        fs.mkdirSync(path.join(home, "child"), { recursive: true });
        respond({ thread: {
          id, name: id === "other-title" ? "Unrelated" : "Target title",
          cwd: id === "outside" ? root : id === "other-cwd" ? path.join(home, "child") : home,
        } });
      }
    }, async ({ client, home }) => {
      const result = await client.callTool({ name: "list_codex_threads", arguments: {
        loadedOnly: true, cwd: home, searchTerm: "TARGET",
      } });
      assert.equal(result.isError, undefined);
      assert.match(result.content[0].text, /1 Codex thread\(s\)/);
      assert.match(result.content[0].text, /wanted/);
      assert.doesNotMatch(result.content[0].text, /other-title|other-cwd|outside/);
      assert.equal(readIds.length, 4);
    });
  });

  it("filters app-server threads by directory with the shape Codex accepts", async () => {
    let requested;
    await withBridge((msg, { respond }) => {
      if (msg.method !== "thread/list") return;
      requested = msg.params.cwd;
      respond({ data: [{ id: "in-project", name: "Project task", cwd: requested?.[0] }] });
    }, async ({ client, home }) => {
      const result = await client.callTool({ name: "list_codex_threads", arguments: { cwd: home } });
      assert.equal(result.isError, undefined);
      assert.ok(Array.isArray(requested) && requested.length === 1);
      assert.equal(fs.realpathSync.native(requested[0]), fs.realpathSync.native(home));
      assert.match(result.content[0].text, /in-project/);
    });
  });

  it("does not authorize an unexpected created workspace through a path map", async () => {
    const calls = [];
    await withBridge((msg, { respond, notify }) => {
      calls.push(msg.method);
      if (msg.method === "thread/start") respond({ thread: { id: "mapped-outside", cwd: root } });
      if (msg.method === "thread/name/set") respond({});
      if (msg.method === "thread/unsubscribe") respond({ status: "notLoaded" });
      if (msg.method === "turn/start") {
        respond({ turn: { id: "turn" } });
        notify("turn/completed", { threadId: "mapped-outside", turn: { id: "turn", status: "completed" } });
      }
    }, async ({ client, home }) => {
      const result = await client.callTool({ name: "delegate_to_codex", arguments: {
        cwd: home, prompt: "Do not execute in an unexpected workspace.", openInApp: false, releaseAfterTurn: false,
      } });
      assert.equal(result.isError, true);
      assert.equal(calls.includes("turn/start"), false);
    }, home => ({ CODEX_BRIDGE_PATH_MAP: JSON.stringify({ [root]: home }) }));
  });

  it("searches subsequent loaded pages after filtering the first page", async () => {
    const cursors = [];
    await withBridge((msg, { respond }, home) => {
      if (msg.method === "thread/loaded/list") {
        cursors.push(msg.params.cursor ?? null);
        respond(msg.params.cursor ? { data: ["matching"], nextCursor: null } : { data: ["unrelated"], nextCursor: "page2" });
      }
      if (msg.method === "thread/read") respond({ thread: {
        id: msg.params.threadId, cwd: home, name: msg.params.threadId,
      } });
    }, async ({ client }) => {
      const result = await client.callTool({ name: "list_codex_threads", arguments: {
        loadedOnly: true, limit: 1, searchTerm: "matching",
      } });
      assert.match(result.content[0].text, /1 Codex thread\(s\)/);
      assert.deepEqual(cursors, [null, "page2"]);
    });
  });
});

function runCheck(env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(root, "scripts", "check.mjs")], {
      env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
      // check.mjs probes a relay and an app-server, both of which can be absent
      // in these tests; measured 1.1-1.2s when it has to give up on both. The
      // ceiling bounds a wedged probe - the exit listener below still resolves
      // normally, and a killed child arrives as a non-zero code the test reports.
      timeout: 60000,
    });
    let output = "";
    child.stdout.on("data", chunk => { output += chunk; });
    child.stderr.on("data", chunk => { output += chunk; });
    child.on("error", reject);
    child.on("exit", code => resolve({ code, output }));
  });
}

describe("check command exit status", () => {
  it("reports Desktop connectivity but marks an unverified Claude caller as not ready without listing private tasks", async () => {
    let relay;
    const operations = [];
    const socketRoot = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-check-native-"));
    const socketPath = process.platform === "win32" ? `\\\\.\\pipe\\LOCAL\\bridge-check-${randomUUID()}` : path.join(socketRoot, "relay.sock");
    try {
      await withBridge(() => assert.fail("Desktop check contacted the legacy app-server"), async ({ env, desktopFixture, server }) => {
        fs.rmSync(desktopFixture.registryFile);
        const result = await runCheck(env);
        assert.equal(result.code, 1, result.output);
        assert.match(result.output, /native relay:.*available/);
        assert.deepEqual(operations, ["list_projects"]);
        assert.equal(server.connections, 0);
      }, async home => {
        relay = fixtureRelayServer({ home, socketPath, resolveExecutor: () => ({ threadId: "executor" }), dispatchDesktop: async ({ operation }) => {
          operations.push(operation);
          assert.equal(operation, "list_projects");
          return { success: true, contentItems: [{ type: "inputText", text: JSON.stringify({ projects: [] }) }] };
        } });
        await relay.start();
        return { CODEX_BRIDGE_DESKTOP_TASKS: "1", CODEX_NATIVE_RELAY_SOCKET: socketPath };
      });
    } finally {
      relay?.stop();
      fs.rmSync(socketRoot, { recursive: true, force: true });
    }
  });

  it("fails when the app-server cannot be reached", async () => {
    const result = await runCheck({
      PATH: process.env.PATH ?? "", SystemRoot: process.env.SystemRoot ?? "",
      CODEX_APP_SERVER_URL: "ws://127.0.0.1:1", CODEX_BRIDGE_AUTOSTART: "0",
      CODEX_BRIDGE_DESKTOP_TASKS: "0",
    });
    assert.notEqual(result.code, 0);
    assert.match(result.output, /No Codex app-server reachable/);
  });

  it("succeeds when the server returns an empty, valid thread list", async () => {
    await withBridge((msg, { respond }) => {
      if (msg.method === "thread/list") respond({ data: [] });
    }, async ({ env }) => {
      const result = await runCheck(env);
      assert.equal(result.code, 0, result.output);
    });
  });
});

describe("concurrent bridge handoffs", () => {
  it("serializes one thread while keeping different threads and the shared server alive", async () => {
    const active = new Set();
    const released = [];
    let nextTurn = 0;
    let peak = 0;
    let overlap = false;
    await withBridge((msg, { respond, notify }, home) => {
      const threadId = msg.params?.threadId;
      if (msg.method === "thread/read" || msg.method === "thread/resume") respond({ thread: { id: threadId, cwd: home } });
      if (msg.method === "turn/start") {
        overlap ||= active.has(threadId);
        active.add(threadId);
        peak = Math.max(peak, active.size);
        const id = `turn-${++nextTurn}`;
        respond({ turn: { id } });
        setTimeout(() => {
          active.delete(threadId);
          notify("turn/completed", { threadId, turn: { id, status: "completed" } });
        }, 75);
      }
      if (msg.method === "thread/unsubscribe") {
        assert.equal(active.has(threadId), false);
        released.push(threadId);
        respond({ status: "unsubscribed" });
        notify("thread/closed", { threadId });
      }
      if (msg.method === "thread/list") respond({ data: [] });
    }, async ({ client }) => {
      const results = await Promise.all(["one", "one", "two"].map(threadId => client.callTool({
        name: "send_to_codex_thread", arguments: { threadId, prompt: "Return a short reply.", openInApp: false, releaseAfterTurn: true },
      })));
      for (const result of results) {
        assert.equal(result.isError, undefined, result.content[0].text);
        assert.match(result.content[0].text, /released thread/);
      }
      assert.equal(overlap, false);
      assert.equal(peak, 2);
      assert.deepEqual(released.sort(), ["one", "one", "two"]);
      const listed = await client.callTool({ name: "list_codex_threads", arguments: {} });
      assert.equal(listed.isError, undefined);
    });
  });

  it("reports pending unload without claiming the writer lock is released", async () => {
    await withBridge((msg, { respond, notify }, home) => {
      const threadId = msg.params?.threadId;
      if (msg.method === "thread/read" || msg.method === "thread/resume") respond({ thread: { id: threadId, cwd: home } });
      if (msg.method === "turn/start") {
        respond({ turn: { id: "turn" } });
        notify("turn/completed", { threadId, turn: { id: "turn", status: "completed" } });
      }
      if (msg.method === "thread/unsubscribe") respond({ status: "unsubscribed" });
    }, async ({ client }) => {
      const result = await client.callTool({ name: "send_to_codex_thread", arguments: {
        threadId: "pending-unload", prompt: "Return a short reply.", openInApp: false, releaseAfterTurn: true,
      } });
      assert.equal(result.isError, undefined, result.content[0].text);
      assert.match(result.content[0].text, /unsubscribed from thread pending-unload/);
      assert.doesNotMatch(result.content[0].text, /released thread|Desktop can write/);
    });
  });
});
