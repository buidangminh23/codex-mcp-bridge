import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { promisify } from "node:util";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { Readable } from "node:stream";
import { createFleetHostClient, describeCodeProcess, fleetSshArgs, handleFleetHostRequest, listFleetActivity, listFleetProcesses, listFleetWindows, runFleetHost } from "../src/fleet-host.mjs";
import { listFleetSessions } from "../src/fleet-sessions.mjs";
import { checkoutState } from "../src/checkout-state.mjs";

const cwd = path.resolve(os.tmpdir(), "fleet project");
const revision = "d".repeat(40);
const repository = "example.com/team/project";
const local = { id: "workstation", cwd };
const remote = { id: "portable", cwd, platform: "darwin", sshHost: "portable" };
const job = { id: randomUUID(), agent: "codex", prompt: "Summarize changes." };
const authorize = value => { assert.equal(value, cwd); return cwd; };
const identity = () => repository;

function fixture(overrides = {}) {
  const calls = [];
  const relay = async (method, params) => {
    calls.push([method, params]);
    if (method === "status") return { accepting: true, workers: [
      { agent: "codex", ready: true, canAcceptWork: true }, { agent: "claude", ready: false, canAcceptWork: false },
    ] };
    return { requestId: params.requestId, agent: "codex", status: method === "send" ? "queued" : "completed" };
  };
  const options = { authorize, identity, env: {}, relay, checkout: async () => ({ clean: true, revision }), ...overrides };
  const client = createFleetHostClient({ cwd, hosts: [local, remote], authorize, identity, env: {},
    localCall: (input, context) => handleFleetHostRequest(input, { ...options, ...context }),
    remoteCall: (_host, input) => handleFleetHostRequest(input, options) });
  return { client, calls };
}

test("local and SSH transports resolve the enrolled destination and use the same relay UUID on send/read", async () => {
  for (const selected of [local, remote]) {
    const { client, calls } = fixture();
    const probe = await client.probe(selected);
    assert.ok(probe.freeBytes >= 0 && probe.totalBytes >= probe.freeBytes);
    assert.deepEqual(probe.agents, ["codex"]);
    assert.equal(probe.revision, revision);
    const sent = await client.send({ ...selected, cwd: "ignored", sshHost: "ignored" }, { ...job, expectedRevision: revision });
    assert.equal(sent.status, "queued");
    assert.equal((await client.read(selected, job)).status, "completed");
    assert.deepEqual(calls, [["status", undefined], ["send", { cwd, agent: job.agent, prompt: job.prompt, requestId: job.id, expectedRevision: revision }],
      ["read", { requestId: job.id }]]);
  }
});

test("the checkpoint probe reports one Git snapshot and includes untracked files", async t => {
  const project = await mkdtemp(path.join(os.tmpdir(), "fleet-checkout-"));
  t.after(() => rm(project, { force: true, recursive: true }));
  const git = (...args) => promisify(execFile)("git", args, { cwd: project, windowsHide: true });
  await git("init", "-q");
  assert.deepEqual(await checkoutState(project), { clean: null, revision: null });
  await git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.com", "commit", "--allow-empty", "--no-gpg-sign", "-qm", "Initial");
  const head = (await git("rev-parse", "HEAD")).stdout.trim();
  assert.deepEqual(await checkoutState(project), { clean: true, revision: head });
  await writeFile(path.join(project, "new-file.txt"), "work");
  assert.deepEqual(await checkoutState(project), { clean: false, revision: head });
});

test("probe offers an Antigravity worker that can accept work before runtime authentication", async () => {
  const relay = async method => {
    assert.equal(method, "status");
    return { accepting: true, workers: [
      { agent: "codex", ready: true, canAcceptWork: true },
      { agent: "antigravity", ready: false, canAcceptWork: true, readiness: "ANTIGRAVITY_AUTH_UNVERIFIED" },
      { agent: "claude", ready: false, canAcceptWork: false },
    ] };
  };
  const probe = await handleFleetHostRequest({ version: 1, nonce: randomUUID(), action: "probe", cwd, repository }, { authorize, identity, env: {}, relay,
    checkout: async () => ({ clean: true, revision }) });
  assert.deepEqual(probe.agents, ["codex", "antigravity"]);
});

test("receiver blocks a changed mapping, stale clean revision, unexpected receipts and scoped worker identities", async () => {
  for (const [options, code] of [
    [{ identity: () => "example.com/other" }, "FLEET_REPOSITORY_MISMATCH"],
    [{ checkout: () => ({ revision, clean: false }) }, "FLEET_CHECKOUT_CHANGED"],
    [{ checkout: () => ({ revision: "a".repeat(40), clean: true }) }, "FLEET_CHECKOUT_CHANGED"],
    [{ env: { AGENT_RELAY_WORKER_ID: randomUUID() } }, "FLEET_OPERATOR_REQUIRED"],
  ]) {
    const { client, calls } = fixture(options);
    await assert.rejects(client.send(remote, { ...job, expectedRevision: revision }), { code, deliveryState: "not_sent" });
    assert.deepEqual(calls, []);
  }
  const { client } = fixture({ relay: () => ({ requestId: randomUUID(), agent: job.agent, status: "running" }) });
  await assert.rejects(client.send(remote, job), { code: "FLEET_RECEIPT_MISMATCH", deliveryState: "unknown" });
  await assert.rejects(client.probe({ id: "unknown" }), { code: "FLEET_HOST_INVALID" });
});

test("sender cannot delegate across machines with a disabled local project grant or scoped worker credential", async () => {
  const unexpected = () => assert.fail("Remote transport should not have run");
  const blocked = createFleetHostClient({ cwd, hosts: [remote], env: {}, authorize: () => { throw new Error("revoked"); }, remoteCall: unexpected });
  await assert.rejects(blocked.send(remote, job), /revoked/);
  const scoped = createFleetHostClient({ cwd, hosts: [remote], env: { AGENT_RELAY_TOKEN: "scoped" }, remoteCall: unexpected });
  await assert.rejects(scoped.send(remote, job), { code: "FLEET_OPERATOR_REQUIRED" });
});

test("fleet SSH accepts configured aliases and platform commands with payload carried exclusively on stdin", () => {
  for (const [platform, expected] of [["win32", /worker-relay\.cmd fleet-host/], ["darwin", /zsh -lc/], ["linux", /sh -lc/]]) {
    const args = fleetSshArgs({ ...remote, platform });
    assert.match(args.at(-1), expected);
    assert.deepEqual(args.slice(-3, -1), ["--", remote.sshHost]);
    assert.ok(args.includes("StrictHostKeyChecking=yes") && args.includes("ForwardAgent=no"));
    assert.ok(args.every(arg => !arg.includes(cwd) && !arg.includes(job.prompt)));
  }
  assert.throws(() => fleetSshArgs({ ...remote, sshHost: "-invalid" }), { code: "FLEET_HOST_INVALID" });
});

test("internal CLI validates bounded JSON frames and reports a correlated validation error", async () => {
  const nonce = randomUUID();
  const result = await runFleetHost(Readable.from([JSON.stringify({ version: 1, action: "unrecognized", nonce })]));
  assert.equal(result.nonce, nonce);
  assert.equal(result.error.code, "FLEET_REQUEST_INVALID");
  const oversized = await runFleetHost(Readable.from([Buffer.alloc(1024 * 1024 + 1)]));
  assert.equal(oversized.error.code, "FLEET_REQUEST_TOO_LARGE");
});

test("window inventory runs on demand for the enrolled host without queueing a worker", async () => {
  const inventory = { windows: [{ app: "Editor", title: "Project" }] };
  let enumerations = 0;
  const { client, calls } = fixture({ windows: () => { enumerations++; return inventory; } });
  await client.probe(remote);
  assert.equal(enumerations, 0);
  assert.deepEqual(await client.windows(remote), inventory);
  assert.deepEqual(await client.windows(local), inventory);
  assert.equal(enumerations, 2);
  assert.deepEqual(calls, [["status", undefined]]);
});

test("AI session inventory excludes dormant, foreign and duplicate sessions and identifies partial discovery", async () => {
  const project = process.cwd();
  const codexId = randomUUID(), claudeId = randomUUID(), waitingId = randomUUID();
  const row = { kind: "codex", hostId: "local", cwd: project, status: "active", title: "Active task", id: codexId };
  const inventory = await listFleetSessions(project, {
    codex: () => ({ rows: [row, row, { ...row, id: randomUUID(), hostId: "remote" },
      { ...row, id: randomUUID(), cwd: os.tmpdir() }, { ...row, id: randomUUID(), status: "notLoaded" },
      { ...row, id: waitingId, status: { type: "active", activeFlags: ["waitingOnApproval"] } }], note: "Recent snapshot only." }),
    claude: () => ({ rows: [{ id: claudeId, cwd: project, title: "Claude task" }] }),
    antigravity: () => { throw new Error("Private diagnostic, never expose"); },
  });
  assert.deepEqual(inventory.sessions, [
    { id: codexId, agent: "codex", title: "Active task", status: "running" },
    { id: waitingId, agent: "codex", title: "Active task", status: "waiting" },
    { id: claudeId, agent: "claude", title: "Claude task", status: "connected" },
  ]);
  assert.match(inventory.note, /Antigravity/);
  assert.match(inventory.note, /Recent snapshot/);
  assert.doesNotMatch(inventory.note, /Private diagnostic/);

  const olderProjectConvId = randomUUID();
  let antigravityArgs = "not-called";
  const manyOtherRows = Array.from({ length: 120 }, () => ({ conversationId: randomUUID(), cwd: os.tmpdir(), title: "Other", status: "CASCADE_RUN_STATUS_RUNNING" }));
  const deepInventory = await listFleetSessions(project, {
    codex: () => ({ rows: [] }),
    claude: () => ({ rows: [] }),
    antigravity: (args) => {
      antigravityArgs = args;
      return [...manyOtherRows, { conversationId: olderProjectConvId, cwd: project, title: "Older project task", status: "CASCADE_RUN_STATUS_RUNNING" }];
    },
  });
  assert.equal(antigravityArgs, undefined);
  assert.deepEqual(deepInventory.sessions, [{ id: olderProjectConvId, agent: "antigravity", title: "Older project task", status: "running", targetable: false }]);
});

test("AI session inventory lists idle Antigravity rows, matches workspacePaths, caps idle history, and tracks agy CLI", async () => {
  const project = process.cwd();
  const multiRootId = randomUUID();
  const missingProjectId = randomUUID();
  const runningId = randomUUID();
  const idleRows = Array.from({ length: 29 }, (_, index) => ({
    conversationId: randomUUID(), cwd: project, projectId: "proj-1", surface: "desktop", title: `Idle ${index}`, status: "CASCADE_RUN_STATUS_IDLE",
  }));
  const inventory = await listFleetSessions(project, {
    codex: () => ({ rows: [] }),
    claude: () => ({ rows: [] }),
    antigravity: () => [
      { conversationId: multiRootId, cwd: os.tmpdir(), workspacePaths: [os.tmpdir(), project], projectId: "proj-1", surface: "desktop", title: "Multi-root idle", status: "CASCADE_RUN_STATUS_IDLE" },
      { conversationId: missingProjectId, cwd: project, surface: "desktop", title: "No projectId idle", status: "CASCADE_RUN_STATUS_IDLE" },
      ...idleRows,
      { conversationId: runningId, cwd: project, projectId: "proj-1", surface: "desktop", title: "Active Antigravity", status: "CASCADE_RUN_STATUS_RUNNING" },
    ],
  });
  assert.equal(inventory.sessions[0].id, runningId);
  assert.equal(inventory.sessions[0].status, "running");
  assert.equal(inventory.sessions[0].targetable, undefined);
  const idle = inventory.sessions.filter(row => row.status === "idle");
  assert.equal(idle.length, 20);
  assert.equal(idle[0].id, multiRootId);
  assert.equal(idle[0].targetable, false);
  assert.equal(idle[1].id, missingProjectId);
  assert.equal(idle[1].targetable, false);
  assert.equal(idle[2].targetable, undefined);
  assert.match(inventory.note ?? "", /Đã ẩn 11 phiên Antigravity Desktop đang rảnh \(giới hạn 20\)\./);
  assert.deepEqual(describeCodeProcess("agy", "agy.exe chat --prompt test"), { category: "agent", agent: "antigravity", label: "Antigravity CLI" });

  const cliIdleRows = Array.from({ length: 25 }, (_, index) => ({
    conversationId: randomUUID(), cwd: project, projectId: "proj-1", title: `CLI Idle ${index}`, status: "CASCADE_RUN_STATUS_IDLE", surface: "cli",
  }));
  const separated = await listFleetSessions(project, {
    codex: () => ({ rows: [] }),
    claude: () => ({ rows: [] }),
    antigravity: () => [
      ...idleRows,
      ...cliIdleRows,
    ],
  });
  assert.equal(separated.sessions.filter(row => row.status === "idle").length, 40);
  const cliReturned = separated.sessions.filter(row => row.title.startsWith("CLI Idle"));
  assert.equal(cliReturned.length, 20);
  assert.equal(cliReturned.every(row => row.targetable === false), true);
  assert.match(separated.note ?? "", /Đã ẩn 9 phiên Antigravity Desktop đang rảnh \(giới hạn 20\)\./);
  assert.match(separated.note ?? "", /Đã ẩn 5 phiên Antigravity CLI đang rảnh \(giới hạn 20\)\./);
});

test("AI session inventory uses the mapped project on each host and rechecks permission before returning", async () => {
  const inventory = { sessions: [{ id: randomUUID(), agent: "codex", title: "Inspect project", status: "running" }] };
  const { client, calls } = fixture({ sessions: async project => { assert.equal(project, cwd); return inventory; } });
  for (const host of [local, remote]) assert.deepEqual(await client.sessions(host), inventory);
  assert.deepEqual(calls, []);
  let allowed = true;
  const changed = fixture({ sessions: async () => { allowed = false; return inventory; },
    authorize: project => { if (!allowed) throw new Error("revoked"); return project; } });
  await assert.rejects(changed.client.sessions(remote), /revoked/);
  const mismatch = fixture({ identity: () => "other/project", sessions: () => assert.fail() });
  await assert.rejects(mismatch.client.sessions(remote), { code: "FLEET_REPOSITORY_MISMATCH" });
});

test("Linux window inventory parses wmctrl and reports compositor/session limits", async () => {
  const env = { DISPLAY: ":0", XDG_SESSION_TYPE: "wayland" };
  const result = await listFleetWindows({ platform: "linux", env, run: async (bin, args) => {
    assert.equal(bin, "wmctrl"); assert.deepEqual(args, ["-l", "-x"]);
    return { stdout: "0x03aa  -1 editor.Editor devbox Project title\n" };
  } });
  assert.deepEqual(result.windows, [{ app: "editor.Editor", title: "Project title" }]);
  assert.match(result.note, /XWayland/);
  const headless = await listFleetWindows({ platform: "linux", env: {}, run: () => assert.fail() });
  assert.deepEqual(headless.windows, []);
  assert.match(headless.note, /DISPLAY/);
});

test("Windows inventory uses system PowerShell independently of the caller environment", async () => {
  const env = { SystemRoot: "D:\\caller", PSModulePath: "D:\\caller\\Modules" };
  const root = process.platform === "win32" ? process.env.SystemRoot : "C:\\Windows";
  const expected = path.win32.join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  for (const inspect of [listFleetWindows, listFleetProcesses]) {
    const calls = [];
    await inspect({ platform: "win32", env, run: async (...args) => {
      calls.push(args);
      return { stdout: "[]" };
    } });
    assert.equal(calls.length, 1);
    const [[executable, args, options]] = calls;
    assert.equal(executable.toLowerCase(), expected.toLowerCase());
    assert.ok(args.includes("-NoProfile"));
    assert.equal(options.env, undefined);
  }
});

test("desktop window inventory handles lack of titles or an interactive session", async () => {
  const mac = await listFleetWindows({ platform: "darwin", run: async () => ({ stdout: '[{"app":"Editor","title":""}]' }) });
  assert.deepEqual(mac.windows, [{ app: "Editor", title: "" }]);
  assert.match(mac.note, /macOS/);
  const win = await listFleetWindows({ platform: "win32", run: async () => ({ stdout: "[]" }) });
  assert.deepEqual(win.windows, []);
  assert.match(win.note, /Windows/);
});

test("process inventory keeps only agent, CI, dev-server and hidden code runs without leaking arguments", async () => {
  assert.equal(describeCodeProcess("explorer", "C:\\Windows\\explorer.exe"), null);
  assert.equal(describeCodeProcess("MsMpEng", ""), null);
  assert.equal(describeCodeProcess("Claude", String.raw`"C:\Program Files\WindowsApps\Claude_1.2.3.0_x64__pzs8sxrjxfjjc\app\Claude.exe"`), null);
  assert.equal(describeCodeProcess("Claude", "/Applications/Claude.app/Contents/MacOS/Claude"), null);
  assert.equal(describeCodeProcess("Claude", "/Users/<user>/Applications/Claude Two.app/Contents/MacOS/Claude --user-data-dir=/Users/<user>/Library/Application Support/Claude-Two"), null);
  for (const cli of ["/Users/<user>/Library/Application Support/Claude/claude-code/2.1.0/claude.app/Contents/MacOS/claude --resume", String.raw`C:\Users\fixture\.local\bin\claude.exe`]) {
    assert.equal(describeCodeProcess("claude", cli)?.agent, "claude");
  }
  assert.equal(describeCodeProcess("Antigravity", "Antigravity.exe --type=renderer"), null);
  assert.equal(describeCodeProcess("pwsh", "pwsh.exe -Command \"echo secret_token=abc\""), null);
  const ci = describeCodeProcess("node", "node --test --token=supersecret test/app.test.mjs");
  assert.equal(ci.category, "ci");
  assert.doesNotMatch(ci.label, /supersecret/);
  for (const [name, command, label] of [
    ["npm", "npm --prefix /work/acme-client run build", "npm run build"],
    ["kubectl", "kubectl --namespace internalteam get pods", "kubectl get"],
    ["gh", "gh --repo internal-repository workflow list", "gh workflow"],
    ["node", "node -e internalvalue", "node script"],
    ["node", "node /work/internalteam.js", "node script"],
    ["node", "node /work/mcp-server-internalteam/index.js", "MCP Server"],
    ["mcp-supervisor", "/work/fixture/.codex-bridge/supervisors/linux-x64/hash/mcp-supervisor /pkg/src/mcp-supervisor.mjs index.mjs /bin/node", "MCP Bridge Supervisor"],
    ["mcp-supervisor.exe", "mcp-supervisor.exe C:/pkg/src/mcp-supervisor.mjs claude-bridge.mjs C:/bin/node.exe", "MCP Bridge Supervisor"],
    ["pwsh", "pwsh -File internalteam.ps1", "pwsh script"],
  ]) assert.equal(describeCodeProcess(name, command)?.label, label);

  const mac = await listFleetProcesses({ platform: "darwin", run: async (bin, args) => {
    assert.equal(bin, "/bin/ps");
    assert.deepEqual(args, ["-axww", "-o", "pid=", "-o", "pcpu=", "-o", "rss=", "-o", "etime=", "-o", "state=", "-o", "ucomm=", "-o", "args="]);
    return { stdout: [
      "  42 12.5 512000 01:12:05 R codex /usr/local/bin/codex exec --api-key=secret-value",
      "  55  4.0 120000    05:10 S node /opt/Test Runtime/bin/node --test test/suite.mjs",
      "  77  1.0  50000 10:00:00 S Finder /System/Library/CoreServices/Finder.app/Contents/MacOS/Finder",
      "  99  0.4  65536    20:00 S node /usr/local/bin/node server/hub.ts",
    ].join("\n") };
  } });
  assert.equal(mac.totalProcesses, 3);
  assert.equal(mac.processes[0].category, "agent");
  assert.equal(mac.processes[0].agent, "codex");
  assert.equal(mac.processes[0].uptimeSeconds, 4325);
  assert.doesNotMatch(mac.processes[0].label, /secret/);
  assert.equal(mac.processes[1].category, "ci");
  assert.equal(mac.processes[2].category, "server");
  assert.equal(mac.processes[2].label, "node server/hub.ts");

  const win = await listFleetProcesses({ platform: "win32", run: async () => ({
    stdout: JSON.stringify([
      { pid: 77, name: "codex", memoryBytes: 128000000, cpuSeconds: 4.5, uptimeSeconds: 90, threads: 8, cmd: "codex.exe app-server" },
      { pid: 88, name: "Antigravity", memoryBytes: 256000000, cpuSeconds: 12, uptimeSeconds: 90, threads: 8, cmd: "Antigravity.exe --type=gpu-process" },
    ]),
  }) });
  assert.equal(win.totalProcesses, 1);
  assert.equal(win.processes[0].category, "agent");
  assert.equal(win.processes[0].label, "Codex App Server");
  assert.equal(win.processes[0].uptimeSeconds, 90);
});

test("Linux process inventory verifies both Node main thread names against the executable", { skip: process.platform !== "linux" }, async () => {
  for (const name of ["MainThread", "node-MainThread"]) {
    const inventory = await listFleetProcesses({ run: async () => ({ stdout: [
      `${process.pid} 1.0 50000 00:10 S ${name} /opt/Test Runtime/node /opt/Test Project/server.js`,
      `2147483647 1.0 50000 00:10 S ${name} node server.js`,
    ].join("\n") }) });
    assert.deepEqual(inventory.processes.map(p => [p.pid, p.name, p.label]), [[process.pid, "node", "node server.js"]], name);
  }
});

test("native ps identifies a runtime and script launched from paths containing spaces", { skip: !["linux", "darwin"].includes(process.platform) }, async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "fleet test "));
  const runtime = path.join(directory, "node");
  const script = path.join(directory, "server.js");
  t.after(() => rm(directory, { recursive: true, force: true }));
  await symlink(process.execPath, runtime);
  await writeFile(script, 'process.send("ready"); process.on("disconnect", () => process.exit(0));');
  const child = spawn(runtime, [script], { stdio: ["ignore", "ignore", "ignore", "ipc"] });
  const exited = once(child, "exit");
  t.after(async () => { if (child.connected) child.disconnect(); await exited; });
  await once(child, "message");
  const inventory = await listFleetProcesses({ run: async (bin, args, options) => {
    const { stdout } = await promisify(execFile)(bin, ["-ww", "-p", String(child.pid), ...args.slice(1)], options);
    return { stdout };
  } });
  assert.deepEqual(inventory.processes.map(p => [p.pid, p.name, p.label]), [[child.pid, "node", "node server.js"]]);
});

test("activity snapshots retain more than 50 active workers independently of recent history", async () => {
  const activeRequestIds = Array.from({ length: 55 }, () => randomUUID());
  const activeTasks = activeRequestIds.map((requestId, i) => ({ requestId, agent: "claude", status: i === 0 ? "running" : "queued", prompt: "private" }));
  const calls = [];
  const snapshot = async tasks => listFleetActivity({
    relay: async method => {
      calls.push(method);
      if (method === "status") return { active: 1, queued: 54, activeRequestIds, activeTasks: tasks };
      return { tasks: [{ requestId: [randomUUID()], agent: "codex", status: "running" },
        ...Array.from({ length: 50 }, () => ({ requestId: randomUUID(), agent: "codex", status: "completed" }))] };
    },
    processes: async () => ({ processes: [] }),
  });
  const view = await snapshot(activeTasks);
  assert.deepEqual(calls, ["status", "list"]);
  assert.equal(view.tasks.length, 50);
  assert.equal(view.tasks.every(item => typeof item.requestId === "string"), true);
  assert.deepEqual(view.relay.activeTasks.map(task => task.requestId), activeRequestIds);
  assert.equal(view.relay.activeTasks.some(task => "prompt" in task), false);
  const mismatch = await snapshot(activeTasks.with(0, { ...activeTasks[0], requestId: randomUUID() }));
  assert.equal(mismatch.relay.activeTasks, undefined);
  assert.deepEqual(mismatch.relay.activeRequestIds, activeRequestIds);
});

test("activity inventory reads background relay status, tasks and running processes with permission recheck", async () => {
  const taskId = randomUUID();
  const sample = await listFleetActivity({
    relay: async (method, params) => {
      assert.deepEqual(params, method === "status" ? { summary: true, includeActiveTasks: true } : { summary: true });
      return method === "status"
      ? { pid: 500, version: "2.5.1", accepting: true, active: 1, queued: 0, activeRequestIds: [taskId], workers: [{ agent: "codex", ready: true, canAcceptWork: true, readiness: "ready", version: "0.167" }] }
      : { tasks: [{ requestId: taskId, agent: "codex", status: "running", deliveryState: "sent", source: { kind: "local-client" }, output: "Working", createdAt: "2026-11-20T00:00:00Z", updatedAt: "2026-11-20T00:00:05Z" }] };
    },
    processes: async () => ({ totalProcesses: 1, processes: [{ pid: 500, name: "node", label: "Worker Relay Daemon", agent: null, memoryBytes: 50000000, cpuPercent: null, cpuSeconds: 2.1, uptimeSeconds: 120, threads: 10, state: "running", category: "agent", background: true }] }),
  });
  assert.equal(sample.relay.online, true);
  assert.deepEqual(sample.relay.activeRequestIds, [taskId]);
  assert.equal(sample.tasks.length, 1);
  assert.equal(sample.tasks[0].requestId, taskId);
  assert.equal(sample.processes[0].role, "worker-relay");
  assert.equal(sample.processes[0].category, "agent");
  const partial = await listFleetActivity({
    relay: async method => {
      if (method === "status") return { active: 2, activeRequestIds: [taskId, taskId] };
      throw new Error("list is unavailable");
    },
    processes: async () => ({ processes: [] }),
  });
  assert.equal(partial.relay.active, 2);
  assert.equal(partial.relay.activeRequestIds, undefined);
  assert.match(partial.note, /danh sách tác vụ/);

  const { client } = fixture({ activity: async () => sample });
  for (const host of [local, remote]) assert.equal((await client.activity(host)).tasks[0].requestId, taskId);
  let allowed = true;
  const revoked = fixture({ activity: async () => { allowed = false; return sample; },
    authorize: project => { if (!allowed) throw new Error("revoked"); return project; } });
  await assert.rejects(revoked.client.activity(remote), /revoked/);
  const mismatch = fixture({ identity: () => "other/project", activity: () => assert.fail() });
  await assert.rejects(mismatch.client.activity(remote), { code: "FLEET_REPOSITORY_MISMATCH" });
});
