import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { readClaudeSshContext } from "../src/claude-ssh-context.mjs";
import { readTranscriptPermissionMode } from "../src/peer-protocol.mjs";
import { assertClaudeSenderContext, readClaudeSenderContext, requireClaudeSenderContext } from "../src/claude-sender-context.mjs";

const posix = process.platform !== "win32";
const uid = process.getuid?.();
const SESSION = "e82a0a65-b4ca-4669-a6ed-1d1bb21ec63e";
const HOST = "local_97bcea40-d494-4ba1-8328-8bc2c0a56723";

describe("Claude sessions opened over SSH", { skip: !posix }, () => {
  let root, cli, server, session, processes, options;

  const install = (...parts) => {
    const file = path.join(root, ...parts);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "", { mode: 0o755 });
    return file;
  };

  beforeEach(() => {
    root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "claude-ssh-")));
    cli = install(".claude", "remote", "ccd-cli", "2.1.353-486e426d459f");
    server = install(".claude", "remote", "srv", "b".repeat(40), "server");
    session = { pid: 200, entrypoint: "claude-desktop", alive: true, sessionId: SESSION, hostSessionId: HOST, cwd: root, processStart: "start" };
    processes = new Map([[200, { pid: 200, parentPid: 100, uid, executable: cli }], [100, { pid: 100, parentPid: 1, uid, executable: server }]]);
    options = { platform: "darwin", uid, configDir: path.join(root, ".claude"),
      readProcesses: async (pids) => pids.map((pid) => processes.get(pid)).filter(Boolean), readPermissionMode: () => "bypassPermissions" };
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  const sender = (overrides = {}) => ({
    account: { status: "verified", accountId: "host-account", fingerprint: "a".repeat(64) }, parentPid: 200,
    readAncestry: async () => [{ pid: 200, parentPid: 100, processStart: "start" }], listSessions: () => [session],
    readContext: () => ({ status: "missing" }), readSshContext: (entry) => readClaudeSshContext(entry, options), includePermissions: true, ...overrides,
  });

  it("verifies the sender without a local Desktop task and binds it to the host account", async () => {
    const verified = requireClaudeSenderContext(await readClaudeSenderContext(sender()));
    assert.equal(verified.taskId, HOST);
    assert.equal(verified.sessionId, SESSION);
    assert.equal(verified.cwd, root);
    assert.equal(verified.mode, "bypass");
    assert.equal(verified.accountFingerprint, "a".repeat(64));
    await assertClaudeSenderContext(verified, sender());
    processes.set(100, { ...processes.get(100), executable: cli });
    await assert.rejects(assertClaudeSenderContext(verified, sender()), { code: "CLAUDE_SENDER_CONTEXT_UNVERIFIED" });
  });

  it("does not override a contradictory or unreadable local task record", async () => {
    for (const context of [{ status: "mismatch" }, { status: "ambiguous" }, { status: "missing", diagnostic: { stage: "task_metadata", code: "SCAN_LIMIT" } }]) {
      const current = await readClaudeSenderContext(sender({ readContext: () => context, readSshContext: () => assert.fail("SSH evidence must not be consulted") }));
      assert.equal(current.status, "unavailable");
    }
  });

  it("refuses sessions that the SSH server did not start", async () => {
    const outside = install("elsewhere", "server");
    const cases = [
      () => processes.set(100, { ...processes.get(100), executable: outside }),
      () => processes.set(200, { ...processes.get(200), executable: outside }),
      () => processes.set(200, { ...processes.get(200), parentPid: 1 }),
      () => processes.set(200, { ...processes.get(200), uid: uid + 1 }),
      () => processes.set(100, { ...processes.get(100), uid: uid + 1 }),
      () => processes.delete(100),
      () => { options.uid = uid + 1; for (const [pid, entry] of processes) processes.set(pid, { ...entry, uid: uid + 1 }); },
      () => fs.chmodSync(server, 0o777),
      () => { fs.rmSync(server); fs.symlinkSync(outside, server); },
      () => { session.hostSessionId = "local_invalid"; },
      () => { delete session.hostSessionId; },
      () => { session.entrypoint = "cli"; },
      () => { session.cwd = path.join(root, "missing"); },
      () => { options.platform = "win32"; },
      () => { options.readProcesses = async () => { throw new Error("unavailable"); }; },
    ];
    const original = { processes: new Map(processes), session: { ...session }, options: { ...options } };
    for (const [index, change] of cases.entries()) {
      processes = new Map(original.processes);
      session = { ...original.session };
      options = { ...original.options };
      fs.rmSync(server, { force: true });
      fs.writeFileSync(server, "", { mode: 0o755 });
      assert.equal((await readClaudeSshContext(session, options)).status, "matched", `Baseline ${index}`);
      change();
      assert.equal((await readClaudeSshContext(session, options)).status, "missing", `Case ${index}`);
    }
  });

  it("leaves the permission class unknown when no current mode is recorded", async () => {
    options.readPermissionMode = () => null;
    assert.equal((await readClaudeSshContext(session, options)).permissionClass, null);
    options.readPermissionMode = () => "default";
    assert.equal((await readClaudeSshContext(session, options)).permissionClass, "prompting");
  });
});

it("reads the permission mode only from a transcript inside the projects path", (t) => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "claude-mode-")));
  const previous = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = root;
  t.after(() => {
    if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = previous;
    fs.rmSync(root, { recursive: true, force: true });
  });
  const row = JSON.stringify({ sessionId: SESSION, permissionMode: "bypassPermissions" }) + "\n";
  const inside = path.join(root, "projects", "-work-inside");
  const outside = path.join(root, "outside");
  for (const directory of [inside, outside]) fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(outside, SESSION + ".jsonl"), row);
  fs.symlinkSync(outside, path.join(root, "projects", "-work-linked"), process.platform === "win32" ? "junction" : "dir");
  assert.equal(readTranscriptPermissionMode(SESSION, "/work/linked"), null);
  fs.writeFileSync(path.join(inside, SESSION + ".jsonl"), row);
  assert.equal(readTranscriptPermissionMode(SESSION, "/work/inside"), "bypassPermissions");
});
