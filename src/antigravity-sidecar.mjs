#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { antigravityBridgeDirectory, serveAntigravityDesktop } from "./antigravity-ipc.mjs";
import { AntigravityDeliveries, MAX_QUEUED_TURNS, deliveryReplyPreview } from "./antigravity-deliveries.mjs";
import { antigravityDesktopDeliveryIdentity, createAntigravityDesktopConversation, isDeliverableAntigravityStatus, listAntigravityConversations, observeAntigravityDelivery, readAntigravityTranscript, runAgentApi, sanitizeAntigravityMetadata, validateAntigravityModel, validateAntigravityTitle } from "./antigravity-desktop.mjs";
import { exitForVersionRequest } from "./cli-version.mjs";
import { isMainModule } from "./install-paths.mjs";
import { homeDir } from "./platform.mjs";
import { readProcessAncestry } from "./claude-sender-context.mjs";
import { recheckCheckoutScope } from "./project-scope.mjs";
import { HUMAN_SENDER, humanDeliveryInput, humanReceipt, humanWorkspace } from "./antigravity-human.mjs";

const { version: SIDECAR_VERSION } = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8"));

function publicConversation({ workspacePaths, ...record }) {
  return record;
}

function assertSidecarProjectScope(request) {
  if (!request.projectScope) return;
  if (request.cwd !== request.projectScope.recipient?.path) {
    throw Object.assign(new Error("The Antigravity worktree does not match the selected checkout"), {
      code: "ANTIGRAVITY_PROJECT_SCOPE_INVALID",
      phase: "scope",
      deliveryState: "not_sent",
    });
  }
  try {
    recheckCheckoutScope(request.projectScope);
  } catch (cause) {
    throw Object.assign(new Error(cause?.message ?? "The Antigravity project scope changed before delivery", { cause }), {
      code: "ANTIGRAVITY_PROJECT_SCOPE_INVALID",
      phase: "scope",
      deliveryState: "not_sent",
    });
  }
}

function isPosixMissingProcess(error, platform) {
  return platform !== "win32" && error?.code === 1 && !error.killed && !error.signal
    && typeof error.stdout === "string" && error.stdout.trim() === ""
    && String(error.stderr ?? "").trim() === "";
}

function parentFailure(message, code, parentOutcome) {
  return Object.assign(new Error(message), { code, parentOutcome, deliveryState: "not_sent" });
}

function defaultProbeAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code !== "ESRCH" && error?.code !== "EPERM";
  }
}

export async function createAntigravityParentGuard({ parentPid = process.ppid, inspect = readProcessAncestry, platform = process.platform, maxInspectionFailures = 6, probeAlive } = {}) {
  if (!Number.isSafeInteger(parentPid) || parentPid <= 1 || parentPid > 0xffffffff) throw new Error("Antigravity sidecar parent is unavailable; relaunch it from the native app");
  const failureLimit = Number.isSafeInteger(maxInspectionFailures) && maxInspectionFailures >= 1 ? maxInspectionFailures : 6;
  const checkAlive = typeof probeAlive === "function" ? probeAlive : inspect === readProcessAncestry ? defaultProbeAlive : () => false;
  const parentStillExists = async () => {
    try { return Boolean(await checkAlive(parentPid)); }
    catch { return false; }
  };
  const read = async () => {
    const rows = await inspect({ parentPid, maxDepth: 1 });
    if (!Array.isArray(rows)) throw new Error("Invalid process ancestry response");
    const row = rows[0];
    return rows.length === 1 && row?.pid === parentPid && typeof row.processStart === "string" && row.processStart ? { pid: row.pid, processStart: row.processStart } : null;
  };
  let initial;
  try { initial = await read(); } catch {}
  if (!initial) throw new Error("Antigravity sidecar parent is unavailable; relaunch it from the native app");
  let lost = false;
  let exhausted = false;
  let consecutiveFailures = 0;
  let pending;
  const recordFailure = () => {
    consecutiveFailures += 1;
    if (consecutiveFailures >= failureLimit) {
      exhausted = true;
      return "exhausted";
    }
    return "failed";
  };
  return async () => {
    if (lost) throw parentFailure("Antigravity sidecar parent exited or changed; relaunch it from the native app", "ANTIGRAVITY_PARENT_LOST", "lost");
    if (exhausted) throw parentFailure("Antigravity sidecar parent could not be verified after repeated inspection failures", "ANTIGRAVITY_PARENT_INSPECTION_EXHAUSTED", "exhausted");
    pending ??= (async () => {
      try {
        const current = await read();
        if (!current) {
          if (!await parentStillExists()) {
            lost = true;
            return "lost";
          }
          return recordFailure();
        }
        if (current.pid !== initial.pid || current.processStart !== initial.processStart) {
          lost = true;
          return "lost";
        }
        consecutiveFailures = 0;
        return "alive";
      } catch (error) {
        if (isPosixMissingProcess(error, platform) && !await parentStillExists()) {
          lost = true;
          return "lost";
        }
        return recordFailure();
      }
    })();
    let outcome;
    try { outcome = await pending; }
    finally { pending = undefined; }
    if (outcome === "alive") return;
    if (outcome === "lost") throw parentFailure("Antigravity sidecar parent exited or changed; relaunch it from the native app", "ANTIGRAVITY_PARENT_LOST", "lost");
    if (outcome === "exhausted") throw parentFailure("Antigravity sidecar parent could not be verified after repeated inspection failures", "ANTIGRAVITY_PARENT_INSPECTION_EXHAUSTED", "exhausted");
    throw parentFailure("Antigravity sidecar parent inspection failed temporarily; this request was not processed", "ANTIGRAVITY_PARENT_UNVERIFIED", "failed");
  };
}

export async function startAntigravitySidecar({ directory = antigravityBridgeDirectory(), env = process.env, createParentGuard = createAntigravityParentGuard, serve = serveAntigravityDesktop, parentCheckIntervalMs = 5000, onParentLost = () => {}, onInspectionFailure = () => {}, list = listAntigravityConversations, runNative = runAgentApi, createNative = createAntigravityDesktopConversation, observeDelivery = observeAntigravityDelivery, readTranscript = readAntigravityTranscript } = {}) {
  if (!env.ANTIGRAVITY_AGENTAPI_EXE || !env.ANTIGRAVITY_LS_ADDRESS) throw new Error("Antigravity must launch this sidecar. Do not run it as a replacement app server.");
  const assertParent = await createParentGuard();
  const instanceId = randomUUID();
  const deliveries = new AntigravityDeliveries(path.join(directory, "desktop-deliveries"));
  let sidecar;
  let timer;
  let closing;
  let closed = false;
  let terminated = false;
  const close = () => {
    closed = true;
    clearTimeout(timer);
    return closing ??= Promise.resolve().then(() => sidecar?.close());
  };
  const checkParent = async () => {
    try { await assertParent(); }
    catch (error) {
      const outcome = error?.parentOutcome ?? "lost";
      if (outcome === "lost" && !terminated) {
        terminated = true;
        void close().then(onParentLost);
      } else if (outcome === "exhausted" && !terminated) {
        terminated = true;
        void close().then(() => onInspectionFailure(error));
      }
      throw error;
    }
  };
  const prepareTurn = async (beginTurn, conversationId) => {
    const recheck = await beginTurn(conversationId);
    const verify = async () => {
      await checkParent();
      if (closed) throw Object.assign(new Error("The Antigravity sidecar is closing"), { code: "ANTIGRAVITY_SIDECAR_CLOSED", deliveryState: "not_sent" });
      recheck();
    };
    await verify();
    return verify;
  };
  sidecar = await serve(async (request) => {
    await checkParent();
    if (!request || typeof request !== "object") throw new Error("Invalid sidecar request");
    if (request.instanceId !== undefined && request.instanceId !== instanceId) throw Object.assign(new Error("The selected Antigravity sidecar changed"), { deliveryState: "not_sent" });
    if (request.operation === "fleet-status") return { instanceId };
    if (request.operation === "status") return { available: true, version: SIDECAR_VERSION, transport: "native-agentapi", permissionPolicy: "native-unchanged", humanDispatchVersion: 2, midTurnDelivery: true, maxQueuedTurns: MAX_QUEUED_TURNS, createsConversations: true, modelSelectionSupported: true };
    if (["human-inspect", "human-send", "human-receipt"].includes(request.operation)) {
      const operation = request.operation.slice("human-".length);
      const target = humanDeliveryInput(request, operation);
      if (operation === "receipt") return humanReceipt(await deliveries.readStable(target.requestId, checkParent), target);
      const inspect = async () => {
        await checkParent();
        const records = (await list({ surface: "desktop", conversationId: target.conversationId })).filter((record) => record.conversationId === target.conversationId);
        if (records.length !== 1 || records[0].surface !== "desktop" || humanWorkspace(records[0].cwd) !== target.cwd) throw Object.assign(new Error("Exact Antigravity conversation and workspace are unavailable"), { code: "ANTIGRAVITY_RECIPIENT_MISSING", deliveryState: "not_sent" });
        const record = records[0];
        if (!isDeliverableAntigravityStatus(record.status)) throw Object.assign(new Error("Antigravity conversation state cannot be verified; no message was sent"), { code: "ANTIGRAVITY_RECIPIENT_STATE_UNKNOWN", deliveryState: "not_sent" });
        const metadata = sanitizeAntigravityMetadata(await runNative({ command: "metadata", conversationId: target.conversationId, env }), target.conversationId, record);
        await checkParent();
        return publicConversation({ ...record, ...metadata, available: true });
      };
      if (operation === "inspect") return inspect();
      return deliveries.dispatch({ ...target, surface: "desktop", sender: HUMAN_SENDER }, async ({ beginTurn }) => {
        const verify = await prepareTurn(beginTurn, target.conversationId);
        await inspect();
        return runNative({ command: "send", conversationId: target.conversationId, expectedCwd: target.cwd, prompt: target.prompt, env, beforeDispatch: verify });
      }, {}, { recheckReceipt: checkParent });
    }
    if (request.operation === "list") {
      const records = await list({ surface: "desktop" });
      return records.map(publicConversation);
    }
    if (request.operation === "read") {
      const { conversationId, includeMessages, limit } = request;
      const records = await list({ surface: "desktop", conversationId });
      const matches = records.filter(item => item.conversationId === conversationId && item.surface === "desktop");
      if (matches.length !== 1) throw new Error("Exact Antigravity Desktop conversation not found");
      const [record] = matches;
      const native = sanitizeAntigravityMetadata(await runNative({ command: "metadata", conversationId, env }), conversationId, record);
      await checkParent();
      if (!includeMessages) return { ...record, ...native };
      const transcript = await readTranscript({ home: homeDir(env), conversationId, limit });
      await checkParent();
      return { ...record, ...native, ...(transcript.available ? { lastStepIndex: transcript.lastStepIndex, messages: transcript.messages, ...(transcript.truncated ? { truncated: true } : {}) } : { transcriptUnavailable: transcript.code, messages: [] }) };
    }
    if (request.operation === "receipt") return deliveries.refresh(request.requestId, observeDelivery, checkParent);
    if (request.operation === "list-receipts") {
      return deliveries.list({
        limit: request.limit ?? 50,
        project: ({ nativeObservation: _obs, replyObservation: _replyObs, result, reply, response, ...summary }) => {
          const preview = deliveryReplyPreview(result?.reply, 256) ?? deliveryReplyPreview(result?.response, 256);
          return {
            ...summary,
            ...(reply !== undefined ? { reply: deliveryReplyPreview(reply, 256) } : {}),
            ...(response !== undefined ? { response: deliveryReplyPreview(response, 256) } : {}),
            ...(preview !== undefined ? { result: { status: result.status, completed: result.completed, reply: preview, response: preview } } : {}),
          };
        },
        filter: (record) => {
          if (request.status && request.status !== "all" && record.status !== request.status) return false;
          if (request.sender) {
            if (record.sender?.provider !== request.sender.provider || record.sender?.id !== request.sender.id) return false;
            if (Object.hasOwn(record.sender, "accountFingerprint") && record.sender.accountFingerprint !== request.sender.accountFingerprint) return false;
          }
          return true;
        },
      });
    }
    if (request.operation === "create") {
      if (typeof request.prompt !== "string" || !request.prompt.trim() || request.prompt.length > 30000 || request.prompt.includes("\0")
        || typeof request.cwd !== "string" || !path.isAbsolute(request.cwd) || !request.sender || !["codex", "claude", "antigravity"].includes(request.sender.provider)
        || typeof request.sender.id !== "string" || !request.sender.id) throw new Error("Invalid Antigravity creation request");
      const model = validateAntigravityModel(request.model);
      const title = validateAntigravityTitle(request.title);
      return deliveries.dispatch({
        requestId: request.requestId,
        ...antigravityDesktopDeliveryIdentity({
          operation: "create",
          cwd: request.cwd,
          sender: request.sender,
          prompt: request.prompt,
          model,
          title,
        }),
      }, async () => {
        await checkParent();
        return createNative({
          expectedCwd: request.cwd,
          cwd: request.cwd,
          prompt: request.prompt,
          ...(model !== undefined ? { model } : {}),
          ...(title !== undefined ? { title } : {}),
          home: homeDir(env),
          env,
          list,
          readMetadata: (conversationId) => runNative({ command: "metadata", conversationId, env }),
          beforeDispatch: (observation) => {
            if (request.expectedProjectId !== undefined && observation?.projectId !== request.expectedProjectId) {
              throw Object.assign(new Error("The selected Antigravity project changed"), { deliveryState: "not_sent" });
            }
            assertSidecarProjectScope(request);
            return deliveries.captureObservation(request.requestId, observation);
          },
        });
      }, { operation: "create" }, { recheckReceipt: checkParent });
    }
    if (request.operation !== "send" || typeof request.prompt !== "string" || !request.prompt.trim() || request.prompt.length > 30000 || request.prompt.includes("\0")
      || typeof request.cwd !== "string" || !path.isAbsolute(request.cwd) || !request.sender || !["codex", "claude", "antigravity"].includes(request.sender.provider)
      || typeof request.sender.id !== "string" || !request.sender.id) throw new Error("Invalid Antigravity delivery request");
    if (request.model !== undefined) throw Object.assign(new Error("Antigravity accepts a model on an existing conversation only for messages sent as the user; nothing was sent"), { code: "ANTIGRAVITY_MODEL_SELECTION_UNSUPPORTED", deliveryState: "not_sent" });
    const title = validateAntigravityTitle(request.title);
    return deliveries.dispatch({
      requestId: request.requestId,
      ...antigravityDesktopDeliveryIdentity({
        operation: "send",
        conversationId: request.conversationId,
        cwd: request.cwd,
        sender: request.sender,
        prompt: request.prompt,
        title,
      }),
    }, async ({ beginTurn }) => {
      const verify = await prepareTurn(beginTurn, request.conversationId);
      return runNative({ command: "send", conversationId: request.conversationId, expectedCwd: request.cwd, prompt: request.prompt, ...(title !== undefined ? { title } : {}), env,
        beforeDispatch: async (observation) => {
          await verify();
          if (request.expectedProjectId !== undefined && observation?.projectId !== request.expectedProjectId) throw Object.assign(new Error("The selected Antigravity project changed"), { deliveryState: "not_sent" });
          assertSidecarProjectScope(request);
          return deliveries.captureObservation(request.requestId, observation);
        } });
    }, {}, { recheckReceipt: checkParent });
  }, { directory });
  try { await checkParent(); } catch (error) { if (error?.parentOutcome !== "failed") { await close(); throw error; } }
  const schedule = () => {
    if (closed) return;
    timer = setTimeout(async () => {
      try { await checkParent(); } catch {}
      if (!closed) schedule();
    }, parentCheckIntervalMs);
    timer.unref();
  };
  schedule();
  return { ...sidecar, close };
}

if (isMainModule(process.argv[1], import.meta.url)) {
  exitForVersionRequest(import.meta.url);
  const sidecar = await startAntigravitySidecar({ onParentLost: () => process.exit(0), onInspectionFailure: () => process.exit(1) });
  for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => { void sidecar.close().then(() => process.exit(0)); });
}
