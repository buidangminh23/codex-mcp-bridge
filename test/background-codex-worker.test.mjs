import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";

import { inspectCodexWorker, runCodexWorker } from "../src/background-codex-worker.mjs";
import { bridgeDiagnostic } from "../src/recipient-preflight.mjs";

const SESSION_ID = "12345678-1234-4234-8234-123456789abc";
const PROVIDER_ID = "87654321-4321-4321-8321-cba987654321";
const TOKEN = "worker-secret-capability-123456789";
const RELAY = {
  command: process.execPath,
  args: ["relay-worker.mjs"],
  env: {
    AGENT_RELAY_ENDPOINT: "local-relay",
    AGENT_RELAY_TOKEN: TOKEN,
    AGENT_RELAY_WORKER_ID: SESSION_ID,
    AGENT_RELAY_REQUEST_ID: "request-1",
  },
};

class Child extends EventEmitter {
  constructor() {
    super();
    this.stdin = new PassThrough();
    this.stdout = new PassThrough();
    this.stderr = new PassThrough();
    this.writes = [];
    this.killed = false;
    this.stdin.on("data", (data) => this.writes.push(data.toString("utf8")));
  }
  kill() { this.killed = true; }
  event(value) { this.stdout.write(`${JSON.stringify(value)}\n`); }
  start() {
    this.event({ type: "thread.started", thread_id: PROVIDER_ID });
    this.event({ type: "turn.started" });
  }
  complete(text = "done") {
    this.event({ type: "item.completed", item: { id: "item-1", type: "agent_message", text } });
    this.event({ type: "turn.completed", usage: { input_tokens: 10, cached_input_tokens: 0, output_tokens: 3 } });
  }
  close(code = 0) { this.emit("close", code, null); }
}

function fixture(options = {}) {
  const calls = [];
  const events = [];
  const job = new Child();
  const initial = options.initial ?? [{ name: "codex-native-relay", enabled: true }, { name: "disabled-server", enabled: false }];
  const checked = options.checked ?? [
    ...(Array.isArray(initial) ? initial : []).map((entry) => ({ ...entry, enabled: false })),
    { name: "worker-relay", enabled: true, transport: { type: "stdio", command: RELAY.command, args: RELAY.args, env: null, env_vars: Object.keys(RELAY.env).sort(), cwd: null } },
  ];
  const settings = {
    executable: process.execPath,
    cwd: process.cwd(),
    prompt: 'Authorized prompt ` $(literal) & "quotes"\nTiếng Việt',
    requestId: "request-1",
    sessionId: SESSION_ID,
    relayMcp: RELAY,
    env: {
      CODEX_HOME: "preserved-codex-home",
      OPENAI_API_KEY: "preserved-user-auth",
      CODEX_APP_TOOLS_PIPE_PATH: "desktop-pipe",
      CODEX_THREAD_ID: "desktop-thread",
      CODEX_NATIVE_RELAY_SOCKET: "desktop-relay",
      CODEX_BRIDGE_AUTOSTART: "1",
      AGENT_RELAY_TOKEN: "old-parent-token",
    },
    onEvent: (event) => events.push(event),
    timeoutMs: 1000,
    spawn(executable, args, settings) {
      const isJob = args.includes("exec");
      const child = isJob ? job : new Child();
      const call = { executable, args, settings, child };
      calls.push(call);
      queueMicrotask(() => {
        if (options.onSpawn?.(call, calls.length) === false) return;
        child.emit("spawn");
        if (!isJob) {
          child.stdout.write(JSON.stringify(calls.length === 1 ? initial : checked));
          child.close();
        }
      });
      return child;
    },
    ...options.settings,
  };
  return { settings, calls, events, job, run: () => runCodexWorker(settings) };
}

async function launched(fixture) {
  const pending = fixture.run();
  await new Promise(setImmediate);
  return { pending };
}

function inspectionRun(login = { stderr: "Logged in using ChatGPT\n" }, capture = []) {
  return async (executable, args, options) => {
    capture.push({ executable, args, options });
    if (args[0] === "--version") return { stdout: "codex-cli 0.166.0-alpha.5.1\n" };
    if (args[0] === "exec") return { stdout: "--json --ephemeral --color --config" };
    if (login instanceof Error) throw login;
    return login;
  };
}

test("inspection verifies installed options and stored authentication without exposing credentials", async () => {
  const calls = [];
  const result = await inspectCodexWorker({ executable: process.execPath, run: inspectionRun({ stderr: `API key configured - ${TOKEN}\nAuthentication is checked when you send a request.` }, calls) });
  assert.equal(result.available, true);
  assert.equal(result.authenticated, true);
  assert.equal(result.ready, true);
  assert.equal(result.version, "0.166.0-alpha.5.1");
  assert.equal(JSON.stringify(result).includes(TOKEN), false);
  assert.deepEqual(calls.map(({ args }) => args), [["--version"], ["exec", "--help"], ["login", "status"]]);
  assert.deepEqual(calls.map(({ options }) => options.timeout), [30000, 30000, 30000]);
  assert.ok(calls.every(({ options }) => options.shell === false && options.windowsHide === true && options.maxBuffer > 0));
});

test("inspection distinguishes absent login, unknown authentication and unavailable executable", async () => {
  const missing = await inspectCodexWorker({ executable: process.execPath, run: inspectionRun(Object.assign(new Error(TOKEN), { stderr: "Not logged in" })) });
  assert.equal(missing.authenticated, false);
  assert.equal(missing.code, "AUTH_REQUIRED");
  const unknown = await inspectCodexWorker({ executable: process.execPath, run: inspectionRun({ stderr: TOKEN }) });
  assert.equal(unknown.authenticated, null);
  assert.equal(unknown.ready, false);
  assert.equal(unknown.code, "AUTH_UNVERIFIED");
  const unavailable = await inspectCodexWorker({ executable: process.execPath, run: async () => { throw Object.assign(new Error(TOKEN), { code: "ENOENT" }); } });
  assert.equal(unavailable.available, false);
  assert.equal(unavailable.code, "CLI_UNAVAILABLE");
  assert.equal(JSON.stringify([missing, unknown, unavailable]).includes(TOKEN), false);
});

function inspectionInstallation(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "codex-inspection-update-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const install = version => {
    const executable = path.join(directory, "OpenAI", "Codex", "bin", version, "codex.exe");
    fs.mkdirSync(path.dirname(executable), { recursive: true });
    fs.writeFileSync(executable, "fixture", { mode: 0o755 });
    return fs.realpathSync.native(executable);
  };
  return { env: { LOCALAPPDATA: directory }, install };
}

for (const failedCommand of ["--version", "exec", "login"]) {
  test(`inspection rediscovers an unpinned executable removed before ${failedCommand}`, async t => {
    const setup = inspectionInstallation(t);
    const older = setup.install("version-1");
    let newer;
    const calls = [];
    const inspect = inspectionRun();
    const result = await inspectCodexWorker({ env: setup.env, platform: "win32", run: async (executable, args, options) => {
      calls.push({ executable, args });
      if (executable === older && args[0] === failedCommand) {
        fs.unlinkSync(older);
        newer = setup.install("version-2");
        throw Object.assign(new Error(TOKEN), { code: "ENOENT" });
      }
      return inspect(executable, args, options);
    } });
    assert.equal(result.ready, true);
    assert.equal(result.executable, newer);
    assert.deepEqual(calls.filter(call => call.executable === newer).map(call => call.args), [["--version"], ["exec", "--help"], ["login", "status"]]);
    assert.equal(JSON.stringify(result).includes(TOKEN), false);
  });
}

test("inspection retries disappearance once and never retries permission or authentication failures", async t => {
  const setup = inspectionInstallation(t);
  setup.install("version-1");
  for (const [code, stderr, expected, count] of [
    ["ENOENT", "", "CLI_UNAVAILABLE", 2],
    ["ENOTDIR", "", "CLI_UNAVAILABLE", 2],
    ["EACCES", "permission denied", "PERMISSION_DENIED", 1],
    [1, "Not logged in", "AUTH_REQUIRED", 1],
  ]) {
    let calls = 0;
    const result = await inspectCodexWorker({ env: setup.env, platform: "win32", run: async () => { calls++; throw Object.assign(new Error(TOKEN), { code, stderr }); } });
    assert.equal(result.code, expected);
    assert.equal(calls, count);
    assert.equal(result.ready, false);
  }
});

test("inspection preserves explicit and environment executable pins during an update", async t => {
  const setup = inspectionInstallation(t);
  const older = setup.install("version-1");
  setup.install("version-2");
  for (const pin of [{ executable: older }, { env: { ...setup.env, CODEX_BIN: older } }, { env: { ...setup.env, CODEX_CLI_PATH: older } }]) {
    const calls = [];
    const result = await inspectCodexWorker({ env: setup.env, platform: "win32", ...pin, run: async executable => {
      calls.push(executable);
      throw Object.assign(new Error(TOKEN), { code: "ENOENT" });
    } });
    assert.equal(result.code, "CLI_UNAVAILABLE");
    assert.deepEqual(calls, [older]);
  }
  fs.unlinkSync(older);
  for (const pin of [{ executable: older }, { env: { ...setup.env, CODEX_BIN: older } }, { env: { ...setup.env, CODEX_CLI_PATH: older } }]) {
    const result = await inspectCodexWorker({ env: setup.env, platform: "win32", ...pin, run: () => assert.fail("must not substitute a pinned executable") });
    assert.equal(result.code, "CLI_UNAVAILABLE");
  }
});

test("inspection rejects shell shims and unsupported CLI options", async () => {
  const shim = await inspectCodexWorker({ executable: "codex.cmd", platform: "win32", run: () => assert.fail("must not execute a shell shim") });
  assert.equal(shim.code, "CLI_UNAVAILABLE");
  const unsupported = await inspectCodexWorker({ executable: process.execPath, run: async (_executable, args) => ({ stdout: args[0] === "--version" ? "codex-cli 0.1.0" : "--json" }) });
  assert.equal(unsupported.code, "CLI_UNSUPPORTED");
  assert.equal(unsupported.ready, false);
});

test("rejects relative missing directory and nonnative executable paths before any child starts", async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "codex-worker-executable-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const script = path.join(directory, "codex.cmd");
  fs.writeFileSync(script, "exit 0");
  for (const executable of ["codex", "./codex", directory, path.join(directory, "missing.exe"), script]) {
    const result = await inspectCodexWorker({ executable, platform: "win32", run: () => assert.fail("Invalid executable reached inspection") });
    assert.equal(result.code, "CLI_UNAVAILABLE");
    assert.equal(result.available, false);
  }
  for (const executable of ["codex", directory, path.join(directory, "missing.exe")]) {
    const f = fixture({ settings: { executable } });
    await assert.rejects(f.run(), { code: "CLI_UNAVAILABLE", deliveryState: "not-sent" });
    assert.equal(f.calls.length, 0);
  }
  const calls = [];
  assert.equal((await inspectCodexWorker({ executable: process.execPath, run: inspectionRun(undefined, calls) })).ready, true);
  assert.ok(calls.every(({ executable }) => executable === fs.realpathSync.native(process.execPath)));
});

test("isolates native and plugin MCPs without changing auth or policy and sends prompt only through stdin", async () => {
  const f = fixture();
  const { pending } = await launched(f);
  assert.equal(f.calls.length, 3);
  const { args, settings } = f.calls[2];
  for (const call of f.calls) {
    assert.equal(call.settings.shell, false);
    assert.equal(call.settings.windowsHide, true);
    assert.equal(JSON.stringify(call.args).includes(TOKEN), false);
    assert.equal(JSON.stringify(call.args).includes(f.settings.prompt), false);
    assert.deepEqual(call.args.slice(0, 4), ["--disable", "plugins", "--disable", "apps"]);
  }
  assert.ok(args.includes("mcp_servers.codex-native-relay.enabled=false"));
  assert.ok(args.includes("mcp_servers.disabled-server.enabled=false"));
  assert.ok(args.includes("mcp_servers.worker-relay.required=true"));
  assert.ok(args.includes("mcp_servers.worker-relay.tool_timeout_sec=90"));
  assert.ok(args.includes('mcp_servers.worker-relay.enabled_tools=["worker_status","list_workers","send_to_worker","read_worker_delivery"]'));
  assert.deepEqual(args.slice(-8), ["exec", "--json", "--ephemeral", "--color", "never", "-C", process.cwd(), "-"]);
  assert.equal(args.some((arg) => /sandbox|approval|ignore-user-config|resume|thread-source/.test(arg)), false);
  assert.equal(settings.env.CODEX_HOME, "preserved-codex-home");
  assert.equal(settings.env.OPENAI_API_KEY, "preserved-user-auth");
  assert.equal(settings.env.CODEX_APP_TOOLS_PIPE_PATH, undefined);
  assert.equal(settings.env.CODEX_THREAD_ID, undefined);
  assert.equal(settings.env.CODEX_NATIVE_RELAY_SOCKET, undefined);
  assert.equal(settings.env.CODEX_BRIDGE_AUTOSTART, undefined);
  assert.equal(settings.env.AGENT_RELAY_TOKEN, TOKEN);
  assert.equal(f.job.writes.join(""), f.settings.prompt);
  assert.equal(f.job.stdin.writableEnded, true);
  assert.deepEqual(f.events, []);
  f.job.start();
  f.job.complete();
  f.job.close();
  const result = await pending;
  assert.equal(result.output, "done");
  assert.equal(result.sessionId, SESSION_ID);
  assert.equal(result.deliveryState, "sent");
  assert.deepEqual(f.events, [{ type: "session", sessionId: SESSION_ID }, { type: "accepted", sessionId: SESSION_ID }]);
});

test("thread.started alone never marks delivery accepted", async () => {
  const f = fixture();
  const { pending } = await launched(f);
  f.job.event({ type: "thread.started", thread_id: PROVIDER_ID });
  assert.deepEqual(f.events, [{ type: "session", sessionId: SESSION_ID }]);
  f.job.close(1);
  await assert.rejects(pending, { code: "PROCESS_EXIT", phase: "result", deliveryState: "unknown", sent: false });
});

test("pre-turn diagnostic items leave acceptance and final output bound to the real turn", async () => {
  const f = fixture();
  const { pending } = await launched(f);
  f.job.event({ type: "thread.started", thread_id: PROVIDER_ID });
  for (const id of ["item_0", "item_1"]) f.job.event({ type: "item.completed", item: { id, type: "error", message: TOKEN } });
  assert.deepEqual(f.events, [{ type: "session", sessionId: SESSION_ID }]);
  f.job.event({ type: "turn.started" });
  f.job.complete("verified");
  f.job.close();
  assert.equal((await pending).output, "verified");
  assert.deepEqual(f.events, [{ type: "session", sessionId: SESSION_ID }, { type: "accepted", sessionId: SESSION_ID }]);
});

test("requires turn completion and successful process exit", async () => {
  const f = fixture();
  const { pending } = await launched(f);
  f.job.start();
  f.job.event({ type: "error", message: "Reconnecting... 1/5" });
  f.job.complete();
  f.job.close(9);
  await assert.rejects(pending, { code: "PROCESS_EXIT", deliveryState: "unknown", sent: true });
  const incomplete = fixture();
  const next = await launched(incomplete);
  incomplete.job.start();
  incomplete.job.close();
  await assert.rejects(next.pending, { code: "INVALID_PROTOCOL", deliveryState: "unknown" });
});

test("handles split UTF-8 and a final JSON frame without a newline", async () => {
  const f = fixture();
  const { pending } = await launched(f);
  f.job.start();
  const message = Buffer.from(`${JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "Tiếng Việt 🛰️" } })}\n`);
  for (const byte of message) f.job.stdout.write(Buffer.from([byte]));
  f.job.stdout.write(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 1, output_tokens: 2 } }));
  f.job.stderr.write("A harmless warning\n");
  f.job.close();
  assert.equal((await pending).output, "Tiếng Việt 🛰️");
});

test("stream errors allow the same CLI turn to recover without replaying the prompt", async () => {
  const f = fixture();
  const { pending } = await launched(f);
  f.job.start();
  for (const message of ["stream disconnected before completion", "Reconnecting... 1/5", "Falling back from WebSockets to HTTPS transport"]) {
    f.job.event({ type: "error", message });
  }
  f.job.complete("recovered");
  f.job.close();
  const result = await pending;
  assert.equal(result.output, "recovered");
  assert.equal(result.usage.output_tokens, 3);
  assert.equal(f.job.killed, false);
  assert.deepEqual(f.job.writes, [f.settings.prompt]);
  assert.deepEqual(f.events.map(event => event.type), ["session", "accepted"]);
});

test("authentication, policy and configuration errors stop the CLI immediately", async () => {
  for (const [message, code] of [
    ["Unauthorized 401", "AUTH_REQUIRED"],
    ["Your access token could not be refreshed because you have since logged out or signed in to another account. Please sign in again.", "AUTH_REQUIRED"],
    ["Permission denied", "PERMISSION_DENIED"],
    ["Error loading config", "CONFIG_INVALID"],
  ]) {
    const f = fixture();
    const { pending } = await launched(f);
    f.job.event({ type: "error", message: `${message} ${TOKEN}` });
    const stopped = f.job.killed;
    f.job.close(1);
    await assert.rejects(pending, error => error.code === code && !error.sent && !error.message.includes(TOKEN));
    assert.equal(stopped, true);
  }
});

test("incomplete turns report the last stream error even on a clean exit", async () => {
  for (const code of [0, 1]) {
    const f = fixture();
    const { pending } = await launched(f);
    f.job.start();
    f.job.event({ type: "error", message: "Reconnecting... 1/5" });
    f.job.stdout.write(JSON.stringify({ type: "error", message: `Reconnecting... 5/5 ${TOKEN}` }));
    f.job.close(code);
    await assert.rejects(pending, error => {
      assert.equal(error.code, "TURN_FAILED");
      assert.equal(error.phase, "result");
      assert.equal(error.sent, true);
      assert.match(error.message, /Reconnecting\.\.\. 5\/5/);
      assert.doesNotMatch(error.message, /1\/5/);
      assert.equal(error.message.includes(TOKEN), false);
      return true;
    });
  }
});

test("a classified stderr failure takes precedence over an earlier retry", async () => {
  const f = fixture();
  const { pending } = await launched(f);
  f.job.start();
  f.job.event({ type: "error", message: "Reconnecting... 1/5" });
  f.job.stderr.write("Unauthorized 401");
  f.job.close(1);
  await assert.rejects(pending, { code: "AUTH_REQUIRED", message: /401/, sent: true });
});

test("terminal turn errors and process diagnostics retain bounded, redacted context", async () => {
  for (const terminal of [true, false]) {
    const f = fixture();
    const { pending } = await launched(f);
    f.job.start();
    const message = `HTTP 503 unavailable ${TOKEN} ${f.settings.env.OPENAI_API_KEY} ${f.settings.prompt} Bearer private-key https://example.test/private /tmp/private-file\n${"x".repeat(2000)}`;
    if (terminal) {
      f.job.event({ type: "error", message: "Reconnecting... 1/5" });
      f.job.event({ type: "turn.failed", error: { message } });
    } else {
      f.job.stderr.write(message);
      f.job.close(1);
    }
    await assert.rejects(pending, error => {
      assert.equal(error.code, terminal ? "TURN_FAILED" : "PROCESS_EXIT");
      assert.match(bridgeDiagnostic(error).reason, /HTTP 503 unavailable/);
      assert.doesNotMatch(error.message, /Reconnecting|private|example\.test|preserved-user-auth|Authorized prompt|\n/);
      assert.equal(error.message.includes(TOKEN), false);
      assert.ok(error.message.length < 700);
      return true;
    });
  }
});

test("reports typed sanitized auth and policy failures without replaying", async () => {
  for (const [message, code] of [[`Unauthorized 401 ${TOKEN}`, "AUTH_REQUIRED"], [`Permission denied ${TOKEN}`, "PERMISSION_DENIED"], [TOKEN, "TURN_FAILED"]]) {
    const f = fixture();
    const { pending } = await launched(f);
    f.job.start();
    f.job.event({ type: "turn.failed", error: { message } });
    await assert.rejects(pending, (error) => {
      assert.equal(error.code, code);
      assert.equal(error.deliveryState, "unknown");
      assert.equal(error.sent, true);
      assert.equal(error.message.includes(TOKEN), false);
      return true;
    });
    assert.equal(f.calls.length, 3);
    assert.equal(f.job.writes.length, 1);
  }
});

test("rejects malformed or out-of-order terminal protocol data", async () => {
  for (const send of [
    (job) => job.stdout.write(`${TOKEN}\n`),
    (job) => job.event({ type: "turn.started" }),
    (job) => job.event({ type: "error", message: {} }),
    (job) => job.event({ type: "turn.failed", error: {} }),
    (job) => job.event({ type: "item.completed", item: { id: "item_0", type: "error", message: TOKEN } }),
    (job) => {
      job.event({ type: "thread.started", thread_id: PROVIDER_ID });
      job.event({ type: "item.completed", item: { id: "item_0", type: "agent_message", text: TOKEN } });
    },
    (job) => { job.start(); job.event({ type: "turn.completed", usage: { input_tokens: TOKEN } }); },
    (job) => { job.start(); job.event({ type: "thread.started", thread_id: PROVIDER_ID }); },
  ]) {
    const f = fixture();
    const { pending } = await launched(f);
    send(f.job);
    await assert.rejects(pending, { code: "INVALID_PROTOCOL", deliveryState: "unknown" });
    assert.equal(f.job.killed, true);
  }
});

test("revalidates the checkout after both MCP inventory calls and before launching the turn", async () => {
  const blocked = Object.assign(new Error("Checkpoint changed"), { code: "FLEET_CHECKOUT_CHANGED", deliveryState: "not_sent" });
  const f = fixture({ settings: { beforeDispatch: async () => {
    assert.equal(f.calls.length, 2);
    throw blocked;
  } } });
  await assert.rejects(f.run(), blocked);
  assert.equal(f.calls.length, 2);
  assert.deepEqual(f.job.writes, []);
});

test("cancellation during pre-dispatch checks cannot launch a late Codex turn", async () => {
  const controller = new AbortController();
  let release;
  const f = fixture({ settings: { signal: controller.signal, beforeDispatch: () => new Promise(resolve => { release = resolve; }) } });
  const { pending } = await launched(f);
  controller.abort();
  await assert.rejects(pending, { code: "ABORTED", deliveryState: "not-sent" });
  release();
  await new Promise(setImmediate);
  assert.equal(f.calls.length, 2);
  assert.deepEqual(f.job.writes, []);
});

test("rejects changed MCP inventory or unexpected enabled MCP before sending any prompt", async () => {
  for (const checked of [
    [{ name: "new-server", enabled: true }],
    [{ name: "codex-native-relay", enabled: true }, { name: "worker-relay", enabled: true }],
    [{ name: "unsafe.name", enabled: false }],
  ]) {
    const f = fixture({ checked });
    await assert.rejects(f.run(), { code: "MCP_ISOLATION_FAILED", phase: "configure", deliveryState: "not-sent", sent: false });
    assert.equal(f.calls.length, 2);
    assert.equal(f.job.writes.length, 0);
  }
});

test("rejects conflicting worker registration and malformed inventory without running a job", async () => {
  const conflict = fixture({ initial: [{ name: "worker-relay", enabled: false }] });
  await assert.rejects(conflict.run(), { code: "MCP_CONFLICT", deliveryState: "not-sent" });
  assert.equal(conflict.calls.length, 1);
  const invalid = fixture({ initial: { private: TOKEN } });
  await assert.rejects(invalid.run(), { code: "MCP_ISOLATION_FAILED", deliveryState: "not-sent" });
});

test("rejects mismatched relay transport or inherited relay environment", async () => {
  for (const change of [{ command: "wrong" }, { args: [] }, { env_vars: ["CODEX_APP_TOOLS_PIPE_PATH"] }, { env: { SECRET: TOKEN } }, { cwd: "unrelated" }]) {
    const f = fixture({ initial: [], checked: [{ name: "worker-relay", enabled: true, transport: { type: "stdio", command: RELAY.command, args: RELAY.args, env: null, env_vars: Object.keys(RELAY.env).sort(), cwd: null, ...change } }] });
    await assert.rejects(f.run(), { code: "MCP_ISOLATION_FAILED", deliveryState: "not-sent" });
    assert.equal(f.calls.length, 2);
  }
});

test("classifies configuration auth and policy errors without retaining raw stderr", async () => {
  for (const [message, code] of [["Not logged in", "AUTH_REQUIRED"], ["allowed_sandbox_modes", "PERMISSION_DENIED"], ["Error loading config.toml", "CONFIG_INVALID"]]) {
    const f = fixture({ onSpawn: ({ child }, count) => {
      if (count !== 1) return;
      child.stderr.write(`${message} ${TOKEN}`);
      child.close(1);
      return false;
    } });
    await assert.rejects(f.run(), (error) => error.code === code && error.deliveryState === "not-sent" && !error.message.includes(TOKEN));
  }
});

test("launch failure before stdin is not sent and partial input failure is unknown", async () => {
  const early = fixture({ onSpawn: ({ child, args }) => {
    if (!args.includes("exec")) return;
    child.emit("error", new Error(TOKEN));
    return false;
  } });
  await assert.rejects(early.run(), { code: "SPAWN_FAILED", phase: "launch", deliveryState: "not-sent", sent: false });
  const partial = fixture();
  const { pending } = await launched(partial);
  partial.job.stdin.emit("error", new Error(TOKEN));
  await assert.rejects(pending, { code: "STDIN_ERROR", phase: "send", deliveryState: "unknown", sent: false });
  assert.equal(partial.job.writes.length, 1);
});

test("abort before launch starts no process and abort after stdin never retries", async () => {
  const before = new AbortController();
  before.abort();
  const early = fixture({ settings: { signal: before.signal } });
  await assert.rejects(early.run(), { code: "ABORTED", deliveryState: "not-sent" });
  assert.equal(early.calls.length, 0);
  const after = new AbortController();
  const f = fixture({ settings: { signal: after.signal } });
  const { pending } = await launched(f);
  after.abort();
  await assert.rejects(pending, { code: "ABORTED", deliveryState: "unknown" });
  assert.equal(f.calls.length, 3);
  assert.equal(f.job.killed, true);
});

test("bounds output and diagnostics and reports timeout after writing as unknown", async () => {
  for (const write of [(job) => job.stdout.write("x".repeat(2 * 1024 * 1024 + 1)), (job) => job.stderr.write("x".repeat(256 * 1024 + 1))]) {
    const f = fixture();
    const { pending } = await launched(f);
    write(f.job);
    await assert.rejects(pending, { code: "OUTPUT_LIMIT", deliveryState: "unknown" });
  }
  const timed = fixture({ settings: { timeoutMs: 30 } });
  await assert.rejects(timed.run(), { code: "TIMEOUT", deliveryState: "unknown" });
  assert.equal(timed.calls.length, 3);
});

test("rejects input and capability leakage before launching a process", async () => {
  for (const settings of [
    { sessionId: "not-a-uuid" },
    { cwd: "relative" },
    { prompt: "" },
    { relayMcp: { ...RELAY, args: [TOKEN] } },
    { relayMcp: { ...RELAY, env: { CODEX_HOME: "override" } } },
  ]) {
    const f = fixture({ settings });
    await assert.rejects(f.run(), { code: "INVALID_INPUT", phase: "validate", deliveryState: "not-sent" });
    assert.equal(f.calls.length, 0);
  }
});

test("does not report success before asynchronous receipt recording completes", async () => {
  let release;
  const recorded = new Promise((resolve) => { release = resolve; });
  const f = fixture({ settings: { onEvent: () => recorded } });
  const { pending } = await launched(f);
  let finished = false;
  pending.then(() => { finished = true; });
  f.job.start();
  f.job.complete();
  f.job.close();
  await new Promise(setImmediate);
  assert.equal(finished, false);
  release();
  assert.equal((await pending).deliveryState, "sent");
  const failed = fixture({ settings: { onEvent: async () => { throw new Error(TOKEN); } } });
  const next = await launched(failed);
  failed.job.start();
  await assert.rejects(next.pending, { code: "EVENT_HANDLER_FAILED", deliveryState: "unknown" });
});

test("a finished turn is returned when a leftover process keeps the output open", async () => {
  const f = fixture({ settings: { timeoutMs: 20000 } });
  const promise = f.run();
  while (f.calls.at(-1)?.child !== f.job) await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  f.job.start();
  f.job.complete("final answer");
  f.job.emit("exit", 0, null);
  assert.equal((await promise).output, "final answer");
  assert.equal(f.job.stdout.destroyed, true);
});

test("a process that exits without finishing its turn still waits for its output to close", async () => {
  const f = fixture({ settings: { timeoutMs: 20000 } });
  const promise = f.run();
  while (f.calls.at(-1)?.child !== f.job) await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  f.job.start();
  f.job.emit("exit", 0, null);
  await new Promise((resolve) => setTimeout(resolve, 2300));
  f.job.complete("late answer");
  await new Promise((resolve) => setImmediate(resolve));
  f.job.close();
  assert.equal((await promise).output, "late answer");
});
