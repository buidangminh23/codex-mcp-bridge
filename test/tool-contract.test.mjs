import assert from "node:assert/strict";
import { execFile, execFileSync, fork } from "node:child_process";
import fs from "node:fs";
import crypto from "node:crypto";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { buildFrame, parseFrame, peerKeyPath } from "../src/peer-protocol.mjs";
import { editProjectGrant, updateProjectPolicy } from "../src/project-policy.mjs";
import { createQueuedDeliveryStore, QUEUE_LIMITS } from "../src/queued-claude-delivery.mjs";
import { AGENT_PROMPT_GUIDANCE, PROMPT_SECTIONS } from "../src/prompt-guidance.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const OPEN_SESSION_TEXT = /open the session in Claude Desktop.*target auto/;

const CODEX_TOOLS = [
  "plan_work",
  "send_to_fleet_session", "read_fleet_session_delivery",
  "worker_status", "list_workers", "send_to_worker", "read_worker_delivery",
  "inspect_bridge_project",
  "prepare_bridge_project",
  "delegate_to_codex",
  "send_to_codex_thread",
  "list_codex_threads",
  "start_codex_thread",
  "read_codex_thread",
  "wait_codex_reply",
  "interrupt_codex_turn",
  "open_codex_thread",
  "stop_codex_app_server",
  "codex_bridge_status",
];

const CLAUDE_TOOLS = [
  "plan_work",
  "send_to_fleet_session", "read_fleet_session_delivery",
  "worker_status", "list_workers", "send_to_worker", "read_worker_delivery",
  "inspect_bridge_project",
  "prepare_bridge_project",
  "list_claude_sessions",
  "send_to_claude_session",
  "read_claude_inbox",
  "read_claude_delivery",
  "read_claude_transcript",
  "bind_codex_thread",
  "claude_bridge_status",
];

const NATIVE_RELAY_TOOLS = ["native_relay_status", "remote_codex"];

/**
 * Both servers touch the real machine when they run for real, so the contract
 * check boots them against a throwaway HOME and an app-server endpoint nothing
 * listens on. Listing tools never opens either, but a wrong default here would
 * write peer registry entries into the developer's own ~/.claude.
 */
const sandboxHome = fs.mkdtempSync(path.join(os.tmpdir(), "bt-"));
const unavailableRelaySocket = (home) => process.platform === "win32"
  ? `\\\\.\\pipe\\codex-bridge-test-${crypto.createHash("sha256").update(home).digest("hex")}`
  : path.join(home, "missing-relay.sock");

/**
 * A cold PowerShell on a contended Windows runner has been measured between 5s
 * and 15s in this suite, and a 15s ceiling already failed a run once, so this
 * budget sits at twice that worst case - the same ceiling bridge-integration
 * gives its own PowerShell identity read. It is here to fail a wedged child
 * fast instead of letting it run to the CI job wall, not to police how long a
 * healthy read takes.
 */
const PROCESS_IDENTITY_TIMEOUT_MS = 30000;

/**
 * waitForReply resolves the moment the reply lands and this ceiling only stops
 * a wedged peer from running to the CI job wall, so a generous budget costs a
 * healthy run nothing. The 2s ceiling it replaces sat inside the runner's own
 * noise band rather than outside it: windows-latest/24 failed desktop-reviewed
 * at 7141ms while its healthy siblings on the same job measured 5.3-5.9s and
 * this machine measures 4.1s, and a rerun of that exact commit passed. The
 * timeout scenario keeps a short ceiling because expiring is what it asserts.
 */
const REPLY_WAIT_SEC = 30;

describe("Claude message receipts", () => {
  for (const scenario of ["nowait", "timeout", "peer", "peer-relocated", "desktop", "desktop-relocated", "desktop-legacy-identity", "desktop-busy", "desktop-followup", "desktop-unknown-mode", "desktop-mismatch", "desktop-mismatch-accepted", "desktop-inbound-hold", "desktop-prompting", "desktop-managed", "desktop-managed-mismatch", "desktop-reviewed", "desktop-reviewed-held", "desktop-reviewed-refused", "held", "refused", "denied", "dropped", "diagnostic"]) {
    it(`reports ${scenario} from the actual MCP transport`, async () => {
      const desktop = scenario.startsWith("desktop");
      const relocated = scenario.endsWith("-relocated");
      const peerReply = ["peer", "peer-relocated", "diagnostic"].includes(scenario);
      const reviewed = scenario.startsWith("desktop-reviewed");
      const prompting = scenario === "desktop-prompting";
      const managed = scenario.startsWith("desktop-managed");
      const busy = scenario === "desktop-busy";
      const mismatch = scenario === "desktop-mismatch" || scenario === "desktop-managed-mismatch";
      const accepted = scenario === "desktop-mismatch-accepted";
      const inboundHold = scenario === "desktop-inbound-hold";
      const inboundPolicy = accepted ? "accept" : inboundHold ? "hold" : null;
      const controlStatus = scenario.endsWith("held") ? "held" : scenario.endsWith("refused") ? "refused" : ["denied", "dropped"].includes(scenario) ? scenario : null;
      const senderMode = prompting || managed ? "prompting" : "bypass";
      const approvalPolicy = managed ? "granular(mcp_elicitations,request_permissions,rules,sandbox_approval,skill_approval)" : prompting ? "on-request" : "never";
      const recipientMode = scenario === "desktop-unknown-mode" ? null : scenario === "desktop-managed-mismatch" ? "bypassPermissions" : mismatch || accepted ? "acceptEdits" : prompting || managed ? "default" : "bypassPermissions";
      const recipientClass = recipientMode === null ? null : recipientMode === "bypassPermissions" ? "bypass" : "prompting";
      const home = fs.mkdtempSync(path.join(sandboxHome, "receipt-"));
      const claudeConfig = path.join(home, relocated ? "relocated-claude" : ".claude");
      const registryDir = path.join(claudeConfig, "sessions");
      fs.mkdirSync(registryDir, { recursive: true });
      const socketPath = process.platform === "win32" ? `\\\\.\\pipe\\LOCAL\\cc-msg-${crypto.randomBytes(16).toString("hex")}` : path.join(home, "mock.sock");
      const token = crypto.randomBytes(16).toString("hex");
      const followUp = scenario === "desktop-followup";
      const sessionId = followUp ? crypto.randomUUID() : "receipt-session";
      fs.writeFileSync(path.join(registryDir, `${process.pid}.json`), JSON.stringify({ pid: process.pid, name: "receipt-target", sessionId, cwd: home, messagingSocketPath: socketPath, entrypoint: desktop ? "claude-desktop" : "cli", ...(followUp ? { status: "running" } : {}) }));
      fs.writeFileSync(path.join(registryDir, path.basename(peerKeyPath(process.pid, socketPath))), JSON.stringify({ peerToken: token }));
      const desktopTaskId = "local_11111111-1111-4111-8111-111111111111";
      const callerId = "22222222-2222-4222-8222-222222222222";
      const turnId = "33333333-3333-4333-8333-333333333333";
      const meta = { "x-codex-turn-metadata": { thread_id: callerId, turn_id: turnId, thread_source: "user", auto_review_enabled: false, node_repl_auto_review_required: reviewed } };
      if (inboundPolicy) {
        fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
        fs.writeFileSync(path.join(home, ".claude", "settings.json"), JSON.stringify({ crossSessionInbound: inboundPolicy }));
      }
      if (desktop) {
        const registryFile = path.join(registryDir, `${process.pid}.json`);
        const identity = process.platform === "win32"
          ? { procStartFt: execFileSync(path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe"), ["-NoProfile", "-Command", `(Get-Process -Id ${process.pid}).StartTime.ToUniversalTime().ToFileTimeUtc().ToString()`], { timeout: PROCESS_IDENTITY_TIMEOUT_MS }).toString().trim() }
          : { procStart: execFileSync("/bin/ps", ["-o", "lstart=", "-p", String(process.pid)], { env: { ...process.env, LC_ALL: "C", TZ: "UTC" }, timeout: PROCESS_IDENTITY_TIMEOUT_MS }).toString().trim() };
        if (process.platform === "win32" && scenario !== "desktop-legacy-identity") {
          identity.procStart = identity.procStartFt;
          delete identity.procStartFt;
        }
        fs.writeFileSync(registryFile, JSON.stringify({ ...JSON.parse(fs.readFileSync(registryFile)), ...identity }));
        fs.writeFileSync(path.join(registryDir, path.basename(peerKeyPath(process.pid, socketPath))), JSON.stringify({ peerToken: token, ...identity }));
        assert.ok(Object.values(identity)[0], "The fixture must capture the actual process start identity");
        const configRoot = process.platform === "darwin" ? path.join(home, "Library", "Application Support") : process.platform === "win32" ? path.join(home, "AppData", "Roaming") : path.join(home, ".config");
        const tasks = path.join(configRoot, "Claude", "claude-code-sessions", "44444444-4444-4444-8444-444444444444", "55555555-5555-4555-8555-555555555555");
        fs.mkdirSync(tasks, { recursive: true });
        fs.writeFileSync(path.join(configRoot, "Claude", "config.json"), JSON.stringify({ lastKnownAccountUuid: "44444444-4444-4444-8444-444444444444", windowSizeWasSignedIn: true }));
        fs.writeFileSync(path.join(tasks, desktopTaskId + ".json"), JSON.stringify({ sessionId: desktopTaskId, cliSessionId: sessionId, title: "Receipt test", cwd: home, isArchived: false, ...(recipientMode ? { permissionMode: recipientMode } : {}) }));
        const rollouts = path.join(home, ".codex", "sessions", "2026", "09", "06");
        fs.mkdirSync(rollouts, { recursive: true });
        const idToken = `${Buffer.from(JSON.stringify({ alg: "none" })).toString("base64url")}.${Buffer.from(JSON.stringify({ sub: "fixture-user" })).toString("base64url")}.fixture`;
        fs.writeFileSync(path.join(home, ".codex", "auth.json"), JSON.stringify({ auth_mode: "chatgpt", tokens: { account_id: "fixture-account", id_token: idToken } }));
        fs.writeFileSync(path.join(rollouts, `rollout-fixture-${callerId}.jsonl`), [
          { type: "session_meta", payload: { id: callerId, originator: "Codex Desktop", source: "vscode", cwd: home } },
          { type: "event_msg", payload: { type: "task_started", turn_id: turnId } },
          { type: "turn_context", payload: { turn_id: turnId, cwd: home, approvals_reviewer: "user", ...(managed ? {
            approval_policy: { granular: { sandbox_approval: true, rules: true, skill_approval: true, request_permissions: true, mcp_elicitations: true } },
            permission_profile: { type: "managed", file_system: { type: "restricted", entries: [{ path: { type: "special", value: { kind: "root" } }, access: "read" }, { path: { type: "path", path: home }, access: "write" }] }, network: "restricted" },
            active_permission_profile: { id: ":workspace" },
            sandbox_policy: { type: "workspace-write", network_access: false, exclude_tmpdir_env_var: false, exclude_slash_tmp: false },
          } : { approval_policy: approvalPolicy, permission_profile: { type: "disabled" }, sandbox_policy: { type: "danger-full-access" } }) } },
        ].map(JSON.stringify).join("\n") + "\n");
      }
      let count = 0;
      let received;
      const receipt = new Promise((resolve) => { received = resolve; });
      const incoming = [];
      const transcript = path.join(claudeConfig, "projects", "fixture", sessionId + ".jsonl");
      const record = entry => fs.appendFileSync(transcript, JSON.stringify({ sessionId, cwd: home, entrypoint: "claude-desktop", ...entry }) + "\n");
      const answerFollowUp = (parentUuid, text) => record({ uuid: crypto.randomUUID(), parentUuid, type: "assistant",
        message: { role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text }] } });
      let handlerError;
      const receiver = net.createServer((socket) => {
        let buffer = "";
        let authenticated = false;
        socket.on("error", (error) => { handlerError = error; });
        socket.on("data", (data) => {
          buffer += data.toString();
          let index;
          while ((index = buffer.indexOf("\n")) >= 0) {
            const line = buffer.slice(0, index);
            buffer = buffer.slice(index + 1);
            try {
              const raw = JSON.parse(line);
              if (raw.type === "auth") { assert.equal(raw.token, token); authenticated = true; continue; }
              assert.equal(authenticated, true);
              if (scenario === "diagnostic") assert.match(raw.message.content, /from-mode="prompting"/);
              if (desktop) assert.match(raw.message.content, new RegExp(`from-mode="${senderMode}"`));
              count += 1;
              received();
              const request = parseFrame(line);
              if (desktop && !controlStatus) {
                const dir = path.join(claudeConfig, "projects", "fixture");
                fs.mkdirSync(dir, { recursive: true });
                if (followUp) {
                  incoming.push(raw.msg_id);
                  record({ uuid: raw.uuid, type: "user", origin: { kind: "peer", msg_id: raw.msg_id }, message: raw.message });
                  if (count === 2) answerFollowUp(raw.msg_id, "second verified");
                  continue;
                }
                const answer = { uuid: "desktop-answer", parentUuid: busy ? "busy-absorbed" : raw.uuid, message: { role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: "desktop verified" }] } };
                const rows = busy ? [
                  { uuid: "busy-prompt", message: { role: "user", content: "keep working" } },
                  { uuid: "busy-tool", parentUuid: "busy-prompt", message: { role: "assistant", stop_reason: "tool_use", content: [{ type: "tool_use" }] } },
                  { uuid: "busy-result", parentUuid: "busy-tool", message: { role: "user", content: [{ type: "tool_result", content: "ok" }] } },
                  { uuid: "busy-absorbed", parentUuid: "busy-result", type: "attachment", attachment: { type: "queued_command", prompt: raw.message.content, source_uuid: raw.uuid, commandMode: "prompt", origin: { kind: "peer", from: raw.from, msg_id: raw.msg_id, fromMode: senderMode }, isMeta: true } },
                  answer,
                ] : [{ uuid: raw.uuid, isMeta: true, message: raw.message }, answer];
                fs.writeFileSync(path.join(dir, "receipt-session.jsonl"), rows.map((entry) => JSON.stringify(entry)).join("\n") + "\n");
              } else if (peerReply || controlStatus) {
                const owner = fs.readdirSync(registryDir).filter((file) => file.endsWith(".json")).map((file) => JSON.parse(fs.readFileSync(path.join(registryDir, file), "utf8"))).find((entry) => entry.messagingSocketPath === request.fromSocket);
                const key = JSON.parse(fs.readFileSync(path.join(registryDir, path.basename(peerKeyPath(owner.pid, request.fromSocket))), "utf8"));
                const frame = peerReply ? buildFrame({ text: "peer verified", fromSocket: socketPath }) : { type: "control", action: "peer_message_status", orig_msg_id: request.msgId, from: buildFrame({ text: "", fromSocket: socketPath }).from, status: controlStatus, reason: "Receiver policy" };
                const reply = net.connect(request.fromSocket, () => reply.end(JSON.stringify({ type: "auth", token: key.peerToken }) + "\n" + JSON.stringify(frame) + "\n"));
                reply.on("error", (error) => { handlerError = error; });
              }
            } catch (error) { handlerError = error; }
          }
        });
      });
      await new Promise((resolve, reject) => { receiver.once("error", reject); receiver.listen(socketPath, resolve); });
      if (scenario === "diagnostic") {
        try {
          const stdout = await new Promise((resolve, reject) => execFile(process.execPath, [path.join(root, "scripts", "check-claude-bridge.mjs")], {
            env: { ...process.env, HOME: home, USERPROFILE: home, CLAUDE_TARGET: "receipt-session", CLAUDE_WAIT: "2", CLAUDE_BRIDGE_PERMISSION_MODE: "prompting", CODEX_BRIDGE_AUTOSTART: "0", CODEX_THREAD_ID: "", CODEX_BRIDGE_NATIVE_RELAY: "0", CODEX_APP_SERVER_URL: "ws://127.0.0.1:9" },
            timeout: 20000,
            windowsHide: true,
          }, (error, stdout) => error ? reject(error) : resolve(stdout)));
          if (handlerError) throw handlerError;
          assert.match(stdout, /roundtrip passed: reply received/);
          assert.equal(count, 1);
        } finally { await new Promise((resolve) => receiver.close(resolve)); }
        return;
      }
      const transport = new StdioClientTransport({ command: process.execPath, args: [path.join(root, "src", "claude-bridge.mjs")], env: { PATH: process.env.PATH ?? "", HOME: home, USERPROFILE: home, APPDATA: path.join(home, "AppData", "Roaming"), LOCALAPPDATA: path.join(home, "AppData", "Local"), XDG_CONFIG_HOME: path.join(home, ".config"), CODEX_HOME: path.join(home, ".codex"), CODEX_NATIVE_RELAY_SOCKET: unavailableRelaySocket(home), CODEX_BRIDGE_AUTOSTART: "0", CLAUDE_BRIDGE_PERMISSION_MODE: "bypass", CODEX_BRIDGE_DESKTOP_TASKS: desktop ? "1" : "0", ...(relocated ? { CLAUDE_CONFIG_DIR: claudeConfig, DO_NOT_TRACK: "1" } : {}) }, stderr: "ignore" });
      const client = new Client({ name: "receipt-test", version: "1" });
      try {
        await client.connect(transport);
        if (followUp) {
          const send = (message, idempotencyKey, waitSec = REPLY_WAIT_SEC) => client.callTool({ name: "send_to_claude_session",
            arguments: { target: sessionId, message, idempotencyKey, expectedCwd: home, expectedTaskId: desktopTaskId, waitSec }, _meta: meta });
          const key = crypto.randomUUID();
          const first = send("Original work", key);
          await Promise.race([receipt, first.then(result => assert.fail(JSON.stringify(result)))]);
          assert.ifError(handlerError);
          const repeated = await send("Original work", key.toUpperCase(), 0);
          assert.equal(repeated.structuredContent?.receipt?.msgId, incoming[0], JSON.stringify(repeated));
          assert.equal(incoming.length, 1);
          const second = await send("Additional detail", crypto.randomUUID());
          assert.ifError(handlerError);
          assert.match(second.content[0].text, /second verified$/);
          assert.doesNotMatch(second.content[0].text, /first verified/);
          assert.equal(second.structuredContent.receipt.msgId, incoming[1]);
          answerFollowUp(incoming[0], "first verified");
          const initial = await first;
          assert.match(initial.content[0].text, /first verified$/);
          assert.doesNotMatch(initial.content[0].text, /second verified/);
          assert.equal(initial.structuredContent.receipt.msgId, incoming[0]);
          assert.equal(incoming.length, 2);
          assert.notEqual(incoming[0], incoming[1]);
          return;
        }
        if (desktop) {
          const listing = await client.callTool({ name: "list_claude_sessions", arguments: { expectedCwd: home } });
          assert.equal(listing.structuredContent.sessions[0]?.desktop.title, "Receipt test", listing.content[0].text);
          assert.equal(listing.structuredContent.sessions[0].desktop.taskId, desktopTaskId);
          assert.equal(listing.structuredContent.sessions[0].desktop.permissionMode, recipientMode);
          assert.equal(listing.structuredContent.sessions[0].desktop.permissionClass, recipientClass);
          assert.deepEqual(listing.structuredContent.sessions[0].inbound, { value: inboundPolicy, source: inboundPolicy ? "user" : null });
          if (inboundPolicy) assert.match(listing.content[0].text, new RegExp(`inbound: crossSessionInbound ${inboundPolicy} \\(user settings\\)`));
          assert.match(listing.content[0].text, new RegExp(`permission: ${recipientMode ?? "unknown"}${recipientClass ? ` \\(${recipientClass} class\\)` : ""}`));
          const wrongProject = await client.callTool({ name: "list_claude_sessions", arguments: { expectedCwd: path.dirname(home) } });
          assert.match(wrongProject.content[0].text, /No live Claude Desktop session/);
          for (const expectedCwd of [undefined, path.dirname(home), "relative", path.join(home, "missing")]) {
            const refused = await client.callTool({ name: "send_to_claude_session", arguments: { target: "receipt-session", message: "Wrong workspace", expectedCwd, waitSec: 0 } });
            assert.equal(refused.isError, true);
            assert.match(refused.content[0].text, /expectedCwd|no longer exists/);
            assert.equal(count, 0);
          }
          for (const expectedTaskId of [undefined, "local_99999999-9999-4999-8999-999999999999"]) {
            const refused = await client.callTool({ name: "send_to_claude_session", arguments: { target: "receipt-session", message: "Wrong task", expectedCwd: home, expectedTaskId, waitSec: 0 }, _meta: meta });
            assert.equal(refused.structuredContent.preflight.code, "CLAUDE_DESKTOP_TASK_MISMATCH");
            assert.equal(refused.structuredContent.preflight.sent, false);
            assert.equal(count, 0);
          }
          await client.callTool({ name: "bind_codex_thread", arguments: { threadId: callerId } });
          for (const _meta of [undefined, { "x-codex-turn-metadata": { ...meta["x-codex-turn-metadata"], turn_id: "66666666-6666-4666-8666-666666666666" } }]) {
            const refused = await client.callTool({ name: "send_to_claude_session", arguments: { target: "receipt-session", message: "Unknown sender", expectedCwd: home, expectedTaskId: desktopTaskId, waitSec: 0 }, _meta });
            assert.equal(refused.structuredContent?.preflight?.code, "CODEX_SENDER_CONTEXT_UNVERIFIED", refused.content?.[0]?.text);
            assert.equal(refused.structuredContent.preflight.sent, false);
            assert.equal(count, 0);
          }
          const status = await client.callTool({ name: "claude_bridge_status", arguments: {}, _meta: meta });
          assert.equal(status.structuredContent.sender.mode, senderMode);
          assert.equal(status.structuredContent.sender.approvalPolicy, approvalPolicy);
          assert.equal(status.structuredContent.sender.review.nodeReplReview, reviewed ? "enabled" : "disabled");
          assert.match(status.content[0].text, new RegExp(`sender mode:\\s+${senderMode}`));
          assert.ok(status.content[0].text.includes(`sender approval policy: ${approvalPolicy}\n`), status.content[0].text);
          assert.equal(status.structuredContent.sender.permissionProfile, managed ? "managed" : "disabled");
          assert.ok(status.content[0].text.includes(`sender permission profile: ${managed ? "managed" : "disabled"}\nsender approval reviewer: user\n`), status.content[0].text);
          for (const invalid of [undefined, "false"]) {
            const invalidMeta = { "x-codex-turn-metadata": { ...meta["x-codex-turn-metadata"], auto_review_enabled: invalid } };
            const refused = await client.callTool({ name: "send_to_claude_session", arguments: { target: "receipt-session", message: "Invalid review evidence", expectedCwd: home, expectedTaskId: desktopTaskId, waitSec: 0 }, _meta: invalidMeta });
            assert.equal(refused.structuredContent?.preflight?.sent, false, refused.content?.[0]?.text);
            assert.equal(count, 0);
          }
          assert.equal(status.structuredContent.sender.threadId, callerId);
        }
        const result = await client.callTool({ name: "send_to_claude_session", arguments: { target: "receipt-session", message: "Test", expectedCwd: home, expectedTaskId: desktopTaskId, waitSec: scenario === "nowait" ? 0 : scenario === "timeout" ? 2 : REPLY_WAIT_SEC }, ...(desktop ? { _meta: meta } : {}) });
        if (relocated) assert.equal(result.isError, undefined, result.content[0].text);
        if (mismatch || inboundHold) {
          assert.equal(result.isError, true);
          assert.equal(result.structuredContent.preflight.code, mismatch ? "CLAUDE_RECIPIENT_CLASS_MISMATCH" : "CLAUDE_RECIPIENT_INBOUND_POLICY");
          assert.equal(result.structuredContent.preflight.sent, false);
          if (mismatch) {
            assert.ok(result.content[0].text.includes(`${recipientMode} (${recipientClass} class) while this sender attests ${senderMode}.`), result.content[0].text);
            assert.match(result.content[0].text, /attests bypass only with Full access and approval policy never/);
          } else {
            assert.match(result.content[0].text, /user settings set crossSessionInbound to hold/);
          }
          assert.match(result.content[0].text, /no peer approval dialog/);
          assert.equal(count, 0);
          return;
        }
        let receiptTimer;
        try {
          /**
           * Every scenario that legitimately receives nothing has already
           * returned above, so this only ever waits for a delivery that is
           * expected to arrive: it reports a wedged peer readably instead of
           * hanging, and can never mask a real failure. It was 5s, and a
           * contended Windows runner running two test files at once blew it
           * twice - the enclosing test measured 12048ms on the run it failed,
           * against healthy siblings at 5.3-5.9s.
           */
          await Promise.race([receipt, new Promise((_, reject) => {
            receiptTimer = setTimeout(() => reject(new Error("Mock peer did not receive the message")), 30000);
          })]);
        } finally { clearTimeout(receiptTimer); }
        if (handlerError) throw handlerError;
        const expected = controlStatus ?? (desktop || peerReply ? "reply_received" : { nowait: "sent_unconfirmed", timeout: "reply_timeout" }[scenario]);
        assert.equal(result.structuredContent.receipt.status, expected, `receipt ${JSON.stringify(result.structuredContent.receipt)} for ${result.content?.[0]?.text}`);
        assert.equal(Boolean(result.isError), scenario === "timeout" || Boolean(controlStatus));
        if (controlStatus) assert.match(result.content[0].text, /Claude Desktop declares no peer approval dialog/);
        if (controlStatus && desktop) assert.match(result.content[0].text, new RegExp(`Recipient task mode: ${recipientMode ?? "unknown"}${recipientClass ? ` \\(${recipientClass} class\\)` : ""}; this sender attested ${senderMode}\\.`));
        if (desktop && !controlStatus) {
          assert.equal(result.structuredContent.receipt.replyAbsorbed, busy ? true : undefined);
          if (busy) assert.match(result.content[0].text, /closing text of a turn that absorbed the message/);
        }
        assert.equal(count, 1);
        if (desktop) {
          if (!controlStatus) assert.equal(result.structuredContent.receipt.source, "transcript");
          assert.equal(result.structuredContent.receipt.entrypoint, "claude-desktop");
          assert.equal(result.structuredContent.receipt.cwd, home);
          assert.equal(result.structuredContent.receipt.title, "Receipt test");
          assert.equal(result.structuredContent.receipt.senderMode, senderMode);
          assert.equal(result.structuredContent.receipt.senderApprovalPolicy, approvalPolicy);
          assert.equal(result.structuredContent.receipt.recipientPermissionMode, recipientMode);
          assert.equal(result.structuredContent.receipt.recipientPermissionClass, recipientClass);
          assert.equal(result.structuredContent.receipt.recipientInboundPolicy, inboundPolicy);
          assert.equal(result.structuredContent.receipt.senderThreadId, callerId);
          assert.equal(result.structuredContent.receipt.senderTurnId, turnId);
          const senderReview = { autoReview: "disabled", nodeReplReview: reviewed ? "enabled" : "disabled" };
          assert.deepEqual(result.structuredContent.receipt.senderReview, senderReview);
          let inspected = await client.callTool({ name: "read_claude_delivery", arguments: { msgId: result.structuredContent.receipt.msgId } });
          assert.deepEqual(inspected.structuredContent.receipt.senderReview, senderReview);
          assert.equal(inspected.structuredContent.receipt.senderApprovalPolicy, approvalPolicy);
          assert.equal(inspected.structuredContent.receipt.recipientPermissionMode, recipientMode);
          assert.equal(inspected.structuredContent.receipt.recipientPermissionClass, recipientClass);
          assert.equal(inspected.structuredContent.receipt.recipientInboundPolicy, inboundPolicy);
          if (controlStatus) assert.equal(inspected.structuredContent.receipt.forwarding, null);
          else {
            const deadline = Date.now() + 2000;
            while (["queued", "sending"].includes(inspected.structuredContent.receipt.forwarding?.status) && Date.now() < deadline) {
              await new Promise((resolve) => setTimeout(resolve, 10));
              inspected = await client.callTool({ name: "read_claude_delivery", arguments: { msgId: result.structuredContent.receipt.msgId } });
            }
            assert.equal(inspected.structuredContent.receipt.status, "reply_received");
            assert.equal(inspected.structuredContent.receipt.forwarding.status, "failed");
            assert.equal(inspected.structuredContent.receipt.forwarding.reasonCode, "RELAY_UNREACHABLE");
            assert.equal(inspected.structuredContent.receipt.forwarding.threadId, callerId);
          }
        }
        if (["nowait", "timeout"].includes(scenario) || controlStatus === "held") {
          for (const waitSec of [1, 0]) {
            const retry = await client.callTool({ name: "send_to_claude_session", arguments: { target: "receipt-session", message: "Never send this", expectedCwd: home, expectedTaskId: desktopTaskId, waitSec }, ...(desktop ? { _meta: meta } : {}) });
            assert.equal(retry.isError, true);
            assert.match(retry.content[0].text, /earlier message/);
            assert.equal(count, 1);
          }
          const inspected = await client.callTool({ name: "read_claude_delivery", arguments: { msgId: result.structuredContent.receipt.msgId } });
          assert.equal(inspected.structuredContent.receipt.status, controlStatus === "held" ? "held" : "sent_unconfirmed");
          assert.equal(inspected.structuredContent.receipt.pending, true);
          assert.equal(count, 1);
        }
        if (controlStatus) {
          const inspected = await client.callTool({ name: "read_claude_delivery", arguments: { msgId: result.structuredContent.receipt.msgId } });
          assert.equal(inspected.isError, true, controlStatus);
          assert.equal(inspected.structuredContent.diagnostic.code, `CLAUDE_${controlStatus.toUpperCase()}`);
        }
      } finally {
        await client.close();
        await new Promise((resolve) => receiver.close(resolve));
      }
    });
  }
});

describe("Claude Desktop account switching", () => {
  it("rediscovers the current account over the actual MCP transport without duplicate sends", async () => {
    const home = fs.mkdtempSync(path.join(sandboxHome, "acct-"));
    const configRoot = process.platform === "darwin" ? path.join(home, "Library", "Application Support") : process.platform === "win32" ? path.join(home, "AppData", "Roaming") : path.join(home, ".config");
    const userData = path.join(configRoot, "Claude");
    const registry = path.join(home, ".claude", "sessions");
    const transcripts = path.join(home, ".claude", "projects", "fixture");
    const rollouts = path.join(home, ".codex", "sessions", "2026", "09", "07");
    for (const directory of [userData, registry, transcripts, rollouts]) fs.mkdirSync(directory, { recursive: true });
    const callerId = "22222222-2222-4222-8222-222222222222";
    const turnId = "33333333-3333-4333-8333-333333333333";
    const meta = { "x-codex-turn-metadata": { thread_id: callerId, turn_id: turnId, thread_source: "user", auto_review_enabled: false, node_repl_auto_review_required: false } };
    const idToken = `${Buffer.from(JSON.stringify({ alg: "none" })).toString("base64url")}.${Buffer.from(JSON.stringify({ sub: "fixture-user" })).toString("base64url")}.fixture`;
    fs.writeFileSync(path.join(home, ".codex", "auth.json"), JSON.stringify({ auth_mode: "chatgpt", tokens: { account_id: "fixture-account", id_token: idToken } }));
    fs.writeFileSync(path.join(rollouts, `rollout-fixture-${callerId}.jsonl`), [
      { type: "session_meta", payload: { id: callerId, originator: "Codex Desktop", source: "vscode", cwd: home } },
      { type: "event_msg", payload: { type: "task_started", turn_id: turnId } },
      { type: "turn_context", payload: { turn_id: turnId, cwd: home, approval_policy: "never", approvals_reviewer: "user", permission_profile: { type: "disabled" }, sandbox_policy: { type: "danger-full-access" } } },
    ].map(JSON.stringify).join("\n") + "\n");
    const processIdentity = process.platform === "win32"
      ? { procStartFt: execFileSync(path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe"), ["-NoProfile", "-Command", `(Get-Process -Id ${process.pid}).StartTime.ToUniversalTime().ToFileTimeUtc().ToString()`], { timeout: PROCESS_IDENTITY_TIMEOUT_MS }).toString().trim() }
      : { procStart: execFileSync("/bin/ps", ["-o", "lstart=", "-p", String(process.pid)], { env: { ...process.env, LC_ALL: "C", TZ: "UTC" }, timeout: PROCESS_IDENTITY_TIMEOUT_MS }).toString().trim() };
    const destinations = [
      { accountId: "44444444-4444-4444-8444-444444444444", taskId: "local_11111111-1111-4111-8111-111111111111", sessionId: "account-a-cli", title: "Account A task" },
      { accountId: "77777777-7777-4777-8777-777777777777", taskId: "local_88888888-8888-4888-8888-888888888888", sessionId: "account-b-cli", title: "Account B task" },
    ];
    const received = [];
    const servers = [];
    let handlerError;
    const writeDestination = (destination) => {
      const directory = path.join(userData, "claude-code-sessions", destination.accountId, "55555555-5555-4555-8555-555555555555");
      fs.mkdirSync(directory, { recursive: true });
      fs.writeFileSync(path.join(directory, destination.taskId + ".json"), JSON.stringify({ sessionId: destination.taskId, cliSessionId: destination.sessionId, title: destination.title, cwd: home, isArchived: false, permissionMode: "bypassPermissions" }));
      fs.writeFileSync(path.join(registry, destination.accountId + ".json"), JSON.stringify({ pid: process.pid, ...processIdentity, name: "same-name", sessionId: destination.sessionId, cwd: home, messagingSocketPath: destination.socketPath, entrypoint: "claude-desktop" }));
    };
    const activate = (destination, signedIn = true) => fs.writeFileSync(path.join(userData, "config.json"), JSON.stringify({ lastKnownAccountUuid: destination.accountId, windowSizeWasSignedIn: signedIn }));
    const client = new Client({ name: "account-switch-test", version: "1" });
    try {
      for (const [index, destination] of destinations.entries()) {
        destination.socketPath = process.platform === "win32" ? `\\\\.\\pipe\\LOCAL\\cc-msg-${crypto.randomBytes(16).toString("hex")}` : path.join(home, `peer-${index}.sock`);
        const token = crypto.randomBytes(16).toString("hex");
        fs.writeFileSync(path.join(registry, path.basename(peerKeyPath(process.pid, destination.socketPath))), JSON.stringify({ peerToken: token }));
        writeDestination(destination);
        const server = net.createServer((socket) => {
          let buffer = "";
          let authenticated = false;
          socket.on("error", (error) => { handlerError = error; });
          socket.on("data", (data) => {
            buffer += data.toString();
            let newline;
            while ((newline = buffer.indexOf("\n")) >= 0) {
              const line = buffer.slice(0, newline);
              buffer = buffer.slice(newline + 1);
              try {
                const frame = JSON.parse(line);
                if (frame.type === "auth") { assert.equal(frame.token, token); authenticated = true; continue; }
                assert.equal(authenticated, true);
                received.push({ accountId: destination.accountId, msgId: frame.msg_id });
                fs.appendFileSync(path.join(transcripts, destination.sessionId + ".jsonl"), [
                  { uuid: frame.uuid, isMeta: true, message: frame.message },
                  { uuid: crypto.randomUUID(), parentUuid: frame.uuid, message: { role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: destination.title + " received" }] } },
                ].map(JSON.stringify).join("\n") + "\n");
              } catch (error) { handlerError = error; }
            }
          });
        });
        await new Promise((resolve, reject) => { server.once("error", reject); server.listen(destination.socketPath, resolve); });
        servers.push(server);
      }
      activate(destinations[0]);
      const bridgeEnv = {
        DO_NOT_TRACK: "1", CODEX_BRIDGE_TELEMETRY: "0",
        PATH: process.env.PATH ?? "", HOME: home, USERPROFILE: home, APPDATA: path.join(home, "AppData", "Roaming"), LOCALAPPDATA: path.join(home, "AppData", "Local"), XDG_CONFIG_HOME: path.join(home, ".config"), CODEX_HOME: path.join(home, ".codex"), CODEX_NATIVE_RELAY_SOCKET: unavailableRelaySocket(home), CLAUDE_DESKTOP_USER_DATA: userData, CODEX_BRIDGE_AUTOSTART: "0", CODEX_BRIDGE_DESKTOP_TASKS: "1",
      };
      const transport = new StdioClientTransport({ command: process.execPath, args: [path.join(root, "src", "claude-bridge.mjs")], env: bridgeEnv, stderr: "ignore" });
      await client.connect(transport);
      const send = (target = "auto", expectedTaskId, prepareProject, idempotencyKey, message = "Account routing test") => client.callTool({ name: "send_to_claude_session", arguments: { target, prepareProject, message, idempotencyKey, expectedCwd: home, expectedTaskId, waitSec: REPLY_WAIT_SEC }, _meta: meta });
      for (const index of [0, 1, 0]) {
        const destination = destinations[index];
        activate(destination);
        const listing = await client.callTool({ name: "list_claude_sessions", arguments: { expectedCwd: home } });
        assert.deepEqual(listing.structuredContent.sessions.map((session) => session.sessionId), [destination.sessionId]);
        const idempotencyKey = crypto.randomUUID();
        const result = await send("auto", undefined, undefined, idempotencyKey);
        assert.equal(result.structuredContent?.receipt?.status, "reply_received", result.content?.[0]?.text);
        assert.equal(result.structuredContent.receipt.idempotencyKey, idempotencyKey);
        const repeat = await send(destination.sessionId, destination.taskId, undefined, idempotencyKey);
        assert.equal(repeat.structuredContent?.receipt?.duplicate, true, repeat.content[0].text);
        assert.equal(repeat.structuredContent.receipt.msgId, result.structuredContent.receipt.msgId);
        assert.equal(repeat.structuredContent.receipt.status, "reply_received");
        const changed = await send("auto", destination.taskId, undefined, idempotencyKey, "A different request");
        assert.equal(changed.structuredContent?.preflight?.code, "CLAUDE_DELIVERY_CONFLICT");
        assert.equal(changed.structuredContent.diagnostic.retrySafe, false);
        assert.equal(result.structuredContent.receipt.sessionId, destination.sessionId);
        assert.equal(result.structuredContent.receipt.taskId, destination.taskId);
      }
      assert.deepEqual(received.map((message) => message.accountId), [destinations[0].accountId, destinations[1].accountId, destinations[0].accountId]);
      const rejected = await send(destinations[1].sessionId, destinations[0].taskId);
      assert.equal(rejected.structuredContent.preflight.sent, false);
      assert.equal(received.length, 3);
      activate(destinations[0], false);
      const signedOut = await send();
      assert.equal(signedOut.structuredContent.preflight.sent, false);
      assert.equal(received.length, 3);
      activate(destinations[0]);
      const oldSessionId = destinations[0].sessionId;
      destinations[0].sessionId = "account-a-cli-restarted";
      writeDestination(destinations[0]);
      const stale = await send(oldSessionId, destinations[0].taskId);
      assert.equal(stale.structuredContent?.preflight?.code, "CLAUDE_SESSION_NOT_FOUND");
      assert.equal(stale.structuredContent?.preflight?.sent, false);
      assert.equal(received.length, 3);
      const restartedId = crypto.randomUUID();
      const restarted = await send("auto", destinations[0].taskId, undefined, restartedId, "After restart");
      assert.equal(restarted.structuredContent?.receipt?.status, "reply_received", restarted.content?.[0]?.text);
      assert.equal(restarted.structuredContent.receipt.sessionId, destinations[0].sessionId);
      assert.equal(received.length, 4);
      assert.equal(new Set(received.map((message) => message.msgId)).size, 4);
      for (const destination of destinations) fs.rmSync(path.join(registry, destination.accountId + ".json"));
      for (const notRunning of [
        await send("auto", undefined, false, undefined, "Fresh offline request"),
        await send(destinations[0].sessionId, destinations[0].taskId, undefined, crypto.randomUUID(), "Fresh offline request"),
      ]) {
        assert.equal(notRunning.structuredContent?.preflight?.code, "CLAUDE_SESSION_NOT_READY", notRunning.content?.[0]?.text);
        assert.equal(notRunning.structuredContent.preflight.sent, false);
        assert.equal(notRunning.structuredContent.diagnostic.retrySafe, true);
        assert.match(notRunning.content[0].text, OPEN_SESSION_TEXT);
      }
      const replay = (target, taskId, key = restartedId, message = "After restart") => send(target, taskId, undefined, key, message);
      const sourceId = restarted.structuredContent.receipt.msgId;
      for (const retry of [
        await replay(destinations[0].sessionId, destinations[0].taskId, restartedId.toUpperCase()),
        await replay("auto", destinations[0].taskId),
        await replay("auto", undefined),
        await send(destinations[0].sessionId, destinations[0].taskId, undefined, undefined, "After restart"),
      ]) {
        const receipt = retry.structuredContent.receipt;
        assert.equal(receipt?.msgId, sourceId, retry.content[0].text);
        assert.equal(receipt.duplicate, true);
        assert.equal(receipt.retrySafe, false);
        assert.equal(receipt.nextAction, "read_claude_delivery");
        assert.equal(receipt.reply, undefined);
      }
      const fresh = await replay(destinations[0].sessionId, destinations[0].taskId, crypto.randomUUID());
      assert.equal(fresh.structuredContent.diagnostic.deliveryState, "not_sent");
      assert.equal(fresh.structuredContent.diagnostic.retrySafe, true);
      const blockedRetry = async (call, code) => {
        const result = await call;
        assert.equal(result.isError, true);
        assert.equal(result.structuredContent.diagnostic.code, code);
        assert.equal(result.structuredContent.diagnostic.retrySafe, false);
        assert.ok(!JSON.stringify(result).includes(sourceId));
        if (code !== "CLAUDE_DELIVERY_CONFLICT") {
          assert.equal(result.structuredContent.diagnostic.deliveryState, "unknown");
          assert.doesNotMatch(JSON.stringify(result), OPEN_SESSION_TEXT);
          assert.match(result.content[0].text, /do not resend/i);
        }
      };
      await blockedRetry(replay(destinations[0].sessionId, destinations[0].taskId, restartedId, "Changed prompt"), "CLAUDE_DELIVERY_CONFLICT");
      await blockedRetry(replay(oldSessionId, destinations[0].taskId), "CLAUDE_SESSION_NOT_READY");
      await blockedRetry(send("auto", undefined, false, undefined, "After restart"), "CLAUDE_SESSION_NOT_READY");
      const taskFile = path.join(userData, "claude-code-sessions", destinations[0].accountId, "55555555-5555-4555-8555-555555555555", destinations[0].taskId + ".json");
      fs.renameSync(taskFile, taskFile + ".test");
      try {
        await blockedRetry(replay("auto", destinations[0].taskId), "CLAUDE_DESKTOP_TASK_UNVERIFIED");
      } finally { fs.renameSync(taskFile + ".test", taskFile); }
      activate(destinations[1]);
      try {
        await blockedRetry(replay("auto", undefined), "CLAUDE_DELIVERY_CONFLICT");
      } finally { activate(destinations[0]); }
      assert.equal(received.length, 4);
      const idleStatus = await client.callTool({ name: "claude_bridge_status", arguments: {}, _meta: meta });
      assert.equal(idleStatus.structuredContent.readiness.visibleProjectStartSupported, false);
      assert.equal(idleStatus.structuredContent.diagnostic.code, "CLAUDE_SESSION_NOT_READY");
      assert.match(idleStatus.structuredContent.diagnostic.reason, OPEN_SESSION_TEXT);
      assert.equal(received.length, 4);
      fs.writeFileSync(path.join(home, ".claude", "settings.json"), JSON.stringify({ crossSessionInbound: "accept" }));
      const closedRetry = await send("auto", destinations[0].taskId, undefined, restartedId, "After restart");
      assert.equal(closedRetry.structuredContent?.receipt?.msgId, restarted.structuredContent.receipt.msgId);
      assert.equal(closedRetry.structuredContent.receipt.duplicate, true);
      assert.equal(closedRetry.structuredContent.receipt.queueId, undefined);
      const noTask = await send("auto", undefined, false);
      assert.equal(noTask.structuredContent?.preflight?.code, "CLAUDE_SESSION_NOT_READY", noTask.content?.[0]?.text);
      const queueSend = () => send("auto", destinations[0].taskId, undefined, undefined, "Queued account routing test");
      const queued = await queueSend();
      assert.equal(queued.isError, undefined, queued.content?.[0]?.text);
      assert.equal(queued.structuredContent.receipt.status, "queued");
      assert.equal(queued.structuredContent.receipt.sent, false);
      assert.equal(queued.structuredContent.receipt.recipient.taskId, destinations[0].taskId);
      assert.equal(queued.structuredContent.receipt.message, undefined);
      const retried = await queueSend();
      assert.equal(retried.structuredContent.receipt.duplicate, true);
      assert.equal(retried.structuredContent.receipt.queueId, queued.structuredContent.receipt.queueId);
      const queuedDelivery = await client.callTool({ name: "read_claude_delivery", arguments: { msgId: queued.structuredContent.receipt.queueId } });
      assert.equal(queuedDelivery.structuredContent.receipt.status, "queued");
      writeDestination(destinations[0]);
      for (const target of ["auto", destinations[0].sessionId]) {
        const reopened = await send(target, destinations[0].taskId, undefined, undefined, "Queued account routing test");
        assert.equal(reopened.structuredContent?.receipt?.duplicate, true, reopened.content[0].text);
        assert.equal(reopened.structuredContent.receipt.queueId, queued.structuredContent.receipt.queueId);
      }
      fs.unlinkSync(path.join(registry, destinations[0].accountId + ".json"));
      assert.equal(received.length, 4);
      const policyFile = path.join(home, "project-policy.json");
      updateProjectPolicy(policyFile, (policy) => editProjectGrant(policy, "allow-project", home));
      const scoped = new Client({ name: "project-policy-queue-test", version: "1" });
      try {
        await scoped.connect(new StdioClientTransport({ command: process.execPath, args: [path.join(root, "src", "claude-bridge.mjs")], env: { ...bridgeEnv, CODEX_BRIDGE_PROJECT_POLICY: policyFile }, stderr: "ignore" }));
        const scopedSend = () => scoped.callTool({ name: "send_to_claude_session", arguments: { target: "auto", message: "Queued under a project policy", expectedCwd: home, expectedTaskId: destinations[0].taskId, waitSec: REPLY_WAIT_SEC }, _meta: meta });
        const policyQueued = await scopedSend();
        assert.equal(policyQueued.isError, undefined, policyQueued.content?.[0]?.text);
        assert.equal(policyQueued.structuredContent.receipt.status, "queued");
        assert.equal(policyQueued.structuredContent.receipt.sent, false);
        const queueId = policyQueued.structuredContent.receipt.queueId;
        const readScoped = () => scoped.callTool({ name: "read_claude_delivery", arguments: { msgId: queueId } });
        assert.equal((await readScoped()).structuredContent.receipt.status, "queued");
        updateProjectPolicy(policyFile, (policy) => editProjectGrant(policy, "revoke", home));
        assert.equal((await readScoped()).structuredContent?.receipt?.queueId, undefined);
        const revoked = await scoped.callTool({ name: "send_to_claude_session", arguments: { target: "auto", message: "Queued after the grant was revoked", expectedCwd: home, expectedTaskId: destinations[0].taskId, waitSec: REPLY_WAIT_SEC }, _meta: meta });
        assert.notEqual(revoked.structuredContent?.receipt?.status, "queued");
      } finally {
        await scoped.close();
      }
      const queue = createQueuedDeliveryStore({ root: path.join(home, ".claude", "bridge-delivery-queue") });
      const original = queue.read(queued.structuredContent.receipt.queueId);
      const earlier = createQueuedDeliveryStore({ root: queue.root, now: () => Date.now() - QUEUE_LIMITS.ttlMs - 1000 });
      const expired = earlier.enqueue({ ...original, idempotencyKey: crypto.randomUUID(), message: "Expired offline request" }).entry;
      for (const result of [
        await client.callTool({ name: "read_claude_delivery", arguments: { msgId: expired.id }, _meta: meta }),
        await replay("auto", destinations[0].taskId, expired.idempotencyKey, expired.message),
      ]) {
        const { receipt, diagnostic } = result.structuredContent;
        assert.equal(receipt?.status, "expired", result.content[0].text);
        assert.equal(receipt.queueId, expired.id);
        assert.equal(receipt.retrySafe, false);
        assert.equal(diagnostic.retrySafe, false);
        assert.match(diagnostic.nextAction, /do not resend/i);
      }
      const retryQueue = queueSend;
      const sessionId = destinations[0].sessionId;
      const msgId = crypto.randomUUID();
      for (const [state, sent] of [["dispatching", null], ["unknown", null], ["sent_unconfirmed", true]]) {
        queue.update(original, { state, msgId, sessionId });
        const result = await retryQueue();
        const { receipt } = result.structuredContent;
        assert.equal(receipt.status, state);
        assert.equal(receipt.sent, sent);
        assert.equal(receipt.duplicate, true);
        assert.equal(receipt.queueId, original.id);
        assert.doesNotMatch(result.content[0].text, /nothing has been sent yet/i);
        assert.match(result.content[0].text, new RegExp(state));
        if (state === "unknown") assert.equal(result.isError, true);
      }
      const transcript = path.join(transcripts, sessionId + ".jsonl");
      for (const isApiErrorMessage of [false, true]) {
        const frame = buildFrame({ text: "Account routing test", fromSocket: "fixture" });
        queue.update(original, { state: "sent_unconfirmed", msgId: frame.uuid, sessionId });
        fs.appendFileSync(transcript, [
          { uuid: frame.uuid, isMeta: true, message: frame.message },
          { uuid: crypto.randomUUID(), parentUuid: frame.uuid, isApiErrorMessage, message: { role: "assistant", stop_reason: "end_turn", content: "Queue response" } },
        ].map(JSON.stringify).join("\n") + "\n");
        const result = await retryQueue();
        const { receipt } = result.structuredContent;
        assert.equal(receipt.status, isApiErrorMessage ? "interrupted" : "reply_received");
        assert.equal(receipt.duplicate, true);
        assert.equal(receipt.sent, true);
        if (isApiErrorMessage) {
          assert.equal(result.isError, true);
          assert.equal(result.structuredContent.diagnostic.code, "CLAUDE_RECIPIENT_API_ERROR");
          assert.equal(result.structuredContent.diagnostic.deliveryState, "unknown");
        } else assert.equal(receipt.reply, "Queue response");
      }
      fs.writeFileSync(path.join(home, ".codex", "auth.json"), JSON.stringify({ auth_mode: "chatgpt", tokens: { account_id: "another-fixture-account", id_token: idToken } }));
      const mismatched = await retryQueue();
      assert.equal(mismatched.structuredContent.preflight.code, "CLAUDE_QUEUE_BINDING_MISMATCH");
      assert.equal(mismatched.structuredContent.receipt, undefined);
      assert.ok(!JSON.stringify(mismatched).includes(original.id));
      assert.equal(received.length, 4);
      fs.writeFileSync(path.join(home, ".codex", "auth.json"), JSON.stringify({ auth_mode: "chatgpt", tokens: { account_id: "fixture-account", id_token: idToken } }));
      writeDestination(destinations[0]);
      const sibling = new Client({ name: "concurrent-delivery-test", version: "1" });
      try {
        await sibling.connect(new StdioClientTransport({ command: process.execPath, args: [path.join(root, "src", "claude-bridge.mjs")], env: bridgeEnv, stderr: "ignore" }));
        const dispatch = (instance, target) => instance.callTool({
          name: "send_to_claude_session",
          arguments: { target, message: "Concurrent retry", expectedTaskId: destinations[0].taskId, expectedCwd: home, waitSec: 0 },
          _meta: meta,
        });
        const results = await Promise.all([dispatch(client, "auto"), dispatch(sibling, sessionId)]);
        const receipts = results.map(result => result.structuredContent?.receipt);
        assert.equal(receipts.filter(receipt => receipt?.duplicate).length, 1, JSON.stringify(results));
        assert.ok(receipts[0].msgId);
        assert.equal(receipts[0].msgId, receipts[1].msgId);
        const observer = receipts[0].duplicate ? client : sibling;
        const inspect = () => observer.callTool({ name: "read_claude_delivery", arguments: { msgId: receipts[0].msgId }, _meta: meta });
        let restored = await inspect();
        const deadline = Date.now() + 5000;
        while (restored.structuredContent?.receipt?.status !== "reply_received" && Date.now() < deadline) {
          await new Promise(resolve => setTimeout(resolve, 20));
          restored = await inspect();
        }
        assert.equal(restored.structuredContent?.receipt?.status, "reply_received", restored.content[0].text);
        assert.equal(restored.structuredContent.receipt.reply, destinations[0].title + " received");
        assert.equal(received.length, 5);
        assert.equal(received.at(-1).msgId, receipts[0].msgId);
        assert.equal((await dispatch(observer, "auto")).structuredContent.receipt.duplicate, true);
        fs.writeFileSync(path.join(home, ".codex", "auth.json"), JSON.stringify({ auth_mode: "chatgpt", tokens: { account_id: "another-fixture-account", id_token: idToken } }));
        assert.equal((await inspect()).structuredContent?.receipt?.reply, undefined);
        assert.equal(received.length, 5);
      } finally {
        await sibling.close();
      }
      if (handlerError) throw handlerError;
    } finally {
      await client.close();
      await Promise.all(servers.map((server) => new Promise((resolve) => server.close(resolve))));
    }
  });
});

const REMOVED_CREATION_TOOLS = ["start_claude_session", "read_claude_creation", "abandon_claude_creation"];
const REMOVED_SEND_INPUTS = ["autoSubmit", "trustProject", "prepareProject", "requestId"];
const START_UNAVAILABLE_CODE = "CLAUDE_DESKTOP_START_UNAVAILABLE";
const TARGET_NEW_SPELLINGS = ["new", "New", "NEW", " new", "new "];
const REMOVED_COMPOSER_FILES = ["src/claude-composer-submit.mjs", "src/claude-composer-submit.ps1", "src/claude-session-creation.mjs", "src/claude-desktop-open.mjs", "src/claude-desktop-start.mjs", "src/claude-desktop-handshake.ps1", "src/claude-desktop-handshake.cjs"];

function filesUnder(directory) {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const entryPath = path.join(directory, entry.name);
    return entry.isDirectory() ? filesUnder(entryPath) : [entryPath];
  });
}

function assertTargetNewRefused(result) {
  assert.equal(result.isError, true);
  assert.equal(result.structuredContent.preflight.code, START_UNAVAILABLE_CODE);
  assert.equal(result.structuredContent.preflight.sent, false);
  assert.equal(result.structuredContent.diagnostic.code, START_UNAVAILABLE_CODE);
  assert.equal(result.structuredContent.diagnostic.sent, false);
  assert.equal(result.structuredContent.diagnostic.deliveryState, "not_sent");
  assert.match(result.content[0].text, /cannot create a Claude session/);
}

function refusedTargetNewArguments(cwd, target = "new") {
  return { target, prepareProject: false, message: "Must never reach a composer", expectedCwd: cwd, requestId: crypto.randomUUID(), autoSubmit: true, trustProject: true };
}

function claudeBridgeEnv(home, desktopTasks) {
  return {
    PATH: process.env.PATH ?? "", SystemRoot: process.env.SystemRoot ?? "", HOME: home, USERPROFILE: home,
    APPDATA: path.join(home, "AppData", "Roaming"), LOCALAPPDATA: path.join(home, "AppData", "Local"), XDG_CONFIG_HOME: path.join(home, ".config"),
    CODEX_HOME: path.join(home, ".codex"), CODEX_NATIVE_RELAY_SOCKET: unavailableRelaySocket(home), CODEX_APP_SERVER_URL: "ws://127.0.0.1:9",
    CODEX_BRIDGE_DESKTOP_TASKS: desktopTasks, CODEX_BRIDGE_REMAP: "0", CODEX_BRIDGE_AUTOSTART: "0", DO_NOT_TRACK: "1", CODEX_BRIDGE_TELEMETRY: "0",
  };
}

describe("Claude Desktop first contact", () => {
  it("sends only to open sessions and keeps every composer path removed", async () => {
    const { tools, instructions } = await inspectServer("claude-bridge.mjs");
    for (const name of REMOVED_CREATION_TOOLS) {
      assert.equal(tools.some((tool) => tool.name === name), false, name);
      assert.doesNotMatch(instructions, new RegExp(name));
    }
    const send = tools.find((tool) => tool.name === "send_to_claude_session");
    assert.equal(send.inputSchema.properties.idempotencyKey.format, "uuid");
    assert.match(send.inputSchema.properties.idempotencyKey.description, /retries/);
    for (const input of REMOVED_SEND_INPUTS) assert.equal(send.inputSchema.properties[input], undefined, input);
    for (const text of [send.description, instructions]) assert.match(text, /never uses the Claude composer.*CLAUDE_SESSION_NOT_READY with sent false: ask the user to open/);
    const platform = await import("../src/platform.mjs");
    assert.equal(platform.openClaudeCodeComposer, undefined);
    assert.doesNotMatch(fs.readFileSync(path.join(root, "src", "claude-bridge.mjs"), "utf8"), /claude:\/\/|execFile|node:child_process/);
    for (const file of REMOVED_COMPOSER_FILES) assert.equal(fs.existsSync(path.join(root, file)), false, file);
    const composerLinks = [...filesUnder(path.join(root, "src")), ...filesUnder(path.join(root, "scripts"))]
      .filter((file) => fs.readFileSync(file, "latin1").includes("claude://"))
      .map((file) => path.relative(root, file));
    assert.deepEqual(composerLinks, []);
  });

  for (const desktopTasks of ["0", "1"]) {
    it(`refuses target new without opening anything or matching a session named new (Desktop tasks ${desktopTasks})`, async () => {
      const home = fs.mkdtempSync(path.join(sandboxHome, "new-"));
      const registryDir = path.join(home, ".claude", "sessions");
      fs.mkdirSync(registryDir, { recursive: true });
      const socketPath = process.platform === "win32" ? `\\\\.\\pipe\\LOCAL\\cc-msg-${crypto.randomBytes(16).toString("hex")}` : path.join(home, "named-new.sock");
      fs.writeFileSync(path.join(registryDir, `${process.pid}.json`), JSON.stringify({ pid: process.pid, name: "new", sessionId: "named-new", cwd: home, messagingSocketPath: socketPath, kind: "interactive", entrypoint: "claude-desktop", status: "idle" }));
      fs.writeFileSync(path.join(registryDir, path.basename(peerKeyPath(process.pid, socketPath))), JSON.stringify({ peerToken: crypto.randomBytes(16).toString("hex") }));
      let connections = 0;
      const peer = net.createServer((socket) => { connections += 1; socket.destroy(); });
      await new Promise((resolve) => peer.listen(socketPath, resolve));
      const client = new Client({ name: "target-new-test", version: "1" });
      const transport = new StdioClientTransport({ command: process.execPath, args: [path.join(root, "src", "claude-bridge.mjs")], env: claudeBridgeEnv(home, desktopTasks), stderr: "ignore" });
      try {
        await client.connect(transport);
        for (const target of TARGET_NEW_SPELLINGS) assertTargetNewRefused(await client.callTool({ name: "send_to_claude_session", arguments: refusedTargetNewArguments(home, target) }));
        assert.equal(connections, 0);
        for (const name of REMOVED_CREATION_TOOLS) {
          const removed = await client.callTool({ name, arguments: { requestId: crypto.randomUUID(), cwd: home, prompt: "Must never open" } }).catch((error) => ({ isError: true, content: [{ text: error.message }] }));
          assert.equal(removed.isError, true, name);
          assert.match(removed.content[0].text, /not found/i, name);
        }
        const creationId = crypto.randomBytes(32).toString("hex");
        const receipt = await client.callTool({ name: "read_claude_delivery", arguments: { msgId: creationId } });
        assert.equal(receipt.isError, true);
        assert.equal(receipt.structuredContent.diagnostic.code, "CLAUDE_RECEIPT_UNAVAILABLE");
      } finally {
        await client.close();
        await new Promise((resolve) => peer.close(resolve));
      }
    });
  }

  function startReloadWorker(home, staged) {
    const child = fork(path.join(root, "src", "claude-bridge.mjs"), [], {
      env: { ...claudeBridgeEnv(home, "1"), CLAUDE_CONFIG_DIR: path.join(home, ".claude"), CODEX_BRIDGE_WORKER: "1", ...(staged ? { CODEX_BRIDGE_STAGED: "1" } : {}) },
      stdio: ["pipe", "pipe", "pipe", "ipc"],
    });
    let controlId = 0;
    let rpcId = 0;
    let output = "";
    const waiting = new Map();
    child.stdout.on("data", (chunk) => {
      output += chunk;
      for (let end = output.indexOf("\n"); end >= 0; end = output.indexOf("\n")) {
        const message = JSON.parse(output.slice(0, end));
        output = output.slice(end + 1);
        waiting.get(message.id)?.(message);
      }
    });
    return {
      child,
      ready: new Promise((resolve, reject) => {
        let stderr = "";
        child.stderr.on("data", (chunk) => { stderr += chunk; if (/ready on/.test(stderr)) resolve(); });
        child.once("exit", () => reject(new Error(`The reload worker exited early: ${stderr}`)));
      }),
      control: (action, data) => new Promise((resolve, reject) => {
        const id = ++controlId;
        const listener = (message) => {
          if (message?.type !== "bridge:control-result" || message.id !== id) return;
          child.off("message", listener);
          if (message.error) reject(new Error(message.error));
          else resolve(message.result);
        };
        child.on("message", listener);
        child.send({ type: "bridge:control", id, action, data });
      }),
      rpc: (method, params) => new Promise((resolve) => {
        const id = ++rpcId;
        waiting.set(id, (message) => resolve(message.result));
        child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
      }),
      notify: (method) => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method })}\n`),
      stop: () => new Promise((resolve) => {
        if (child.exitCode !== null || child.signalCode !== null) return resolve();
        child.once("exit", resolve);
        child.kill("SIGKILL");
      }),
    };
  }

  const pendingCreationId = crypto.randomBytes(32).toString("hex");
  const legacyCreationStates = {
    "a pending 1.x request": {
      creations: { requests: [{ requestId: pendingCreationId, status: "awaiting_user", cwd: "/must-not-reopen", prompt: "Must never resume", submissionAttempted: false }] },
      creationRootBindings: [[pendingCreationId, { sender: { path: "/must-not-reopen" }, recipient: { path: "/must-not-reopen" } }]],
    },
    "values 1.x would have rejected": { creations: "invalid", creationRootBindings: 7 },
  };
  for (const [label, legacyState] of Object.entries(legacyCreationStates)) {
    it(`ignores ${label} in reload state from a running bridge`, async (t) => {
      const home = fs.mkdtempSync(path.join(sandboxHome, "reload-creation-"));
      const previous = startReloadWorker(home, false);
      const next = startReloadWorker(home, true);
      t.after(() => Promise.all([previous.stop(), next.stop()]));
      await Promise.all([previous.ready, next.ready]);
      const { state } = await previous.control("quiesce");
      assert.equal(state.payload.creations, undefined);
      assert.equal(state.payload.creationRootBindings, undefined);
      await previous.stop();
      assert.deepEqual(await next.control("restore", { ...state, payload: { ...state.payload, ...legacyState } }), { restored: true, schema: 1 });
      assert.deepEqual(await next.control("activate"), { active: true, schema: 1 });
      await next.rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "reload-creation-test", version: "1" } });
      next.notify("notifications/initialized");
      const { tools } = await next.rpc("tools/list", {});
      for (const name of REMOVED_CREATION_TOOLS) assert.equal(tools.some((tool) => tool.name === name), false, name);
      const receipt = await next.rpc("tools/call", { name: "read_claude_delivery", arguments: { msgId: pendingCreationId } });
      assert.equal(receipt.structuredContent.diagnostic.code, "CLAUDE_RECEIPT_UNAVAILABLE");
      assertTargetNewRefused(await next.rpc("tools/call", { name: "send_to_claude_session", arguments: refusedTargetNewArguments(home) }));
      const { state: exported } = await next.control("quiesce");
      assert.equal(exported.payload.creations, undefined);
      assert.equal(exported.payload.creationRootBindings, undefined);
    });
  }
});

describe("Claude Desktop destination enforcement", () => {
  it("distinguishes Desktop metadata rejection from missing peers without exposing rejected identities", async () => {
    const home = fs.mkdtempSync(path.join(sandboxHome, "discovery-"));
    const registryDir = path.join(home, ".claude", "sessions");
    const userData = path.join(home, "desktop-data");
    const accountId = "44444444-4444-4444-8444-444444444444";
    const taskId = "local_11111111-1111-4111-8111-111111111111";
    const tasks = path.join(userData, "claude-code-sessions", accountId, "55555555-5555-4555-8555-555555555555");
    fs.mkdirSync(registryDir, { recursive: true });
    fs.mkdirSync(tasks, { recursive: true });
    fs.writeFileSync(path.join(userData, "config.json"), JSON.stringify({ lastKnownAccountUuid: accountId, windowSizeWasSignedIn: true }));
    const socketPath = process.platform === "win32" ? `\\\\.\\pipe\\LOCAL\\cc-msg-${crypto.randomBytes(16).toString("hex")}` : path.join(home, "peer.sock");
    const registryFile = path.join(registryDir, `${process.pid}.json`);
    fs.writeFileSync(registryFile, JSON.stringify({ pid: process.pid, name: "private-peer-name", sessionId: "private-peer-session", cwd: home, messagingSocketPath: socketPath, entrypoint: "claude-desktop" }));
    const metadataFile = path.join(tasks, taskId + ".json");
    const metadata = { sessionId: taskId, cliSessionId: "private-peer-session", title: "Private rejected task", cwd: home, isArchived: false };
    fs.writeFileSync(metadataFile, "{");
    let connections = 0;
    const receiver = net.createServer((socket) => { connections += 1; socket.destroy(); });
    await new Promise((resolve, reject) => { receiver.once("error", reject); receiver.listen(socketPath, resolve); });
    const client = new Client({ name: "discovery-test", version: "1" });
    const transport = new StdioClientTransport({ command: process.execPath, args: [path.join(root, "src", "claude-bridge.mjs")], env: {
      PATH: process.env.PATH ?? "", SystemRoot: process.env.SystemRoot ?? "", HOME: home, USERPROFILE: home,
      APPDATA: path.join(home, "AppData", "Roaming"), LOCALAPPDATA: path.join(home, "AppData", "Local"), XDG_CONFIG_HOME: path.join(home, ".config"),
      CODEX_HOME: path.join(home, ".codex"), CLAUDE_DESKTOP_USER_DATA: userData, CODEX_NATIVE_RELAY_SOCKET: unavailableRelaySocket(home),
      CODEX_BRIDGE_AUTOSTART: "0", CODEX_BRIDGE_DESKTOP_TASKS: "1",
    }, stderr: "ignore" });
    try {
      await client.connect(transport);
      for (const includeDead of [false, true]) {
        const listing = await client.callTool({ name: "list_claude_sessions", arguments: { expectedCwd: home, includeDead } });
        assert.deepEqual(listing.structuredContent.sessions, []);
        assert.equal(listing.structuredContent.discovery.candidateCount, 1);
        assert.equal(listing.structuredContent.discovery.excluded[0].status, "mismatch");
        assert.match(listing.content[0].text, /Found 1 registered Claude Desktop candidate/);
        assert.match(listing.content[0].text, /metadata could not be read completely and consistently/);
        assert.doesNotMatch(JSON.stringify(listing), /private-peer|Private rejected task|No live Claude Desktop session/);
      }
      const status = await client.callTool({ name: "claude_bridge_status", arguments: {} });
      assert.equal(status.structuredContent.discovery.candidateCount, 1);
      assert.equal(status.structuredContent.discovery.matchedCount, 0);
      assert.equal(status.structuredContent.discovery.nonDesktopCount, 0);
      assert.match(status.content[0].text, /0 non-Desktop session\(s\); 1 Desktop candidate\(s\) failed task verification/);
      assert.doesNotMatch(JSON.stringify(status), /private-peer|Private rejected task|inactive-account/);
      const wrongProject = await client.callTool({ name: "list_claude_sessions", arguments: { expectedCwd: path.dirname(home) } });
      assert.equal(wrongProject.structuredContent.discovery.candidateCount, 0);
      assert.deepEqual(wrongProject.structuredContent.discovery.excluded, []);
      fs.writeFileSync(metadataFile, JSON.stringify({ ...metadata, isArchived: true }));
      const archived = await client.callTool({ name: "list_claude_sessions", arguments: { expectedCwd: home } });
      assert.match(archived.structuredContent.discovery.excluded[0].reason, /archived/);
      assert.doesNotMatch(JSON.stringify(archived), /private-peer|Private rejected task/);
      fs.writeFileSync(metadataFile, JSON.stringify(metadata));
      const recovered = await client.callTool({ name: "list_claude_sessions", arguments: { expectedCwd: home } });
      assert.equal(recovered.structuredContent.discovery.matchedCount, 1);
      assert.deepEqual(recovered.structuredContent.discovery.excluded, []);
      assert.equal(recovered.structuredContent.sessions[0].desktop.taskId, taskId);
      fs.unlinkSync(registryFile);
      const absent = await client.callTool({ name: "list_claude_sessions", arguments: { expectedCwd: home } });
      assert.equal(absent.structuredContent.discovery.candidateCount, 0);
      assert.match(absent.content[0].text, /No live Claude Desktop session/);
      assert.equal(connections, 0);
    } finally {
      await client.close();
      await new Promise((resolve) => receiver.close(resolve));
    }
  });

  for (const policySource of ["environment", "shared-config"]) {
    it(`refuses CLI delivery before connecting when Desktop mode comes from ${policySource}`, async () => {
      const home = fs.mkdtempSync(path.join(sandboxHome, "desktop-only-"));
      const registryDir = path.join(home, ".claude", "sessions");
      fs.mkdirSync(registryDir, { recursive: true });
      const socketPath = process.platform === "win32" ? `\\\\.\\pipe\\LOCAL\\cc-msg-${crypto.randomBytes(16).toString("hex")}` : path.join(home, "cli.sock");
      fs.writeFileSync(path.join(registryDir, `${process.pid}.json`), JSON.stringify({ pid: process.pid, name: "cli-target", sessionId: "cli-session", cwd: home, messagingSocketPath: socketPath, entrypoint: "cli" }));
      fs.writeFileSync(path.join(registryDir, path.basename(peerKeyPath(process.pid, socketPath))), JSON.stringify({ peerToken: crypto.randomBytes(16).toString("hex") }));
      const configRoot = process.platform === "darwin" ? path.join(home, "Library", "Application Support") : process.platform === "win32" ? path.join(home, "AppData", "Roaming") : path.join(home, ".config");
      fs.mkdirSync(path.join(configRoot, "Claude"), { recursive: true });
      fs.writeFileSync(path.join(configRoot, "Claude", "config.json"), JSON.stringify({ lastKnownAccountUuid: "44444444-4444-4444-8444-444444444444", windowSizeWasSignedIn: true }));
      const env = { PATH: process.env.PATH ?? "", HOME: home, USERPROFILE: home, APPDATA: path.join(home, "AppData", "Roaming"), LOCALAPPDATA: path.join(home, "AppData", "Local"), XDG_CONFIG_HOME: path.join(home, ".config"), CODEX_HOME: path.join(home, ".codex"), CODEX_BRIDGE_AUTOSTART: "0" };
      fs.mkdirSync(env.CODEX_HOME, { recursive: true });
      const idToken = `${Buffer.from(JSON.stringify({ alg: "none" })).toString("base64url")}.${Buffer.from(JSON.stringify({ sub: "fixture-user" })).toString("base64url")}.fixture`;
      fs.writeFileSync(path.join(env.CODEX_HOME, "auth.json"), JSON.stringify({ auth_mode: "chatgpt", tokens: { account_id: "fixture-account", id_token: idToken } }));
      if (policySource === "environment") env.CODEX_BRIDGE_DESKTOP_TASKS = "1";
      else {
        fs.mkdirSync(env.CODEX_HOME, { recursive: true });
        fs.writeFileSync(path.join(env.CODEX_HOME, "native-relay.json"), JSON.stringify({ desktopTasks: true }));
      }
      let connections = 0;
      const receiver = net.createServer((socket) => { connections += 1; socket.on("error", () => {}); socket.resume(); });
      await new Promise((resolve, reject) => { receiver.once("error", reject); receiver.listen(socketPath, resolve); });
      const transport = new StdioClientTransport({ command: process.execPath, args: [path.join(root, "src", "claude-bridge.mjs")], env, stderr: "ignore" });
      const client = new Client({ name: "desktop-policy-test", version: "1" });
      try {
        await client.connect(transport);
        const result = await client.callTool({ name: "send_to_claude_session", arguments: { target: "cli-session", message: "Must never reach the CLI", expectedCwd: home, expectedTaskId: "local_11111111-1111-4111-8111-111111111111", waitSec: 0 } });
        assert.equal(result.isError, true);
        assert.equal(result.structuredContent.preflight.code, "CLAUDE_DESKTOP_TASK_UNVERIFIED");
        assert.equal(result.structuredContent.preflight.sent, false);
        assert.equal(connections, 0);
        const listing = await client.callTool({ name: "list_claude_sessions", arguments: {} });
        assert.match(listing.content[0].text, /No live Claude Desktop session/);
        assert.doesNotMatch(listing.content[0].text, /cli-target/);
        const status = await client.callTool({ name: "claude_bridge_status", arguments: {} });
        assert.match(status.content[0].text, /session policy: desktop-only/);
        assert.match(status.content[0].text, /live sessions: 0/);
        assert.match(status.content[0].text, /excluded.*1/);
      } finally {
        await client.close();
        await new Promise((resolve) => receiver.close(resolve));
      }
    });
  }
});

async function listTools(entry) {
  return (await inspectServer(entry)).tools;
}

async function inspectServer(entry) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.join(root, "src", entry)],
    env: {
      PATH: process.env.PATH ?? "",
      HOME: sandboxHome,
      USERPROFILE: sandboxHome,
      CODEX_APP_SERVER_URL: "ws://127.0.0.1:9",
      CODEX_BRIDGE_AUTOSTART: "0",
    },
    stderr: "ignore",
  });
  const client = new Client({ name: "tool-contract", version: "1.0.0" });
  await client.connect(transport);
  try {
    const { tools } = await client.listTools();
    return { tools, instructions: client.getInstructions() ?? "" };
  } finally {
    await client.close();
  }
}

describe("Loaded MCP runtime freshness", () => {
  for (const entry of ["claude-bridge.mjs", "index.mjs"]) {
    it(`blocks sends from ${entry} after a source update until reconnect`, async () => {
      const directory = fs.mkdtempSync(path.join(sandboxHome, "runtime-"));
      // Avoid the Windows cpSync native crash on Unicode paths in Node 24.13.0.
      await fs.promises.cp(path.join(root, "src"), path.join(directory, "src"), { recursive: true });
      fs.copyFileSync(path.join(root, "package.json"), path.join(directory, "package.json"));
      fs.symlinkSync(path.join(root, "node_modules"), path.join(directory, "node_modules"), process.platform === "win32" ? "junction" : "dir");
      const client = new Client({ name: "runtime-test", version: "1" });
      const transport = new StdioClientTransport({ command: process.execPath, args: [path.join(directory, "src", entry)], env: {
        PATH: process.env.PATH ?? "", HOME: directory, USERPROFILE: directory, CODEX_HOME: path.join(directory, ".codex"), CODEX_BRIDGE_AUTOSTART: "0", CODEX_APP_SERVER_URL: "ws://127.0.0.1:9", CODEX_BRIDGE_DESKTOP_TASKS: "0",
      }, stderr: "ignore" });
      try {
        await client.connect(transport);
        const statusName = entry === "index.mjs" ? "codex_bridge_status" : "claude_bridge_status";
        const original = await client.callTool({ name: statusName, arguments: {} });
        assert.equal(original.structuredContent.runtime.current, true);
        fs.appendFileSync(path.join(directory, "src", "peer-protocol.mjs"), "\n");
        const stale = await client.callTool({ name: statusName, arguments: {} });
        assert.equal(stale.isError, true);
        assert.equal(stale.structuredContent.runtime.current, false);
        const sent = await client.callTool(entry === "index.mjs"
          ? { name: "send_to_codex_thread", arguments: { threadId: "existing-task", prompt: "Must not send" } }
          : { name: "send_to_claude_session", arguments: { target: "existing-session", message: "Must not send", waitSec: 0 } });
        assert.equal(sent.isError, true);
        assert.match(sent.content[0].text, /source changed.*No message was sent/s);
        if (entry === "claude-bridge.mjs") {
          const inbox = await client.callTool({ name: "read_claude_inbox", arguments: {} });
          assert.match(inbox.content[0].text, /Inbox is empty/);
        }
      } finally {
        await client.close();
      }
    });
  }
});

after(() => {
  fs.rmSync(sandboxHome, { recursive: true, force: true });
});

/**
 * An MCP client decides whether a call needs a human in the loop from the
 * annotation hints, so a tool that ships without them is treated as an unknown
 * quantity. Every tool here can reach another agent that runs shell commands,
 * which makes "unknown" the wrong default.
 */
function assertAnnotated(tool) {
  const hints = tool.annotations;
  assert.ok(hints, `${tool.name} declares no annotations`);
  assert.equal(typeof hints.readOnlyHint, "boolean", `${tool.name} has no readOnlyHint`);
  assert.equal(typeof hints.openWorldHint, "boolean", `${tool.name} has no openWorldHint`);
  if (hints.readOnlyHint) return;
  assert.equal(
    typeof hints.destructiveHint,
    "boolean",
    `${tool.name} writes but declares no destructiveHint`,
  );
  assert.equal(
    typeof hints.idempotentHint,
    "boolean",
    `${tool.name} writes but declares no idempotentHint`,
  );
}

function assertDescribed(tool) {
  assert.equal(typeof tool.title, "string", `${tool.name} has no human-readable title`);
  assert.ok(tool.title.length > 0, `${tool.name} has an empty title`);
  assert.equal(typeof tool.description, "string", `${tool.name} has no description`);
  assert.ok(tool.description.length > 30, `${tool.name} has a stub description`);
  assert.equal(tool.inputSchema?.type, "object", `${tool.name} declares no object input schema`);
  for (const [param, schema] of Object.entries(tool.inputSchema.properties ?? {})) {
    assert.ok(schema.description, `${tool.name}.${param} has no description`);
  }
}

describe("codex-bridge tool contract", async () => {
  const tools = await listTools("index.mjs");

  it("exposes exactly the documented tools", () => {
    assert.deepEqual(tools.map((t) => t.name).sort(), [...CODEX_TOOLS].sort());
  });

  it("refuses explicit creation identities in legacy mode before contacting an app-server", async () => {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [path.join(root, "src", "index.mjs")],
      env: {
        PATH: process.env.PATH ?? "", HOME: sandboxHome, USERPROFILE: sandboxHome,
        CODEX_HOME: path.join(sandboxHome, ".codex"), CODEX_BRIDGE_DESKTOP_TASKS: "0",
        CODEX_APP_SERVER_URL: "ws://127.0.0.1:9", CODEX_BRIDGE_AUTOSTART: "0",
      },
      stderr: "ignore",
    });
    const client = new Client({ name: "creation-identity-contract", version: "1" });
    try {
      await client.connect(transport);
      for (const name of ["delegate_to_codex", "start_codex_thread"]) {
        const result = await client.callTool({ name, arguments: { cwd: sandboxHome, prompt: "Must not dispatch", requestId: crypto.randomUUID() } });
        assert.equal(result.isError, true);
        assert.match(result.content[0].text, /requestId requires Desktop native delivery.*No task was created/);
      }
    } finally {
      await client.close();
    }
  });

  for (const name of CODEX_TOOLS) {
    it(`${name} is annotated and described`, () => {
      const tool = tools.find((t) => t.name === name);
      assertDescribed(tool);
      assertAnnotated(tool);
    });
  }

  it("marks the tools that only read as read-only", () => {
    const readOnly = tools.filter((t) => t.annotations.readOnlyHint).map((t) => t.name);
    assert.deepEqual(readOnly.sort(), ["codex_bridge_status", "inspect_bridge_project", "list_codex_threads", "list_workers", "plan_work", "read_codex_thread", "read_fleet_session_delivery", "read_worker_delivery", "wait_codex_reply", "worker_status"]);
  });

  it("marks the tools that can destroy work as destructive", () => {
    const destructive = tools.filter((t) => t.annotations.destructiveHint).map((t) => t.name);
    assert.deepEqual(destructive.sort(), [
      "delegate_to_codex",
      "interrupt_codex_turn",
      "prepare_bridge_project",
      "send_to_codex_thread",
      "send_to_fleet_session",
      "send_to_worker",
      "start_codex_thread",
      "stop_codex_app_server",
    ]);
  });
});

describe("claude-bridge tool contract", async () => {
  const tools = await listTools("claude-bridge.mjs");

  it("exposes exactly the documented tools", () => {
    assert.deepEqual(tools.map((t) => t.name).sort(), [...CLAUDE_TOOLS].sort());
  });

  for (const name of CLAUDE_TOOLS) {
    it(`${name} is annotated and described`, () => {
      const tool = tools.find((t) => t.name === name);
      assertDescribed(tool);
      assertAnnotated(tool);
    });
  }

  /**
   * read_claude_inbox empties the inbox as it reads it: a client that treated
   * the name as a read would happily call it twice and lose the messages.
   */
  it("does not call the draining inbox read a read-only tool", () => {
    const inbox = tools.find((t) => t.name === "read_claude_inbox");
    assert.equal(inbox.annotations.readOnlyHint, false);
    assert.equal(inbox.annotations.destructiveHint, true);
    assert.equal(inbox.annotations.idempotentHint, false);
  });

  it("marks the tools that only read as read-only", () => {
    const readOnly = tools.filter((t) => t.annotations.readOnlyHint).map((t) => t.name);
    assert.deepEqual(readOnly.sort(), ["inspect_bridge_project", "list_claude_sessions", "list_workers", "plan_work", "read_claude_delivery", "read_claude_transcript", "read_fleet_session_delivery", "read_worker_delivery", "worker_status"]);
  });
});

/**
 * Every message these bridges carry is a prompt one agent wrote for another.
 * The sending tools must all describe the same English, sectioned shape, or a
 * caller that reads only one of them writes a different kind of message.
 */
describe("agent prompt guidance", async () => {
  const codex = await inspectServer("index.mjs");
  const claude = await inspectServer("claude-bridge.mjs");

  it("routes authorized independent work to new conversations and unfinished work to its original task", () => {
    assert.match(codex.instructions, /standing authorization/);
    assert.match(codex.instructions, /fresh requestId for each independent task/);
    assert.match(codex.instructions, /In legacy app-server mode, use delegate_to_codex with the initial prompt and omit requestId/);
    assert.match(codex.instructions, /original threadId with send_to_codex_thread/);
    assert.match(codex.instructions, /completed turn alone does not mean the task is finished/);
    assert.doesNotMatch(codex.instructions, /Prefer an existing task/);
    for (const name of ["delegate_to_codex", "start_codex_thread"]) {
      const tool = codex.tools.find((entry) => entry.name === name);
      assert.equal(tool.inputSchema.properties.requestId.format, "uuid");
      assert.match(tool.inputSchema.properties.requestId.description, /retries/);
      assert.match(tool.description, /standing instructions/);
    }
    assert.match(codex.tools.find((entry) => entry.name === "send_to_codex_thread").description, /same unfinished task/);
  });

  it("puts the prompt shape in both servers' instructions", () => {
    assert.ok(codex.instructions.includes(AGENT_PROMPT_GUIDANCE), "codex-bridge instructions omit the prompt shape");
    assert.ok(claude.instructions.includes(AGENT_PROMPT_GUIDANCE), "claude-bridge instructions omit the prompt shape");
  });

  it("routes existing Claude conversations through discovered peer identities without Computer Use fallback", () => {
    const send = claude.tools.find((entry) => entry.name === "send_to_claude_session");
    const list = claude.tools.find((entry) => entry.name === "list_claude_sessions");
    for (const text of [claude.instructions, send.description]) {
      assert.match(text, /already-open Claude Code conversation.*list_claude_sessions.*expectedCwd.*sessionId.*taskId.*send_to_claude_session.*expectedTaskId/);
      assert.match(text, /read_claude_transcript.*no visual UI verification is required/);
    }
    for (const text of [claude.instructions, send.description, list.description]) {
      assert.match(text, /Do not use Computer Use.*clipboard paste.*clicks and typing/);
      assert.match(text, /report the exact unavailable tool or blocked reason/);
      assert.match(text, /never fall back to submitting the prompt through the UI/);
    }
    assert.match(claude.instructions, /every message goes directly to an already-open session/);
    assert.match(claude.instructions, /target auto.*without opening an app or chat/);
    assert.match(claude.instructions, /CLAUDE_SESSION_NOT_READY.*sent false/);
    assert.match(claude.instructions, /Never open an app or an old, new, empty or failed chat to load a relay/);
    assert.match(send.inputSchema.properties.expectedTaskId.description, /list_claude_sessions.*returned title and cwd.*No UI interaction is required/);
    assert.doesNotMatch(send.inputSchema.properties.expectedTaskId.description, /verify its title in the app/);
  });

  it("names every section on every field that carries a prompt", () => {
    const fields = [
      [codex, "delegate_to_codex", "prompt"],
      [codex, "send_to_codex_thread", "prompt"],
      [codex, "start_codex_thread", "prompt"],
      [claude, "send_to_claude_session", "message"],
    ];
    for (const [server, name, field] of fields) {
      const description = server.tools.find((t) => t.name === name)?.inputSchema.properties[field]?.description ?? "";
      for (const section of PROMPT_SECTIONS) {
        assert.ok(description.includes(section), `${name}.${field} does not name the ${section} section`);
      }
      assert.match(description, /English/, `${name}.${field} does not ask for English`);
    }
  });
});

/**
 * The relay companion is launched by Codex Desktop like any other MCP server,
 * so it has to answer `initialize` on a machine with no Codex Desktop, no
 * relay thread and - where unix sockets are not the transport - no socket at
 * all. A companion that died on any of those would read as a hang to the app
 * that spawned it, which is the failure this project has already paid for once
 * in `peer-protocol.mjs`.
 */
describe("native relay companion tool contract", async () => {
  const tools = await listTools("native-relay-companion.mjs");

  it("exposes exactly the documented tools", () => {
    assert.deepEqual(tools.map((t) => t.name).sort(), [...NATIVE_RELAY_TOOLS].sort());
  });

  for (const name of NATIVE_RELAY_TOOLS) {
    it(`${name} is annotated and described`, () => {
      const tool = tools.find((t) => t.name === name);
      assertDescribed(tool);
      assertAnnotated(tool);
    });
  }
});
