import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { it } from "node:test";
import { createHash, randomUUID } from "node:crypto";
import { execFile, spawn } from "node:child_process";
import { PassThrough } from "node:stream";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ListRootsRequestSchema, ToolListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import { createReleaseSnapshot, prepareReleaseSnapshot, sourceRevision } from "../src/release-snapshot.mjs";
import { clientToolListState, readMcpFrames, supervisorInterval } from "../src/mcp-supervisor.mjs";
import { createProcessReaper, processAlive, waitForExit } from "./helpers/process-reaper.mjs";
import { copyTestInstallation } from "./helpers/runtime-installation.mjs";
import { rustRequested, rustSupervisorCommand } from "./helpers/supervisor-command.mjs";

const repository = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

it("checks coalesced MCP messages one at a time across a fragmented Unicode boundary", () => {
  const first = Buffer.from('{"text":"🌐"}\n');
  const second = Buffer.from('{"id":2}\n');
  for (const split of [0, 1, first.length - 4, first.length - 1, first.length]) {
    const input = new PassThrough();
    const messages = [];
    const errors = [];
    readMcpFrames(input, msg => messages.push(msg), error => errors.push(error), first.length);
    input.write(first.subarray(0, split));
    input.end(Buffer.concat([first.subarray(split), second, second]));
    assert.deepEqual(errors, []);
    assert.deepEqual(messages, [{ text: "🌐" }, { id: 2 }, { id: 2 }]);
  }
});

it("stops after the first invalid MCP frame without dropping valid predecessors", () => {
  for (const bad of ['{"id":12}\n', 'broken\n', 'x'.repeat(10)]) {
    const input = new PassThrough();
    const messages = [];
    const errors = [];
    readMcpFrames(input, msg => messages.push(msg), error => errors.push(error), 9);
    input.write('{"id":1}\n' + bad.slice(0, 4));
    input.write(bad.slice(4) + '{"id":3}\n');
    input.end('{"id":4}\n');
    assert.deepEqual(messages, [{ id: 1 }]);
    assert.equal(errors.length, 1);
    if (!bad.startsWith("broken")) assert.match(errors[0].message, /buffer limit/);
  }
});
const workerSource = `
import fs from 'node:fs';
import readline from 'node:readline';
import { assertRoutingReload, createReloadControl } from './reload-control.mjs';
import { desktopTasksConfigured } from ${JSON.stringify(new URL("../src/native-relay.mjs", import.meta.url).href)};
import { ResponseSnapshots } from ${JSON.stringify(new URL("../src/response-preferences.mjs", import.meta.url).href)};
const snapshots = new ResponseSnapshots();
const VERSION = 'A';
const ENTRY = process.env.TEST_ENTRY;
const STATUS = ENTRY === 'antigravity-bridge.mjs' ? 'antigravity_bridge_status' : ENTRY === 'antigravity-outbound-bridge.mjs' ? 'agent_bridge_status' : 'codex_bridge_status';
const desktopMode = desktopTasksConfigured();
let records = [];
let pending = false;
let reverseId = 0;
const reverse = new Map();
const cancellations = new Map();
const reply = message => process.stdout.write(JSON.stringify(message) + '\\n');
const control = createReloadControl({entry: ENTRY, inspect: () => pending ? 'Waiting for original reply' : null,
  activate: () => {
    if (process.env.TEST_ACTIVATIONS) fs.appendFileSync(process.env.TEST_ACTIVATIONS, Date.now() + '\\n');
    if (process.env.TEST_CRASH_ACTIVATION && fs.existsSync(process.env.TEST_CRASH_ACTIVATION)) process.exit(10);
  },
  exportState: () => ({records, desktopMode}), restore: state => { if (VERSION === 'FAIL_RESTORE') throw new Error('Incompatible saved state'); assertRoutingReload(state.desktopMode, desktopMode); records = state.records; }});
control.listen();
readline.createInterface({input: process.stdin}).on('line', async line => {
  const msg = JSON.parse(line);
  if (msg.method === 'notifications/cancelled') {
    const id = msg.params.requestId;
    if (cancellations.has(id)) {
      fs.appendFileSync(process.env.TEST_LEDGER, 'cancelled\\n');
      cancellations.get(id)();
      cancellations.delete(id);
    }
    return;
  }
  if (!msg.method) { const done = reverse.get(msg.id); if (done) { reverse.delete(msg.id); done(msg.result); } return; }
  if (!Object.hasOwn(msg, 'id')) return;
  try {
    let result;
    if (msg.method === 'initialize' && process.env.TEST_INITIALIZE_DELAY) await new Promise(resolve => setTimeout(resolve, Number(process.env.TEST_INITIALIZE_DELAY)));
    if (msg.method === 'initialize' && process.env.TEST_INITIALIZED_MARKER) fs.writeFileSync(process.env.TEST_INITIALIZED_MARKER, 'answered');
    if (msg.method === 'initialize') result = {protocolVersion:msg.params.protocolVersion,capabilities:{tools:process.env.TEST_NO_LIST_CHANGED ? {} : {listChanged:true}},serverInfo:{name:'fixture',version:VERSION}};
    else if (msg.method === 'tools/list') result = {tools:[{name:STATUS,description:VERSION === 'CHANGED_CATALOG' ? 'Changed tools' : 'Read test worker',inputSchema:{type:'object'},annotations:{readOnlyHint:true}}]};
    else if (msg.method === 'ping') result = {};
    else result = await control.run(async () => {
      const name = msg.params.name;
      if (name === 'snapshot') return snapshots.respond({ preferences: {delivery:{type:'cursorPagination',options:{maxBytes:8192}}}, binding:{caller:'fixture'}, selection:{threadId:'fixture'}, metadata:{threadId:'fixture'}, items:[{itemId:'large',item:{text:'x'.repeat(20000)}}] });
      if (name === 'page') {
        try { return snapshots.continue({preferences:{delivery:{type:'cursorPagination',options:{cursor:msg.params.arguments.cursor}}},binding:{caller:'fixture'},selection:{threadId:'fixture'}}); }
        catch(error) { return {content:[{type:'text',text:error.message}],isError:true,structuredContent:{code:error.code}}; }
      }

      if (msg.params.arguments?.exit) process.exit(9);
      if (name === 'hold') pending = true;
      if (name === 'release') pending = false;
      if (name === 'waitForCancel') {
        await new Promise(resolve => {
          cancellations.set(msg.id, resolve);
          fs.appendFileSync(process.env.TEST_LEDGER, 'started\\n');
        });
        return;
      }
      if (name === 'add' || name === 'slow' || name === 'crash') {
        records.push(msg.params.arguments.value);
        fs.appendFileSync(process.env.TEST_LEDGER, msg.params.arguments.value + '\\n');
      }
      if (name === 'slow') await new Promise(resolve => setTimeout(resolve, 700));
      if (name === 'crash') process.exit(9);
      let roots;
      if (name === 'reverse') roots = await new Promise(resolve => {
        const id = ++reverseId; reverse.set(id, resolve); reply({jsonrpc:'2.0',id,method:'roots/list'});
      });
      if (name === 'cancelReverse') {
        const id = ++reverseId;
        reply({ jsonrpc:'2.0', id, method:'roots/list' });
        reply({ jsonrpc:'2.0', method:'notifications/cancelled', params:{requestId:id,reason:'Cancelled by worker'} });
      }
      return {content:[{type:'text',text:VERSION}],structuredContent:{version:VERSION,desktopMode,records,pending,roots,meta:msg.params._meta}};
    });
    if (result !== undefined) reply({jsonrpc:'2.0',id:msg.id,result});
  } catch(error) { reply({jsonrpc:'2.0',id:msg.id,error:{code:-32603,message:error.message}}); }
});
process.on('disconnect', () => process.exit(0));
process.stdin.on('end', () => process.exit(0));
`;

function installation(t, entry = "index.mjs") {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-supervisor-test-"));
  fs.mkdirSync(path.join(root, "src"));
  fs.mkdirSync(path.join(root, "node_modules"));
  fs.writeFileSync(path.join(root, "package.json"), '{"type":"module","version":"1"}');
  fs.copyFileSync(path.join(repository, "src/reload-control.mjs"), path.join(root, "src/reload-control.mjs"));
  fs.writeFileSync(path.join(root, "src", entry), workerSource);
  const launcher = path.join(root, "launcher.mjs");
  fs.writeFileSync(launcher, `import {runSupervisor} from ${JSON.stringify(new URL("../src/mcp-supervisor.mjs", import.meta.url).href)}; await runSupervisor(${JSON.stringify(entry)}, {root:${JSON.stringify(root)}});`);
  return { root, entry, launcher, ledger: path.join(root, "ledger.txt"), cleanup() { fs.rmSync(root, { recursive: true, force: true }); }, update(version) { fs.writeFileSync(path.join(root, "src", entry), workerSource.replace("const VERSION = 'A'", `const VERSION = '${version}'`)); } };
}

function supervisorCommand(fixture, env) {
  if (!rustRequested) return { command: fixture.node ?? process.execPath, args: [fixture.launcher] };
  return rustSupervisorCommand({ ...fixture, root: fixture.runtimeRoot ?? fixture.root, earlyHandshake: env.CODEX_BRIDGE_EARLY_HANDSHAKE !== "0" });
}

async function connect(t, fixture, extraEnv = {}) {
  const client = new Client({ name: "reload-test", version: "1" }, { capabilities: { roots: { listChanged: true } } });
  client.setRequestHandler(ListRootsRequestSchema, () => ({ roots: [{ uri: "file:///test-project" }] }));
  const env = {
    ...process.env, CODEX_BRIDGE_RUNTIME_CACHE: path.join(fixture.root, "cache"), CODEX_BRIDGE_RELOAD_POLL_MS: "100",
    CODEX_BRIDGE_RELOAD_SETTLE_MS: "100", TEST_ENTRY: fixture.entry, TEST_LEDGER: fixture.ledger,
    HOME: fixture.root, USERPROFILE: fixture.root, APPDATA: path.join(fixture.root, "Roaming"), LOCALAPPDATA: path.join(fixture.root, "Local"),
    CLAUDE_CONFIG_DIR: path.join(fixture.root, ".claude"), CODEX_HOME: path.join(fixture.root, ".codex"),
    XDG_CONFIG_HOME: path.join(fixture.root, ".config"), AGENT_RELAY_DIRECTORY: path.join(fixture.root, "background-relay"),
  };
  for (const name of ["CODEX_BRIDGE_DESKTOP_TASKS", "AGENT_RELAY_TOKEN", "AGENT_RELAY_WORKER_ID", "AGENT_RELAY_ENDPOINT", "AGENT_RELAY_REQUEST_ID"]) delete env[name];
  Object.assign(env, extraEnv);
  const transport = new StdioClientTransport({ ...supervisorCommand(fixture, env), env, stderr: "pipe" });
  let stderr = "";
  transport.stderr.on("data", data => { stderr += data; if(process.env.TEST_RELOAD_DEBUG) process.stderr.write(data); });
  const reaper = createProcessReaper();
  t.after(async () => {
    await client.close();
    const leaked = await reaper.reap();
    fixture.cleanup();
    assert.deepEqual(leaked, [], `Processes outlived their MCP client: ${leaked.join(", ")}\n${stderr}`);
  });
  await client.connect(transport);
  reaper.track(transport.pid);
  const statusTool = fixture.entry === "antigravity-bridge.mjs" ? "antigravity_bridge_status" : fixture.entry === "antigravity-outbound-bridge.mjs" ? "agent_bridge_status" : "codex_bridge_status";
  const call = async (name = statusTool, args = {}, meta) => {
    const result = await client.callTool({name, arguments: args, ...(meta ? {_meta:meta} : {})});
    if (rustRequested && name.endsWith("_status") && !result.isError) {
      const reload = result.structuredContent?.autoReload;
      assert.equal(reload?.engine, "rust");
      assert.equal(reload.supervisorPid, transport.pid);
      assert.notEqual(reload.workerPid, transport.pid);
    }
    reaper.track(result.structuredContent?.autoReload?.supervisorPid, result.structuredContent?.autoReload?.workerPid);
    return result;
  };
  return { client, call, reaper, stderr: () => stderr };
}

function isOfflineFixtureStatus(statusName, diagnostic) {
  if (diagnostic?.operation !== statusName || diagnostic?.deliveryState !== "not_applicable") return false;
  return statusName === "antigravity_bridge_status" && diagnostic.code === "ANTIGRAVITY_SIDECAR_UNAVAILABLE" ||
    statusName === "agent_bridge_status" && diagnostic.code === "ANTIGRAVITY_SENDER_UNVERIFIED";
}

async function eventually(read, predicate, errorDetails = () => "", { preparingWorker, statusName } = {}) {
  const started = Date.now();
  let deadline = started + 12000;
  let value;
  do {
    value = await read();
    if (predicate(value)) return value;
    const reload = value?.structuredContent?.autoReload;
    if (preparingWorker && reload?.workerPid === preparingWorker &&
        (!value.isError || isOfflineFixtureStatus(statusName, value.structuredContent.diagnostic)) &&
        reload.pending && reload.reason === "Preparing the updated runtime") {
      deadline = Math.min(started + 60000, Date.now() + 12000);
    }
    await new Promise(resolve => setTimeout(resolve, 80));
  } while (Date.now() < deadline);
  assert.fail(`Reload did not settle: ${JSON.stringify(value)} ${errorDetails()}`);
}

it("allows only responsive preparation on the original worker to extend a real upgrade check", async t => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const status = { pending: true, reason: "Preparing the updated runtime", workerPid: 123, reloads: 0 };
  const ready = value => value.structuredContent.autoReload.reloads === 1;
  const options = { preparingWorker: status.workerPid };
  const read = ({ isError, ...overrides }, step, readyOn) => {
    let calls = 0;
    return async () => {
      now += step;
      return { isError, structuredContent: { autoReload: { ...status, ...overrides, reloads: ++calls === readyOn ? 1 : 0 } } };
    };
  };
  await eventually(read({}, 7000, 3), ready, undefined, options);
  for (const overrides of [{ workerPid: 321 }, { reason: "Waiting for original reply" }, { pending: false }, { isError: true }]) {
    await assert.rejects(eventually(read(overrides, 7000, 3), ready, undefined, options), /Reload did not settle/);
  }
  await assert.rejects(eventually(read({}, 7000, 3), ready), /Reload did not settle/);
  await assert.rejects(eventually(read({}, 10000, 7), ready, undefined, options), /Reload did not settle/);
});

it("tracks runtime preparation through only the expected offline Antigravity status errors", async t => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const ready = value => value.structuredContent.autoReload.reloads === 1;
  for (const [operation, code] of [
    ["antigravity_bridge_status", "ANTIGRAVITY_SIDECAR_UNAVAILABLE"],
    ["agent_bridge_status", "ANTIGRAVITY_SENDER_UNVERIFIED"],
  ]) {
    const options = { preparingWorker: 123, statusName: operation };
    const read = (overrides = {}, workerPid = 123) => {
      let calls = 0;
      return async () => {
        now += 7000;
        const diagnostic = { operation, code, deliveryState: "not_applicable", ...overrides };
        const autoReload = { pending: true, reason: "Preparing the updated runtime", workerPid, reloads: ++calls === 3 ? 1 : 0 };
        return { isError: true, structuredContent: { diagnostic, autoReload } };
      };
    };
    await eventually(read(), ready, undefined, options);
    for (const invalid of [read({ code: "RELOAD_FAILED" }), read({ operation: "another_tool" }), read({ deliveryState: "unknown" }), read({}, 321)]) {
      await assert.rejects(eventually(invalid, ready, undefined, options), /Reload did not settle/);
    }
    await assert.rejects(eventually(read(), ready, undefined, { preparingWorker: 123 }), /Reload did not settle/);
  }
});

it("bounds supervisor intervals without changing valid configuration", () => {
  for (const fallback of [1000, 1500, 60000]) {
    for (const value of [undefined, "", "invalid", "NaN", "Infinity", "-Infinity", "0", "-1"]) {
      assert.equal(supervisorInterval(value, fallback), fallback, `${value}: ${fallback}`);
    }
    for (const value of ["0.01", "1", "99.9"]) assert.equal(supervisorInterval(value, fallback), 100);
    for (const value of ["100", "100.5", "2500", "2147483647"]) {
      assert.equal(supervisorInterval(value, fallback), Number(value));
    }
    for (const value of ["2147483648", "4294967296", "1e300"]) {
      assert.equal(supervisorInterval(value, fallback), 2147483647);
    }
  }
});

for (const value of ["Infinity", "4294967296"]) {
  it(`prevents timer overflow for reload interval ${value}`, async t => {
    const fixture = installation(t);
    const api = await connect(t, fixture, { CODEX_BRIDGE_RELOAD_POLL_MS: value, CODEX_BRIDGE_RELOAD_SETTLE_MS: value });
    assert.equal((await api.call()).structuredContent.version, "A");
    assert.doesNotMatch(api.stderr(), /TimeoutOverflowWarning/);
  });
}

for (const entry of ["index.mjs", "claude-bridge.mjs", "native-relay-companion.mjs", "antigravity-bridge.mjs", "antigravity-outbound-bridge.mjs"]) {
  it(`reloads ${entry} on the same MCP connection and retains completed state`, async t => {
    const fixture = installation(t, entry);
    const api = await connect(t, fixture);
    const before = await api.call();
    await api.call("add", {value:"original"});
    fixture.update("B");
    const after = await eventually(api.call, value => value.structuredContent.version === "B", api.stderr);
    assert.equal(after.structuredContent.autoReload.supervisorPid, before.structuredContent.autoReload.supervisorPid);
    assert.notEqual(after.structuredContent.autoReload.workerPid, before.structuredContent.autoReload.workerPid);
    assert.deepEqual(after.structuredContent.records, ["original"]);
    assert.equal(after.structuredContent.autoReload.reloads, 1);
    assert.equal(fs.readFileSync(fixture.ledger, "utf8"), "original\n");
    const reverse = await api.call("reverse", {}, {"test/caller":"preserved"});
    assert.deepEqual(reverse.structuredContent.roots.roots, [{uri:"file:///test-project"}]);
    assert.equal(reverse.structuredContent.meta["test/caller"], "preserved");
  });
}

it("translates worker cancellations to the client request ID and unblocks a pending upgrade", async t => {
  const fixture = installation(t);
  const api = await connect(t, fixture);
  let aborted = false;
  api.client.setRequestHandler(ListRootsRequestSchema, (_, { signal }) => new Promise(resolve => {
    const cancel = () => { aborted = true; resolve({ roots: [] }); };
    if (signal.aborted) cancel();
    else signal.addEventListener("abort", cancel, { once: true });
  }));
  await api.call("cancelReverse");
  assert.equal(aborted, true);
  fixture.update("B");
  await eventually(api.call, value => value.structuredContent.version === "B", api.stderr);
});

it("reads the whole installation only when a marker file changes or the long interval ends", async t => {
  const fixture = installation(t);
  const api = await connect(t, fixture, { CODEX_BRIDGE_RELOAD_INSPECT_MS: "600000" });
  assert.equal((await api.call()).structuredContent.version, "A");
  await new Promise(resolve => setTimeout(resolve, 500));
  fixture.update("B");
  await new Promise(resolve => setTimeout(resolve, 1500));
  assert.equal((await api.call()).structuredContent.version, "A");
  fs.writeFileSync(path.join(fixture.root, "package.json"), '{"type":"module","version":"2"}');
  await eventually(api.call, value => value.structuredContent.version === "B", api.stderr);
});

function holdPreparation(fixture) {
  const id = createHash("sha256").update(fs.realpathSync.native(fixture.root)).digest("hex");
  const lock = path.join(fixture.root, "cache", `.digests-${id}.json.lock`);
  const owner = JSON.stringify({ pid: process.pid, token: randomUUID() });
  fs.writeFileSync(lock, owner, { flag: "wx" });
  const release = () => {
    if (fs.existsSync(lock) && fs.readFileSync(lock, "utf8") === owner) fs.unlinkSync(lock);
  };
  const timeout = setTimeout(release, 12000);
  return {
    check: () => assert.equal(fs.readFileSync(lock, "utf8"), owner),
    release() { clearTimeout(timeout); release(); },
  };
}

async function duringPreparation(fixture, api, run) {
  const held = holdPreparation(fixture);
  try {
    fixture.update("B");
    const waiting = await eventually(api.call, ({ structuredContent: status }) =>
      status.version === "B" || status.autoReload.reason === "Preparing the updated runtime", api.stderr);
    assert.equal(waiting.structuredContent.version, "A");
    await run(waiting.structuredContent.autoReload);
    held.check();
  } finally { held.release(); }
}

it("serves the old worker during runtime preparation and transfers writes once without reconnecting", async t => {
  const fixture = installation(t);
  const api = await connect(t, fixture);
  const before = (await api.call()).structuredContent;
  await duringPreparation(fixture, api, async reload => {
    assert.equal(reload.workerPid, before.autoReload.workerPid);
    await api.client.ping();
    const written = await api.call("add", { value: "during-update" });
    assert.equal(written.structuredContent.version, "A");
  });
  const ready = await eventually(api.call, value => value.structuredContent.version === "B", api.stderr);
  assert.deepEqual(ready.structuredContent.records, ["during-update"]);
  assert.equal(fs.readFileSync(fixture.ledger, "utf8"), "during-update\n");
  assert.equal(ready.structuredContent.autoReload.supervisorPid, before.autoReload.supervisorPid);
  assert.notEqual(ready.structuredContent.autoReload.workerPid, before.autoReload.workerPid);
  assert.equal(ready.structuredContent.autoReload.reloads, 1);
});

it("retains a reverse request accepted during runtime preparation until its client answers", async t => {
  const fixture = installation(t);
  const api = await connect(t, fixture);
  const answer = Promise.withResolvers();
  let pending;
  let received = false;
  api.client.setRequestHandler(ListRootsRequestSchema, () => {
    received = true;
    return answer.promise;
  });
  try {
    await duringPreparation(fixture, api, async () => {
      pending = api.call("reverse");
      await eventually(api.call, () => received, api.stderr);
    });
    const retained = await eventually(api.call, value =>
      value.structuredContent.autoReload.reason?.includes("request is still running"), api.stderr);
    assert.equal(retained.structuredContent.version, "A");
    assert.equal(retained.structuredContent.autoReload.reloads, 0);
  } finally {
    answer.resolve({ roots: [{ uri: "file:///during-update" }] });
  }
  const response = await pending;
  assert.equal(response.structuredContent.version, "A");
  assert.equal(response.structuredContent.roots.roots[0].uri, "file:///during-update");
  const ready = await eventually(api.call, value => value.structuredContent.version === "B", api.stderr);
  assert.equal(ready.structuredContent.autoReload.reloads, 1);
});

it("recovers without replay if the active worker exits during runtime preparation", async t => {
  const fixture = installation(t, "antigravity-bridge.mjs");
  const api = await connect(t, fixture, { CODEX_BRIDGE_RECOVERY_DELAY_MS: "200" });
  const before = (await api.call()).structuredContent.autoReload;
  await duringPreparation(fixture, api, async () => {
    await assert.rejects(api.call("crash", { value: "uncertain" }), error => {
      assert.equal(error.data.diagnostic.code, "MCP_WORKER_EXITED");
      assert.equal(error.data.diagnostic.deliveryState, "unknown");
      return true;
    });
    await eventually(api.stderr, output => /update deferred/i.test(output), api.stderr);
  });
  const result = await eventually(() => api.call().catch(() => null),
    value => value?.structuredContent?.autoReload?.recoveries === 1, api.stderr);
  const { version, autoReload } = result.structuredContent;
  assert.equal(version, "B");
  assert.equal(autoReload.supervisorPid, before.supervisorPid);
  assert.notEqual(autoReload.workerPid, before.workerPid);
  assert.equal(autoReload.reloads, 0);
  assert.equal(fs.readFileSync(fixture.ledger, "utf8"), "uncertain\n");
});

it("reports what changed in the tool list a client already holds", () => {
  const status = { name: "status", description: "old" };
  const removed = { name: "start_session" };
  const added = { name: "new_tool" };
  assert.deepEqual(clientToolListState(null, [status], false), { state: "unknown", added: [], removed: [], changed: [] });
  assert.deepEqual(clientToolListState([status], null, false), { state: "current", added: [], removed: [], changed: [] });
  assert.deepEqual(clientToolListState([status], [{ ...status }], false), { state: "current", added: [], removed: [], changed: [] });
  assert.deepEqual(clientToolListState([status, removed], [{ ...status, description: "new" }, added], false),
    { state: "stale", added: ["new_tool"], removed: ["start_session"], changed: ["status"] });
  assert.equal(clientToolListState([removed], [], true).state, "refreshed");
});

it("retains the working runtime when a live catalog change cannot be advertised", async t => {
  const fixture = installation(t);
  const api = await connect(t, fixture, { TEST_NO_LIST_CHANGED: "1" });
  await api.client.listTools();
  const before = (await api.call()).structuredContent;
  fixture.update("CHANGED_CATALOG");
  const after = await eventually(api.call, value => {
    const data = value.structuredContent;
    return data.version !== "A" || data.autoReload.state === "deferred" && /explicit client reconnect/.test(data.autoReload.reason);
  }, api.stderr);
  assert.equal(after.structuredContent.version, "A");
  assert.equal(after.structuredContent.autoReload.workerPid, before.autoReload.workerPid);
  assert.equal(after.structuredContent.autoReload.reloads, 0);
  fixture.update("B");
  await eventually(api.call, value => value.structuredContent.version === "B", api.stderr);
});

it("warns that an open conversation can hold an old tool list after a reload", async t => {
  const fixture = installation(t);
  const api = await connect(t, fixture);
  await api.client.listTools();
  const before = await api.call();
  assert.equal(before.structuredContent.autoReload.clientToolList.state, "current");
  assert.doesNotMatch(before.content.at(-1).text, /client tool list/);
  fixture.update("CHANGED_CATALOG");
  const after = await eventually(api.call, value => value.structuredContent.version === "CHANGED_CATALOG", api.stderr);
  assert.equal(after.structuredContent.autoReload.state, "current");
  assert.deepEqual(after.structuredContent.autoReload.clientToolList, { state: "stale", added: [], removed: [], changed: ["codex_bridge_status"] });
  assert.match(after.content.at(-1).text, /client tool list: stale.*changed: codex_bridge_status.*start a new conversation/s);
  await api.client.listTools();
  const refreshed = await api.call();
  assert.equal(refreshed.structuredContent.autoReload.clientToolList.state, "refreshed");
  assert.match(refreshed.content.at(-1).text, /client tool list: refreshed.*opened before this update/s);
});

for (const entry of ["antigravity-bridge.mjs", "antigravity-outbound-bridge.mjs", "native-relay-companion.mjs"]) {
  it(`recovers ${entry} after a dispatched write without replay and refreshes its tool catalog`, async t => {
    const fixture = installation(t, entry);
    const api = await connect(t, fixture, { CODEX_BRIDGE_RECOVERY_DELAY_MS: "600", CODEX_BRIDGE_DESKTOP_TASKS: "0" });
    let catalogChanges = 0;
    api.client.setNotificationHandler(ToolListChangedNotificationSchema, () => { catalogChanges++; });
    const before = await api.call();
    assert.equal(before.structuredContent.autoReload.routingConfiguration, null);
    assert.equal(before.structuredContent.autoReload.availableRoutingConfiguration, null);
    await assert.rejects(api.call("crash", { value: "uncertain" }), (error) => {
      assert.equal(error.data.diagnostic.deliveryState, "unknown");
      assert.equal(error.data.diagnostic.sent, null);
      assert.equal(error.data.diagnostic.retrySafe, false);
      return true;
    });
    fixture.update("CHANGED_CATALOG");
    await assert.rejects(api.call("add", { value: "must-not-send" }), (error) => {
      assert.equal(error.data.diagnostic.deliveryState, "not_sent");
      return true;
    });
    const after = await eventually(() => api.call().catch(error => ({ error: error.message })), value => value.structuredContent?.autoReload.recoveries === 1, api.stderr);
    assert.equal(after.structuredContent.autoReload.supervisorPid, before.structuredContent.autoReload.supervisorPid);
    assert.notEqual(after.structuredContent.autoReload.workerPid, before.structuredContent.autoReload.workerPid);
    assert.equal(after.structuredContent.autoReload.routingConfiguration, null);
    assert.equal(catalogChanges, 1);
    assert.equal((await api.client.listTools()).tools[0].description, "Changed tools");
    assert.equal(fs.readFileSync(fixture.ledger, "utf8"), "uncertain\n");
    assert.deepEqual(after.structuredContent.records, []);
  });
}

it("prunes unused runtimes while it runs and releases a retired worker's lease", { timeout: 60000 }, async t => {
  const fixture = installation(t);
  const cache = path.join(fixture.root, "cache");
  const stale = Array.from({ length: 5 }, (_, index) => {
    const directory = path.join(cache, createHash("sha256").update(`stale-${index}`).digest("hex"));
    fs.mkdirSync(path.join(directory, "src"), { recursive: true });
    const time = new Date(Date.now() - (index + 2) * 24 * 60 * 60 * 1000);
    fs.utimesSync(directory, time, time);
    return directory;
  });
  const until = async (predicate, details) => {
    const deadline = Date.now() + 20000;
    while (!predicate()) {
      if (Date.now() > deadline) assert.fail(`Runtime cache did not settle: ${details()}`);
      await new Promise(resolve => setTimeout(resolve, 100));
    }
  };
  const leases = () => fs.existsSync(path.join(cache, ".leases")) ? fs.readdirSync(path.join(cache, ".leases")) : [];
  const runtimes = () => fs.readdirSync(cache).filter(name => /^[a-f0-9]{64}$/.test(name));
  const api = await connect(t, fixture, { CODEX_BRIDGE_RUNTIME_PRUNE_DELAY_MS: "100" });
  assert.equal((await api.call()).structuredContent.version, "A");
  const [initial] = runtimes().filter(name => !stale.includes(path.join(cache, name)));
  await until(() => stale.filter(directory => fs.existsSync(directory)).length === 2, () => `${runtimes()} ${api.stderr()}`);
  assert.deepEqual(stale.filter(directory => fs.existsSync(directory)), stale.slice(0, 2));
  assert.deepEqual(leases().map(name => name.slice(0, 64)), [initial]);
  fixture.update("B");
  await eventually(api.call, value => value.structuredContent.version === "B", api.stderr);
  const [updated] = runtimes().filter(name => name !== initial && !stale.includes(path.join(cache, name)));
  await until(() => leases().length === 1 && leases()[0].startsWith(updated), () => `${leases()} ${api.stderr()}`);
  assert.equal(fs.existsSync(path.join(cache, initial)), true);
  assert.equal((await api.call()).structuredContent.version, "B");
});

it("releases a cancelled tool request even when the MCP worker sends no final response", async t => {
  const fixture = installation(t, "claude-bridge.mjs");
  const api = await connect(t, fixture);
  const before = await api.call();
  await api.call("hold");
  const controller = new AbortController();
  const ledger = () => fs.existsSync(fixture.ledger) ? fs.readFileSync(fixture.ledger, "utf8") : "";
  const call = api.client.callTool({ name: "waitForCancel", arguments: {} }, undefined, { signal: controller.signal });
  const cancelled = assert.rejects(call, /cancel handoff/);
  await eventually(ledger, value => value === "started\n", api.stderr);
  controller.abort(new Error("cancel handoff"));
  await cancelled;
  await eventually(ledger, value => value === "started\ncancelled\n", api.stderr);
  fixture.update("B");
  const held = await eventually(api.call, value => value.structuredContent.autoReload.reason === "Waiting for original reply", api.stderr);
  assert.equal(held.structuredContent.autoReload.workerPid, before.structuredContent.autoReload.workerPid);
  await api.call("release");
  const after = await eventually(api.call, value => value.structuredContent.version === "B", api.stderr);
  assert.equal(after.structuredContent.autoReload.supervisorPid, before.structuredContent.autoReload.supervisorPid);
  assert.equal(ledger(), "started\ncancelled\n");
});

it("drains every accepted call when the client closes its output before the replies", { timeout: 60000 }, async t => {
  const fixture = installation(t, "claude-bridge.mjs");
  fs.writeFileSync(path.join(fixture.root, "src", fixture.entry), `
import fs from 'node:fs';
import readline from 'node:readline';
import { createReloadControl, exitWhenClientCloses } from './reload-control.mjs';
const record = text => fs.appendFileSync(process.env.TEST_LEDGER, text + '\\n');
const control = createReloadControl({entry: 'claude-bridge.mjs'});
control.listen();
exitWhenClientCloses({busy: () => control.working ? 'calls are still active' : null, exit: code => { record('exit ' + code); process.exit(code); }});
readline.createInterface({input: process.stdin}).on('line', async line => {
  const msg = JSON.parse(line);
  if (!msg.method || !Object.hasOwn(msg, 'id')) return;
  let result = {};
  if (msg.method === 'initialize') result = {protocolVersion:msg.params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'fixture',version:'A'}};
  else if (msg.method === 'tools/call') result = await control.run(async () => {
    const {delay} = msg.params.arguments;
    record('started ' + delay);
    await new Promise(resolve => setTimeout(resolve, delay));
    record('done ' + delay);
    return {content:[]};
  });
  process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:msg.id,result}) + '\\n');
});
`);
  const env = { ...process.env, CODEX_BRIDGE_RUNTIME_CACHE: path.join(fixture.root, "cache"), CODEX_BRIDGE_EARLY_HANDSHAKE: "0", TEST_LEDGER: fixture.ledger,
    HOME: fixture.root, USERPROFILE: fixture.root, APPDATA: path.join(fixture.root, "Roaming"), LOCALAPPDATA: path.join(fixture.root, "Local"),
    CLAUDE_CONFIG_DIR: path.join(fixture.root, ".claude"), CODEX_HOME: path.join(fixture.root, ".codex") };
  const { command, args } = supervisorCommand(fixture, env);
  const child = spawn(command, args, { env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
  const closed = new Promise(resolve => child.once("exit", resolve));
  t.after(async () => { child.kill(); await closed; fixture.cleanup(); });
  child.stdin.on("error", () => {});
  let stderr = "";
  child.stderr.on("data", data => { stderr += data; });
  let stdout = "";
  child.stdout.on("data", data => { stdout += data; });
  const until = async (ready, detail) => {
    const deadline = Date.now() + 20000;
    while (!ready()) {
      if (Date.now() > deadline) assert.fail(`${detail}\n${stderr}`);
      await new Promise(resolve => setTimeout(resolve, 20));
    }
  };
  const ledger = () => fs.existsSync(fixture.ledger) ? fs.readFileSync(fixture.ledger, "utf8").trim().split("\n") : [];
  const send = message => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  send({ id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } } });
  await until(() => stdout.includes("serverInfo"), "the worker did not initialize");
  for (const [id, delay] of [[2, 1000], [3, 2500]]) send({ id, method: "tools/call", params: { name: "wait", arguments: { delay } } });
  await until(() => ledger().length === 2, "the calls did not start");
  child.stdout.destroy();
  child.stderr.destroy();
  child.stdin.end();
  assert.equal(await closed, 0);
  assert.deepEqual(ledger(), ["started 1000", "started 2500", "done 1000", "done 2500", "exit 0"]);
});

it("retains pending deliveries and waits until their original result is confirmed", async t => {
  const fixture = installation(t);
  const api = await connect(t, fixture);
  await api.call("add", {value:"pending-message"});
  await api.call("hold");
  fixture.update("B");
  const deferred = await eventually(api.call, value => value.structuredContent.autoReload.reason?.includes("original reply"));
  assert.equal(deferred.structuredContent.version, "A");
  await api.call("release");
  const after = await eventually(api.call, value => value.structuredContent.version === "B", api.stderr);
  assert.deepEqual(after.structuredContent.records, ["pending-message"]);
  assert.equal(fs.readFileSync(fixture.ledger, "utf8"), "pending-message\n");
});

for (const updating of [false, true]) it(`exits once its MCP client closes stdin ${updating ? "during blocked preparation" : "while idle"}`, async t => {
  const fixture = installation(t);
  const env = { ...process.env, CODEX_BRIDGE_RUNTIME_CACHE: path.join(fixture.root, "cache"), TEST_ENTRY: fixture.entry,
    TEST_LEDGER: fixture.ledger, CODEX_HOME: path.join(fixture.root, ".codex"),
    CODEX_BRIDGE_RELOAD_POLL_MS: "100", CODEX_BRIDGE_RELOAD_SETTLE_MS: "100" };
  delete env.CODEX_BRIDGE_DESKTOP_TASKS;
  const { command, args } = supervisorCommand(fixture, env);
  const supervisor = spawn(command, args, { env, windowsHide: true });
  const closed = new Promise(resolve => supervisor.once("close", resolve));
  t.after(async () => {
    if (supervisor.exitCode === null && supervisor.signalCode === null) supervisor.kill();
    await closed;
    fixture.cleanup();
  });
  let output = "";
  supervisor.stdout.on("data", data => { output += data; });
  supervisor.stderr.resume();
  supervisor.stdin.write(`${JSON.stringify({jsonrpc:"2.0",id:1,method:"initialize",params:{protocolVersion:"2025-06-18",capabilities:{},clientInfo:{name:"shutdown-test",version:"1"}}})}\n`);
  const deadline = Date.now() + 12000;
  while (!output.includes('"id":1') && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20));
  assert.match(output, /"id":1/);
  const held = updating ? holdPreparation(fixture) : null;
  try {
    if (updating) {
      fixture.update("B");
      let id = 1;
      await eventually(() => {
        supervisor.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: ++id, method: "tools/call",
          params: { name: "codex_bridge_status", arguments: {} } }) + "\n");
        return output;
      }, text => text.includes("Preparing the updated runtime"));
    }
    const started = performance.now();
    supervisor.stdin.end();
    assert.equal(await closed, 0);
    const elapsed = Math.round(performance.now() - started);
    held?.check();
    assert.ok(elapsed < 4000, `The supervisor exited ${elapsed} ms after its client closed stdin`);
  } finally { held?.release(); }
});

for (const entry of ["index.mjs", "claude-bridge.mjs"]) {
  it(`reloads ${entry} for an automatic routing change only after pending work completes`, async t => {
    const fixture = installation(t, entry);
    const api = await connect(t, fixture);
    const before = await api.call();
    assert.equal(before.structuredContent.desktopMode, false);
    await api.call("add", { value: "original-message" });
    await api.call("hold");
    const configuration = path.join(fixture.root, ".codex", "native-relay.json");
    fs.mkdirSync(path.dirname(configuration), { recursive: true });
    fs.writeFileSync(configuration, JSON.stringify({ desktopTasks: true }));
    const deferred = await eventually(api.call, value => value.structuredContent.autoReload.reason?.includes("original reply"), api.stderr);
    assert.equal(deferred.structuredContent.desktopMode, false);
    assert.equal(deferred.structuredContent.autoReload.workerPid, before.structuredContent.autoReload.workerPid);
    assert.equal(deferred.structuredContent.autoReload.pending, true);
    assert.equal(deferred.structuredContent.autoReload.availableRoutingConfiguration, true);
    await api.call("release");
    const after = await eventually(api.call, value => value.structuredContent.desktopMode === true, api.stderr);
    assert.equal(after.structuredContent.autoReload.supervisorPid, before.structuredContent.autoReload.supervisorPid);
    assert.notEqual(after.structuredContent.autoReload.workerPid, before.structuredContent.autoReload.workerPid);
    assert.equal(after.structuredContent.autoReload.revision, before.structuredContent.autoReload.revision);
    assert.equal(after.structuredContent.autoReload.availableRevision, before.structuredContent.autoReload.revision);
    assert.equal(after.structuredContent.autoReload.routingConfiguration, true);
    assert.equal(after.structuredContent.autoReload.pending, false);
    assert.equal(after.structuredContent.autoReload.reloads, 1);
    assert.deepEqual(after.structuredContent.records, ["original-message"]);
    assert.equal(fs.readFileSync(fixture.ledger, "utf8"), "original-message\n");
    fs.writeFileSync(configuration, JSON.stringify({ desktopTasks: false }));
    const downgrade = await eventually(api.call, value => value.structuredContent.autoReload.reason?.includes("downgrade"), api.stderr);
    assert.equal(downgrade.structuredContent.desktopMode, true);
    assert.equal(downgrade.structuredContent.autoReload.workerPid, after.structuredContent.autoReload.workerPid);
    assert.deepEqual(downgrade.structuredContent.records, ["original-message"]);
  });
}

it("keeps an explicit legacy routing override when the automatic relay configuration changes", async t => {
  const fixture = installation(t);
  const api = await connect(t, fixture, { CODEX_BRIDGE_DESKTOP_TASKS: "0" });
  const before = await api.call();
  const configuration = path.join(fixture.root, ".codex", "native-relay.json");
  fs.mkdirSync(path.dirname(configuration), { recursive: true });
  fs.writeFileSync(configuration, JSON.stringify({ desktopTasks: true }));
  await new Promise(resolve => setTimeout(resolve, 700));
  const after = await api.call();
  assert.equal(after.structuredContent.desktopMode, false);
  assert.equal(after.structuredContent.autoReload.workerPid, before.structuredContent.autoReload.workerPid);
  assert.equal(after.structuredContent.autoReload.pending, false);
  assert.equal(after.structuredContent.autoReload.availableRoutingConfiguration, false);
  assert.equal(after.structuredContent.autoReload.reloads, 0);
});

it("does not interrupt active calls and does not replay writes after a worker crash", async t => {
  const fixture = installation(t);
  const api = await connect(t, fixture);
  const slow = api.call("slow", {value:"once"});
  await new Promise(resolve => setTimeout(resolve, 30));
  fixture.update("B");
  assert.equal((await slow).structuredContent.version, "A");
  await eventually(api.call, value => value.structuredContent.version === "B", api.stderr);
  await assert.rejects(api.call("crash", {value:"uncertain"}), /not retried|may be unknown/);
  await assert.rejects(api.call("add", {value:"must-not-send"}), /unknown/);
  assert.equal(fs.readFileSync(fixture.ledger, "utf8"), "once\nuncertain\n");
});

it("asks for a repeat when the worker exits during a call that only reads", async t => {
  const api = await connect(t, installation(t), { CODEX_BRIDGE_RECOVERY_DELAY_MS: "200" });
  await api.client.listTools();
  await assert.rejects(api.call("codex_bridge_status", { exit: true }), (error) => {
    assert.match(error.message, /only reads and sent nothing\. Call it again/);
    assert.doesNotMatch(error.message, /may already have been dispatched/);
    assert.equal(error.data.diagnostic.code, "MCP_WORKER_EXITED");
    assert.equal(error.data.diagnostic.deliveryState, "not_applicable");
    return true;
  });
});

it("recovers a crashed native relay on its original MCP connection without replaying writes", async t => {
  const fixture = installation(t, "native-relay-companion.mjs");
  const api = await connect(t, fixture, { CODEX_BRIDGE_RECOVERY_DELAY_MS: "200" });
  const before = await api.call();
  const status = () => api.call().catch(error => ({ error: error.message }));
  await assert.rejects(api.call("crash", { value: "uncertain" }), (error) => {
    assert.match(error.message, /not retried/);
    assert.equal(error.data.diagnostic.code, "MCP_WORKER_EXITED");
    assert.equal(error.data.diagnostic.deliveryState, "unknown");
    assert.equal(error.data.diagnostic.retrySafe, false);
    return true;
  });
  await assert.rejects(api.call("add", { value: "must-not-send" }), (error) => {
    assert.match(error.message, /recovery is pending.*not sent/);
    assert.equal(error.data.diagnostic.code, "MCP_WORKER_UNAVAILABLE");
    assert.equal(error.data.diagnostic.deliveryState, "not_sent");
    return true;
  });
  const after = await eventually(status, value => value.structuredContent?.autoReload.recoveries === 1, api.stderr);
  assert.equal(after.structuredContent.autoReload.supervisorPid, before.structuredContent.autoReload.supervisorPid);
  assert.notEqual(after.structuredContent.autoReload.workerPid, before.structuredContent.autoReload.workerPid);
  assert.equal(processAlive(before.structuredContent.autoReload.workerPid), false);
  await api.call("add", { value: "new-request" });
  await assert.rejects(api.call("crash", { value: "second-uncertain" }), /not retried/);
  const recovered = await eventually(status, value => value.structuredContent?.autoReload.recoveries === 2, api.stderr);
  assert.equal(recovered.structuredContent.autoReload.recoveryAttempts, 2);
  assert.equal(fs.readFileSync(fixture.ledger, "utf8"), "uncertain\nnew-request\nsecond-uncertain\n");
});

it("bounds repeated native relay activation crashes with exponential backoff", { timeout: 25000 }, async t => {
  const fixture = installation(t, "native-relay-companion.mjs");
  const activations = path.join(fixture.root, "activations.txt");
  const crashActivation = path.join(fixture.root, "crash-activation");
  const api = await connect(t, fixture, {
    CODEX_BRIDGE_RECOVERY_DELAY_MS: "100", TEST_ACTIVATIONS: activations, TEST_CRASH_ACTIVATION: crashActivation,
  });
  fs.writeFileSync(crashActivation, "1");
  await assert.rejects(api.call("crash", { value: "once" }), /not retried/);
  await eventually(async () => api.stderr(), value => value.includes("recovery limit reached"), api.stderr);
  const times = fs.readFileSync(activations, "utf8").trim().split("\n").map(Number);
  assert.equal(times.length, 6);
  for (let index = 2; index < times.length; index++) {
    assert.ok(times[index] - times[index - 1] >= 100 * 2 ** (index - 1), `Missing backoff at attempt ${index}`);
  }
  await assert.rejects(api.call("add", { value: "blocked" }), /recovery failed/);
  await new Promise(resolve => setTimeout(resolve, 350));
  assert.equal(fs.readFileSync(activations, "utf8").trim().split("\n").length, 6);
  assert.equal(fs.readFileSync(fixture.ledger, "utf8"), "once\n");
});

it("does not restart a native relay after its MCP client closes during recovery backoff", async t => {
  const fixture = installation(t, "native-relay-companion.mjs");
  const activations = path.join(fixture.root, "activations.txt");
  const api = await connect(t, fixture, { CODEX_BRIDGE_RECOVERY_DELAY_MS: "1000", TEST_ACTIVATIONS: activations });
  await assert.rejects(api.call("crash", { value: "once" }), /not retried/);
  await api.client.close();
  await new Promise(resolve => setTimeout(resolve, 1200));
  assert.equal(fs.readFileSync(activations, "utf8").trim().split("\n").length, 1);
});

it("rejects a changed native relay catalog before activation when the client cannot be told", async t => {
  const fixture = installation(t, "native-relay-companion.mjs");
  const activations = path.join(fixture.root, "activations.txt");
  const api = await connect(t, fixture, { CODEX_BRIDGE_RECOVERY_DELAY_MS: "300", TEST_ACTIVATIONS: activations, TEST_NO_LIST_CHANGED: "1" });
  await assert.rejects(api.call("crash", { value: "once" }), /not retried/);
  fixture.update("CHANGED_CATALOG");
  await eventually(async () => api.stderr(), value => value.includes("replacement tool catalog requires an explicit client reconnect"), api.stderr);
  assert.equal(fs.readFileSync(activations, "utf8").trim().split("\n").length, 1);
  fixture.update("A");
  const after = await eventually(() => api.call().catch(error => ({ error: error.message })), value => value.structuredContent?.autoReload.recoveries === 1, api.stderr);
  assert.equal(after.structuredContent.autoReload.recoveryAttempts, 2);
  assert.equal(fs.readFileSync(fixture.ledger, "utf8"), "once\n");
});

it("keeps the old worker available when an updated release cannot initialize", async t => {
  const fixture = installation(t);
  const api = await connect(t, fixture);
  await api.call("add", {value:"saved"});
  fs.writeFileSync(path.join(fixture.root,"src",fixture.entry), "this is invalid JavaScript;");
  const failed = await eventually(api.call, value => value.structuredContent.autoReload.reason?.includes("Update deferred"), api.stderr);
  assert.equal(failed.structuredContent.version,"A");
  fixture.update("C");
  const after = await eventually(api.call, value => value.structuredContent.version === "C", api.stderr);
  assert.deepEqual(after.structuredContent.records,["saved"]);
});

it("copies dependencies instead of sharing mutable installed files", t => {
  const fixture = installation(t);
  t.after(()=>fixture.cleanup());
  const file = path.join(fixture.root,"node_modules","dependency.js");
  fs.writeFileSync(file,"original");
  const revision = sourceRevision(fixture.root);
  const snapshot = createReleaseSnapshot(fixture.root,{cache:path.join(fixture.root,"cache"),expectedRevision:revision});
  fs.writeFileSync(file,"changed");
  assert.equal(fs.readFileSync(path.join(snapshot.directory,"node_modules","dependency.js"),"utf8"),"original");
  assert.equal(fs.lstatSync(path.join(snapshot.directory,"node_modules")).isSymbolicLink(),false);
});

function countDependencyReads(action) {
  const { readFileSync, openSync, readSync, closeSync } = fs;
  const descriptors = new Set();
  const dependency = file => typeof file === "string" && file.includes(`${path.sep}node_modules${path.sep}`);
  let count = 0;
  fs.readFileSync = (file, ...args) => {
    if (dependency(file) || descriptors.delete(file)) count++;
    return readFileSync.call(fs, file, ...args);
  };
  fs.openSync = (file, ...args) => {
    const fd = openSync.call(fs, file, ...args);
    if (dependency(file)) descriptors.add(fd);
    return fd;
  };
  fs.readSync = (fd, ...args) => {
    if (descriptors.delete(fd)) count++;
    return readSync.call(fs, fd, ...args);
  };
  fs.closeSync = fd => {
    descriptors.delete(fd);
    return closeSync.call(fs, fd);
  };
  try { return { result: action(), count }; }
  finally { Object.assign(fs, { readFileSync, openSync, readSync, closeSync }); }
}

it("reuses validated dependency digests without rereading unchanged content", t => {
  const fixture = installation(t);
  t.after(() => fixture.cleanup());
  fs.writeFileSync(path.join(fixture.root, "node_modules", "dependency.js"), "original");
  const options = { cache: path.join(fixture.root, "cache") };
  const initial = createReleaseSnapshot(fixture.root, options);
  const repeated = countDependencyReads(() => createReleaseSnapshot(fixture.root, options));
  assert.equal(repeated.result.key, initial.key);
  assert.equal(repeated.count, 0);
});

it("invalidates dependency digests for source edits additions and deletions", t => {
  const fixture = installation(t);
  t.after(() => fixture.cleanup());
  const dependency = path.join(fixture.root, "node_modules", "dependency.js");
  const added = path.join(fixture.root, "node_modules", "added.js");
  const options = { cache: path.join(fixture.root, "cache") };
  fs.writeFileSync(dependency, "original");
  const initial = createReleaseSnapshot(fixture.root, options);
  fs.writeFileSync(dependency, "modified");
  const edited = createReleaseSnapshot(fixture.root, options);
  assert.notEqual(edited.key, initial.key);
  assert.equal(fs.readFileSync(path.join(edited.directory, "node_modules", "dependency.js"), "utf8"), "modified");
  fs.writeFileSync(added, "added");
  const expanded = createReleaseSnapshot(fixture.root, options);
  assert.notEqual(expanded.key, edited.key);
  fs.unlinkSync(added);
  const reduced = createReleaseSnapshot(fixture.root, options);
  assert.equal(reduced.key, edited.key);
  assert.equal(fs.existsSync(path.join(reduced.directory, "node_modules", "added.js")), false);
});

it("rejects cached dependency corruption with unchanged size and restored mtime", async t => {
  const fixture = installation(t);
  t.after(() => fixture.cleanup());
  fs.writeFileSync(path.join(fixture.root, "node_modules", "dependency.js"), "original");
  const options = { cache: path.join(fixture.root, "cache") };
  const initial = createReleaseSnapshot(fixture.root, options);
  const cached = path.join(initial.directory, "node_modules", "dependency.js");
  const fixedTime = 946684800;
  fs.utimesSync(cached, fixedTime, fixedTime);
  createReleaseSnapshot(fixture.root, options);
  const before = fs.statSync(cached, { bigint: true });
  await new Promise(resolve => setTimeout(resolve, 20));
  fs.writeFileSync(cached, "modified");
  fs.utimesSync(cached, fixedTime, fixedTime);
  const after = fs.statSync(cached, { bigint: true });
  assert.equal(after.size, before.size);
  assert.equal(after.mtimeNs, before.mtimeNs);
  assert.notEqual(after.ctimeNs, before.ctimeNs);
  assert.throws(() => createReleaseSnapshot(fixture.root, options), /immutable runtime failed integrity verification/);
});

it("rehashes dependencies when persisted digest metadata is malformed or unsafe", t => {
  const fixture = installation(t);
  t.after(() => fixture.cleanup());
  fs.writeFileSync(path.join(fixture.root, "node_modules", "dependency.js"), "original");
  const options = { cache: path.join(fixture.root, "cache") };
  const initial = createReleaseSnapshot(fixture.root, options);
  for (const malformed of ["json", "path", "hash"]) {
    for (const name of fs.readdirSync(options.cache).filter(name => /^\.digests-.*\.json$/.test(name))) {
      const file = path.join(options.cache, name);
      const metadata = JSON.parse(fs.readFileSync(file, "utf8"));
      if (malformed === "path") metadata.files["../outside.js"] = Object.values(metadata.files)[0];
      if (malformed === "hash") Object.values(metadata.files)[0].hash = [Object.values(metadata.files)[0].hash];
      fs.writeFileSync(file, malformed === "json" ? "{" : JSON.stringify(metadata));
    }
    const repeated = countDependencyReads(() => createReleaseSnapshot(fixture.root, options));
    assert.equal(repeated.result.key, initial.key);
    assert.equal(repeated.count, 2, malformed);
  }
});

it("publishes one runtime and complete digest metadata during concurrent snapshot preparation", { timeout: 15000 }, async t => {
  const fixture = installation(t);
  t.after(() => fixture.cleanup());
  for (let i = 0; i < 64; i++) fs.writeFileSync(path.join(fixture.root, "node_modules", `dependency-${i}.js`), "original");
  const cache = path.join(fixture.root, "cache");
  const script = `import fs from "node:fs"; import path from "node:path";
    import { createReleaseSnapshot } from ${JSON.stringify(new URL("../src/release-snapshot.mjs", import.meta.url).href)};
    ${countDependencyReads.toString()}
    const { result, count } = countDependencyReads(() => createReleaseSnapshot(process.argv[1], {cache:process.argv[2]}));
    process.stdout.write(JSON.stringify({ ...result, count }));`;
  const results = await Promise.allSettled(Array.from({ length: 3 }, () => new Promise((resolve, reject) => {
    execFile(process.execPath, ["--input-type=module", "-e", script, fixture.root, cache], { timeout: 10000, windowsHide: true }, (error, stdout) => {
      if (error) reject(error);
      else resolve(JSON.parse(stdout));
    });
  })));
  for (const result of results) assert.equal(result.status, "fulfilled", result.reason?.message);
  assert.equal(new Set(results.map(result => result.value.key)).size, 1);
  assert.equal(results.filter(result => result.value.copy !== "reused").length, 1);
  assert.deepEqual(results.filter(result => result.value.copy === "reused").map(result => result.value.count), [0, 0]);
  const repeated = countDependencyReads(() => createReleaseSnapshot(fixture.root, { cache }));
  assert.equal(repeated.count, 0);
  assert.equal(fs.readdirSync(cache).some(name => name.endsWith(".tmp") || name.endsWith(".lock") || name.startsWith(".preparing-")), false);
});

it("resumes the original worker if candidate state restoration fails", async t => {
  const fixture = installation(t);
  const api = await connect(t, fixture);
  await api.call("add", {value:"saved"});
  fixture.update("FAIL_RESTORE");
  const failed = await eventually(api.call, value => value.structuredContent.autoReload.reason?.includes("Incompatible saved state"), api.stderr);
  assert.equal(failed.structuredContent.version, "A");
  assert.deepEqual(failed.structuredContent.records, ["saved"]);
  await api.call("add", {value:"after-rollback"});
  fixture.update("B");
  const after = await eventually(api.call, value => value.structuredContent.version === "B", api.stderr);
  assert.deepEqual(after.structuredContent.records, ["saved", "after-rollback"]);
  assert.equal(fs.readFileSync(fixture.ledger, "utf8"), "saved\nafter-rollback\n");
});

it("resolves cache parent aliases before launching an immutable worker", t => {
  const fixture = installation(t);
  t.after(() => fixture.cleanup());
  const parent = path.join(fixture.root, "real-parent");
  const alias = path.join(fixture.root, "parent-alias");
  fs.mkdirSync(parent);
  try { fs.symlinkSync(fs.realpathSync.native(parent), alias, process.platform === "win32" ? "junction" : "dir"); }
  catch (error) { if (["EPERM", "EACCES"].includes(error.code)) return t.skip("Directory links are unavailable"); throw error; }
  const snapshot = createReleaseSnapshot(fixture.root, {cache:path.join(alias,"cache")});
  assert.equal(snapshot.directory, fs.realpathSync.native(snapshot.directory));
  assert.equal(snapshot.directory.startsWith(fs.realpathSync.native(parent) + path.sep), true);
});

const REAL_ENTRIES = [["index.mjs", "codex_bridge_status"], ["claude-bridge.mjs", "claude_bridge_status"], ["native-relay-companion.mjs", "native_relay_status"], ["antigravity-bridge.mjs", "antigravity_bridge_status"], ["antigravity-outbound-bridge.mjs", "agent_bridge_status"]];

async function realWorker(t, entry, { prepare, env = {} } = {}) {
  const fixture = installation(t, entry);
  await copyTestInstallation(repository, fixture.root);
  await prepare?.(fixture);
  const prefix = process.platform === "win32" ? `\\\\.\\pipe\\LOCAL\\codex-native-relay-supervisor-${randomUUID()}` : path.join("/tmp",`supervisor-${randomUUID()}.sock`);
  const sockets = new Set();
  const native = net.createServer(socket => { sockets.add(socket); socket.on("close",()=>sockets.delete(socket)); });
  await new Promise(resolve=>native.listen(prefix,resolve));
  t.after(async()=>{for(const socket of sockets) socket.destroy(); await new Promise(resolve=>native.close(resolve));});
  createReleaseSnapshot(fixture.root,{cache:path.join(fixture.root,"cache")});
  return { fixture, prefix, api: await connect(t,fixture,{
    HOME: fixture.root, USERPROFILE: fixture.root, CODEX_HOME: path.join(fixture.root,".codex"), APPDATA:path.join(fixture.root,"Roaming"),
    LOCALAPPDATA:path.join(fixture.root,"Local"), CODEX_BRIDGE_AUTOSTART:"0", CODEX_BRIDGE_DESKTOP_TASKS:"0",
    CODEX_APP_SERVER_URL:"ws://127.0.0.1:9", CODEX_NATIVE_RELAY_SOCKET:`${prefix}-relay`, CODEX_APP_TOOLS_PIPE_PATH:prefix,
    ANTIGRAVITY_CLI_BIN: path.join(fixture.root, "never-launch.exe"), ...env,
  }) };
}

for (const [entry, statusName] of REAL_ENTRIES) {
  it(`upgrades the real ${entry} without reconnecting its MCP client`, {timeout:180000}, async t => {
    const { fixture, api } = await realWorker(t, entry);
    const before=await api.call(statusName);
    assert.equal(before.structuredContent.autoReload.enabled,true);
    fs.appendFileSync(path.join(fixture.root,"src",entry),"\n");
    const after = await eventually(() => api.call(statusName), value => value.structuredContent?.autoReload?.reloads === 1,
      api.stderr, { preparingWorker: before.structuredContent.autoReload.workerPid, statusName });
    assert.equal(after.structuredContent.autoReload.supervisorPid,before.structuredContent.autoReload.supervisorPid);
    assert.notEqual(after.structuredContent.autoReload.workerPid,before.structuredContent.autoReload.workerPid);
    if (entry.startsWith("antigravity")) assert.equal(after.structuredContent.autoReload.routingConfiguration, null);
    else assert.equal(after.structuredContent.runtime.current,true);
    if (entry === "antigravity-bridge.mjs") {
      assert.equal(after.structuredContent.version, JSON.parse(fs.readFileSync(path.join(repository, "package.json"), "utf8")).version);
      assert.ok(after.structuredContent.desktop);
      assert.equal(after.structuredContent.outbound.statusTool, "agent_bridge_status");
    }
    if (entry === "native-relay-companion.mjs") assert.match(after.content[0].text, /account relay:.*\(protocol 2, listening\)/);
  });
}

it("retains open Antigravity CLI pipes across updates and reads crashed deliveries without replay", { timeout: 180000 }, async t => {
  const threadId = randomUUID();
  const turnId = randomUUID();
  const conversationId = randomUUID();
  const metadata = { "x-codex-turn-metadata": { thread_id: threadId, turn_id: turnId, thread_source: "user", auto_review_enabled: false, node_repl_auto_review_required: false } };
  const { fixture, api } = await realWorker(t, "antigravity-bridge.mjs", {
    env: { ANTIGRAVITY_BRIDGE_CALLER: "codex", TEST_CLI_SESSION_ID: conversationId, CODEX_BRIDGE_RECOVERY_DELAY_MS: "100" },
    prepare(fixture) {
      const directory = path.join(fixture.root, ".codex", "sessions", "2026", "11", "01");
      fs.mkdirSync(directory, { recursive: true });
      const claims = Buffer.from(JSON.stringify({ sub: "fixture-user", "https://api.openai.com/auth": { chatgpt_account_id: "fixture-account" } })).toString("base64url");
      fs.writeFileSync(path.join(fixture.root, ".codex", "auth.json"), JSON.stringify({ auth_mode: "chatgpt", tokens: { account_id: "fixture-account", id_token: `e30.${claims}.c2ln` } }));
      const records = [
        { type: "session_meta", payload: { id: threadId, originator: "Codex Desktop", source: "vscode", cwd: fixture.root } },
        { type: "event_msg", payload: { type: "task_started", turn_id: turnId } },
        { type: "turn_context", payload: { turn_id: turnId, cwd: fixture.root, approval_policy: "never", approvals_reviewer: "user", permission_profile: { type: "disabled" }, sandbox_policy: { type: "danger-full-access" } } },
      ];
      fs.writeFileSync(path.join(directory, `rollout-2026-11-01T00-00-00-${threadId}.jsonl`), records.map(record => JSON.stringify(record)).join("\n") + "\n");
      const entry = path.join(fixture.root, "src", fixture.entry);
      const source = fs.readFileSync(entry, "utf8");
      const expected = 'import { AntigravityCliSession } from "./antigravity-cli.mjs";';
      assert.ok(source.includes(expected));
      fs.writeFileSync(entry, source.replace(expected, `
        class AntigravityCliSession {
          constructor({cwd}) { this.cwd = cwd; this.status = 'new'; }
          read() { return {conversationId:process.env.TEST_CLI_SESSION_ID,cwd:this.cwd,status:this.status}; }
          async start() { this.status = 'idle'; return this.read(); }
          async send() {
            this.status = 'running'; fs.appendFileSync(process.env.TEST_LEDGER, 'sent\\n');
            while (fs.existsSync(path.join(this.cwd, 'hold-cli'))) await new Promise(resolve => setTimeout(resolve, 30));
            this.status = 'idle'; return {status:'SUCCESS',conversationId:process.env.TEST_CLI_SESSION_ID,response:'fixture reply'};
          }
          async close() { this.status = 'closed'; return this.read(); }
        }
      `));
    },
  });
  const request = { requestId: randomUUID(), cwd: fixture.root, prompt: "Fixture only; no real CLI is available" };
  const read = requestId => api.call("read_antigravity_delivery", { surface: "cli", requestId }, metadata);
  const started = await api.call("start_antigravity_cli_session", request, metadata);
  assert.notEqual(started.isError, true, JSON.stringify(started));
  await eventually(() => read(request.requestId), value => JSON.parse(value.content[0].text).status === "completed");
  const before = await api.call();
  fs.appendFileSync(path.join(fixture.root, "src", fixture.entry), "\n");
  const deferred = await eventually(api.call, value => value.structuredContent.autoReload.reason?.includes("cannot migrate"), api.stderr);
  assert.equal(deferred.structuredContent.autoReload.workerPid, before.structuredContent.autoReload.workerPid);
  assert.equal(JSON.parse(deferred.content[0].text).cli.activeSessions, 1);
  await api.call("close_antigravity_cli_session", { conversationId }, metadata);
  await eventually(api.call, value => value.structuredContent.autoReload.reloads === 1,
    api.stderr, { preparingWorker: before.structuredContent.autoReload.workerPid, statusName: "antigravity_bridge_status" });
  assert.equal(JSON.parse((await read(request.requestId)).content[0].text).result.response, "fixture reply");
  await api.call("start_antigravity_cli_session", request, metadata);
  assert.equal(fs.readFileSync(fixture.ledger, "utf8"), "sent\n");
  fs.writeFileSync(path.join(fixture.root, "hold-cli"), "1");
  const uncertain = { ...request, requestId: randomUUID() };
  await api.call("start_antigravity_cli_session", uncertain, metadata);
  await eventually(() => fs.readFileSync(fixture.ledger, "utf8"), value => value === "sent\nsent\n");
  const active = await api.call();
  process.kill(active.structuredContent.autoReload.workerPid, "SIGKILL");
  await eventually(() => api.call().catch(error => ({ error: error.message })), value => value.structuredContent?.autoReload.recoveries === 1, api.stderr);
  const original = await read(uncertain.requestId);
  assert.equal(JSON.parse(original.content[0].text).status, "unknown");
  assert.equal(original.structuredContent.diagnostic.deliveryState, "unknown");
  assert.equal(original.structuredContent.diagnostic.retrySafe, false);
  const repeated = await api.call("start_antigravity_cli_session", uncertain, metadata);
  assert.equal(JSON.parse(repeated.content[0].text).status, "unknown");
  assert.equal(fs.readFileSync(fixture.ledger, "utf8"), "sent\nsent\n");
});

for (const [entry, statusName] of REAL_ENTRIES) {
  it(`exits the real ${entry} worker on its own when its supervisor is killed`, {timeout:180000}, async t => {
    const { prefix, api } = await realWorker(t, entry);
    const status = await api.call(statusName);
    const { supervisorPid, workerPid } = status.structuredContent.autoReload;
    assert.ok(processAlive(workerPid));
    const relaySockets = entry === "native-relay-companion.mjs" && process.platform !== "win32" ? [`${prefix}-relay`, `${prefix}-relay-accounts-v2`] : [];
    for (const socket of relaySockets) assert.equal(fs.existsSync(socket), true, socket);
    process.kill(supervisorPid, "SIGKILL");
    assert.deepEqual(await waitForExit([workerPid], 10000), [], `${entry} worker ${workerPid} outlived its killed supervisor\n${api.stderr()}`);
    for (const socket of relaySockets) assert.equal(fs.existsSync(socket), false, socket);
  });
}

it("reload discards response snapshots without delaying for live cursors", async t => {
  const fixture = installation(t);
  const api = await connect(t, fixture);
  const first = await api.call("snapshot");
  const cursor = first.structuredContent.page.nextCursor;
  assert.ok(cursor);
  assert.equal((await api.call("page", { cursor })).isError, undefined);
  fixture.update("B");
  await eventually(api.call, value => value.structuredContent.version === "B", api.stderr);
  const expired = await api.call("page", { cursor });
  assert.equal(expired.isError, true);
  assert.equal(expired.structuredContent.code, "CURSOR_EXPIRED");
});

it("runs when started through a symlinked installation directory", { skip: process.platform === "win32" && "directory symlinks need privileges on Windows" }, async () => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), "supervisor-alias-"));
  try {
    const alias = path.join(parent, "opt");
    fs.symlinkSync(repository, alias);
    const script = path.join(alias, "src", "mcp-supervisor.mjs");
    const { command, args } = rustRequested ? rustSupervisorCommand({ script, entry: "index.mjs" }) : { command: process.execPath, args: [script, "index.mjs"] };
    const output = await new Promise((resolve, reject) => execFile(command, [...args, "--version"], (error, stdout) => error ? reject(error) : resolve(stdout)));
    assert.equal(output, `${JSON.parse(fs.readFileSync(path.join(repository, "package.json"), "utf8")).version}\n`);
  } finally { fs.rmSync(parent, { recursive: true, force: true }); }
});

it("follows a Homebrew keg switch and survives removal of the old keg", { skip: process.platform === "win32" && "Homebrew kegs are POSIX-only" }, async t => {
  const fixture = installation(t);
  const brew = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "supervisor-brew-")));
  const keg = (version) => path.join(brew, "Cellar", "codex-mcp-bridge", version);
  fs.mkdirSync(path.dirname(keg("1")), { recursive: true });
  fs.cpSync(fixture.root, keg("1"), { recursive: true });
  fs.mkdirSync(path.join(brew, "opt"));
  fs.symlinkSync(path.join("..", "Cellar", "codex-mcp-bridge", "1"), path.join(brew, "opt", "codex-mcp-bridge"));
  fixture.runtimeRoot = keg("1");
  fs.writeFileSync(fixture.launcher, `import {runSupervisor} from ${JSON.stringify(new URL("../src/mcp-supervisor.mjs", import.meta.url).href)}; await runSupervisor("index.mjs", {root:${JSON.stringify(keg("1"))}});`);
  t.after(() => fs.rmSync(brew, { recursive: true, force: true }));
  const api = await connect(t, fixture);
  const before = await api.call();
  assert.equal(before.structuredContent.version, "A");
  fs.cpSync(keg("1"), keg("2"), { recursive: true });
  fs.writeFileSync(path.join(keg("2"), "src", "index.mjs"), workerSource.replace("const VERSION = 'A'", "const VERSION = 'B'"));
  const link = path.join(brew, "opt", "codex-mcp-bridge");
  fs.symlinkSync(path.join("..", "Cellar", "codex-mcp-bridge", "2"), `${link}.next`);
  fs.renameSync(`${link}.next`, link);
  fs.rmSync(keg("1"), { recursive: true, force: true });
  const after = await eventually(api.call, value => value.structuredContent.version === "B", api.stderr);
  assert.equal(after.structuredContent.autoReload.supervisorPid, before.structuredContent.autoReload.supervisorPid);
  assert.equal(after.structuredContent.autoReload.reloads, 1);
});

it("keeps forking workers after Homebrew replaces its Node.js keg", { skip: process.platform === "win32" && "Homebrew kegs are POSIX-only", timeout: 60000 }, async t => {
  const fixture = installation(t);
  const brew = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "supervisor-node-keg-")));
  t.after(() => fs.rmSync(brew, { recursive: true, force: true }));
  const nodeKeg = (version) => path.join(brew, "Cellar", "node", version);
  for (const version of ["1", "2"]) {
    fs.mkdirSync(path.join(nodeKeg(version), "bin"), { recursive: true });
    fs.copyFileSync(fs.realpathSync.native(process.execPath), path.join(nodeKeg(version), "bin", "node"), fs.constants.COPYFILE_FICLONE);
    fs.chmodSync(path.join(nodeKeg(version), "bin", "node"), 0o755);
  }
  fs.mkdirSync(path.join(brew, "opt"));
  const alias = path.join(brew, "opt", "node");
  fs.symlinkSync(path.join("..", "Cellar", "node", "1"), alias);
  const api = await connect(t, { ...fixture, node: path.join(alias, "bin", "node") });
  const before = await api.call();
  fs.symlinkSync(path.join("..", "Cellar", "node", "2"), `${alias}.next`);
  fs.renameSync(`${alias}.next`, alias);
  fs.rmSync(nodeKeg("1"), { recursive: true, force: true });
  fixture.update("B");
  const after = await eventually(api.call, value => value.structuredContent.version === "B", api.stderr);
  assert.equal(after.structuredContent.autoReload.supervisorPid, before.structuredContent.autoReload.supervisorPid);
  assert.equal(after.structuredContent.autoReload.reloads, 1);
});

it("a supervisor started from an older installation moves its worker to the recorded newer one", async t => {
  const fixture = installation(t);
  const identity = version => JSON.stringify({ type: "module", name: "@minhspark/codex-mcp-bridge", version });
  fs.writeFileSync(path.join(fixture.root, "package.json"), identity("2.2.0"));
  fs.writeFileSync(path.join(fixture.root, "src", "mcp-supervisor.mjs"), "");
  fixture.followInstall = true;
  fs.writeFileSync(fixture.launcher, fs.readFileSync(fixture.launcher, "utf8").replace("{root:", "{followInstall:true,root:"));
  const newer = path.join(fixture.root, "newer install");
  fs.cpSync(path.join(fixture.root, "src"), path.join(newer, "src"), { recursive: true });
  fs.mkdirSync(path.join(newer, "node_modules"));
  fs.writeFileSync(path.join(newer, "package.json"), identity("2.3.0"));
  fs.writeFileSync(path.join(newer, "src", fixture.entry), workerSource.replace("const VERSION = 'A'", "const VERSION = 'B'"));
  const api = await connect(t, fixture);
  assert.equal((await api.call()).structuredContent.version, "A");
  const codexHome = path.join(fixture.root, ".codex");
  fs.mkdirSync(codexHome, { recursive: true });
  fs.writeFileSync(path.join(codexHome, "bridge-current-install.json"), JSON.stringify({ schemaVersion: 1, packageRoot: newer, version: "2.3.0" }));
  const moved = await eventually(api.call, value => value.structuredContent.version === "B", api.stderr);
  assert.equal(moved.structuredContent.autoReload.state, "current");
  fs.writeFileSync(path.join(fixture.root, "package.json"), identity("2.4.0"));
  fixture.update("C");
  await eventually(api.call, value => value.structuredContent.version === "C", api.stderr);
});

for (const partial of [false, true]) it(`reloads and recovers a managed worker after the original package is ${partial ? "partially " : ""}removed`, async t => {
  const fixture = installation(t, "antigravity-bridge.mjs");
  const install = (version, label) => {
    const root = path.join(fixture.root, label, "node_modules", "@minhspark", "codex-mcp-bridge");
    fs.mkdirSync(path.join(root, "src"), { recursive: true });
    fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ type: "module", name: "@minhspark/codex-mcp-bridge", version }));
    fs.copyFileSync(path.join(repository, "src", "reload-control.mjs"), path.join(root, "src", "reload-control.mjs"));
    fs.writeFileSync(path.join(root, "src", fixture.entry), workerSource.replace("const VERSION = 'A'", `const VERSION = '${label}'`));
    fs.writeFileSync(path.join(root, "src", "mcp-supervisor.mjs"), "");
    fs.writeFileSync(path.join(root, "src", "supervisor-prepare.mjs"), `import ${JSON.stringify(new URL("../src/supervisor-prepare.mjs", import.meta.url).href)};`);
    return root;
  };
  fixture.runtimeRoot = install("2.2.0", "A");
  fixture.script = path.join(fixture.runtimeRoot, "src", "mcp-supervisor.mjs");
  if (!rustRequested) {
    for (const file of fs.readdirSync(path.join(repository, "src"))) {
      if (file.endsWith(".mjs") && file !== fixture.entry) fs.copyFileSync(path.join(repository, "src", file), path.join(fixture.runtimeRoot, "src", file));
    }
    fs.writeFileSync(fixture.launcher, `import { runSupervisor } from ${JSON.stringify(pathToFileURL(fixture.script).href)}; await runSupervisor(${JSON.stringify(fixture.entry)});`);
  }
  const newer = install("2.3.0", "B");
  const api = await connect(t, fixture, { CODEX_BRIDGE_RECOVERY_DELAY_MS: "200" });
  const before = await api.call();
  assert.equal(before.structuredContent.version, "A");
  const marker = path.join(fixture.root, ".codex", "bridge-current-install.json");
  fs.mkdirSync(path.dirname(marker), { recursive: true });
  if (partial) fs.unlinkSync(path.join(fixture.runtimeRoot, "src", rustRequested ? "supervisor-prepare.mjs" : "file-lock.mjs"));
  else fs.rmSync(fixture.runtimeRoot, { recursive: true, force: true });
  fs.writeFileSync(marker, JSON.stringify({ schemaVersion: 1, packageRoot: newer, version: "2.3.0" }));
  const moved = await eventually(api.call, value => value.structuredContent.version === "B", api.stderr);
  assert.equal(moved.structuredContent.autoReload.supervisorPid, before.structuredContent.autoReload.supervisorPid);
  assert.equal(moved.structuredContent.autoReload.reloads, 1);
  await assert.rejects(api.call("crash", { value: "uncertain" }), /not retried/);
  const recovered = await eventually(() => api.call().catch(() => null), value => value?.structuredContent?.autoReload?.recoveries === 1, api.stderr);
  assert.equal(recovered.structuredContent.version, "B");
  assert.equal(recovered.structuredContent.autoReload.supervisorPid, before.structuredContent.autoReload.supervisorPid);
  assert.equal(fs.readFileSync(fixture.ledger, "utf8"), "uncertain\n");
});

async function primeHandshake(t, fixture, extraEnv = {}) {
  const first = await connect(t, fixture, extraEnv);
  await first.client.listTools();
  await first.call();
  await first.client.close();
  await first.reaper.reap();
}

it("answers a reconnecting client from its saved handshake while a slow worker starts", { timeout: 120000 }, async t => {
  const fixture = installation(t);
  await primeHandshake(t, fixture);
  const marker = path.join(fixture.root, "worker-initialized");
  const api = await connect(t, fixture, { TEST_INITIALIZE_DELAY: "5000", TEST_INITIALIZED_MARKER: marker });
  const listed = await api.client.listTools();
  assert.equal(fs.existsSync(marker), false, `the handshake and tool list waited for the worker\n${api.stderr()}`);
  assert.deepEqual(listed.tools.map(tool => tool.name), ["codex_bridge_status"]);
  const result = await api.call("add", { value: "after-early-handshake" });
  assert.equal(result.structuredContent.version, "A");
  assert.deepEqual(result.structuredContent.records, ["after-early-handshake"]);
  assert.equal(result.structuredContent.autoReload === undefined, true);
  const status = await api.call();
  assert.equal(status.structuredContent.autoReload.state, "current");
  assert.equal(status.structuredContent.autoReload.clientToolList.state, "current");
  assert.equal(fs.readFileSync(fixture.ledger, "utf8"), "after-early-handshake\n");
});

it("tells the client when the started worker's tools differ from the saved handshake", { timeout: 120000 }, async t => {
  const fixture = installation(t);
  await primeHandshake(t, fixture);
  fixture.update("CHANGED_CATALOG");
  const api = await connect(t, fixture, { TEST_INITIALIZE_DELAY: "600" });
  const changed = new Promise(resolve => api.client.setNotificationHandler(ToolListChangedNotificationSchema, resolve));
  assert.equal((await api.client.listTools()).tools[0].description, "Read test worker");
  await changed;
  assert.equal((await api.client.listTools()).tools[0].description, "Changed tools");
  assert.equal((await api.call()).structuredContent.version, "CHANGED_CATALOG");
});

it("leaves the handshake to the worker when the saved handshake is switched off", { timeout: 120000 }, async t => {
  const fixture = installation(t);
  await primeHandshake(t, fixture, { CODEX_BRIDGE_EARLY_HANDSHAKE: "0" });
  const marker = path.join(fixture.root, "worker-initialized");
  const api = await connect(t, fixture, { TEST_INITIALIZE_DELAY: "600", TEST_INITIALIZED_MARKER: marker, CODEX_BRIDGE_EARLY_HANDSHAKE: "0" });
  assert.equal(fs.existsSync(marker), true, "the worker answered the handshake itself");
  assert.doesNotMatch(api.stderr(), /saved copy/);
  assert.equal((await api.call()).structuredContent.version, "A");
});

it("prepares a runtime off the main thread with the same result and a held lease", async t => {
  const fixture = installation(t);
  t.after(() => fixture.cleanup());
  const cache = path.join(fixture.root, "cache");
  let ticks = 0;
  const ticker = setInterval(() => { ticks++; }, 1);
  const prepared = await prepareReleaseSnapshot(fixture.root, { cache, lease: true });
  clearInterval(ticker);
  t.after(() => prepared.lease.release());
  const direct = createReleaseSnapshot(fixture.root, { cache });
  assert.equal(prepared.directory, direct.directory);
  assert.equal(prepared.revision, direct.revision);
  assert.equal(prepared.key, direct.key);
  assert.equal(direct.copy, "reused");
  assert.ok(fs.existsSync(prepared.lease.file));
  assert.ok(ticks > 0, "the main thread kept running during preparation");
  await assert.rejects(prepareReleaseSnapshot(path.join(fixture.root, "missing"), { cache }), /ENOENT/);
});
