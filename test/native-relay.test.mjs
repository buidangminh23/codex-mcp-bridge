import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { hermeticTestEnv } from "../scripts/run-tests.mjs";

import {
  MAX_FRAME_BYTES,
  MAX_RESPONSE_FRAME_BYTES,
  ACCOUNT_RELAY_PROTOCOL_VERSION,
  NATIVE_DISPATCH_METHOD,
  NativeToolsClient,
  NativeDesktopRelay,
  NativeRelayError,
  bootstrapRelayThread,
  nativeDispatchParams,
  nativeRelayStatus,
  nativeToolsPipeFromCommandLine,
  nativeToolsPipeCandidatesFromWindowsSnapshot,
  readRelayConfig,
  relayConfigPath,
  relaySocketPath,
  resolveRelayThreadId,
  createNativeRelayParentResolver,
  resolveNativeToolsPipePath,
  writeRelayConfig,
  validateDesktopOperation,
  nativeDesktopOperationParams,
  decodeNativeToolResult,
  desktopTasksConfigured,
  desktopTaskSocketPath,
  accountRelaySocketPath,
} from "../src/native-relay.mjs";
import { RelaySocketServer, handleRelayRequest, startRelayWhenAvailable } from "../src/native-relay-companion.mjs";
import { APP_SERVER_BACKEND, NATIVE_BACKEND, createThreadDelivery, DesktopTaskDelivery, matchDesktopProject, savedProjectStatus } from "../src/thread-delivery.mjs";
import { BridgeSecurityPolicy } from "../src/security-policy.mjs";
import { DesktopTaskReceipts } from "../src/desktop-task-receipts.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const IS_WINDOWS = process.platform === "win32";
const temps = [];
const stubExecutor = () => ({ threadId: "relay-thread", source: "test" });

describe("Desktop project task delivery", () => {
  const project = { projectId: "project-id", projectKind: "local", hostId: "local", path: root, label: "bridge" };
  const policy = () => new BridgeSecurityPolicy({ CODEX_BRIDGE_ALLOWED_ROOTS: root, CODEX_BRIDGE_THREAD_POLICY: "roots" });
  const nativeResult = (result) => ({ success: true, contentItems: [{ type: "inputText", text: JSON.stringify(result) }] });

  it("keeps Desktop permissions opt-in and honors an explicit disable over the shared setting", () => {
    const env = { CODEX_HOME: tempHome() };
    assert.equal(desktopTasksConfigured(env), false);
    writeRelayConfig({ relayThreadId: "relay", desktopTasks: true }, env);
    assert.equal(desktopTasksConfigured(env), true);
    assert.equal(desktopTasksConfigured({ ...env, CODEX_BRIDGE_DESKTOP_TASKS: "0" }), false);
    assert.equal(desktopTasksConfigured({ ...env, CODEX_BRIDGE_DESKTOP_TASKS: "1" }), true);
    assert.notEqual(desktopTaskSocketPath(env), relaySocketPath(env));
    assert.equal(desktopTaskSocketPath({ ...env, CODEX_NATIVE_RELAY_SOCKET: "custom" }), "custom");
  });

  it("returns an attention state without waiting for a new turn", async () => {
    for (const status of ["systemError", "waitingOnApproval", "waitingOnUserInput"]) {
      const delivery = new DesktopTaskDelivery({ sleep: () => { throw new Error("must not sleep"); }, relay: { requestDesktop: async () => ({ result: { polls: [{ thread: { id: "task", hostId: "local", status: { type: status } }, latestTurn: status === "systemError" ? null : { id: "old", status: "completed" } }] } }) } });
      const result = await delivery.wait("task", { previousTurnId: "old" });
      assert.equal(result.status, status);
      assert.equal(result.turnId, null);
    }
  });

  it("serializes the same Desktop thread and releases its queue after failure without blocking other threads", async () => {
    const delivery = new DesktopTaskDelivery({});
    const events = [];
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const first = delivery.withThread("same", async () => {
      events.push("first");
      await gate;
      throw new Error("first failed");
    });
    const failure = assert.rejects(first, /first failed/);
    const second = delivery.withThread("same", async () => { events.push("second"); });
    await delivery.withThread("other", async () => { events.push("other"); });
    assert.deepEqual(events, ["first", "other"]);
    release();
    await Promise.all([failure, second]);
    assert.deepEqual(events, ["first", "other", "second"]);
    assert.equal(delivery.threadOperations.size, 0);
  });

  it("uses an exact canonical saved local project rather than its parent or a remote namesake", () => {
    const options = { canonicalize: (value) => value === "C:\\alias" ? "C:\\PCC4SH" : value, paths: path.win32 };
    const exact = { ...project, path: "C:\\PCC4SH" };
    assert.equal(matchDesktopProject([{ ...project, path: "C:\\" }, exact, { ...exact, hostId: "remote" }], "c:\\pcc4sh\\", options), exact);
    assert.equal(matchDesktopProject([exact], "C:\\alias", options), exact);
    assert.throws(() => matchDesktopProject([exact], "C:\\PCC4SH\\web", options), /No saved local/);
    assert.throws(() => matchDesktopProject([exact, { ...exact, projectId: "duplicate" }], "C:\\PCC4SH", options), /Multiple/);
  });

  it("explains an unmatched saved project without exposing other projects", () => {
    const options = { canonicalize: (value) => { if (value.includes("gone")) throw new Error("ENOENT"); return value; }, paths: path.posix };
    const exact = { projectId: "exact-id", projectKind: "local", hostId: "local", path: "/work/app", label: "Exact" };
    const unrelated = { projectId: "secret-id", projectKind: "local", hostId: "local", path: "/private/other", label: "Secret label" };
    const fails = (projects) => { try { matchDesktopProject(projects, "/work/app", options); } catch (error) { return error; } assert.fail("expected no match"); };

    const absent = fails([unrelated]);
    assert.match(absent.message, /No saved local.*No saved project has this exact path\..*will not create a project/);
    assert.equal(absent.code, "DESKTOP_PROJECT_UNMATCHED");
    assert.deepEqual(absent.projectMatch, { status: "absent", reasons: [], uncomparable: 0 });
    assert.doesNotMatch(absent.message, /secret|\/private\/other/i);

    assert.match(fails([{ ...exact, hostId: "remote" }]).message, /not eligible: its host is not local\./);
    assert.match(fails([{ ...exact, projectKind: "worktree" }]).message, /not eligible: its project kind is not local\./);
    assert.match(fails([{ ...exact, projectId: "" }]).message, /not eligible: its project ID is missing\./);
    assert.deepEqual(fails([{ ...exact, hostId: undefined, projectId: undefined }]).projectMatch.reasons, ["host", "metadata"]);

    const stale = fails([{ ...unrelated, path: "/private/gone" }, { ...unrelated, path: undefined }]);
    assert.match(stale.message, /2 saved projects were not compared/);
    assert.doesNotMatch(stale.message, /gone/);
    assert.equal(fails([{ ...exact, hostId: "remote", path: "/remote/gone" }]).projectMatch.uncomparable, 0);
    assert.deepEqual(fails([{ ...exact, hostId: "remote", path: "/work/app" }]).projectMatch.reasons, ["host"]);

    assert.equal(savedProjectStatus([exact, unrelated], "/work/app", options).projectId, "exact-id");
    const matched = savedProjectStatus([exact, unrelated], "/work/app", options);
    assert.equal(matched.status, "matched");
    assert.equal(matched.project, undefined);
    assert.equal(savedProjectStatus([exact, { ...exact, projectId: "two" }], "/work/app", options).status, "ambiguous");
    assert.equal(savedProjectStatus([unrelated], "/work/app", options).status, "absent");
    assert.equal(savedProjectStatus([exact], "/work/gone", options).status, "unresolved");
  });

  it("rejects arbitrary proxy operations, remote targets, unsupported worktrees, and extra arguments", async () => {
    const requests = [
      ["delete_project", {}], ["list_projects", { injected: true }],
      ["list_threads", { limit: 51 }], ["list_threads", { cwd: root }],
      ["create_thread", { prompt: "work", target: { type: "projectless" } }],
      ["create_thread", { prompt: "work", target: { type: "project", projectId: "p", environment: { type: "worktree" } } }],
      ["send_message_to_thread", { threadId: "t", prompt: "work", hostId: "remote" }],
      ["wait_threads", { targets: [{ threadId: "t" }], timeoutMs: 120000 }],
    ];
    for (const [operation, args] of requests) {
      assert.throws(() => validateDesktopOperation(operation, args), /invalid Desktop/);
      const result = await handleRelayRequest({ v: 1, operation, arguments: args }, { resolveExecutor: stubExecutor, dispatchDesktop: () => { throw new Error("must not dispatch"); } });
      assert.equal(result.ok, false);
      assert.equal(result.error.code, "RELAY_BAD_REQUEST");
    }
  });

  it("dispatches one allowlisted operation and decodes native results", async () => {
    let count = 0;
    const result = await handleRelayRequest({ v: 1, operation: "list_projects", arguments: {} }, {
      resolveExecutor: stubExecutor,
      dispatchDesktop: async (args) => {
        count++;
        const params = nativeDesktopOperationParams(args);
        assert.equal(params.tool, "list_projects");
        assert.equal(params.namespace, "codex_app");
        assert.equal(params.threadId, "relay-thread");
        return nativeResult({ projects: [project] });
      },
    });
    assert.equal(count, 1);
    assert.equal(result.operation, "list_projects");
    assert.deepEqual(result.result.projects, [project]);
    assert.throws(() => decodeNativeToolResult({ success: false, contentItems: [{ type: "inputText", text: "Request refused" }] }), /Request refused/);
  });

  it("rejects native self-delivery and unknown envelope fields", async () => {
    let count = 0;
    const options = { resolveExecutor: stubExecutor, dispatchDesktop: async () => { count++; return nativeResult({}); } };
    const result = await handleRelayRequest({ v: 1, operation: "send_message_to_thread", arguments: { threadId: "relay-thread", prompt: "loop" } }, options);
    assert.equal(result.ok, false);
    const invalid = await handleRelayRequest({ v: 1, operation: "list_projects", arguments: {}, targetThreadId: "other" }, options);
    assert.equal(invalid.ok, false);
    const navigation = await handleRelayRequest({ v: 1, operation: "navigate_to_codex_page", arguments: { threadId: "relay-thread" } }, options);
    assert.equal(navigation.ok, false);
    assert.match(navigation.error.message, /internal relay executor/);
    assert.throws(() => nativeDesktopOperationParams({ executorThreadId: "relay-thread", operation: "navigate_to_codex_page", arguments: { threadId: "relay-thread" } }), /internal relay executor/);
    assert.equal(count, 0);
  });

  it("carries Desktop operations through the companion socket", async () => {
    const socketPath = tempSocket();
    const server = new RelaySocketServer({ socketPath, resolveExecutor: stubExecutor, dispatchDesktop: async () => nativeResult({ projects: [project] }) });
    await server.start();
    try {
      const relay = new NativeDesktopRelay({ socketPath });
      const response = await relay.requestDesktop("list_projects", {});
      assert.deepEqual(response.result.projects, [project]);
    } finally { server.stop(); }
  });

  it("creates in the saved checkout with explicit project assignment and no worktree", async () => {
    const calls = [];
    const delivery = new DesktopTaskDelivery({ security: policy(), receipts: new DesktopTaskReceipts({ directory: path.join(tempHome(), "receipts") }), relay: {
      requestDesktop: async (operation, args) => {
        calls.push([operation, args]);
        return { result: operation === "list_projects" ? { projects: [project] } : { threadId: "new-task", hostId: "local" } };
      },
    } });
    const created = await delivery.create({ cwd: root, prompt: "work", name: "Test" });
    assert.equal(created.projectId, project.projectId);
    assert.deepEqual(calls.map(([operation]) => operation), ["list_projects", "create_thread"]);
    assert.deepEqual(calls[1][1].target, { type: "project", projectId: project.projectId, environment: { type: "local" } });
    assert.equal(Object.hasOwn(calls[1][1], "model"), false);
  });

  it("fails closed before creation outside roots or without an exact saved project", async () => {
    const calls = [];
    const delivery = new DesktopTaskDelivery({ security: policy(), receipts: new DesktopTaskReceipts({ directory: path.join(tempHome(), "receipts") }), relay: { requestDesktop: async (op) => { calls.push(op); return { result: { projects: [] } }; } } });
    await assert.rejects(delivery.create({ cwd: path.dirname(root), prompt: "work" }), /outside/);
    assert.equal(calls.length, 0);
    await assert.rejects(delivery.create({ cwd: root, prompt: "work" }), /No saved local.*will not create a project or substitute a different directory/);
    assert.deepEqual(calls, ["list_projects"]);
  });

  it("never repeats creation after an uncertain acknowledgement", async () => {
    let count = 0;
    const delivery = new DesktopTaskDelivery({ security: policy(), receipts: new DesktopTaskReceipts({ directory: path.join(tempHome(), "receipts") }), relay: { requestDesktop: async (op) => {
      if (op === "list_projects") return { result: { projects: [project] } };
      count++;
      return { result: { status: "outcome-unknown", clientThreadId: "pending" } };
    } } });
    await assert.rejects(delivery.create({ cwd: root, prompt: "work" }), /Do not resend/);
    assert.equal(count, 1);
  });

  it("authorizes the existing task before sending, renaming, or opening it", async () => {
    const calls = [];
    const delivery = new DesktopTaskDelivery({ security: policy(), relay: { requestDesktop: async (op) => {
      calls.push(op);
      return { result: { thread: { id: "outside", hostId: "local", cwd: path.dirname(root) } } };
    } } });
    await assert.rejects(delivery.send({ threadId: "outside", prompt: "work", name: "Rename" }), /outside/);
    assert.deepEqual(calls, ["read_thread"]);
  });

  it("does not treat a matching task ID as proof that an uncertain follow-up was accepted", async () => {
    for (const status of ["outcome-unknown", "failed", "rejected"]) {
      let sends = 0;
      const delivery = new DesktopTaskDelivery({ security: policy(), relay: { requestDesktop: async (operation) => {
        if (operation === "read_thread") return { result: { thread: { id: "task", hostId: "local", cwd: root }, turns: [{ id: "old" }] } };
        sends++;
        return { result: { threadId: "task", status } };
      } } });
      await assert.rejects(delivery.send({ threadId: "task", prompt: "work" }), /Do not resend/);
      assert.equal(sends, 1);
    }
  });

  it("ignores the previous completed turn and withholds uncorroborated follow-up text", async () => {
    let count = 0;
    let elapsed = 0;
    const delivery = new DesktopTaskDelivery({ now: () => elapsed, sleep: async (ms) => { elapsed += ms; }, relay: { requestDesktop: async () => {
      count++;
      const id = count === 1 ? "previous" : "new-turn";
      return { result: { polls: [{ thread: { id: "task", hostId: "local", status: { type: "idle" } }, cursor: `cursor-${count}`, latestTurn: { id, status: "completed" }, latestAssistantMessage: { turnId: id, phase: "final_answer", text: id } }] } };
    } } });
    const result = await delivery.wait("task", { previousTurnId: "previous", timeoutMs: 5000 });
    assert.equal(count, 2);
    assert.equal(result.turnId, "new-turn");
    assert.equal(result.status, "completed");
    assert.equal(result.text, "");
    assert.equal(result.responseStatus, "unavailable");
    assert.deepEqual(result.assistantItems, []);
  });

  it("stops observing on timeout without pausing or interrupting the task", async () => {
    const calls = [];
    let elapsed = 0;
    const delivery = new DesktopTaskDelivery({ now: () => elapsed, sleep: async (ms) => { elapsed += ms; }, relay: { requestDesktop: async (op) => {
      calls.push(op);
      return { result: { polls: [{ thread: { id: "task", hostId: "local", status: { type: "active" } }, latestTurn: { id: "turn", status: "inProgress" } }] } };
    } } });
    const result = await delivery.wait("task", { timeoutMs: 3000 });
    assert.equal(result.status, "timeout");
    assert.equal(calls.every((op) => op === "wait_threads"), true);
  });
});

/**
 * A companion killed with SIGKILL never runs its cleanup, so the socket file
 * survives it. Node unlinks the path on an orderly `server.close()`, so the
 * leftover has to come from a process that really was killed - anything else
 * tests a situation that cannot happen.
 */
function killedListener(socketPath) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [
      "-e",
      `require("net").createServer().listen(${JSON.stringify(socketPath)}, () => console.log("up"))`,
    ]);
    child.stdout.on("data", () => {
      child.on("exit", () => resolve());
      child.kill("SIGKILL");
    });
    child.on("error", reject);
  });
}

function tempHome() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "native-relay-"));
  temps.push(dir);
  return dir;
}

/**
 * A unix socket path is capped near 104 bytes on macOS, and the temp
 * directories this suite creates are long enough to reach it. Sockets get their
 * own short directory so a passing test is not a fact about how deep the
 * runner's TMPDIR happens to be.
 */
function tempSocket() {
  if (IS_WINDOWS) return tempNamedPipe();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nr-"));
  temps.push(dir);
  return path.join(dir, "s.sock");
}

function tempNamedPipe() {
  return "\\\\.\\pipe\\LOCAL\\codex-native-relay-test-" + process.pid + "-" + Math.random().toString(16).slice(2);
}

function replyInChunks(t, chunks) {
  const socket = new net.Socket();
  t.mock.method(net, "connect", () => {
    queueMicrotask(() => socket.emit("connect"));
    return socket;
  });
  return t.mock.method(socket, "write", () => {
    queueMicrotask(() => {
      for (const chunk of chunks) socket.emit("data", chunk);
    });
    return true;
  });
}

function splitResponse(frame) {
  const split = frame.indexOf(Buffer.from("ế")) + 1;
  const chunks = [frame.subarray(0, 1), frame.subarray(1, 3), frame.subarray(3, split)];
  for (let offset = split; offset < frame.length; offset += 4096) chunks.push(frame.subarray(offset, offset + 4096));
  return chunks;
}

function windowsCommandLine(args) {
  return args.map((arg) => `"${arg.replace(/(\\*)"/g, (_match, slashes) => `${slashes.repeat(2)}\\"`).replace(/(\\+)$/, "$1$1")}"`).join(" ");
}

after(() => {
  for (const dir of temps) fs.rmSync(dir, { recursive: true, force: true });
});

describe("relay executor thread resolution", () => {
  it("prefers an explicit CODEX_RELAY_ID over the persisted one", () => {
    const home = tempHome();
    writeRelayConfig({ relayThreadId: "persisted" }, { CODEX_HOME: home });
    const resolved = resolveRelayThreadId({ CODEX_HOME: home, CODEX_RELAY_ID: " from-env " });
    assert.equal(resolved.threadId, "from-env");
    assert.equal(resolved.source, "CODEX_RELAY_ID");
  });

  it("falls back to the thread bootstrapped into native-relay.json", () => {
    const home = tempHome();
    const file = writeRelayConfig({ relayThreadId: "persisted-thread" }, { CODEX_HOME: home });
    assert.equal(file, relayConfigPath({ CODEX_HOME: home }));
    assert.equal(fs.statSync(file).mode & 0o777, IS_WINDOWS ? fs.statSync(file).mode & 0o777 : 0o600);

    const resolved = resolveRelayThreadId({ CODEX_HOME: home });
    assert.equal(resolved.threadId, "persisted-thread");
    assert.equal(resolved.source, file);
  });

  /**
   * Codex validates the executor thread and answers NATIVE_DISPATCH_FAILED for
   * an id it does not know, which says nothing about the missing configuration
   * that produced it. Failing here instead keeps the cause attached to the
   * error, and never invents an id to find out.
   */
  it("fails with the fix rather than inventing an executor thread", () => {
    const home = tempHome();
    assert.throws(
      () => resolveRelayThreadId({ CODEX_HOME: home }),
      (err) => {
        assert.ok(err instanceof NativeRelayError);
        assert.equal(err.code, "RELAY_THREAD_UNCONFIGURED");
        assert.match(err.message, /CODEX_RELAY_ID/);
        assert.match(err.message, /install-native-relay/);
        return true;
      },
    );
  });

  it("never replaces a config that could not be read", (t) => {
    const home = tempHome();
    const env = { CODEX_HOME: home };
    const file = writeRelayConfig({ relayThreadId: "keep", desktopTasks: false }, env);
    const saved = fs.readFileSync(file, "utf8");
    const read = fs.readFileSync;
    let failures = 1;
    t.mock.method(fs, "readFileSync", (target, ...args) => {
      if (target === file && failures-- > 0) throw Object.assign(new Error("busy"), { code: "EBUSY" });
      return read(target, ...args);
    });
    assert.equal(readRelayConfig(env, { strict: true }).relayThreadId, "keep");
    failures = Infinity;
    assert.throws(() => writeRelayConfig({ desktopTasks: true }, env), { code: "EBUSY" });
    assert.equal(readRelayConfig(env), null);
    t.mock.restoreAll();
    assert.equal(fs.readFileSync(file, "utf8"), saved);
    assert.deepEqual(fs.readdirSync(home), [path.basename(file)]);
  });

  it("ignores a corrupt or non-object config instead of throwing", () => {
    const home = tempHome();
    fs.writeFileSync(relayConfigPath({ CODEX_HOME: home }), "not json at all");
    assert.equal(readRelayConfig({ CODEX_HOME: home }), null);
    assert.throws(() => resolveRelayThreadId({ CODEX_HOME: home }), /RELAY_THREAD_UNCONFIGURED|No Codex relay thread/);
  });
});

describe("native relay availability", () => {
  it("stays off where the Codex Desktop native pipe does not exist", () => {
    const status = nativeRelayStatus({
      CODEX_HOME: tempHome(),
      CODEX_NATIVE_RELAY_SOCKET: IS_WINDOWS ? tempNamedPipe() : undefined,
      CODEX_BRIDGE_NATIVE_RELAY: "auto",
    });
    assert.equal(status.enabled, false);
    assert.ok(status.reason, "an unavailable backend must say why");
  });

  it("can be switched off explicitly even where it would work", () => {
    const socket = tempSocket();
    const status = nativeRelayStatus({ CODEX_NATIVE_RELAY_SOCKET: socket, CODEX_BRIDGE_NATIVE_RELAY: "0" });
    assert.equal(status.enabled, false);
    assert.match(status.reason, /disabled/);
  });

  it("reports a missing companion socket by path, not as a bare failure", () => {
    const socket = tempSocket();
    const status = nativeRelayStatus({ CODEX_NATIVE_RELAY_SOCKET: socket, CODEX_BRIDGE_NATIVE_RELAY: "1" });
    assert.equal(status.enabled, false);
    assert.match(status.reason, new RegExp(socket.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  });

  it("resolves the socket under the Codex home by default", () => {
    const home = tempHome();
    assert.equal(
      relaySocketPath({ CODEX_HOME: home }),
      IS_WINDOWS ? "\\\\.\\pipe\\LOCAL\\codex-native-relay" : path.join(home, "native-relay.sock"),
    );
  });
});

describe("native dispatch parameters", () => {
  /**
   * The one shape in this project with no published schema behind it. Pinned so
   * a change to it is a deliberate edit to a named function rather than a
   * silent drift inside a request nobody reads.
   */
  it("keeps the executor context distinct from the destination", () => {
    const first = nativeDispatchParams({ executorThreadId: "relay-1", targetThreadId: "open-in-desktop", message: "hello" });
    const second = nativeDispatchParams({ executorThreadId: "relay-1", targetThreadId: "open-in-desktop", message: "hello" });
    assert.equal(NATIVE_DISPATCH_METHOD, "tools/call");
    assert.deepEqual(first, {
      arguments: { threadId: "open-in-desktop", prompt: "hello" },
      callerSource: "codex",
      callId: first.callId,
      namespace: "codex_app",
      threadId: "relay-1",
      tool: "send_message_to_thread",
      turnId: first.turnId,
    });
    assert.match(first.callId, /^codex-native-relay-[0-9a-f-]{36}$/);
    assert.match(first.turnId, /^codex-native-relay-turn-[0-9a-f-]{36}$/);
    assert.notEqual(first.callId, second.callId);
    assert.notEqual(first.turnId, second.turnId);
  });
});

describe("companion request handling", () => {
  const executor = () => ({ threadId: "relay-thread", source: "test" });

  it("dispatches a well-formed request through the executor thread", async () => {
    const calls = [];
    const response = await handleRelayRequest(
      { targetThreadId: "open-thread", message: "from Claude" },
      { dispatch: async (args) => (calls.push(args), { success: true }), resolveExecutor: executor },
    );
    assert.deepEqual(calls, [
      { executorThreadId: "relay-thread", targetThreadId: "open-thread", message: "from Claude" },
    ]);
    assert.equal(response.ok, true);
    assert.equal(response.targetThreadId, "open-thread");
    assert.deepEqual(response.result, { success: true });
  });

  it("refuses an incomplete request without dispatching it", async () => {
    let dispatched = 0;
    const dispatch = async () => {
      dispatched += 1;
    };
    for (const payload of [{}, { targetThreadId: "t" }, { message: "m" }, { targetThreadId: "  ", message: "m" }, { targetThreadId: "t", message: "   " }]) {
      const response = await handleRelayRequest(payload, { dispatch, resolveExecutor: executor });
      assert.equal(response.ok, false, `${JSON.stringify(payload)} must be refused`);
      assert.equal(response.error.code, "RELAY_BAD_REQUEST");
    }
    assert.equal(dispatched, 0, "a malformed request must never reach Codex");
  });

  it("rejects a contradictory native send even if the outer call succeeded", async () => {
    const targetThreadId = "open-thread";
    const send = result => handleRelayRequest({ targetThreadId, message: "once" }, {
      dispatch: async () => result, resolveExecutor: executor,
    });
    for (const payload of [
      { threadId: "wrong" }, { targetThreadId: "wrong" }, { threadId: targetThreadId, success: false },
      { threadId: targetThreadId, isError: true }, { threadId: targetThreadId, status: "failed" },
      { threadId: targetThreadId, firstTurn: { status: "rejected" } }, { threadId: null },
      { success: "false" }, { error: { message: "not delivered" } }, false, [],
    ]) {
      for (const wrapper of [{ structuredContent: payload }, { contentItems: [{ type: "inputText", text: JSON.stringify(payload) }] }]) {
        const response = await send({ success: true, ...wrapper });
        assert.equal(response.ok, false, JSON.stringify(wrapper));
        assert.equal(response.error.code, "NATIVE_DELIVERY_UNCONFIRMED");
        assert.notEqual(response.error.sent, false);
      }
    }
    const confirmed = { success: true, structuredContent: { threadId: targetThreadId, status: "accepted" } };
    assert.equal((await send(confirmed)).ok, true);
    assert.equal((await send({ ...confirmed, status: "failed" })).ok, false);
    assert.equal((await send({ ...confirmed, threadId: "wrong" })).ok, false);
  });

  /**
   * Codex accepts the relay thread as a destination like any other, so a
   * mistaken bind would deliver the message into the invisible relay thread
   * and report success. Nothing downstream could tell that apart from delivery.
   */
  it("refuses to deliver into its own executor thread", async () => {
    const response = await handleRelayRequest(
      { targetThreadId: "relay-thread", message: "hello" },
      { dispatch: async () => assert.fail("must not dispatch"), resolveExecutor: executor },
    );
    assert.equal(response.ok, false);
    assert.equal(response.error.code, "RELAY_BAD_REQUEST");
  });

  it("reports an unconfigured executor thread as configuration, not as a dispatch failure", async () => {
    const response = await handleRelayRequest(
      { targetThreadId: "open-thread", message: "hello" },
      {
        dispatch: async () => assert.fail("must not dispatch"),
        resolveExecutor: () => {
          throw new NativeRelayError("nothing configured", "RELAY_THREAD_UNCONFIGURED");
        },
      },
    );
    assert.equal(response.ok, false);
    assert.equal(response.error.code, "RELAY_THREAD_UNCONFIGURED");
  });

  /**
   * A JSON-RPC rejection arrives with a numeric code, and echoing it would put
   * -32601 in a field whose every other value is a string this project defines.
   */
  it("does not leak a numeric JSON-RPC code into the relay error code", async () => {
    const response = await handleRelayRequest(
      { targetThreadId: "open-thread", message: "hello" },
      {
        dispatch: async () => {
          const err = new Error("Method not found");
          err.code = -32601;
          throw err;
        },
        resolveExecutor: executor,
      },
    );
    assert.equal(response.ok, false);
    assert.equal(response.error.code, "NATIVE_DISPATCH_FAILED");
    assert.match(response.error.message, /Method not found/);
  });

  it("requires an explicit successful native result", async () => {
    for (const result of [undefined, null, {}, { success: false }, { success: "true" }, { success: true, isError: true }]) {
      const response = await handleRelayRequest(
        { targetThreadId: "open-thread", message: "hello" },
        { dispatch: async () => result, resolveExecutor: executor },
      );
      assert.equal(response.ok, false);
      assert.equal(response.error.code, "NATIVE_DISPATCH_FAILED");
    }
  });

  it("refuses unsupported envelopes before dispatch", async () => {
    for (const payload of [[], null, "hello", { v: 2, targetThreadId: "t", message: "m" }, { targetThreadId: "t", message: "m", command: "extra" }]) {
      const response = await handleRelayRequest(payload, { dispatch: async () => assert.fail("must not dispatch"), resolveExecutor: executor });
      assert.equal(response.error.code, "RELAY_BAD_REQUEST");
    }
  });
});

describe("relay socket round trip", () => {
  it("carries one message to the companion and one acknowledgement back", async () => {
    const socketPath = tempSocket();
    const seen = [];
    const server = new RelaySocketServer({
      socketPath,
      dispatch: async (args) => (seen.push(args), { success: true }),
      resolveExecutor: () => ({ threadId: "relay-thread", source: "test" }),
    });
    await server.start();
    try {
      if (!IS_WINDOWS) assert.equal(fs.statSync(socketPath).mode & 0o777, 0o600, "the file mode is the whole security boundary");

      const relay = new NativeDesktopRelay({
        socketPath,
        env: { CODEX_RELAY_ID: "relay-thread", CODEX_BRIDGE_NATIVE_RELAY: "1" },
      });
      assert.equal(relay.available, true);
      const ack = await relay.sendMessage("open-thread", "hello from Claude");
      assert.equal(ack.ok, true);
      assert.equal(ack.targetThreadId, "open-thread");
      assert.deepEqual(seen, [
        { executorThreadId: "relay-thread", targetThreadId: "open-thread", message: "hello from Claude" },
      ]);
    } finally {
      server.stop();
    }
  });

  it("surfaces a refusal from Codex as an error that says the companion answered", async () => {
    const socketPath = tempSocket();
    const server = new RelaySocketServer({
      socketPath,
      dispatch: async () => {
        throw new NativeRelayError("thread not found", "NATIVE_DISPATCH_FAILED");
      },
      resolveExecutor: () => ({ threadId: "relay-thread", source: "test" }),
    });
    await server.start();
    try {
      const relay = new NativeDesktopRelay({ socketPath, env: { CODEX_RELAY_ID: "relay-thread" } });
      await assert.rejects(
        () => relay.sendMessage("synthetic-uuid", "hello"),
        (err) => {
          assert.equal(err.code, "NATIVE_DISPATCH_FAILED");
          assert.equal(err.reachedCompanion, true, "Codex has already answered; retrying elsewhere only adds a lock failure");
          return true;
        },
      );
    } finally {
      server.stop();
    }
  });

  it("reports an absent companion as unreachable rather than as a refusal", async () => {
    const relay = new NativeDesktopRelay({ socketPath: tempSocket(), env: {} });
    await assert.rejects(
      () => relay.sendMessage("open-thread", "hello"),
      (err) => {
        assert.equal(err.code, "RELAY_UNREACHABLE");
        assert.equal(err.reachedCompanion, false, "nothing was asked, so the app-server path still deserves its turn");
        return true;
      },
    );
  });

  it("refuses to send a frame larger than the companion will buffer", async () => {
    const relay = new NativeDesktopRelay({ socketPath: tempSocket(), env: {} });
    await assert.rejects(
      () => relay.sendMessage("open-thread", "x".repeat(MAX_FRAME_BYTES + 1)),
      (err) => {
        assert.equal(err.code, "RELAY_MESSAGE_TOO_LARGE");
        return true;
      },
    );
  });

  it("carries large Desktop read and observation results across both relay hops", async () => {
    const text = "Chào sếp 👋".repeat(20000);
    const native = await nativePipe((request, socket) => {
      socket.write(nativeFrame({ jsonrpc: "2.0", id: request.id, result: {
        success: true, structuredContent: { text, operation: request.params.tool },
      } }));
    });
    const client = new NativeToolsClient({ env: {}, socketPath: native.socketPath });
    const server = new RelaySocketServer({
      socketPath: tempSocket(), resolveExecutor: stubExecutor,
      dispatchDesktop: (args, options) => client.dispatchDesktop(args, options),
    });
    await server.start();
    try {
      assert.ok(Buffer.byteLength(text) > MAX_FRAME_BYTES);
      const relay = new NativeDesktopRelay({ socketPath: server.socketPath, env: {} });
      for (const [operation, args] of [
        ["read_thread", { threadId: "task" }],
        ["wait_threads", { targets: [{ threadId: "task" }], timeoutMs: 0 }],
      ]) {
        const response = await relay.requestDesktop(operation, args);
        assert.deepEqual(response.result, { text, operation });
      }
    } finally {
      server.stop();
      client.close();
      await native.close();
    }
  });

  it("bounds companion responses and preserves uncertain delivery for oversized results", async () => {
    let dispatches = 0;
    const server = new RelaySocketServer({
      socketPath: tempSocket(), resolveExecutor: stubExecutor,
      dispatchDesktop: async () => {
        dispatches += 1;
        return { success: true, structuredContent: { text: "ế".repeat(MAX_RESPONSE_FRAME_BYTES / 3) } };
      },
    });
    await server.start();
    try {
      const relay = new NativeDesktopRelay({ socketPath: server.socketPath, env: {} });
      await assert.rejects(() => relay.requestDesktop("read_thread", { threadId: "task" }), (error) => {
        assert.equal(error.code, "RESPONSE_TOO_LARGE");
        assert.equal(error.reachedCompanion, true);
        assert.notEqual(error.sent, false);
        assert.match(error.message, /reduce the requested turns or outputs/);
        return true;
      });
      assert.equal(dispatches, 1);
    } finally {
      server.stop();
    }
  });

  it("rejects oversized unfinished responses from a companion", async () => {
    const socketPath = tempSocket();
    const server = net.createServer((socket) => {
      socket.on("error", () => {});
      socket.once("data", () => socket.end(Buffer.alloc(MAX_RESPONSE_FRAME_BYTES + 1, 120)));
    });
    await new Promise((resolve) => server.listen(socketPath, resolve));
    try {
      const relay = new NativeDesktopRelay({ socketPath, env: {} });
      await assert.rejects(() => relay.requestDesktop("read_thread", { threadId: "task" }), {
        code: "RESPONSE_TOO_LARGE", reachedCompanion: true, boundary: "companion-to-bridge",
        bytes: MAX_RESPONSE_FRAME_BYTES + 1, limit: MAX_RESPONSE_FRAME_BYTES,
      });
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it("assembles fragmented companion responses without recopying earlier chunks", async t => {
    const text = "ế" + "x".repeat(256 * 1024);
    const line = Buffer.from(JSON.stringify({ v: 1, ok: true, targetThreadId: "target", result: { success: true, text } }) + "\n");
    const writes = replyInChunks(t, splitResponse(line));
    const concat = t.mock.method(Buffer, "concat");
    const relay = new NativeDesktopRelay({ socketPath: tempSocket(), env: {} });
    assert.equal((await relay.sendMessage("target", "once")).result.text, text);
    assert.equal(writes.mock.callCount(), 1);
    assert.ok(concat.mock.calls.reduce((total, call) => total + call.result.length, 0) <= line.length);
  });

  it("counts the companion newline at the exact byte limit and ignores trailing data", async t => {
    const response = { v: 1, ok: true, targetThreadId: "target", result: { success: true, text: "ế" } };
    response.result.text += "x".repeat(MAX_RESPONSE_FRAME_BYTES - Buffer.byteLength(JSON.stringify(response)) - 1);
    const body = Buffer.from(JSON.stringify(response));
    const writes = replyInChunks(t, [body, Buffer.from("\ntrailing data")]);
    const relay = new NativeDesktopRelay({ socketPath: tempSocket(), env: {} });
    assert.equal((await relay.sendMessage("target", "once")).result.text, response.result.text);
    assert.equal(writes.mock.callCount(), 1);
  });

  for (const [scenario, response] of [
    ["missing acknowledgement", {}],
    ["different recipient", { targetThreadId: "other", result: { success: true } }],
    ["rejected turn", { targetThreadId: "target", result: { success: true, structuredContent: { threadId: "target", firstTurn: { status: "rejected" } } } }],
  ]) it(`checks a legacy relay response for a ${scenario} before confirming a send`, async t => {
    const writes = replyInChunks(t, [Buffer.from(JSON.stringify({ v: 1, ok: true, ...response }) + "\n")]);
    const relay = new NativeDesktopRelay({ socketPath: tempSocket(), env: {} });
    await assert.rejects(relay.sendMessage("target", "once"), { code: "RELAY_DELIVERY_UNCONFIRMED", reachedCompanion: true });
    assert.equal(writes.mock.callCount(), 1);
  });

  it("rejects an over-limit companion newline before parsing a second frame", async t => {
    const writes = replyInChunks(t, [Buffer.alloc(MAX_RESPONSE_FRAME_BYTES, 32), Buffer.from('\n{"v":1,"ok":true}\n')]);
    const relay = new NativeDesktopRelay({ socketPath: tempSocket(), env: {} });
    await assert.rejects(() => relay.sendMessage("target", "once"), {
      code: "RESPONSE_TOO_LARGE", reachedCompanion: true, boundary: "companion-to-bridge",
      bytes: MAX_RESPONSE_FRAME_BYTES + 1, limit: MAX_RESPONSE_FRAME_BYTES,
    });
    assert.equal(writes.mock.callCount(), 1);
  });

  it("rejects a malformed fragmented companion response without accepting a later line", async t => {
    const writes = replyInChunks(t, [Buffer.from('{"v":'), Buffer.from('}\n{"v":1,"ok":true}\n')]);
    const relay = new NativeDesktopRelay({ socketPath: tempSocket(), env: {} });
    await assert.rejects(() => relay.sendMessage("target", "once"), { code: "RELAY_BAD_RESPONSE", reachedCompanion: true });
    assert.equal(writes.mock.callCount(), 1);
  });

  /**
   * A companion killed with SIGKILL leaves the socket file behind. Binding has
   * to reclaim that address, or the relay stays down until someone deletes a
   * file by hand.
   */
  it("reclaims the socket a killed companion left behind", { skip: IS_WINDOWS }, async () => {
    const socketPath = tempSocket();
    await killedListener(socketPath);
    assert.ok(fs.existsSync(socketPath), "the leftover file is the situation under test");

    const second = new RelaySocketServer({ socketPath, dispatch: async () => ({ success: true, second: true }), resolveExecutor: stubExecutor });
    await second.start();
    try {
      const relay = new NativeDesktopRelay({ socketPath, env: { CODEX_RELAY_ID: "relay-thread" } });
      const ack = await relay.sendMessage("open-thread", "hello");
      assert.deepEqual(ack.result, { success: true, second: true });
    } finally {
      second.stop();
    }
  });

  /**
   * Codex Desktop can launch more than one companion. Blindly unlinking the
   * socket would let the second one steal the address from a live first one,
   * and messages would then reach whichever process bound last.
   */
  it("refuses to take the socket away from a live companion", async () => {
    const socketPath = tempSocket();
    const live = new RelaySocketServer({ socketPath, dispatch: async () => ({ success: true }), resolveExecutor: stubExecutor });
    await live.start();
    try {
      const rival = new RelaySocketServer({ socketPath, dispatch: async () => ({ success: true }), resolveExecutor: stubExecutor });
      await assert.rejects(() => rival.start(), /already owns/);
      const relay = new NativeDesktopRelay({ socketPath, env: { CODEX_RELAY_ID: "relay-thread" } });
      assert.equal((await relay.sendMessage("open-thread", "still here")).ok, true);
    } finally {
      live.stop();
    }
  });

  it("reports a shared companion listening until its socket owner stops", async () => {
    const socketPath = tempSocket();
    const options = { socketPath, dispatch: async () => assert.fail("a status probe must not dispatch a user message"), resolveExecutor: stubExecutor };
    const owner = new RelaySocketServer(options);
    const observer = new RelaySocketServer(options);
    await owner.start();
    try {
      assert.equal(await owner.isListening(), true);
      assert.equal(observer.started, false);
      assert.equal(await observer.isListening(), true);
      assert.equal(observer.started, false);
      const stopped = new Promise((resolve) => owner.server.once("close", resolve));
      owner.stop();
      await stopped;
      assert.equal(await observer.isListening(), false);
      assert.equal(observer.started, false);
    } finally {
      owner.stop();
      observer.stop();
    }
  });

  /**
   * A relay socket whose mode could not be set is not a degraded relay, it is
   * an open one: anything on the machine could then put text into a Codex
   * thread. Refusing leaves claude-bridge on the app-server path, which is
   * where it was before this backend existed.
   */
  it("refuses to serve a socket it could not make private", async () => {
    const socketPath = tempSocket();
    const server = new RelaySocketServer({
      socketPath,
      dispatch: async () => ({ success: true }),
      resolveExecutor: stubExecutor,
      restrictSocket: () => {
        throw new Error("EPERM: operation not permitted");
      },
    });
    await assert.rejects(() => server.start(), /mode could not be restricted/);
    assert.equal(server.started, false);

    await assert.rejects(
      () => new NativeDesktopRelay({ socketPath, env: {} }).sendMessage("open-thread", "hello"),
      (err) => {
        assert.equal(err.code, "RELAY_UNREACHABLE", "a refused socket must not keep answering");
        return true;
      },
    );
  });

  it("answers malformed JSON without dropping the connection", async () => {
    const socketPath = tempSocket();
    const server = new RelaySocketServer({ socketPath, dispatch: async () => assert.fail("must not dispatch"), resolveExecutor: stubExecutor });
    await server.start();
    try {
      const response = await new Promise((resolve, reject) => {
        let buffer = "";
        const socket = net.connect({ path: socketPath }, () => socket.write("{not json\n"));
        socket.on("data", (chunk) => {
          buffer += chunk.toString("utf8");
          if (!buffer.includes("\n")) return;
          socket.destroy();
          resolve(JSON.parse(buffer.split("\n")[0]));
        });
        socket.on("error", reject);
      });
      assert.equal(response.ok, false);
      assert.equal(response.error.code, "RELAY_BAD_REQUEST");
    } finally {
      server.stop();
    }
  });

  it("preserves UTF-8 split across request chunks and handles only one request per connection", async () => {
    const seen = [];
    const server = new RelaySocketServer({
      socketPath: tempSocket(),
      dispatch: async (args) => (seen.push(args), { success: true }),
      resolveExecutor: stubExecutor,
    });
    await server.start();
    try {
      const line = Buffer.from(`${JSON.stringify({ v: 1, targetThreadId: "open-thread", message: "Chào sếp 👋" })}\n`);
      const split = line.indexOf(Buffer.from("ế")) + 1;
      const response = await relayRawRequest(server.socketPath, [line.subarray(0, split), Buffer.concat([line.subarray(split), line])]);
      assert.equal(response.ok, true);
      assert.equal(seen.length, 1);
      assert.equal(seen[0].message, "Chào sếp 👋");
    } finally {
      server.stop();
    }
  });

  it("returns a size refusal for an oversized unfinished request", async () => {
    const server = new RelaySocketServer({ socketPath: tempSocket(), dispatch: async () => assert.fail("must not dispatch"), resolveExecutor: stubExecutor });
    await server.start();
    try {
      const response = await relayRawRequest(server.socketPath, [Buffer.alloc(MAX_FRAME_BYTES + 1, 120)]);
      assert.equal(response.error.code, "RELAY_MESSAGE_TOO_LARGE");
    } finally {
      server.stop();
    }
  });

  it("does not resend through the app-server when the acknowledgement is lost", async () => {
    const socketPath = tempSocket();
    let requests = 0;
    const server = net.createServer((socket) => socket.once("data", () => {
      requests += 1;
      socket.destroy();
    }));
    await new Promise((resolve) => server.listen(socketPath, resolve));
    try {
      const delivery = createThreadDelivery({
        codex: { ensureThreadAttached: () => assert.fail("delivery may already have occurred") },
        relay: new NativeDesktopRelay({ socketPath, env: { CODEX_BRIDGE_NATIVE_RELAY: "1" } }),
      });
      await assert.rejects(() => delivery.deliver("open-thread", "hello"), (err) => {
        assert.equal(err.code, "RELAY_DELIVERY_UNCONFIRMED");
        assert.equal(err.reachedCompanion, true);
        return true;
      });
      assert.equal(requests, 1);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it("preserves UTF-8 split across acknowledgement chunks", async () => {
    const socketPath = tempSocket();
    const line = Buffer.from(`${JSON.stringify({ ok: false, v: 1, error: { code: "NATIVE_DISPATCH_FAILED", message: "Chào sếp 👋" } })}\n`);
    const split = line.indexOf(Buffer.from("ế")) + 1;
    const server = net.createServer((socket) => socket.once("data", () => {
      socket.write(line.subarray(0, split));
      globalThis.setTimeout(() => socket.end(line.subarray(split)), 10);
    }));
    await new Promise((resolve) => server.listen(socketPath, resolve));
    try {
      await assert.rejects(() => new NativeDesktopRelay({ socketPath }).sendMessage("t", "m"), (err) => {
        assert.equal(err.message, "Chào sếp 👋");
        return true;
      });
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

describe("Windows named-pipe relay", { skip: IS_WINDOWS ? false : "Windows named-pipe regression" }, () => {
  it("carries a message through the Windows relay pipe", async () => {
    const socketPath = tempNamedPipe();
    const seen = [];
    const server = new RelaySocketServer({
      socketPath,
      dispatch: async (args) => (seen.push(args), { success: true }),
      resolveExecutor: stubExecutor,
    });
    await server.start();
    try {
      const relay = new NativeDesktopRelay({
        socketPath,
        env: { CODEX_RELAY_ID: "relay-thread", CODEX_BRIDGE_NATIVE_RELAY: "1" },
      });
      assert.equal(relay.available, true);
      const ack = await relay.sendMessage("open-thread", "hello from Claude");
      assert.equal(ack.ok, true);
      assert.deepEqual(seen, [
        { executorThreadId: "relay-thread", targetThreadId: "open-thread", message: "hello from Claude" },
      ]);
    } finally {
      server.stop();
    }
  });
});

describe("thread delivery backend", () => {
  const workingRelay = (calls) => ({
    status: () => ({ enabled: true, socketPath: "/relay.sock", reason: null }),
    sendMessage: async (threadId, text) => (calls.push({ threadId, text }), { ok: true }),
  });

  it("delivers through Codex Desktop without attaching the thread", async () => {
    const calls = [];
    const codex = {
      ensureThreadAttached: async () => assert.fail("the desktop owns the writer lock; nothing may attach"),
    };
    const delivery = createThreadDelivery({ codex, relay: workingRelay(calls) });
    const result = await delivery.deliver("open-thread", "hello");
    assert.equal(result.backend, NATIVE_BACKEND);
    assert.deepEqual(calls, [{ threadId: "open-thread", text: "hello" }]);
    assert.match(delivery.describe(), /codex-desktop-native/);
  });

  it("uses the app-server path when no companion is installed", async () => {
    const attached = [];
    const codex = {
      ensureThreadAttached: async (threadId) => attached.push(threadId),
      subscribe: () => () => {},
      subscribeDisconnect: () => () => {},
      request: async () => ({ turn: { id: "turn-1" } }),
    };
    const relay = {
      status: () => ({ enabled: false, socketPath: "/relay.sock", reason: "no companion socket" }),
      sendMessage: async () => assert.fail("an unavailable relay must not be called"),
    };
    const delivery = createThreadDelivery({ codex, relay, timeoutMs: 50, desktopOnly: false });
    const result = await delivery.deliver("lonely-thread", "hello");
    assert.equal(result.backend, APP_SERVER_BACKEND);
    assert.deepEqual(attached, ["lonely-thread"]);
    assert.match(delivery.describe(), /app-server/);
  });

  it("releases only the fallback thread after a terminal turn", async () => {
    let listener;
    const released = [];
    const codex = {
      ensureThreadAttached: async () => {},
      subscribe: (_threadId, callback) => {
        listener = callback;
        return () => {};
      },
      subscribeDisconnect: () => () => {},
      request: async (method) => {
        if (method === "turn/start") {
          globalThis.setTimeout(
            () => listener({ method: "turn/completed", params: { turn: { id: "turn-1", status: "completed" } } }),
            0,
          );
          return { turn: { id: "turn-1" } };
        }
        return {};
      },
      releaseThread: async (threadId) => {
        released.push(threadId);
        return { released: true };
      },
      stopServer: async () => assert.fail("must not stop the shared app-server"),
    };
    const relay = {
      status: () => ({ enabled: false, socketPath: "/relay.sock", reason: "no companion socket" }),
      sendMessage: async () => assert.fail("an unavailable relay must not be called"),
    };
    const delivery = createThreadDelivery({ codex, relay, timeoutMs: 100, releaseAfterTurn: true, desktopOnly: false });
    const result = await delivery.deliver("fallback-thread", "hello");
    assert.equal(result.turn.status, "completed");
    assert.deepEqual(released, ["fallback-thread"]);
  });

  it("falls back when the companion is gone, and only then", async () => {
    const attached = [];
    const codex = {
      ensureThreadAttached: async (threadId) => attached.push(threadId),
      subscribe: () => () => {},
      subscribeDisconnect: () => () => {},
      request: async () => ({ turn: { id: "turn-1" } }),
    };
    const unreachable = {
      status: () => ({ enabled: true, socketPath: "/relay.sock", reason: null }),
      sendMessage: async () => {
        throw new NativeRelayError("socket vanished", "RELAY_UNREACHABLE");
      },
    };
    const fellBack = await createThreadDelivery({ codex, relay: unreachable, timeoutMs: 50, desktopOnly: false }).deliver("t", "hello");
    assert.equal(fellBack.backend, APP_SERVER_BACKEND);
    assert.deepEqual(attached, ["t"]);

    /**
     * Once Codex itself has refused, a second app-server would contend for the
     * ~/.codex state and then fail on the very writer lock this backend exists
     * to avoid - a slower way to produce the same error.
     */
    const refused = {
      status: () => ({ enabled: true, socketPath: "/relay.sock", reason: null }),
      sendMessage: async () => {
        throw new NativeRelayError("no such thread", "NATIVE_DISPATCH_FAILED", { reachedCompanion: true });
      },
    };
    const noFallback = createThreadDelivery({
      codex: { ensureThreadAttached: async () => assert.fail("must not attach after Codex refused") },
      relay: refused,
    });
    await assert.rejects(() => noFallback.deliver("t", "hello"), /no such thread/);
  });

  it("does not bypass native message validation with an app-server fallback", async () => {
    const relay = {
      status: () => ({ enabled: true }),
      sendMessage: async () => { throw new NativeRelayError("too large", "RELAY_MESSAGE_TOO_LARGE"); },
    };
    const delivery = createThreadDelivery({ codex: { ensureThreadAttached: () => assert.fail("must not bypass validation") }, relay });
    await assert.rejects(() => delivery.deliver("t", "x"), { code: "RELAY_MESSAGE_TOO_LARGE" });
  });

  it("blocks all external fallback in Desktop-only mode when the relay is absent or unreachable", async () => {
    const codex = { ensureThreadAttached: () => assert.fail("Desktop-only mode must never attach through another server") };
    for (const enabled of [false, true]) {
      const relay = {
        status: () => ({ enabled, reason: "no companion", socketPath: "/absent.sock" }),
        sendMessage: async () => { throw new NativeRelayError("no companion", "RELAY_UNREACHABLE"); },
      };
      const delivery = createThreadDelivery({ codex, relay, desktopOnly: true });
      await assert.rejects(delivery.deliver("task", "work"), /Desktop-only mode will not start or use an external app-server/);
      if (!enabled) assert.match(delivery.describe(), /external app-server disabled/);
    }
  });
});

describe("relay thread bootstrap", () => {
  it("records the created thread so the executor survives a restart", async () => {
    const home = tempHome();
    const calls = [];
    const client = {
      releaseThread: async (threadId) => (calls.push({ method: "thread/unsubscribe", params: { threadId } }), { released: true }),
      call: async (method, params) => {
        calls.push({ method, params });
        return method === "thread/start" ? { thread: { id: "bootstrapped-thread" } } : {};
      },
    };
    const { threadId, configPath } = await bootstrapRelayThread(client, { cwd: home, env: { CODEX_HOME: home } });

    assert.equal(threadId, "bootstrapped-thread");
    assert.equal(readRelayConfig({ CODEX_HOME: home }).relayThreadId, "bootstrapped-thread");
    assert.equal(configPath, relayConfigPath({ CODEX_HOME: home }));

    /**
     * The relay thread is an executor context and nothing else. Creating it
     * able to run commands would hand every relayed message a sandbox it has
     * no use for.
     */
    const start = calls.find((c) => c.method === "thread/start");
    assert.equal(start.params.approvalPolicy, "never");
    assert.equal(start.params.sandbox, "read-only");
    assert.deepEqual(calls.at(-1), { method: "thread/unsubscribe", params: { threadId: "bootstrapped-thread" } });
  });

  it("keeps the thread when naming it fails", async () => {
    const home = tempHome();
    const client = {
      releaseThread: async () => ({ released: true }),
      call: async (method) => {
        if (method === "thread/name/set") throw new Error("naming is not available");
        return { thread: { id: "unnamed-thread" } };
      },
    };
    const { threadId } = await bootstrapRelayThread(client, { cwd: home, env: { CODEX_HOME: home } });
    assert.equal(threadId, "unnamed-thread");
    assert.equal(readRelayConfig({ CODEX_HOME: home }).relayThreadId, "unnamed-thread");
  });

  it("releases the created thread even when saving its configuration fails", async () => {
    const file = path.join(tempHome(), "not-a-directory");
    fs.writeFileSync(file, "occupied");
    const released = [];
    const client = {
      call: async () => ({ thread: { id: "created-before-error" } }),
      releaseThread: async (threadId) => released.push(threadId),
    };
    await assert.rejects(() => bootstrapRelayThread(client, { env: { CODEX_HOME: file } }));
    assert.deepEqual(released, ["created-before-error"]);
  });
});

async function relayRawRequest(socketPath, chunks) {
  return new Promise((resolve, reject) => {
    let buffer = Buffer.alloc(0);
    const socket = net.connect({ path: socketPath }, async () => {
      for (const chunk of chunks) {
        if (socket.destroyed) break;
        socket.write(chunk);
        await new Promise((done) => globalThis.setTimeout(done, 10));
      }
    });
    socket.on("data", (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      const index = buffer.indexOf(10);
      if (index < 0) return;
      socket.destroy();
      resolve(JSON.parse(buffer.subarray(0, index).toString("utf8")));
    });
    socket.on("error", reject);
  });
}

function nativeFrame(response) {
  const payload = Buffer.from(JSON.stringify(response));
  const header = Buffer.alloc(4);
  header.writeUInt32LE(payload.length);
  return Buffer.concat([header, payload]);
}

function desktop26924Response(request, result = { success: true }) {
  const params = request.params;
  const keys = ["arguments", "callerSource", "callId", "namespace", "threadId", "tool", "turnId"];
  const valid = request.jsonrpc === "2.0" && request.method === "tools/call" &&
    params !== null && typeof params === "object" && !Array.isArray(params) &&
    Object.keys(params).length === keys.length && keys.every((key) => Object.hasOwn(params, key)) &&
    ["codex", "chatgpt"].includes(params.callerSource) && params.namespace === "codex_app" &&
    ["callId", "threadId", "tool", "turnId"].every((key) => typeof params[key] === "string" && params[key].trim().length > 0);
  return { jsonrpc: "2.0", id: request.id, ...(valid ? { result } : { error: { code: -32602, message: "Invalid app tool request" } }) };
}

async function nativePipe(onRequest, socketPath = tempSocket()) {
  const sockets = new Set();
  let connectionCount = 0;
  const server = net.createServer((socket) => {
    connectionCount += 1;
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => {});
    let buffer = Buffer.alloc(0);
    socket.on("data", (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.length >= 4) {
        const size = buffer.readUInt32LE(0);
        assert.ok(size > 0 && size <= MAX_FRAME_BYTES);
        if (buffer.length < size + 4) return;
        const payload = JSON.parse(buffer.subarray(4, size + 4).toString("utf8"));
        buffer = buffer.subarray(size + 4);
        onRequest(payload, socket);
      }
    });
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, resolve);
  });
  return {
    socketPath,
    get connectionCount() { return connectionCount; },
    close: () => {
      for (const socket of sockets) socket.destroy();
      return new Promise((resolve) => server.close(resolve));
    },
  };
}

describe("account-bound relay dispatch", () => {
  const accountContext = { claude: "a".repeat(64), codex: "b".repeat(64) };
  const changed = () => Object.assign(new Error("The active account changed"), { code: "BRIDGE_ACCOUNT_CHANGED" });

  it("checks an asynchronous first-leg preflight before writing any request", async () => {
    let calls = 0;
    let release;
    let entered;
    const gate = new Promise((resolve) => { release = resolve; });
    const checked = new Promise((resolve) => { entered = resolve; });
    const server = new RelaySocketServer({ socketPath: tempSocket(), resolveExecutor: stubExecutor, dispatch: async () => { calls += 1; return { success: true }; } });
    await server.start();
    const relay = new NativeDesktopRelay({ socketPath: server.socketPath });
    try {
      const pending = relay.sendMessage("target", "private work", { beforeSend: async () => { entered(); await gate; throw changed(); } });
      const rejected = assert.rejects(pending, (error) => error.code === "BRIDGE_ACCOUNT_CHANGED" && error.sent === false && error.reachedCompanion === false);
      await checked;
      assert.equal(calls, 0);
      release();
      await rejected;
      assert.equal(calls, 0);
    } finally {
      release();
      server.stop();
    }
  });

  it("never writes after an asynchronous first-leg guard exceeds its deadline", async () => {
    let calls = 0;
    let writes = 0;
    let release;
    let guardFinished;
    const gate = new Promise((resolve) => { release = resolve; });
    const guarded = new Promise((resolve) => { guardFinished = resolve; });
    const server = new RelaySocketServer({ socketPath: tempSocket(), resolveExecutor: stubExecutor, dispatchDesktop: async () => { calls += 1; return { success: true }; } });
    await server.start();
    const relay = new NativeDesktopRelay({ socketPath: server.socketPath, timeoutMs: 30 });
    try {
      await assert.rejects(() => relay.requestDesktop("list_projects", {}, {
        beforeSend: async () => { await gate; guardFinished(); },
        beforeWrite: () => { writes++; },
      }), (error) => error.sent === false && error.reachedCompanion === false);
      release();
      await guarded;
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(calls, 0);
      assert.equal(writes, 0);
    } finally {
      release();
      server.stop();
    }
  });

  for (const preflightMs of [30, 90]) it(`starts the acknowledgement timer at the write and keeps the total deadline after ${preflightMs}ms of checks`, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    const received = Promise.withResolvers();
    const reply = Promise.withResolvers();
    const server = new RelaySocketServer({
      socketPath: tempSocket(), resolveExecutor: stubExecutor,
      dispatchDesktop: () => { received.resolve(); return reply.promise; },
    });
    await server.start();
    try {
      const relay = new NativeDesktopRelay({ socketPath: server.socketPath, timeoutMs: 100 });
      const result = relay.requestDesktop("list_projects", {}, {
        ackTimeoutMs: 20, beforeSend: () => { entered.resolve(); return release.promise; },
      });
      const rejected = assert.rejects(result, error => error.code === "RELAY_TIMEOUT" && error.reachedCompanion === true);
      await entered.promise;
      t.mock.timers.tick(preflightMs);
      release.resolve();
      await received.promise;
      t.mock.timers.tick(Math.min(20, 100 - preflightMs));
      await rejected;
    } finally {
      release.resolve();
      reply.resolve({ projects: [] });
      server.stop();
    }
  });

  it("carries protocol 2 identities through a checked companion without adding them to native tool arguments", async () => {
    const verified = [];
    const dispatched = [];
    const server = new RelaySocketServer({
      socketPath: tempSocket(), resolveExecutor: stubExecutor,
      assertAccount: (accounts) => { assert.deepEqual(accounts, accountContext); verified.push(accounts); },
      dispatch: async (args, options) => { dispatched.push({ args, options }); return { success: true }; },
    });
    await server.start();
    const relay = new NativeDesktopRelay({ socketPath: server.socketPath });
    try {
      const result = await relay.sendMessage("target", "bound work", { accountContext });
      assert.equal(result.v, ACCOUNT_RELAY_PROTOCOL_VERSION);
      assert.equal(verified.length, 1);
      assert.deepEqual(dispatched[0].options.accountContext, accountContext);
      assert.equal(Object.hasOwn(dispatched[0].args, "accountContext"), false);
    } finally {
      server.stop();
    }
  });

  it("refuses a changed account at companion receipt before native dispatch", async () => {
    let dispatched = 0;
    const server = new RelaySocketServer({ socketPath: tempSocket(), resolveExecutor: stubExecutor, assertAccount: () => { throw changed(); }, dispatchDesktop: async () => { dispatched += 1; return { success: true }; } });
    await server.start();
    const relay = new NativeDesktopRelay({ socketPath: server.socketPath });
    try {
      await assert.rejects(() => relay.requestDesktop("list_projects", {}, { accountContext }), (error) => error.code === "BRIDGE_ACCOUNT_CHANGED" && error.sent === false && error.reachedCompanion === false);
      assert.equal(dispatched, 0);
    } finally {
      server.stop();
    }
  });

  it("rejects binding on legacy protocol and refuses a missing protocol 2 binding", async () => {
    for (const request of [
      { v: 1, targetThreadId: "target", message: "blocked", accountContext },
      { v: 2, targetThreadId: "target", message: "blocked" },
      { v: 2, targetThreadId: "target", message: "blocked", accountContext: undefined },
      { v: 2, targetThreadId: "target", message: "blocked", accountContext: { ...accountContext, extra: true } },
    ]) {
      const result = await handleRelayRequest(request, { resolveExecutor: stubExecutor, assertAccount: () => assert.fail("invalid envelopes must not authenticate"), dispatch: () => assert.fail("invalid envelopes must not dispatch") });
      assert.equal(result.ok, false);
      assert.equal(result.error.code, "RELAY_BAD_REQUEST");
    }
  });

  it("lets an old protocol 1 companion reject account-bound work before dispatch", async () => {
    let dispatched = 0;
    const socketPath = tempSocket();
    const server = net.createServer((socket) => {
      let text = "";
      socket.on("error", () => {});
      socket.on("data", (chunk) => {
        text += chunk.toString("utf8");
        if (!text.includes("\n")) return;
        const payload = JSON.parse(text.slice(0, text.indexOf("\n")));
        if (Object.keys(payload).some((key) => !["v", "targetThreadId", "message"].includes(key)) || (payload.v !== undefined && payload.v !== 1)) {
          socket.end(JSON.stringify({ ok: false, v: 1, error: { code: "RELAY_BAD_REQUEST", message: "expected a relay request with targetThreadId and message" } }) + "\n");
          return;
        }
        dispatched += 1;
        socket.end(JSON.stringify({ ok: true, v: 1 }) + "\n");
      });
    });
    await new Promise((resolve, reject) => { server.once("error", reject); server.listen(socketPath, resolve); });
    try {
      const relay = new NativeDesktopRelay({ socketPath });
      await assert.rejects(() => relay.sendMessage("target", "must not reach old dispatch", { accountContext }), { code: "RELAY_BAD_REQUEST" });
      assert.equal(dispatched, 0);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it("refuses a protocol downgrade on the dedicated account endpoint", async () => {
    const server = new RelaySocketServer({ socketPath: tempSocket(), requireAccountContext: true, resolveExecutor: stubExecutor, dispatch: async () => assert.fail("an account endpoint cannot dispatch unbound work") });
    await server.start();
    try {
      const relay = new NativeDesktopRelay({ socketPath: server.socketPath });
      await assert.rejects(() => relay.sendMessage("target", "unbound work"), (error) => error.code === "RELAY_BAD_REQUEST" && error.sent === false);
    } finally {
      server.stop();
    }
  });

  it("rechecks the original account after asynchronous native connection setup", async () => {
    let calls = 0;
    let release;
    let current = accountContext;
    const gate = new Promise((resolve) => { release = resolve; });
    const native = await nativePipe(() => { calls += 1; });
    const client = new NativeToolsClient({ env: {}, resolveSocketPath: async () => { await gate; return native.socketPath; }, assertAccount: (accounts) => { if (accounts.codex !== current.codex) throw changed(); } });
    try {
      const pending = client.dispatch({ executorThreadId: "executor", targetThreadId: "target", message: "must remain unsent" }, { accountContext });
      const rejected = assert.rejects(pending, (error) => error.code === "BRIDGE_ACCOUNT_CHANGED" && error.sent === false && error.reachedCompanion === false);
      current = { ...accountContext, codex: "c".repeat(64) };
      release();
      await rejected;
      assert.equal(calls, 0);
      assert.equal(client.pending.size, 0);
    } finally {
      release();
      client.close();
      await native.close();
    }
  });

  it("never writes after an asynchronous native guard has timed out", async () => {
    let calls = 0;
    let release;
    let guardFinished;
    const gate = new Promise((resolve) => { release = resolve; });
    const guarded = new Promise((resolve) => { guardFinished = resolve; });
    const native = await nativePipe(() => { calls += 1; });
    const client = new NativeToolsClient({ env: {}, socketPath: native.socketPath, timeoutMs: 30 });
    try {
      await assert.rejects(() => client.dispatchDesktop({ executorThreadId: "executor", operation: "list_projects", arguments: {} }, { beforeSend: async () => { await gate; guardFinished(); } }), (error) => error.sent === false && error.reachedCompanion === false);
      release();
      await guarded;
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(calls, 0);
    } finally {
      release();
      client.close();
      await native.close();
    }
  });

  it("routes bound work to the separate account endpoint while a legacy endpoint is owned", async () => {
    let legacyCalls = 0;
    let boundCalls = 0;
    const base = tempSocket();
    const legacy = new RelaySocketServer({ socketPath: base, resolveExecutor: stubExecutor, dispatch: async () => { legacyCalls += 1; return { success: true }; } });
    const bound = new RelaySocketServer({ socketPath: accountRelaySocketPath({ CODEX_NATIVE_RELAY_SOCKET: base }), resolveExecutor: stubExecutor, assertAccount: (accounts) => assert.deepEqual(accounts, accountContext), dispatch: async () => { boundCalls += 1; return { success: true }; } });
    await legacy.start();
    await bound.start();
    const relay = new NativeDesktopRelay({ env: { CODEX_NATIVE_RELAY_SOCKET: base } });
    try {
      assert.equal(relay.status({ accountContext }).socketPath, bound.socketPath);
      await relay.sendMessage("target", "bound", { accountContext });
      await relay.sendMessage("target", "legacy");
      assert.equal(legacyCalls, 1);
      assert.equal(boundCalls, 1);
    } finally {
      legacy.stop();
      bound.stop();
    }
  });
});

describe("native tools pipe discovery", () => {
  const windowsExecutable = String.raw`C:\Program Files\WindowsApps\OpenAI.Codex_26.904.1121.0_x64__2p2nqsd0c76g0\app\resources\codex.exe`;
  const windowsPipe = String.raw`\\.\pipe\codex-app-tools-9d269c5c`;
  const config = (socketPath) => `mcp_servers.codex_app={command="codex-app-tools",env={CODEX_APP_TOOLS_PIPE_PATH='${socketPath}'}}`;
  const windowsParent = (...args) => windowsCommandLine([windowsExecutable, "app-server", "--analytics-default-enabled", ...args]);

  it("reads the Windows parent config after command-line and TOML decoding", () => {
    const basicStringConfig = `mcp_servers.codex_app={"command"="codex-app-tools","env"={"CODEX_APP_TOOLS_PIPE_PATH"=${JSON.stringify(windowsPipe)}}}`;
    assert.equal(nativeToolsPipeFromCommandLine(windowsParent("-c", basicStringConfig), { platform: "win32" }), windowsPipe);
  });

  it("supports literal TOML strings and both long config option forms on Windows", () => {
    for (const args of [["-c", config(windowsPipe)], ["--config", config(windowsPipe)], [`--config=${config(windowsPipe)}`]]) {
      assert.equal(nativeToolsPipeFromCommandLine(windowsParent(...args), { platform: "win32" }), windowsPipe);
    }
  });

  it("finds the Codex app config among unrelated parent settings", () => {
    const commandLine = windowsParent("-c", 'model="example-model"', "-c", config(windowsPipe), "-c", "features.enable_request_compression=true");
    assert.equal(nativeToolsPipeFromCommandLine(commandLine, { platform: "win32" }), windowsPipe);
  });

  it("reads the raw argv text returned by ps on macOS and Linux", () => {
    const socketPath = "/tmp/codex app/native-tools.sock";
    const assignment = `mcp_servers.codex_app={command = "codex-app-tools", args = ["serve", "--native"], env = {CODEX_APP_TOOLS_PIPE_PATH = '${socketPath}'}}`;
    for (const platform of ["darwin", "linux"]) {
      const commandLine = `/Applications/Codex.app/Contents/Resources/codex app-server --analytics-default-enabled -c ${assignment}`;
      assert.equal(nativeToolsPipeFromCommandLine(commandLine, { platform }), socketPath);
    }
  });

  it("rejects a pipe embedded in another process or a non-app-server invocation", () => {
    const commands = [
      ["other.exe", "app-server", "-c", config(windowsPipe)],
      [`${windowsExecutable}.backup`, "app-server", "-c", config(windowsPipe)],
      ["powershell.exe", "-Command", windowsParent("-c", config(windowsPipe))],
      [windowsExecutable, "exec", "app-server", "-c", config(windowsPipe)],
      [windowsExecutable, "exec", "--prompt", windowsParent("-c", config(windowsPipe))],
    ];
    for (const args of commands) {
      assert.equal(nativeToolsPipeFromCommandLine(windowsCommandLine(args), { platform: "win32" }), null);
    }
    assert.equal(nativeToolsPipeFromCommandLine(`/usr/bin/node app-server -c ${config("/tmp/native.sock")}`, { platform: "linux" }), null);
  });

  it("ignores native pipe text outside the codex_app environment table", () => {
    const unrelatedAssignments = [
      config(windowsPipe).replace("mcp_servers.codex_app", "mcp_servers.other"),
      `instructions=${JSON.stringify(config(windowsPipe))}`,
      `mcp_servers.codex_app={env={},CODEX_APP_TOOLS_PIPE_PATH='${windowsPipe}'}`,
      `mcp_servers.codex_app={env={nested={CODEX_APP_TOOLS_PIPE_PATH='${windowsPipe}'}}}`,
      `mcp_servers.codex_app={env={OTHER=${JSON.stringify(`CODEX_APP_TOOLS_PIPE_PATH='${windowsPipe}'`)}}}`,
    ];
    for (const assignment of unrelatedAssignments) {
      assert.equal(nativeToolsPipeFromCommandLine(windowsParent("-c", assignment), { platform: "win32" }), null);
    }
    assert.equal(nativeToolsPipeFromCommandLine(windowsParent("--prompt", config(windowsPipe)), { platform: "win32" }), null);
  });

  it("rejects malformed and conflicting native pipe configurations", () => {
    const assignments = [
      config(windowsPipe).slice(0, -1),
      `${config(windowsPipe)}garbage`,
      `mcp_servers.codex_app={env={CODEX_APP_TOOLS_PIPE_PATH=${windowsPipe}}}`,
      `mcp_servers.codex_app={env={CODEX_APP_TOOLS_PIPE_PATH='${windowsPipe}"}}`,
      `mcp_servers.codex_app={env={CODEX_APP_TOOLS_PIPE_PATH='${windowsPipe}',CODEX_APP_TOOLS_PIPE_PATH='${windowsPipe}-other'}}`,
      `mcp_servers.codex_app={env={CODEX_APP_TOOLS_PIPE_PATH='${windowsPipe}'},env={CODEX_APP_TOOLS_PIPE_PATH='${windowsPipe}-other'}}`,
    ];
    for (const assignment of assignments) {
      assert.equal(nativeToolsPipeFromCommandLine(windowsParent("-c", assignment), { platform: "win32" }), null);
    }
    assert.equal(nativeToolsPipeFromCommandLine(windowsParent("-c", config(windowsPipe), "-c", config(`${windowsPipe}-other`)), { platform: "win32" }), null);
  });

  it("rejects remote Windows pipes and endpoints outside the local pipe namespace", () => {
    for (const socketPath of [String.raw`\\remote-host\pipe\native-tools`, String.raw`C:\Temp\native-tools.sock`, "native-tools", String.raw`\\.\pipe` + "\\"]) {
      assert.equal(nativeToolsPipeFromCommandLine(windowsParent("-c", config(socketPath)), { platform: "win32" }), null);
    }
  });

  it("rejects relative Unix socket paths", () => {
    for (const socketPath of ["native-tools.sock", "./native-tools.sock", "../native-tools.sock", "~/native-tools.sock", ""]) {
      assert.equal(nativeToolsPipeFromCommandLine(`/usr/local/bin/codex app-server -c ${config(socketPath)}`, { platform: "linux" }), null);
    }
  });

  it("prefers the inherited pipe without probing any process", async () => {
    const resolved = await resolveNativeToolsPipePath({
      env: { CODEX_APP_TOOLS_PIPE_PATH: windowsPipe },
      platform: "win32",
      parentPid: 1234,
      readParentCommandLine: async () => assert.fail("the inherited native pipe must not trigger discovery"),
    });
    assert.equal(resolved, windowsPipe);
  });

  it("reads only the requested direct parent when the environment lacks the pipe", async () => {
    const probed = [];
    const resolved = await resolveNativeToolsPipePath({
      env: {},
      platform: "win32",
      parentPid: 1234,
      readParentCommandLine: async (pid) => {
        probed.push(pid);
        return windowsParent("-c", config(windowsPipe));
      },
    });
    assert.equal(resolved, windowsPipe);
    assert.deepEqual(probed, [1234]);
  });

  it("leaves discovery unavailable when its parent is not Codex or cannot be read", async () => {
    for (const readParentCommandLine of [
      async () => windowsCommandLine(["node.exe", "app-server", "-c", config(windowsPipe)]),
      async () => null,
      async () => { throw new Error("parent exited"); },
    ]) {
      assert.equal(await resolveNativeToolsPipePath({ env: {}, platform: "win32", parentPid: 1234, readParentCommandLine, readWindowsSnapshot: async () => null }), null);
    }
  });

  const localAppData = String.raw`C:\Users\test\AppData\Local`;
  const modernPipe = String.raw`\\.\pipe\codex-browser-use-17660621-a54b`;
  const desktopPath = String.raw`C:\Program Files\WindowsApps\OpenAI.Codex_26.908.4834.0_x64__2p2nqsd0c76g0\app\ChatGPT.exe`;
  const downloadedServer = `${localAppData}\\OpenAI\\Codex\\bin\\bffc5354119c8421\\codex.exe`;
  const modernSnapshot = () => ({
    ancestors: [
      { pid: 10, parentPid: 20, executablePath: String.raw`C:\Program Files\nodejs\node.exe`, commandLine: "node.exe supervisor.mjs" },
      { pid: 20, parentPid: 30, executablePath: downloadedServer, commandLine: windowsCommandLine([downloadedServer, "-c", "features.code_mode_host=true", "app-server", "--analytics-default-enabled", "-c", "plugins.codex-app-tools@openai-bundled.mcp_servers.codex_app.enabled=true"]) },
      { pid: 30, parentPid: 40, executablePath: desktopPath, commandLine: windowsCommandLine([desktopPath]) },
    ],
    pipes: [{ path: modernPipe, serverPid: 30 }],
  });

  it("discovers the current Desktop pipe through the supervisor and exact ancestor owner", async () => {
    const probed = [];
    const resolved = await resolveNativeToolsPipePath({
      env: { LOCALAPPDATA: localAppData }, platform: "win32", parentPid: 10,
      readParentCommandLine: async () => null,
      readWindowsSnapshot: async (pid) => { probed.push(pid); return modernSnapshot(); },
      probeWindowsPipe: async (pipe) => pipe === modernPipe,
    });
    assert.equal(resolved, modernPipe);
    assert.deepEqual(probed, [10]);
  });

  it("pins the native relay supervisor and launcher process identities across discovery attempts", async () => {
    const pid = process.ppid;
    const launcher = pid + 1;
    let rows = [{ pid, parentPid: launcher, processStart: "200" }, { pid: launcher, parentPid: launcher + 1, processStart: "100" }];
    const resolve = createNativeRelayParentResolver(async options => {
      assert.deepEqual(options, { parentPid: pid, maxDepth: 2 });
      return rows;
    });
    assert.equal(await resolve(), launcher);
    assert.equal(await resolve(), launcher);
    const [wrapper, host] = rows;
    for (const next of [
      [],
      [wrapper],
      [{ ...wrapper, pid: pid + 3 }, host],
      [{ ...wrapper, parentPid: launcher + 2 }, host],
      [{ ...wrapper, processStart: "201" }, host],
      [wrapper, { ...host, processStart: "101" }],
      [{ ...wrapper, parentPid: launcher + 1 }, { ...host, pid: launcher + 1 }],
    ]) {
      rows = next;
      assert.equal(await resolve(), null);
    }
  });

  it("rediscovers a rotated Desktop pipe through the native relay worker's verified launcher", async t => {
    const key = Symbol.for("bridge.reloadChannel");
    const original = globalThis[key];
    t.after(() => { if (original === undefined) delete globalThis[key]; else globalThis[key] = original; });
    const calls = [];
    const snapshot = modernSnapshot();
    snapshot.ancestors[0].executablePath = String.raw`C:\Temp\mcp-supervisor.exe`;
    assert.equal(nativeToolsPipeCandidatesFromWindowsSnapshot(snapshot, { parentPid: 10, localAppData }), null);
    const options = {
      env: { LOCALAPPDATA: localAppData }, platform: "win32",
      readParentCommandLine: async () => null,
      readWindowsSnapshot: async pid => {
        calls.push(pid);
        return { ...snapshot, ancestors: pid === 20 ? snapshot.ancestors.slice(1) : snapshot.ancestors };
      },
      probeWindowsPipe: async () => true,
    };
    globalThis[key] = { resolveRelayParent: async () => 20 };
    assert.equal(await resolveNativeToolsPipePath(options), modernPipe);
    snapshot.pipes[0].path += "-rotated";
    assert.equal(await resolveNativeToolsPipePath(options), modernPipe + "-rotated");
    snapshot.pipes[0].serverPid = 40;
    assert.equal(await resolveNativeToolsPipePath(options), null);
    globalThis[key].resolveRelayParent = async () => null;
    assert.equal(await resolveNativeToolsPipePath(options), null);
    globalThis[key].resolveRelayParent = async () => { throw new Error("Supervisor exited"); };
    assert.equal(await resolveNativeToolsPipePath(options), null);
    assert.deepEqual(calls, [20, 20, 20]);
  });

  it("supports a direct app-server parent and its bundled runtime", () => {
    const snapshot = modernSnapshot();
    snapshot.ancestors.shift();
    snapshot.ancestors[0].executablePath = windowsExecutable;
    snapshot.ancestors[0].commandLine = windowsParent();
    snapshot.ancestors[1].executablePath = path.win32.join(path.win32.dirname(path.win32.dirname(windowsExecutable)), "ChatGPT.exe");
    assert.deepEqual(nativeToolsPipeCandidatesFromWindowsSnapshot(snapshot, { parentPid: 20, localAppData }), [modernPipe]);
  });

  it("skips browser-only pipes and chooses an owned pipe supporting native app tools", async () => {
    const snapshot = modernSnapshot();
    const supported = `${modernPipe}-native`;
    snapshot.pipes.push({ path: supported, serverPid: 30 });
    const probes = [];
    const result = await resolveNativeToolsPipePath({ env: { LOCALAPPDATA: localAppData }, parentPid: 10, platform: "win32",
      readParentCommandLine: async () => null, readWindowsSnapshot: async () => snapshot,
      probeWindowsPipe: async (pipe, { timeoutMs }) => {
        probes.push(pipe);
        assert.ok(timeoutMs > 0 && timeoutMs <= 3000);
        if (pipe === modernPipe) throw new Error("No handler registered for method: tools/call");
        return true;
      },
    });
    assert.equal(result, supported);
    assert.deepEqual(probes, [modernPipe, supported]);
  });

  it("leaves discovery unavailable when every owned endpoint lacks native app tools", async () => {
    for (const probeWindowsPipe of [async () => false, async () => { throw new Error("native endpoint unavailable"); }]) {
      assert.equal(await resolveNativeToolsPipePath({ env: { LOCALAPPDATA: localAppData }, parentPid: 10, platform: "win32",
        readParentCommandLine: async () => null, readWindowsSnapshot: async () => modernSnapshot(), probeWindowsPipe,
      }), null);
    }
  });

  it("discovers a cold owned endpoint exceeding 750ms using only read-only list_projects", { skip: !IS_WINDOWS }, async () => {
    const requests = [];
    const prefix = String.raw`\\.\pipe\codex-browser-use-test-${process.pid}-${Date.now()}`;
    const browser = await nativePipe((request, socket) => {
      requests.push(request);
      socket.write(nativeFrame({ jsonrpc: "2.0", id: request.id, error: { code: -32601, message: "No handler registered for method: tools/call" } }));
    }, `${prefix}-a`);
    const native = await nativePipe((request, socket) => {
      requests.push(request);
      setTimeout(() => socket.write(nativeFrame(desktop26924Response(request, { success: true, contentItems: [{ type: "inputText", text: JSON.stringify({ projects: [] }) }] }))), 1100);
    }, `${prefix}-b`);
    try {
      const snapshot = modernSnapshot();
      snapshot.pipes = [{ path: browser.socketPath, serverPid: 30 }, { path: native.socketPath, serverPid: 30 }];
      assert.equal(await resolveNativeToolsPipePath({ env: { LOCALAPPDATA: localAppData, CODEX_RELAY_ID: "existing-executor" }, parentPid: 10, platform: "win32",
        readParentCommandLine: async () => null, readWindowsSnapshot: async () => snapshot,
      }), native.socketPath);
      assert.equal(requests.length, 2);
      for (const request of requests) {
        assert.equal(request.method, "tools/call");
        assert.equal(request.params.callerSource, "codex");
        assert.equal(request.params.tool, "list_projects");
        assert.equal(request.params.threadId, "existing-executor");
        assert.deepEqual(request.params.arguments, {});
      }
    } finally {
      await browser.close();
      await native.close();
    }
  });

  it("does not start capability probes after the Windows discovery deadline", async () => {
    assert.equal(await resolveNativeToolsPipePath({ env: { LOCALAPPDATA: localAppData }, parentPid: 10, platform: "win32",
      windowsDiscoveryTimeoutMs: 1,
      readParentCommandLine: async () => null,
      readWindowsSnapshot: async () => { await new Promise((resolve) => setTimeout(resolve, 5)); return modernSnapshot(); },
      probeWindowsPipe: async () => assert.fail("discovery deadline already elapsed"),
    }), null);
  });

  it("rejects unrelated ancestry, untrusted executable paths, and non-app-server commands", () => {
    const changes = [
      (snapshot) => { snapshot.ancestors[0].pid = 99; },
      (snapshot) => { snapshot.ancestors[0].parentPid = 99; },
      (snapshot) => { snapshot.ancestors[0].executablePath = String.raw`C:\Windows\powershell.exe`; },
      (snapshot) => { snapshot.ancestors[1].executablePath = String.raw`C:\Temp\codex.exe`; },
      (snapshot) => { snapshot.ancestors[1].executablePath = downloadedServer.replace("bffc5354119c8421", "..\\elsewhere"); },
      (snapshot) => { snapshot.ancestors[1].commandLine = windowsCommandLine([downloadedServer, "exec", "app-server"]); },
      (snapshot) => { snapshot.ancestors[1].commandLine = windowsCommandLine(["codex.exe", "app-server"]); },
      (snapshot) => { snapshot.ancestors[2].executablePath = String.raw`C:\Temp\ChatGPT.exe`; },
      (snapshot) => { snapshot.ancestors[2].executablePath = desktopPath.replace("2p2nqsd0c76g0", "otherpublisher"); },
      (snapshot) => { snapshot.ancestors[2].pid = 10; },
    ];
    for (const change of changes) {
      const snapshot = modernSnapshot();
      change(snapshot);
      assert.equal(nativeToolsPipeCandidatesFromWindowsSnapshot(snapshot, { parentPid: 10, localAppData }), null);
    }
  });

  it("accepts the Desktop 26.1120 helper process between the app-server and the pipe owner", () => {
    const nested = () => {
      const snapshot = modernSnapshot();
      snapshot.ancestors[2].parentPid = 50;
      snapshot.ancestors.push({ pid: 50, parentPid: 60, executablePath: desktopPath, commandLine: windowsCommandLine([desktopPath]) });
      snapshot.pipes = [{ path: modernPipe, serverPid: 50 }];
      return snapshot;
    };
    assert.deepEqual(nativeToolsPipeCandidatesFromWindowsSnapshot(nested(), { parentPid: 10, localAppData }), [modernPipe]);
    const helperOwned = nested();
    helperOwned.pipes = [{ path: modernPipe, serverPid: 30 }];
    assert.deepEqual(nativeToolsPipeCandidatesFromWindowsSnapshot(helperOwned, { parentPid: 10, localAppData }), [modernPipe]);
    const unrelated = nested();
    unrelated.pipes = [{ path: modernPipe, serverPid: 60 }, { path: `${modernPipe}-x`, serverPid: 20 }];
    assert.deepEqual(nativeToolsPipeCandidatesFromWindowsSnapshot(unrelated, { parentPid: 10, localAppData }), []);
    const otherPackage = nested();
    otherPackage.ancestors[3].executablePath = desktopPath.replace("2p2nqsd0c76g0", "otherpublisher");
    assert.equal(nativeToolsPipeCandidatesFromWindowsSnapshot(otherPackage, { parentPid: 10, localAppData }), null);
    const otherVersion = nested();
    otherVersion.ancestors[3].executablePath = desktopPath.replace(/_[0-9.]+_/, "_99.1.1.0_");
    assert.equal(nativeToolsPipeCandidatesFromWindowsSnapshot(otherVersion, { parentPid: 10, localAppData }), null);
    const tooDeep = nested();
    tooDeep.ancestors[3].parentPid = 70;
    tooDeep.ancestors.push({ pid: 70, parentPid: 80, executablePath: desktopPath, commandLine: windowsCommandLine([desktopPath]) });
    assert.equal(nativeToolsPipeCandidatesFromWindowsSnapshot(tooDeep, { parentPid: 10, localAppData }), null);
    const nodeAboveDesktop = nested();
    nodeAboveDesktop.ancestors[3].executablePath = String.raw`C:\Program Files\nodejs\node.exe`;
    assert.equal(nativeToolsPipeCandidatesFromWindowsSnapshot(nodeAboveDesktop, { parentPid: 10, localAppData }), null);
  });

  it("selects a local browser-use pipe owned by the exact Desktop ancestor", () => {
    const snapshot = modernSnapshot();
    snapshot.pipes.unshift({ path: `${modernPipe}-other`, serverPid: 99 });
    assert.deepEqual(nativeToolsPipeCandidatesFromWindowsSnapshot(snapshot, { parentPid: 10, localAppData }), [modernPipe]);
    for (const pipes of [
      [{ path: modernPipe, serverPid: 99 }],
      [{ path: modernPipe, serverPid: 20 }],
      [{ path: modernPipe.replace("codex-browser-use-", "codex-other-"), serverPid: 30 }],
      [{ path: modernPipe.replace("codex-browser-use-", "codex-app-tools-"), serverPid: 99 }],
      [{ path: modernPipe.replace("\\\\.\\", "\\\\remote\\"), serverPid: 30 }],
    ]) {
      snapshot.pipes = pipes;
      assert.deepEqual(nativeToolsPipeCandidatesFromWindowsSnapshot(snapshot, { parentPid: 10, localAppData }), []);
    }
    snapshot.pipes = [{ path: `${modernPipe}-second`, serverPid: 30 }, { path: modernPipe, serverPid: 30 }];
    assert.deepEqual(nativeToolsPipeCandidatesFromWindowsSnapshot(snapshot, { parentPid: 10, localAppData }), [modernPipe, `${modernPipe}-second`]);
  });

  it("discovers the Desktop 26.1013 app-tools pipe ahead of browser-only pipes", async () => {
    const appToolsPipe = String.raw`\\.\pipe\codex-app-tools-d1c7d26e-dc74-4758`;
    const snapshot = modernSnapshot();
    snapshot.ancestors[2].executablePath = desktopPath.replace("26.908.4834.0", "26.1013.4894.0");
    snapshot.pipes = [{ path: modernPipe, serverPid: 30 }, { path: appToolsPipe, serverPid: 30 }];
    assert.deepEqual(nativeToolsPipeCandidatesFromWindowsSnapshot(snapshot, { parentPid: 10, localAppData }), [appToolsPipe, modernPipe]);
    const probes = [];
    const resolved = await resolveNativeToolsPipePath({ env: { LOCALAPPDATA: localAppData }, parentPid: 10, platform: "win32",
      readParentCommandLine: async () => null, readWindowsSnapshot: async () => snapshot,
      probeWindowsPipe: async (pipe) => { probes.push(pipe); return pipe === appToolsPipe; },
    });
    assert.equal(resolved, appToolsPipe);
    assert.deepEqual(probes, [appToolsPipe]);
  });

  it("keeps inherited and legacy pipe precedence and never probes Windows ancestors on Unix", async () => {
    for (const options of [
      { env: { CODEX_APP_TOOLS_PIPE_PATH: windowsPipe }, platform: "win32", readParentCommandLine: async () => null },
      { env: {}, platform: "win32", readParentCommandLine: async () => windowsParent("-c", config(windowsPipe)) },
      { env: {}, platform: "darwin", readParentCommandLine: async () => null },
    ]) {
      const resolved = await resolveNativeToolsPipePath({ ...options, readWindowsSnapshot: async () => assert.fail("fallback must not run") });
      assert.equal(resolved, options.platform === "darwin" ? null : windowsPipe);
    }
  });

  it("fails closed when the bounded Windows snapshot cannot be obtained", async () => {
    assert.equal(await resolveNativeToolsPipePath({ env: {}, platform: "win32", parentPid: 10,
      readParentCommandLine: async () => null,
      readWindowsSnapshot: async () => { throw new Error("inspection timeout"); },
    }), null);
  });
});

describe("native tools pipe protocol", () => {
  it("satisfies Desktop 26.924 caller context for messages and project queries while rejecting legacy requests", async () => {
    const requests = [];
    const native = await nativePipe((request, socket) => {
      requests.push(request);
      socket.write(nativeFrame(desktop26924Response(request)));
    });
    const client = new NativeToolsClient({ env: {}, socketPath: native.socketPath });
    try {
      const params = nativeDispatchParams({ executorThreadId: "executor", targetThreadId: "target", message: "hello" });
      delete params.callerSource;
      const rejected = await new Promise((resolve, reject) => {
        let buffer = Buffer.alloc(0);
        const socket = net.connect(native.socketPath, () => socket.write(nativeFrame({ jsonrpc: "2.0", id: "legacy", method: "tools/call", params })));
        socket.setTimeout(1000, () => socket.destroy(new Error("Legacy protocol response timed out")));
        socket.on("error", reject);
        socket.on("data", (chunk) => {
          buffer = Buffer.concat([buffer, chunk]);
          if (buffer.length < 4 || buffer.length < buffer.readUInt32LE(0) + 4) return;
          socket.destroy();
          resolve(JSON.parse(buffer.subarray(4).toString("utf8")));
        });
      });
      assert.deepEqual(rejected.error, { code: -32602, message: "Invalid app tool request" });
      assert.deepEqual(await client.dispatch({ executorThreadId: "executor", targetThreadId: "target", message: "hello" }), { success: true });
      assert.deepEqual(await client.dispatchDesktop({ executorThreadId: "executor", operation: "list_projects", arguments: {} }), { success: true });
      assert.equal(requests.length, 3);
      assert.deepEqual(requests.slice(1).map((request) => request.params.callerSource), ["codex", "codex"]);
      assert.deepEqual(requests.slice(1).map((request) => request.params.threadId), ["executor", "executor"]);
      assert.deepEqual(requests[1].params.arguments, { threadId: "target", prompt: "hello" });
      assert.equal(requests[2].params.tool, "list_projects");
      assert.deepEqual(requests[2].params.arguments, {});
      assert.equal(client.pending.size, 0);
    } finally {
      client.close();
      await native.close();
    }
  });

  it("discovers a native socket and completes a dispatch without an inherited pipe", async () => {
    const requests = [];
    let discoveries = 0;
    const native = await nativePipe((request, socket) => {
      requests.push(request);
      socket.write(nativeFrame({ jsonrpc: "2.0", id: request.id, result: { success: true } }));
    });
    const client = new NativeToolsClient({
      env: {},
      resolveSocketPath: async () => {
        discoveries += 1;
        return native.socketPath;
      },
    });
    try {
      assert.deepEqual(await client.dispatch({ executorThreadId: "executor", targetThreadId: "target", message: "hello" }), { success: true });
      await client.connect();
      assert.equal(discoveries, 1);
      assert.equal(requests.length, 1);
      assert.equal(requests[0].params.arguments.threadId, "target");
      assert.equal(client.pending.size, 0);
    } finally {
      client.close();
      await native.close();
    }
  });

  it("uses an explicit or inherited socket without invoking discovery", async () => {
    const native = await nativePipe(() => assert.fail("connecting must not dispatch a user message"));
    try {
      for (const options of [
        { socketPath: native.socketPath, env: { CODEX_APP_TOOLS_PIPE_PATH: tempSocket() } },
        { env: { CODEX_APP_TOOLS_PIPE_PATH: native.socketPath } },
      ]) {
        const client = new NativeToolsClient({ ...options, resolveSocketPath: async () => assert.fail("configured native sockets must take precedence") });
        try {
          await client.connect();
          assert.equal(client.socketPath, native.socketPath);
        } finally {
          client.close();
          assert.equal(client.socketPath, options.socketPath ?? null);
        }
      }
    } finally {
      await native.close();
    }
  });

  it("can discover the socket after an earlier discovery returned unavailable", async () => {
    const native = await nativePipe(() => assert.fail("connecting must not dispatch a user message"));
    let discoveries = 0;
    const client = new NativeToolsClient({ env: {}, resolveSocketPath: async () => (++discoveries === 1 ? null : native.socketPath) });
    try {
      await assert.rejects(() => client.connect(), { code: "NATIVE_PIPE_UNAVAILABLE" });
      await client.connect();
      assert.equal(discoveries, 2);
      assert.equal(client.socketPath, native.socketPath);
    } finally {
      client.close();
      await native.close();
    }
  });

  it("discards a stale inherited pipe before discovering a replacement", async () => {
    let discoveries = 0;
    const stale = tempSocket();
    const native = await nativePipe((request, socket) => socket.write(nativeFrame({ jsonrpc: "2.0", id: request.id, result: { success: true } })));
    const client = new NativeToolsClient({
      env: { CODEX_APP_TOOLS_PIPE_PATH: stale },
      resolveSocketPath: async () => { discoveries += 1; return native.socketPath; },
    });
    try {
      await assert.rejects(() => client.connect(), { code: "NATIVE_PIPE_UNAVAILABLE" });
      assert.equal(discoveries, 0);
      assert.equal(client.socketPath, null);
      assert.deepEqual(await client.dispatch({ executorThreadId: "executor", targetThreadId: "target", message: "later request" }), { success: true });
      assert.equal(discoveries, 1);
      assert.equal(client.socketPath, native.socketPath);
      assert.equal(client.env.CODEX_APP_TOOLS_PIPE_PATH, stale);
    } finally {
      client.close();
      await native.close();
    }
  });

  it("does not redirect an explicitly pinned pipe after its connection fails", async () => {
    const stale = tempSocket();
    const native = await nativePipe(() => assert.fail("an explicitly pinned client must not use a replacement"));
    const client = new NativeToolsClient({
      socketPath: stale,
      env: { CODEX_APP_TOOLS_PIPE_PATH: native.socketPath },
      resolveSocketPath: async () => assert.fail("an explicitly pinned client must not rediscover"),
    });
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        await assert.rejects(() => client.connect(), { code: "NATIVE_PIPE_UNAVAILABLE" });
        assert.equal(client.socketPath, stale);
      }
      assert.equal(native.connectionCount, 0);
    } finally {
      client.close();
      await native.close();
    }
  });

  it("recovers an inherited connection without replaying an unconfirmed dispatch", async () => {
    const originalMessages = [];
    const replacementMessages = [];
    const first = await nativePipe((request, socket) => {
      originalMessages.push(request.params.arguments.prompt);
      socket.destroy();
    });
    const second = await nativePipe((request, socket) => {
      replacementMessages.push(request.params.arguments.prompt);
      socket.write(nativeFrame({ jsonrpc: "2.0", id: request.id, result: { success: true } }));
    });
    let discoveries = 0;
    const client = new NativeToolsClient({
      env: { CODEX_APP_TOOLS_PIPE_PATH: first.socketPath },
      resolveSocketPath: async () => { discoveries += 1; return second.socketPath; },
    });
    try {
      await assert.rejects(() => client.dispatch({ executorThreadId: "executor", targetThreadId: "target", message: "uncertain original" }), { code: "NATIVE_DELIVERY_UNCONFIRMED" });
      assert.equal(client.socketPath, null);
      assert.equal(discoveries, 0);
      assert.deepEqual(replacementMessages, []);
      await client.dispatch({ executorThreadId: "executor", targetThreadId: "target", message: "separate later message" });
      assert.deepEqual(originalMessages, ["uncertain original"]);
      assert.deepEqual(replacementMessages, ["separate later message"]);
      assert.equal(discoveries, 1);
      assert.equal(first.connectionCount, 1);
      assert.equal(second.connectionCount, 1);
      assert.equal(client.pending.size, 0);
    } finally {
      client.close();
      await first.close();
      await second.close();
    }
  });

  it("recovers a follow-up metadata check from a silent connection while an earlier send finishes once", async () => {
    const reply = (socket, id) => socket.write(nativeFrame({ jsonrpc: "2.0", id, result: { success: true } }));
    let finishMessage;
    const original = [];
    const first = await nativePipe((request, socket) => {
      original.push(request.params.tool);
      if (original.length === 1) reply(socket, request.id);
      if (request.params.tool === "send_message_to_thread") finishMessage = () => reply(socket, request.id);
    });
    const replacement = [];
    const second = await nativePipe((request, socket) => {
      replacement.push(request.params.tool);
      reply(socket, request.id);
      finishMessage();
    });
    const client = new NativeToolsClient({ env: { CODEX_APP_TOOLS_PIPE_PATH: first.socketPath }, timeoutMs: 1500, resolveSocketPath: async () => second.socketPath });
    const list = () => client.dispatchDesktop({ executorThreadId: "executor", operation: "list_projects", arguments: {} });
    try {
      await list();
      await Promise.all([client.dispatch({ executorThreadId: "executor", targetThreadId: "target", message: "first turn" }), list()]);
      assert.deepEqual(original, ["list_projects", "send_message_to_thread", "list_projects"]);
      assert.deepEqual(replacement, ["list_projects"]);
      assert.equal(client.socketPath, second.socketPath);
      assert.equal(client.pending.size, 0);
    } finally {
      client.close();
      await first.close();
      await second.close();
    }
  });

  it("reconnects a pinned pipe after a silent send without replaying the message", async () => {
    const calls = [];
    const native = await nativePipe((request, socket) => {
      calls.push(request.params.tool);
      if (request.params.tool === "read_thread") socket.write(nativeFrame({ jsonrpc: "2.0", id: request.id, result: { success: true } }));
    });
    const client = new NativeToolsClient({ socketPath: native.socketPath, timeoutMs: 300, resolveSocketPath: () => assert.fail("pinned pipe") });
    try {
      await assert.rejects(client.dispatch({ executorThreadId: "executor", targetThreadId: "target", message: "uncertain" }), { code: "NATIVE_DELIVERY_UNCONFIRMED" });
      await client.dispatchDesktop({ executorThreadId: "executor", operation: "read_thread", arguments: { threadId: "target", turnLimit: 1 } });
      assert.deepEqual(calls, ["send_message_to_thread", "read_thread"]);
      assert.equal(native.connectionCount, 2);
    } finally {
      client.close();
      await native.close();
    }
  });

  it("re-discovers a changed Desktop endpoint after the old handshake fails", async () => {
    let discoveries = 0;
    let requests = 0;
    const stale = tempSocket();
    const native = await nativePipe((request, socket) => {
      requests += 1;
      socket.write(nativeFrame({ jsonrpc: "2.0", id: request.id, result: { success: true } }));
    });
    const client = new NativeToolsClient({ env: {}, resolveSocketPath: async () => (++discoveries === 1 ? stale : native.socketPath) });
    try {
      await assert.rejects(() => client.connect(), { code: "NATIVE_PIPE_UNAVAILABLE" });
      assert.equal(client.socketPath, null);
      assert.equal(client.hasDiscoveredSocket, true);
      assert.deepEqual(await client.dispatch({ executorThreadId: "executor", targetThreadId: "target", message: "new endpoint" }), { success: true });
      assert.equal(discoveries, 2);
      assert.equal(requests, 1);
    } finally {
      client.close();
      await native.close();
    }
  });

  it("re-discovers after close without letting the old close event clear the replacement", async () => {
    const first = await nativePipe(() => assert.fail("the original connection must not receive a message"));
    const second = await nativePipe((request, socket) => socket.write(nativeFrame({ jsonrpc: "2.0", id: request.id, result: { success: true } })));
    let endpoint = first.socketPath;
    const client = new NativeToolsClient({ env: {}, resolveSocketPath: async () => endpoint });
    try {
      await client.connect();
      client.close();
      assert.equal(client.socketPath, null);
      endpoint = second.socketPath;
      await client.connect();
      assert.deepEqual(await client.dispatch({ executorThreadId: "executor", targetThreadId: "target", message: "replacement" }), { success: true });
      assert.equal(client.socketPath, second.socketPath);
      assert.equal(first.connectionCount, 1);
      assert.equal(second.connectionCount, 1);
    } finally {
      client.close();
      await first.close();
      await second.close();
    }
  });

  it("forgets a disconnected discovered endpoint without replaying its uncertain message", async () => {
    const originalMessages = [];
    const replacementMessages = [];
    const first = await nativePipe((request, socket) => {
      originalMessages.push(request.params.arguments.prompt);
      socket.destroy();
    });
    const second = await nativePipe((request, socket) => {
      replacementMessages.push(request.params.arguments.prompt);
      socket.write(nativeFrame({ jsonrpc: "2.0", id: request.id, result: { success: true } }));
    });
    let endpoint = first.socketPath;
    const client = new NativeToolsClient({ env: {}, resolveSocketPath: async () => endpoint });
    try {
      await assert.rejects(() => client.dispatch({ executorThreadId: "executor", targetThreadId: "target", message: "uncertain original" }), { code: "NATIVE_DELIVERY_UNCONFIRMED" });
      assert.equal(client.socketPath, null);
      endpoint = second.socketPath;
      await client.dispatch({ executorThreadId: "executor", targetThreadId: "target", message: "separate later message" });
      assert.deepEqual(originalMessages, ["uncertain original"]);
      assert.deepEqual(replacementMessages, ["separate later message"]);
      assert.equal(client.pending.size, 0);
    } finally {
      client.close();
      await first.close();
      await second.close();
    }
  });

  it("cancels pending discovery on close before opening a native connection or dispatching", async () => {
    for (const operation of ["connect", "dispatch"]) {
      let requests = 0;
      let resolveDiscovery;
      const discovery = new Promise((resolve) => { resolveDiscovery = resolve; });
      const native = await nativePipe((request, socket) => {
        requests += 1;
        socket.write(nativeFrame({ jsonrpc: "2.0", id: request.id, result: { success: true } }));
      });
      const client = new NativeToolsClient({ env: {}, resolveSocketPath: () => discovery });
      try {
        const pending = operation === "connect"
          ? client.connect()
          : client.dispatch({ executorThreadId: "executor", targetThreadId: "target", message: "cancelled" });
        const rejected = assert.rejects(pending, /closed|cancel/i);
        client.close();
        resolveDiscovery(native.socketPath);
        await rejected;
        assert.equal(native.connectionCount, 0);
        assert.equal(requests, 0);
        assert.equal(client.socket, null);
        assert.equal(client.pending.size, 0);
      } finally {
        client.close();
        await native.close();
      }
    }
  });

  it("shares one pending discovery and socket across concurrent connection requests", async () => {
    let discoveries = 0;
    let resolveDiscovery;
    const discovery = new Promise((resolve) => { resolveDiscovery = resolve; });
    const native = await nativePipe((request, socket) => socket.write(nativeFrame({ jsonrpc: "2.0", id: request.id, result: { success: true } })));
    const client = new NativeToolsClient({ env: {}, resolveSocketPath: () => { discoveries += 1; return discovery; } });
    try {
      const pending = Promise.all([client.connect(), client.connect(), client.connect()]);
      resolveDiscovery(native.socketPath);
      await pending;
      assert.deepEqual(await client.dispatch({ executorThreadId: "executor", targetThreadId: "target", message: "connected" }), { success: true });
      assert.equal(discoveries, 1);
      assert.equal(native.connectionCount, 1);
    } finally {
      client.close();
      await native.close();
    }
  });

  it("assembles a split native header and fragmented body without recopying earlier chunks", async t => {
    const text = "ế" + "x".repeat(256 * 1024);
    const frame = nativeFrame({ jsonrpc: "2.0", id: 1, result: { text } });
    const writes = replyInChunks(t, splitResponse(frame));
    const concat = t.mock.method(Buffer, "concat");
    const copy = t.mock.method(Buffer.prototype, "copy");
    const client = new NativeToolsClient({ env: {}, socketPath: tempSocket() });
    try {
      const result = await client.dispatch({ executorThreadId: "executor", targetThreadId: "target", message: "once" });
      assert.equal(result.text, text);
      assert.equal(writes.mock.callCount(), 1);
      assert.equal(client.pending.size, 0);
      const copied = concat.mock.calls.reduce((total, call) => total + call.result.length, 0)
        + copy.mock.calls.filter(call => call.this.buffer === frame.buffer).reduce((total, call) => total + call.result, 0);
      assert.ok(copied <= frame.length + writes.mock.calls[0].arguments[0].length);
    } finally { client.close(); }
  });

  it("resets the native frame length when a body ends alongside the next split header", async t => {
    const unrelated = nativeFrame({ jsonrpc: "2.0", id: 100, result: { text: "unrelated" } });
    const target = nativeFrame({ jsonrpc: "2.0", id: 1, result: { text: "confirmed" } });
    const writes = replyInChunks(t, [
      unrelated.subarray(0, 4), unrelated.subarray(4, -1),
      Buffer.concat([unrelated.subarray(-1), target.subarray(0, 2)]),
      target.subarray(2, 4), target.subarray(4),
    ]);
    const client = new NativeToolsClient({ env: {}, socketPath: tempSocket() });
    try {
      const result = await client.dispatch({ executorThreadId: "executor", targetThreadId: "target", message: "once" });
      assert.equal(result.text, "confirmed");
      assert.equal(writes.mock.callCount(), 1);
      assert.equal(client.pending.size, 0);
    } finally { client.close(); }
  });

  it("routes concurrent responses by id with byte framing and fragmented UTF-8", async () => {
    const requests = [];
    const native = await nativePipe((request, socket) => {
      requests.push(request);
      if (requests.length !== 2) return;
      const frames = Buffer.concat([...requests].reverse().map((item) => nativeFrame({
        jsonrpc: "2.0", id: item.id, result: { success: true, message: item.params.arguments.prompt },
      })));
      const split = frames.indexOf(Buffer.from("ế")) + 1;
      socket.write(frames.subarray(0, 2));
      globalThis.setTimeout(() => {
        socket.write(frames.subarray(2, split));
        globalThis.setTimeout(() => socket.write(frames.subarray(split)), 10);
      }, 10);
    });
    const client = new NativeToolsClient({ socketPath: native.socketPath, env: {} });
    try {
      const results = await Promise.all([
        client.dispatch({ executorThreadId: "executor", targetThreadId: "first", message: "First" }),
        client.dispatch({ executorThreadId: "executor", targetThreadId: "second", message: "Chào sếp 👋" }),
      ]);
      assert.deepEqual(results.map((result) => result.message), ["First", "Chào sếp 👋"]);
      assert.equal(new Set(requests.map((request) => request.id)).size, 2);
      assert.equal(new Set(requests.map((request) => request.params.callId)).size, 2);
      assert.equal(new Set(requests.map((request) => request.params.turnId)).size, 2);
      assert.equal(client.pending.size, 0);
    } finally {
      client.close();
      await native.close();
    }
  });

  it("accepts large responses through both hops with fragmented native UTF-8", async () => {
    const text = "ế👋".repeat(40000);
    const native = await nativePipe((request, socket) => {
      const frame = nativeFrame({ jsonrpc: "2.0", id: request.id, result: { success: true, contentItems: [{ type: "inputText", text: JSON.stringify({ text }) }] } });
      const split = frame.indexOf(Buffer.from("ế")) + 1;
      socket.write(frame.subarray(0, split));
      setTimeout(() => socket.write(frame.subarray(split)), 5);
    });
    const client = new NativeToolsClient({ socketPath: native.socketPath, env: {} });
    const server = new RelaySocketServer({ socketPath: tempSocket(), resolveExecutor: stubExecutor, dispatchDesktop: (args) => client.dispatchDesktop(args) });
    await server.start();
    try {
      const response = await new NativeDesktopRelay({ socketPath: server.socketPath, env: {} }).requestDesktop("read_thread", { threadId: "target" });
      assert.equal(response.result.text, text);
      assert.equal(client.pending.size, 0);
    } finally { server.stop(); client.close(); await native.close(); }
  });

  it("reports native response overflow precisely and clears all pending requests without replay", async () => {
    let requests = 0;
    const native = await nativePipe((_request, socket) => {
      if (++requests !== 2) return;
      const header = Buffer.alloc(4);
      header.writeUInt32LE(MAX_RESPONSE_FRAME_BYTES + 1);
      socket.write(header);
    });
    const client = new NativeToolsClient({ socketPath: native.socketPath, env: {} });
    try {
      const results = await Promise.allSettled(["first", "second"].map((message) => client.dispatch({ executorThreadId: "e", targetThreadId: "t", message })));
      for (const result of results) {
        assert.equal(result.status, "rejected");
        assert.equal(result.reason.code, "RESPONSE_TOO_LARGE");
        assert.equal(result.reason.boundary, "native-pipe");
        assert.equal(result.reason.bytes, MAX_RESPONSE_FRAME_BYTES + 1);
        assert.equal(result.reason.limit, MAX_RESPONSE_FRAME_BYTES);
      }
      assert.equal(client.pending.size, 0);
      assert.equal(requests, 2);
    } finally { client.close(); await native.close(); }
  });

  it("rejects malformed native frames and clears every pending request", async () => {
    const malformed = Buffer.concat([Buffer.from([1, 0, 0, 0]), Buffer.from("{")]);
    for (const response of [Buffer.alloc(4), malformed, nativeFrame({ id: 1, result: {} })]) {
      const native = await nativePipe((_request, socket) => socket.write(response));
      const client = new NativeToolsClient({ socketPath: native.socketPath, timeoutMs: 500 });
      try {
        await assert.rejects(() => client.dispatch({ executorThreadId: "e", targetThreadId: "t", message: "m" }), { code: "NATIVE_BAD_RESPONSE" });
        assert.equal(client.pending.size, 0);
      } finally {
        client.close();
        await native.close();
      }
    }
  });

  it("rejects oversized native response headers before receiving their body", async () => {
    const header = Buffer.alloc(4);
    header.writeUInt32LE(MAX_RESPONSE_FRAME_BYTES + 1);
    const requests = [];
    const native = await nativePipe((request, socket) => {
      requests.push(request);
      if (requests.length === 2) socket.write(header);
    });
    const client = new NativeToolsClient({ env: {}, socketPath: native.socketPath });
    try {
      await Promise.all(["first", "second"].map((targetThreadId) => assert.rejects(
        () => client.dispatch({ executorThreadId: "executor", targetThreadId, message: "hello" }),
        { code: "RESPONSE_TOO_LARGE" },
      )));
      assert.equal(client.pending.size, 0);
      assert.equal(requests.length, 2);
      assert.equal(native.connectionCount, 1);
    } finally {
      client.close();
      await native.close();
    }
  });

  it("accepts a native response at the bounded response limit", async () => {
    const native = await nativePipe((request, socket) => {
      const response = { jsonrpc: "2.0", id: request.id, result: { success: true, text: "" } };
      response.result.text = "x".repeat(MAX_RESPONSE_FRAME_BYTES - Buffer.byteLength(JSON.stringify(response)));
      socket.write(nativeFrame(response));
    });
    const client = new NativeToolsClient({ env: {}, socketPath: native.socketPath });
    try {
      const result = await client.dispatchDesktop({ executorThreadId: "executor", operation: "read_thread", arguments: { threadId: "task" } });
      assert.equal(result.success, true);
      assert.ok(result.text.length > MAX_FRAME_BYTES);
      assert.equal(client.pending.size, 0);
    } finally {
      client.close();
      await native.close();
    }
  });

  it("does not retry a dispatch after the native pipe closes without an answer", async () => {
    let requests = 0;
    const native = await nativePipe((_request, socket) => {
      requests += 1;
      socket.destroy();
    });
    const client = new NativeToolsClient({ socketPath: native.socketPath, timeoutMs: 500 });
    try {
      await assert.rejects(() => client.dispatch({ executorThreadId: "e", targetThreadId: "t", message: "m" }), { code: "NATIVE_DELIVERY_UNCONFIRMED" });
      assert.equal(requests, 1);
      assert.equal(client.pending.size, 0);
    } finally {
      client.close();
      await native.close();
    }
  });

  it("times out an unconfirmed native dispatch without retaining a pending request", async () => {
    let requests = 0;
    const native = await nativePipe(() => { requests += 1; });
    const client = new NativeToolsClient({ socketPath: native.socketPath, timeoutMs: 40 });
    try {
      await assert.rejects(() => client.dispatch({ executorThreadId: "e", targetThreadId: "t", message: "m" }), { code: "NATIVE_DELIVERY_UNCONFIRMED" });
      assert.equal(requests, 1);
      assert.equal(client.pending.size, 0);
    } finally {
      client.close();
      await native.close();
    }
  });

  it("reports an unavailable native pipe when neither inheritance nor discovery provides one", async () => {
    const client = new NativeToolsClient({ env: {}, resolveSocketPath: async () => null });
    await assert.rejects(() => client.connect(), (err) => {
      assert.equal(err.code, "NATIVE_PIPE_UNAVAILABLE");
      assert.match(err.message, /CODEX_APP_TOOLS_PIPE_PATH|Codex Desktop/);
      return true;
    });
    assert.equal(client.pending.size, 0);
    client.close();
  });

  it("rejects a native payload that exceeds its byte limit before connecting", async () => {
    const client = new NativeToolsClient({ env: {}, resolveSocketPath: async () => assert.fail("oversized payloads must be rejected before discovery") });
    await assert.rejects(() => client.dispatch({ executorThreadId: "e", targetThreadId: "t", message: "ế".repeat(MAX_FRAME_BYTES) }), { code: "RELAY_MESSAGE_TOO_LARGE" });
    assert.equal(client.pending.size, 0);
  });
});

describe("native relay startup recovery", () => {
  it("does not disconnect shared native requests while another companion owns a legacy socket", async () => {
    let attempts = 0;
    let closes = 0;
    const startup = startRelayWhenAvailable({
      nativeTools: { socketPath: "connected-native-pipe", connect: async () => {}, close: () => { closes += 1; } },
      relay: { start: async () => { if (++attempts === 1) throw new Error("another companion owns the legacy socket"); }, stop() {} },
      retryDelayMs: 5,
    });
    const alive = setTimeout(() => {}, 1000);
    try {
      assert.equal(await startup.ready, true);
      assert.equal(attempts, 2);
      assert.equal(closes, 0);
    } finally {
      clearTimeout(alive);
      startup.stop();
    }
  });

  it("keeps startup recovery active after clearing a previously discovered socket", async () => {
    let attempts = 0;
    let started = 0;
    const nativeTools = {
      socketPath: null,
      hasDiscoveredSocket: false,
      connect: async () => {
        attempts += 1;
        nativeTools.hasDiscoveredSocket = true;
        nativeTools.socketPath = "discovered-pipe";
        if (attempts === 1) throw new Error("Desktop endpoint was replaced");
      },
      close() { nativeTools.socketPath = null; },
    };
    const startup = startRelayWhenAvailable({ nativeTools, relay: { start: async () => { started += 1; }, stop() {} }, retryDelayMs: 5 });
    try {
      const alive = globalThis.setTimeout(() => {}, 1000);
      try {
        assert.equal(await startup.ready, true);
      } finally {
        globalThis.clearTimeout(alive);
      }
      assert.equal(attempts, 2);
      assert.equal(started, 1);
    } finally {
      startup.stop();
    }
  });

  it("retries with capped backoff until the configured pipe is ready", async () => {
    let attempts = 0;
    let started = 0;
    const logs = [];
    const startup = startRelayWhenAvailable({
      nativeTools: {
        socketPath: "configured-pipe",
        connect: async () => { if (++attempts < 4) throw new Error("not ready"); },
        close() {},
      },
      relay: { start: async () => { started += 1; }, stop() {} },
      retryDelayMs: 5,
      maxRetryDelayMs: 10,
      log: (message) => logs.push(message),
    });
    try {
      await new Promise((resolve) => globalThis.setTimeout(resolve, 70));
      assert.equal(await startup.ready, true);
      assert.equal(attempts, 4);
      assert.equal(started, 1);
      assert.deepEqual(logs.map((line) => Number(line.match(/retrying in (\d+)ms/)[1])), [5, 10, 10]);
    } finally {
      startup.stop();
    }
  });

  it("rediscovers a native pipe that was absent during initial startup without dispatching messages", async () => {
    let discoveries = 0;
    let started = 0;
    let requests = 0;
    const native = await nativePipe(() => { requests += 1; });
    const nativeTools = new NativeToolsClient({
      env: {},
      resolveSocketPath: async () => ++discoveries < 4 ? null : native.socketPath,
    });
    const logs = [];
    const startup = startRelayWhenAvailable({
      nativeTools,
      relay: { start: async () => { started += 1; }, stop() {} },
      retryDelayMs: 5,
      maxRetryDelayMs: 10,
      log: (message) => logs.push(message),
    });
    let timeout;
    try {
      await startup.firstAttempt;
      assert.equal(started, 0);
      assert.equal(nativeTools.hasDiscoveredSocket, false);
      assert.equal(await Promise.race([
        startup.ready,
        new Promise((_, reject) => { timeout = setTimeout(() => reject(new Error("discovery recovery timed out")), 3000); }),
      ]), true);
      assert.equal(discoveries, 4);
      assert.equal(started, 1);
      assert.equal(requests, 0);
      assert.deepEqual(logs.map((line) => Number(line.match(/retrying in (\d+)ms/)[1])), [5, 10, 10]);
    } finally {
      clearTimeout(timeout);
      await startup.stop();
      await native.close();
    }
  });

  it("cancels rediscovery when the companion closes before any native pipe appears", async () => {
    let attempts = 0;
    const startup = startRelayWhenAvailable({
      nativeTools: { connect: async () => { attempts += 1; throw new Error("not configured"); }, close() {} },
      relay: { start: async () => assert.fail("must not start"), stop() {} },
      retryDelayMs: 30,
    });
    await startup.firstAttempt;
    await startup.stop();
    assert.equal(await startup.ready, false);
    await new Promise((resolve) => globalThis.setTimeout(resolve, 50));
    assert.equal(attempts, 1);
  });

  it("cancels a scheduled retry when the companion closes", async () => {
    let attempts = 0;
    const startup = startRelayWhenAvailable({
      nativeTools: { socketPath: "configured-pipe", connect: async () => { attempts += 1; throw new Error("not ready"); }, close() {} },
      relay: { start: async () => assert.fail("must not start"), stop() {} },
      retryDelayMs: 30,
    });
    await new Promise((resolve) => setImmediate(resolve));
    startup.stop();
    assert.equal(await startup.ready, false);
    await new Promise((resolve) => globalThis.setTimeout(resolve, 50));
    assert.equal(attempts, 1);
  });

  it("does not start the relay after a pending connection resolves during shutdown", async () => {
    let resolveConnect;
    let closed = 0;
    const startup = startRelayWhenAvailable({
      nativeTools: {
        socketPath: "configured-pipe",
        connect: () => new Promise((resolve) => { resolveConnect = resolve; }),
        close: () => { closed += 1; },
      },
      relay: { start: async () => assert.fail("must not start after shutdown"), stop() {} },
    });
    startup.stop();
    resolveConnect();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(await startup.ready, false);
    assert.ok(closed >= 1);
  });
});

describe("companion under a real MCP client", () => {
  it("initializes MCP and recovers when the native pipe appears after launch", async () => {
    const codexHome = tempHome();
    const nativeSocket = tempSocket();
    const relaySocket = tempSocket();
    const client = new Client({ name: "late-native-pipe", version: "1.0.0" });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [path.join(root, "src", "native-relay-companion.mjs")],
      env: {
        ...hermeticTestEnv(),
        HOME: codexHome,
        USERPROFILE: codexHome,
        CODEX_HOME: codexHome,
        CODEX_RELAY_ID: "test-executor",
        CODEX_APP_TOOLS_PIPE_PATH: nativeSocket,
        CODEX_NATIVE_RELAY_SOCKET: relaySocket,
      },
      stderr: "pipe",
    });
    let stderr = "";
    transport.stderr.on("data", (chunk) => { stderr = (stderr + chunk.toString()).slice(-12000); });
    let native;
    const nativeRequests = [];
    try {
      await client.connect(transport);
      const catalog = await client.listTools();
      assert.ok(catalog.tools.some((tool) => tool.name === "remote_codex"));
      const unavailable = await client.callTool({ name: "native_relay_status", arguments: {} });
      assert.match(unavailable.content[0].text, /not listening/);
      native = await nativePipe((request, socket) => {
        nativeRequests.push(request.params.tool);
        assert.equal(request.params.tool, "list_projects", "startup status must only read project metadata");
        socket.write(nativeFrame({ jsonrpc: "2.0", id: request.id, result: { success: true, structuredContent: { projects: [] } } }));
      }, nativeSocket);
      let status;
      const deadline = Date.now() + (process.platform === "win32" ? 30000 : 3000);
      do {
        await new Promise((resolve) => globalThis.setTimeout(resolve, 50));
        status = await client.callTool({ name: "native_relay_status", arguments: {} });
      } while (status.content[0].text.includes("not listening") && Date.now() < deadline);
      assert.doesNotMatch(status.content[0].text, /not listening/, stderr);
      assert.ok(nativeRequests.length > 0);
      assert.ok(nativeRequests.every((operation) => operation === "list_projects"), "startup recovery must not dispatch a user message");
      assert.equal(status.structuredContent.nativeDispatch.ready, true);
    } finally {
      await client.close();
      await native?.close();
    }
  });

  it("relays into an open thread through the connection Codex Desktop launched it on", async () => {
    const codexHome = fs.mkdtempSync(path.join(os.tmpdir(), "nr-"));
    temps.push(codexHome);
    writeRelayConfig({ relayThreadId: "relay-executor" }, { CODEX_HOME: codexHome });

    const env = {
      PATH: process.env.PATH ?? "",
      HOME: codexHome,
      USERPROFILE: codexHome,
      CODEX_HOME: codexHome,
      CODEX_BRIDGE_NATIVE_RELAY: "1",
      CODEX_NATIVE_RELAY_SOCKET: tempSocket(),
    };
    const client = new Client({ name: "fake-codex-desktop", version: "1.0.0" });
    const dispatched = [];
    const native = await nativePipe((request, socket) => {
      assert.equal(request.jsonrpc, "2.0");
      assert.equal(request.method, "tools/call");
      dispatched.push(request.params);
      const reply = request.params.arguments.threadId === "synthetic-uuid"
        ? { error: { code: -32602, message: "no such thread" } }
        : { result: { success: true } };
      socket.write(nativeFrame({ jsonrpc: "2.0", id: request.id, ...reply }));
    });
    env.CODEX_APP_TOOLS_PIPE_PATH = native.socketPath;
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [path.join(root, "src", "native-relay-companion.mjs")],
        env,
        stderr: "ignore",
      }),
    );

    try {
      const delivery = createThreadDelivery({
        codex: {
          ensureThreadAttached: () => assert.fail("the desktop owns the writer lock; nothing may attach"),
        },
        relay: new NativeDesktopRelay({ env }),
      });

      const first = await delivery.deliver("thread-open-in-desktop", "hello");
      assert.equal(first.backend, NATIVE_BACKEND);
      assert.equal(first.ack.executorThreadId, "relay-executor");

      /**
       * Several Codex threads share one companion, so a second destination has
       * to arrive as a second destination rather than joining the first.
       */
      const second = await delivery.deliver("second-open-thread", "and again");
      assert.equal(second.ack.targetThreadId, "second-open-thread");

      await assert.rejects(() => delivery.deliver("synthetic-uuid", "nowhere"), /no such thread/);

      assert.deepEqual(
        dispatched.map((d) => d.arguments.threadId),
        ["thread-open-in-desktop", "second-open-thread", "synthetic-uuid"],
      );
      assert.ok(
        dispatched.every((d) => d.threadId === "relay-executor" && d.threadId !== d.arguments.threadId),
        "the executor context is never the destination",
      );
    } finally {
      await client.close();
      await native.close();
    }
  });
});

it("relay account context accepts Codex-only bindings and rejects Claude-only ones", async () => {
  const { relayAccountContext } = await import("../src/native-relay.mjs");
  assert.deepEqual(relayAccountContext({ codex: "a".repeat(64) }), { codex: "a".repeat(64) });
  assert.deepEqual(relayAccountContext({ claude: "b".repeat(64), codex: "a".repeat(64) }), { claude: "b".repeat(64), codex: "a".repeat(64) });
  for (const bad of [{ claude: "b".repeat(64) }, {}, { codex: "x" }, { codex: "a".repeat(64), extra: "a".repeat(64) }, null, []]) {
    assert.throws(() => relayAccountContext(bad), (error) => error.code === "RELAY_BAD_REQUEST" && error.sent === false);
  }
});

describe("native relay configuration file", () => {
  it("keeps settings saved with a byte order mark", (t) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "relay-config-"));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    const env = { CODEX_HOME: directory };
    fs.writeFileSync(path.join(directory, "native-relay.json"), `\uFEFF${JSON.stringify({ relayThreadId: "existing", desktopTasks: true })}`);
    assert.deepEqual(readRelayConfig(env), { relayThreadId: "existing", desktopTasks: true });
  });

  it("keeps a copy of an unreadable file and leaves no temporary file", (t) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "relay-config-"));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    const env = { CODEX_HOME: directory };
    const file = path.join(directory, "native-relay.json");
    fs.writeFileSync(file, '{"relayThreadId":"exist');
    writeRelayConfig({ relayThreadId: "new" }, env);
    writeRelayConfig({ relayThreadId: "newer" }, env);
    assert.deepEqual(readRelayConfig(env), { relayThreadId: "newer" });
    const others = fs.readdirSync(directory).filter((name) => name !== path.basename(file));
    assert.equal(others.length, 1);
    assert.equal(fs.readFileSync(path.join(directory, others[0]), "utf8"), '{"relayThreadId":"exist');
  });
});
