import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { claudeStartReceipts, handshakeReady, prepareClaudeDesktopStart } from "../../src/claude-desktop-start.mjs";
import { handshakeText } from "../../src/claude-desktop-open.mjs";
import { PeerEndpoint } from "../../src/peer-protocol.mjs";

function fixture(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "claude-desktop-start-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const project = path.join(root, "project");
  fs.mkdirSync(project);
  const cwd = path.join(project, "new", "Project A");
  const state = { clock: Date.now(), live: [], trusted: [], opened: [], saved: [], checked: [], messages: [], inbound: "accept" };
  const sender = { threadId: randomUUID(), turnId: randomUUID(), cwd: project, mode: "prompting" };
  const accounts = { claude: "c".repeat(64), codex: "a".repeat(64) };
  const args = { sender, cwd, target: "auto", message: "Private work payload", requestId: randomUUID(), accounts, account: { status: "verified" },
    rootPolicy: { enabled: false }, verifyCurrent() { if (state.changed) throw new Error("Account changed"); },
    async verifySender() { if (state.senderChanged) throw new Error("Sender changed"); } };
  const dependencies = {
    platform: "win32", receipts: claudeStartReceipts(path.join(root, "receipts")), now: () => state.clock, timeoutMs: 1500,
    async pause(ms) { state.clock += ms; state.tick?.(); },
    sessions: () => state.live, tasks: () => state.saved, checkProcess: session => state.checked.push(session.sessionId),
    inbound: () => ({ value: state.inbound, source: "user" }),
    context: session => ({ status: "matched", accountFingerprint: accounts.claude, taskId: "task-" + session.sessionId, title: "New", cwd: session.cwd, ...state.context }),
    transcript: () => ({ messages: state.messages }),
    trust(directory, options) {
      assert.equal(options.app, "claude");
      assert.equal(fs.statSync(directory).isDirectory(), true);
      options.recheck();
      state.trusted.push(directory);
      return { changed: true };
    },
    async open(input) {
      assert.deepEqual(Object.keys(input).sort(), input.resume ? ["cwd", "nonce", "resume", "verify"] : ["cwd", "nonce", "verify"]);
      await input.verify();
      state.opened.push(input);
      if (state.launch) return state.launch(input);
      connect(input);
      return { status: "submitted" };
    },
  };
  function connect(input, overrides) {
    state.live.push({ cwd, sessionId: randomUUID(), entrypoint: "claude-desktop", alive: true, startedAt: state.clock, activity: "idle", ...overrides });
    state.messages = [{ role: "user", text: handshakeText(input.nonce) }, { role: "assistant", text: "READY" }];
  }
  const start = (changes, deps) => prepareClaudeDesktopStart({ ...args, ...changes }, { ...dependencies, ...deps });
  return { root, cwd, project, args, state, dependencies, start, connect };
}

describe("Claude Desktop handshake", () => {
  it("recognizes the exact Desktop link wrapper and rejects modified or extra turns", () => {
    const nonce = randomUUID();
    const marker = handshakeText(nonce);
    const wrapped = '<pasted_content id="b0d2">\n' + marker + '\n</pasted_content id="b0d2">';
    const messages = text => [{ role: "user", text }, { role: "assistant", text: "READY" }];
    for (const exact of [marker, wrapped, wrapped.replaceAll("\n", "\r\n")]) assert.equal(handshakeReady(messages(exact), nonce), true);
    for (const other of [marker + " extra", wrapped.replace("b0d2", "cdef"), handshakeText(randomUUID()), "READY"]) {
      assert.equal(handshakeReady(messages(other), nonce), false);
    }
    assert.equal(handshakeReady([...messages(marker), { role: "user", text: "Another prompt" }], nonce), false);
    assert.equal(handshakeReady([{ role: "user", text: marker }, { role: "assistant", text: "Not ready" }], nonce), false);
  });

  it("creates and trusts a missing directory, verifies the new session and reserves just one message across retries", async t => {
    const { cwd, start, state, dependencies, args } = fixture(t);
    const first = await start();
    assert.deepEqual(first.info, { createdDirectory: true, createdSession: true, workspaceTrustUpdated: true, requestId: args.requestId });
    assert.deepEqual(state.trusted, [cwd]);
    assert.deepEqual(state.checked, [first.session.sessionId]);
    const retry = await start();
    assert.equal(retry.session.sessionId, first.session.sessionId);
    const msgId = randomUUID();
    await first.onPrepared(msgId);
    await assert.rejects(retry.onPrepared(randomUUID()), /reserved or changed/);
    const result = await start({ sender: { ...args.sender, turnId: randomUUID() } });
    assert.equal(result.duplicate.msgId, msgId);
    assert.equal(result.duplicate.sessionId, first.session.sessionId);
    assert.equal(state.opened.length, 1);
    assert.equal(state.trusted.length, 1);
    const contents = fs.readdirSync(dependencies.receipts.directory).map(file => fs.readFileSync(path.join(dependencies.receipts.directory, file), "utf8"));
    assert.equal(contents.length, 1);
    assert.equal(contents[0].includes(args.message), false);
    await assert.rejects(start({ message: "different work" }), { code: "CLAUDE_DESKTOP_START_CONFLICT" });
    await assert.rejects(start({ accounts: { ...args.accounts, claude: "b".repeat(64) } }), { code: "CLAUDE_DESKTOP_START_CONFLICT" });
    await assert.rejects(start({ cwd: path.join(cwd, "other") }), { code: "CLAUDE_DESKTOP_START_CONFLICT" });
    assert.equal(state.opened.length, 1);
  });

  it("a blocked retry cannot release the first sender's reservation during a delayed transcript write", async t => {
    const { start, args } = fixture(t);
    const first = await start();
    const retry = await start();
    const peer = new PeerEndpoint();
    const writes = [];
    peer.send = async (_socket, _text, { msgId }) => { writes.push(msgId); return msgId; };
    const send = started => peer.sendAndWait("fixture", args.message, {
      timeoutMs: 0, onPrepared: started.onPrepared, beforeSend: started.assertReady,
    });
    const { msgId } = await send(first);
    const blocked = await send(retry).catch(error => error);
    assert.equal(blocked.code, "PEER_REPLY_PENDING");
    assert.equal(blocked.sent, false);
    assert.equal(blocked.msgId, msgId);
    await retry.onUnsent(blocked.msgId);
    assert.equal((await start()).duplicate?.msgId, msgId);
    assert.deepEqual(writes, [msgId]);
  });

  it("keeps one pending handshake through timeout and reconnect, even with a late live session", async t => {
    const { start, state, connect } = fixture(t);
    state.launch = () => ({ status: "uncertain" });
    await assert.rejects(start(), { code: "CLAUDE_DESKTOP_HANDSHAKE_PENDING", sent: false });
    await assert.rejects(start(), { code: "CLAUDE_DESKTOP_HANDSHAKE_PENDING" });
    connect(state.opened[0]);
    const late = await start();
    assert.ok(late.session);
    assert.equal(state.opened.length, 1);
    assert.equal(state.trusted.length, 1);
    state.messages.push({ role: "user", text: "intervening edit" });
    assert.throws(late.assertReady, { code: "CLAUDE_DESKTOP_HANDSHAKE_CHANGED" });
    await assert.rejects(late.onPrepared(randomUUID()), { code: "CLAUDE_DESKTOP_HANDSHAKE_CHANGED" });
  });

  it("lets a cold Mac Desktop finish startup during the original request", async t => {
    const { start, state, connect } = fixture(t);
    const began = state.clock;
    state.launch = input => {
      connect(input, { activity: "busy" });
      state.tick = () => { if (state.clock - began >= 75000) state.live[0].activity = "idle"; };
      return { status: "submitted" };
    };
    const first = await start({}, { platform: "darwin", timeoutMs: undefined });
    assert.equal(first.session.sessionId, state.live[0].sessionId);
    assert.equal(state.opened.length, 1);
    assert.ok(state.clock - began >= 75000);
  });

  it("stops before reserving a first message when a slow Desktop request is cancelled", async t => {
    const { start, state } = fixture(t);
    const controller = new AbortController();
    state.launch = () => ({ status: "submitted" });
    state.tick = () => controller.abort();
    await assert.rejects(start({ signal: controller.signal }), { name: "AbortError" });
    assert.equal(state.opened.length, 1);
  });

  it("retains a request without an explicit UUID in the same sending turn", async t => {
    const { start, state } = fixture(t);
    const result = await start({ requestId: undefined });
    const msgId = randomUUID();
    await result.onPrepared(msgId);
    assert.equal((await start({ requestId: undefined })).duplicate.msgId, msgId);
    assert.equal(state.opened.length, 1);
  });

  it("preserves a Desktop trust confirmation across a delayed READY and a new sending turn", async t => {
    const { start, state, connect, args } = fixture(t);
    state.launch = () => ({ status: "submitted", trustConfirmed: true });
    await assert.rejects(start({}, { trust: () => ({ changed: false }) }), { code: "CLAUDE_DESKTOP_HANDSHAKE_PENDING" });
    connect(state.opened[0]);
    const retry = await start({ sender: { ...args.sender, turnId: randomUUID() } });
    assert.equal(retry.info.workspaceTrustUpdated, true);
    await retry.onPrepared(randomUUID());
    assert.equal((await start()).duplicate.workspaceTrustUpdated, true);
    assert.equal(state.opened.length, 1);
  });

  it("records a Desktop trust confirmation even when the parent Git repository was already trusted", async t => {
    const { start, state, connect } = fixture(t);
    state.launch = input => { connect(input); return { status: "submitted", trustConfirmed: true }; };
    const result = await start({}, { trust: () => ({ changed: false }) });
    assert.equal(result.info.workspaceTrustUpdated, true);
    await result.onPrepared(randomUUID());
    assert.equal((await start()).duplicate.workspaceTrustUpdated, true);
  });

  it("preserves the original receipt if a directory disappears or is replaced", async t => {
    const { cwd, start, state } = fixture(t);
    const initial = await start();
    await initial.onPrepared(randomUUID());
    fs.renameSync(cwd, cwd + "-old");
    await assert.rejects(start(), /missing or changed/);
    assert.equal(fs.existsSync(cwd), false);
    fs.mkdirSync(cwd);
    await assert.rejects(start(), /replaced/);
    assert.equal(state.opened.length, 1);
  });

  it("never creates a substitute for a live or unverified auto endpoint, while new requires a fresh identity", async t => {
    const { cwd, start, state, connect } = fixture(t);
    fs.mkdirSync(cwd, { recursive: true });
    connect({ nonce: randomUUID() });
    const other = state.live[0];
    assert.equal(await start(), null);
    assert.equal(state.opened.length, 0);
    const result = await start({ target: "new" });
    assert.notEqual(result.session.sessionId, other.sessionId);
    assert.equal(result.info.createdDirectory, false);
    assert.equal(state.opened.length, 1);
  });

  it("starts a session when the only live one belongs to another signed-in account, and never when its owner is unknown", async t => {
    const { root, cwd, start, state, connect, args, dependencies } = fixture(t);
    fs.mkdirSync(cwd, { recursive: true });
    connect({ nonce: randomUUID() });
    const foreign = state.live[0];
    const other = { status: "verified", fingerprint: "b".repeat(64), accountId: randomUUID(), root: path.join(root, "other-account") };
    const readAccounts = () => ({ claude: { status: "verified", fingerprint: args.accounts.claude, accountId: randomUUID(), root: path.join(root, "current-account") }, claudeProfiles: [other] });
    const context = session => session === foreign ? { status: "missing" } : dependencies.context(session);
    assert.equal(await start({}, { context, readAccounts }), null);
    assert.equal(state.opened.length, 0);
    const taskId = `local_${randomUUID()}`;
    const tasks = path.join(other.root, "claude-code-sessions", other.accountId, randomUUID());
    fs.mkdirSync(tasks, { recursive: true });
    fs.writeFileSync(path.join(tasks, `${taskId}.json`), JSON.stringify({ sessionId: taskId, cliSessionId: foreign.sessionId, cwd, title: "Other", isArchived: false }));
    const result = await start({}, { context, readAccounts });
    assert.ok(result, "the other account's session blocked the start");
    assert.notEqual(result.session.sessionId, foreign.sessionId);
    assert.equal(state.opened.length, 1);
  });

  it("stops before preparing an out-of-scope directory or a disallowed destination", async t => {
    const { start, root, state, cwd } = fixture(t);
    await assert.rejects(start({ cwd: path.join(root, "other") }), { code: "PROJECT_SCOPE_MISMATCH" });
    await assert.rejects(start({ rootPolicy: { enabled: true, mode: "pinned" } }), { code: "CLAUDE_DESKTOP_START_UNAVAILABLE" });
    await assert.rejects(start({}, { platform: "linux" }), { code: "CLAUDE_DESKTOP_START_UNAVAILABLE" });
    await assert.rejects(start({ requestId: "unknown" }), { code: "CLAUDE_DESKTOP_START_INVALID" });
    await assert.rejects(start({ message: "   " }), { code: "CLAUDE_DESKTOP_START_INVALID" });
    state.senderChanged = true;
    await assert.rejects(start(), /Sender changed/);
    state.senderChanged = false;
    for (const policy of ["hold", "refuse"]) {
      state.inbound = policy;
      await assert.rejects(start(), { code: "CLAUDE_RECIPIENT_INBOUND_POLICY" });
    }
    assert.equal(fs.existsSync(cwd), false);
    assert.equal(state.trusted.length + state.opened.length, 0);
  });

  it("waits through transient metadata and a busy acknowledgement before returning a recipient", async t => {
    const { start, state, connect } = fixture(t);
    state.launch = input => {
      connect(input, { activity: "busy" });
      state.context = { status: "missing" };
      return { status: "submitted" };
    };
    let count = 0;
    state.tick = () => {
      if (++count === 1) state.live[0].activity = "idle";
      else state.context = { status: "matched" };
    };
    const result = await start();
    assert.equal(count, 2);
    assert.equal(result.session.desktop.status, "matched");
    state.changed = true;
    await assert.rejects(result.onPrepared(randomUUID()), /Account changed/);
  });

  for (const scenario of ["wrong project", "CLI", "old process", "old task", "wrong account", "wrong marker", "busy", "unverified", "inactive"]) {
    it("withholds the work message for " + scenario, async t => {
      const { start, state, connect, project } = fixture(t);
      state.saved = [{ taskId: "task-old" }];
      state.launch = input => {
        connect(input);
        const row = state.live[0];
        if (scenario === "wrong project") row.cwd = project;
        if (scenario === "CLI") row.entrypoint = "cli";
        if (scenario === "old process") row.startedAt -= 1000;
        if (scenario === "old task") row.sessionId = "old";
        if (scenario === "wrong account") state.context = { accountFingerprint: "another" };
        if (scenario === "wrong marker") state.messages[0].text = handshakeText(randomUUID());
        if (scenario === "busy") row.activity = "busy";
        if (scenario === "unverified") state.context = { status: "missing" };
        if (scenario === "inactive") row.alive = false;
        return { status: "submitted" };
      };
      await assert.rejects(start(), { code: "CLAUDE_DESKTOP_HANDSHAKE_PENDING" });
      assert.equal(state.checked.length, 0);
      assert.equal(state.opened.length, 1);
    });
  }

  it("does not choose between matching endpoints", async t => {
    const { start, state, connect } = fixture(t);
    state.launch = input => { connect(input); connect(input); return { status: "submitted" }; };
    await assert.rejects(start(), { code: "CLAUDE_SESSION_AMBIGUOUS" });
  });

  it("respects a blocked Desktop preflight and allows a later retry only after no click was confirmed", async t => {
    const { start, state } = fixture(t);
    state.launch = () => ({ status: "blocked", reason: "existing_unsent_draft" });
    await assert.rejects(start(), { code: "CLAUDE_DESKTOP_HANDSHAKE_BLOCKED", sent: false });
    state.launch = null;
    const retried = await start();
    assert.ok(retried.session);
    assert.equal(state.opened.length, 2);
    assert.equal(state.opened[1].resume, true);
    assert.equal(state.opened[0].nonce, state.opened[1].nonce);
  });
});
