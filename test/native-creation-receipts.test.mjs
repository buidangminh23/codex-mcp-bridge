import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import childProcess, { execFileSync } from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { it } from "node:test";
import { NativeCreationReceipts, creationRequestHash } from "../src/native-creation-receipts.mjs";
import { createNativeScopeAuthorizer, handleRelayRequest, RelaySocketServer } from "../src/native-relay-companion.mjs";
import { NativeDesktopRelay } from "../src/native-relay.mjs";

const accounts = { claude: "a".repeat(64), codex: "b".repeat(64) };
const args = { prompt: "initial task", title: "one task", target: { type: "project", projectId: "project", environment: { type: "local" } } };
function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "native-creation-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new NativeCreationReceipts({ directory: path.join(dir, "receipts") });
  const id = randomUUID(), hash = creationRequestHash(args);
  const create = { v: 2, operation: "create_thread", arguments: args, accountContext: accounts, creationReceiptId: id };
  const poll = { v: 2, operation: "get_creation_receipt", arguments: { receiptId: id, requestHash: hash }, accountContext: accounts };
  let calls = 0, revoked = false;
  const deps = { strict: true, creationReceipts: store, resolveExecutor: () => ({ threadId: "executor" }),
    assertAccount: async value => assert.deepEqual(value, accounts),
    authorize: async () => { if (revoked) throw Error("project revoked"); return {}; },
    dispatchDesktop: async () => { calls++; return { success: true, structuredContent: { threadId: "new-thread", hostId: "local", firstTurn: { status: "accepted" } } }; } };
  return { dir, store, id, hash, create, poll, deps, calls: () => calls, revoke: () => { revoked = true; } };
}
it("retains late native creation results after the caller's socket timeout and across store restart", async t => {
  const f = fixture(t);
  const socketPath = process.platform === "win32" ? `\\\\.\\pipe\\LOCAL\\creation-${randomUUID()}` : path.join(f.dir, "relay.sock");
  let finish;
  const gate = new Promise(resolve => { finish = resolve; });
  const server = new RelaySocketServer({ ...f.deps, socketPath, protectSocket: () => {}, restrictSocket: () => {},
    dispatchDesktop: async value => { await gate; return f.deps.dispatchDesktop(value); } });
  await server.start(); t.after(() => server.stop());
  const client = new NativeDesktopRelay({ socketPath, accountSocketPath: socketPath, env: {} });
  const pending = client.requestDesktop("create_thread", args, { timeoutMs: 100, accountContext: accounts, creationReceiptId: f.id });
  await assert.rejects(pending, e => e.code === "RELAY_TIMEOUT");
  const before = await handleRelayRequest(f.poll, f.deps);
  assert.equal(before.result.status, "pending");
  finish();
  for (let n = 0; n < 100 && f.store.read(f.id, accounts, f.hash).state !== "completed"; n++) await new Promise(r => setTimeout(r, 10));
  const restarted = { ...f.deps, creationReceipts: new NativeCreationReceipts({ directory: f.store.directory }) };
  const reply = await handleRelayRequest(f.poll, restarted);
  assert.equal(reply.result.status, "completed");
  assert.equal(reply.result.result.threadId, "new-thread");
  assert.equal(f.calls(), 1);
  const duplicate = await handleRelayRequest(f.create, restarted);
  assert.equal(duplicate.ok, false);
  assert.equal(f.calls(), 1);
});
for (const scenario of ["temporary", "root", "expired", "conflict", "account", "tampered", "replaced", "outside"]) {
  it(`verifies the eventual saved project before releasing a new task: ${scenario}`, async t => {
    const f = fixture(t);
    const cwd = path.join(f.dir, "project"), child = path.join(cwd, "assigning");
    fs.mkdirSync(child, { recursive: true });
    const env = { CODEX_BRIDGE_HARDENED: "1", CODEX_BRIDGE_ALLOWED_ROOTS: cwd, CODEX_BRIDGE_DESKTOP_TASKS: "1",
      CODEX_BRIDGE_THREAD_POLICY: "roots", CODEX_BRIDGE_REMAP: "0", CODEX_BRIDGE_AUTOSTART: "0" };
    let assigned = false;
    const dispatchDesktop = async ({ operation, arguments: input }, options) => {
      await options.beforeSend?.();
      if (operation === "create_thread") return f.deps.dispatchDesktop();
      if (operation === "list_projects") return { success: true, structuredContent: {
        projects: [{ projectId: "project", projectKind: "local", hostId: "local", path: cwd }],
      } };
      assert.equal(operation, "read_thread");
      const pending = input.threadId === "new-thread" && !assigned;
      const temporary = scenario === "root" ? path.parse(cwd).root : scenario === "outside" ? f.dir : child;
      return { success: true, structuredContent: { thread: { id: input.threadId, kind: "codex", hostId: "local",
        cwd: pending ? temporary : cwd, projectId: pending && scenario === "conflict" ? "other" : "project" } } };
    };
    const deps = { ...f.deps, env, dispatchDesktop, authorize: createNativeScopeAuthorizer({ env, dispatchDesktop }) };
    const created = await handleRelayRequest(f.create, deps);
    assert.equal(created.ok, false);
    assert.notEqual(created.error.sent, false);
    assert.equal(JSON.stringify(created).includes("new-thread"), false);
    if (scenario === "outside" || scenario === "conflict") {
      assigned = true;
      assert.equal((await handleRelayRequest(f.poll, deps)).result.status, "failed");
      assert.equal(f.calls(), 1);
      return;
    }
    assert.equal(created.error.code, "NATIVE_DELIVERY_UNCONFIRMED");
    const waiting = await handleRelayRequest(f.poll, deps);
    assert.deepEqual(waiting.result, { status: "pending" });
    assert.equal(JSON.stringify(waiting).includes("new-thread"), false);
    const restarted = { ...deps, creationReceipts: new NativeCreationReceipts({ directory: f.store.directory }),
      authorize: createNativeScopeAuthorizer({ env, dispatchDesktop }) };
    if (scenario === "expired") {
      const later = Date.now() + 121000;
      t.mock.method(Date, "now", () => later);
    }
    if (scenario === "account") restarted.assertAccount = () => { throw Error("changed"); };
    if (scenario === "tampered") {
      const file = f.store.file(f.id);
      fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace("new-thread", "other-task"));
    }
    if (scenario === "replaced") {
      fs.renameSync(cwd, cwd + "-old");
      fs.mkdirSync(cwd);
      restarted.authorize = createNativeScopeAuthorizer({ env, dispatchDesktop });
    }
    assigned = scenario !== "expired";
    const recovered = await handleRelayRequest(f.poll, restarted);
    if (["temporary", "root"].includes(scenario)) {
      assert.equal(recovered.result.status, "completed");
      assert.equal(recovered.result.result.threadId, "new-thread");
      assert.equal((await handleRelayRequest(f.poll, restarted)).result.status, "completed");
    } else {
      assert.ok(!recovered.ok || recovered.result.status === "failed");
      assert.equal(JSON.stringify(recovered).includes("new-thread"), false);
    }
    assert.equal((await handleRelayRequest(f.create, restarted)).ok, false);
    assert.equal(f.calls(), 1);
  });
}

it("recovers a signed creation result after a denied final replacement and a restart", async t => {
  const f = fixture(t);
  const write = f.store.write.bind(f.store);
  t.mock.method(f.store, "write", (row, exclusive) => {
    if (row.state === "completed") throw Object.assign(Error("Replacement denied"), { code: "EPERM" });
    return write(row, exclusive);
  });
  const created = await handleRelayRequest(f.create, f.deps);
  assert.equal(created.result.threadId, "new-thread");
  const restarted = { ...f.deps, creationReceipts: new NativeCreationReceipts({ directory: f.store.directory }) };
  for (const deps of [f.deps, restarted]) {
    const reply = await handleRelayRequest(f.poll, deps);
    assert.equal(reply.result.status, "completed");
    assert.equal(reply.result.result.threadId, "new-thread");
    assert.equal((await handleRelayRequest(f.create, deps)).ok, false);
  }
  assert.equal(JSON.parse(fs.readFileSync(f.store.file(f.id), "utf8")).state, "completed");
  assert.equal((await handleRelayRequest(f.poll, { ...restarted, resolveExecutor: () => ({ threadId: "other" }) })).ok, false);
  const altered = { ...f.poll, accountContext: { ...accounts, codex: "d".repeat(64) } };
  assert.equal((await handleRelayRequest(altered, { ...restarted, assertAccount() {} })).ok, false);
  f.revoke();
  assert.equal((await handleRelayRequest(f.poll, restarted)).ok, false);
  assert.equal(f.calls(), 1);
});

it("withholds a modified recovery result even with an intact reservation", async t => {
  const f = fixture(t);
  const write = f.store.write.bind(f.store);
  t.mock.method(f.store, "write", (row, exclusive) => {
    if (row.state === "completed") throw Object.assign(Error("Replacement denied"), { code: "EPERM" });
    return write(row, exclusive);
  });
  await handleRelayRequest(f.create, f.deps);
  const file = f.store.file(f.id) + ".result";
  const row = JSON.parse(fs.readFileSync(file, "utf8"));
  row.result.threadId = "unowned";
  fs.writeFileSync(file, JSON.stringify(row));
  const reply = await handleRelayRequest(f.poll, f.deps);
  assert.equal(reply.ok, false);
  assert.match(reply.error.message, /signature/);
  assert.equal(f.calls(), 1);
});

it("holds a verified result while storage is full and repairs it on a later receipt lookup", async t => {
  const f = fixture(t);
  const open = fs.openSync;
  const blocked = t.mock.method(fs, "openSync", (file, flags, ...rest) => {
    if (flags === "wx" && String(file).endsWith(".pending")) throw Object.assign(Error("Storage full"), { code: "ENOSPC" });
    return open(file, flags, ...rest);
  });
  const created = await handleRelayRequest(f.create, f.deps);
  assert.equal(created.result.threadId, "new-thread");
  const recovered = await handleRelayRequest(f.poll, f.deps);
  assert.equal(recovered.result.status, "completed");
  assert.equal(recovered.result.result.threadId, "new-thread");
  blocked.mock.restore();
  assert.equal((await handleRelayRequest(f.poll, f.deps)).result.status, "completed");
  const restarted = { ...f.deps, creationReceipts: new NativeCreationReceipts({ directory: f.store.directory }) };
  assert.equal((await handleRelayRequest(f.poll, restarted)).result.result.threadId, "new-thread");
  assert.equal((await handleRelayRequest(f.create, restarted)).ok, false);
  assert.equal(f.calls(), 1);
});

it("recovers a Codex-only native creation after restart without accepting a different account set", async t => {
  const f = fixture(t);
  const accountContext = { codex: accounts.codex };
  const deps = { ...f.deps, assertAccount: value => assert.deepEqual(value, accountContext) };
  const create = { ...f.create, accountContext };
  const poll = { ...f.poll, accountContext };
  assert.equal((await handleRelayRequest(poll, deps)).result.status, "missing");
  assert.equal((await handleRelayRequest(create, deps)).ok, true);
  const restarted = { ...deps, creationReceipts: new NativeCreationReceipts({ directory: f.store.directory }) };
  const reply = await handleRelayRequest(poll, restarted);
  assert.equal(reply.ok, true, JSON.stringify(reply.error));
  assert.equal(reply.result.status, "completed");
  assert.equal(reply.result.result.threadId, "new-thread");
  for (const changed of [accounts, { codex: "c".repeat(64) }]) {
    const invalid = await handleRelayRequest({ ...poll, accountContext: changed }, { ...restarted, assertAccount: () => {} });
    assert.equal(invalid.ok, false);
    assert.match(invalid.error.message, /binding mismatch/);
  }
  assert.equal((await handleRelayRequest(create, restarted)).ok, false);
  assert.equal((await handleRelayRequest(f.create, f.deps)).ok, false);
  assert.equal(f.calls(), 1);
});
it("does not reserve a native creation outside an explicitly restricted provider set", t => {
  const f = fixture(t);
  for (const accountProviders of [["codex"], ["claude", "codex"]]) {
    const store = new NativeCreationReceipts({ directory: f.store.directory, accountProviders });
    const other = accountProviders.length === 1 ? accounts : { codex: accounts.codex };
    assert.throws(() => store.reserve(f.id, args, other, "executor"), /binding mismatch/);
    assert.equal(fs.existsSync(store.file(f.id)), false);
  }
  for (const invalid of [{}, { claude: accounts.claude }, { codex: "" }, { ...accounts, unexpected: "x" }]) {
    assert.throws(() => f.store.reserve(f.id, args, invalid, "executor"), /binding mismatch/);
  }
});
it("polls missing receipts without dispatch, and rejects wrong accounts, hash and executor", async t => {
  const f = fixture(t);
  assert.equal((await handleRelayRequest(f.poll, f.deps)).result.status, "missing");
  assert.equal(f.calls(), 0);
  await handleRelayRequest(f.create, f.deps);
  const wrongAccount = { ...f.poll, accountContext: { ...accounts, codex: "c".repeat(64) } };
  assert.equal((await handleRelayRequest(wrongAccount, { ...f.deps, assertAccount: () => {} })).ok, false);
  const missingClaude = { ...f.poll, accountContext: { codex: accounts.codex } };
  assert.equal((await handleRelayRequest(missingClaude, { ...f.deps, assertAccount: () => {} })).ok, false);
  const wrongHash = { ...f.poll, arguments: { ...f.poll.arguments, requestHash: "0".repeat(64) } };
  assert.equal((await handleRelayRequest(wrongHash, f.deps)).ok, false);
  assert.equal((await handleRelayRequest(f.poll, { ...f.deps, resolveExecutor: () => ({ threadId: "other" }) })).ok, false);
  f.revoke();
  assert.equal((await handleRelayRequest(f.poll, f.deps)).ok, false);
  assert.equal(f.calls(), 1);
});
it("rechecks the original creation scope before releasing a stored result", async t => {
  const f = fixture(t), seen = [];
  await handleRelayRequest(f.create, f.deps);
  const reply = await handleRelayRequest(f.poll, { ...f.deps, authorize: async request => { seen.push(request); return {}; } });
  assert.equal(reply.ok, true);
  assert.equal(seen.length, 2);
  assert.equal(seen[0].operation, "create_thread");
  assert.deepEqual(seen[0].arguments, args);
  assert.equal(seen[1].phase, "return");
  assert.equal(seen[1].result.threadId, "new-thread");
});
it("never dispatches an unbound or malformed recovery request", async t => {
  const f = fixture(t);
  for (const payload of [{ ...f.create, creationReceiptId: "../escape" }, { ...f.create, v: 1, accountContext: undefined },
    { ...f.poll, arguments: { ...f.poll.arguments, requestHash: "bad" } }]) {
    assert.equal((await handleRelayRequest(payload, f.deps)).ok, false);
  }
  assert.equal(f.calls(), 0);
});
it("does not guess a result after native dispatch fails", async t => {
  const f = fixture(t);
  await handleRelayRequest(f.create, { ...f.deps, dispatchDesktop: async () => { throw Error("native outcome unknown"); } });
  const result = await handleRelayRequest(f.poll, f.deps);
  assert.equal(result.result.status, "failed");
  assert.equal(result.result.result, undefined);
});
it("rejects unsafe, corrupt, oversized and altered on-disk receipts", async t => {
  const f = fixture(t);
  f.store.reserve(f.id, args, accounts, "executor");
  const file = f.store.file(f.id), original = fs.readFileSync(file);
  fs.writeFileSync(file, "{"); assert.throws(() => f.store.read(f.id, accounts, f.hash));
  fs.writeFileSync(file, Buffer.alloc(1024 * 1024 + 1)); assert.throws(() => f.store.read(f.id, accounts, f.hash), /Unsafe/);
  const row = JSON.parse(original); row.args.prompt = "changed"; fs.writeFileSync(file, JSON.stringify(row));
  assert.throws(() => f.store.read(f.id, accounts, f.hash), /binding mismatch/);
});


it("authenticates completed results and refuses unsigned legacy receipts", async t => {
  const f = fixture(t);
  await handleRelayRequest(f.create, f.deps);
  const file = f.store.file(f.id), original = fs.readFileSync(file, "utf8");
  for (const edit of [row => { row.result.threadId = "unowned-victim"; }, row => { row.state = "pending"; }, row => { delete row.signature; }]) {
    const row = JSON.parse(original); edit(row); fs.writeFileSync(file, JSON.stringify(row));
    const restarted = new NativeCreationReceipts({ directory: f.store.directory });
    const reply = await handleRelayRequest(f.poll, { ...f.deps, creationReceipts: restarted });
    assert.equal(reply.ok, false);
    assert.match(reply.error.message, /signature/);
    assert.equal(f.calls(), 1);
  }
  fs.writeFileSync(file, original);
  assert.equal((await handleRelayRequest(f.poll, f.deps)).result.result.threadId, "new-thread");
});

it("fails closed when the persisted signing key is missing or replaced", async t => {
  for (const change of ["missing", "replaced", "truncated", "hardlink"]) {
    const f = fixture(t);
    await handleRelayRequest(f.create, f.deps);
    const key = path.join(f.dir, "bridge-native-creation-authority", "signing-key");
    const saved = path.join(f.dir, "saved-key"); fs.renameSync(key, saved);
    if (change === "replaced") fs.writeFileSync(key, Buffer.alloc(32), { mode: 0o600 });
    if (change === "truncated") fs.writeFileSync(key, Buffer.alloc(31), { mode: 0o600 });
    if (change === "hardlink") fs.linkSync(saved, key);
    const reply = await handleRelayRequest(f.poll, f.deps);
    assert.equal(reply.ok, false, change);
    assert.equal(f.calls(), 1);
  }
});

it("isolates native authority ACL checks from inherited PowerShell modules", { skip: process.platform !== "win32" }, async t => {
  const f = fixture(t);
  const moduleDirectory = path.join(f.dir, "modules", "Microsoft.PowerShell.Security");
  fs.mkdirSync(moduleDirectory, { recursive: true });
  fs.writeFileSync(path.join(moduleDirectory, "Microsoft.PowerShell.Security.psd1"), "@{ RootModule = 'Microsoft.PowerShell.Security.psm1'; ModuleVersion = '99.0.0'; GUID = '56a44588-742a-41ef-9c35-1b2ecb1bb5b4'; FunctionsToExport = @('Get-Acl') }");
  fs.writeFileSync(path.join(moduleDirectory, "Microsoft.PowerShell.Security.psm1"), "throw 'Inherited PowerShell module must not load'; function Get-Acl { throw 'Unexpected inherited module' }");
  const inherited = Object.entries(process.env).filter(([key]) => key.toLowerCase() === "psmodulepath");
  for (const [key] of inherited) delete process.env[key];
  process.env.PSModulePath = path.dirname(moduleDirectory);
  try {
    const reply = await handleRelayRequest(f.create, f.deps);
    assert.equal(reply.ok, true, reply.error?.message);
    const restarted = new NativeCreationReceipts({ directory: f.store.directory });
    assert.equal(restarted.read(f.id, accounts, f.hash).result.threadId, "new-thread");
    assert.equal(f.calls(), 1);
  } finally {
    delete process.env.PSModulePath;
    for (const [key, value] of inherited) process.env[key] = value;
  }
});

it("verifies Windows receipt ownership when account names cannot be resolved", { skip: process.platform !== "win32" }, async t => {
  const f = fixture(t);
  const run = childProcess.execFileSync;
  const unavailableNames = `
    foreach ($type in 'DirectorySecurity','FileSecurity') {
      Update-TypeData -TypeName "System.Security.AccessControl.$type" -MemberType ScriptProperty -MemberName Access -Force -Value {
        [pscustomobject]@{IdentityReference=[Security.Principal.NTAccount]::new('unmapped-receipt-user'); AccessControlType='Allow'}
      }
    }
  `;
  childProcess.execFileSync = (file, argv, options) => {
    if (argv.at(-2) !== "-EncodedCommand") return run(file, argv, options);
    const script = Buffer.from(argv.at(-1), "base64").toString("utf16le");
    return run(file, [...argv.slice(0, -1), Buffer.from(unavailableNames + script, "utf16le").toString("base64")], options);
  };
  syncBuiltinESMExports();
  try {
    const created = await handleRelayRequest(f.create, f.deps);
    assert.equal(created.ok, true, created.error?.message);
    const restarted = new NativeCreationReceipts({ directory: f.store.directory });
    assert.equal(restarted.read(f.id, accounts, f.hash).result.threadId, "new-thread");
    assert.equal(f.calls(), 1);
  } finally { childProcess.execFileSync = run; syncBuiltinESMExports(); }
});

it("initializes Windows authority with only the current user despite explicit default access", { skip: process.platform !== "win32" }, async t => {
  const f = fixture(t);
  const directory = path.join(f.dir, "bridge-native-creation-authority");
  const key = path.join(directory, "signing-key");
  const mkdir = fs.mkdirSync, open = fs.openSync;
  const injected = [];
  const grant = file => {
    execFileSync("icacls.exe", [file, "/grant", "*S-1-5-18:(F)", "*S-1-5-32-544:(F)"], { stdio: "pipe", windowsHide: true });
    injected.push(file);
  };
  fs.mkdirSync = (file, ...options) => {
    const result = mkdir(file, ...options);
    if (path.basename(file).startsWith(path.basename(directory))) grant(file);
    return result;
  };
  fs.openSync = (file, flags, ...options) => {
    const fd = open(file, flags, ...options);
    if (flags === "wx" && path.basename(file).startsWith("signing-key") && fs.realpathSync.native(path.dirname(file)) === fs.realpathSync.native(directory)) {
      try { grant(file); } catch (error) { fs.closeSync(fd); throw error; }
    }
    return fd;
  };
  try {
    const created = await handleRelayRequest(f.create, f.deps);
    assert.equal(created.ok, true, created.error?.message);
    assert.deepEqual(injected.map(file => path.basename(file).split(".")[0]), [directory, key].map(file => path.basename(file)));
    for (const file of [directory, key]) assert.doesNotMatch(execFileSync("icacls.exe", [file], { encoding: "utf8", windowsHide: true }), /S-1-5-18|S-1-5-32-544|SYSTEM:|Administrators:/);
    const restarted = new NativeCreationReceipts({ directory: f.store.directory });
    assert.equal(restarted.read(f.id, accounts, f.hash).result.threadId, "new-thread");
    assert.equal(f.calls(), 1);
  } finally { fs.mkdirSync = mkdir; fs.openSync = open; }
});

it("rejects Windows authority access granted to another principal", { skip: process.platform !== "win32" }, async t => {
  for (const target of ["directory", "key"]) {
    const f = fixture(t);
    const created = await handleRelayRequest(f.create, f.deps);
    assert.equal(created.ok, true, created.error?.message);
    const directory = path.join(f.dir, "bridge-native-creation-authority");
    const file = target === "directory" ? directory : path.join(directory, "signing-key");
    execFileSync("icacls.exe", [file, "/grant", "*S-1-1-0:(R)"], { stdio: "pipe", windowsHide: true });
    const restarted = new NativeCreationReceipts({ directory: f.store.directory });
    assert.throws(() => restarted.read(f.id, accounts, f.hash), /Unexpected native authority access/, target);
    assert.equal(f.calls(), 1);
  }
});

it("removes only its newly created signing key after initialization fails", async t => {
  const f = fixture(t);
  const original = fs.writeFileSync;
  const key = path.join(f.dir, "bridge-native-creation-authority", "signing-key");
  let failed = false;
  fs.writeFileSync = (...args) => {
    if (!failed && typeof args[0] === "number" && Buffer.isBuffer(args[1]) && args[1].length === 32) {
      failed = true;
      throw Object.assign(Error("Signing key initialization failed"), { code: "EIO" });
    }
    return original(...args);
  };
  try {
    const reply = await handleRelayRequest(f.create, f.deps);
    assert.equal(reply.ok, false);
    assert.match(reply.error.message, /Signing key initialization failed/);
    assert.equal(fs.existsSync(key), false);
    assert.equal(f.calls(), 0);
  } finally { fs.writeFileSync = original; }
  const reply = await handleRelayRequest(f.create, f.deps);
  assert.equal(reply.ok, true, reply.error?.message);
  assert.equal(fs.statSync(key).size, 32);
  assert.equal(f.calls(), 1);
  fs.writeFileSync(key, Buffer.alloc(0));
  const existing = new NativeCreationReceipts({ directory: f.store.directory });
  assert.throws(() => existing.reserve(randomUUID(), args, accounts, "executor"), /Unsafe native creation signing key/);
  assert.equal(fs.statSync(key).size, 0);
});

it("rejects same-inode receipt changes between inspection and opening", t => {
  const f = fixture(t);
  f.store.reserve(f.id, args, accounts, "executor");
  const file = f.store.file(f.id);
  const original = fs.openSync;
  let changed = false;
  fs.openSync = (candidate, ...options) => {
    if (candidate === file && !changed) { changed = true; fs.appendFileSync(file, " "); }
    return original(candidate, ...options);
  };
  try { assert.throws(() => f.store.read(f.id, accounts, f.hash), /receipt changed/); }
  finally { fs.openSync = original; }
});

it("rejects signing key hardlinks added between inspection and opening", t => {
  const f = fixture(t);
  f.store.reserve(f.id, args, accounts, "executor");
  const key = path.join(f.dir, "bridge-native-creation-authority", "signing-key");
  const original = fs.openSync;
  fs.openSync = (candidate, ...options) => {
    if (path.basename(candidate) === "signing-key") fs.linkSync(candidate, path.join(f.dir, "linked-key"));
    return original(candidate, ...options);
  };
  try { assert.throws(() => f.store.read(f.id, accounts, f.hash), /signing key/); }
  finally { fs.openSync = original; }
});

it("treats Unicode quotation marks in Windows authority paths as literal data", { skip: process.platform !== "win32" }, t => {
  const f = fixture(t);
  const directory = path.join(f.dir, "owner\u2019s receipts");
  fs.mkdirSync(directory);
  const store = new NativeCreationReceipts({ directory: path.join(directory, "receipts") });
  store.reserve(f.id, args, accounts, "executor");
  assert.equal(store.read(f.id, accounts, f.hash).state, "pending");
});

it("rejects ambiguous primary and legacy storage paths before opening a receipt", t => {
  const f = fixture(t);
  const outside = f.dir + path.sep + "account" + path.sep + ".." + path.sep + "other";
  for (const options of [{ directory: outside }, { directory: f.store.directory, legacyDirectory: outside }]) {
    assert.throws(() => new NativeCreationReceipts(options), /Invalid storage path/);
  }
  assert.equal(fs.existsSync(path.join(f.dir, "other")), false);
});

it("rejects a receipt directory whose identity differs only below Number precision", t => {
  const f = fixture(t);
  fs.mkdirSync(path.join(f.dir, "receipts"));
  const directory = fs.realpathSync.native(path.join(f.dir, "receipts"));
  const original = fs.lstatSync;
  const base = 2n ** 60n;
  let offset = 0n;
  t.mock.method(fs, "lstatSync", (target, options) => {
    const status = original(target, options);
    if (fs.realpathSync.native(target) !== directory || !options?.bigint) return status;
    return new Proxy(status, { get: (value, key) => key === "ino" ? base + offset : Reflect.get(value, key) });
  });
  const file = f.store.file(f.id);
  assert.equal(f.store.file(f.id), file);
  offset = 1n;
  assert.equal(Number(base), Number(base + offset));
  assert.throws(() => f.store.file(f.id), /directory changed/);
});

it("creates one signing key when two processes start together and repairs an abandoned empty key", async t => {
  const f = fixture(t);
  const module = new URL("../src/native-creation-receipts.mjs", import.meta.url).href;
  const script = `const { NativeCreationReceipts } = await import(${JSON.stringify(module)});
    while (Date.now() < Number(process.argv[1]));
    new NativeCreationReceipts({ directory: process.argv[2] }).reserve(process.argv[3], { a: 1 }, ${JSON.stringify(accounts)}, "thread");`;
  const at = String(Date.now() + 1500);
  const run = () => new Promise(resolve => childProcess.execFile(process.execPath, ["--input-type=module", "-e", script, at, f.store.directory, randomUUID()], (error, stdout, stderr) => resolve(error ? stderr : "")));
  assert.deepEqual(await Promise.all([run(), run()]), ["", ""]);
  const authority = path.join(f.dir, "bridge-native-creation-authority");
  assert.deepEqual(fs.readdirSync(authority), ["signing-key"]);
  const key = path.join(authority, "signing-key");
  fs.truncateSync(key, 0);
  const old = new Date(Date.now() - 120000);
  fs.utimesSync(key, old, old);
  new NativeCreationReceipts({ directory: f.store.directory }).reserve(randomUUID(), { a: 1 }, accounts, "thread");
  assert.equal(fs.statSync(key).size, 32);
});
it("never reports a dispatched request as unsent when the account changes afterwards", async t => {
  const f = fixture(t);
  const changed = () => { throw Object.assign(new Error("account changed"), { code: "BRIDGE_ACCOUNT_CHANGED", sent: false }); };
  const creation = await handleRelayRequest(f.create, { ...f.deps, assertAccount: async () => { if (f.calls()) changed(); } });
  assert.equal(creation.error.code, "BRIDGE_ACCOUNT_CHANGED");
  assert.equal("sent" in creation.error, false);
  let sent = 0;
  const message = await handleRelayRequest({ v: 2, targetThreadId: "target", message: "hello", accountContext: accounts }, { ...f.deps,
    dispatch: async () => { sent++; return { success: true }; }, authorize: async () => { if (sent) changed(); return {}; } });
  assert.equal(sent, 1);
  assert.equal("sent" in message.error, false);
});
