#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { resolveAntigravitySenderContext } from "./antigravity-sender-context.mjs";
import { createAntigravityOutboundTargets } from "./antigravity-outbound-targets.mjs";
import { AntigravityDeliveries, antigravityDeliveryError, deliveryReplyPreview, matchesCodexReceiptAccount } from "./antigravity-deliveries.mjs";
import { antigravityBridgeDirectory } from "./antigravity-ipc.mjs";
import { createHardenedRootPolicy } from "./hardened-root-policy.mjs";
import { captureCheckoutScope } from "./project-scope.mjs";
import { stopProcessInspectors } from "./claude-sender-context.mjs";
import { exitForVersionRequest } from "./cli-version.mjs";
import { isMainModule } from "./install-paths.mjs";
import { BACKGROUND_WORKER_GUIDANCE, registerBackgroundTools } from "./background-relay-mcp.mjs";
import { WORK_ROUTER_GUIDANCE, registerWorkRouterTools } from "./work-router-tools.mjs";
import { fleetSender, registerFleetSessionTools } from "./fleet-session-tools.mjs";
import { assertAccountIdentity, readBridgeAccounts, sameAccountIdentity } from "./bridge-account-context.mjs";
import { codexAccountName } from "./native-relay.mjs";
import { bridgeDiagnostic, withBridgeDiagnostic, preflightFailure } from "./recipient-preflight.mjs";
import { createReloadControl, exitWhenClientCloses } from "./reload-control.mjs";

const { version } = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const result = (value) => ({ content: [{ type: "text", text: JSON.stringify(value, null, 2) }], ...(value && typeof value === "object" && !Array.isArray(value) ? { structuredContent: value } : {}) });
const desktopTargets = ["codex-desktop", "claude-desktop"];
const creatableTargets = ["codex-desktop"];
const targetSchema = { target: z.enum(["codex", "claude", ...desktopTargets]).transform((target) => target.replace(/-desktop$/, "")) };
const listTargetSchema = {
  target: z.enum(["all", "codex", "claude", ...desktopTargets]).transform((target) => target.replace(/-desktop$/, "")).optional(),
  searchTerm: z.string().max(200).optional(),
  status: z.enum(["all", "ready", "idle", "busy", "dormant"]).optional(),
  limit: z.number().int().min(1).max(100).optional(),
};
const taskSchema = { ...targetSchema, conversationId: z.string().uuid(), taskId: z.string().min(1).max(256).optional() };
const waitSecSchema = z.number().int().min(0).max(60).optional();
const requestIdSchema = z.string().uuid().transform((value) => value.toLowerCase());
const outboundPromptSchema = z.string().min(1).max(30000).describe("Prompt to send (maximum 30000 characters and 65536 UTF-8 bytes).");
const createSchema = {
  target: z.enum(["codex", "claude", ...desktopTargets]).transform((target) => target.replace(/-desktop$/, "")).optional().describe("Destination app. Defaults to codex. Claude sessions cannot be created; use send_to_agent_task for one that is already open."),
  requestId: requestIdSchema,
  cwd: z.string().min(1),
  prompt: outboundPromptSchema,
  name: z.string().min(1).max(200).optional().describe("Title of the new Codex task."),
  prepareProject: z.boolean().optional().describe("Defaults to true: open and trust the project in the destination app when needed."),
  waitSec: waitSecSchema,
};
const readDeliverySchema = { requestId: requestIdSchema, waitSec: waitSecSchema };
const TERMINAL_OUTBOUND = new Set(["reply_received", "completed", "failed", "refused", "held", "denied", "expired", "dropped", "interrupted"]);
const CLAUDE_TERMINAL_FAILURES = new Set(["refused", "denied", "expired", "dropped", "send_failed", "interrupted"]);

function receiptFailure(error) {
  const reason = error?.diagnostic?.reason ?? error?.preflight?.reason ?? error?.message ?? String(error);
  return Object.assign(new Error(reason, { cause: error }), { code: error?.diagnostic?.code ?? error?.code, phase: "receipt", deliveryState: "unknown" });
}

function outboundDeliverySummary(record) {
  const { requestId, surface, conversationId, operation, status, account, accountFingerprint, createdAt, finishedAt, reason } = record;
  return {
    requestId, surface, conversationId, operation, status, account, accountFingerprint, createdAt, finishedAt, reason,
    result: { accountContext: record.result?.accountContext },
    claudeIdentity: claudeReceiptIdentity(record),
    preview: deliveryReplyPreview(record.reply) ?? deliveryReplyPreview(record.result?.reply),
  };
}

function claudeReceiptIdentity(record) {
  if (record?.surface !== "claude") return null;
  const native = record.result?.accountContext?.claude;
  const bound = record.accountFingerprint;
  if (bound === undefined && !record.result?.accountContext && !record.result?.msgId
      && [record.reply, record.response, record.result?.reply, record.result?.response, record.nativeReceipt?.reply].every((value) => value === undefined)) return null;
  return { claude: bound !== undefined && native !== undefined && bound !== native ? null : bound ?? native };
}

export function createAntigravityOutboundBridge({ resolveSender = resolveAntigravitySenderContext, deliveries = new AntigravityDeliveries(path.join(antigravityBridgeDirectory(), "outbound-deliveries")), targets = createAntigravityOutboundTargets({ observationDirectory: path.join(path.dirname(deliveries.directory), "codex-observations") }), rootPolicy = createHardenedRootPolicy(), readAccounts = readBridgeAccounts, env = process.env, channel } = {}) {
  const verifyClaudeReceipt = (record) => {
    const expected = claudeReceiptIdentity(record);
    if (expected) assertAccountIdentity(expected, readAccounts({ env }));
  };
  const codexBinding = (accounts = readAccounts({ env })) => {
    const codex = accounts?.codex;
    const accountFingerprint = codex?.status === "verified" && typeof codex.fingerprint === "string" && codex.fingerprint ? codex.fingerprint : undefined;
    return { account: codexAccountName(env) ?? "default", ...(accountFingerprint ? { accountFingerprint } : {}) };
  };
  const reload = createReloadControl({
    entry: "antigravity-outbound-bridge.mjs", env, channel,
    inspect: () => deliveries.active.size ? "Antigravity outbound deliveries are still active" : targets.reloadReason?.() ?? null,
    quiesce: () => targets.quiesce(),
    exportState: () => ({ directory: deliveries.directory, targets: targets.exportReloadState() }),
    restore: (state) => {
      if (typeof state.directory !== "string" || path.relative(state.directory, deliveries.directory)) throw new Error("Antigravity durable receipt directory changed during reload");
      targets.restoreReloadState(state.targets);
    },
    activate: () => targets.activate(),
  });
  const server = new McpServer({ name: "agent-bridge", version }, { instructions: WORK_ROUTER_GUIDANCE + "Send user-authorized work FROM the current Antigravity Desktop or Antigravity CLI conversation to an existing or newly created Codex Desktop task, or to an already-open Claude Desktop Code session, in the same project. Use list_agent_tasks first (omit target to see all providers) to verify title, readiness, and identity, then send_to_agent_task with a fresh requestId (pass waitSec e.g. 30-60 to wait for acceptance and reply in one call), or create_agent_task for independent new Codex Desktop work. Claude sessions cannot be created: ask the user to open one when none is open. Keep requestId after uncertainty and read_agent_delivery; never automatically resend. Native permissions and sender identity are verified on every call. Do not launch a CLI substitute for a native task, impersonate Codex/Claude, or change permissions to overcome a rejection. Native acceptance is not task completion; read_agent_delivery observes correlated replies for both Codex and Claude, and read_agent_task inspects task history. Never use Computer Use, open an old chat, or create an empty, new, or error chat to load or recover a relay. Report the structured diagnostic when a native relay or session is unavailable. Agent-authored handoffs must be in English and name Antigravity as the author. " + BACKGROUND_WORKER_GUIDANCE });

  registerBackgroundTools((name, config, handler) => server.registerTool(name, config, async (args, extra) => {
    try { return await reload.run(() => handler(args, extra)); }
    catch (error) {
      return withBridgeDiagnostic({ isError: true, content: [] }, error, { component: "agent-bridge", operation: name, requestId: args.requestId, readOnly: config.annotations?.readOnlyHint === true });
    }
  }), { env });

  function exactScope(expected, actual) {
    try {
      if (typeof expected !== "string" || typeof actual !== "string" || !path.isAbsolute(expected) || !path.isAbsolute(actual)) throw new Error("An absolute project directory is required");
      const canonical = fs.realpathSync.native(expected);
      if (path.relative(canonical, fs.realpathSync.native(actual))) throw new Error("Destination must match the verified Antigravity sender's project");
      rootPolicy.assert(canonical, "Antigravity sender project");
      return canonical;
    } catch (error) {
      error.code = "ANTIGRAVITY_PROJECT_SCOPE_INVALID";
      error.phase ??= "scope";
      error.deliveryState = "not_sent";
      throw error;
    }
  }

  function projectScope(expected, actual) {
    try {
      const scope = captureCheckoutScope(expected, actual);
      rootPolicy.assert(scope.sender.path, "Antigravity sender project");
      rootPolicy.assert(scope.recipient.path, "Antigravity destination project");
      return scope.recipient.path;
    } catch (cause) {
      const error = new Error(cause?.message ?? "Destination must match the verified Antigravity sender's project", { cause });
      error.code = "ANTIGRAVITY_PROJECT_SCOPE_INVALID";
      error.phase = "scope";
      error.deliveryState = "not_sent";
      throw error;
    }
  }

  function projectDirectoryMatcher(senderCwd) {
    const cache = new Map();
    return (candidateCwd) => {
      if (typeof candidateCwd !== "string" || !candidateCwd) return false;
      if (cache.has(candidateCwd)) return cache.get(candidateCwd);
      let ok = false;
      try { projectScope(senderCwd, candidateCwd); ok = true; }
      catch {}
      cache.set(candidateCwd, ok);
      return ok;
    };
  }

  async function sender(extra) {
    let identity;
    try {
      identity = await resolveSender(extra?._meta);
      if (identity.status !== "verified" || identity.provider !== "antigravity" || !identity.id || !["bypass", "prompting"].includes(identity.mode)) throw new Error(identity.reason ?? "Antigravity sender is not verified");
    } catch (error) {
      error.code ??= "ANTIGRAVITY_SENDER_UNVERIFIED";
      error.phase ??= "sender";
      error.deliveryState = "not_sent";
      throw error;
    }
    exactScope(identity.cwd, identity.cwd);
    return identity;
  }

  function recheck(identity, extra, binding) {
    return async () => {
      const current = await sender(extra);
      if (JSON.stringify(current) !== JSON.stringify(identity)) throw preflightFailure("ANTIGRAVITY_SENDER_CHANGED", "Antigravity sender identity or permissions changed before delivery");
      if (binding?.accountFingerprint) assertAccountIdentity({ codex: binding.accountFingerprint }, readAccounts({ env }));
    };
  }

  registerFleetSessionTools((name, config, handler) => server.registerTool(name, config, (args, extra) =>
    reload.run(() => handler(args, extra))), { identify: async extra => fleetSender("antigravity", await sender(extra)) });

  registerWorkRouterTools((name, config, handler) => server.registerTool(name, config, (args, extra) =>
    reload.run(() => handler(args, extra))), { caller: "antigravity" });

  function register(name, description, inputSchema, readOnly, handler) {
    server.registerTool(name, { description, inputSchema, annotations: { readOnlyHint: readOnly, destructiveHint: !readOnly, idempotentHint: true, openWorldHint: !readOnly } }, async (args, extra) => {
      const options = { component: "agent-bridge", operation: name, requestId: args.requestId, conversationId: args.conversationId, readOnly };
      try {
        const value = await reload.run(() => handler(args, extra));
        const failure = antigravityDeliveryError(value);
        if (failure) return withBridgeDiagnostic({ ...result(value), isError: true }, failure, { ...options, readOnly: false, msgId: value.result?.msgId });
        if (CLAUDE_TERMINAL_FAILURES.has(value?.status) || value?.nativeReceipt?.reasonCode === "CLAUDE_RECIPIENT_API_ERROR") {
          const reason = value.reason ?? value.nativeReceipt?.reason ?? `Recipient delivery ended with status ${value.status}`;
          const code = value.diagnostic?.code ?? value.nativeReceipt?.reasonCode ?? `CLAUDE_${String(value.status).toUpperCase()}`;
          const deliveryState = value.diagnostic?.deliveryState ?? (value.nativeReceipt?.status === "send_failed" ? "not_sent" : "unknown");
          return withBridgeDiagnostic({ ...result(value), isError: true }, value.diagnostic ? { diagnostic: value.diagnostic } : Object.assign(new Error(reason), { code, deliveryState }), { ...options, readOnly: false, msgId: value.result?.msgId });
        }
        if (value?.diagnostic && (value.nativeReceipt === null || value.sender?.status !== "verified")) return withBridgeDiagnostic({ ...result(value), isError: true }, { diagnostic: value.diagnostic }, options);
        return result(value);
      } catch (error) {
        const diagnostic = bridgeDiagnostic(error, options);
        return withBridgeDiagnostic({ ...result({ error: diagnostic.reason, code: diagnostic.code, deliveryState: error.deliveryState ?? diagnostic.deliveryState }), isError: true }, { diagnostic }, options);
      }
    });
  }

  async function resolveAutoDestination(target, cwd, identity, extra, taskId) {
    const rows = await targets.list({ target, sender: identity, beforeSend: recheck(identity, extra) });
    if (rows?.partial === true) {
      throw preflightFailure("ANTIGRAVITY_RECIPIENT_UNVERIFIED", `The ${target} task list is incomplete, so a single destination cannot be proven: ${rows.unavailable.map((item) => `${item.source} (${item.code}): ${item.reason}`).join("; ")}. Pass an exact conversationId.`);
    }
    const listRows = Array.isArray(rows) ? rows : Array.isArray(rows?.items) ? rows.items : [];
    const scoped = listRows.filter((row) => {
      if (row?.target && row.target !== target) return false;
      if (taskId !== undefined && row?.taskId !== taskId) return false;
      if (!row?.cwd) return false;
      try { exactScope(cwd, row.cwd); return true; }
      catch { return false; }
    });
    const eligible = scoped.filter((row) => row.compatible !== false && !["waiting", "dormant"].includes(row.status));
    const idle = eligible.filter((row) => row.ready === true && (row.state === "idle" || row.state === undefined));
    const candidates = idle.length ? idle : eligible.filter((row) => row.state === "running" && row.compatible === true);
    if (!candidates.length) {
      throw preflightFailure("ANTIGRAVITY_RECIPIENT_MISSING", scoped.length
        ? `No compatible idle or running ${target} task is available in this project.`
        : `No ${target} task exists in this project.`);
    }
    if (candidates.length > 1) {
      throw preflightFailure("ANTIGRAVITY_RECIPIENT_AMBIGUOUS", `Multiple ${idle.length ? "idle" : "running"} ${target} tasks match this project (${candidates.map((item) => item.conversationId ?? item.threadId ?? item.sessionId).join(", ")}). Pass an exact conversationId.`);
    }
    const chosen = candidates[0];
    return { conversationId: chosen.conversationId ?? chosen.threadId ?? chosen.sessionId, taskId: chosen.taskId };
  }

  async function readOnce(requestId, identity, extra, { verifySender = false } = {}) {
    let senderVerified = false;
    const check = async () => {
      await recheck(identity, extra)();
      senderVerified = true;
    };
    const ensureVerified = async (value) => {
      if (verifySender && !senderVerified) await check();
      return value;
    };
    const record = await deliveries.readStable(requestId, check);
    if (!record || record.sender?.provider !== "antigravity" || record.sender.id !== identity.id) throw preflightFailure("ANTIGRAVITY_RECEIPT_OWNER_MISMATCH", "Delivery does not belong to this Antigravity conversation");
    const senderOwnedLocalState = (record.status === "failed" && record.diagnostic?.deliveryState === "not_sent")
      || (record.status === "pending" && deliveries.active.has(requestId));
    if (!senderOwnedLocalState) {
      projectScope(identity.cwd, record.cwd);
      if (typeof record.result?.cwd === "string") projectScope(identity.cwd, record.result.cwd);
    }
    if (record.surface === "codex") {
      const recoverable = record.status === "unknown" && !record.accountFingerprint && !record.result?.accountContext?.codex;
      if (!senderOwnedLocalState && !recoverable && !matchesCodexReceiptAccount(record, codexBinding())) {
        throw preflightFailure("ANTIGRAVITY_RECEIPT_OWNER_MISMATCH", "The original Codex account for this receipt cannot be verified");
      }
    } else verifyClaudeReceipt(record);
    if (TERMINAL_OUTBOUND.has(record.status)) return ensureVerified(record);
    const targetCwd = typeof record.result?.cwd === "string" ? record.result.cwd : record.cwd;
    if (record.surface === "claude" && record.result?.msgId) {
      try {
        const nativeReceipt = await targets.read({ target: "claude", msgId: record.result.msgId, sessionId: record.conversationId, cwd: targetCwd, sender: identity, beforeSend: check });
        if (nativeReceipt?.status === "reply_received" && typeof nativeReceipt.reply === "string") {
          const updated = await deliveries.refresh(requestId, () => ({
            ...record,
            status: "reply_received",
            reply: nativeReceipt.reply,
            response: nativeReceipt.reply,
            result: { ...record.result, status: "reply_received", completed: true, response: nativeReceipt.reply, reply: nativeReceipt.reply, ...(nativeReceipt.replyAbsorbed ? { replyAbsorbed: true } : {}) },
          }));
          return ensureVerified({ ...updated, nativeReceipt });
        }
        if (CLAUDE_TERMINAL_FAILURES.has(nativeReceipt?.status) || nativeReceipt?.reasonCode === "CLAUDE_RECIPIENT_API_ERROR") {
          const mappedStatus = nativeReceipt.status === "send_failed" ? "failed" : CLAUDE_TERMINAL_FAILURES.has(nativeReceipt.status) ? nativeReceipt.status : "failed";
          const code = nativeReceipt.reasonCode ?? `CLAUDE_${String(nativeReceipt.status).toUpperCase()}`;
          const reason = nativeReceipt.reason ?? `Claude delivery ended with status ${mappedStatus}`;
          const deliveryState = nativeReceipt.status === "send_failed" ? "not_sent" : "unknown";
          const diagnostic = bridgeDiagnostic(Object.assign(new Error(reason), { code, deliveryState }), { component: "agent-bridge", operation: record.operation ?? "send_to_agent_task", requestId, conversationId: record.conversationId, msgId: record.result.msgId });
          const updated = await deliveries.refresh(requestId, () => ({
            ...record,
            status: mappedStatus,
            reason: diagnostic.reason,
            diagnostic,
            result: { ...record.result, status: mappedStatus, completed: false, ...(nativeReceipt.reasonCode ? { reasonCode: nativeReceipt.reasonCode } : {}) },
          }));
          return ensureVerified({ ...updated, nativeReceipt });
        }
        return ensureVerified({ ...record, nativeReceipt });
      } catch (error) {
        if (error.code !== "ANTIGRAVITY_NATIVE_RECEIPT_UNAVAILABLE") throw error;
        await check();
        const diagnostic = bridgeDiagnostic(error, { component: "agent-bridge", operation: "read_agent_delivery", phase: "receipt", readOnly: true, requestId, msgId: record.result.msgId, conversationId: record.conversationId });
        return { ...record, nativeReceipt: null, recovery: "The original native receipt is unavailable. Report the diagnostic before further action; do not resend or open a chat to load the relay.", receiptError: diagnostic.reason, diagnostic: record.diagnostic ?? diagnostic, receiptDiagnostic: diagnostic };
      }
    }
    if (record.surface === "codex" && (record.status === "unknown" || record.status === "accepted" && record.result?.codexTracked === true)) {
      let observed;
      try {
        observed = await targets.read({ target: "codex", threadId: record.conversationId, requestId, cwd: targetCwd, sender: identity, beforeSend: check });
      } catch (error) {
        if (record.status !== "unknown" && error.code !== "ANTIGRAVITY_NATIVE_RECEIPT_UNAVAILABLE") throw error;
        await check();
        const diagnostic = bridgeDiagnostic(error, { component: "agent-bridge", operation: "read_agent_delivery", phase: "receipt", readOnly: true, requestId, conversationId: record.conversationId });
        if (record.status === "unknown") {
          return { ...record, replyObservation: { status: "unavailable", code: diagnostic.code, reason: diagnostic.reason } };
        }
        return { ...record, nativeReceipt: null, replyObservation: { status: "unavailable", code: diagnostic.code, reason: diagnostic.reason }, recovery: "The original native receipt is unavailable. Report the diagnostic before further action; do not resend or open a chat to load the relay.", receiptError: diagnostic.reason, diagnostic: record.diagnostic ?? diagnostic, receiptDiagnostic: diagnostic };
      }
      if (observed?.status === "reply_received" || observed?.status === "completed") {
        return ensureVerified(await deliveries.refresh(requestId, () => ({
          ...record,
          status: observed.status,
          ...(observed.status === "reply_received" ? { reply: observed.reply, response: observed.response } : {}),
          result: { ...record.result, ...observed, completed: true },
        })));
      }
      if (observed?.status === "failed") {
        const code = observed.replyObservation?.code ?? "CODEX_TURN_FAILED";
        const reason = observed.reason ?? "The Codex turn did not complete successfully";
        const diagnostic = bridgeDiagnostic(Object.assign(new Error(reason), { code, deliveryState: "unknown" }), { component: "agent-bridge", operation: record.operation ?? "send_to_agent_task", requestId, conversationId: record.conversationId });
        return ensureVerified(await deliveries.refresh(requestId, () => ({
          ...record,
          status: "failed",
          reason: diagnostic.reason,
          diagnostic,
          result: { ...record.result, ...observed, completed: false },
        })));
      }
      return ensureVerified({
        ...record,
        ...(observed?.replyObservation ? { replyObservation: observed.replyObservation } : {}),
        ...(observed?.threadStatus ? { threadStatus: observed.threadStatus } : {}),
        ...(observed?.latestTurnId ? { latestTurnId: observed.latestTurnId } : {}),
      });
    }
    return ensureVerified(record);
  }

  function settledOutbound(record) {
    if (!record) return true;
    if (TERMINAL_OUTBOUND.has(record.status)) return true;
    if (record.nativeReceipt === null) return true;
    if (record.status === "unknown" && record.replyObservation?.status !== "pending" && !record.result?.msgId) return true;
    if (record.surface === "codex" && record.status === "accepted" && record.result?.codexTracked !== true) return true;
    if (record.replyObservation?.status === "unavailable") return true;
    return false;
  }

  async function waitForOutbound(...args) {
    try {
      const record = await observeOutbound(...args);
      verifyClaudeReceipt(record);
      return record;
    }
    catch (error) { throw receiptFailure(error); }
  }

  async function observeOutbound(initial, requestId, identity, waitSec, extra) {
    let current = initial;
    const timeout = (waitSec ?? 0) * 1000;
    if (!timeout) return current;
    const deadline = Date.now() + timeout;
    if (current.status !== "pending") {
      current = await readOnce(requestId, identity, extra);
    }
    while (!settledOutbound(current) && Date.now() < deadline && !extra?.signal?.aborted) {
      const stepMs = current?.status === "pending" ? 25 : 400;
      try {
        await delay(Math.min(stepMs, Math.max(10, deadline - Date.now())), undefined, { signal: extra?.signal });
      } catch (error) {
        if (extra?.signal?.aborted || error?.name === "AbortError" || error?.code === "ABORT_ERR") break;
        throw error;
      }
      current = await readOnce(requestId, identity, extra, { verifySender: true });
    }
    return current;
  }

  register("agent_bridge_status", "Check this Antigravity caller's native identity and outbound bridge capabilities without sending work. Pass checkReadiness: true to probe live Codex/Claude availability and account status.", { checkReadiness: z.boolean().optional() }, true, async ({ checkReadiness } = {}, extra) => {
    const identity = await resolveSender(extra?._meta);
    const metadataFields = Object.fromEntries(Object.entries(extra?._meta ?? {}).filter(([key]) => key.startsWith("antigravity.google/")).map(([key, value]) => [key, Array.isArray(value) ? "array" : typeof value]));
    const diagnostic = identity.status === "verified" ? null : bridgeDiagnostic(Object.assign(new Error(identity.reason ?? "Antigravity sender is not verified"), { code: "ANTIGRAVITY_SENDER_UNVERIFIED", phase: "sender" }), { component: "agent-bridge", operation: "agent_bridge_status", readOnly: true });
    let readiness;
    if (checkReadiness && identity.status === "verified" && typeof targets.readiness === "function") {
      try {
        exactScope(identity.cwd, identity.cwd);
        readiness = await targets.readiness({ sender: identity, beforeSend: recheck(identity, extra) });
      } catch (error) {
        const readinessDiagnostic = bridgeDiagnostic(error, { component: "agent-bridge", operation: "agent_bridge_status", readOnly: true });
        readiness = { available: false, code: readinessDiagnostic.code, reason: readinessDiagnostic.reason, error: readinessDiagnostic.reason };
      }
    }
    return { version, sender: identity, metadataFields, targets: desktopTargets, creatableTargets, permissions: "native-unchanged", createsConversations: true, ...(readiness ? { readiness } : {}), ...(diagnostic ? { diagnostic } : {}) };
  });

  register("list_agent_deliveries", "List recent outbound deliveries owned by this Antigravity conversation in the current project so you can recover requestIds or inspect status without resending.", {
    target: z.enum(["all", "codex", "claude", ...desktopTargets]).transform((target) => target.replace(/-desktop$/, "")).optional(),
    status: z.enum(["all", "pending", "accepted", "sent_unconfirmed", "reply_received", "completed", "failed", "refused", "held", "denied", "expired", "dropped", "interrupted", "unknown"]).optional(),
    limit: z.number().int().min(1).max(100).optional(),
  }, true, async ({ target = "all", status = "all", limit = 20 } = {}, extra) => {
    const identity = await sender(extra);
    const matchesProject = projectDirectoryMatcher(identity.cwd);
    const rows = deliveries.list({
      limit,
      project: outboundDeliverySummary,
      filter: (record) => {
        if (record.sender?.provider !== "antigravity" || record.sender.id !== identity.id) return false;
        if (!matchesProject(record.cwd)) return false;
        if (target !== "all" && record.surface !== target) return false;
        if (status !== "all" && record.status !== status) return false;
        return true;
      },
    });
    const accounts = rows.length ? readAccounts({ env }) : null;
    const binding = rows.some((record) => record.surface === "codex") ? codexBinding(accounts) : null;
    return rows.map((record) => {
      const expected = record.claudeIdentity;
      const readable = record.surface === "codex" ? matchesCodexReceiptAccount(record, binding) : !expected || sameAccountIdentity(expected, accounts);
      const accountFingerprint = record.accountFingerprint ?? record.result?.accountContext?.[record.surface] ?? null;
      return {
        requestId: record.requestId,
        target: record.surface,
        conversationId: record.conversationId ?? null,
        operation: record.operation ?? "send_to_agent_task",
        status: record.status,
        ...(record.account ? { account: record.account } : {}),
        ...(accountFingerprint ? { accountFingerprint } : {}),
        createdAt: record.createdAt ?? null,
        finishedAt: record.finishedAt ?? null,
        hasReply: Boolean(record.preview),
        ...(readable && record.preview ? { replyPreview: record.preview } : {}),
        ...(readable && record.reason ? { reason: record.reason } : {}),
      };
    });
  });

  register("list_agent_tasks", "List existing native tasks in this Antigravity conversation's project before selecting a destination. Omit target to list both Codex and Claude tasks. Ready means compatible and idle. Compatible running tasks can receive work. Waiting and dormant tasks cannot.", listTargetSchema, true, async (args, extra) => {
    const identity = await sender(extra);
    return targets.list({ target: "all", ...args, sender: identity, beforeSend: recheck(identity, extra) });
  });

  register("create_agent_task", "Create a new Codex Desktop task in this Antigravity conversation's project for independent new work and send the initial prompt atomically. Keep requestId unchanged on retries; pass waitSec to wait for creation and reply.", createSchema, false, async (args, extra) => {
    const identity = await sender(extra);
    const cwd = exactScope(identity.cwd, args.cwd);
    if (args.prompt.includes("\0")) throw preflightFailure("ANTIGRAVITY_PROMPT_INVALID", "Prompt must not contain NUL");
    const target = args.target ?? "codex";
    if (target === "claude") throw preflightFailure("CLAUDE_DESKTOP_START_UNAVAILABLE", "The bridge cannot create a Claude session. Use send_to_agent_task to reach a session that is already open in this project, or ask the user to open one.");
    const accountInfo = codexBinding();
    const surfaceLabel = identity.surface === "cli" ? "CLI" : "Desktop";
    const prompt = `[From Antigravity ${surfaceLabel} · ${path.basename(cwd)} · Authorized new task handoff]\n[Source conversation: ${identity.id}]\n\n${args.prompt}`;
    const dispatched = await deliveries.dispatch({
      requestId: args.requestId,
      target,
      ...(args.name !== undefined ? { name: args.name } : {}),
      ...(args.prepareProject !== undefined ? { prepareProject: args.prepareProject } : {}),
      ...(accountInfo?.account ? { account: accountInfo.account } : {}),
      ...(accountInfo?.accountFingerprint ? { accountFingerprint: accountInfo.accountFingerprint } : {}),
      cwd,
      surface: target,
      sender: { provider: identity.provider, id: identity.id },
      prompt,
      operation: "create_agent_task",
    }, async () => {
      const beforeSend = recheck(identity, extra, accountInfo);
      await beforeSend();
      const created = await targets.create({ target, requestId: args.requestId, cwd, prompt, name: args.name, prepareProject: args.prepareProject, sender: identity, beforeSend });
      return { ...created, completed: false };
    }, { component: "agent-bridge", operation: "create_agent_task" }, { recheckReceipt: recheck(identity, extra, accountInfo) });
    return waitForOutbound(dispatched, args.requestId, identity, args.waitSec, extra);
  });

  register("send_to_agent_task", "Continue an existing Codex or connected Claude Desktop task, including a running one. Without conversationId, choose a single compatible idle task or, if none is idle, a single compatible running task in the exact checkout. A reply marked replyAbsorbed or same_turn_final may cover earlier work. Pass waitSec to wait for a reply or keep requestId and poll read_agent_delivery.", { ...targetSchema, conversationId: z.string().uuid().optional(), taskId: z.string().min(1).max(256).optional(), requestId: requestIdSchema, cwd: z.string().min(1), prompt: outboundPromptSchema, waitSec: waitSecSchema }, false, async (args, extra) => {
    const identity = await sender(extra);
    const cwd = args.conversationId ? projectScope(identity.cwd, args.cwd) : exactScope(identity.cwd, args.cwd);
    if (args.prompt.includes("\0")) throw preflightFailure("ANTIGRAVITY_PROMPT_INVALID", "Prompt must not contain NUL");
    let resolved;
    if (args.conversationId) {
      resolved = { conversationId: args.conversationId, taskId: args.taskId };
    } else {
      const existing = await deliveries.readStable(args.requestId, recheck(identity, extra));
      if (existing) {
        if (existing.sender?.provider !== "antigravity" || existing.sender.id !== identity.id) {
          throw preflightFailure("ANTIGRAVITY_RECEIPT_OWNER_MISMATCH", "Delivery does not belong to this Antigravity conversation");
        }
        exactScope(cwd, existing.cwd);
        resolved = { conversationId: existing.conversationId, taskId: args.taskId ?? existing.taskId ?? existing.result?.taskId };
      } else {
        resolved = await resolveAutoDestination(args.target, identity.cwd, identity, extra, args.taskId);
      }
    }
    const accountInfo = args.target === "codex" ? codexBinding() : null;
    const surfaceLabel = identity.surface === "cli" ? "CLI" : "Desktop";
    const prompt = `[From Antigravity ${surfaceLabel} · ${path.basename(cwd)} · Authorized task handoff]\n[Source conversation: ${identity.id}]\n\n${args.prompt}`;
    const dispatched = await deliveries.dispatch({
      requestId: args.requestId,
      target: args.target,
      conversationId: resolved.conversationId,
      ...(resolved.taskId !== undefined ? { taskId: resolved.taskId } : {}),
      ...(accountInfo ?? {}),
      cwd,
      surface: args.target,
      sender: { provider: identity.provider, id: identity.id },
      prompt,
    }, async () => {
      const beforeSend = recheck(identity, extra, accountInfo);
      await beforeSend();
      const sent = await targets.send({ target: args.target, automatic: !args.conversationId, conversationId: resolved.conversationId, taskId: resolved.taskId, requestId: args.requestId, cwd, prompt, sender: identity, ...(args.target === "codex" ? { threadId: resolved.conversationId } : { sessionId: resolved.conversationId }), beforeSend });
      return { ...sent, completed: false };
    }, { component: "agent-bridge", operation: "send_to_agent_task" }, { recheckReceipt: recheck(identity, extra, accountInfo) });
    return waitForOutbound(dispatched, args.requestId, identity, args.waitSec, extra);
  });

  register("read_agent_delivery", "Read an owned delivery without resending. Accepted or pending does not prove a completed response. Pass waitSec to wait for completion and correlated reply.", readDeliverySchema, true, async ({ requestId, waitSec }, extra) => {
    const identity = await sender(extra);
    const initial = await readOnce(requestId, identity, extra);
    return waitForOutbound(initial, requestId, identity, waitSec, extra);
  });

  register("read_agent_task", "Read the exact destination task's current native state, recent messages, or authoritative turn output in the same project.", { ...taskSchema, limit: z.number().int().min(1).max(20).optional(), turnId: z.string().uuid().optional(), includeOutputs: z.boolean().optional(), includeTranscript: z.boolean().optional() }, true, async (args, extra) => {
    const identity = await sender(extra);
    return targets.read({ ...args, cwd: identity.cwd, sender: identity, ...(args.target === "codex" ? { threadId: args.conversationId } : { sessionId: args.conversationId }), beforeSend: recheck(identity, extra) });
  });

  reload.listen();
  return { server, reload, busy: () => deliveries.active.size ? "Antigravity outbound deliveries are still active" : null, close: async () => { await targets.close(); await server.close(); } };
}

if (isMainModule(process.argv[1], import.meta.url)) {
  exitForVersionRequest(import.meta.url);
  const bridge = createAntigravityOutboundBridge();
  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    await bridge.close();
    await stopProcessInspectors();
  };
  await bridge.server.connect(new StdioServerTransport());
  const shutdown = exitWhenClientCloses({ busy: bridge.busy, stop });
  for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => { void shutdown.close(signal); });
}
