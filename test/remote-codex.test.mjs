import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { handleRemoteRequest, validateRemoteRequest, remoteSshArguments, exchangeRemoteRequest, readRemoteProfile, repositoryIdentity, forwardRemoteRequest, remoteRequestResponse, remoteNativeAdapter } from "../src/remote-codex.mjs";
import { createRelayServers, RelaySocketServer } from "../src/native-relay-companion.mjs";
import { registerRemoteCodexTools } from "../src/remote-codex-tools.mjs";
import { NativeCreationReceipts, creationRequestHash } from "../src/native-creation-receipts.mjs";
import { readCodexAccountContext } from "../src/codex-account-context.mjs";

const ROOT = path.resolve(os.tmpdir(), "remote-codex-project");
const TARGET = randomUUID(), SENDER = randomUUID(), EXECUTOR = randomUUID();
const LOCAL_ACCOUNT = "a".repeat(64), REMOTE_ACCOUNT = "b".repeat(64);
const profile = { sshHost: "mac", node: "/runtime/node", receiver: "/bridge/src/remote-codex-receiver.mjs", localCwd: ROOT, remoteCwd: "/projects/bridge" };
const request = (action = "send") => ({ version: 1, action, cwd: ROOT, repository: "example.com/org/repo", account: LOCAL_ACCOUNT,
  sender: { threadId: SENDER, host: "sender-pc", mode: "bypass" },
  ...(action !== "list" ? { threadId: TARGET } : {}), ...(action === "send" ? { message: "Check the bridge only.", requestId: randomUUID() } : {}) });

function fixture(overrides = {}) {
  const calls = [], rows = new Map();
  const project = { projectId: "project", projectKind: "local", hostId: "local", path: ROOT };
  const thread = { id: TARGET, kind: "codex", hostId: "local", projectId: "project", cwd: ROOT, title: "Bridge task" };
  const accounts = { codex: REMOTE_ACCOUNT };
  const options = {
    readAccounts: () => accounts, assertAccounts: () => {}, repository: () => "example.com/org/repo", canonical: (value) => value,
    captureScope: () => ({}), recheckScope: () => {}, executor: () => EXECUTOR,
    receipts: {
      read(id, identity, hash) {
        const row = rows.get(id);
        if (row && (row.hash !== hash || row.accounts.codex !== identity.codex)) throw new Error("Receipt binding mismatch");
        return row ?? null;
      },
      reserve(id, args, identity, executorId) {
        if (rows.has(id)) throw Object.assign(new Error("Reserved"), { code: "EEXIST" });
        const row = { id, hash: creationRequestHash(args), accounts: identity, executorId, state: "pending" };
        rows.set(id, row); return row;
      },
      write(row) { rows.set(row.id, row); },
    },
    relay: { async requestDesktop(operation, args, { beforeSend }) {
      await beforeSend();
      calls.push({ operation, args });
      const { projectId, ...readThread } = thread;
      const result = operation === "list_projects" ? { projects: [project] }
        : operation === "list_threads" ? { pinnedThreads: [], threads: [thread, { ...thread, id: randomUUID(), projectId: "other" }] }
        : operation === "read_thread" ? { thread: readThread, turns: [{ id: randomUUID(), status: "completed" }] }
        : { success: true, threadId: TARGET };
      return { result };
    } },
    ...overrides,
  };
  return { options, calls, rows, project, thread, accounts, sends: () => calls.filter((call) => call.operation === "send_message_to_thread") };
}

test("remote delivery verifies and rechecks the receiving home independently of the daemon account", async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "remote-account-"));
  const previous = process.env.CODEX_HOME;
  t.after(() => {
    if (previous === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previous;
    fs.rmSync(directory, { recursive: true, force: true });
  });
  process.env.CODEX_HOME = path.join(directory, "signed-out");
  const env = { CODEX_HOME: directory };
  const write = account => {
    const claims = Buffer.from(JSON.stringify({ sub: account })).toString("base64url");
    fs.writeFileSync(path.join(directory, "auth.json"), JSON.stringify({ auth_mode: "chatgpt", tokens: { account_id: account, id_token: `test.${claims}.test` } }), { mode: 0o600 });
  };
  write("secondary");
  const f = fixture({ env, readAccounts: undefined, assertAccounts: undefined });
  const input = request();
  const delivered = await handleRemoteRequest(input, f.options);
  assert.equal(delivered.status, "submitted");
  assert.equal(f.rows.get(input.requestId).accounts.codex, readCodexAccountContext({ env }).fingerprint);
  process.env.CODEX_HOME = directory;
  assert.equal((await handleRemoteRequest(input, f.options)).duplicate, true);
  const dispatch = f.options.relay.requestDesktop;
  f.options.relay.requestDesktop = async (...args) => {
    const response = await dispatch(...args);
    write("switched");
    return response;
  };
  await assert.rejects(handleRemoteRequest(request(), f.options), { code: "REMOTE_ACCOUNT_CHANGED" });
  assert.equal(f.sends().length, 1);
});

test("remote delivery permits different Codex accounts and preserves the real sender", async () => {
  const f = fixture(), input = request();
  const result = await handleRemoteRequest(input, f.options);
  assert.equal(result.status, "submitted");
  assert.equal(f.sends().length, 1);
  assert.match(f.sends()[0].args.prompt, new RegExp(SENDER));
  assert.match(f.sends()[0].args.prompt, /^\[From Codex on sender-pc/);
  assert.deepEqual(Object.keys(f.sends()[0].args).sort(), ["prompt", "threadId"]);
});

test("list filters other projects and read validates the exact task", async () => {
  const f = fixture();
  const listed = await handleRemoteRequest(request("list"), f.options);
  assert.deepEqual(listed.threads.map((thread) => thread.id), [TARGET]);
  const read = await handleRemoteRequest(request("read"), f.options);
  assert.equal(read.thread.id, TARGET);
  assert.equal(read.thread.projectId, undefined);
  assert.equal(f.sends().length, 0);
});

test("read metadata must agree with the task's current listed project membership", async () => {
  for (const state of ["conflicting-read", "missing-listing", "duplicate-listing", "moved-listing"]) {
    const f = fixture();
    const original = f.options.relay.requestDesktop;
    f.options.relay.requestDesktop = async (operation, ...args) => {
      const response = await original(operation, ...args);
      if (operation === "read_thread" && state === "conflicting-read") response.result.thread.projectId = "other";
      if (operation === "list_threads") {
        if (state === "missing-listing") response.result.threads = [];
        if (state === "duplicate-listing") response.result.threads.push({ ...f.thread });
        if (state === "moved-listing") response.result.threads = [{ ...f.thread, projectId: "other" }];
      }
      return response;
    };
    await assert.rejects(handleRemoteRequest(request(), f.options), { code: "REMOTE_THREAD_MISMATCH" });
    assert.equal(f.sends().length, 0);
  }
});

test("sequential and concurrent retries never dispatch a send twice", async () => {
  const f = fixture(), input = request();
  const results = await Promise.all([handleRemoteRequest(input, f.options), handleRemoteRequest(input, f.options)]);
  assert.equal(results.filter((result) => !result.duplicate).length, 1);
  assert.equal((await handleRemoteRequest(input, f.options)).duplicate, true);
  assert.equal(f.sends().length, 1);
  await assert.rejects(handleRemoteRequest({ ...input, message: "Changed" }, f.options), /binding mismatch/);
  assert.equal(f.sends().length, 1);
});

for (const [name, response] of [
  ["unknown outcome", { threadId: TARGET, status: "outcome-unknown" }],
  ["failed first turn", { threadId: TARGET, success: true, firstTurn: { status: "failed" } }],
  ["different task", { threadId: randomUUID(), status: "accepted" }],
  ["missing task", { success: true }],
  ["declined", { threadId: TARGET, success: false }],
]) {
  test(`remote delivery with ${name} stays unconfirmed on retry`, async () => {
    const f = fixture(), input = request();
    const original = f.options.relay.requestDesktop;
    f.options.relay.requestDesktop = async (operation, ...args) => {
      const value = await original(operation, ...args);
      return operation === "send_message_to_thread" ? { result: response } : value;
    };
    await assert.rejects(handleRemoteRequest(input, f.options), { code: "REMOTE_DELIVERY_UNCONFIRMED" });
    const retry = await handleRemoteRequest(input, f.options);
    assert.equal(retry.status, "unconfirmed");
    const stored = f.rows.get(input.requestId);
    f.rows.set(input.requestId, { ...stored, state: "completed", result: response });
    const legacy = await handleRemoteRequest(input, f.options);
    assert.equal(legacy.status, "unconfirmed");
    assert.equal(legacy.result, null);
    assert.equal(f.sends().length, 1);
  });
}

test("a disconnected native send leaves a durable non-retryable outcome", async () => {
  const f = fixture(), input = request();
  const original = f.options.relay.requestDesktop;
  let attempts = 0;
  f.options.relay.requestDesktop = async (operation, ...args) => {
    if (operation === "send_message_to_thread") { attempts++; throw new Error("Disconnected after write"); }
    return original(operation, ...args);
  };
  await assert.rejects(handleRemoteRequest(input, f.options), { code: "REMOTE_DELIVERY_UNCONFIRMED" });
  const result = await handleRemoteRequest(input, f.options);
  assert.equal(result.status, "unconfirmed");
  assert.equal(attempts, 1);
});

for (const [name, change, code] of [
  ["prompting sender", (r) => { r.sender.mode = "prompting"; }, "REMOTE_SENDER_PERMISSION"],
  ["missing sender", (r) => { delete r.sender; }, "REMOTE_REQUEST_INVALID"],
  ["invalid request UUID", (r) => { r.requestId = "other"; }, "REMOTE_REQUEST_INVALID"],
  ["oversized prompt", (r) => { r.message = "x".repeat(50001); }, "REMOTE_REQUEST_INVALID"],
  ["unsupported operation", (r) => { r.action = "create"; }, "REMOTE_REQUEST_INVALID"],
  ["unexpected permission override", (r) => { r.approvalPolicy = "never"; }, "REMOTE_REQUEST_INVALID"],
]) test(`refuses ${name} before any native operation`, async () => {
  const f = fixture(), input = request(); change(input);
  await assert.rejects(handleRemoteRequest(input, f.options), { code });
  assert.equal(f.calls.length, 0);
});

for (const field of ["id", "kind", "hostId", "projectId", "cwd"]) test(`refuses a target with mismatched ${field}`, async () => {
  const f = fixture(); f.thread[field] = "other";
  await assert.rejects(handleRemoteRequest(request(), f.options), { code: "REMOTE_THREAD_MISMATCH" });
  assert.equal(f.sends().length, 0);
});

test("refuses a different repository or missing saved project", async () => {
  const f = fixture({ repository: () => "example.com/org/other" });
  await assert.rejects(handleRemoteRequest(request(), f.options), { code: "REMOTE_PROJECT_MISMATCH" });
  assert.equal(f.calls.length, 0);
  const missing = fixture(); missing.project.path = "other";
  await assert.rejects(handleRemoteRequest(request(), missing.options), { code: "REMOTE_PROJECT_UNVERIFIED" });
  assert.equal(missing.sends().length, 0);
});

test("refuses an account switch or project replacement during delivery", async () => {
  for (const guard of ["assertAccounts", "recheckScope"]) {
    const f = fixture(); let checks = 0;
    f.options[guard] = () => { if (++checks === 4) throw new Error("Identity changed"); };
    await assert.rejects(handleRemoteRequest(request(), f.options), /Identity changed/);
    assert.equal(f.sends().length, 0);
  }
});

test("refuses the internal relay executor as a target", async () => {
  const f = fixture({ executor: () => TARGET });
  await assert.rejects(handleRemoteRequest(request(), f.options), { code: "REMOTE_THREAD_MISMATCH" });
  assert.equal(f.sends().length, 0);
});

test("keeps a deferred remote result between requests to the same companion", async t => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "remote-codex-deferred-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const cwd = path.join(root, "project");
  fs.mkdirSync(cwd);
  execFileSync("git", ["init", "--quiet", cwd], { windowsHide: true });
  execFileSync("git", ["-C", cwd, "config", "remote.origin.url", "https://example.com/org/repo.git"], { windowsHide: true });
  const env = { CODEX_HOME: root, CODEX_RELAY_ID: EXECUTOR, CODEX_BRIDGE_ALLOWED_ROOTS: cwd };
  const claims = Buffer.from(JSON.stringify({ sub: "receiver" })).toString("base64url");
  fs.writeFileSync(path.join(root, "auth.json"), JSON.stringify({ auth_mode: "chatgpt", tokens: { account_id: "receiver", id_token: `test.${claims}.test` } }), { mode: 0o600 });
  const f = fixture();
  f.project.path = cwd;
  f.thread.cwd = cwd;
  const nativeTools = { async dispatchDesktop({ operation, arguments: args }, options) {
    const { result } = await f.options.relay.requestDesktop(operation, args, options);
    return { success: true, structuredContent: result };
  } };
  const { remoteRelay } = createRelayServers({ nativeTools, env, signalExit: false });
  const input = { ...request(), cwd };
  const open = fs.openSync;
  const blocked = t.mock.method(fs, "openSync", (file, flags, ...rest) => {
    if (flags === "wx" && String(file).endsWith(".pending")) throw Object.assign(Error("Storage full"), { code: "ENOSPC" });
    return open(file, flags, ...rest);
  });
  const delivered = await remoteRelay.requestHandler(input);
  assert.equal(delivered.result?.status, "submitted", JSON.stringify(delivered.error));
  blocked.mock.restore();
  const recovered = await remoteRelay.requestHandler(input);
  assert.deepEqual(recovered.result, { ...delivered.result, duplicate: true });
  assert.equal(f.sends().length, 1);
});

test("retains a confirmed remote send after a denied receipt replacement", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "remote-codex-denied-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const directory = path.join(root, "receipts"), input = request();
  const receipts = new NativeCreationReceipts({ directory, accountProviders: ["codex"] });
  const write = receipts.write.bind(receipts);
  t.mock.method(receipts, "write", (row, exclusive) => {
    if (row.state === "completed") throw Object.assign(Error("Replacement denied"), { code: "EPERM" });
    return write(row, exclusive);
  });
  const f = fixture({ receipts });
  const result = await handleRemoteRequest(input, f.options);
  assert.equal(result.status, "submitted");
  f.options.receipts = new NativeCreationReceipts({ directory, accountProviders: ["codex"] });
  assert.deepEqual(await handleRemoteRequest(input, f.options), { ...result, duplicate: true });
  assert.equal(f.calls.filter(({ operation }) => operation === "send_message_to_thread").length, 1);
});

test("signed receipts survive receiver restart and bind both accounts and the request", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "remote-codex-receipts-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const directory = path.join(root, "receipts"), input = request();
  const f = fixture({ receipts: new NativeCreationReceipts({ directory, accountProviders: ["codex"] }) });
  await handleRemoteRequest(input, f.options);
  f.options.receipts = new NativeCreationReceipts({ directory, accountProviders: ["codex"] });
  assert.equal((await handleRemoteRequest(input, f.options)).duplicate, true);
  assert.equal(f.sends().length, 1);
  f.accounts.codex = "d".repeat(64);
  await assert.rejects(handleRemoteRequest(input, f.options), /binding mismatch/);
  assert.equal(f.sends().length, 1);
});

test("remote profile rejects SSH option injection and insecure paths", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "remote-codex-config-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, "bridge-remote-hosts.json"), env = { CODEX_HOME: root };
  const write = (value) => fs.writeFileSync(file, JSON.stringify({ version: 1, hosts: { mac: value } }), { mode: 0o600 });
  write(profile);
  assert.deepEqual(readRemoteProfile("mac", { env }), profile);
  for (const invalid of [{ ...profile, sshHost: "-oProxyCommand=bad" }, { ...profile, node: "node" }, { ...profile, receiver: "/path\ncommand" }]) {
    write(invalid);
    assert.throws(() => readRemoteProfile("mac", { env }), { code: "REMOTE_CONFIG_INVALID" });
  }
});

test("origin identity matches HTTPS and SSH without leaking credentials", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "remote-codex-git-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const git = (args) => execFileSync("git", ["-C", root, ...args], { windowsHide: true, stdio: "pipe" });
  git(["init"]);
  for (const origin of ["https://example.com/org/repo.git", "git@example.com:org/repo.git", "ssh://git@example.com/org/repo.git"]) {
    git(["config", "remote.origin.url", origin]);
    assert.equal(repositoryIdentity(root), "example.com/org/repo");
  }
  git(["config", "remote.origin.url", "https://secret@example.com/org/repo"]);
  assert.throws(() => repositoryIdentity(root), { code: "REMOTE_PROJECT_UNVERIFIED" });
});

test("remote profile rejects replacement after opening before reading", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "remote-codex-config-race-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, "bridge-remote-hosts.json");
  fs.writeFileSync(file, JSON.stringify({ version: 1, hosts: { mac: profile } }), { mode: 0o600 });
  const canonical = fs.realpathSync.native(file);
  const original = fs.openSync;
  fs.openSync = function (value, ...args) {
    if (value === canonical) {
      fs.openSync = original;
      const descriptor = original.call(this, value, ...args);
      fs.renameSync(file, path.join(root, "previous.json"));
      fs.writeFileSync(file, JSON.stringify({ version: 1, hosts: { mac: { ...profile, sshHost: "different-host" } } }), { mode: 0o600 });
      return descriptor;
    }
    return original.call(this, value, ...args);
  };
  try { assert.throws(() => readRemoteProfile("mac", { env: { CODEX_HOME: root } }), { code: "REMOTE_CONFIG_CHANGED" }); }
  finally { fs.openSync = original; }
});

test("remote profile refuses a hardlink and relative Codex home", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "remote-codex-config-link-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, "bridge-remote-hosts.json");
  fs.writeFileSync(file, JSON.stringify({ version: 1, hosts: { mac: profile } }), { mode: 0o600 });
  fs.linkSync(file, path.join(root, "alias.json"));
  assert.throws(() => readRemoteProfile("mac", { env: { CODEX_HOME: root } }), { code: "REMOTE_CONFIG_UNSAFE" });
  assert.throws(() => readRemoteProfile("mac", { env: { CODEX_HOME: "." } }), { code: "REMOTE_CONFIG_UNSAFE" });
});

function fakeSsh(answer) {
  const child = new EventEmitter();
  child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
  child.kill = () => {};
  let input = "";
  child.stdin.on("data", (chunk) => { input += chunk; });
  child.stdin.on("finish", () => queueMicrotask(() => answer(child, input)));
  return child;
}

function submittedReply(input) {
  return { version: 1, ok: true, action: input.action, requestId: input.requestId,
    result: { status: "submitted", threadId: input.threadId, requestId: input.requestId, result: { threadId: input.threadId, status: "accepted" } } };
}

test("SSH rejects malformed or conflicting confirmations from older receivers without a resend", async () => {
  const input = request();
  const reply = submittedReply(input);
  const send = (output) => exchangeRemoteRequest(profile, input, { spawnProcess() {
    return fakeSsh(child => {
      child.stdout.write(typeof output === "string" ? output : JSON.stringify(output));
      child.emit("close", 0);
    });
  } });
  for (const output of [
    "{", null, { ...reply, ok: "true" }, { ...reply, result: { status: "submitted" } },
    { ...reply, result: { ...reply.result, requestId: randomUUID() } },
    { ...reply, result: { ...reply.result, threadId: randomUUID() } },
    { ...reply, result: { ...reply.result, result: { threadId: randomUUID() } } },
    { ...reply, result: { ...reply.result, result: { threadId: input.threadId, status: "outcome-unknown" } } },
    { ...reply, result: { ...reply.result, result: { threadId: input.threadId, firstTurn: { status: "failed" } } } },
  ]) await assert.rejects(send(output), { code: "REMOTE_DELIVERY_UNCONFIRMED" });
  const pending = { ...reply.result, status: "unconfirmed", duplicate: true, result: null };
  assert.deepEqual(await send({ ...reply, result: pending }), pending);
  await assert.rejects(send({ ...reply, ok: false, result: undefined, error: { code: "REMOTE_PROJECT_MISMATCH", message: "different project" } }), { code: "REMOTE_PROJECT_MISMATCH" });
});

test("SSH receives prompt only on stdin and uses pinned host verification", async () => {
  const input = request(); input.message = "$(touch escaped); `command`; quote ' \" \n Tiếng Việt";
  const result = await exchangeRemoteRequest(profile, input, { spawnProcess(command, args, options) {
    assert.equal(command, "ssh"); assert.equal(options.shell, false); assert.equal(options.windowsHide, true);
    assert.ok(args.includes("StrictHostKeyChecking=yes"));
    assert.ok(args.includes("PermitLocalCommand=no"));
    assert.ok(!args.join(" ").includes(input.message));
    return fakeSsh((child, payload) => {
      assert.deepEqual(JSON.parse(payload), input);
      child.stdout.write(JSON.stringify(submittedReply(input)));
      child.emit("close", 0);
    });
  } });
  assert.equal(result.status, "submitted");
  const args = remoteSshArguments({ ...profile, receiver: "/path with spaces/quote'$(false).mjs" });
  assert.equal(args.at(-2), "mac");
  assert.match(args.at(-1), /^zsh -lc '/);
});

test("SSH timeout and oversized output are uncertain, with no retry", async () => {
  for (const oversized of [false, true]) {
    let attempts = 0;
    await assert.rejects(exchangeRemoteRequest(profile, request(), { timeoutMs: 10, spawnProcess() {
      attempts++;
      return fakeSsh((child) => { if (oversized) child.stdout.write("x".repeat(4 * 1024 * 1024 + 1)); });
    } }), { code: "REMOTE_DELIVERY_UNCONFIRMED" });
    assert.equal(attempts, 1);
  }
});

function toolFixture(overrides = {}) {
  let handler; const sent = [], metadata = [];
  const sender = { status: "verified", threadId: SENDER, turnId: randomUUID(), cwd: ROOT, mode: "bypass" };
  registerRemoteCodexTools({ registerTool(name, schema, callback) { assert.equal(name, "remote_codex"); handler = callback; } }, {
    runtime: { assertCurrent() {} }, reload: { run: (fn) => fn() },
    resolveSender: async (meta) => { metadata.push(meta); return { ...sender }; },
    readAccount: () => ({ status: "verified", fingerprint: LOCAL_ACCOUNT }), readProfile: () => profile,
    captureScope: () => ({}), recheckScope: () => {}, repositoryIdentityOf: () => "example.com/org/repo", hostname: () => "sender-pc",
    exchange: async (remote, value) => { sent.push(value); return { status: "submitted" }; }, ...overrides,
  });
  return { call: (args = {}) => handler({ host: "mac", action: "send", threadId: TARGET, message: "Authorized smoke check", requestId: randomUUID(), ...args }, { _meta: { "host-proof": true } }), sent, metadata, sender };
}

test("tool uses host metadata and never accepts a caller-supplied identity", async () => {
  const f = toolFixture();
  assert.equal((await f.call()).isError, undefined);
  assert.equal(f.sent.length, 1);
  assert.ok(f.metadata.every((meta) => meta["host-proof"]));
  assert.equal(f.sent[0].sender.threadId, SENDER);
});

test("tool refuses missing actual host metadata before opening SSH", async () => {
  const { resolveCodexSenderContext } = await import("../src/codex-sender-context.mjs");
  const f = toolFixture({ resolveSender: resolveCodexSenderContext });
  assert.equal((await f.call()).isError, true);
  assert.equal(f.sent.length, 0);
});

test("tool refuses prompting, stale sender, changed account and changed profile", async () => {
  const prompting = toolFixture(); prompting.sender.mode = "prompting";
  assert.match((await prompting.call()).content[0].text, /REMOTE_SENDER_PERMISSION/);
  assert.equal(prompting.sent.length, 0);
  let reads = 0;
  const stale = toolFixture({ resolveSender: async () => ++reads === 1 ? { status: "verified", threadId: SENDER, turnId: randomUUID(), cwd: ROOT, mode: "bypass" } : { status: "unavailable" } });
  assert.match((await stale.call()).content[0].text, /CODEX_SENDER_CHANGED/);
  assert.equal(stale.sent.length, 0);
  reads = 0;
  const changed = toolFixture({ readAccount: () => ({ status: "verified", fingerprint: ++reads === 1 ? LOCAL_ACCOUNT : REMOTE_ACCOUNT }) });
  assert.match((await changed.call()).content[0].text, /REMOTE_ACCOUNT_CHANGED/);
  assert.equal(changed.sent.length, 0);
  reads = 0;
  const config = toolFixture({ readProfile: () => ++reads === 1 ? profile : { ...profile, sshHost: "other" } });
  assert.match((await config.call()).content[0].text, /REMOTE_CONFIG_CHANGED/);
  assert.equal(config.sent.length, 0);
});

test("list cannot smuggle a send body", () => {
  assert.throws(() => validateRemoteRequest({ ...request("list"), message: "send me" }), { code: "REMOTE_REQUEST_INVALID" });
});

test("rechecks the original target binding immediately before the native write", async () => {
  const f = fixture();
  const original = f.options.relay.requestDesktop;
  let projectReads = 0;
  f.options.relay.requestDesktop = async (operation, ...args) => {
    const result = await original(operation, ...args);
    if (operation === "list_projects" && ++projectReads === 3) f.thread.projectId = "moved";
    return result;
  };
  await assert.rejects(handleRemoteRequest(request(), f.options));
  assert.equal(f.sends().length, 0);
});

test("a target move while the native connection opens cannot dispatch", async () => {
  const f = fixture();
  const original = f.options.relay.requestDesktop;
  f.options.relay.requestDesktop = async (operation, ...args) => {
    if (operation === "send_message_to_thread") f.thread.projectId = "moved";
    return original(operation, ...args);
  };
  await assert.rejects(handleRemoteRequest(request(), f.options));
  assert.equal(f.sends().length, 0);
});

test("the private companion socket forwards only verified remote operations", async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "remote-codex-socket-"));
  const socketPath = process.platform === "win32" ? `\\\\.\\pipe\\LOCAL\\codex-native-relay-remote-test-${randomUUID()}` : path.join(directory, "relay.sock");
  const f = fixture();
  const server = new RelaySocketServer({ socketPath, strict: true, signalExit: false, requestHandler: (value) => remoteRequestResponse(value, f.options) });
  t.after(async () => { server.stop(); await server.closed; fs.rmSync(directory, { recursive: true, force: true }); });
  await server.start();
  if (process.platform !== "win32") assert.equal(fs.statSync(socketPath).mode & 0o777, 0o600);
  assert.equal((await forwardRemoteRequest(request("list"), { socketPath })).threads[0].id, TARGET);
  assert.equal((await forwardRemoteRequest(request("read"), { socketPath })).thread.id, TARGET);
  const input = request();
  assert.equal((await forwardRemoteRequest(input, { socketPath })).status, "submitted");
  assert.equal((await forwardRemoteRequest(input, { socketPath })).duplicate, true);
  assert.equal(f.sends().length, 1);
  assert.throws(() => forwardRemoteRequest({ ...input, sender: { ...input.sender, mode: "prompting" } }, { socketPath }), { code: "REMOTE_SENDER_PERMISSION" });
  assert.equal(f.sends().length, 1);
});

test("the companion socket rejects legacy submitted receipts for a different task", async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "remote-legacy-"));
  const socketPath = process.platform === "win32" ? `\\\\.\\pipe\\LOCAL\\codex-native-relay-remote-test-${randomUUID()}` : path.join(directory, "relay.sock");
  const server = new RelaySocketServer({ socketPath, strict: true, signalExit: false, requestHandler: async input => {
    if (input.action === "read") return { version: 1, ok: true, action: input.action, requestId: null, result: { thread: { id: randomUUID() } } };
    const reply = submittedReply(input);
    reply.result.result.threadId = randomUUID();
    return reply;
  } });
  t.after(async () => { server.stop(); await server.closed; fs.rmSync(directory, { recursive: true, force: true }); });
  await server.start();
  await assert.rejects(forwardRemoteRequest(request(), { socketPath }), { code: "REMOTE_DELIVERY_UNCONFIRMED" });
  await assert.rejects(forwardRemoteRequest(request("read"), { socketPath }), { code: "REMOTE_DELIVERY_UNCONFIRMED" });
});

test("native adapter executes the destination guard before dispatch without Claude account options", async () => {
  let checked = false;
  const adapter = remoteNativeAdapter({ async dispatchDesktop(args, options) {
    assert.equal(args.executorThreadId, EXECUTOR);
    assert.deepEqual(Object.keys(options), ["beforeSend"]);
    await options.beforeSend();
    assert.equal(checked, true);
    return { success: true, contentItems: [{ type: "inputText", text: JSON.stringify({ projects: [] }) }] };
  } }, { CODEX_RELAY_ID: EXECUTOR });
  assert.deepEqual(await adapter.requestDesktop("list_projects", {}, { beforeSend: () => { checked = true; } }), { result: { projects: [] } });
});
