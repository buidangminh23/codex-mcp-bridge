import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { handshakeText } from "../src/claude-desktop-open.mjs";
import { claudeStartReceipts, prepareClaudeDesktopStart } from "../src/claude-desktop-start.mjs";

const digest = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");

function fixture(t) {
  const directory = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "desktop-start-")));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const cwd = path.join(directory, "project");
  const receiptDirectory = path.join(directory, "receipts");
  fs.mkdirSync(cwd);
  const input = { target: "new", cwd, message: "work", requestId: randomUUID(), sender: { threadId: "t", turnId: "u", cwd, mode: "bypass" },
    accounts: { claude: "a", codex: "b" }, account: {}, rootPolicy: { enabled: false, assert: value => fs.realpathSync.native(value), allows: () => true },
    verifyCurrent() {}, async verifySender() {} };
  const dependencies = { receipts: claudeStartReceipts(receiptDirectory), platform: "win32", open: async () => ({ status: "submitted", reason: "fixture" }),
    trust: () => ({ changed: false }), sessions: () => [], tasks: () => [], timeoutMs: 50, pause: async () => {}, inbound: () => ({ value: "accept", source: "user" }) };
  return { cwd, receiptDirectory, input, dependencies };
}

test("a draft lock abandoned by a stopped bridge does not block later sessions", async t => {
  const f = fixture(t);
  fs.mkdirSync(f.receiptDirectory, { mode: 0o700 });
  const lock = path.join(f.receiptDirectory, `${digest("claude-desktop-draft")}.lock`);
  let opened = 0;
  const open = async () => { opened++; return { status: "submitted", reason: "fixture" }; };
  fs.writeFileSync(lock, "");
  await assert.rejects(prepareClaudeDesktopStart(f.input, { ...f.dependencies, open }));
  assert.equal(opened, 0);
  const old = new Date(Date.now() - 11 * 60 * 1000);
  fs.utimesSync(lock, old, old);
  await prepareClaudeDesktopStart(f.input, { ...f.dependencies, open }).catch(() => {});
  assert.equal(opened, 1);
  assert.equal(fs.existsSync(lock), false);
});

test("a message that was never sent releases its reserved session receipt", async t => {
  const f = fixture(t);
  let nonce;
  const session = { pid: 1, name: "s", sessionId: randomUUID(), cwd: f.cwd, alive: true, entrypoint: "claude-desktop", status: "idle", startedAt: Date.now() + 60000 };
  const started = await prepareClaudeDesktopStart(f.input, { ...f.dependencies,
    open: async value => { nonce = value.nonce; return { status: "submitted", reason: "fixture" }; },
    sessions: () => nonce ? [session] : [], tasks: () => nonce ? [{ sessionId: session.sessionId, taskId: "task", cwd: f.cwd }] : [],
    context: () => ({ status: "matched", taskId: "task", accountFingerprint: "a" }), checkProcess: () => {},
    transcript: () => ({ messages: [{ role: "user", text: handshakeText(nonce) }, { role: "assistant", text: "READY" }] }) });
  const file = path.join(f.receiptDirectory, fs.readdirSync(f.receiptDirectory).find(name => name.endsWith(".json")));
  const state = () => JSON.parse(fs.readFileSync(file, "utf8"));
  const msgId = randomUUID();
  await started.onPrepared(msgId);
  assert.equal(state().state, "reserved");
  await started.onUnsent(randomUUID());
  assert.equal(state().state, "reserved");
  await started.onUnsent(msgId);
  assert.equal(state().state, "pending");
  assert.equal(state().msgId, undefined);
});

test("reports the error Claude answered with instead of an endless pending handshake", async t => {
  const f = fixture(t);
  let nonce, opened = 0;
  const text = "You've hit your 5-hour limit · resets 9:30pm";
  const session = { pid: 1, name: "s", sessionId: randomUUID(), cwd: f.cwd, alive: true, entrypoint: "claude-desktop", status: "idle", startedAt: Date.now() + 60000 };
  const reply = { role: "assistant", text, apiError: true };
  const dependencies = { ...f.dependencies,
    open: async value => { opened++; nonce = value.nonce; return { status: "submitted", reason: "fixture" }; },
    sessions: () => nonce ? [session] : [],
    transcript: () => ({ messages: [{ role: "user", text: handshakeText(nonce) }, reply] }) };
  const failure = error => error.code === "CLAUDE_DESKTOP_RECIPIENT_API_ERROR" && error.sent === false
    && error.message.includes(text) && error.message.includes("new requestId");
  await assert.rejects(prepareClaudeDesktopStart(f.input, dependencies), failure);
  await assert.rejects(prepareClaudeDesktopStart(f.input, dependencies), failure);
  assert.equal(opened, 1);
  delete reply.apiError;
  await assert.rejects(prepareClaudeDesktopStart(f.input, dependencies), { code: "CLAUDE_DESKTOP_HANDSHAKE_PENDING" });
});

test("a desktop that could not be opened leaves the request retryable", async t => {
  const f = fixture(t);
  let attempts = 0;
  const open = async () => { if (++attempts === 1) throw new Error("open failed"); return { status: "submitted", reason: "fixture" }; };
  await assert.rejects(prepareClaudeDesktopStart(f.input, { ...f.dependencies, open }), /open failed/);
  await prepareClaudeDesktopStart(f.input, { ...f.dependencies, open }).catch(() => {});
  assert.equal(attempts, 2);
});

test("prepareClaudeDesktopStart forwards the selected Windows account root to open", async t => {
  const f = fixture(t);
  const roots = [
    "C:\\Users\\<user>\\AppData\\Local\\Claude-Data\\claude_pzs8sxrjxfjjc",
    "C:\\Users\\<user>\\AppData\\Local\\Packages\\Claude_pzs8sxrjxfjjc\\LocalCache\\Roaming\\Claude-Acc2",
  ];
  for (const root of roots) {
    const received = [];
    const open = async (input) => {
      received.push(input.root);
      return { status: "blocked", reason: "account_window_closed" };
    };
    await assert.rejects(
      prepareClaudeDesktopStart({ ...f.input, requestId: randomUUID(), account: { root } }, { ...f.dependencies, open }),
      { code: "CLAUDE_DESKTOP_HANDSHAKE_BLOCKED" }
    );
    assert.deepEqual(received, [root]);
  }
});
