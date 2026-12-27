import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { it } from "node:test";
import { readClaudeAccountContext, readClaudeAccountProfiles } from "../src/desktop-account-context.mjs";
import { assertAccountIdentity, matchClaudeAccount, namedClaudeAccounts, requireBridgeAccounts, sameAccountIdentity, selectClaudeAccount, selectNamedClaudeAccount } from "../src/bridge-account-context.mjs";
import { readClaudeSenderContext } from "../src/claude-sender-context.mjs";

const IDS = ["11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222", "33333333-3333-4333-8333-333333333333"];
const codex = { status: "verified", fingerprint: "c".repeat(64) };

function sandbox(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "claude-profiles-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const write = (name, id, signedIn = true) => {
    const root = path.join(home, name);
    fs.mkdirSync(root, { recursive: true });
    fs.writeFileSync(path.join(root, "config.json"), JSON.stringify({ lastKnownAccountUuid: id, windowSizeWasSignedIn: signedIn }));
    return root;
  };
  const primary = write("Claude", IDS[0]);
  return { home, write, read: () => ({ claude: readClaudeAccountContext({ root: primary }), codex, claudeProfiles: readClaudeAccountProfiles({ parents: [home] }) }) };
}

const caller = (accounts, owners, extra = {}) => readClaudeSenderContext({
  account: accounts.claude, profiles: accounts.claudeProfiles, parentPid: 10,
  listSessions: () => [{ entrypoint: "claude-desktop", alive: true, pid: 10, sessionId: "cli", cwd: "C:\\work", processStart: "start" }],
  readAncestry: async () => [{ pid: 10, parentPid: 0, processStart: "start" }],
  readContext: (_session, { account }) => owners.includes(account.accountId) ? { status: "matched", taskId: `task-${account.accountId}`, cwd: "C:\\work", accountFingerprint: account.fingerprint } : { status: "missing" },
  readSshContext: async () => ({ status: "missing" }), ...extra,
});

it("discovers every signed-in Claude window and ignores signed-out or unrelated directories", (t) => {
  const box = sandbox(t);
  box.write("Claude-Acc2", IDS[1]);
  box.write("Claude-Acc3", IDS[2]);
  box.write("Claude-Old", IDS[2], false);
  box.write("Other-App", IDS[2]);
  fs.mkdirSync(path.join(box.home, "Claude-Empty"));
  assert.deepEqual(box.read().claudeProfiles.map((account) => account.accountId), [IDS[1], IDS[2]]);
});

it("verifies a caller in the first, second and third account under its own identity", async (t) => {
  const box = sandbox(t);
  box.write("Claude-Acc2", IDS[1]);
  box.write("Claude-Acc3", IDS[2]);
  const accounts = box.read();
  const seen = new Set();
  for (const id of IDS) {
    const sender = await caller(accounts, [id]);
    assert.equal(sender.status, "verified");
    assert.equal(sender.taskId, `task-${id}`);
    const identity = requireBridgeAccounts(selectClaudeAccount(accounts, sender.accountFingerprint));
    assert.equal(identity.claude, sender.accountFingerprint);
    assert.doesNotThrow(() => assertAccountIdentity(identity, accounts));
    seen.add(identity.claude);
  }
  assert.equal(seen.size, 3);
});

it("refuses an unknown caller, a caller claimed twice and an account that signed out", async (t) => {
  const box = sandbox(t);
  box.write("Claude-Acc2", IDS[1]);
  box.write("Claude-Acc3", IDS[2]);
  const accounts = box.read();
  assert.equal((await caller(accounts, [])).status, "unavailable");
  assert.equal((await caller(accounts, [IDS[1], IDS[2]])).status, "ambiguous");
  const identity = requireBridgeAccounts(selectClaudeAccount(accounts, accounts.claudeProfiles[0].fingerprint));
  box.write("Claude-Acc2", IDS[1], false);
  assert.equal(sameAccountIdentity(identity, box.read()), false);
  assert.throws(() => assertAccountIdentity(identity, box.read()), { code: "BRIDGE_ACCOUNT_CHANGED" });
});

it("does not replace a mismatched or unreadable first-account record with another account", async (t) => {
  const box = sandbox(t);
  box.write("Claude-Acc2", IDS[1]);
  const sender = await caller(box.read(), [], { readContext: (_session, { account }) => account.accountId === IDS[0] ? { status: "mismatch" } : { status: "matched", taskId: "task", cwd: "C:\\work" } });
  assert.equal(sender.status, "unavailable");
});

it("requires one account owner on both sides even when a matching profile was selected", async (t) => {
  const box = sandbox(t);
  box.write("Claude-Acc2", IDS[1]);
  box.write("Claude-Acc3", IDS[2]);
  const accounts = box.read();
  const selected = selectClaudeAccount(accounts, accounts.claudeProfiles[0].fingerprint);
  for (const current of [accounts, selected]) {
    for (const owners of [[IDS[0], IDS[1]], [IDS[1], IDS[2]], IDS]) {
      assert.equal((await caller(current, owners)).status, "ambiguous");
      const read = (_session, account) => ({ status: owners.includes(account.accountId) ? "matched" : "missing" });
      assert.equal(matchClaudeAccount(current, {}, read), null);
    }
    assert.equal((await caller(current, [IDS[0]])).accountFingerprint, accounts.claude.fingerprint);
  }
});

it("retains each profile exactly once when selecting a secondary window", (t) => {
  const box = sandbox(t);
  box.write("Claude-Acc2", IDS[1]);
  box.write("Claude-Acc3", IDS[2]);
  const accounts = box.read();
  const secondary = selectClaudeAccount(accounts, accounts.claudeProfiles[0].fingerprint);
  assert.deepEqual(secondary.claudeProfiles, [accounts.claude, accounts.claudeProfiles[1]]);
  assert.equal(selectClaudeAccount(secondary, accounts.claude.fingerprint).claude, accounts.claude);
  assert.equal(accounts.claude.accountId, IDS[0]);
});

it("maps a receiving session to the account that owns it", (t) => {
  const box = sandbox(t);
  box.write("Claude-Acc2", IDS[1]);
  const accounts = box.read();
  const owner = (id) => (_session, account) => ({ status: account.accountId === id ? "matched" : "missing" });
  assert.equal(matchClaudeAccount(accounts, {}, owner(IDS[1])).account.accountId, IDS[1]);
  assert.equal(matchClaudeAccount(accounts, {}, owner(IDS[0])).account.accountId, IDS[0]);
  assert.equal(matchClaudeAccount(accounts, {}, owner(IDS[2])), null);
});

it("names each account window and selects one by name or fingerprint", (t) => {
  const box = sandbox(t);
  box.write("Claude-Acc2", IDS[1]);
  const accounts = box.read();
  const [first, second] = namedClaudeAccounts(accounts);
  assert.deepEqual([first.name, first.main, second.name, second.main], ["Claude", true, "Claude-Acc2", false]);
  for (const wanted of ["claude-acc2", second.fingerprint]) {
    assert.equal(selectNamedClaudeAccount(accounts, wanted, { platform: "darwin" }).claude.accountId, IDS[1]);
  }
  assert.equal(selectNamedClaudeAccount(accounts, "Claude", { platform: "win32" }).claude.accountId, IDS[0]);
  assert.throws(() => selectNamedClaudeAccount(accounts, "Claude-Acc9", { platform: "darwin" }), { code: "CLAUDE_ACCOUNT_NOT_FOUND" });
  assert.throws(() => selectNamedClaudeAccount(accounts, "Claude-Acc2", { platform: "win32" }), { code: "CLAUDE_ACCOUNT_SELECTION_UNAVAILABLE" });
});
