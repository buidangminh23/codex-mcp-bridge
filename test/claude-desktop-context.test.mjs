import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it, mock } from "node:test";

import { createClaudeDesktopDiscovery, readClaudeDesktopContext, readClaudeDesktopTasks } from "../src/claude-desktop-context.mjs";

const ORG = "11111111-1111-4111-8111-111111111111";
const USER = "22222222-2222-4222-8222-222222222222";
const OTHER_USER = "33333333-3333-4333-8333-333333333333";
const TASK = "local_44444444-4444-4444-8444-444444444444";
const OTHER_TASK = "local_55555555-5555-4555-8555-555555555555";
const SESSION = "abcdef01-6666-4666-8666-666666666666";
const OTHER_SESSION = "77777777-7777-4777-8777-777777777777";
const BRIDGE = "session_live";

let sandbox;
let root;
let cwd;
let session;

function writeTask(changes = {}, { taskId = TASK, account = USER, directory = root } = {}) {
  const location = path.join(directory, account, ORG);
  fs.mkdirSync(location, { recursive: true });
  const file = path.join(location, `${taskId}.json`);
  fs.writeFileSync(file, JSON.stringify({
    sessionId: taskId,
    cliSessionId: SESSION,
    bridgeSessionIds: [BRIDGE],
    cwd,
    title: "Exact native task title",
    isArchived: false,
    ...changes,
  }));
  return file;
}

function resolve(overrides = {}, options = {}) {
  return readClaudeDesktopContext({ ...session, ...overrides }, { root, ...options });
}

beforeEach(() => {
  sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "claude-desktop-context-"));
  root = path.join(sandbox, "metadata");
  cwd = path.join(sandbox, "project");
  fs.mkdirSync(cwd);
  session = { sessionId: SESSION, bridgeSessionId: BRIDGE, cwd };
});

afterEach(() => {
  mock.restoreAll();
  fs.rmSync(sandbox, { recursive: true, force: true });
});

describe("Claude Desktop task identity", () => {
  it("verifies a 100-task snapshot once for ten live sessions and refreshes it on the next operation", () => {
    const account = { status: "verified", accountId: USER, root: sandbox, fingerprint: "main" };
    const directory = path.join(sandbox, "claude-code-sessions");
    const sessions = [];
    for (let i = 0; i < 100; i++) {
      const taskId = `local_88888888-8888-4888-8888-${String(i).padStart(12, "0")}`;
      const cliSessionId = `session-${i}`;
      writeTask({ cliSessionId, bridgeSessionIds: [] }, { directory, taskId });
      if (i < 10) sessions.push({ cwd, sessionId: cliSessionId, taskId });
    }
    const reads = mock.method(fs, "readSync");
    const snapshot = createClaudeDesktopDiscovery();
    for (const live of sessions) assert.equal(snapshot.readContext(live, account).taskId, live.taskId);
    assert.equal(snapshot.readTasks(account).length, 100);
    assert.equal(reads.mock.callCount(), 200);
    writeTask({ cliSessionId: sessions[0].sessionId, bridgeSessionIds: [], isArchived: true }, { directory, taskId: sessions[0].taskId });
    assert.equal(snapshot.readContext(sessions[0], account).status, "matched");
    assert.equal(readClaudeDesktopContext(sessions[0], { account }).status, "mismatch");
    assert.equal(createClaudeDesktopDiscovery().readContext(sessions[0], account).status, "mismatch");
  });

  it("keeps account metadata and failed reads isolated within a listing", () => {
    const directory = path.join(sandbox, "claude-code-sessions");
    const main = { status: "verified", accountId: USER, root: sandbox, fingerprint: "main" };
    const other = { ...main, accountId: OTHER_USER, fingerprint: "other" };
    writeTask({}, { directory });
    const invalid = writeTask({}, { directory, account: OTHER_USER, taskId: OTHER_TASK });
    fs.writeFileSync(invalid, "{");
    const snapshot = createClaudeDesktopDiscovery();
    assert.equal(snapshot.readContext(session, main).taskId, TASK);
    assert.equal(snapshot.readContext(session, other).diagnostic.code, "UNREADABLE_METADATA");
    assert.deepEqual(snapshot.readTasks(other), []);
    writeTask({}, { directory, account: OTHER_USER, taskId: OTHER_TASK });
    assert.equal(snapshot.readContext(session, other).status, "mismatch");
    assert.equal(createClaudeDesktopDiscovery().readContext(session, other).taskId, OTHER_TASK);
  });

  it("discovers exact live identities when task history exceeds 32 MiB", () => {
    writeTask();
    const padding = "x".repeat(1024 * 1024);
    for (let index = 0; index < 33; index += 1) {
      const taskId = `local_88888888-8888-4888-8888-${String(index).padStart(12, "0")}`;
      writeTask({ cliSessionId: `old-${index}`, bridgeSessionIds: [], isArchived: true, remoteMcpServersConfig: { padding } }, { taskId });
    }
    const tasks = readClaudeDesktopTasks({ root });
    assert.equal(tasks.length, 34);
    assert.ok(JSON.stringify(tasks).length < 32 * 1024);
    assert.equal(resolve().status, "matched");
    writeTask({}, { taskId: OTHER_TASK });
    assert.equal(resolve().status, "ambiguous");
  });

  it("lists an account-scoped baseline without leaking native task configuration", () => {
    writeTask({ remoteMcpServersConfig: { token: "must-never-appear" } });
    writeTask({}, { taskId: OTHER_TASK, account: OTHER_USER });
    const tasks = readClaudeDesktopTasks({ root, account: { status: "verified", accountId: USER, root: sandbox } });
    assert.deepEqual(tasks.map((task) => task.taskId), [TASK]);
    assert.equal(tasks[0].fileTaskId, TASK);
    assert.doesNotMatch(JSON.stringify(tasks), /must-never-appear|remoteMcpServersConfig/);
    assert.throws(() => readClaudeDesktopTasks({ root, account: { status: "signed_out" } }), /not verified/);
  });
  it("returns only the native identity, exact title, canonical cwd and permission mode for an exact match", () => {
    writeTask({ remoteMcpServersConfig: { token: "must-never-appear" }, permissionMode: "bypassPermissions" });
    const actual = resolve();
    assert.deepEqual(actual, {
      status: "matched", taskId: TASK, title: "Exact native task title", cwd: fs.realpathSync.native(cwd),
      permissionMode: "bypassPermissions", permissionClass: "bypass",
      reason: "Exact live CLI session identity and canonical project directory match one active native Desktop task.",
    });
    assert.doesNotMatch(JSON.stringify(actual), /must-never-appear|metadata|remoteMcpServersConfig/);
  });

  /**
   * Claude's inbound parity gate groups bypassPermissions (and plan, only when
   * bypass is available) as one class and every other mode as prompting. The
   * Desktop record's permissionMode is the only recipient-side evidence the
   * bridge has, so it is reported verbatim with the derived class, and an
   * unknown or ambiguous mode yields no class rather than a guess.
   */
  it("reports the task's permission mode and its Claude parity class", () => {
    for (const [mode, expectedClass] of [["bypassPermissions", "bypass"], ["default", "prompting"], ["acceptEdits", "prompting"], ["auto", "prompting"], ["dontAsk", "prompting"], ["plan", null], ["", null], [42, null], [undefined, null], ["bypass\u0001Permissions", null], ["x".repeat(65), null], ["mode with space", null]]) {
      writeTask(mode === undefined ? {} : { permissionMode: mode });
      const actual = resolve();
      assert.equal(actual.status, "matched", String(mode));
      assert.equal(actual.permissionMode, typeof mode === "string" && /^[A-Za-z]{1,64}$/.test(mode) ? mode : null, String(mode));
      assert.equal(actual.permissionClass, expectedClass, String(mode));
    }
    writeTask({ permissionMode: "bypassPermissions", isArchived: true });
    const unmatched = resolve();
    assert.notEqual(unmatched.status, "matched");
    assert.equal(unmatched.permissionMode, null);
    assert.equal(unmatched.permissionClass, null);
  });

  it("can map an exact CLI session before the registry advertises a bridge ID", () => {
    writeTask();
    assert.equal(resolve({ bridgeSessionId: undefined }).status, "matched");
  });

  it("does not use names, title similarity or a shared project as identity", () => {
    writeTask({ cliSessionId: OTHER_SESSION, bridgeSessionIds: [] });
    assert.equal(resolve({ name: "Exact native task title" }).status, "missing");
    writeTask();
    assert.equal(resolve({ sessionId: ` ${SESSION}`, bridgeSessionId: undefined }).status, "missing");
    assert.equal(resolve({ sessionId: SESSION.toUpperCase(), bridgeSessionId: undefined }).status, "missing");
    assert.equal(resolve({ sessionId: SESSION.slice(0, 8), bridgeSessionId: undefined }).status, "missing");
  });

  it("rejects a stale CLI ID even when the old bridge identity matches", () => {
    writeTask({ cliSessionId: OTHER_SESSION });
    const actual = resolve();
    assert.equal(actual.status, "mismatch");
    assert.match(actual.reason, /different CLI session/);
    assert.equal(actual.taskId, null);
  });

  it("rejects missing or conflicting bridge corroboration", () => {
    const file = writeTask({ bridgeSessionIds: [] });
    assert.equal(resolve().status, "mismatch");
    fs.unlinkSync(file);
    writeTask({ bridgeSessionIds: ["session_other"] });
    writeTask({ cliSessionId: OTHER_SESSION }, { taskId: OTHER_TASK });
    assert.equal(resolve().status, "mismatch");
  });

  it("rejects multiple live mappings instead of choosing the newest record", () => {
    writeTask({ lastFocusedAt: 1 });
    writeTask({ lastFocusedAt: 999999 }, { taskId: OTHER_TASK });
    assert.equal(resolve().status, "ambiguous");
  });

  it("rejects copies across accounts even when their native task IDs are identical", () => {
    writeTask();
    writeTask({}, { account: OTHER_USER });
    assert.equal(resolve().status, "ambiguous");
  });

  it("rejects a copied native ID attached to another CLI ID", () => {
    writeTask();
    writeTask({ cliSessionId: OTHER_SESSION, bridgeSessionIds: [] }, { account: OTHER_USER });
    assert.equal(resolve().status, "ambiguous");
  });

  it("rejects mismatched task IDs and metadata filenames", () => {
    writeTask({ sessionId: OTHER_TASK });
    assert.equal(resolve().status, "mismatch");
  });

  it("does not silently choose an active copy over an archived duplicate", () => {
    writeTask();
    writeTask({ isArchived: true }, { taskId: OTHER_TASK });
    assert.equal(resolve().status, "ambiguous");
  });

  it("blocks archived records and unknown archive state", () => {
    const file = writeTask({ isArchived: true });
    assert.match(resolve().reason, /archived/);
    fs.unlinkSync(file);
    writeTask({ isArchived: undefined });
    assert.equal(resolve().status, "mismatch");
  });

  it("requires an existing exact canonical directory", () => {
    writeTask();
    const elsewhere = path.join(sandbox, "other-project");
    fs.mkdirSync(elsewhere);
    assert.equal(resolve({ cwd: elsewhere }).status, "mismatch");
    assert.equal(resolve({ cwd: path.join(sandbox, "gone") }).status, "mismatch");
    assert.equal(resolve({ cwd: "project" }).status, "mismatch");
  });

  it("accepts a symlink to the same project after canonicalization", () => {
    writeTask();
    const alias = path.join(sandbox, "project-alias");
    fs.symlinkSync(cwd, alias, process.platform === "win32" ? "junction" : "dir");
    assert.equal(resolve({ cwd: alias }).status, "matched");
  });

  it("blocks absent, invalid and unsafe display titles", () => {
    for (const title of [undefined, "", "  ", "injected\nline", "x".repeat(1025)]) {
      writeTask({ title });
      const actual = resolve();
      assert.equal(actual.status, "mismatch");
      assert.equal(actual.title, null);
    }
  });

  it("distinguishes absent metadata from an inaccessible session directory", t => {
    writeTask();
    const stat = fs.lstatSync;
    t.mock.method(fs, "existsSync", () => false);
    t.mock.method(fs, "lstatSync", (file, ...args) => {
      if (file === root) throw Object.assign(new Error("denied"), { code: "EACCES" });
      return stat(file, ...args);
    });
    const context = resolve();
    assert.equal(context.status, "mismatch");
    assert.equal(context.diagnostic.code, "UNREADABLE_METADATA");
  });

  it("returns a clear missing result when no metadata or live ID exists", () => {
    assert.equal(resolve().status, "missing");
    assert.equal(resolve({ sessionId: undefined }).status, "missing");
    writeTask();
    assert.equal(resolve({ bridgeSessionId: 123 }).status, "mismatch");
  });

  it("fails closed when a possible duplicate record cannot be read", () => {
    writeTask();
    const file = writeTask({}, { taskId: OTHER_TASK });
    fs.writeFileSync(file, "{");
    const actual = resolve();
    assert.equal(actual.status, "mismatch");
    assert.doesNotMatch(actual.reason, new RegExp(OTHER_TASK));
  });

  it("rejects a record replaced after its contents were read", () => {
    writeTask();
    const original = fs.readdirSync;
    let rootReads = 0;
    mock.method(fs, "readdirSync", (...args) => {
      if (args[0] === root && ++rootReads === 2) writeTask({ cliSessionId: OTHER_SESSION });
      return original(...args);
    });
    assert.equal(resolve().status, "mismatch");
  });

  it("restarts the complete identity snapshot after an unrelated task changes once", () => {
    writeTask();
    writeTask({ cliSessionId: OTHER_SESSION, bridgeSessionIds: [] }, { taskId: OTHER_TASK });
    const original = fs.readdirSync;
    let rootReads = 0;
    mock.method(fs, "readdirSync", (...args) => {
      if (args[0] === root && ++rootReads === 2) {
        writeTask({ cliSessionId: OTHER_SESSION, bridgeSessionIds: [], title: "Updated unrelated task" }, { taskId: OTHER_TASK });
      }
      return original(...args);
    });
    assert.equal(resolve().status, "matched");
    assert.equal(rootReads, 4);
  });

  it("bounds retries when unrelated metadata keeps changing", () => {
    writeTask();
    writeTask({ cliSessionId: OTHER_SESSION, bridgeSessionIds: [] }, { taskId: OTHER_TASK });
    const original = fs.readdirSync;
    let rootReads = 0;
    mock.method(fs, "readdirSync", (...args) => {
      if (args[0] === root && ++rootReads % 2 === 0) {
        writeTask({ cliSessionId: OTHER_SESSION, bridgeSessionIds: [], title: `Update ${rootReads}` }, { taskId: OTHER_TASK });
      }
      return original(...args);
    });
    const actual = resolve();
    assert.equal(actual.status, "mismatch");
    assert.deepEqual(actual.diagnostic, { stage: "task_metadata", code: "METADATA_CHANGED" });
    assert.equal(rootReads, 6);
  });

  it("rejects an archived sender after restarting a changed snapshot", () => {
    writeTask();
    const original = fs.readdirSync;
    let rootReads = 0;
    mock.method(fs, "readdirSync", (...args) => {
      if (args[0] === root && ++rootReads === 2) writeTask({ isArchived: true });
      return original(...args);
    });
    assert.equal(resolve().status, "mismatch");
    assert.equal(rootReads, 4);
  });

  /**
   * A same-size rewrite inside one filesystem timestamp tick leaves every stat
   * field unchanged, which is what made this detection flaky on Windows CI.
   * Freezing lstat to its first answer reproduces that deterministically, so
   * only the byte comparison can still notice the replacement.
   */
  it("rejects a same-size rewrite that leaves every stat field unchanged", () => {
    writeTask();
    const originalReaddir = fs.readdirSync;
    const originalLstat = fs.lstatSync;
    const frozen = new Map();
    let rootReads = 0;
    mock.method(fs, "lstatSync", (target, ...rest) => {
      const stat = originalLstat(target, ...rest);
      if (!frozen.has(target)) frozen.set(target, stat);
      return frozen.get(target);
    });
    mock.method(fs, "readdirSync", (...args) => {
      if (args[0] === root && ++rootReads === 2) writeTask({ cliSessionId: OTHER_SESSION });
      return originalReaddir(...args);
    });
    assert.equal(resolve().status, "mismatch");
  });

  it("rejects a duplicate task created while the metadata snapshot is being inspected", () => {
    writeTask();
    const original = fs.readdirSync;
    let rootReads = 0;
    mock.method(fs, "readdirSync", (...args) => {
      if (args[0] === root && ++rootReads === 2) writeTask({}, { taskId: OTHER_TASK });
      return original(...args);
    });
    assert.equal(resolve().status, "ambiguous");
  });

  it("bounds metadata reads", () => {
    const file = writeTask();
    fs.truncateSync(file, 4 * 1024 * 1024 + 1);
    const actual = resolve();
    assert.equal(actual.status, "mismatch");
    assert.match(actual.reason, /4 MiB per-file limit/);
  });

  it("bounds retained identity data independently of discarded task configuration", () => {
    const title = "x".repeat(1024 * 1024);
    for (let index = 0; index < 33; index += 1) {
      const taskId = `local_88888888-8888-4888-8888-${String(index).padStart(12, "0")}`;
      writeTask({ title }, { taskId });
    }
    assert.throws(() => readClaudeDesktopTasks({ root }), /identity limit/);
    assert.match(resolve().reason, /32 MiB retained-data limit/);
  });

  it("rejects symbolic metadata files", (t) => {
    const file = writeTask();
    fs.unlinkSync(file);
    const unrelated = path.join(sandbox, "unrelated.json");
    fs.writeFileSync(unrelated, "{}");
    try { fs.symlinkSync(unrelated, file); }
    catch (error) {
      if (process.platform === "win32" && ["EPERM", "EACCES"].includes(error.code)) return t.skip("Windows does not grant file symlink creation");
      throw error;
    }
    assert.equal(resolve().status, "mismatch");
  });

  it("scopes repeated account switches to the first metadata directory level", () => {
    writeTask({ title: "Account A" });
    writeTask({ title: "Account B" }, { account: OTHER_USER });
    for (const [accountId, title] of [[USER, "Account A"], [OTHER_USER, "Account B"], [USER, "Account A"]]) {
      const account = { status: "verified", accountId, fingerprint: accountId, root: sandbox };
      const actual = resolve({}, { account });
      assert.equal(actual.status, "matched");
      assert.equal(actual.title, title);
      assert.equal(actual.accountFingerprint, accountId);
    }
  });

  it("ignores malformed old-account metadata without accepting its live session", () => {
    writeTask();
    const oldFile = writeTask({ cliSessionId: OTHER_SESSION }, { account: OTHER_USER });
    fs.writeFileSync(oldFile, "{");
    const account = { status: "verified", accountId: USER, fingerprint: USER, root: sandbox };
    assert.equal(resolve({}, { account }).status, "matched");
    assert.notEqual(resolve({ sessionId: OTHER_SESSION }, { account }).status, "matched");
  });

  it("does not resolve lingering processes when the account has signed out", () => {
    writeTask();
    assert.equal(resolve({}, { account: { status: "signed_out", root: sandbox } }).status, "missing");
  });
});

describe("Claude Desktop metadata locations", () => {
  for (const platform of ["darwin", "win32", "linux"]) {
    it(`resolves the ${platform} location without reading the real user home`, () => {
      const config = path.join(sandbox, "config");
      const env = { HOME: sandbox, USERPROFILE: sandbox, APPDATA: config, XDG_CONFIG_HOME: config };
      const directory = platform === "darwin"
        ? path.join(sandbox, "Library", "Application Support", "Claude", "claude-code-sessions")
        : path.join(config, "Claude", "claude-code-sessions");
      writeTask({}, { directory });
      assert.equal(readClaudeDesktopContext(session, { platform, env }).status, "matched");
    });
  }

  it("uses the standard Linux and Windows home fallbacks", () => {
    for (const platform of ["linux", "win32"]) {
      const config = platform === "linux" ? [".config"] : ["AppData", "Roaming"];
      const directory = path.join(sandbox, ...config, "Claude", "claude-code-sessions");
      writeTask({}, { directory });
      assert.equal(readClaudeDesktopContext(session, { platform, env: { HOME: sandbox } }).status, "matched");
    }
  });
});
