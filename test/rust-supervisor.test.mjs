import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { createProcessReaper, processAlive } from "./helpers/process-reaper.mjs";
import { rustAvailable, rustSupervisorCommand } from "./helpers/supervisor-command.mjs";

const native = (name, run) => it(name, { timeout: 45000, skip: !rustAvailable && "Native MCP supervisor is not built for this platform" }, run);
const frame = message => JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n";
const call = (id, name, args = {}) => ({ id, method: "tools/call", params: { name, arguments: args } });
const cancel = requestId => ({ method: "notifications/cancelled", params: { requestId } });
const sha256 = text => createHash("sha256").update(text).digest("hex");

async function fixtureWorker(reloaded) {
  const fs = await import("node:fs");
  const { createInterface } = await import("node:readline");
  const { setTimeout: sleep } = await import("node:timers/promises");
  const { createReloadControl } = await import("./reload-control.mjs");
  const record = value => fs.appendFileSync("ledger.txt", value + "\n");
  const control = createReloadControl({ entry: "index.mjs", activate: () => { if (reloaded) record("reloaded"); } });
  const send = value => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...value }) + "\n");
  const answer = (id, data) => send({ id, result: { content: [], structuredContent: data } });
  const waiting = new Map();
  const cancelled = new Map();
  const reverse = new Map();
  control.listen();
  const channel = globalThis[Symbol.for("bridge.reloadChannel")] ?? process;
  channel.on("message", message => {
    if (message?.id === "from-client") record("unexpected-control");
  });
  process.on("disconnect", () => process.exit(0));
  let retiring = false;
  process.stdin.on("end", () => { if (!retiring) process.exit(0); });
  createInterface({ input: process.stdin }).on("line", async line => {
    const { id, method, params, result } = JSON.parse(line);
    if (method === "initialize") {
      if (process.env.TEST_RECOVERY) record("initialized");
      if (process.env.TEST_GATE) {
        record("waiting-for-initialize");
        while (!fs.existsSync("activate")) await sleep(10);
      }
      return send({ id, result: { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "test", version: "1" } } });
    }
    if (method === "tools/list") return send({ id, result: { tools: [{ name: "codex_bridge_status", inputSchema: { type: "object" } }] } });
    if (method === "notifications/roots/list_changed") record("roots-changed");
    if (method === "notifications/cancelled" && waiting.has(params.requestId)) {
      const label = waiting.get(params.requestId);
      cancelled.set(params.requestId, label);
      waiting.delete(params.requestId);
      record("cancelled-" + label);
    }
    if (!method) {
      record("reply-" + result?.value);
      if (!reverse.has(id)) return;
      answer(reverse.get(id), { id, result });
      reverse.delete(id);
    }
    if (method !== "tools/call") return;
    const args = params.arguments;
    await control.run(async () => {
      if (params.name === "slow-exit") {
        retiring = true;
        record("delivered");
        process.stdout.write("invalid worker output\n");
        await sleep(550);
        record("retired");
        process.exit(1);
      }
      if (params.name === "stall") {
        const wait = new Int32Array(new SharedArrayBuffer(4));
        const deadline = Date.now() + 20000;
        record("stalled");
        while (!fs.existsSync("activate") && Date.now() < deadline) Atomics.wait(wait, 0, 0, 10);
        return answer(id, { released: fs.existsSync("activate") });
      }
      if (params.name === "hold") {
        waiting.set(id, args.label);
        record(args.label);
        return;
      }
      if (params.name === "flush") {
        for (const [requestId, label] of [...cancelled, ...waiting]) answer(requestId, { label });
        cancelled.clear();
        waiting.clear();
      }
      if (params.name === "reverse") {
        send({ id: args.id, method: "roots/list", params: { token: args.token } });
        if (args.cancel) {
          send({ method: "notifications/cancelled", params: { requestId: args.id, reason: "expired" } });
          return answer(id, { cancelled: true });
        }
        return reverse.set(args.id, id);
      }
      if (params.name === "write") record(args.label);
      if (params.name === "codex_bridge_status") {
        return answer(id, { pid: process.pid, version: process.version, executable: process.execPath, worker: process.env.CODEX_BRIDGE_WORKER,
          entry: process.argv[1], contextExposed: Object.hasOwn(process.env, "BRIDGE_MCP_CONTEXT") });
      }
      answer(id, args);
    });
  });
}

function fixture(t, { reload = false, recovery = false } = {}) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "rust mcp test ")));
  const entry = recovery ? "antigravity-bridge.mjs" : "index.mjs";
  const ledger = path.join(root, "ledger.txt");
  const gate = path.join(root, "activate");
  const children = [];
  const reaper = createProcessReaper();
  t.after(async () => {
    fs.writeFileSync(gate, "");
    for (const child of children) if (!child.stdin.destroyed) child.stdin.end();
    const leaked = await reaper.reap(5000);
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 75 });
    assert.deepEqual(leaked, []);
  });
  fs.mkdirSync(path.join(root, "src"));
  fs.mkdirSync(path.join(root, "node_modules"));
  fs.writeFileSync(path.join(root, "package.json"), '{"type":"module","version":"1"}');
  fs.copyFileSync(new URL("../src/reload-control.mjs", import.meta.url), path.join(root, "src", "reload-control.mjs"));
  const install = reloaded => fs.writeFileSync(path.join(root, "src", entry), "await (" + fixtureWorker.toString() + ")(" + reloaded + ");\n");
  install(false);
  const log = () => fs.existsSync(ledger) ? fs.readFileSync(ledger, "utf8").trim().split("\n") : [];
  function start(gated = false, cli = false) {
    let { command, args } = rustSupervisorCommand({ root, entry });
    if (cli) {
      const script = path.join(root, "src", "mcp-supervisor.mjs");
      const binary = path.join(root, "libexec", path.basename(path.dirname(command)), path.basename(command));
      fs.mkdirSync(path.dirname(binary), { recursive: true });
      fs.cpSync(new URL("../src/", import.meta.url), path.dirname(script), { recursive: true, force: false });
      fs.copyFileSync(command, binary);
      fs.copyFileSync(command + ".sha256", binary + ".sha256");
      command = process.execPath;
      args = cli === "node" ? [script, entry] : [path.join(root, "src", "codex-bridge-launcher.mjs")];
    }
    const base = Object.fromEntries(Object.entries(process.env).filter(([key]) => /^(?:PATH|PATHEXT|SYSTEMROOT|WINDIR|COMSPEC|TEMP|TMP|TMPDIR|LANG)$/i.test(key)));
    const env = { ...base, HOME: root, USERPROFILE: root, APPDATA: path.join(root, "Roaming"), LOCALAPPDATA: path.join(root, "Local"),
      CODEX_HOME: path.join(root, ".codex"), CLAUDE_CONFIG_DIR: path.join(root, ".claude"), XDG_CONFIG_HOME: path.join(root, ".config"),
      CODEX_BRIDGE_AUTOSTART: "0", CODEX_BRIDGE_DESKTOP_TASKS: "0", CODEX_BRIDGE_RUNTIME_CACHE: path.join(root, "cache"),
      ...(reload ? { CODEX_BRIDGE_RELOAD_POLL_MS: "100", CODEX_BRIDGE_RELOAD_SETTLE_MS: "100" } : {}),
      ...(recovery ? { TEST_RECOVERY: "1", CODEX_BRIDGE_RELOAD_POLL_MS: "60000", CODEX_BRIDGE_RECOVERY_DELAY_MS: "100" } : {}),
      ...(gated ? { TEST_GATE: "1" } : {}) };
    const child = spawn(command, args, { cwd: root, env, windowsHide: true, stdio: "pipe" });
    children.push(child);
    reaper.track(child.pid);
    let failure, closed = false, stderr = "";
    const messages = [];
    child.on("error", error => { failure = error; });
    child.on("close", () => { closed = true; });
    child.stderr.setEncoding("utf8").on("data", chunk => { stderr = (stderr + chunk).slice(-3000); });
    child.stdin.on("error", () => {});
    createInterface({ input: child.stdout }).on("line", line => {
      try { messages.push(JSON.parse(line)); } catch (error) { failure = error; }
    });
    async function until(predicate, label) {
      const deadline = Date.now() + 15000;
      while (!predicate()) {
        if (failure) throw failure;
        if (closed || Date.now() >= deadline) assert.fail(label + " (exit " + child.exitCode + ")\n" + stderr);
        await sleep(10);
      }
    }
    async function take(match, label) {
      await until(() => messages.some(match), label);
      return messages.splice(messages.findIndex(match), 1)[0];
    }
    const response = id => take(item => !item.method && item.id === id, "Missing response to " + id);
    const send = (...items) => child.stdin.write(items.map(frame).join(""));
    const initialize = async () => {
      send({ id: "init", method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: { roots: {} }, clientInfo: { name: "test", version: "1" } } });
      assert.equal((await response("init")).result.serverInfo.name, "test");
      send({ method: "notifications/initialized" }, { id: "catalog", method: "tools/list", params: {} });
      assert.equal((await response("catalog")).result.tools[0].name, "codex_bridge_status");
    };
    const status = async () => {
      send(call("status", "codex_bridge_status"));
      const data = (await response("status")).result.structuredContent;
      reaper.track(data.pid);
      assert.equal(data.autoReload.engine, cli === "node" ? undefined : "rust");
      assert.equal(data.autoReload.supervisorPid, child.pid);
      assert.equal(data.autoReload.workerPid, data.pid);
      assert.notEqual(data.pid, child.pid);
      assert.equal(data.version, process.version);
      assert.equal(fs.realpathSync.native(data.executable), fs.realpathSync.native(process.execPath));
      assert.equal(data.worker, "1");
      assert.equal(path.basename(data.entry), entry);
      assert.equal(data.contextExposed, false);
      return data;
    };
    const waitForClose = async () => {
      await until(() => closed, "Native supervisor did not close");
      if (failure) throw failure;
      return child.exitCode;
    };
    const close = () => { child.stdin.end(); return waitForClose(); };
    return { child, messages, send, take, response, initialize, status, close, waitForClose, until };
  }
  return { start, log, update: () => install(true), release: () => fs.writeFileSync(gate, "") };
}

native("the managed Node registration stays on Node when the setup environment is gone", async t => {
  const api = fixture(t).start(false, "node");
  await api.initialize();
  await api.status();
  assert.equal(await api.close(), 0);
});

if (process.platform !== "win32" && typeof process.execve === "function") {
  native("the packaged POSIX CLI replaces Node with the Rust supervisor in the same process", async t => {
    const api = fixture(t).start(false, true);
    await api.initialize();
    await api.status();
    assert.equal(await api.close(), 0);
  });
}

native("Rust directly supervises a Node worker and preserves large fragmented UTF-8 requests and replies", async t => {
  const api = fixture(t).start();
  await api.initialize();
  const { pid } = await api.status();
  const text = "\x1e" + "🌐line\n".repeat(160000);
  const body = Buffer.from(frame(call("echo", "echo", { text })));
  const split = body.indexOf(Buffer.from("🌐")) + 2;
  api.child.stdin.write(body.subarray(0, split));
  await sleep(10);
  api.child.stdin.write(Buffer.concat([body.subarray(split), Buffer.from(frame(call("next", "echo", { label: "next" })))]));
  const reply = (await api.response("echo")).result.structuredContent;
  assert.equal(sha256(reply.text), sha256(text));
  assert.equal((await api.response("next")).result.structuredContent.label, "next");
  assert.equal(await api.close(), 0);
  assert.equal(processAlive(pid), false);
  assert.equal(api.messages.length, 0);
});

native("Rust continues to dispatch and retire when the client stops reading a large response", async t => {
  const box = fixture(t);
  const api = box.start();
  await api.initialize();
  const { pid } = await api.status();
  api.child.stdout.pause();
  try {
    api.send(call("large", "echo", { text: "x".repeat(2 * 1024 * 1024) }));
    await api.until(() => api.child.stdout.readableLength > 0, "Expected a partial response");
    api.send(call("after", "write", { label: "accepted" }));
    api.child.stdin.end();
    const deadline = Date.now() + 4000;
    while (api.child.exitCode === null && Date.now() < deadline) await sleep(20);
    assert.deepEqual(box.log(), ["accepted"]);
    assert.equal(api.child.exitCode, 0);
    assert.equal(processAlive(pid), false);
  } finally {
    api.child.stdout.resume();
  }
});

native("Rust separates numeric and string IDs and ignores a late response after cancellation and reuse", async t => {
  const box = fixture(t);
  const api = box.start();
  await api.initialize();
  await api.status();
  api.send(call(7, "hold", { label: "first" }), call("7", "hold", { label: "string" }),
    call(7, "write", { label: "duplicate" }));
  const duplicate = (await api.response(7)).error.data.diagnostic;
  assert.equal(duplicate.code, "MCP_DUPLICATE_REQUEST");
  assert.equal(duplicate.deliveryState, "unknown");
  api.send(cancel(7), call(7, "hold", { label: "replacement" }), call("flush", "flush"));
  assert.equal((await api.response(7)).result.structuredContent.label, "replacement");
  assert.equal((await api.response("7")).result.structuredContent.label, "string");
  await api.response("flush");
  assert.deepEqual(box.log(), ["first", "string", "cancelled-first", "replacement"]);
  assert.equal(api.messages.length, 0);
});

native("Rust routes overlapping reverse calls with colliding IDs and ignores duplicate client replies", async t => {
  const box = fixture(t);
  const api = box.start();
  await api.initialize();
  await api.status();
  api.send(call("a", "reverse", { id: 0, token: "A" }), call("b", "reverse", { id: "0", token: "B" }));
  const serverCall = token => api.take(msg => msg.method === "roots/list" && msg.params.token === token, "Missing roots/list " + token);
  const first = await serverCall("A");
  const second = await serverCall("B");
  assert.notEqual(first.id, second.id);
  api.send(call(first.id, "echo", { token: "forward" }), { id: second.id, result: { value: "B" } },
    { id: second.id, result: { value: "stale" } }, { id: first.id, result: { value: "A" } });
  assert.equal((await api.response(first.id)).result.structuredContent.token, "forward");
  assert.deepEqual((await api.response("a")).result.structuredContent, { id: 0, result: { value: "A" } });
  assert.deepEqual((await api.response("b")).result.structuredContent, { id: "0", result: { value: "B" } });
  assert.deepEqual(box.log(), ["reply-B", "reply-A"]);
  assert.equal(api.messages.length, 0);
});

native("Rust translates reverse cancellations and releases the worker for reload without a client reply", async t => {
  const box = fixture(t, { reload: true });
  const api = box.start();
  await api.initialize();
  await api.status();
  api.send(call("reverse", "reverse", { id: 7, token: "expired", cancel: true }));
  const request = await api.take(msg => msg.method === "roots/list", "Missing reverse request");
  const notice = await api.take(msg => msg.method === "notifications/cancelled", "Missing reverse cancellation");
  assert.deepEqual(notice.params, { requestId: request.id, reason: "expired" });
  assert.equal((await api.response("reverse")).result.structuredContent.cancelled, true);
  box.update();
  await api.until(() => box.log().includes("reloaded"), "Cancelled reverse call blocked the update");
  api.send({ id: request.id, result: { value: "stale" } });
  assert.equal((await api.status()).autoReload.reloads, 1);
  assert.deepEqual(box.log(), ["reloaded"]);
});

native("Rust keeps serving requests after stderr closes during an update", async t => {
  const box = fixture(t, { reload: true });
  const api = box.start();
  await api.initialize();
  const before = await api.status();
  const closed = once(api.child.stderr, "close");
  api.child.stderr.destroy();
  await closed;
  box.update();
  await api.until(() => box.log().includes("reloaded"), "Worker did not reload with stderr closed");
  const after = await api.status();
  assert.notEqual(after.pid, before.pid);
  assert.equal(after.autoReload.reloads, 1);
  assert.equal(await api.close(), 0);
});

native("Rust preserves cancellation, reverse replies and notifications with a stalled worker and a full queue", async t => {
  const box = fixture(t);
  const api = box.start();
  await api.initialize();
  await api.status();
  api.send(call("hold", "hold", { label: "hold" }), call("reverse", "reverse", { id: 7 }), call("stall", "stall"));
  const reverse = await api.take(msg => msg.method === "roots/list", "Missing reverse request");
  await api.until(() => box.log().includes("stalled"), "Worker did not stop reading the input pipe");
  const burst = Array.from({ length: 270 }, (_, id) => call(id, "echo", { id }));
  api.send(call("large", "echo", { text: "x".repeat(1024 * 1024) }), ...burst);
  const overflow = (await api.response(burst.at(-1).id)).error.data.diagnostic;
  assert.equal(overflow.code, "MCP_QUEUE_FULL");
  assert.equal(overflow.deliveryState, "not_sent");
  api.send(cancel("hold"), { id: reverse.id, result: { value: "ok" } }, { method: "notifications/roots/list_changed" },
    call("stall", "write", { label: "duplicate" }));
  assert.equal((await api.response("stall")).error.data.diagnostic.code, "MCP_DUPLICATE_REQUEST");
  box.release();
  assert.equal((await api.response("stall")).result.structuredContent.released, true);
  assert.equal((await api.response("large")).result.structuredContent.text.length, 1024 * 1024);
  for (const { id } of burst.slice(0, -1)) {
    const reply = await api.response(id);
    if (reply.error) assert.equal(reply.error.data.diagnostic.code, "MCP_QUEUE_FULL");
    else assert.equal(reply.result.structuredContent.id, id);
  }
  assert.deepEqual((await api.response("reverse")).result.structuredContent, { id: 7, result: { value: "ok" } });
  await api.status();
  assert.deepEqual(box.log(), ["hold", "stalled", "cancelled-hold", "reply-ok", "roots-changed"]);
  assert.equal(api.messages.length, 0);
});

native("Rust bounds a gated startup queue and cancelled or rejected writes never reach the worker", async t => {
  const box = fixture(t);
  const first = box.start();
  await first.initialize();
  await first.status();
  assert.equal(await first.close(), 0);
  const api = box.start(true);
  await api.initialize();
  await api.until(() => box.log().includes("waiting-for-initialize"), "The saved handshake did not gate worker startup");
  const pending = Array.from({ length: 256 }, (_, id) => id === 0 ? call(id, "write", { label: "cancelled" }) : call(id, "echo", { id }));
  api.send(...pending, call("full", "write", { label: "overflow" }), cancel(0), call(0, "write", { label: "accepted" }));
  const rejected = (await api.response("full")).error.data.diagnostic;
  assert.equal(rejected.code, "MCP_QUEUE_FULL");
  assert.equal(rejected.deliveryState, "not_sent");
  assert.equal((await api.response(0)).error.code, -32800);
  assert.deepEqual(box.log(), ["waiting-for-initialize"]);
  box.release();
  for (let id = 1; id < pending.length; id++) assert.equal((await api.response(id)).result.structuredContent.id, id);
  assert.equal((await api.response(0)).result.structuredContent.label, "accepted");
  await api.status();
  assert.deepEqual(box.log(), ["waiting-for-initialize", "accepted"]);
  assert.equal(api.messages.length, 0);
});

native("Rust recovers as soon as a slow worker retires even with a long installation poll", async t => {
  const box = fixture(t, { recovery: true });
  const api = box.start();
  await api.initialize();
  const before = await api.status();
  api.send(call("write", "slow-exit"));
  const diagnostic = (await api.response("write")).error.data.diagnostic;
  assert.equal(diagnostic.code, "MCP_WORKER_EXITED");
  assert.equal(diagnostic.deliveryState, "unknown");
  await api.until(() => box.log().filter(x => x === "initialized").length === 2, "Recovery waited for the installation poll");
  let response;
  do {
    await sleep(25);
    api.send(call("recovered", "codex_bridge_status"));
    response = await api.response("recovered");
  } while (response.error?.data?.diagnostic.code === "MCP_WORKER_UNAVAILABLE");
  const after = response.result.structuredContent;
  assert.notEqual(after.pid, before.pid);
  assert.equal(after.autoReload.recoveries, 1);
  assert.deepEqual(box.log(), ["initialized", "delivered", "retired", "initialized"]);
  assert.equal(await api.close(), 0);
});

native("Rust rejects an oversized rewritten request before dispatch and keeps the connection open", async t => {
  const box = fixture(t);
  const api = box.start();
  await api.initialize();
  const line = frame(call(0, "write", { label: "unexpected" }));
  const padding = Buffer.alloc(65536, 32);
  for (let remaining = 16 * 1024 * 1024 - Buffer.byteLength(line); remaining > 0; remaining -= padding.length) {
    if (!api.child.stdin.write(padding.subarray(0, remaining))) await once(api.child.stdin, "drain");
  }
  api.child.stdin.write(line);
  const rejected = (await api.response(0)).error.data.diagnostic;
  assert.equal(rejected.code, "MCP_FRAME_TOO_LARGE");
  assert.equal(rejected.deliveryState, "not_sent");
  await api.status();
  assert.deepEqual(box.log(), []);
  assert.equal(await api.close(), 0);
});

for (const kind of ["reserved control prefix", "oversized frame"]) {
  native("Rust rejects a client " + kind + " without forwarding any subsequent operation", async t => {
    const box = fixture(t);
    const api = box.start();
    await api.initialize();
    await api.status();
    api.send(call("before", "write", { label: "before" }));
    await api.response("before");
    if (kind === "reserved control prefix") {
      api.child.stdin.write("\x1e" + JSON.stringify({ type: "bridge:control", id: "from-client", action: "inspect" }) + "\n");
    } else {
      const prefix = '{"jsonrpc":"2.0","id":"oversize","method":"tools/call","params":{"name":"write","arguments":{"label":"oversize","padding":"';
      const suffix = '"}}}';
      const block = Buffer.alloc(64 * 1024, "x");
      api.child.stdin.write(prefix);
      let remaining = 16 * 1024 * 1024 - prefix.length - suffix.length;
      while (remaining > 0) {
        const size = Math.min(remaining, block.length);
        if (!api.child.stdin.write(block.subarray(0, size))) await once(api.child.stdin, "drain");
        remaining -= size;
      }
      api.child.stdin.write(suffix + "\n");
    }
    api.send(call("after", "write", { label: "after" }));
    await api.waitForClose();
    assert.deepEqual(box.log(), ["before"]);
    assert.equal(api.messages.some(item => item.result), false);
  });
}
