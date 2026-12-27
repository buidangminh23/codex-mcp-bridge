import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { it } from "node:test";

import { desktopAppServerCandidates, desktopRelayEnvironments, relayHostEnabled, startDesktopRelayHost } from "../src/desktop-relay-host.mjs";
import { accountRelaySocketPath, NativeDesktopRelay, relaySocketPath } from "../src/native-relay.mjs";
import { createRelayServers, handleRelayRequest, RelaySocketServer } from "../src/native-relay-companion.mjs";
import { readCodexAccountContext } from "../src/codex-account-context.mjs";
import { creationRequestHash, NativeCreationReceipts } from "../src/native-creation-receipts.mjs";

const socketName = (directory, name) => process.platform === "win32" ? `\\\\.\\pipe\\relay-host-${randomUUID()}` : path.join(directory, name);

function environment(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "relay-host-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  fs.writeFileSync(path.join(directory, "native-relay.json"), JSON.stringify({ relayThreadId: "executor", desktopTasks: true }));
  return { directory, env: { ...process.env, CODEX_HOME: directory, CODEX_NATIVE_RELAY_SOCKET: socketName(directory, "relay.sock") } };
}

function nativeDesktop(t, directory, respond = () => ({ projects: [] })) {
  const pipe = socketName(directory, "native.sock");
  const sockets = new Set();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => {});
    let buffer = Buffer.alloc(0);
    socket.on("data", (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.length >= 4 && buffer.length >= buffer.readUInt32LE(0) + 4) {
        const length = buffer.readUInt32LE(0);
        const request = JSON.parse(buffer.subarray(4, length + 4).toString("utf8"));
        buffer = buffer.subarray(length + 4);
        const body = Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: request.id, result: { success: true, structuredContent: respond(request.params) } }));
        const header = Buffer.alloc(4);
        header.writeUInt32LE(body.length);
        socket.write(Buffer.concat([header, body]));
      }
    });
  });
  const close = () => new Promise((resolve) => {
    for (const socket of sockets) socket.destroy();
    server.close(() => resolve());
  });
  t.after(close);
  return { pipe, close, listen: () => new Promise((resolve) => server.listen(pipe, resolve)) };
}

const canConnect = (socketPath) => new Promise((resolve) => {
  const probe = net.connect({ path: socketPath });
  probe.once("connect", () => { probe.destroy(); resolve(true); });
  probe.once("error", () => resolve(false));
});

async function eventually(predicate, detail = () => "") {
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.fail(`Condition did not settle ${detail()}`);
}

function namedAccount(t) {
  const { directory, env: base } = environment(t);
  const previous = process.env.CODEX_HOME;
  t.after(() => {
    if (previous === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previous;
  });
  const primary = path.join(directory, ".codex");
  const secondary = path.join(directory, ".codex-acc2");
  for (const home of [primary, secondary]) {
    fs.mkdirSync(home);
    const account = path.basename(home);
    const claims = Buffer.from(JSON.stringify({ sub: account })).toString("base64url");
    fs.writeFileSync(path.join(home, "auth.json"), JSON.stringify({ auth_mode: "chatgpt", tokens: { account_id: account, id_token: `test.${claims}.test` } }), { mode: 0o600 });
  }
  process.env.CODEX_HOME = primary;
  const env = { ...base, HOME: directory, USERPROFILE: directory, CODEX_HOME: secondary, CODEX_RELAY_ID: "executor" };
  const accounts = { codex: readCodexAccountContext({ env }).fingerprint };
  const args = { prompt: "Synthetic job", target: { type: "project", projectId: "project", environment: { type: "local" } } };
  const id = randomUUID();
  const poll = { v: 2, operation: "get_creation_receipt", arguments: { receiptId: id, requestHash: creationRequestHash(args) }, accountContext: accounts };
  return { directory, primary, secondary, env, accounts, args, id, poll };
}

it("checks the hosted account on the native write and retains its protocol 2 receipt after companion takeover", async t => {
  const f = namedAccount(t);
  const operations = [];
  const desktop = nativeDesktop(t, f.directory, ({ tool }) => {
    operations.push(tool);
    return tool === "create_thread" ? { threadId: "created", hostId: "local" } : { projects: [] };
  });
  await desktop.listen();
  const host = startDesktopRelayHost({ env: f.env, enabled: true, pollMs: 25, drainMs: 200, alive: () => true,
    discover: async () => ({ pipe: desktop.pipe, pid: 4242 }) });
  t.after(() => host.stop());
  await eventually(() => canConnect(accountRelaySocketPath(f.env)));
  const client = new NativeDesktopRelay({ env: f.env });
  const options = { accountContext: f.accounts, timeoutMs: 10000 };
  for (const home of [f.primary, f.secondary, f.primary]) {
    process.env.CODEX_HOME = home;
    const reply = await client.requestDesktop("list_projects", {}, options);
    assert.deepEqual(reply.result, { projects: [] });
  }
  const delivered = await client.requestDesktop("create_thread", f.args, { ...options, creationReceiptId: f.id });
  assert.equal(delivered.result.threadId, "created");
  assert.equal(fs.existsSync(path.join(f.primary, "bridge-native-creations")), false);
  await host.stop();
  process.env.CODEX_HOME = f.secondary;
  const { accountRelay } = createRelayServers({ nativeTools: {}, env: f.env, signalExit: false });
  assert.equal(accountRelay.socketPath, accountRelaySocketPath(f.env));
  const observed = await handleRelayRequest(f.poll, accountRelay);
  assert.equal(observed.result?.status, "completed", JSON.stringify(observed.error));
  assert.equal(observed.result.result.threadId, "created");
  assert.deepEqual(operations, ["list_projects", "list_projects", "list_projects", "create_thread"]);
});

it("keeps a directly configured relay bound to its supplied environment", async t => {
  const f = namedAccount(t);
  const relay = new RelaySocketServer({ env: f.env, socketPath: accountRelaySocketPath(f.env),
    dispatchDesktop: async () => ({ success: true, structuredContent: { threadId: "created", hostId: "local" } }) });
  const created = await handleRelayRequest({ ...f.poll, operation: "create_thread", arguments: f.args, creationReceiptId: f.id }, relay);
  assert.equal(created.ok, true, JSON.stringify(created.error));
  assert.equal(created.executorThreadId, "executor");
  assert.equal(fs.existsSync(path.join(f.primary, "bridge-native-creations")), false);
  assert.equal(fs.existsSync(path.join(f.secondary, "bridge-native-creations", f.id + ".json")), true);
});

it("reads a signed legacy account receipt from the default home without allowing a duplicate creation", async t => {
  const f = namedAccount(t);
  const original = new NativeCreationReceipts({ directory: path.join(f.primary, "bridge-native-creations") });
  const row = original.reserve(f.id, f.args, f.accounts, "executor");
  original.write({ ...row, state: "completed", result: { threadId: "legacy", hostId: "local" } });
  process.env.CODEX_HOME = f.secondary;
  const { accountRelay } = createRelayServers({ nativeTools: {}, env: f.env, signalExit: false });
  const store = accountRelay.creationReceipts;
  const reply = await handleRelayRequest(f.poll, accountRelay);
  assert.equal(reply.result?.status, "completed", JSON.stringify(reply.error));
  assert.equal(reply.result.result.threadId, "legacy");
  assert.throws(() => store.reserve(f.id, f.args, f.accounts, "executor"));
  assert.throws(() => store.read(f.id, { codex: "c".repeat(64) }, row.hash), /binding mismatch/);
  assert.throws(() => store.read(f.id, f.accounts, "d".repeat(64)), /binding mismatch/);
  assert.equal(fs.existsSync(store.file(f.id)), false);
  fs.writeFileSync(store.file(f.id), "{");
  assert.throws(() => store.read(f.id, f.accounts, row.hash));
  fs.unlinkSync(store.file(f.id));
  fs.renameSync(f.primary, f.primary + "-moved");
  assert.throws(() => store.reserve(f.id, f.args, f.accounts, "executor"), /changed/);
});

it("keeps the relay ready through Desktop with no conversation hosting it", async (t) => {
  const { directory, env } = environment(t);
  const desktop = nativeDesktop(t, directory);
  await desktop.listen();
  let running = true;
  const states = [];
  const host = startDesktopRelayHost({ env, enabled: true, pollMs: 25, drainMs: 200, alive: () => running,
    discover: async () => running ? { pipe: desktop.pipe, pid: 4242 } : null, onState: (state) => states.push(state) });
  t.after(() => host.stop());
  await eventually(() => canConnect(accountRelaySocketPath(env)), () => JSON.stringify(states));
  assert.equal(await canConnect(relaySocketPath(env)), true);
  await eventually(() => host.status().state === "listening", () => JSON.stringify(states));
  assert.ok(host.status().ownedSockets >= 2);
  assert.equal(host.status().pid, 4242);

  const reply = await new Promise((resolve, reject) => {
    const client = net.connect({ path: relaySocketPath(env) });
    let data = "";
    client.on("data", (chunk) => { data += chunk; });
    client.on("end", () => resolve(JSON.parse(data)));
    client.on("error", reject);
    client.write(`${JSON.stringify({ v: 1, operation: "list_projects", arguments: {} })}\n`);
  });
  assert.equal(reply.ok, true, JSON.stringify(reply));
  assert.deepEqual(reply.result.projects, []);

  running = false;
  await eventually(async () => !await canConnect(relaySocketPath(env)), () => JSON.stringify(states));
  await eventually(() => host.status().state === "waiting-for-desktop", () => JSON.stringify(states));
  assert.equal(host.status().ownedSockets, 0);

  running = true;
  await eventually(() => canConnect(relaySocketPath(env)), () => JSON.stringify(states));
  await eventually(() => host.status().state === "listening", () => JSON.stringify(states));
});

it("does not take the sockets from a companion that already owns them", async (t) => {
  const { directory, env } = environment(t);
  const desktop = nativeDesktop(t, directory);
  await desktop.listen();
  const owner = net.createServer((socket) => socket.on("error", () => {}));
  await new Promise((resolve) => owner.listen(relaySocketPath(env), resolve));
  t.after(() => new Promise((resolve) => owner.close(resolve)));
  const logs = [];
  const host = startDesktopRelayHost({ env, enabled: true, pollMs: 25, drainMs: 200, alive: () => true,
    discover: async () => ({ pipe: desktop.pipe, pid: 4242 }), log: (message) => logs.push(message) });
  t.after(() => host.stop());
  await eventually(() => logs.some((line) => line.includes("already owns")), () => logs.join("\n"));
  assert.equal(owner.listening, true);
});

it("stands by behind loaded conversations, then takes over and reports it when they leave", async (t) => {
  const { directory, env } = environment(t);
  const desktop = nativeDesktop(t, directory);
  await desktop.listen();
  const sockets = [...new Set(createRelayServers({ nativeTools: {}, env, signalExit: false }).relays.map((relay) => relay.socketPath))];
  const owners = await Promise.all(sockets.map((socketPath) => new Promise((resolve) => {
    const owner = net.createServer((socket) => socket.on("error", () => {}));
    owner.listen(socketPath, () => resolve(owner));
  })));
  const reports = [];
  const host = startDesktopRelayHost({ env, enabled: true, pollMs: 25, drainMs: 200, alive: () => true,
    discover: async () => ({ pipe: desktop.pipe, pid: 4242 }), onState: (state) => reports.push(state) });
  t.after(() => host.stop());

  await eventually(() => host.status().state === "standby", () => JSON.stringify(reports));
  assert.equal(host.status().ownedSockets, 0);
  assert.equal(reports.at(-1).state, "standby");
  assert.ok(owners.every((owner) => owner.listening));
  assert.equal(reports.some((report) => report.state === "listening"), false);

  await Promise.all(owners.map((owner) => new Promise((resolve) => owner.close(resolve))));
  await eventually(() => host.status().state === "listening", () => JSON.stringify(reports));
  await eventually(() => reports.at(-1).ownedSockets === host.status().ownedSockets, () => JSON.stringify(reports));
  assert.ok(host.status().ownedSockets >= 1);
  assert.equal(reports.at(-1).state, "listening");

  const reply = await new Promise((resolve, reject) => {
    const client = net.connect({ path: relaySocketPath(env) });
    let data = "";
    client.on("data", (chunk) => { data += chunk; });
    client.on("end", () => resolve(JSON.parse(data)));
    client.on("error", reject);
    client.write(`${JSON.stringify({ v: 1, operation: "list_projects", arguments: {} })}\n`);
  });
  assert.equal(reply.ok, true, JSON.stringify(reply));
});

it("leaves everything alone until Desktop appears and never throws from a failed discovery", async (t) => {
  const { env } = environment(t);
  let calls = 0;
  const host = startDesktopRelayHost({ env, enabled: true, pollMs: 25, drainMs: 200, discover: async () => { calls++; throw new Error("process listing failed"); } });
  t.after(() => host.stop());
  await eventually(() => calls >= 3);
  assert.equal(host.status().state, "waiting-for-desktop");
  assert.match(host.status().reason, /process listing failed/);
  assert.equal(await canConnect(relaySocketPath(env)), false);
});

it("stays off without a configured Desktop relay and outside Windows", async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "relay-host-off-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const enabled = (env) => relayHostEnabled({ CODEX_HOME: directory, ...env }, "win32");
  assert.equal(enabled(), false);
  fs.writeFileSync(path.join(directory, "native-relay.json"), JSON.stringify({ relayThreadId: "executor", desktopTasks: false }));
  assert.equal(enabled(), false);
  fs.writeFileSync(path.join(directory, "native-relay.json"), JSON.stringify({ desktopTasks: true }));
  assert.equal(enabled(), false);
  fs.writeFileSync(path.join(directory, "native-relay.json"), JSON.stringify({ relayThreadId: "executor", desktopTasks: true }));
  assert.equal(enabled(), true);
  assert.equal(enabled({ CODEX_BRIDGE_HARDENED: "1" }), false);
  for (const platform of ["darwin", "linux"]) assert.equal(relayHostEnabled({ CODEX_HOME: directory }, platform), false);
  fs.writeFileSync(path.join(directory, "config.toml"), '[mcp_servers.codex-native-relay.env]\nCODEX_BRIDGE_HARDENED = "1"\n');
  assert.equal(enabled(), false);
  let discovered = false;
  const host = startDesktopRelayHost({ enabled: false, pollMs: 25, discover: async () => { discovered = true; return null; } });
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(discovered, false);
  assert.equal(host.status().state, "disabled");
  await host.stop();
});

it("recognizes only a Desktop app-server when listing processes", () => {
  const appServer = String.raw`"C:\Users\me\AppData\Local\OpenAI\Codex\bin\abc\codex.exe" -c features.code_mode_host=true app-server --analytics-default-enabled`;
  assert.deepEqual(desktopAppServerCandidates([
    { pid: 10, args: appServer },
    { pid: 11, args: String.raw`"C:\tools\codex.exe" app-server --listen ws://127.0.0.1:8791` },
    { pid: 12, args: String.raw`"C:\tools\codex.exe" exec hello` },
    { pid: 13, args: String.raw`C:\Windows\notepad.exe app-server` },
    { pid: 14, args: null },
  ]), [10]);
});

it("serves only the Codex window that uses its own home", (t) => {
  const user = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "relay-homes-")));
  t.after(() => fs.rmSync(user, { recursive: true, force: true }));
  const env = { HOME: user, USERPROFILE: user };
  const home = (name) => path.join(user, name);
  const server = (pid, directory) => ({ pid, args: `"C:\\app\\resources\\codex.exe" app-server --plugin-mcp-launch-cwd tools repl "${directory}"` });
  const windows = [server(20, home(".codex-acc2")), server(10, home(".codex")), server(30, home(".codex-acc3"))];
  assert.deepEqual(desktopAppServerCandidates(windows, { ...env, CODEX_HOME: home(".codex") }), [10]);
  assert.deepEqual(desktopAppServerCandidates(windows, { ...env, CODEX_HOME: home(".codex-acc2") }), [20]);
  assert.deepEqual(desktopAppServerCandidates([{ pid: 5, args: "C:\\app\\codex.exe app-server" }], env), [5]);
  assert.deepEqual(desktopAppServerCandidates([{ pid: 5, args: "C:\\app\\codex.exe app-server" }], { ...env, CODEX_HOME: home(".codex-acc2") }), []);
  for (const name of [".codex-acc2", ".codex-off", ".codex-a_b"]) fs.mkdirSync(home(name));
  for (const [name, desktopTasks] of [[".codex-acc2", true], [".codex-off", false], [".codex-a_b", true]]) fs.writeFileSync(path.join(home(name), "native-relay.json"), JSON.stringify({ relayThreadId: "executor", desktopTasks }));
  assert.deepEqual(desktopRelayEnvironments(env).map((item) => item.CODEX_HOME), process.platform === "win32" ? [undefined, home(".codex-acc2")] : [undefined]);
});
