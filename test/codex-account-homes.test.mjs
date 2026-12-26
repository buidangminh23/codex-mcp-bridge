import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { it } from "node:test";
import { planCodexAccount } from "../scripts/add-codex-account.mjs";
import { applyJsonEdits, planOutboundCodexAccount } from "../scripts/install-antigravity-bridge.mjs";
import { accountRelaySocketPath, codexAccountName, relaySocketPath } from "../src/native-relay.mjs";
import { codexMcpRegistration } from "../src/codex-mcp-registration.mjs";
import { homeDir } from "../src/platform.mjs";

const home = path.join(path.parse(process.cwd()).root, "codex-accounts-home");
const accounts = (map) => ({ root }) => map[path.basename(root)] ?? { status: "signed_out", reason: "no login" };
const verified = (fingerprint) => ({ status: "verified", fingerprint });

it("gives each named Codex home its own relay and leaves every other home unchanged", () => {
  const named = (name) => ({ CODEX_HOME: path.join(homeDir(), name) });
  assert.equal(codexAccountName(named(".codex-acc2")), "acc2");
  for (const name of [".codex", ".codex-", ".codex-a_b", "codex-acc2"]) assert.equal(codexAccountName(named(name)), null);
  assert.equal(codexAccountName({ CODEX_HOME: path.join(homeDir(), "nested", ".codex-acc2") }), null);
  const paths = [".codex", ".codex-acc2", ".codex-acc3"].map((name) => accountRelaySocketPath(named(name)));
  assert.equal(new Set(paths).size, 3);
  if (process.platform === "win32") {
    assert.equal(relaySocketPath(named(".codex")), "\\\\.\\pipe\\LOCAL\\codex-native-relay");
    assert.equal(relaySocketPath(named(".codex-acc2")), "\\\\.\\pipe\\LOCAL\\codex-native-relay-account-acc2");
  }
});

it("plans a second account without carrying the first account's relay or thread identity", () => {
  const plan = planCodexAccount({ name: "acc2", home, readAccount: accounts({ ".codex": verified("a"), ".codex-acc2": verified("b") }),
    env: { PATH: "bin", CODEX_HOME: "first", CODEX_THREAD_ID: "thread", CODEX_NATIVE_RELAY_SOCKET: "socket", AGENT_RELAY_TOKEN: "token" },
    code: { mcpServers: { "codex-bridge": { env: { CODEX_BIN: "C:\\codex.exe", CODEX_BRIDGE_ALLOWED_ROOTS: "C:\\work", CODEX_HOME: "first" } } } } });
  assert.deepEqual(plan.environment, { PATH: "bin", CODEX_BIN: "C:\\codex.exe", CODEX_BRIDGE_ALLOWED_ROOTS: "C:\\work", CODEX_EXE: "C:\\codex.exe", CODEX_HOME: path.join(home, ".codex-acc2") });
  assert.deepEqual(plan.steps.at(-1), ["install-claude-code.mjs", "--install", "--setup", "--name", "codex-bridge-acc2"]);
});

it("refuses an invalid name, a signed-out home and a repeated account", () => {
  const readAccount = accounts({ ".codex": verified("a"), ".codex-same": verified("a") });
  for (const name of [undefined, "", "../x", "Acc2", "a".repeat(33)]) assert.throws(() => planCodexAccount({ name, home, env: {}, readAccount }), /Usage/);
  assert.throws(() => planCodexAccount({ name: "new", home, env: {}, readAccount }), /signed_out/);
  assert.throws(() => planCodexAccount({ name: "same", home, env: {}, readAccount }), /same Codex account/);
});

it("names the second Codex peer and binds its own home", () => {
  const plan = codexMcpRegistration({ name: "claude-bridge", existing: null, node: "/node", entry: "/entry", env: {}, desktopOnly: true, account: { CODEX_HOME: "/h/.codex-acc2", CLAUDE_BRIDGE_PEER_NAME: "codex-desktop-acc2" } });
  assert.equal(plan.environment.CODEX_HOME, "/h/.codex-acc2");
  assert.equal(plan.environment.CLAUDE_BRIDGE_PEER_NAME, "codex-desktop-acc2");
});

it("adds a separate Antigravity entry for the second Codex account and keeps the first", (t) => {
  const directory = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "codex-account-antigravity-")));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const root = path.resolve(import.meta.dirname, "..");
  const plan = () => planOutboundCodexAccount({ home: directory, root, node: process.execPath, name: "acc2", codexHome: path.join(directory, ".codex-acc2") });
  assert.deepEqual(plan(), { status: "missing", edit: null });
  const file = path.join(directory, ".gemini", "config", "mcp_config.json");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const first = { command: process.execPath, args: [path.join(root, "src", "mcp-supervisor.mjs"), "antigravity-outbound-bridge.mjs"] };
  fs.writeFileSync(file, JSON.stringify({ mcpServers: { "agent-bridge": first } }));
  const planned = plan();
  assert.equal(planned.status, "planned");
  applyJsonEdits([planned.edit]);
  const { mcpServers } = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.deepEqual(mcpServers["agent-bridge"], first);
  assert.deepEqual(mcpServers["agent-bridge-acc2"], { ...first, env: { CODEX_HOME: path.join(directory, ".codex-acc2") } });
  assert.deepEqual(plan(), { status: "unchanged", edit: null });

  const policyFile = path.join(directory, "projects.json");
  const withPolicy = planOutboundCodexAccount({ home: directory, root, node: process.execPath, name: "acc2", codexHome: path.join(directory, ".codex-acc2"), projectPolicy: policyFile });
  assert.equal(withPolicy.status, "planned");
  applyJsonEdits([withPolicy.edit]);
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).mcpServers["agent-bridge-acc2"].env.CODEX_BRIDGE_PROJECT_POLICY, policyFile);
});
