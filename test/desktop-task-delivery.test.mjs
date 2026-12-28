import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { DesktopTaskDelivery, DESKTOP_TOOL_BUDGET_MS, desktopCreationBudgetMs, UNASSIGNED_WORKSPACE_GRACE_MS } from "../src/thread-delivery.mjs";
import { DesktopTaskReceipts } from "../src/desktop-task-receipts.mjs";
import { NativeCreationReceipts } from "../src/native-creation-receipts.mjs";
import { handleRelayRequest, createNativeScopeAuthorizer } from "../src/native-relay-companion.mjs";
import { NativeRelayError } from "../src/native-relay.mjs";
import { BridgeSecurityPolicy } from "../src/security-policy.mjs";
import { captureCodexRolloutWatermark, resolveCodexNativeDispatchResponse } from "../src/codex-native-response.mjs";
import { createProjectScope, editProjectGrant, updateProjectPolicy } from "../src/project-policy.mjs";

function fixture(t, { dispatch, now = Date.now, sleep, beforeRequest, beforeWrite, accountContext, senderContext, captureResponse, readResponse, inspectResponse, resolveResponse, securityFactory, openProject } = {}) {
  const directory = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "desktop-receipt-delivery-")));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const cwd = path.join(directory, "project");
  fs.mkdirSync(cwd);
  const calls = [];
  const registered = [];
  const observedIds = new Set();
  let creates = 0;
  let status = "active";
  let turnStatus = "inProgress";
  const security = {
    assertCwd(value) { assert.equal(path.relative(cwd, value), "", "Unexpected workspace"); },
    assertThread() {},
    registerThread(id) { registered.push(id); },
  };
  const relay = { async requestDesktop(operation, args, options) {
    if (senderContext) {
      await beforeWrite?.({ operation, args });
      await options.beforeSend?.();
    }
    options.beforeWrite?.();
    calls.push({ operation, args, options });
    const override = await dispatch?.({ operation, args, options, cwd, calls });
    if (override !== undefined) return { result: override, executorThreadId: "executor-thread" };
    if (operation === "list_projects") return { result: { projects: [{ projectId: "project", projectKind: "local", hostId: "local", path: cwd, label: "Existing project" }] } };
    if (operation === "create_thread") return { result: { threadId: `task-${++creates}`, hostId: "local", firstTurn: { status: "accepted" } } };
    if (operation === "read_thread") {
      observedIds.add(args.threadId);
      return { result: { thread: { id: args.threadId, hostId: "local", cwd, status, title: "Stable task" }, turns: [{ id: "turn", status: turnStatus }] }, executorThreadId: "executor-thread" };
    }
    if (operation === "list_threads") return { result: { pinnedThreads: [], threads: [...observedIds].map((id) => ({ id, kind: "codex", hostId: "local", cwd, projectId: "project" })) } };
    if (operation === "navigate_to_codex_page") return { result: { navigated: true } };
    throw new Error(`Unexpected operation ${operation}`);
  } };
  const receipts = new DesktopTaskReceipts({ directory: path.join(directory, "receipts") });
  const createDelivery = () => new DesktopTaskDelivery({ relay, security: securityFactory?.(cwd) ?? security, now, sleep, beforeRequest, accountContext, senderContext, captureResponse, readResponse, inspectResponse, resolveResponse, openProject, receipts: new DesktopTaskReceipts({ directory: receipts.directory }) });
  return { directory, cwd, calls, registered, receipts, createDelivery, delivery: createDelivery(), setState(nextStatus, nextTurn) { status = nextStatus; turnStatus = nextTurn; } };
}

describe("Desktop project registration on first handoff", () => {
  it("gives missing Mac folders a cold-start budget without overriding shorter limits or changing existing tasks", () => {
    const mac = { platform: "darwin", missingLocal: true };
    assert.equal(desktopCreationBudgetMs(mac), 120000);
    assert.equal(desktopCreationBudgetMs({ ...mac, timeoutSec: 25 }), 25000);
    assert.equal(desktopCreationBudgetMs({ ...mac, timeoutSec: 600 }), 120000);
    assert.equal(desktopCreationBudgetMs({ ...mac, missingLocal: false }), 40000);
    assert.equal(desktopCreationBudgetMs({ ...mac, platform: "win32" }), 40000);
    assert.equal(desktopCreationBudgetMs({ ...mac, platform: "linux" }), 40000);
  });

  const accounts = { claude: "a".repeat(64), codex: "b".repeat(64) };
  const project = (cwd) => ({ projectId: "project", projectKind: "local", hostId: "local", path: cwd });
  const absent = ({ operation }) => operation === "list_projects" ? { projects: [] } : undefined;
  function pending(t, options = {}) {
    const f = fixture(t, {
      accountContext: () => accounts,
      senderContext: () => ({ status: "verified", cwd: f.cwd }),
      beforeRequest() {},
      openProject: () => assert.fail("Must not open the project"),
      dispatch: absent,
      ...options,
    });
    return f;
  }

  it("opens only the selected directory, then sends once to the verified local ID after registration", async (t) => {
    let time = 0, opened = 0;
    const phases = [];
    const f = pending(t, {
      now: () => time, sleep: async (ms) => { time += ms; },
      senderContext: () => ({ status: "verified", cwd: f.directory }),
      beforeRequest({ operation, args, phase }) {
        if (operation !== "open_project") return;
        assert.deepEqual(args, { cwd: f.cwd });
        phases.push(phase);
      },
      async openProject(cwd, options) {
        assert.equal(cwd, f.cwd);
        assert.deepEqual(Object.keys(options).sort(), ["beforeOpen", "timeoutMs"]);
        assert.equal(options.timeoutMs, 9000);
        await options.beforeOpen();
        opened++;
      },
      dispatch({ operation, cwd }) {
        if (operation === "list_projects" && (!opened || time < 500)) return { projects: [{ ...project(path.dirname(cwd)), projectId: "parent" }] };
        if (operation === "create_thread") assert.ok(time >= 500);
      },
    });
    const args = { cwd: f.cwd, prompt: "Private task brief", requestId: randomUUID(), deadline: 9000 };
    const result = await f.delivery.create(args);
    assert.equal(result.projectId, "project");
    assert.equal(result.cwd, f.cwd);
    assert.deepEqual(phases, ["write", "launch"]);
    assert.equal((await f.createDelivery().create(args)).threadId, result.threadId);
    assert.equal(opened, 1);
    assert.deepEqual(f.calls.filter(call => call.operation === "create_thread").map(call => call.args), [
      { prompt: args.prompt, title: undefined, target: { type: "project", projectId: "project", environment: { type: "local" } } },
    ]);
  });

  it("uses an already registered project and skips registration when another caller just added it", async (t) => {
    for (const race of [false, true]) {
      let queries = 0;
      const f = pending(t, { dispatch({ operation }) {
        if (operation === "list_projects" && race && queries++ === 0) return { projects: [] };
      } });
      assert.equal((await f.delivery.create({ cwd: f.cwd, prompt: "Task" })).projectId, "project");
    }
  });

  it("uses the primary folder of a multi-root project and refuses secondary or conflicting roots", async (t) => {
    for (const mode of ["primary", "secondary", "conflict"]) {
      const f = pending(t, { dispatch({ operation, cwd }) {
        if (operation !== "list_projects") return;
        const other = path.dirname(cwd);
        const rootPaths = mode === "primary" ? [cwd, other] : [other, cwd];
        return { projects: [{ ...project(mode === "secondary" ? other : cwd), rootPaths }] };
      } });
      const task = f.delivery.create({ cwd: f.cwd, prompt: "Task" });
      if (mode === "primary") assert.equal((await task).projectId, "project");
      else await assert.rejects(task, /primary root/);
      assert.equal(f.calls.filter(call => call.operation === "create_thread").length, mode === "primary" ? 1 : 0);
    }
  });

  it("serializes registration across independent local bridge processes sharing a receipt directory", async (t) => {
    const launched = Promise.withResolvers();
    const release = Promise.withResolvers();
    let opens = 0, visible = false;
    const f = pending(t, {
      async openProject() {
        opens++;
        launched.resolve();
        await release.promise;
      },
      sleep: async () => { visible = true; release.resolve(); },
      dispatch: args => visible ? undefined : absent(args),
    });
    const first = f.delivery.create({ cwd: f.cwd, prompt: "One" });
    await launched.promise;
    const second = f.createDelivery().create({ cwd: f.cwd, prompt: "Two" });
    const results = await Promise.all([first, second]);
    assert.equal(opens, 1);
    assert.equal(new Set(results.map(result => result.threadId)).size, 2);
    assert.equal(f.calls.filter(call => call.operation === "create_thread").length, 2);
  });

  it("does not open on revoked policy, pinned roots, opt-out, missing authorization or ineligible projects", async (t) => {
    for (const mode of ["pinned", "disabled", "no-sender", "no-account", "ambiguous", "remote", "missing-id", "revoked"]) {
      const f = pending(t, {
        ...(mode === "no-sender" ? { senderContext: undefined } : {}),
        ...(mode === "no-account" ? { accountContext: undefined } : {}),
        securityFactory(cwd) {
          if (mode === "pinned") return new BridgeSecurityPolicy({ CODEX_BRIDGE_HARDENED: "1", CODEX_BRIDGE_THREAD_POLICY: "roots",
            CODEX_BRIDGE_REMAP: "0", CODEX_BRIDGE_AUTOSTART: "0", CODEX_BRIDGE_DESKTOP_TASKS: "1", CODEX_BRIDGE_ALLOWED_ROOTS: cwd });
          if (mode === "revoked") {
            const file = path.join(path.dirname(cwd), "policy.json");
            updateProjectPolicy(file, policy => editProjectGrant(policy, "allow-project", cwd));
            return new BridgeSecurityPolicy({ CODEX_BRIDGE_PROJECT_POLICY: file });
          }
        },
        beforeRequest({ operation }) {
          if (mode === "revoked" && operation === "open_project") {
            updateProjectPolicy(path.join(f.directory, "policy.json"), policy => editProjectGrant(policy, "revoke", f.cwd));
          }
        },
        dispatch({ operation, cwd }) {
          if (operation !== "list_projects") return;
          const item = project(cwd);
          if (mode === "ambiguous") return { projects: [item, { ...item, projectId: "copy" }] };
          if (mode === "remote") return { projects: [{ ...item, hostId: "remote" }] };
          if (mode === "missing-id") return { projects: [{ ...item, projectId: " " }] };
          return { projects: [] };
        },
      });
      await assert.rejects(f.delivery.create({ cwd: f.cwd, prompt: "Task", prepareProject: mode !== "disabled" }),
        mode === "revoked" ? /revoked/i : { code: "DESKTOP_PROJECT_UNMATCHED" });
      assert.equal(f.calls.some(call => call.operation === "create_thread"), false);
    }
  });

  it("refuses to register a linked worktree", async (t) => {
    const f = pending(t);
    const main = path.join(f.directory, "main");
    const git = (...args) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false",
      "-c", "core.hooksPath=", ...args], { cwd: f.directory, windowsHide: true, stdio: "pipe", timeout: 30000,
      env: Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key))) });
    git("init", "--quiet", main);
    git("-C", main, "commit", "--quiet", "--allow-empty", "-m", "Initial");
    git("-C", main, "worktree", "add", "--quiet", "--detach", f.cwd, "HEAD");
    await assert.rejects(f.delivery.create({ cwd: f.cwd, prompt: "Task" }), /linked Git worktree/);
  });

  it("withholds the brief if the account, sender, directory or project listing changes", async (t) => {
    for (const mode of ["account", "sender", "directory", "invalid-list", "ambiguous", "late-duplicate", "late-replacement"]) {
      let opening = false, creating = false;
      const currentAccounts = { ...accounts };
      const f = pending(t, {
        accountContext: () => currentAccounts,
        senderContext: () => ({ status: "verified", cwd: mode === "sender" && opening ? f.directory : f.cwd }),
        async openProject(cwd, { beforeOpen }) {
          opening = true;
          if (mode === "account") currentAccounts.claude = "c".repeat(64);
          if (mode === "directory") { fs.renameSync(cwd, cwd + "-old"); fs.mkdirSync(cwd); }
          await beforeOpen();
        },
        beforeWrite({ operation }) { if (operation === "create_thread") creating = true; },
        dispatch({ operation, cwd }) {
          if (operation !== "list_projects") return;
          if (!opening) return { projects: [] };
          if (mode === "invalid-list") return {};
          if (mode === "late-replacement" && creating) return { projects: [
            { ...project(cwd), rootPaths: [path.dirname(cwd)] }, { ...project(cwd), projectId: "new" },
          ] };
          if (mode === "ambiguous" || creating) return { projects: [project(cwd), { ...project(cwd), projectId: "duplicate" }] };
        },
      });
      await assert.rejects(f.delivery.create({ cwd: f.cwd, prompt: "Task" }), /account changed|project.*changed|no project list|multiple codex/i);
      assert.equal(f.calls.some(call => call.operation === "create_thread"), false);
    }
  });

  it("respects one registration deadline and never dispatches to an unconfirmed directory", async (t) => {
    let time = 0, opens = 0;
    const f = pending(t, { now: () => time, sleep: async ms => { time += ms; }, openProject() { opens++; } });
    const args = { cwd: f.cwd, prompt: "Task", deadline: 755 };
    await assert.rejects(f.delivery.create(args), { code: "DESKTOP_PROJECT_UNCONFIRMED", sent: false });
    assert.equal(time, 755);
    assert.equal(opens, 1);
    assert.equal(await f.receipts.read(f.receipts.key(args).key), null);
    assert.ok(f.calls.every(call => call.operation === "list_projects" && call.options.timeoutMs > 0));
  });

  it("never opens a replacement project after a known or uncertain creation", async (t) => {
    for (const lost of [false, true]) {
      let unavailable = false;
      const f = pending(t, { dispatch({ operation }) {
        if (operation === "create_thread" && lost) throw new Error("Lost acknowledgement");
        if (operation === "list_projects" && unavailable) return { projects: [] };
      } });
      const args = { cwd: f.cwd, prompt: "Task", requestId: randomUUID() };
      if (lost) await assert.rejects(f.delivery.create(args), /Lost acknowledgement/);
      else await f.delivery.create(args);
      unavailable = true;
      await assert.rejects(f.createDelivery().create(args), /receipt|project|uncertain/i);
      assert.equal(f.calls.filter(call => call.operation === "create_thread").length, 1);
    }
  });
});

describe("Desktop creation receipts and deadlines", () => {
  it("reuses an exact request only after a confirmed local preflight failure before the first write", async t => {
    const accounts = { claude: "a".repeat(64), codex: "b".repeat(64) };
    let blocked = true, projectId = "project";
    const f = fixture(t, {
      accountContext: () => accounts,
      senderContext: () => ({ status: "verified", cwd: f.cwd }),
      beforeWrite({ operation }) {
        if (operation === "create_thread" && blocked) {
          throw Object.assign(new NativeRelayError("Project list timed out", "RELAY_PREFLIGHT_FAILED"), { sent: false });
        }
      },
      dispatch({ operation, cwd }) {
        if (operation === "get_creation_receipt") return { status: "missing" };
        if (operation === "list_projects") return { projects: [{ projectId, projectKind: "local", hostId: "local", path: cwd }] };
      },
    });
    const args = { cwd: f.cwd, prompt: "Only once", requestId: randomUUID(), onPrepared: () => randomUUID() };
    const { key } = f.receipts.key(args);
    await assert.rejects(f.delivery.create(args), /same requestId and prompt/);
    const initial = await f.receipts.read(key);
    assert.equal(initial.state, "not_sent");
    assert.equal(initial.deliveryId, undefined);
    blocked = false;
    await assert.rejects(f.delivery.create({ ...args, prompt: "Different" }), /same accounts, prompt and project/);
    projectId = "replacement";
    await assert.rejects(f.delivery.create(args), /same accounts, prompt and project/);
    projectId = "project";
    assert.equal((await f.createDelivery().create(args)).threadId, "task-1");
    assert.equal((await f.receipts.read(key)).state, "known");
    assert.equal(f.calls.filter(c => c.operation === "create_thread").length, 1);
  });

  it("retains uncertainty after the write boundary even if a reply claims a preflight error", async t => {
    const f = fixture(t, {
      accountContext: () => ({ claude: "a".repeat(64), codex: "b".repeat(64) }),
      dispatch({ operation }) {
        if (operation === "create_thread") throw Object.assign(new NativeRelayError("Late error", "RELAY_PREFLIGHT_FAILED"), { sent: false });
      },
    });
    const args = { cwd: f.cwd, prompt: "Only once", requestId: randomUUID() };
    await assert.rejects(f.delivery.create(args), /Do not resend/);
    assert.equal((await f.receipts.read(f.receipts.key(args).key)).state, "unknown");
    await assert.rejects(f.createDelivery().create(args), /may already have started/);
    assert.equal(f.calls.filter(c => c.operation === "create_thread").length, 1);
  });

  for (const nativeStatus of ["inProgress", "failed", "interrupted"]) it(`keeps unavailable observation separate from native task status: ${nativeStatus}`, async (t) => {
    const f = fixture(t, {
      resolveResponse: () => ({ status: "unavailable", turnId: "turn", reason: "Unrecognized native response record" }),
      dispatch({ operation }) {
        if (operation === "wait_threads") return { polls: [{ thread: { id: "task", hostId: "local", status: "active" }, latestTurn: { id: "turn", status: nativeStatus } }] };
      },
    });
    const result = await f.delivery.wait("task", { timeoutMs: 1000, previousTurnId: "old-turn", responseObservation: {
      threadId: "task", expectedCwd: f.cwd, executorThreadId: "executor-thread", prompt: "request", watermark: { status: "available" },
    } });
    assert.equal(result.status, nativeStatus === "inProgress" ? "observation_unavailable" : nativeStatus);
    assert.equal(result.observationStatus, "unavailable");
    assert.equal(result.observationReason, "Unrecognized native response record");
    assert.equal(result.text, "");
    assert.equal(f.calls.some(call => call.operation === "send_message_to_thread"), false);
  });

  for (const resolveDispatch of [true, false]) {
    for (const boundary of ["initial_read", "confirmation_read", "relay_timeout", "relay_send_deadline"]) it(`withholds an unverified reply when ${boundary} exhausts observation time: resolver=${resolveDispatch}`, async (t) => {
      let time = 0;
      let reads = 0;
      let parsed = false;
      const read = () => {
        parsed = true;
        if (boundary === "confirmation_read") time = 1000;
        return { status: "completed", turnId: "turn", text: "Not yet verified", assistantItems: [{ id: "item", text: "Not yet verified" }] };
      };
      const f = fixture(t, {
        now: () => time,
        readResponse: read,
        ...(resolveDispatch ? { resolveResponse: read } : {}),
        beforeRequest({ operation, phase }) {
          if (boundary === "initial_read" && operation === "read_thread" && !phase) time = 1000;
        },
        dispatch({ operation }) {
          if (operation === "wait_threads") return { polls: [{ thread: { id: "task", hostId: "local", status: "idle" }, latestTurn: { id: "turn", status: "completed" } }] };
          if (operation === "read_thread" && ++reads === 2 && boundary.startsWith("relay_")) {
            time = 1000;
            throw boundary === "relay_timeout" ? Object.assign(new Error("Relay response timed out"), { code: "RELAY_TIMEOUT" })
              : Object.assign(new Error("The Codex Desktop relay send deadline elapsed before dispatch"), { code: "RELAY_UNREACHABLE" });
          }
        },
      });
      const result = await f.delivery.wait("task", { timeoutMs: 1000, previousTurnId: "old-turn", responseObservation: {
        expectedCwd: f.cwd, watermark: { status: "available" },
      } });
      assert.equal(result.status, "timeout");
      assert.equal(result.text, "");
      assert.deepEqual(result.assistantItems, []);
      assert.equal(result.replySha256, null);
      assert.equal(parsed, boundary !== "initial_read");
      assert.equal(reads, boundary === "initial_read" ? 0 : boundary === "confirmation_read" ? 1 : 2);
      assert.equal(f.calls.some(({ operation }) => ["send_message_to_thread", "create_thread"].includes(operation)), false);
    });
  }

  for (const phase of ["poll", "observe", "confirmation"]) {
    for (const code of ["PROJECT_SCOPE_DENIED", "ACCOUNT_CHANGED", "NATIVE_DISPATCH_FAILED", "RELAY_UNREACHABLE"]) it(`preserves ${code} errors at the ${phase} deadline`, async (t) => {
      let time = 0;
      let parsed = false;
      const f = fixture(t, {
        now: () => time,
        resolveResponse: () => { parsed = true; return { status: "pending", turnId: null }; },
        beforeRequest({ operation, phase: requestPhase }) {
          if (requestPhase === "observe" && (phase === "observe" || phase === "confirmation" && parsed)) {
            time = 1000;
            throw Object.assign(new Error(`Verification failed: ${code}`), { code });
          }
        },
        dispatch({ operation }) {
          if (operation === "wait_threads") {
            if (phase === "poll") {
              time = 1000;
              throw Object.assign(new Error(`Verification failed: ${code}`), { code });
            }
            return { polls: [{ thread: { id: "task", hostId: "local", status: "active" }, latestTurn: { id: "turn", status: "inProgress" } }] };
          }
        },
      });
      await assert.rejects(f.delivery.wait("task", { timeoutMs: 1000, responseObservation: {
        expectedCwd: f.cwd, watermark: { status: "available" },
      } }), new RegExp(`Verification failed: ${code}`));
    });
  }

  for (const status of ["waitingOnApproval", "waitingOnUserInput", "systemError"]) {
    for (const completed of [true, false]) it(`preserves receipt progress independently of a newer ${status} turn: ${completed}`, async (t) => {
      const f = fixture(t, {
        resolveResponse: () => completed ? { status: "completed", text: "Historic final", turnId: "historic-turn", assistantItems: [{ id: "historic-item", text: "Historic final" }] } : { status: "pending", turnId: null },
        dispatch({ operation }) {
          if (operation === "wait_threads") return { polls: [{ thread: { id: "task", hostId: "local", status }, latestTurn: { id: "newer-turn", status: "inProgress" } }] };
        },
      });
      const result = await f.delivery.wait("task", { timeoutMs: 1000, previousTurnId: "old-turn", responseObservation: {
        threadId: "task", previousTurnId: "old-turn", expectedCwd: f.cwd, executorThreadId: "executor-thread", prompt: "request", watermark: { status: "available" },
      } });
      assert.equal(result.status, completed ? "completed" : status);
      assert.equal(result.turnId, completed ? "historic-turn" : "newer-turn");
      assert.equal(result.text, completed ? "Historic final" : "");
      assert.equal(f.calls.some(({ operation }) => ["send_message_to_thread", "create_thread"].includes(operation)), false);
    });
  }

  it("lets new writers pass a committed send and read-only continuations without dropping active observations", async t => {
    const { delivery } = fixture(t);
    const firstWrite = Promise.withResolvers();
    const firstRead = Promise.withResolvers();
    const secondWrite = Promise.withResolvers();
    const order = [];
    const first = delivery.withThread("task", async releaseWrite => {
      order.push("first");
      await firstWrite.promise;
      order.push("committed");
      releaseWrite();
      await firstRead.promise;
    });
    const second = delivery.withThread("task", async () => {
      order.push("second");
      await secondWrite.promise;
    });
    const read = delivery.withThread("task", async () => {
      order.push("read");
      await firstRead.promise;
    }, { readOnly: true });
    try {
      await new Promise(resolve => setImmediate(resolve));
      assert.deepEqual(order, ["first", "read"]);
      firstWrite.resolve();
      await new Promise(resolve => setImmediate(resolve));
      assert.deepEqual(order, ["first", "read", "committed", "second"]);
      secondWrite.resolve();
      await second;
      assert.equal(delivery.threadOperations.size, 2);
      await delivery.withThread("task", () => order.push("third"));
      assert.equal(order.at(-1), "third");
    } finally {
      firstWrite.resolve();
      secondWrite.resolve();
      firstRead.resolve();
      await Promise.all([first, read, second]);
    }
    assert.equal(delivery.threadOperations.size, 0);
  });

  for (const variant of ["completed", "pending", "account_changed", "latest_changed", "continually_changed", "workspace_changed", "unavailable"]) {
    it(`observes a receipt's exact historic turn while a later native turn is active: ${variant}`, async (t) => {
      let time = 0;
      let resolved = false;
      let resolutions = 0;
      let inspections = 0;
      let accounts = { claude: "a".repeat(64), codex: "b".repeat(64) };
      const f = fixture(t, {
        now: () => time,
        sleep: async (ms) => { time += ms; },
        accountContext: () => accounts,
        resolveResponse: (binding) => {
          assert.equal(binding.turnId, null);
          assert.equal(binding.prompt, "exact historic request");
          resolved = true;
          if (++resolutions === 1 && variant === "latest_changed") return { status: "completed", text: "discard raced content", turnId: "wrong-turn" };
          if (variant === "account_changed") accounts = { ...accounts, codex: "c".repeat(64) };
          return variant === "pending" ? { status: "pending", turnId: null } : variant === "unavailable" ? { status: "unavailable", reason: "Ambiguous dispatch", turnId: null }
            : { status: "completed", text: "Historic final", turnId: "historic-turn", assistantItems: [{ id: "historic-item", text: "Historic final" }], replySha256: "e".repeat(64) };
        },
        dispatch({ operation, cwd }) {
          if (operation === "wait_threads") return { polls: [{ thread: { id: "task", hostId: "local", status: "active" }, latestTurn: { id: "latest-turn", status: "inProgress" } }] };
          if (operation === "read_thread") return { thread: { id: "task", hostId: "local", cwd: resolved && variant === "workspace_changed" ? f.directory : cwd }, turns: [{ id: variant === "continually_changed" ? "turn-" + ++inspections : resolved && variant === "latest_changed" ? "another-turn" : "latest-turn" }] };
        },
      });
      const pending = f.delivery.wait("task", { timeoutMs: 1000, previousTurnId: "old-turn", responseObservation: {
        threadId: "task", previousTurnId: "old-turn", expectedCwd: f.cwd, executorThreadId: "executor-thread", prompt: "exact historic request", accountContext: { ...accounts }, watermark: { status: "available" },
      } });
      if (variant.endsWith("changed") && variant !== "latest_changed") {
        await assert.rejects(pending, /account changed|task changed|workspace/i);
        if (variant === "continually_changed") assert.equal(resolutions, 2);
      }
      else {
        const result = await pending;
        assert.equal(result.status, variant === "pending" ? "timeout" : variant === "unavailable" ? "observation_unavailable" : "completed");
        if (variant === "latest_changed") assert.equal(resolutions, 2);
        assert.equal(result.turnId, result.status === "completed" ? "historic-turn" : null);
        assert.equal(result.text, result.status === "completed" ? "Historic final" : "");
      }
      assert.equal(f.calls.some(({ operation }) => ["send_message_to_thread", "create_thread"].includes(operation)), false);
    });
  }

  for (const nativeStatus of ["completed", "failed", "interrupted"]) it(`stops waiting for an unmatched reply after a stable idle ${nativeStatus} turn`, async (t) => {
    let time = 0;
    const f = fixture(t, {
      now: () => time,
      sleep: async (ms) => { time += ms; },
      resolveResponse: () => ({ status: "pending", turnId: null }),
      dispatch({ operation, cwd }) {
        const thread = { id: "task", hostId: "local", cwd, status: { type: "idle" } };
        const turn = { id: "new-turn", status: nativeStatus };
        if (operation === "wait_threads") return { polls: [{ thread, latestTurn: turn, latestAssistantMessage: { text: "Unverified reply" } }] };
        if (operation === "read_thread") return { thread, turns: [turn] };
      },
    });
    const result = await f.delivery.wait("task", { timeoutMs: 40000, previousTurnId: "old-turn", responseObservation: {
      threadId: "task", previousTurnId: "old-turn", expectedCwd: f.cwd, executorThreadId: "executor-thread", prompt: "request", watermark: { status: "available" },
    } });
    assert.equal(result.status, "observation_unavailable");
    assert.equal(result.responseStatus, "unavailable");
    assert.equal(result.observationStatus, "unavailable");
    assert.equal(result.turnId, null);
    assert.equal(result.text, "");
    assert.deepEqual(result.assistantItems, []);
    assert.equal(result.replySha256, null);
    assert.match(result.observationReason, /could not be correlated.*do not resend/);
    assert.equal(result.durationMs, 3000);
    assert.equal(f.calls.filter(({ operation }) => operation === "wait_threads").length, 3);
    assert.equal(f.calls.some(({ operation }) => ["send_message_to_thread", "create_thread"].includes(operation)), false);
  });

  for (const variant of ["active", "queued", "previous_turn", "missing_turn", "changing_turn", "correlated_pending", "final_recheck_active", "short_budget"]) {
    it(`does not stop unmatched reply observation prematurely: ${variant}`, async (t) => {
      let time = 0;
      let polls = 0;
      let reads = 0;
      const timeoutMs = variant === "short_budget" ? 2000 : 6000;
      const f = fixture(t, {
        now: () => time,
        sleep: async (ms) => { time += ms; },
        resolveResponse: () => ({ status: "pending", turnId: variant === "correlated_pending" ? "new-turn" : null }),
        dispatch({ operation, cwd }) {
          if (operation === "wait_threads") polls++;
          if (operation === "read_thread") reads++;
          const status = ["active", "queued"].includes(variant) ? variant : variant === "final_recheck_active" && reads >= 7 ? "active" : "idle";
          const thread = { id: "task", hostId: "local", cwd, status };
          const turn = variant === "missing_turn" ? null : { id: variant === "previous_turn" ? "old-turn" : variant === "changing_turn" ? `new-turn-${polls}` : "new-turn", status: "completed" };
          if (operation === "wait_threads") return { polls: [{ thread, latestTurn: turn }] };
          if (operation === "read_thread") return { thread, turns: turn ? [turn] : [] };
        },
      });
      const result = await f.delivery.wait("task", { timeoutMs, previousTurnId: "old-turn", responseObservation: {
        threadId: "task", previousTurnId: "old-turn", expectedCwd: f.cwd, executorThreadId: "executor-thread", prompt: "request", watermark: { status: "available" },
      } });
      assert.equal(result.status, "timeout");
      assert.equal(result.durationMs, timeoutMs);
      assert.equal(result.text, "");
      assert.deepEqual(result.assistantItems, []);
      assert.equal(f.calls.some(({ operation }) => ["send_message_to_thread", "create_thread"].includes(operation)), false);
    });
  }

  for (const variant of ["rollout_write", "active_task"]) it(`restarts the unmatched reply grace period after ${variant}`, async (t) => {
    let time = 0;
    const f = fixture(t, {
      now: () => time,
      sleep: async (ms) => { time += ms; },
      resolveResponse: () => variant === "rollout_write" && time === 1500
        ? { status: "unavailable", reason: "A rollout segment changed while reading", turnId: null }
        : { status: "pending", turnId: null },
      dispatch({ operation, cwd }) {
        const thread = { id: "task", hostId: "local", cwd, status: variant === "active_task" && time === 1500 ? "active" : "idle" };
        const turn = { id: "new-turn", status: "completed" };
        if (operation === "wait_threads") return { polls: [{ thread, latestTurn: turn }] };
        if (operation === "read_thread") return { thread, turns: [turn] };
      },
    });
    const result = await f.delivery.wait("task", { timeoutMs: 40000, previousTurnId: "old-turn", responseObservation: {
      threadId: "task", previousTurnId: "old-turn", expectedCwd: f.cwd, executorThreadId: "executor-thread", prompt: "request", watermark: { status: "available" },
    } });
    assert.equal(result.status, "observation_unavailable");
    assert.equal(result.durationMs, 6000);
    assert.equal(result.turnId, null);
    assert.equal(result.text, "");
  });

  for (const visibleAt of [1500, 3000]) it(`returns a correlated reply that appears during the terminal rollout grace period: ${visibleAt}`, async (t) => {
    let time = 0;
    const f = fixture(t, {
      now: () => time,
      sleep: async (ms) => { time += ms; },
      resolveResponse: () => time < visibleAt ? { status: "pending", turnId: null }
        : { status: "completed", turnId: "new-turn", text: "Verified reply", assistantItems: [{ id: "reply", text: "Verified reply" }], replySha256: "a".repeat(64) },
      dispatch({ operation, cwd }) {
        const thread = { id: "task", hostId: "local", cwd, status: "idle" };
        const turn = { id: "new-turn", status: "completed" };
        if (operation === "wait_threads") return { polls: [{ thread, latestTurn: turn }] };
        if (operation === "read_thread") return { thread, turns: [turn] };
      },
    });
    const result = await f.delivery.wait("task", { timeoutMs: 40000, previousTurnId: "old-turn", responseObservation: {
      threadId: "task", previousTurnId: "old-turn", expectedCwd: f.cwd, executorThreadId: "executor-thread", prompt: "request", watermark: { status: "available" },
    } });
    assert.equal(result.status, "completed");
    assert.equal(result.turnId, "new-turn");
    assert.equal(result.text, "Verified reply");
    assert.equal(result.durationMs, visibleAt);
  });

  for (const variant of ["recovers", "deadline"]) it(`keeps observing a dispatch receipt through transient rollout writes: ${variant}`, async (t) => {
    let time = 0;
    let reads = 0;
    const f = fixture(t, {
      now: () => time,
      sleep: async (ms) => { time += ms; },
      resolveResponse: () => {
        reads++;
        if (variant === "deadline" || reads < 3) return { status: "unavailable", reason: "A rollout segment changed while reading", turnId: null };
        return { status: "completed", text: "Final after write", turnId: "dispatch-turn", assistantItems: [{ id: "item", text: "Final after write" }], replySha256: "f".repeat(64) };
      },
      dispatch({ operation }) {
        if (operation === "wait_threads") return { polls: [{ thread: { id: "task", hostId: "local", status: "active" }, latestTurn: { id: "dispatch-turn", status: "inProgress" } }] };
      },
    });
    const result = await f.delivery.wait("task", { timeoutMs: 6000, previousTurnId: "old-turn", responseObservation: {
      threadId: "task", previousTurnId: "old-turn", expectedCwd: f.cwd, executorThreadId: "executor-thread", prompt: "request", watermark: { status: "available" },
    } });
    assert.equal(result.status, variant === "recovers" ? "completed" : "timeout");
    assert.equal(result.text, variant === "recovers" ? "Final after write" : "");
    assert.equal(result.responseStatus, variant === "recovers" ? "completed" : "unavailable");
    assert.equal(result.observationReason, variant === "recovers" ? undefined : "A rollout segment changed while reading");
    assert.equal(result.observationStatus, variant === "recovers" ? "completed" : "unavailable");
    assert.ok(reads >= 3);
    assert.equal(f.calls.some(({ operation }) => ["send_message_to_thread", "create_thread"].includes(operation)), false);
  });

  it("keeps observing a released turn through a transient rollout write", async (t) => {
    let time = 0;
    let reads = 0;
    const f = fixture(t, {
      now: () => time,
      sleep: async (ms) => { time += ms; },
      readResponse: () => (++reads === 1
        ? { status: "unavailable", reason: "The Codex rollout changed while reading" }
        : { status: "completed", text: "Released final", turnId: "turn", assistantItems: [{ id: "item", text: "Released final" }], replySha256: "d".repeat(64) }),
      dispatch({ operation }) {
        if (operation === "wait_threads") return { polls: [{ thread: { id: "task", hostId: "local", status: "idle" }, latestTurn: { id: "turn", status: "completed" } }] };
      },
    });
    const result = await f.delivery.wait("task", { timeoutMs: 6000, previousTurnId: "old-turn", responseObservation: {
      threadId: "task", previousTurnId: "old-turn", expectedCwd: f.cwd, executorThreadId: "executor-thread", prompt: "request", watermark: { status: "unavailable" },
    } });
    assert.equal(result.status, "completed");
    assert.equal(result.text, "Released final");
    assert.equal(reads, 2);
  });

  it("drops a deferral reason once a later read is clean", async (t) => {
    let time = 0;
    let reads = 0;
    const f = fixture(t, {
      now: () => time,
      sleep: async (ms) => { time += ms; },
      resolveResponse: () => (++reads === 1
        ? { status: "unavailable", reason: "A rollout segment changed while reading", turnId: null }
        : { status: "pending", turnId: null }),
      dispatch({ operation }) {
        if (operation === "wait_threads") return { polls: [{ thread: { id: "task", hostId: "local", status: "active" }, latestTurn: { id: "dispatch-turn", status: "inProgress" } }] };
      },
    });
    const result = await f.delivery.wait("task", { timeoutMs: 6000, previousTurnId: "old-turn", responseObservation: {
      threadId: "task", previousTurnId: "old-turn", expectedCwd: f.cwd, executorThreadId: "executor-thread", prompt: "request", watermark: { status: "available" },
    } });
    assert.equal(result.status, "timeout");
    assert.equal(result.observationReason, undefined);
    assert.equal(result.observationStatus, undefined);
    assert.ok(reads >= 3);
  });

  it("keeps a deferred released turn instead of switching to a newer turn", async (t) => {
    let time = 0;
    const observedTurns = [];
    let polls = 0;
    const f = fixture(t, {
      now: () => time,
      sleep: async (ms) => { time += ms; },
      readResponse: ({ turnId }) => {
        observedTurns.push(turnId);
        return observedTurns.length === 1
          ? { status: "unavailable", reason: "The Codex rollout changed while reading" }
          : { status: "completed", text: `final of ${turnId}`, turnId, assistantItems: [{ id: "item", text: `final of ${turnId}` }], replySha256: "c".repeat(64) };
      },
      dispatch({ operation }) {
        if (operation === "wait_threads") {
          polls++;
          const latestTurn = polls === 1 ? { id: "turn-1", status: "completed" } : { id: "turn-2", status: "completed" };
          return { polls: [{ thread: { id: "task", hostId: "local", status: "idle" }, latestTurn }] };
        }
        if (operation === "read_thread") return { thread: { id: "task", hostId: "local", cwd: f.cwd }, turns: [{ id: observedTurns.length ? observedTurns.at(-1) : "turn-1" }] };
      },
    });
    const result = await f.delivery.wait("task", { timeoutMs: 6000, previousTurnId: "old-turn", responseObservation: {
      threadId: "task", previousTurnId: "old-turn", expectedCwd: f.cwd, executorThreadId: "executor-thread", prompt: "request", watermark: { status: "unavailable" },
    } });
    assert.deepEqual(observedTurns, ["turn-1", "turn-1"]);
    assert.equal(result.turnId, "turn-1");
    assert.equal(result.text, "final of turn-1");
  });

  for (const resolveDispatch of [true, false]) it(`reports a permanently incomplete rollout at once instead of waiting it out: resolver=${resolveDispatch}`, async (t) => {
    let time = 0;
    let reads = 0;
    const torn = () => { reads++; return { status: "unavailable", reason: "The rollout has an incomplete final record", turnId: null }; };
    const f = fixture(t, {
      now: () => time,
      sleep: async (ms) => { time += ms; },
      readResponse: torn,
      ...(resolveDispatch ? { resolveResponse: torn } : {}),
      dispatch({ operation }) {
        if (operation === "wait_threads") return { polls: [{ thread: { id: "task", hostId: "local", status: "idle" }, latestTurn: { id: "turn", status: "interrupted", error: { message: "stopped" } } }] };
      },
    });
    const result = await f.delivery.wait("task", { timeoutMs: 6000, previousTurnId: "old-turn", responseObservation: {
      threadId: "task", previousTurnId: "old-turn", expectedCwd: f.cwd, executorThreadId: "executor-thread", prompt: "request", watermark: { status: resolveDispatch ? "available" : "unavailable" },
    } });
    assert.equal(result.status, resolveDispatch ? "observation_unavailable" : "interrupted");
    assert.equal(result.observationReason, "The rollout has an incomplete final record");
    assert.equal(reads, 1);
    assert.equal(time, 0);
  });

  for (const status of ["inProgress", "interrupted"]) it(`keeps active-turn delivery and completion distinct: ${status}`, async (t) => {
    let time = 0;
    const f = fixture(t, {
      now: () => time,
      sleep: async (ms) => { time += ms; },
      readResponse: () => ({ status: "unavailable", dispatchObserved: true, reason: "The correlated turn was aborted" }),
      dispatch({ operation }) {
        if (operation === "wait_threads") return { polls: [{ thread: { id: "task", hostId: "local", status: "active" }, latestTurn: { id: "turn", status } }] };
      },
    });
    const result = await f.delivery.wait("task", { timeoutMs: 1000, previousTurnId: "turn", responseObservation: {
      threadId: "task", previousTurnId: "turn", expectedCwd: f.cwd, executorThreadId: "executor-thread", prompt: "request", watermark: { status: "available" },
    } });
    assert.equal(result.status, status === "inProgress" ? "timeout" : "interrupted");
    assert.equal(result.turnId, status === "inProgress" ? null : "turn");
    assert.equal(result.text, "");
  });

  for (const matched of [true, false]) it(`observes active-turn steering only with an exact response binding: ${matched}`, async (t) => {
    let time = 0;
    let polls = 0;
    let reads = 0;
    const accounts = { claude: "a".repeat(64), codex: "b".repeat(64) };
    const f = fixture(t, {
      now: () => time,
      sleep: async (ms) => { time += ms; },
      accountContext: () => accounts,
      readResponse: (binding) => {
        reads++;
        assert.equal(binding.turnId, "turn");
        assert.equal(binding.previousTurnId, "turn");
        return matched ? { status: "completed", text: "Same turn final", assistantItems: [{ id: "final", text: "Same turn final" }], responseScope: "same_turn_final" }
          : { status: "unavailable", reason: "No matching post-watermark dispatch" };
      },
      dispatch({ operation }) {
        if (operation === "wait_threads") return { polls: [{ thread: { id: "task", hostId: "local", status: "active" }, latestTurn: { id: "turn", status: ++polls === 1 ? "inProgress" : "completed" } }] };
      },
    });
    const result = await f.delivery.wait("task", { timeoutMs: 3000, previousTurnId: "turn", responseObservation: {
      threadId: "task", previousTurnId: "turn", expectedCwd: f.cwd, executorThreadId: "executor-thread", prompt: "request", accountContext: { ...accounts }, watermark: { status: "available" },
    } });
    assert.equal(reads, 1);
    assert.equal(result.status, matched ? "completed" : "timeout");
    assert.equal(result.text, matched ? "Same turn final" : "");
    assert.equal(result.responseScope, matched ? "same_turn_final" : undefined);
    assert.equal(result.turnId, matched ? "turn" : null);
    assert.equal(f.calls.some(({ operation }) => ["create_thread", "send_message_to_thread"].includes(operation)), false);
  });

  it("continues with bounded snapshots after the wait renderer fails without resending", async (t) => {
    let time = 0;
    let snapshots = 0;
    let waits = 0;
    const f = fixture(t, {
      now: () => time,
      sleep: async (ms) => { time += ms; },
      readResponse: () => ({ status: "completed", text: "Verified reply", assistantItems: [], replySha256: "a".repeat(64) }),
      dispatch({ operation, args, cwd }) {
        if (operation === "wait_threads") {
          if (++waits === 1) return { polls: [{ thread: { id: "task", hostId: "local", status: { type: "active" } }, cursor: "before-resume", latestTurn: { id: "previous", status: "completed" } }] };
          assert.equal(args.targets[0].afterCursor, "before-resume");
          throw Object.assign(new Error("Codex app tool request failed"), { code: "NATIVE_DISPATCH_FAILED" });
        }
        if (operation === "read_thread") {
          assert.equal(args.includeOutputs, false);
          assert.equal(args.maxOutputCharsPerItem, 1);
          snapshots++;
          return { thread: { id: "task", hostId: "local", cwd, status: "idle" }, turns: [{ id: snapshots === 1 ? "previous" : "new-turn", status: "completed" }] };
        }
      },
    });
    const result = await f.delivery.wait("task", { timeoutMs: 5000, previousTurnId: "previous", responseObservation: {
      threadId: "task", expectedCwd: f.cwd, executorThreadId: "executor-thread", prompt: "request", watermark: { status: "available" },
    } });
    assert.equal(result.text, "Verified reply");
    assert.equal(result.turnId, "new-turn");
    assert.equal(time, 3000);
    assert.equal(f.calls.filter((call) => call.operation === "wait_threads").length, 2);
    assert.equal(f.calls.filter((call) => call.operation === "read_thread").length, 4);
    assert.ok(f.calls.every((call) => ["wait_threads", "read_thread"].includes(call.operation)));
  });

  for (const code of ["PROJECT_SCOPE_DENIED", "CLAUDE_SENDER_CONTEXT_UNVERIFIED", "BRIDGE_ACCOUNT_CHANGED", "RELAY_UNREACHABLE", "NATIVE_BAD_RESPONSE"]) {
    it(`does not mask ${code} with snapshot fallback`, async (t) => {
      const f = fixture(t, { dispatch() {
        throw Object.assign(new Error("Codex app tool request failed"), { code });
      } });
      await assert.rejects(f.delivery.wait("task"), /Codex app tool request failed/);
      assert.deepEqual(f.calls.map((call) => call.operation), ["wait_threads"]);
    });
  }

  for (const status of ["systemError", "waitingOnApproval", "waitingOnUserInput"]) {
    it(`preserves ${status} in fallback snapshots`, async (t) => {
      const f = fixture(t, { dispatch({ operation, cwd }) {
        if (operation === "wait_threads") throw Object.assign(new Error("The app tool call ended before producing a result"), { code: "NATIVE_DISPATCH_FAILED" });
        return { thread: { id: "task", hostId: "local", cwd, status }, turns: [{ id: "previous", status: "completed" }] };
      } });
      const result = await f.delivery.wait("task", { previousTurnId: "previous" });
      assert.equal(result.status, status);
      assert.equal(result.turnId, null);
      assert.equal(result.text, "");
    });
  }

  it("keeps the original deadline while snapshots still show the previous turn", async (t) => {
    let time = 0;
    const f = fixture(t, { now: () => time, sleep: async (ms) => { time += ms; }, dispatch({ operation, cwd }) {
      if (operation === "wait_threads") throw Object.assign(new Error("Codex app tool request failed"), { code: "NATIVE_DISPATCH_FAILED" });
      return { thread: { id: "task", hostId: "local", cwd }, turns: [{ id: "previous", status: "completed" }] };
    } });
    const result = await f.delivery.wait("task", { timeoutMs: 1800, previousTurnId: "previous" });
    assert.equal(result.status, "timeout");
    assert.equal(result.turnId, null);
    assert.equal(time, 1800);
  });

  for (const mismatch of ["id", "hostId", "cwd"]) {
    it(`rejects a fallback snapshot with changed ${mismatch}`, async (t) => {
      const f = fixture(t, { dispatch({ operation, cwd }) {
        if (operation === "wait_threads") throw Object.assign(new Error("Codex app tool request failed"), { code: "NATIVE_DISPATCH_FAILED" });
        return { thread: { id: "task", hostId: "local", cwd, [mismatch]: mismatch === "cwd" ? path.dirname(cwd) : "other" }, turns: [] };
      } });
      await assert.rejects(f.delivery.wait("task"), /workspace/i);
    });
  }

  it("revalidates access on the fallback read and propagates read failure", async (t) => {
    const f = fixture(t, { beforeRequest({ operation }) {
      if (operation === "read_thread") throw new Error("Account changed");
    }, dispatch() {
      throw Object.assign(new Error("Codex app tool request failed"), { code: "NATIVE_DISPATCH_FAILED" });
    } });
    await assert.rejects(f.delivery.wait("task"), /Account changed/);
    assert.deepEqual(f.calls.map((call) => call.operation), ["wait_threads"]);
  });

  it("keeps callers without a local receipt callback on the original fail-closed send contract", async (t) => {
    const f = fixture(t, { dispatch({ operation }) {
      if (operation === "send_message_to_thread") throw Object.assign(new Error("lost acknowledgement"), { code: "RELAY_TIMEOUT", reachedCompanion: true });
    } });
    await assert.rejects(f.delivery.send({ threadId: "task", prompt: "no local continuation owner" }), /lost acknowledgement/);
    const created = await f.delivery.create({ cwd: f.cwd, prompt: "private", name: "ordinary creation" });
    assert.equal(Object.hasOwn(created, "responseObservation"), false);
    assert.equal(Object.hasOwn(created, "deliveryId"), false);
  });

  it("persists the original creation reply ID before returning and preserves it across retries", async (t) => {
    const f = fixture(t);
    const deliveryId = randomUUID();
    let accepted = 0;
    const args = { cwd: f.cwd, prompt: "original", name: "continuation", requestId: randomUUID(), onAccepted(binding) {
      accepted++;
      assert.equal(binding.responseObservation.operation, "create_thread");
      assert.equal(binding.responseObservation.prompt, "original");
      return deliveryId;
    } };
    const first = await f.delivery.create(args);
    const reused = await f.createDelivery().create({ ...args, prompt: "edited" });
    assert.equal(first.deliveryId, deliveryId);
    assert.equal(reused.deliveryId, deliveryId);
    assert.equal(reused.promptChanged, true);
    assert.equal(accepted, 1);
    assert.equal(f.calls.filter(({ operation }) => operation === "create_thread").length, 1);
  });

  it("preserves a pre-send binding on a lost acknowledgement without claiming acceptance or retrying", async (t) => {
    let prepared;
    const f = fixture(t, { captureResponse: () => ({ status: "available", fixture: true }), dispatch({ operation }) {
      if (operation === "send_message_to_thread") {
        assert.equal(prepared.deliveryStatus, "unconfirmed");
        throw Object.assign(new Error("late acknowledgement"), { code: "RELAY_TIMEOUT", reachedCompanion: true });
      }
    } });
    const result = await f.delivery.send({ threadId: "task", prompt: "original", onPrepared(value) { prepared = value; } });
    assert.equal(result.deliveryStatus, "unconfirmed");
    assert.deepEqual(result.responseObservation, prepared.responseObservation);
    assert.equal(f.calls.filter(({ operation }) => operation === "send_message_to_thread").length, 1);
  });

  it("leaves no prepared receipt when verification uses up the send deadline", async (t) => {
    let time = 0;
    let prepared = false;
    const f = fixture(t, {
      now: () => time,
      senderContext: () => ({ status: "verified", cwd: f.cwd }),
      beforeRequest({ operation, phase }) {
        if (operation === "send_message_to_thread" && phase === "dispatch") time = 20;
      },
    });
    await assert.rejects(f.delivery.send({
      threadId: "task", prompt: "busy", deadline: 20, onPrepared() { prepared = true; },
    }), /No prompt was sent/);
    assert.equal(prepared, false);
    assert.equal(f.calls.some(({ operation }) => operation === "send_message_to_thread"), false);
  });

  for (const operation of ["create_thread", "send_message_to_thread"]) {
    it(`rechecks live project revocation immediately before ${operation} writes`, async (t) => {
      let sent = false;
      const f = fixture(t, { senderContext: () => ({ status: "verified", cwd: f.cwd }), async dispatch({ operation: actual, options }) {
        if (actual !== operation) return;
        updateProjectPolicy(file, (policy) => editProjectGrant(policy, "revoke", f.cwd));
        await options.beforeSend();
        sent = true;
        throw new Error("must not send");
      } });
      const file = path.join(f.directory, "scope.json");
      updateProjectPolicy(file, (policy) => editProjectGrant(policy, "allow-project", f.cwd));
      f.delivery.security.hardenedRoots = createProjectScope(file);
      const call = operation === "create_thread"
        ? f.delivery.create({ cwd: f.cwd, name: "test", prompt: "test" })
        : f.delivery.send({ threadId: "task-test", cwd: f.cwd, prompt: "test" });
      await assert.rejects(call, /revoked/);
      assert.equal(sent, false);
    });
  }

  for (const variant of ["finishes", "partial", "ambiguous", "deadline"]) {
    it(`requires a stable pre-send rollout before mutating the task: ${variant}`, async (t) => {
      const threadId = randomUUID(), turnId = randomUUID(), executorThreadId = randomUUID();
      let time = 0, prepared, sends = 0;
      const f = fixture(t, {
        now: () => time,
        sleep: async (ms) => {
          assert.ok(ms > 0);
          time += ms;
          assert.ok(time <= 3000);
          if (variant === "finishes") fs.appendFileSync(file, "\n");
        },
        captureResponse: (args) => captureCodexRolloutWatermark(args, { env }),
        resolveResponse: (args) => resolveCodexNativeDispatchResponse(args, { env }),
        dispatch({ operation, args }) {
          const thread = { id: threadId, hostId: "local", cwd: f.cwd, status: sends ? "idle" : "active" };
          const latestTurn = { id: turnId, status: sends ? "completed" : "inProgress" };
          if (operation === "read_thread") return { thread, turns: [latestTurn] };
          if (operation === "wait_threads") return { polls: [{ thread, latestTurn }] };
          if (operation === "set_thread_title") return { success: true };
          if (operation === "send_message_to_thread") {
            sends++;
            fs.appendFileSync(file, [
              { type: "response_item", payload: { type: "function_call_output", turn_id: turnId, namespace: "codex_app", name: operation,
                output: `<codex_delegation>\n  <source_thread_id>${executorThreadId}</source_thread_id>\n  <input>${args.prompt}</input>\n</codex_delegation>` } },
              { type: "response_item", payload: { type: "message", id: randomUUID(), role: "assistant", phase: "final_answer", turn_id: turnId, content: [{ type: "output_text", text: "Verified" }] } },
              { type: "event_msg", payload: { type: "task_complete", turn_id: turnId } },
            ].map((record) => JSON.stringify(record) + "\n").join(""));
            return { threadId, status: "accepted" };
          }
        },
      });
      const request = f.delivery.relay.requestDesktop;
      f.delivery.relay.requestDesktop = async (...args) => ({ ...await request(...args), executorThreadId });
      const env = { CODEX_HOME: path.join(f.directory, "codex") };
      const directory = path.join(env.CODEX_HOME, "sessions", "2026", "09", "29");
      fs.mkdirSync(directory, { recursive: true });
      const file = path.join(directory, `rollout-2026-09-29T00-00-00-${threadId}.jsonl`);
      fs.writeFileSync(file, [
        { type: "session_meta", payload: { id: threadId, originator: "Codex Desktop", source: "vscode", cwd: f.cwd } },
        { type: "event_msg", payload: { type: "task_started", turn_id: turnId } },
        { type: "turn_context", payload: { turn_id: turnId, cwd: f.cwd } },
      ].map((record) => JSON.stringify(record)).join("\n"));
      if (variant === "ambiguous") {
        fs.appendFileSync(file, "\n");
        fs.copyFileSync(file, file.replace("00-00-00", "00-00-01"));
      }
      const send = f.delivery.send({ threadId, cwd: f.cwd, prompt: "Observe exactly this", name: "Task",
        deadline: variant === "deadline" ? 20 : 5000, onPrepared(value) { prepared = value; } });
      if (variant !== "finishes") {
        await assert.rejects(send, (error) => error.sent === false && /No prompt was sent/.test(error.message));
        assert.equal(prepared, undefined);
        assert.equal(f.calls.some(({ operation }) => operation !== "read_thread"), false);
        if (variant === "deadline") assert.ok(time <= 20);
        return;
      }
      const delivered = await send;
      assert.equal(prepared.responseObservation.watermark.status, "available");
      assert.ok(time > 0);
      const result = await f.delivery.wait(threadId, { ...delivered, timeoutMs: 5000 });
      assert.equal(result.status, "completed", result.observationReason);
      assert.equal(result.text, "Verified");
      assert.equal(result.turnId, turnId);
      assert.equal(sends, 1);
    });
  }

  it("reports an unavailable binding for a finished same-turn legacy receipt without resending", async (t) => {
    let time = 0;
    const f = fixture(t, {
      now: () => time,
      sleep: async (ms) => { time += ms; },
      dispatch({ operation }) {
        if (operation === "wait_threads") return { polls: [{ thread: { id: "task", hostId: "local", status: "idle" }, latestTurn: { id: "turn", status: "completed" } }] };
      },
    });
    f.setState("idle", "completed");
    for (let index = 0; index < 2; index++) {
      const result = await f.delivery.wait("task", { timeoutMs: 5000, previousTurnId: "turn", responseObservation: {
        threadId: "task", expectedCwd: f.cwd, previousTurnId: "turn", executorThreadId: "executor-thread", prompt: "request",
        watermark: { status: "unavailable", reason: "The rollout has an incomplete final record" },
      } });
      assert.equal(result.status, "observation_unavailable");
      assert.match(result.observationReason, /watermark.*do not resend/i);
      assert.equal(result.turnId, null);
      assert.equal(result.text, "");
    }
    assert.equal(time, 0);
    assert.equal(f.calls.some(({ operation }) => operation === "send_message_to_thread"), false);
  });

  it("keeps rollout history local and sends only the explicitly requested prompt", async (t) => {
    const threadId = "01a08745-d26e-7db2-aa9c-0758d52ea3e0";
    const oldTurnId = "01a087dd-d587-76c3-93c3-60c16bc08542";
    const secret = "HISTORICAL_CONTEXT_MUST_NEVER_BE_SENT";
    const f = fixture(t, {
      captureResponse: (args) => captureCodexRolloutWatermark(args, { env: { CODEX_HOME: path.join(f.directory, "codex") } }),
      dispatch({ operation, args }) {
        if (operation === "read_thread") return { thread: { id: threadId, kind: "codex", hostId: "local", cwd: f.cwd }, turns: [{ id: oldTurnId }] };
        if (operation === "send_message_to_thread") {
          assert.deepEqual(args, { threadId, prompt: "Only this handoff" });
          return { threadId, status: "accepted" };
        }
      },
    });
    const directory = path.join(f.directory, "codex", "sessions", "2026", "09", "29");
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(path.join(directory, `rollout-2026-09-29T00-00-00-${threadId}.jsonl`), [
      { type: "session_meta", payload: { id: threadId, originator: "codex-tui", source: "cli", cwd: f.cwd } },
      { type: "response_item", payload: { text: secret } },
      { type: "turn_context", payload: { turn_id: oldTurnId, cwd: f.cwd } },
    ].map((record) => JSON.stringify(record) + "\n").join(""));
    const delivered = await f.delivery.send({ threadId, cwd: f.cwd, prompt: "Only this handoff" });
    assert.equal(delivered.responseObservation.watermark.status, "available");
    assert.equal(JSON.stringify(f.calls).includes(secret), false);
    assert.equal(JSON.stringify(delivered).includes(secret), false);
  });

  for (const override of [undefined, "recipient"]) it(`blocks another project's sender before any mutation when cwd is ${override ?? "omitted"}`, async (t) => {
    let senderCwd;
    const f = fixture(t, { senderContext: () => ({ status: "verified", cwd: senderCwd }), dispatch({ operation, args }) {
      if (operation === "set_thread_title") return { success: true };
      if (operation === "send_message_to_thread") return { threadId: args.threadId, status: "accepted" };
    } });
    senderCwd = path.join(f.directory, "other-project");
    fs.mkdirSync(senderCwd);
    await assert.rejects(f.delivery.send({ threadId: "wrong-task", prompt: "Do not deliver", name: "Do not rename", ...(override ? { cwd: f.cwd } : {}) }), /project/i);
    assert.equal(f.calls.some((call) => ["send_message_to_thread", "set_thread_title", "create_thread"].includes(call.operation)), false);
  });

  it("blocks project messages to a drive or filesystem root even when that root is allowed", async (t) => {
    const f = fixture(t, { dispatch({ operation, args }) {
      if (operation === "read_thread") return { thread: { id: args.threadId, hostId: "local", cwd: path.parse(f.cwd).root } };
      if (operation === "send_message_to_thread") return { threadId: args.threadId, status: "accepted" };
    } });
    const delivery = new DesktopTaskDelivery({ relay: f.delivery.relay, receipts: {}, security: new BridgeSecurityPolicy({ CODEX_BRIDGE_ALLOWED_ROOTS: "*", CODEX_BRIDGE_ALLOWED_THREADS: "*" }), senderContext: () => ({ status: "verified", cwd: f.cwd }), captureResponse: () => ({ status: "unavailable" }) });
    await assert.rejects(delivery.send({ threadId: "root-task", prompt: "Do not deliver" }), /project/i);
    assert.equal(f.calls.some((call) => call.operation === "send_message_to_thread"), false);
  });

  it("blocks creation in another project before creating a receipt or a task", async (t) => {
    let senderCwd;
    const f = fixture(t, { senderContext: () => ({ status: "verified", cwd: senderCwd }) });
    senderCwd = path.join(f.directory, "other-project");
    fs.mkdirSync(senderCwd);
    await assert.rejects(f.delivery.create({ cwd: f.cwd, prompt: "Do not create", requestId: randomUUID() }), /project/i);
    assert.equal(f.calls.length, 0);
    assert.equal(fs.existsSync(f.receipts.directory), false);
  });

  it("sends within the attested sender directory without an input cwd", async (t) => {
    const f = fixture(t, { senderContext: () => ({ status: "verified", cwd: f.cwd }), captureResponse: () => ({ status: "unavailable" }), dispatch({ operation, args }) {
      if (operation === "send_message_to_thread") return { threadId: args.threadId, status: "accepted" };
    } });
    const result = await f.delivery.send({ threadId: "correct-task", prompt: "Deliver once" });
    assert.equal(result.threadId, "correct-task");
    assert.equal(f.calls.filter((call) => call.operation === "send_message_to_thread").length, 1);
  });

  it("fails closed when the attested sender context is missing", async (t) => {
    const f = fixture(t, { senderContext: () => undefined });
    await assert.rejects(f.delivery.send({ threadId: "task", prompt: "Do not deliver" }), /unverified/i);
    assert.equal(f.calls.some((call) => call.operation === "send_message_to_thread"), false);
  });

  it("rechecks the destination's actual workspace immediately before writing", async (t) => {
    let moved = false;
    const f = fixture(t, { senderContext: () => ({ status: "verified", cwd: f.cwd }), beforeWrite({ operation }) {
      if (operation === "send_message_to_thread") moved = true;
    }, dispatch({ operation, args }) {
      if (operation === "read_thread" && moved) return { thread: { id: args.threadId, hostId: "local", cwd: path.join(f.directory, "other-project") } };
      if (operation === "send_message_to_thread") return { threadId: args.threadId, status: "accepted" };
    } });
    fs.mkdirSync(path.join(f.directory, "other-project"));
    await assert.rejects(f.delivery.send({ threadId: "task", prompt: "Do not deliver" }), /project/i);
    assert.equal(f.calls.some((call) => call.operation === "send_message_to_thread"), false);
  });

  it("blocks a sender directory identity replaced after inspection", async (t) => {
    const f = fixture(t, { senderContext: () => ({ status: "verified", cwd: f.cwd }), beforeWrite({ operation }) {
      if (operation === "send_message_to_thread") {
        fs.renameSync(f.cwd, `${f.cwd}-old`);
        fs.mkdirSync(f.cwd);
      }
    }, dispatch({ operation, args }) {
      if (operation === "send_message_to_thread") return { threadId: args.threadId, status: "accepted" };
    } });
    await assert.rejects(f.delivery.send({ threadId: "task", prompt: "Do not deliver" }), /project.*changed/i);
    assert.equal(f.calls.some((call) => call.operation === "send_message_to_thread"), false);
  });

  it("creates independent requests with identical project, title and prompt in different tasks", async (t) => {
    const f = fixture(t);
    const args = { cwd: f.cwd, name: "New feature", prompt: "Implement the requested feature" };
    const first = await f.delivery.create({ ...args, requestId: randomUUID() });
    const second = await f.delivery.create({ ...args, requestId: randomUUID() });
    assert.notEqual(first.threadId, second.threadId);
    assert.deepEqual(f.calls.filter((call) => call.operation === "create_thread").map((call) => call.args.prompt), [args.prompt, args.prompt]);
    assert.equal(f.calls.some((call) => call.operation === "send_message_to_thread"), false);
  });

  it("reuses an explicit creation request after restart even when its title and brief change", async (t) => {
    const f = fixture(t);
    const args = { cwd: f.cwd, name: "Feature", prompt: "Initial brief", requestId: randomUUID() };
    const first = await f.delivery.create(args);
    f.setState("idle", "completed");
    const retried = await f.createDelivery().create({ ...args, name: "Renamed feature", prompt: "Edited brief" });
    assert.equal(retried.threadId, first.threadId);
    assert.equal(retried.reused, true);
    assert.equal(retried.promptChanged, true);
    assert.equal((await f.receipts.read(f.receipts.key(args).key)).requestId, args.requestId);
    assert.equal(f.calls.filter((call) => call.operation === "create_thread").length, 1);
    assert.equal(f.calls.some((call) => call.operation === "send_message_to_thread"), false);
  });

  it("keeps explicit requests blocked after an uncertain creation across restart and edited retries", async (t) => {
    const f = fixture(t, { dispatch({ operation }) { if (operation === "create_thread") throw new Error("Lost acknowledgement"); } });
    const args = { cwd: f.cwd, name: "Feature", prompt: "Initial brief", requestId: randomUUID() };
    await assert.rejects(f.delivery.create(args), /Do not resend/);
    await assert.rejects(f.createDelivery().create({ ...args, name: "New title", prompt: "Edited brief" }), /earlier Desktop creation is unknown/);
    assert.equal(f.calls.filter((call) => call.operation === "create_thread").length, 1);
  });

  it("creates a fresh explicit request alongside a legacy receipt without changing that receipt", async (t) => {
    const f = fixture(t);
    const args = { cwd: f.cwd, name: "Feature", prompt: "Initial brief" };
    const legacy = await f.delivery.create(args);
    const fresh = await f.delivery.create({ ...args, requestId: randomUUID() });
    assert.notEqual(fresh.threadId, legacy.threadId);
    assert.equal((await f.createDelivery().create(args)).threadId, legacy.threadId);
    assert.equal(f.calls.filter((call) => call.operation === "create_thread").length, 2);
  });

  it("sends unfinished follow-up work only to its original task after another task is created", async (t) => {
    const f = fixture(t, { captureResponse: () => ({ status: "unavailable" }), dispatch({ operation, args }) {
      if (operation === "send_message_to_thread") return { threadId: args.threadId, status: "accepted" };
    } });
    const args = { cwd: f.cwd, name: "Feature", prompt: "Initial brief" };
    const original = await f.delivery.create({ ...args, requestId: randomUUID() });
    await f.delivery.create({ ...args, requestId: randomUUID() });
    const sent = await f.delivery.send({ threadId: original.threadId, cwd: f.cwd, prompt: "Finish the remaining checks" });
    assert.equal(sent.threadId, original.threadId);
    assert.deepEqual(f.calls.filter((call) => call.operation === "send_message_to_thread").map((call) => call.args), [
      { threadId: original.threadId, prompt: "Finish the remaining checks" },
    ]);
    assert.equal(f.calls.filter((call) => call.operation === "create_thread").length, 2);
  });

  for (const outcome of ["unrelated", "matching"]) it(`uses only the exact dispatch-bound response instead of latest assistant text: ${outcome}`, async (t) => {
    let reads = 0;
    const accounts = { claude: "a".repeat(64), codex: "b".repeat(64) };
    const f = fixture(t, {
      accountContext: () => accounts,
      readResponse: () => {
        reads += 1;
        return outcome === "unrelated" ? { status: "unavailable", reason: "Different submitted request", assistantItems: [], text: "", replySha256: null }
          : { status: "completed", text: "Rollout final", assistantItems: [{ id: "assistant-item", text: "Rollout final" }], replySha256: "a".repeat(64), source: "codex_desktop_rollout" };
      },
      dispatch({ operation }) {
        if (operation === "wait_threads") return { polls: [{ thread: { id: "task", hostId: "local", status: { type: "idle" } }, latestTurn: { id: "new-turn", status: "completed" }, latestAssistantMessage: { turnId: "new-turn", phase: "final_answer", text: "API final" } }] };
        if (operation === "read_thread") return { thread: { id: "task", hostId: "local", cwd: f.cwd }, turns: [{ id: "new-turn" }] };
      },
    });
    const result = await f.delivery.wait("task", { timeoutMs: 1000, previousTurnId: "old-turn", responseObservation: {
      threadId: "task", previousTurnId: "old-turn", expectedCwd: f.cwd, executorThreadId: "executor-thread", prompt: "original request", accountContext: { ...accounts }, watermark: { status: "available" },
    } });
    assert.equal(reads, 1);
    assert.equal(result.text, outcome === "matching" ? "Rollout final" : "");
    assert.equal(result.observationStatus, outcome === "matching" ? "completed" : "unavailable");
    assert.deepEqual(result.assistantItems, outcome === "matching" ? [{ id: "assistant-item", text: "Rollout final" }] : []);
    assert.equal(f.calls.some(call => ["send_message_to_thread", "create_thread"].includes(call.operation)), false);
  });

  it("marks a completed native turn with missing text as explicitly unavailable", async (t) => {
    const f = fixture(t, { dispatch({ operation }) {
      if (operation === "wait_threads") return { polls: [{ thread: { id: "task", hostId: "local", status: { type: "idle" } }, latestTurn: { id: "new-turn", status: "completed" }, latestAssistantMessage: null }] };
    } });
    const result = await f.delivery.wait("task", { timeoutMs: 1000, previousTurnId: "old-turn" });
    assert.equal(result.status, "completed");
    assert.equal(result.observationStatus, "unavailable");
    assert.equal(result.text, "");
    assert.deepEqual(f.calls.map((call) => call.operation), ["wait_threads"]);
  });

  it("returns completed_no_reply only from the dispatch-bound exact turn", async (t) => {
    const f = fixture(t, {
      readResponse: () => ({ status: "completed_no_reply", text: "", assistantItems: [], replySha256: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855", source: "codex_desktop_rollout" }),
      dispatch({ operation }) {
        if (operation === "wait_threads") return { polls: [{ thread: { id: "task", hostId: "local", status: { type: "idle" } }, latestTurn: { id: "new-turn", status: "completed" }, latestAssistantMessage: { turnId: "old-turn", phase: "final_answer", text: "old reply" } }] };
        if (operation === "read_thread") return { thread: { id: "task", hostId: "local", cwd: f.cwd }, turns: [{ id: "new-turn" }] };
      },
    });
    const result = await f.delivery.wait("task", { timeoutMs: 1000, previousTurnId: "old-turn", responseObservation: {
      threadId: "task", previousTurnId: "old-turn", expectedCwd: f.cwd, executorThreadId: "executor-thread", prompt: "request", watermark: { status: "available" },
    } });
    assert.equal(result.responseStatus, "completed_no_reply");
    assert.equal(result.text, "");
    assert.deepEqual(result.assistantItems, []);
  });

  it("inspects one exact historical native turn with stable account and workspace checks", async (t) => {
    const accounts = { claude: "a".repeat(64), codex: "b".repeat(64) };
    let checks = 0;
    const f = fixture(t, {
      accountContext: () => ({ ...accounts }),
      beforeRequest: () => { checks += 1; },
      inspectResponse: ({ threadId, turnId, expectedCwd }) => {
        assert.deepEqual({ threadId, turnId, expectedCwd }, { threadId: "task", turnId: "historic-turn", expectedCwd: f.cwd });
        return { status: "completed", threadId, turnId, source: "codex_desktop_rollout", assistantItems: [{ id: "historic-item", text: "historic reply" }], text: "historic reply", replySha256: "c".repeat(64) };
      },
    });
    const result = await f.delivery.inspectNativeTurn("task", "historic-turn");
    assert.equal(result.text, "historic reply");
    assert.deepEqual(result.assistantItems.map((item) => item.id), ["historic-item"]);
    assert.ok(checks >= 5);
    assert.deepEqual(f.calls.map((call) => call.operation), ["read_thread", "read_thread"]);
  });

  it("recovers a correlated final response after one native send and revalidates the account and task", async (t) => {
    const accounts = { claude: "a".repeat(64), codex: "b".repeat(64) };
    let checks = 0;
    const f = fixture(t, {
      accountContext: () => accounts,
      beforeRequest: () => { checks += 1; },
      captureResponse: ({ threadId, expectedCwd }) => ({ status: "available", threadId, cwd: expectedCwd, marker: "before-send" }),
      readResponse: (binding) => {
        assert.equal(binding.threadId, "task");
        assert.equal(binding.turnId, "new-turn");
        assert.equal(binding.previousTurnId, "old-turn");
        assert.equal(binding.executorThreadId, "executor-thread");
        assert.equal(binding.prompt, "exact prompt");
        assert.equal(binding.watermark.marker, "before-send");
        return { status: "completed", text: "Recovered final", turnId: "new-turn", assistantItems: [{ id: "assistant-item", text: "Recovered final" }], replySha256: "b".repeat(64), source: "codex_desktop_rollout" };
      },
      dispatch({ operation }) {
        if (operation === "send_message_to_thread") return { threadId: "task", status: "accepted" };
        if (operation === "wait_threads") return { polls: [{ thread: { id: "task", hostId: "local", status: { type: "idle" } }, latestTurn: { id: "new-turn", status: "completed" }, latestAssistantMessage: null }] };
        if (operation === "read_thread") return { thread: { id: "task", hostId: "local", cwd: f.cwd, title: "Task" }, turns: [{ id: f.calls.some((call) => call.operation === "send_message_to_thread") ? "new-turn" : "old-turn" }] };
      },
    });
    const delivered = await f.delivery.send({ threadId: "task", prompt: "exact prompt", cwd: f.cwd });
    const result = await f.delivery.wait("task", { timeoutMs: 1000, previousTurnId: delivered.previousTurnId, responseObservation: delivered.responseObservation });
    assert.equal(result.text, "Recovered final");
    assert.equal(result.observationStatus, "completed");
    assert.deepEqual(result.assistantItems, [{ id: "assistant-item", text: "Recovered final" }]);
    assert.equal(f.calls.filter((call) => call.operation === "send_message_to_thread").length, 1);
    assert.equal(f.calls.filter((call) => call.operation === "create_thread").length, 0);
    assert.deepEqual(f.calls.map((call) => call.operation), ["read_thread", "send_message_to_thread", "wait_threads", "read_thread", "read_thread"]);
    assert.ok(checks >= 6);
  });

  it("withholds a local response when the original account changes during observation", async (t) => {
    let accounts = { claude: "a".repeat(64), codex: "b".repeat(64) };
    const f = fixture(t, {
      accountContext: () => accounts,
      beforeRequest: () => {},
      readResponse: () => { accounts = { ...accounts, codex: "c".repeat(64) }; return { status: "completed", text: "must be withheld", turnId: "new-turn", assistantItems: [{ id: "assistant-item", text: "must be withheld" }] }; },
      dispatch({ operation }) {
        if (operation === "read_thread") return { thread: { id: "task", hostId: "local", cwd: f.cwd }, turns: [{ id: "new-turn" }] };
        if (operation === "wait_threads") return { polls: [{ thread: { id: "task", hostId: "local", status: { type: "idle" } }, latestTurn: { id: "new-turn", status: "completed" }, latestAssistantMessage: null }] };
      },
    });
    await assert.rejects(f.delivery.wait("task", { timeoutMs: 1000, previousTurnId: "old-turn", responseObservation: {
      threadId: "task", previousTurnId: "old-turn", expectedCwd: f.cwd, executorThreadId: "executor-thread", prompt: "prompt",
      accountContext: { ...accounts }, watermark: { status: "available" },
    } }), /account changed/i);
    assert.equal(f.calls.some((call) => ["send_message_to_thread", "create_thread"].includes(call.operation)), false);
  });
  it("probes the account-bound endpoint for status and refuses readiness without verified accounts", async (t) => {
    let accounts = { claude: "a".repeat(64), codex: "b".repeat(64) };
    const f = fixture(t, { accountContext: () => accounts });
    f.delivery.relay.status = ({ accountContext }) => ({ socketPath: accountContext ? "account-endpoint" : "legacy-endpoint" });
    assert.deepEqual(await f.delivery.status(), { available: true, socketPath: "account-endpoint", localProjects: 1 });
    assert.deepEqual(f.calls[0].options.accountContext, accounts);
    const targeted = await f.delivery.status({ cwd: f.cwd });
    assert.equal(targeted.targetProject.status, "matched");
    assert.equal(targeted.targetProject.project, undefined);
    assert.equal((await f.delivery.status({ cwd: path.join(f.cwd, "missing") })).targetProject.status, "unresolved");
    f.calls.length = 1;
    accounts = null;
    const unavailable = await f.delivery.status();
    assert.equal(unavailable.available, false);
    assert.match(unavailable.reason, /accounts could not both be verified/);
    assert.equal(f.calls.length, 1);
  });

  it("binds new receipts to the original account pair and retains them after an account switch", async (t) => {
    let accounts = { claude: "a".repeat(64), codex: "b".repeat(64) };
    const f = fixture(t, { accountContext: () => accounts });
    const args = { cwd: f.cwd, name: "Bound task", prompt: "Private original" };
    const created = await f.delivery.create(args);
    const key = f.receipts.key(args).key;
    const receipt = await f.receipts.read(key);
    assert.deepEqual(receipt.accountContext, accounts);
    accounts = { ...accounts, claude: "c".repeat(64) };
    await assert.rejects(f.createDelivery().create(args), /different accounts.*retained.*No creation or prompt resend/);
    assert.deepEqual(await f.receipts.read(key), receipt);
    assert.equal(receipt.threadId, created.threadId);
    assert.deepEqual(f.calls.map((call) => call.operation), ["list_projects", "create_thread"]);
  });

  it("retains an unbound legacy receipt instead of reusing it or creating another task", async (t) => {
    const f = fixture(t);
    const args = { cwd: f.cwd, name: "Legacy task", prompt: "Original" };
    await f.delivery.create(args);
    const key = f.receipts.key(args).key;
    const original = await f.receipts.read(key);
    f.delivery.accountContext = () => ({ claude: "a".repeat(64), codex: "b".repeat(64) });
    await assert.rejects(f.delivery.create(args), /no verified original account binding.*retained/);
    assert.deepEqual(await f.receipts.read(key), original);
    assert.deepEqual(f.calls.map((call) => call.operation), ["list_projects", "create_thread"]);
  });

  it("checks the original account before a queued send reaches the native endpoint", async (t) => {
    let current = "a";
    const f = fixture(t, { beforeRequest: () => { if (current !== "a") throw new Error("account changed"); } });
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const first = f.delivery.withThread("task", () => gate);
    const queued = f.delivery.withThread("task", () => f.delivery.send({ threadId: "task", prompt: "Queued" }));
    current = "b";
    release();
    await first;
    await assert.rejects(queued, /account changed/);
    assert.deepEqual(f.calls, []);
  });

  it("persists the accepted id before returning and reuses it after restart with an edited named brief", async (t) => {
    const f = fixture(t);
    const first = await f.delivery.create({ cwd: f.cwd, name: "Stable task", prompt: "Initial brief" });
    const identity = f.receipts.key({ cwd: f.cwd, name: "Stable task", prompt: "Initial brief" });
    assert.equal((await f.receipts.read(identity.key)).threadId, first.threadId);
    assert.equal((await f.receipts.read(identity.key)).state, "known");
    const retried = await f.createDelivery().create({ cwd: f.cwd, name: "Stable task", prompt: "Edited brief" });
    assert.equal(retried.threadId, first.threadId);
    assert.equal(retried.reused, true);
    assert.equal(retried.promptChanged, true);
    assert.deepEqual(f.calls.map((call) => call.operation), ["list_projects", "create_thread", "read_thread", "list_projects", "list_threads"]);
    assert.deepEqual(f.registered, [first.threadId]);
  });

  it("blocks edited retries after a lost acknowledgement and bridge restart", async (t) => {
    const f = fixture(t, { dispatch({ operation }) { if (operation === "create_thread") throw new Error("Reply was lost after Desktop accepted the task"); } });
    const args = { cwd: f.cwd, name: "Stable task", prompt: "Original brief" };
    await assert.rejects(f.delivery.create(args), /Do not resend the prompt/);
    const { key } = f.receipts.key(args);
    assert.equal((await f.receipts.read(key)).state, "unknown");
    await assert.rejects(f.createDelivery().create({ ...args, prompt: "Slightly edited brief" }), /earlier Desktop creation is unknown/);
    assert.deepEqual(f.calls.map((call) => call.operation), ["list_projects", "create_thread"]);
  });

  it("does not restore owned-policy authority from an editable receipt after restart", async (t) => {
    const f = fixture(t);
    const args = { cwd: f.cwd, name: "Stable task", prompt: "Original brief" };
    const initialPolicy = new BridgeSecurityPolicy({ CODEX_BRIDGE_ALLOWED_ROOTS: f.cwd, CODEX_BRIDGE_THREAD_POLICY: "owned" });
    f.delivery.security = initialPolicy;
    const created = await f.delivery.create(args);
    assert.equal(initialPolicy.isThreadAuthorized(created.threadId, f.cwd), true);
    const restarted = f.createDelivery();
    restarted.security = new BridgeSecurityPolicy({ CODEX_BRIDGE_ALLOWED_ROOTS: f.cwd, CODEX_BRIDGE_THREAD_POLICY: "owned" });
    await assert.rejects(restarted.create({ ...args, prompt: "Edited brief" }), (error) => {
      assert.match(error.message, /No authorized Codex threads/);
      assert.ok(error.message.includes(created.threadId));
      return true;
    });
    assert.equal(restarted.security.isThreadAuthorized(created.threadId, f.cwd), false);
    assert.deepEqual(f.calls.map((call) => call.operation), ["list_projects", "create_thread"]);
    restarted.security = new BridgeSecurityPolicy({ CODEX_BRIDGE_ALLOWED_ROOTS: f.cwd, CODEX_BRIDGE_THREAD_POLICY: "owned", CODEX_BRIDGE_ALLOWED_THREADS: created.threadId });
    assert.equal((await restarted.create(args)).threadId, created.threadId);
    assert.equal(restarted.security.ownedThreadIds.size, 0);
    assert.deepEqual(f.calls.map((call) => call.operation), ["list_projects", "create_thread", "read_thread", "list_projects", "list_threads"]);
  });

  it("keeps confirmed creation receipts when the first turn failed, needs attention, or has an unknown outcome", async (t) => {
    for (const firstTurnStatus of ["failed", "waitingOnApproval", "waitingOnUserInput", "outcome-unknown"]) {
      const f = fixture(t, { dispatch({ operation }) {
        if (operation === "create_thread") return { threadId: `confirmed-${firstTurnStatus}`, hostId: "local", firstTurn: { status: firstTurnStatus } };
      } });
      const args = { cwd: f.cwd, name: "Stable task", prompt: "Original brief" };
      await assert.rejects(f.delivery.create(args), new RegExp(`first turn reports ${firstTurnStatus}`));
      const receipt = await f.receipts.read(f.receipts.key(args).key);
      assert.equal(receipt.state, "known");
      assert.equal(receipt.threadId, `confirmed-${firstTurnStatus}`);
      const reused = await f.createDelivery().create({ ...args, prompt: "Edited brief" });
      assert.equal(reused.threadId, receipt.threadId);
      assert.equal(reused.reused, true);
      assert.deepEqual(f.calls.map((call) => call.operation), ["list_projects", "create_thread", "read_thread", "list_projects", "list_threads"]);
    }
  });

  it("does not retry pending creation left by a stopped provider", async (t) => {
    const f = fixture(t);
    const args = { cwd: f.cwd, name: "Stable task", prompt: "Original brief" };
    const identity = f.receipts.key(args);
    await f.receipts.write(identity.key, { version: 1, ...identity, cwd: f.cwd, name: args.name, state: "pending", startedAt: Date.now() });
    await assert.rejects(f.delivery.create({ ...args, prompt: "Edited brief" }), /earlier Desktop creation is pending/);
    assert.equal(f.calls.length, 0);
  });

  it("reuses the named task even when it completed before an edited retry", async (t) => {
    const f = fixture(t);
    const args = { cwd: f.cwd, name: "Stable task", prompt: "Original brief" };
    const first = await f.delivery.create(args);
    f.setState("waitingOnApproval", "inProgress");
    assert.equal((await f.delivery.create({ ...args, prompt: "Edited brief" })).threadId, first.threadId);
    f.setState({ type: "idle" }, "completed");
    assert.equal((await f.delivery.create(args)).threadId, first.threadId);
    const completedRetry = await f.delivery.create({ ...args, prompt: "Edited brief after completion" });
    assert.equal(completedRetry.threadId, first.threadId);
    assert.equal(completedRetry.promptChanged, true);
    assert.equal(f.calls.filter((call) => call.operation === "create_thread").length, 1);
    const second = await f.delivery.create({ ...args, name: "Separate task", prompt: "New task brief" });
    assert.notEqual(second.threadId, first.threadId);
    assert.equal(f.calls.filter((call) => call.operation === "create_thread").length, 2);
  });

  it("uses the exact prompt when the title was generated instead of explicitly supplied", async (t) => {
    const f = fixture(t);
    const args = { cwd: f.cwd, name: "Generated display title", dedupeName: "", prompt: "Original brief" };
    const first = await f.delivery.create(args);
    const retried = await f.delivery.create({ ...args, name: "Different generated display title" });
    assert.equal(retried.threadId, first.threadId);
    assert.equal((await f.receipts.read(f.receipts.key({ cwd: f.cwd, prompt: args.prompt }).key)).name, undefined);
    assert.notEqual((await f.delivery.create({ ...args, prompt: "Different brief" })).threadId, first.threadId);
  });

  it("rejects unauthorized paths before reading or writing receipts", async (t) => {
    const f = fixture(t);
    f.delivery.receipts = { key() { assert.fail("Unauthorized requests must not access receipts"); } };
    await assert.rejects(f.delivery.create({ cwd: f.directory, prompt: "Task" }), /Unexpected workspace/);
    assert.equal(f.calls.length, 0);
    assert.equal(fs.existsSync(f.receipts.directory), false);
  });

  it("does not substitute the parent project or journal a creation when the exact project is missing", async (t) => {
    const f = fixture(t, { dispatch({ operation, cwd }) {
      if (operation === "list_projects") return { projects: [{ projectId: "parent", projectKind: "local", hostId: "local", path: path.dirname(cwd) }] };
    } });
    await assert.rejects(f.delivery.create({ cwd: f.cwd, name: "Task", prompt: "Brief" }), /will not create a project or substitute/);
    assert.deepEqual(f.calls.map((call) => call.operation), ["list_projects"]);
    assert.equal(fs.existsSync(f.receipts.directory), false);
  });

  it("blocks a known receipt whose native task has moved to another workspace", async (t) => {
    const f = fixture(t, { dispatch({ operation, args, cwd }) {
      if (operation === "read_thread") return { thread: { id: args.threadId, hostId: "local", cwd: path.dirname(cwd), status: "idle" }, turns: [{ status: "completed" }] };
    } });
    const args = { cwd: f.cwd, name: "Task", prompt: "Brief" };
    await f.delivery.create(args);
    await assert.rejects(f.delivery.create({ ...args, prompt: "Changed brief" }), /did not confirm the requested local workspace/);
    assert.equal(f.calls.filter((call) => call.operation === "create_thread").length, 1);
  });

  it("rejects a reused task moved to another project at the same cwd", async (t) => {
    for (const projectId of ["different-project", null]) {
      const f = fixture(t, { dispatch({ operation, cwd }) {
        if (operation === "list_threads") return { pinnedThreads: [{ id: "task-1", kind: "codex", hostId: "local", cwd, projectId }], threads: [] };
      } });
      const args = { cwd: f.cwd, name: "Task", prompt: "Brief" };
      const first = await f.delivery.create(args);
      await assert.rejects(f.createDelivery().create(args), (error) => {
        assert.match(error.message, /project assignment changed/);
        assert.ok(error.message.includes(first.threadId));
        return true;
      });
      assert.equal(f.calls.filter((call) => call.operation === "create_thread").length, 1);
      assert.equal((await f.receipts.read(f.receipts.key(args).key)).threadId, first.threadId);
    }
  });

  it("rejects a receipt when its saved project was deleted, repointed, replaced, or duplicated", async (t) => {
    for (const change of ["deleted", "repointed", "replaced", "duplicated"]) {
      let changed = false;
      const f = fixture(t, { dispatch({ operation, cwd }) {
        if (operation !== "list_projects" || !changed) return;
        const project = { projectId: "project", projectKind: "local", hostId: "local", path: cwd, label: "Existing project" };
        if (change === "deleted") return { projects: [] };
        if (change === "repointed") return { projects: [{ ...project, path: path.dirname(cwd) }] };
        if (change === "replaced") return { projects: [{ ...project, projectId: "replacement" }] };
        return { projects: [project, { ...project, projectId: "duplicate" }] };
      } });
      const args = { cwd: f.cwd, name: "Task", prompt: "Brief" };
      const first = await f.delivery.create(args);
      changed = true;
      await assert.rejects(f.createDelivery().create(args), (error) => {
        assert.match(error.message, /saved project could not be verified/);
        assert.ok(error.message.includes(first.threadId));
        return true;
      });
      assert.equal(f.calls.filter((call) => call.operation === "create_thread").length, 1);
      assert.equal(f.calls.some((call) => call.operation === "list_threads"), false);
    }
  });

  it("keeps an omitted task ID with explicitly unverified membership and no current project claim", async (t) => {
    const f = fixture(t, { dispatch({ operation }) {
      if (operation === "list_threads") return { pinnedThreads: [], threads: [] };
    } });
    const args = { cwd: f.cwd, name: "Task", prompt: "Brief" };
    const first = await f.delivery.create(args);
    const reused = await f.createDelivery().create({ ...args, prompt: "Changed brief" });
    assert.equal(reused.threadId, first.threadId);
    assert.equal(reused.projectAssignmentStatus, "unverified");
    assert.match(reused.projectAssignmentNote, /absent from.*recent\/pinned/);
    assert.equal(reused.expectedProjectId, "project");
    assert.equal(Object.hasOwn(reused, "projectId"), false);
    assert.equal(Object.hasOwn(reused, "projectName"), false);
    assert.equal(reused.promptChanged, true);
    assert.equal(f.calls.filter((call) => call.operation === "create_thread").length, 1);
    assert.equal(f.calls.some((call) => call.operation === "send_message_to_thread"), false);
  });

  it("verifies current membership from a pinned task and the current saved project label", async (t) => {
    let renamed = false;
    const f = fixture(t, { dispatch({ operation, cwd }) {
      if (operation === "list_projects") return { projects: [{ projectId: "project", projectKind: "local", hostId: "local", path: cwd, label: renamed ? "Current project name" : "Previous project name" }] };
      if (operation === "list_threads") return { pinnedThreads: [{ id: "task-1", kind: "codex", hostId: "local", cwd, projectId: "project" }], threads: [] };
    } });
    const args = { cwd: f.cwd, name: "Task", prompt: "Brief" };
    await f.delivery.create(args);
    renamed = true;
    const reused = await f.createDelivery().create(args);
    assert.equal(reused.projectAssignmentStatus, "verified");
    assert.equal(reused.projectId, "project");
    assert.equal(reused.projectName, "Current project name");
  });

  it("preserves the known task without claiming membership when the native listing is unavailable", async (t) => {
    for (const issue of ["transport", "invalid", "host"]) {
      const f = fixture(t, { dispatch({ operation }) {
        if (operation !== "list_threads") return;
        if (issue === "transport") throw new Error("Native listing timed out");
        if (issue === "invalid") return { threads: [] };
        return { pinnedThreads: [], threads: [], unavailableHosts: [{ hostId: "local" }] };
      } });
      const args = { cwd: f.cwd, name: "Task", prompt: "Brief" };
      const first = await f.delivery.create(args);
      const reused = await f.createDelivery().create(args);
      assert.equal(reused.threadId, first.threadId);
      assert.equal(reused.projectAssignmentStatus, "unverified");
      assert.equal(Object.hasOwn(reused, "projectId"), false);
      assert.match(reused.projectAssignmentNote, /could not be confirmed/);
      assert.equal(f.calls.filter((call) => call.operation === "create_thread").length, 1);
    }
  });

  it("shares the remaining deadline across receipt verification without additional creation", async (t) => {
    let time = 0;
    let retry = false;
    const f = fixture(t, { now: () => time, dispatch({ operation }) {
      if (!retry) return;
      if (operation === "read_thread") time += 7;
      if (operation === "list_projects") time += 5;
      if (operation === "list_threads") time += 3;
    } });
    const args = { cwd: f.cwd, name: "Task", prompt: "Brief" };
    await f.delivery.create(args);
    retry = true;
    const reused = await f.delivery.create({ ...args, deadline: 15 });
    assert.equal(reused.projectAssignmentStatus, "verified");
    assert.deepEqual(f.calls.slice(2).map((call) => [call.operation, call.options.timeoutMs]), [["read_thread", 15], ["list_projects", 8], ["list_threads", 3]]);
    assert.equal(time, 15);
    assert.equal(f.calls.filter((call) => call.operation === "create_thread").length, 1);
  });

  it("does not dispatch membership lookup after its deadline and retains the known ID", async (t) => {
    let time = 0;
    let retry = false;
    const f = fixture(t, { now: () => time, dispatch({ operation }) {
      if (retry && operation === "list_projects") time = 15;
    } });
    const args = { cwd: f.cwd, name: "Task", prompt: "Brief" };
    const first = await f.delivery.create(args);
    retry = true;
    const reused = await f.delivery.create({ ...args, deadline: 15 });
    assert.equal(reused.threadId, first.threadId);
    assert.equal(reused.projectAssignmentStatus, "unverified");
    assert.match(reused.projectAssignmentNote, /deadline has elapsed/);
    assert.deepEqual(f.calls.slice(2).map((call) => call.operation), ["read_thread", "list_projects"]);
    assert.equal((await f.receipts.read(f.receipts.key(args).key)).state, "known");
  });

  it("does not claim verified membership when the task row omits assignment metadata", async (t) => {
    const f = fixture(t, { dispatch({ operation, cwd }) {
      if (operation === "list_threads") return { pinnedThreads: [], threads: [{ id: "task-1", kind: "codex", hostId: "local", cwd }] };
    } });
    const args = { cwd: f.cwd, name: "Task", prompt: "Brief" };
    await f.delivery.create(args);
    const reused = await f.delivery.create(args);
    assert.equal(reused.projectAssignmentStatus, "unverified");
    assert.equal(Object.hasOwn(reused, "projectId"), false);
    assert.match(reused.projectAssignmentNote, /omitted.*metadata/);
  });

  it("spends one shared deadline across lookup, creation, opening, and observation", async (t) => {
    let time = 0;
    const f = fixture(t, { now: () => time, dispatch({ operation, options }) {
      if (operation === "list_projects") time += 7000;
      if (operation === "create_thread") time += 20000;
      if (operation === "navigate_to_codex_page") time += 5000;
      if (operation === "wait_threads") { time += options.timeoutMs; throw Object.assign(new Error("Native response timeout"), { code: "RELAY_TIMEOUT" }); }
    } });
    const deadline = time + DESKTOP_TOOL_BUDGET_MS;
    const created = await f.delivery.create({ cwd: f.cwd, prompt: "Task", deadline });
    await f.delivery.open(created.threadId, { deadline });
    const result = await f.delivery.wait(created.threadId, { timeoutMs: deadline - time });
    assert.deepEqual(f.calls.map((call) => call.options.timeoutMs), [40000, 33000, 13000, 8000]);
    assert.equal(result.status, "timeout");
    assert.equal(result.threadId, created.threadId);
    assert.equal(time, 40000);
    assert.equal((await f.receipts.read(f.receipts.key({ cwd: f.cwd, prompt: "Task" }).key)).state, "known");
  });

  it("does not dispatch an expired request or observation", async (t) => {
    const f = fixture(t, { now: () => 50 });
    await assert.rejects(f.delivery.open("task", { deadline: 49 }), /operation was not sent/);
    assert.equal((await f.delivery.wait("task", { timeoutMs: 0 })).status, "timeout");
    assert.equal(f.calls.length, 0);
  });

  it("expires queued sends without running them later or releasing an active thread lock", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const f = fixture(t, { now: () => 0 });
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const calls = [];
    const first = f.delivery.withThread("task", async () => { calls.push("first"); await gate; });
    const expired = assert.rejects(f.delivery.withThread("task", () => calls.push("expired"), { deadline: 20 }), /response deadline elapsed/i);
    t.mock.timers.tick(20);
    await expired;
    const third = f.delivery.withThread("task", () => calls.push("third"));
    assert.deepEqual(calls, ["first"]);
    release();
    await Promise.all([first, third]);
    assert.deepEqual(calls, ["first", "third"]);
  });

  it("preserves a confirmed delivery at the deadline without releasing its operation lock", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const f = fixture(t, { now: () => 0 });
    let release;
    let accepted = false;
    let nextRan = false;
    const gate = new Promise((resolve) => { release = resolve; });
    const first = f.delivery.withThread("task", async () => {
      accepted = true;
      await gate;
    }, {
      deadline: 20,
      onDeadline(error) {
        if (!accepted) throw error;
        return { deliveryStatus: "accepted", status: "timeout" };
      },
    });
    await Promise.resolve();
    await Promise.resolve();
    t.mock.timers.tick(20);
    assert.deepEqual(await first, { deliveryStatus: "accepted", status: "timeout" });
    const next = f.delivery.withThread("task", () => { nextRan = true; });
    assert.equal(nextRan, false);
    release();
    await next;
    assert.equal(nextRan, true);
  });

  it("treats a deadline that elapsed before an unheld operation started as a deadline, not a held thread", async (t) => {
    const f = fixture(t, { now: () => 50 });
    let ran = false;
    const observed = await f.delivery.withThread("task", () => { ran = true; }, {
      deadline: 20,
      onDeadline(error) { return { status: "timeout", reason: error.message }; },
    });
    assert.equal(ran, false);
    assert.equal(observed.status, "timeout");
    assert.match(observed.reason, /before the operation started/);
    await assert.rejects(f.delivery.withThread("task", () => { ran = true; }, { deadline: 20 }), (error) => {
      assert.match(error.message, /deadline elapsed before the operation started\. No new prompt was sent\./);
      assert.doesNotMatch(error.message, /another operation/);
      return true;
    });
    assert.equal(ran, false);
    assert.equal(f.delivery.threadOperations.size, 0);
  });

  it("names the holding operation when a queued operation starts after its deadline", async (t) => {
    let time = 0;
    const f = fixture(t, { now: () => time });
    let release;
    const first = f.delivery.withThread("task", () => new Promise((resolve) => { release = resolve; }));
    const queued = f.delivery.withThread("task", () => assert.fail("expired operation ran"), { deadline: 20, onDeadline(error) { throw error; } });
    while (!release) await Promise.resolve();
    time = 30;
    release();
    await assert.rejects(queued, /deadline elapsed while another operation held this thread\. No new prompt was sent\./);
    await first;
  });

  it("keeps an unconfirmed deadline as an error and does not run expired queued sends", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const f = fixture(t, { now: () => 0 });
    let release;
    let dispatched = false;
    const first = f.delivery.withThread("task", () => new Promise((resolve) => { release = resolve; }));
    const queued = f.delivery.withThread("task", () => { dispatched = true; }, {
      deadline: 20,
      onDeadline(error) { throw error; },
    });
    const rejected = assert.rejects(queued, /Desktop response deadline elapsed/);
    t.mock.timers.tick(20);
    await rejected;
    release();
    await first;
    await f.delivery.withThread("task", () => {});
    assert.equal(dispatched, false);
  });
});

it("publishes creation continuation before dispatch and resolves late confirmation without creating twice", async t => {
  const accounts = { claude: "a".repeat(64), codex: "b".repeat(64) };
  let prepared, complete = false;
  const f = fixture(t, { accountContext: () => accounts, dispatch({ operation, options }) {
    if (operation === "get_creation_receipt") return complete ? { status: "completed", result: { threadId: "late-task", hostId: "local", firstTurn: { status: "accepted" } } } : { status: "missing" };
    if (operation === "create_thread") {
      assert.equal(prepared.threadId, null);
      assert.equal(options.creationReceiptId, prepared.creationObservation.receiptId);
      throw Object.assign(Error("ack lost"), { code: "RELAY_TIMEOUT", reachedCompanion: true });
    }
  } });
  const id = randomUUID(), requestId = randomUUID();
  const created = await f.delivery.create({ cwd: f.cwd, prompt: "original", requestId,
    onPrepared: d => { prepared = d; return id; } });
  assert.equal(created.deliveryId, id); assert.equal(created.threadId, null);
  const retry = await f.createDelivery().create({ cwd: f.cwd, prompt: "edited", requestId, onPrepared: () => { throw Error("duplicate preparation"); } });
  assert.equal(retry.deliveryId, id); assert.equal(retry.promptChanged, true);
  complete = true;
  const resolved = await f.createDelivery().resolveCreation(prepared);
  assert.equal(resolved.threadId, "late-task");
  assert.equal(resolved.responseObservation.prompt, "original");
  assert.equal(resolved.responseObservation.executorThreadId, "executor-thread");
  assert.equal(f.calls.filter(c => c.operation === "create_thread").length, 1);
});
it("refuses local recoverable creation before mutation when the relay lacks receipt support", async t => {
  const f = fixture(t, { accountContext: () => ({ claude: "a", codex: "b" }), dispatch({ operation }) {
    if (operation === "get_creation_receipt") throw Error("unsupported operation");
  } });
  await assert.rejects(f.delivery.create({ cwd: f.cwd, prompt: "test", onPrepared: () => randomUUID() }), /unsupported/);
  assert.equal(f.calls.some(c => c.operation === "create_thread"), false);
});

for (const restart of [false, true]) {
  it(`restores owned authority only from verified late native creation, restart=${restart}`, async t => {
    let prepared, complete = false;
    const f = fixture(t, {
      securityFactory: cwd => new BridgeSecurityPolicy({ CODEX_BRIDGE_ALLOWED_ROOTS: cwd }),
      accountContext: () => ({ claude: "a".repeat(64), codex: "b".repeat(64) }),
      dispatch({ operation }) {
        if (operation === "get_creation_receipt") return complete
          ? { status: "completed", result: { threadId: "late-task", hostId: "local", firstTurn: { status: "accepted" } } }
          : { status: "missing" };
        if (operation === "create_thread") throw Object.assign(Error("ack lost"), { code: "RELAY_TIMEOUT", reachedCompanion: true });
      },
    });
    await f.delivery.create({ cwd: f.cwd, prompt: "original", onPrepared: d => { prepared = d; return randomUUID(); } });
    const observer = restart ? f.createDelivery() : f.delivery;
    assert.throws(() => observer.security.assertThread("late-task", f.cwd));
    complete = true;
    const resolved = await observer.resolveCreation(prepared);
    assert.equal(resolved.threadId, "late-task");
    observer.security.assertThread("late-task", f.cwd);
    assert.equal((await observer.inspect("late-task", f.cwd)).thread.id, "late-task");
    assert.equal(f.calls.filter(c => c.operation === "create_thread").length, 1);
  });
}

for (const mismatch of ["id", "host", "cwd", "executor", "account", "receipt"]) {
  it(`rejects mismatched native recovery without granting owned authority: ${mismatch}`, async t => {
    let prepared, complete = false, changedAccount = false;
    const f = fixture(t, {
      securityFactory: cwd => new BridgeSecurityPolicy({ CODEX_BRIDGE_ALLOWED_ROOTS: cwd }),
      accountContext: () => ({ claude: (changedAccount ? "c" : "a").repeat(64), codex: "b".repeat(64) }),
      dispatch({ operation, cwd }) {
        if (operation === "get_creation_receipt") return complete
          ? { status: "completed", result: { threadId: "late-task", hostId: "local", firstTurn: { status: "accepted" } } }
          : { status: "missing" };
        if (operation === "create_thread") throw Object.assign(Error("ack lost"), { code: "RELAY_TIMEOUT", reachedCompanion: true });
        if (operation === "read_thread" && complete) {
          if (mismatch === "account") changedAccount = true;
          return { thread: { id: mismatch === "id" ? "another-task" : "late-task", hostId: mismatch === "host" ? "remote" : "local", cwd: mismatch === "cwd" ? path.dirname(cwd) : cwd }, turns: [] };
        }
      },
    });
    await f.delivery.create({ cwd: f.cwd, prompt: "original", onPrepared: d => { prepared = d; return randomUUID(); } });
    const observer = f.createDelivery();
    const request = observer.relay.requestDesktop.bind(observer.relay);
    observer.relay.requestDesktop = async (...args) => {
      const envelope = await request(...args);
      if (complete && mismatch === "executor" && args[0] === "read_thread") envelope.executorThreadId = "another-executor";
      return envelope;
    };
    if (mismatch === "receipt") prepared.creationObservation.args.prompt = "tampered";
    complete = true;
    await assert.rejects(observer.resolveCreation(prepared));
    assert.throws(() => observer.security.assertThread("late-task", f.cwd));
    assert.equal(f.calls.filter(c => c.operation === "create_thread").length, 1);
  });
}

describe("Desktop workspace not yet assigned after creation", () => {
  const accounts = { claude: "a".repeat(64), codex: "b".repeat(64) };
  const confirmedCreation = (t, { readCwd, now, sleep, accountContext = () => accounts, loseCreateAck = false } = {}) => {
    let reads = 0;
    let dispatched = false;
    const f = fixture(t, {
      now, sleep,
      securityFactory: (cwd) => new BridgeSecurityPolicy({ CODEX_BRIDGE_ALLOWED_ROOTS: cwd }),
      accountContext,
      dispatch({ operation, args, cwd }) {
        if (operation === "create_thread") {
          dispatched = true;
          if (loseCreateAck) throw Object.assign(Error("ack lost"), { code: "RELAY_TIMEOUT", reachedCompanion: true });
        }
        if (operation === "get_creation_receipt") return dispatched
          ? { status: "completed", result: { threadId: "task-1", hostId: "local", firstTurn: { status: "accepted" } } }
          : { status: "missing" };
        if (operation === "read_thread") {
          reads += 1;
          return { thread: { id: args.threadId, hostId: "local", cwd: readCwd(reads, cwd) }, turns: [{ id: "turn", status: "inProgress" }] };
        }
      },
    });
    return { f, reads: () => reads };
  };
  const createConfirmed = async (f, { expectedThreadId = "task-1" } = {}) => {
    let prepared;
    const created = await f.delivery.create({ cwd: f.cwd, prompt: "original", requestId: randomUUID(), onPrepared: (d) => { prepared = d; return randomUUID(); } });
    assert.equal(created.threadId, expectedThreadId);
    return prepared;
  };

  for (const reported of [...new Set([path.parse(process.cwd()).root, "/"])]) {
    it(`keeps observing a confirmed creation while Desktop briefly reports ${JSON.stringify(reported)}`, async (t) => {
      const { f, reads } = confirmedCreation(t, { readCwd: (count, cwd) => count === 1 ? reported : cwd, sleep: async () => {} });
      const prepared = await createConfirmed(f);
      const observer = f.createDelivery();
      const resolved = await observer.resolveCreation(prepared);
      assert.equal(resolved.threadId, "task-1");
      assert.equal(resolved.cwd, f.cwd);
      assert.equal(reads(), 2);
      assert.equal(observer.security.isThreadAuthorized("task-1", f.cwd), true);
      assert.equal(f.calls.filter((call) => call.operation === "create_thread").length, 1);
    });
  }

  it("returns a pending result, not an error, when the workspace stays unassigned until the deadline", async (t) => {
    let time = 0;
    const { f, reads } = confirmedCreation(t, { readCwd: () => "/", now: () => time, sleep: async (ms) => { time += Math.max(ms, 1); } });
    const prepared = await createConfirmed(f);
    const observer = f.createDelivery();
    assert.equal(await observer.resolveCreation(prepared, { deadline: 5000 }), null);
    assert.ok(reads() >= 2);
    assert.equal(observer.security.isThreadAuthorized("task-1", f.cwd), false);
    assert.equal(f.calls.filter((call) => call.operation === "create_thread").length, 1);
  });

  it("fails closed for a real workspace outside the allowed roots but keeps the accepted task identity", async (t) => {
    const outside = fs.realpathSync.native(os.tmpdir());
    const { f } = confirmedCreation(t, { readCwd: () => outside, sleep: async () => {} });
    const prepared = await createConfirmed(f);
    const observer = f.createDelivery();
    const error = await observer.resolveCreation(prepared).then(() => assert.fail("Unexpected success"), (err) => err);
    assert.match(error.message, /outside CODEX_BRIDGE_ALLOWED_ROOTS/);
    assert.match(error.message, /threadId: task-1/);
    assert.match(error.message, /Task was accepted; do not resend/);
    assert.equal(error.threadId, "task-1");
    assert.equal(observer.security.isThreadAuthorized("task-1", f.cwd), false);
    assert.equal(f.calls.filter((call) => call.operation === "create_thread").length, 1);
  });

  it("keeps the normal allowed-roots refusal before sending into a task that reports a root workspace", async (t) => {
    const f = fixture(t, {
      securityFactory: (cwd) => new BridgeSecurityPolicy({ CODEX_BRIDGE_ALLOWED_ROOTS: cwd }),
      dispatch({ operation, args }) {
        if (operation === "read_thread") return { thread: { id: args.threadId, hostId: "local", cwd: "/" }, turns: [] };
      },
    });
    for (const cwd of [f.cwd, undefined]) {
      await assert.rejects(f.delivery.send({ threadId: "task", prompt: "Do not deliver", cwd }), /Working directory is outside CODEX_BRIDGE_ALLOWED_ROOTS: \//);
    }
    assert.equal(f.calls.some((call) => call.operation === "send_message_to_thread"), false);
  });

  it("fails closed once a root workspace report outlasts the grace period after creation", async (t) => {
    let time = 0;
    const { f } = confirmedCreation(t, { readCwd: () => "/", now: () => time, sleep: async (ms) => { time += Math.max(ms, 1); } });
    const prepared = await createConfirmed(f);
    time = UNASSIGNED_WORKSPACE_GRACE_MS;
    const observer = f.createDelivery();
    const error = await observer.resolveCreation(prepared, { deadline: time + 5000 }).then(() => assert.fail("Unexpected success"), (err) => err);
    assert.match(error.message, /outside CODEX_BRIDGE_ALLOWED_ROOTS: \//);
    assert.match(error.message, /threadId: task-1/);
    assert.match(error.message, /Task was accepted; do not resend/);
    assert.equal(observer.security.isThreadAuthorized("task-1", f.cwd), false);
  });

  it("keeps a confirmed task identity when a later check fails after waiting for its workspace", async (t) => {
    let switched = false;
    const { f, reads } = confirmedCreation(t, {
      loseCreateAck: true,
      sleep: async () => { switched = true; },
      accountContext: () => ({ ...accounts, codex: (switched ? "c" : "b").repeat(64) }),
      readCwd: () => "/",
    });
    const prepared = await createConfirmed(f, { expectedThreadId: null });
    switched = false;
    const observer = f.createDelivery();
    const error = await observer.resolveCreation(prepared).then(() => assert.fail("Unexpected success"), (err) => err);
    assert.equal(reads(), 1);
    assert.match(error.message, /Creation receipt account changed/);
    assert.match(error.message, /threadId: task-1/);
    assert.match(error.message, /Task was accepted; do not resend/);
    assert.equal(error.threadId, "task-1");
    assert.equal(observer.security.isThreadAuthorized("task-1", f.cwd), false);
  });

  it("stops treating a root workspace as unassigned during reply observation after the grace period", async (t) => {
    let time = 0;
    const f = fixture(t, {
      securityFactory: (cwd) => new BridgeSecurityPolicy({ CODEX_BRIDGE_ALLOWED_ROOTS: cwd }),
      now: () => time,
      sleep: async (ms) => { time += Math.max(ms, 1); },
      readResponse: () => ({ status: "completed", turnId: "turn", text: "Withheld", assistantItems: [{ id: "item", text: "Withheld" }] }),
      dispatch({ operation, args }) {
        if (operation === "wait_threads") return { polls: [{ thread: { id: "task", hostId: "local", status: "idle" }, latestTurn: { id: "turn", status: "completed" } }] };
        if (operation === "read_thread") return { thread: { id: args.threadId, hostId: "local", cwd: "/", status: "idle" }, turns: [{ id: "turn", status: "completed" }] };
      },
    });
    f.delivery.security.registerThread("task");
    await assert.rejects(f.delivery.wait("task", { timeoutMs: UNASSIGNED_WORKSPACE_GRACE_MS * 2, previousTurnId: "old-turn", responseObservation: {
      threadId: "task", previousTurnId: "old-turn", expectedCwd: f.cwd, executorThreadId: "executor-thread", prompt: "request",
    } }), /outside CODEX_BRIDGE_ALLOWED_ROOTS: \//);
    assert.ok(time >= UNASSIGNED_WORKSPACE_GRACE_MS);
  });

  for (const path_ of ["observe", "snapshot"]) {
    it(`keeps observing a reply while Desktop briefly reports an unassigned workspace: ${path_}`, async (t) => {
      let reads = 0;
      const f = fixture(t, {
        sleep: async () => {},
        readResponse: () => ({ status: "completed", turnId: "turn", text: "Final answer", assistantItems: [{ id: "item", text: "Final answer" }] }),
        dispatch({ operation, args, cwd }) {
          if (operation === "wait_threads") {
            if (path_ === "snapshot") throw Object.assign(new Error("Codex app tool request failed."), { code: "NATIVE_DISPATCH_FAILED" });
            return { polls: [{ thread: { id: "task", hostId: "local", status: "idle" }, latestTurn: { id: "turn", status: "completed" } }] };
          }
          if (operation === "read_thread") {
            reads += 1;
            return { thread: { id: args.threadId, hostId: "local", cwd: reads === 1 ? "/" : cwd, status: "idle" }, turns: [{ id: "turn", status: "completed" }] };
          }
        },
      });
      const result = await f.delivery.wait("task", { timeoutMs: 5000, previousTurnId: "old-turn", responseObservation: {
        threadId: "task", previousTurnId: "old-turn", expectedCwd: f.cwd, executorThreadId: "executor-thread", prompt: "request",
      } });
      assert.equal(result.status, "completed");
      assert.equal(result.text, "Final answer");
      assert.ok(reads >= 2);
    });
  }
});

for (const scenario of ["valid", "restart", "tampered", "unsigned", "assigning"]) {
  it(`authenticates native ownership recovery through the strict companion: ${scenario}`, async () => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'pr100-receipt-gate-')));
  const cwd = path.join(root, 'project'), policy = path.join(root, 'policy.json');
  const accounts = { claude: 'a'.repeat(64), codex: 'b'.repeat(64) }, executor = 'executor', victim = 'victim', created = 'legitimate-created';
  let count = 0, prepared, assigned = scenario !== "assigning";
  try {
    fs.mkdirSync(cwd); updateProjectPolicy(policy, p => editProjectGrant(p, 'allow-project', cwd));
    const env = { CODEX_BRIDGE_PROJECT_POLICY: policy, CODEX_BRIDGE_ALLOWED_ROOTS: '', CODEX_BRIDGE_THREAD_POLICY: 'owned' };
    const nativeResult = structuredContent => ({ success: true, structuredContent });
    const dispatchDesktop = async ({ operation, arguments: args }) => {
      if (operation === 'list_projects') return nativeResult({ projects: [{ projectId: 'p', projectKind: 'local', hostId: 'local', path: cwd }] });
      if (operation === 'read_thread') return nativeResult({ thread: { id: args.threadId, kind: 'codex', hostId: 'local',
        cwd: args.threadId === created && !assigned ? path.parse(cwd).root : cwd, projectId: 'p' }, turns: [] });
      if (operation === 'create_thread') { count++; return nativeResult({ threadId: created, hostId: 'local', firstTurn: { status: 'accepted' } }); }
      throw Error(operation);
    };
    let natives = new NativeCreationReceipts({ directory: path.join(root, 'native') });
    const receipts = new DesktopTaskReceipts({ directory: path.join(root, 'bridge') }), authorize = createNativeScopeAuthorizer({ dispatchDesktop, env });
    const relay = { requestDesktop: async (operation, args, options) => {
      const payload = { v: 2, operation, arguments: args, accountContext: accounts, ...(options.creationReceiptId ? { creationReceiptId: options.creationReceiptId } : {}) };
      const r = await handleRelayRequest(payload, { dispatchDesktop, resolveExecutor: () => ({ threadId: executor }), env, assertAccount: () => {}, authorize, creationReceipts: natives, strict: true });
      if (!r.ok) throw new NativeRelayError(r.error.message, r.error.code, { reachedCompanion: r.error.sent !== false });
      if (operation === 'create_thread') throw Object.assign(Error('lost ack'), { code: 'RELAY_TIMEOUT', reachedCompanion: true });
      return r;
    } };
    const security = new BridgeSecurityPolicy(env), delivery = new DesktopTaskDelivery({ relay, security, accountContext: () => accounts, receipts });
    const initial = await delivery.create({ cwd, prompt: 'original authentic prompt', onPrepared: d => { prepared = d; return randomUUID(); } });
    assert.equal(initial.deliveryStatus, "unconfirmed");
    assert.equal(initial.threadId, null);
    assert.equal(security.isThreadAuthorized(created, cwd), false);
    assigned = true;
    const c = prepared.creationObservation, file = natives.file(c.receiptId), row = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (scenario === 'tampered') row.result.threadId = victim;
    if (scenario === 'unsigned') delete row.signature;
    if (['tampered', 'unsigned'].includes(scenario)) fs.writeFileSync(file, JSON.stringify(row));
    let observer = delivery;
    if (scenario !== 'valid') {
      natives = new NativeCreationReceipts({ directory: natives.directory });
      observer = new DesktopTaskDelivery({ relay, security: new BridgeSecurityPolicy(env), accountContext: () => accounts, receipts: new DesktopTaskReceipts({ directory: receipts.directory }) });
    }
    if (["tampered", "unsigned"].includes(scenario)) {
      await assert.rejects(observer.resolveCreation(prepared), /signature/);
      assert.equal(observer.security.isThreadAuthorized(created, cwd), false);
    } else {
      const recovered = await observer.resolveCreation(prepared);
      assert.equal(recovered.threadId, created);
      assert.equal(observer.security.isThreadAuthorized(created, cwd), true);
    }
    assert.equal(observer.security.isThreadAuthorized(victim, cwd), false);
    assert.equal(count, 1);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
}

it("trims metadata inspection without dropping identity or latest-turn status", async (t) => {
  const f = fixture(t);
  const inspected = await f.delivery.inspect("task", f.cwd);
  assert.equal(inspected.thread.id, "task");
  assert.equal(inspected.latestTurnId, "turn");
  const read = f.calls.find((call) => call.operation === "read_thread");
  assert.deepEqual(read.args, { threadId: "task", hostId: "local", turnLimit: 1, includeOutputs: false, maxOutputCharsPerItem: 1 });
});

it("preserves oversize errors without misleading reconnect or resend advice", async (t) => {
  const overflow = Object.assign(new Error("Response exceeds size limit"), { code: "RESPONSE_TOO_LARGE", boundary: "native-pipe", bytes: 8388609, limit: 8388608, reachedCompanion: true });
  const f = fixture(t, { dispatch() { throw overflow; } });
  await assert.rejects(f.delivery.inspect("task", f.cwd), (error) => error === overflow);
  assert.equal(f.calls.length, 1);
});
