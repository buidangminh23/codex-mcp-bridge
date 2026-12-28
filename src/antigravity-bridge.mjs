#!/usr/bin/env node
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { resolveCodexSenderContext } from "./codex-sender-context.mjs";
import { readClaudeSenderContext, requireClaudeSenderContext, stopProcessInspectors } from "./claude-sender-context.mjs";
import { readCodexAccountContext } from "./codex-account-context.mjs";
import { createHardenedRootPolicy } from "./hardened-root-policy.mjs";
import { captureCheckoutScope, recheckCheckoutScope } from "./project-scope.mjs";
import { antigravityBridgeDirectory, callAntigravityDesktop } from "./antigravity-ipc.mjs";
import { AntigravityDeliveries, MAX_QUEUED_TURNS, antigravityDeliveryError, deliveryReplyPreview } from "./antigravity-deliveries.mjs";
import { antigravityDesktopDeliveryDigest, DESKTOP_STOP_CODES, isDeliverableAntigravityStatus, observeAntigravityDelivery, validateAntigravityModel, validateAntigravityTitle } from "./antigravity-desktop.mjs";
import { AntigravityCliSession } from "./antigravity-cli.mjs";
import { acquireCliSessionLease } from "./antigravity-cli-lease.mjs";
import { exitForVersionRequest } from "./cli-version.mjs";
import { NativeDesktopRelay, desktopTaskSocketPath, accountRelaySocketPath } from "./native-relay.mjs";
import { requireBridgeAccounts, readBridgeAccounts, assertAccountIdentity, claudeAccounts } from "./bridge-account-context.mjs";
import { bridgeDiagnostic, withBridgeDiagnostic, preflightFailure } from "./recipient-preflight.mjs";
import { createReloadControl, exitWhenClientCloses } from "./reload-control.mjs";

exitForVersionRequest(import.meta.url);

const { version } = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const rootPolicy = createHardenedRootPolicy();
const directory = antigravityBridgeDirectory();
const deliveries = new AntigravityDeliveries(path.join(directory, "cli-deliveries"));
const desktopDeliveries = new AntigravityDeliveries(path.join(directory, "desktop-deliveries"));
const sessions = new Map();
let draining = false;
let startingSessions = 0;
const resumingSessions = new Set();
const caller = process.env.ANTIGRAVITY_BRIDGE_CALLER;
const senderRelay = new NativeDesktopRelay({ socketPath: desktopTaskSocketPath(), accountSocketPath: accountRelaySocketPath() });
const result = (value) => ({ content: [{ type: "text", text: JSON.stringify(value, null, 2) }], ...(value && typeof value === "object" && !Array.isArray(value) ? { structuredContent: value } : {}) });
const waitSecSchema = z.number().int().min(0).max(60).optional();
const modelSchema = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/).optional();
const titleSchema = z.string().min(1).max(200).optional();
const effortSchema = z.enum(["none", "low", "medium", "high", "xhigh", "max"]).optional();
const requestIdSchema = z.string().uuid().transform((value) => value.toLowerCase());
const baseSchema = { requestId: requestIdSchema, cwd: z.string().min(1) };
const createPromptSchema = z.string().min(1).max(30000).describe("Initial prompt for the new Antigravity Desktop conversation (maximum 30000 characters including the bridge handoff header).");
const sendPromptSchema = z.string().min(1).max(65536).describe("Prompt to send. Antigravity Desktop accepts up to 30000 characters including the bridge handoff header; CLI sessions accept up to 65536 characters.");
const schema = { ...baseSchema, prompt: z.string().min(1).max(65536) };
const TERMINAL_DELIVERY_STATUSES = new Set(["reply_received", "completed", "failed", "refused", "held"]);
const openSessionCount = () => [...sessions.values()].filter(({ session }) => !session.exited).length;
const reloadReason = () => startingSessions ? "Antigravity CLI sessions are still starting"
  : deliveries.active.size ? "Antigravity deliveries are still active"
    : openSessionCount() ? "Open Antigravity CLI sessions retain process pipes and cannot migrate" : null;
const reload = createReloadControl({
  entry: "antigravity-bridge.mjs",
  inspect: reloadReason,
  exportState: () => ({ caller: caller ?? null, directory }),
  restore: (state) => {
    if (state.caller !== (caller ?? null) || typeof state.directory !== "string" || path.relative(state.directory, directory)) {
      throw new Error("Antigravity caller or durable receipt directory changed during reload");
    }
  },
});

async function identifySender(extra) {
  if (caller === "codex") {
    const account = readCodexAccountContext();
    const context = await resolveCodexSenderContext(extra?._meta, { inspectDesktopTask: async (threadId) => {
      const accounts = requireBridgeAccounts({ codex: account }, { providers: ["codex"] });
      const { result } = await senderRelay.requestDesktop("read_thread", { threadId, hostId: "local", turnLimit: 1, includeOutputs: false, maxOutputCharsPerItem: 1 }, { accountContext: accounts, beforeSend: () => assertAccountIdentity(accounts) });
      assertAccountIdentity(accounts);
      return { thread: result?.thread, latestTurnId: result?.turns?.[0]?.id ?? null };
    } });
    if (context.status !== "verified") throw new Error(context.reason ?? "Unverified Codex sender");
    const current = readCodexAccountContext();
    if (account.status !== "verified" || current.status !== "verified" || !/^[a-f0-9]{64}$/.test(account.fingerprint ?? "")) throw new Error("The calling Codex account is not verified");
    if (current.fingerprint !== account.fingerprint) throw new Error("The calling Codex account changed during sender verification");
    return { provider: "codex", id: context.threadId, cwd: context.cwd, accountFingerprint: account.fingerprint };
  }
  if (caller === "claude") {
    const accounts = readBridgeAccounts();
    const context = requireClaudeSenderContext(await readClaudeSenderContext({ account: accounts.claude, profiles: accounts.claudeProfiles }));
    if (!/^[a-f0-9]{64}$/.test(context.accountFingerprint ?? "") || !claudeAccounts(readBridgeAccounts()).some((account) => account.fingerprint === context.accountFingerprint)) throw new Error("The calling Claude account changed during sender verification");
    return { provider: "claude", id: context.sessionId, cwd: context.cwd, accountFingerprint: context.accountFingerprint };
  }
  throw new Error("Install this bridge for Codex or Claude; unknown callers cannot read conversations or send work");
}

async function sender(extra) {
  try { return await identifySender(extra); }
  catch (error) {
    error.code ??= "ANTIGRAVITY_SENDER_UNVERIFIED";
    error.phase ??= "sender";
    error.deliveryState = "not_sent";
    throw error;
  }
}

function scopeError(cause, message) {
  const error = new Error(message ?? cause?.message ?? "Antigravity destination must match the verified sender's project directory", { cause });
  error.code = "ANTIGRAVITY_PROJECT_SCOPE_INVALID";
  error.phase = "scope";
  error.deliveryState = "not_sent";
  return error;
}

function verifyProjectScope(senderCwd, destinationCwd) {
  let scope;
  try {
    scope = captureCheckoutScope(senderCwd, destinationCwd);
  } catch (cause) {
    const suffix = cause?.message ? ` (${cause.message})` : "";
    throw scopeError(cause, `Antigravity destination must match the verified sender's project directory or a registered worktree of the same repository${suffix}`);
  }
  try {
    rootPolicy.assert(scope.sender.path, "Antigravity project");
    rootPolicy.assert(scope.recipient.path, "Antigravity project");
  } catch (cause) {
    throw scopeError(cause);
  }
  return scope;
}

function recheckScope(scope) {
  try {
    const current = recheckCheckoutScope(scope);
    rootPolicy.assert(current.sender.path, "Antigravity project");
    rootPolicy.assert(current.recipient.path, "Antigravity project");
    return current;
  } catch (cause) {
    throw scopeError(cause);
  }
}

function exactCwd(expected, actual) {
  try {
    if (typeof expected !== "string" || typeof actual !== "string" || !path.isAbsolute(expected) || !path.isAbsolute(actual)) {
      throw new Error("Expected an absolute project directory");
    }
    const left = fs.realpathSync.native(expected);
    const right = fs.realpathSync.native(actual);
    if (path.relative(left, right)) throw new Error("Antigravity destination must match the exact conversation directory");
    return left;
  } catch (cause) {
    throw scopeError(cause);
  }
}

function projectDirectoryMatcher(senderCwd) {
  const verified = new Map();
  return (candidateCwd) => {
    if (typeof candidateCwd !== "string" || !candidateCwd) return false;
    if (verified.has(candidateCwd)) return verified.get(candidateCwd);
    let ok = false;
    try {
      verifyProjectScope(senderCwd, candidateCwd);
      ok = true;
    } catch {}
    verified.set(candidateCwd, ok);
    return ok;
  };
}

function directoryMissing(cwd) {
  if (typeof cwd !== "string" || !path.isAbsolute(cwd)) return false;
  try { fs.lstatSync(cwd); return false; }
  catch (error) { return error.code === "ENOENT"; }
}

function owns(record, identity, matchesProject) {
  if (!record || record.sender?.provider !== identity.provider || record.sender?.id !== identity.id) throw preflightFailure("ANTIGRAVITY_RECEIPT_OWNER_MISMATCH", "Delivery receipt is missing or does not belong to this sending conversation. Check the original send and requestId before reading a receipt. Never resend after an uncertain outcome.");
  if (Object.hasOwn(record.sender, "accountFingerprint") && record.sender.accountFingerprint !== identity.accountFingerprint) throw preflightFailure("ANTIGRAVITY_RECEIPT_ACCOUNT_MISMATCH", "Delivery does not belong to the currently signed-in sending account");
  const senderOwnedLocalState = typeof record.sender?.cwd === "string"
    && ((record.status === "failed" && record.diagnostic?.deliveryState === "not_sent")
      || (record.status === "pending" && deliveries.active.has(record.requestId)));
  if (senderOwnedLocalState) {
    const senderPath = exactCwd(identity.cwd, record.sender.cwd);
    try { rootPolicy.assert(senderPath, "Antigravity project"); }
    catch (cause) { throw scopeError(cause); }
    return record;
  }
  if (typeof record.sender?.cwd === "string" && directoryMissing(record.cwd)) {
    verifyProjectScope(exactCwd(identity.cwd, record.sender.cwd), record.sender.cwd);
    return record;
  }
  if (matchesProject) {
    if (!matchesProject(record.cwd)) throw scopeError(null, "Antigravity destination must match the verified sender's project directory or a registered worktree of the same repository");
  } else {
    verifyProjectScope(identity.cwd, record.cwd);
  }
  return record;
}

function sameSender(left, right) {
  return left?.provider === right?.provider && left?.id === right?.id && left?.accountFingerprint === right?.accountFingerprint;
}

function recheckCliReceipt(identity, extra) {
  return async () => {
    const current = await sender(extra);
    if (!sameSender(current, identity)) throw preflightFailure("ANTIGRAVITY_SENDER_CHANGED", "Sender changed while reading the CLI receipt");
    exactCwd(identity.cwd, current.cwd);
  };
}

function accountUnboundReceipt(record) {
  const recovered = record.status === "reply_received" || record.result?.status === "reply_received" || record.replyObservation?.status === "reply_received";
  const status = recovered ? "unknown" : record.status;
  const { response, reply, ...originalResult } = record.result ?? {};
  const { reply: _reply, response: _response, ...summary } = record;
  return { ...summary, status,
    result: recovered ? { conversationId: record.conversationId, surface: "desktop", status, completed: false } : originalResult,
    replyObservation: { status: "unavailable", code: "ANTIGRAVITY_RECEIPT_ACCOUNT_UNBOUND", source: "native-transcript", retrySafe: false,
      reason: "The original delivery did not record its sending account. Recovered reply text is withheld; retain the original receipt and do not resend." } };
}

function inboundDeliverySummary(record) {
  const preview = deliveryReplyPreview(record.result?.reply) ?? deliveryReplyPreview(record.result?.response);
  return {
    requestId: record.requestId,
    surface: record.surface ?? "cli",
    conversationId: record.conversationId ?? null,
    status: record.status,
    createdAt: record.createdAt ?? null,
    finishedAt: record.finishedAt ?? null,
    hasReply: Boolean(preview),
    ...(preview ? { replyPreview: preview } : {}),
    ...(record.reason ? { reason: record.reason } : {}),
  };
}

function desktopDeliverySummary(record) {
  return inboundDeliverySummary(Object.hasOwn(record.sender, "accountFingerprint") ? record : accountUnboundReceipt(record));
}

function cliState(entry) {
  const state = entry.session.read();
  const turns = deliveries.turnCount(state.conversationId);
  if (turns && state.status === "idle") state.status = "running";
  return { ...state, queuedTurns: Math.max(0, turns - 1) };
}

async function sendCliTurn(entry, prompt, identity, scope, extra, { onLateResult, beginTurn }) {
  const { session } = entry;
  const { conversationId, cwd } = session.read();
  const recheck = await beginTurn(conversationId, session.turnTimeoutMs);
  const assertOpen = () => {
    if (draining || extra?.signal?.aborted || session.exited || sessions.get(conversationId) !== entry) {
      throw preflightFailure("ANTIGRAVITY_CLI_TURN_CANCELLED", "The CLI session or pending request is no longer available.");
    }
  };
  assertOpen();
  const current = await sender(extra);
  if (!sameSender(current, identity) || !sameSender(entry.sender, current)) throw preflightFailure("ANTIGRAVITY_SENDER_CHANGED", "Sender changed before delivery");
  exactCwd(identity.cwd, current.cwd);
  exactCwd(scope.recipient.path, cwd);
  recheckScope(scope);
  assertOpen();
  recheck();
  return session.send(prompt, { onLateResult: (result) => {
    const current = sessions.get(result.conversation_id);
    if (!session.exited && current?.session === session && sameSender(current.sender, identity)) onLateResult(result);
  } });
}

function handoff(prompt, identity) {
  return `[Agent handoff from ${identity.provider} conversation ${identity.id}. Native Antigravity permissions remain in effect.]\n\n${prompt}`;
}

function desktopSidecarError(cause) {
  if (cause?.fromSidecar || typeof cause?.code === "string" && cause.code.startsWith("ANTIGRAVITY_") && !["ANTIGRAVITY_IPC_TIMEOUT", "ANTIGRAVITY_IPC_DISCONNECTED"].includes(cause.code)) {
    return cause;
  }
  return Object.assign(new Error("The native Antigravity sidecar could not be reached. This does not prove that the App is closed. Inspect its codex-bridge sidecar configuration and include the diagnostic in the report; do not open a chat to load the relay."), {
    code: "ANTIGRAVITY_SIDECAR_UNAVAILABLE",
    phase: cause?.phase ?? "connect",
    deliveryState: cause?.deliveryState ?? "not_sent",
    cause,
  });
}

function unsettledDeliveryError(cause) {
  return Object.assign(new Error(cause?.preflight?.reason ?? cause?.message ?? String(cause)), { code: cause?.code, phase: "receipt", deliveryState: "unknown", cause });
}

function listingUnavailableEntry(source, error, operation) {
  const diagnostic = bridgeDiagnostic(error, { component: "antigravity-bridge", operation, readOnly: true });
  return { source, code: diagnostic.code, reason: diagnostic.reason };
}

function formatListingResult(items, unavailable, requestedCount) {
  if (!unavailable.length) return items;
  if (unavailable.length >= requestedCount) {
    throw Object.assign(new Error(unavailable.map((entry) => `${entry.source} (${entry.code}): ${entry.reason}`).join("; ")), {
      code: unavailable[0].code,
      unavailable,
    });
  }
  return { partial: true, items, unavailable };
}

function desktopDispatchDigests({ operation = "send", conversationId, cwd, sender: identity, prompt, model, title }) {
  const exact = antigravityDesktopDeliveryDigest({ operation, conversationId, cwd, sender: identity, prompt, model, title });
  const legacy = antigravityDesktopDeliveryDigest({ operation, conversationId, cwd, sender: identity, prompt });
  return exact === legacy ? [exact] : [exact, legacy];
}

function canReadDiskReceipt(cause) {
  return !cause?.fromSidecar || cause.code === "ANTIGRAVITY_RESPONSE_TOO_LARGE";
}

function invalidDesktopReceipt(cause) {
  return Object.assign(new Error("The Desktop receipt is unreadable or ambiguous. Inspect the original requestId and do not resend.", { cause }), {
    code: "ANTIGRAVITY_RECEIPT_INVALID", phase: "receipt", deliveryState: "unknown",
  });
}

function assertDesktopReceipt(record, requestId, requireDigest) {
  if (record?.surface !== "desktop" || typeof record.requestId !== "string" || record.requestId.toLowerCase() !== requestId
      || typeof record.status !== "string" || !record.status.trim()
      || record.conversationId != null && !requestIdSchema.safeParse(record.conversationId).success
      || (requireDigest || record.digest !== undefined) && (typeof record.digest !== "string" || !/^[a-f0-9]{64}$/.test(record.digest))) {
    throw invalidDesktopReceipt();
  }
}

async function storedDesktopReceipt(requestId) {
  let record;
  try { record = await desktopDeliveries.readStable(requestId); }
  catch (cause) {
    if (cause.code === "ANTIGRAVITY_TOMBSTONE_INVALID") throw cause;
    throw invalidDesktopReceipt(cause);
  }
  if (record !== null) assertDesktopReceipt(record, requestId, true);
  return record;
}

function assertDesktopDigest(record, expectedDigests) {
  if (expectedDigests && !expectedDigests.includes(record.digest)) {
    throw Object.assign(new Error("requestId was already used for a different delivery; inspect the original receipt before further action"), {
      code: "ANTIGRAVITY_REQUEST_ID_CONFLICT", phase: "validation", deliveryState: record.pruned ? "unknown" : "not_sent",
    });
  }
}

async function verifyDesktopReceipt(record, identity, extra) {
  const current = await sender(extra);
  if (!sameSender(current, identity)) throw preflightFailure("ANTIGRAVITY_SENDER_CHANGED", "Sender changed while inspecting the original delivery");
  owns(record, current);
  return Object.hasOwn(record.sender, "accountFingerprint") ? record : accountUnboundReceipt(record);
}

async function readDiskDesktopReceipt(requestId, identity, extra, expectedDigests, consultActive = false) {
  const local = await storedDesktopReceipt(requestId);
  if (!local) return null;
  owns(local, identity);
  assertDesktopDigest(local, expectedDigests);
  let record = local;
  if (consultActive && Object.hasOwn(local.sender, "accountFingerprint") && local.diagnostic?.code === "ANTIGRAVITY_WORKER_UNAVAILABLE") {
    record = await readOwnedReceipt("desktop", requestId, identity, extra);
  } else if (Object.hasOwn(local.sender, "accountFingerprint") && ["accepted", "unknown", "sent_unconfirmed"].includes(local.status)) {
    record = await desktopDeliveries.refresh(requestId, (rec) => observeAntigravityDelivery(rec));
  }
  if (!record || record.requestId?.toLowerCase() !== requestId || record.digest !== local.digest) throw invalidDesktopReceipt();
  return verifyDesktopReceipt(record, identity, extra);
}

async function verifyDesktopSidecarCapability({ operation, title, requestId, identity, expectedDigests, extra, prior }) {
  const existing = (digests = [expectedDigests[0]], consultActive = true) => {
    if (!prior) return readDiskDesktopReceipt(requestId, identity, extra, digests, consultActive);
    assertDesktopDigest(prior, digests);
    return verifyDesktopReceipt(prior, identity, extra);
  };
  if (operation !== "create" && title === undefined) return existing();
  let status;
  try {
    status = await callAntigravityDesktop({ operation: "status" }, { timeoutMs: 5000 });
  } catch (cause) {
    const recovered = await existing(expectedDigests, false);
    if (recovered) return recovered;
    throw Object.assign(desktopSidecarError(cause), { deliveryState: "not_sent", diagnostic: undefined });
  }
  const outdated = operation === "create" ? status?.createsConversations !== true : status?.modelSelectionSupported !== true;
  if (!outdated) return existing();
  const recovered = await existing(expectedDigests, false);
  if (recovered) return recovered;
  if (operation === "create") {
    throw preflightFailure("ANTIGRAVITY_SIDECAR_UPGRADE_REQUIRED", "The running Antigravity Desktop sidecar predates conversation creation; restart Antigravity to load the updated sidecar. Nothing was created or sent.");
  }
  throw preflightFailure("ANTIGRAVITY_SIDECAR_UPGRADE_REQUIRED", "The running Antigravity Desktop sidecar predates message titles; restart Antigravity to load the updated sidecar. Nothing was sent.");
}

async function dispatchDesktop(request, { waitSec, extra, prior }) {
  const { operation, title, requestId, sender: identity, projectScope } = request;
  const expectedDigests = desktopDispatchDigests(request);
  const wait = (record) => waitForDelivery(record, { surface: "desktop", requestId, identity, waitSec, extra });
  const existing = await verifyDesktopSidecarCapability({ operation, title, requestId, identity, expectedDigests, extra, prior });
  if (existing) return wait(existing);
  recheckScope(projectScope);
  let receipt;
  try {
    receipt = await callAntigravityDesktop(request);
  } catch (cause) {
    if (canReadDiskReceipt(cause)) {
      let recovered;
      try { recovered = await readDiskDesktopReceipt(requestId, identity, extra, expectedDigests); }
      catch (error) { throw unsettledDeliveryError(error); }
      if (recovered) return wait(recovered);
    }
    throw desktopSidecarError(cause);
  }
  try {
    assertDesktopReceipt(receipt, requestId, false);
    if (receipt.digest !== undefined) assertDesktopDigest(receipt, [expectedDigests[0]]);
    if (receipt.operation !== undefined && receipt.operation !== operation
        || operation === "send" && receipt.conversationId !== request.conversationId) throw invalidDesktopReceipt();
    return wait(await verifyDesktopReceipt(receipt, identity, extra));
  } catch (error) { throw unsettledDeliveryError(error); }
}

async function readOwnedReceipt(surface, requestId, identity, extra, { optional = false } = {}) {
  let record;
  if (surface === "cli") {
    record = await deliveries.readStable(requestId, recheckCliReceipt(identity, extra));
  } else {
    try {
      record = await callAntigravityDesktop({ operation: "receipt", requestId });
    } catch (cause) {
      if (canReadDiskReceipt(cause)) {
        const local = await readDiskDesktopReceipt(requestId, identity, extra);
        if (local) return local;
      }
      if (!optional) throw cause;
      const error = desktopSidecarError(cause);
      if (cause.fromSidecar || cause.deliveryState !== "not_sent") throw unsettledDeliveryError(error);
      error.message += " Nothing was sent by this attempt, but an earlier attempt with this requestId could not be checked; retry only with the same requestId.";
      throw error;
    }
    if (record === null) {
      const local = await readDiskDesktopReceipt(requestId, identity, extra);
      if (local) return local;
    } else assertDesktopReceipt(record, requestId, optional);
  }
  if (optional && record === null) return null;
  owns(record, identity);
  if (surface !== "desktop") return record;
  const observed = Object.hasOwn(record.sender, "accountFingerprint") ? await observeAntigravityDelivery(record) : record;
  return verifyDesktopReceipt(observed, identity, extra);
}

function settledDelivery(record, surface) {
  if (!record) return true;
  if (TERMINAL_DELIVERY_STATUSES.has(record.status)) return true;
  if (surface === "cli" && record.status === "unknown") return true;
  if (surface === "desktop" && DESKTOP_STOP_CODES.has(record.replyObservation?.code)) return true;
  return false;
}

async function waitForDelivery(initial, { surface, requestId, identity, waitSec, extra }) {
  let current = initial;
  const timeout = (waitSec ?? 0) * 1000;
  if (!timeout || settledDelivery(current, surface)) return current;
  const deadline = Date.now() + timeout;
  while (!settledDelivery(current, surface) && Date.now() < deadline && !extra?.signal?.aborted) {
    const stepMs = current?.status === "pending" ? 25 : 400;
    try {
      await delay(Math.min(stepMs, Math.max(10, deadline - Date.now())), undefined, { signal: extra?.signal });
    } catch (error) {
      if (extra?.signal?.aborted || error?.name === "AbortError" || error?.code === "ABORT_ERR") break;
      throw error;
    }
    try {
      if (surface === "desktop") {
        current = await readOwnedReceipt(surface, requestId, identity, extra);
      } else {
        const latestIdentity = await sender(extra);
        if (!sameSender(latestIdentity, identity)) throw preflightFailure("ANTIGRAVITY_SENDER_CHANGED", "Sender changed while waiting for delivery");
        current = await readOwnedReceipt(surface, requestId, latestIdentity, extra);
      }
    } catch (error) {
      if (error?.code !== "ANTIGRAVITY_PARENT_UNVERIFIED") throw unsettledDeliveryError(error);
    }
  }
  return current;
}

async function listDesktopRecipients() {
  try { return await callAntigravityDesktop({ operation: "list" }); }
  catch (cause) { throw Object.assign(desktopSidecarError(cause), { deliveryState: "not_sent", diagnostic: undefined }); }
}

async function resolveConversationId(surface, cwd, identity) {
  const records = surface === "desktop"
    ? await listDesktopRecipients()
    : [...sessions.values()].map((entry) => ({ ...cliState(entry), sender: entry.sender }));
  const scoped = records.filter((record) => {
    try { exactCwd(cwd, record.cwd); return surface !== "cli" || sameSender(record.sender, identity); }
    catch { return false; }
  });
  const idle = scoped.filter((record) => surface === "desktop" ? record.status === "CASCADE_RUN_STATUS_IDLE" : record.status === "idle");
  const candidates = idle.length ? idle : scoped.filter((record) => surface === "desktop" ? isDeliverableAntigravityStatus(record.status) : record.status === "running");
  if (!candidates.length) {
    throw preflightFailure("ANTIGRAVITY_RECIPIENT_MISSING", scoped.length
      ? `No eligible ${surface} Antigravity conversation is available in this project.`
      : `No ${surface} Antigravity conversation exists in this project.`);
  }
  if (candidates.length > 1) {
    throw preflightFailure("ANTIGRAVITY_RECIPIENT_AMBIGUOUS", `Multiple ${idle.length ? "idle" : "running"} ${surface} Antigravity conversations match this project (${candidates.map((item) => item.conversationId).join(", ")}). Pass an exact conversationId.`);
  }
  return candidates[0].conversationId;
}

const server = new McpServer({ name: "antigravity-bridge", version }, { instructions: "Send authorized work to Antigravity Desktop through its native sidecar or to an explicitly created CLI streaming session. Always select the requested surface; never substitute CLI for Desktop. The destination directory must match the verified sending conversation or another registered Git worktree checkout of the same repository. Use create_antigravity_conversation to create a new Antigravity Desktop conversation in the project (with optional model and title; the receipt reports modelApplied only when the model was read back), or send_to_antigravity_conversation to continue an existing Desktop conversation or bridge-owned CLI session on the model it already uses. Existing Desktop conversations accept messages while running: the message is queued into the running turn, receipts carry deliveredWhileBusy: true, and the observed reply is that turn's final response (which may also cover earlier work). Bridge-owned CLI sessions queue up to eight follow-ups in order. Each waits for the preceding result to be saved successfully and the sender and session to be verified again. Desktop delivery acceptance is not an agent reply. Pass waitSec (e.g. 30-60) on create, send, or read_antigravity_delivery to wait for acceptance and reply in one call, and use read_antigravity_conversation to inspect recent messages without sending. CLI sessions are bridge-owned headless sessions, not attached interactive terminals. Preserve requestId across retries and read_antigravity_delivery after pending or unknown outcomes; never resend automatically. Native tool approvals remain in force. Antigravity Desktop and Antigravity CLI can send authorized handoffs back to existing or newly created Codex Desktop tasks and to already-open Claude Desktop Code sessions in the same project through the separate agent-bridge MCP server. From Antigravity, verify agent_bridge_status, discover list_agent_tasks, then use send_to_agent_task or create_agent_task and read_agent_delivery. This inbound server does not initiate those outbound calls, and its status does not verify the outbound server's readiness. Automatic App reply forwarding is not supported; pass waitSec or read_antigravity_delivery to observe replies. An unreachable sidecar does not prove that the Antigravity App is closed; report its diagnostic and inspect sidecar configuration. Never use Computer Use, open an old chat, or create an empty, new, or error chat to load or recover a relay." });

function register(name, description, inputSchema, readOnly, handler) {
  server.registerTool(name, { description, inputSchema, annotations: { readOnlyHint: readOnly, destructiveHint: !readOnly, idempotentHint: true, openWorldHint: !readOnly } }, async (args, extra) => {
    const options = { component: "antigravity-bridge", operation: name, requestId: args.requestId, conversationId: args.conversationId, readOnly };
    try {
      const value = await reload.run(() => handler(args, extra));
      const failure = antigravityDeliveryError(value);
      if (failure) return withBridgeDiagnostic({ ...result(value), isError: true }, failure, { ...options, readOnly: false, msgId: value.result?.msgId });
      if (value?.desktop?.available === false) return withBridgeDiagnostic({ ...result(value), isError: true }, { diagnostic: value.desktop.diagnostic }, options);
      return result(value);
    } catch (error) {
      if (readOnly) {
        const inspection = { ...options, deliveryState: "not_applicable" };
        const diagnostic = bridgeDiagnostic(error, inspection);
        diagnostic.reason = diagnostic.reason.replace(/\s*No message was sent\.?/gi, "");
        return withBridgeDiagnostic({ ...result({ error: diagnostic.reason, code: diagnostic.code, deliveryState: diagnostic.deliveryState }), isError: true }, { diagnostic }, inspection);
      }
      const diagnostic = bridgeDiagnostic(error, options);
      return withBridgeDiagnostic({ ...result({ error: diagnostic.reason, code: diagnostic.code, deliveryState: error.deliveryState ?? diagnostic.deliveryState }), isError: true }, { diagnostic }, options);
    }
  });
}

register("antigravity_bridge_status", "Inspect native sidecar connectivity and supported inbound/outbound routes without sending prompts. Pass includeSummary: true to include project conversation counts when caller identity is verified. Outbound readiness must be checked with agent_bridge_status inside Antigravity Desktop.", { includeSummary: z.boolean().optional() }, true, async ({ includeSummary } = {}, extra) => {
  let desktop;
  try { desktop = await callAntigravityDesktop({ operation: "status" }, { timeoutMs: 5000 }); }
  catch (cause) {
    const error = desktopSidecarError(cause);
    const diagnostic = bridgeDiagnostic(error, { component: "antigravity-bridge", operation: "antigravity_bridge_status", readOnly: true });
    desktop = { available: false, code: diagnostic.code, reason: diagnostic.reason, diagnostic };
  }
  let projectSummary;
  if (includeSummary) {
    let identity;
    try { identity = await sender(extra); }
    catch (error) {
      const diagnostic = bridgeDiagnostic(error, { component: "antigravity-bridge", operation: "antigravity_bridge_status", readOnly: true });
      projectSummary = { available: false, code: diagnostic.code, reason: diagnostic.reason };
    }
    if (identity) {
      const matchesProject = projectDirectoryMatcher(identity.cwd);
      const cliList = [...sessions.values()].filter((entry) => {
        try { return sameSender(entry.sender, identity) && matchesProject(entry.session.read().cwd); } catch { return false; }
      });
      const cliSummary = { total: cliList.length, idle: cliList.filter((entry) => cliState(entry).status === "idle").length };
      if (!desktop?.available) {
        projectSummary = { available: false, cwd: identity.cwd, desktop: { available: false, code: desktop.code, reason: desktop.reason }, cli: cliSummary };
      } else {
        try {
          const desktopList = (await callAntigravityDesktop({ operation: "list" })).filter((record) => matchesProject(record.cwd));
          projectSummary = {
            available: true,
            cwd: identity.cwd,
            desktop: {
              total: desktopList.length,
              idle: desktopList.filter((record) => record.status === "CASCADE_RUN_STATUS_IDLE").length,
              busy: desktopList.filter((record) => record.status === "CASCADE_RUN_STATUS_RUNNING" || record.status === "busy").length,
            },
            cli: cliSummary,
          };
        } catch (cause) {
          const diagnostic = bridgeDiagnostic(desktopSidecarError(cause), { component: "antigravity-bridge", operation: "antigravity_bridge_status", readOnly: true });
          projectSummary = { available: false, cwd: identity.cwd, desktop: { available: false, code: diagnostic.code, reason: diagnostic.reason }, cli: cliSummary };
        }
      }
    }
  }
  return {
    version,
    caller: caller ?? "unconfigured",
    desktop,
    cli: { transport: "stream-json", activeSessions: openSessionCount(), maxQueuedTurns: MAX_QUEUED_TURNS, permissionPolicy: "native-unchanged", interactiveTerminalAttachment: false, modelSelectionSupported: true },
    ...(projectSummary ? { projectSummary } : {}),
    outbound: {
      supported: true,
      server: "agent-bridge",
      surface: "desktop",
      surfaces: ["desktop", "cli"],
      targets: ["codex-desktop", "claude-desktop"],
      scope: "same-project-existing-and-new-conversations",
      createsConversations: true,
      readiness: "not_checked",
      statusTool: "agent_bridge_status",
      cliSupported: true,
      automaticReplyForwarding: false,
    },
  };
});

register("list_antigravity_deliveries", "List recent inbound deliveries owned by this sending conversation in the current project so you can recover requestIds or inspect status without resending.", {
  surface: z.enum(["all", "desktop", "cli"]).optional(),
  status: z.enum(["all", "pending", "accepted", "reply_received", "completed", "failed", "unknown"]).optional(),
  limit: z.number().int().min(1).max(100).optional(),
}, true, async ({ surface = "all", status = "all", limit = 20 } = {}, extra) => {
  const identity = await sender(extra);
  const matchesProject = projectDirectoryMatcher(identity.cwd);
  const rows = [];
  const unavailable = [];
  const requestedCount = surface === "all" ? 2 : 1;
  if (surface === "desktop" || surface === "all") {
    try {
      const desktopRows = await callAntigravityDesktop({ operation: "list-receipts", sender: identity, status, limit });
      for (const raw of Array.isArray(desktopRows) ? desktopRows : []) {
        try {
          owns(raw, identity, matchesProject);
          rows.push(desktopDeliverySummary(raw));
        } catch {}
      }
    } catch (cause) {
      const error = desktopSidecarError(cause);
      const fallbackRows = desktopDeliveries.list({
        limit,
        project: desktopDeliverySummary,
        filter: (record) => {
          try { owns(record, identity, matchesProject); } catch { return false; }
          if (status !== "all" && record.status !== status) return false;
          return true;
        },
      });
      rows.push(...fallbackRows);
      if (surface === "desktop" && !fallbackRows.length) throw error;
      unavailable.push(listingUnavailableEntry("desktop", error, "list_antigravity_deliveries"));
    }
  }
  if (surface === "cli" || surface === "all") {
    try {
      const cliRows = deliveries.list({
        limit,
        project: inboundDeliverySummary,
        filter: (record) => {
          try { owns(record, identity, matchesProject); } catch { return false; }
          if (status !== "all" && record.status !== status) return false;
          return true;
        },
      });
      rows.push(...cliRows);
    } catch (error) {
      if (surface === "cli") throw error;
      unavailable.push(listingUnavailableEntry("cli", error, "list_antigravity_deliveries"));
    }
  }
  if (rows.length && !sameSender(await sender(extra), identity)) {
    throw preflightFailure("ANTIGRAVITY_SENDER_CHANGED", "Sender changed while listing deliveries");
  }
  rows.sort((a, b) => Date.parse(b.createdAt ?? 0) - Date.parse(a.createdAt ?? 0));
  const items = rows.slice(0, limit);
  if (surface === "desktop" && unavailable.length && items.length) {
    return { partial: true, items, unavailable };
  }
  return formatListingResult(items, unavailable, requestedCount);
});

register("list_antigravity_conversations", "List native Desktop conversations and bridge-owned CLI sessions in the sending project.", { surface: z.enum(["all", "desktop", "cli"]).optional(), searchTerm: z.string().max(200).optional(), idleOnly: z.boolean().optional(), limit: z.number().int().min(1).max(100).optional() }, true, async ({ surface = "all", searchTerm, idleOnly, limit } = {}, extra) => {
  const identity = await sender(extra);
  const cliRecords = () => [...sessions.values()].map((entry) => ({ ...cliState(entry), surface: "cli", sender: entry.sender }));
  const records = [];
  const unavailable = [];
  const requestedCount = surface === "all" ? 2 : 1;
  if (surface === "desktop" || surface === "all") {
    try { records.push(...await callAntigravityDesktop({ operation: "list" })); }
    catch (cause) {
      const error = desktopSidecarError(cause);
      if (surface === "desktop") throw error;
      unavailable.push(listingUnavailableEntry("desktop", error, "list_antigravity_conversations"));
    }
  }
  if (surface === "cli" || surface === "all") {
    records.push(...cliRecords());
  }
  const matchesProject = projectDirectoryMatcher(identity.cwd);
  const needle = searchTerm?.trim().toLowerCase();
  const filtered = records.filter((record) => {
    if (!matchesProject(record.cwd)) return false;
    if (record.surface === "cli" && !sameSender(record.sender, identity)) return false;
    if (idleOnly) {
      const isIdle = record.surface === "desktop" ? record.status === "CASCADE_RUN_STATUS_IDLE" : record.status === "idle";
      if (!isIdle) return false;
    }
    if (needle) {
      const haystack = `${record.title ?? ""} ${record.conversationId ?? ""}`.toLowerCase();
      if (!haystack.includes(needle)) return false;
    }
    return true;
  });
  const items = limit ? filtered.slice(0, limit) : filtered;
  if (surface === "desktop" && unavailable.length && items.length) {
    return { partial: true, items, unavailable };
  }
  return formatListingResult(items, unavailable, requestedCount);
});

register("read_antigravity_conversation", "Read an Antigravity Desktop conversation or bridge-owned CLI session status and recent public messages without sending anything.", { surface: z.enum(["desktop", "cli"]), conversationId: z.string().uuid(), limit: z.number().int().min(1).max(50).optional(), includeMessages: z.boolean().optional() }, true, async ({ surface, conversationId, limit = 10, includeMessages = true }, extra) => {
  const identity = await sender(extra);
  if (surface === "desktop") {
    const record = await callAntigravityDesktop({ operation: "read", conversationId, includeMessages, limit });
    verifyProjectScope(identity.cwd, record.cwd);
    const current = await sender(extra);
    if (!sameSender(current, identity)) throw preflightFailure("ANTIGRAVITY_SENDER_CHANGED", "Sender changed while inspecting the native conversation");
    verifyProjectScope(current.cwd, record.cwd);
    return record;
  }
  const entry = sessions.get(conversationId);
  if (!entry || !sameSender(entry.sender, identity)) throw preflightFailure("ANTIGRAVITY_SESSION_OWNER_MISMATCH", "CLI session is not owned by this sender");
  verifyProjectScope(identity.cwd, entry.session.read().cwd);
  const state = cliState(entry);
  return { ...state, surface: "cli", ...(includeMessages ? { messages: entry.session.readTranscript(limit).messages } : {}) };
});

register("create_antigravity_conversation", "Create a new Antigravity Desktop conversation in the sender's project and send the initial prompt atomically, optionally selecting the model and title. Preserve requestId across retries; pass waitSec to wait for creation and reply.", { ...baseSchema, prompt: createPromptSchema, model: modelSchema, title: titleSchema, waitSec: waitSecSchema }, false, async (args, extra) => {
  const identity = await sender(extra);
  const scope = verifyProjectScope(identity.cwd, args.cwd);
  const cwd = scope.recipient.path;
  const model = validateAntigravityModel(args.model);
  const title = validateAntigravityTitle(args.title);
  const prompt = handoff(args.prompt, identity);
  if (prompt.length > 30000 || prompt.includes("\0")) throw preflightFailure("ANTIGRAVITY_PROMPT_INVALID", "Desktop handoff must fit within 30000 characters and contain no NUL");
  return dispatchDesktop({
    operation: "create", requestId: args.requestId, surface: "desktop", cwd, projectScope: scope, prompt,
    ...(model !== undefined ? { model } : {}),
    ...(title !== undefined ? { title } : {}),
    sender: identity,
  }, { waitSec: args.waitSec, extra });
});

register("send_to_antigravity_conversation", "Send one authorized prompt to an existing Desktop conversation or a bridge-owned CLI session. Desktop conversations accept messages while running (queued into the active turn, with deliveredWhileBusy: true on the receipt and the observed reply covering that turn's final response). A busy CLI queues follow-ups for separate turns in the same session. Without conversationId, select a single idle conversation or, if none is idle, a single running conversation in the same checkout. The conversation keeps its own model; only create_antigravity_conversation accepts one. Pass waitSec to wait for acceptance and reply; otherwise retain requestId and poll read_antigravity_delivery.", { ...baseSchema, prompt: sendPromptSchema, surface: z.enum(["desktop", "cli"]), conversationId: z.string().uuid().optional(), model: modelSchema.describe("Accepted only by create_antigravity_conversation."), title: titleSchema.describe("Desktop only; refused for CLI sessions."), waitSec: waitSecSchema }, false, async (args, extra) => {
  const identity = await sender(extra);
  const scope = verifyProjectScope(identity.cwd, args.cwd);
  const cwd = scope.recipient.path;
  const title = validateAntigravityTitle(args.title);
  if (args.surface === "desktop" && args.model !== undefined) {
    throw preflightFailure("ANTIGRAVITY_MODEL_SELECTION_UNSUPPORTED", "Antigravity accepts a model on an existing conversation only for messages sent as the user, which this bridge does not do. Omit model, or pass it to create_antigravity_conversation. Nothing was sent.");
  }
  if (args.surface === "cli" && (args.model !== undefined || title !== undefined)) {
    const reasons = [
      ...(args.model !== undefined ? ["model is not accepted for an open CLI session; pass it to start_antigravity_cli_session when opening one."] : []),
      ...(title !== undefined ? ["title is Desktop only and is refused for CLI sessions."] : []),
    ];
    throw preflightFailure("ANTIGRAVITY_CLI_OPTION_UNSUPPORTED", reasons.join(" "));
  }
  let conversationId = args.conversationId;
  let prior;
  if (!conversationId) {
    prior = await readOwnedReceipt(args.surface, args.requestId, identity, extra, { optional: true });
    if (prior && (!prior.conversationId || prior.operation === "create")) {
      throw preflightFailure("ANTIGRAVITY_REQUEST_ID_CONFLICT", "This requestId already belongs to a conversation creation. Inspect the original receipt before any further action.");
    }
    conversationId = prior ? prior.conversationId : await resolveConversationId(args.surface, cwd, identity);
  }
  const prompt = handoff(args.prompt, identity);
  if (args.surface === "desktop" && (prompt.length > 30000 || prompt.includes("\0"))) throw preflightFailure("ANTIGRAVITY_PROMPT_INVALID", "Desktop handoff must fit within 30000 characters and contain no NUL");
  if (args.surface === "desktop") {
    return dispatchDesktop({
      operation: "send", requestId: args.requestId, surface: "desktop", conversationId, cwd, projectScope: scope, prompt,
      ...(title !== undefined ? { title } : {}),
      sender: identity,
    }, { waitSec: args.waitSec, extra, prior });
  }
  const entry = sessions.get(conversationId);
  const owned = entry && sameSender(entry.sender, identity);
  const recheckReceipt = recheckCliReceipt(identity, extra);
  if (!owned && !await deliveries.readStable(args.requestId, recheckReceipt)) throw preflightFailure("ANTIGRAVITY_SESSION_OWNER_MISMATCH", "CLI session is not owned by this sender and bridge process");
  if (owned) exactCwd(cwd, entry.session.read().cwd);
  const dispatched = await deliveries.dispatch({ requestId: args.requestId, cwd, prompt, surface: args.surface, conversationId, sender: identity }, async (turn) => {
    if (!owned) throw preflightFailure("ANTIGRAVITY_SENDER_CHANGED", "Sender changed before delivery");
    return sendCliTurn(entry, prompt, identity, scope, extra, turn);
  }, { component: "antigravity-bridge", operation: "send_to_antigravity_conversation" }, { recheckReceipt });
  return waitForDelivery(dispatched, { surface: "cli", requestId: args.requestId, identity, waitSec: args.waitSec, extra });
});

register("start_antigravity_cli_session", "Create or resume a bridge-owned Antigravity CLI streaming session for explicitly authorized work; sends the initial prompt and returns a durable delivery receipt. Pass model and effort to choose the CLI session model, and pass waitSec to wait for the first turn result.", { ...schema, conversationId: z.string().uuid().optional(), model: modelSchema, effort: effortSchema, waitSec: waitSecSchema }, false, async (args, extra) => {
  const identity = await sender(extra);
  const scope = verifyProjectScope(identity.cwd, args.cwd);
  const cwd = scope.recipient.path;
  const model = validateAntigravityModel(args.model);
  const assertValidCliResume = () => {
    if (args.conversationId === undefined) return;
    if (resumingSessions.has(args.conversationId)) throw preflightFailure("ANTIGRAVITY_SESSION_ALREADY_OPEN", "CLI session is already being resumed; use send_to_antigravity_conversation once it is open");
    const existingEntry = sessions.get(args.conversationId);
    if (existingEntry) {
      if (!sameSender(existingEntry.sender, identity)) throw preflightFailure("ANTIGRAVITY_SESSION_OWNER_MISMATCH", "CLI session is not owned by this sender");
      exactCwd(cwd, existingEntry.session.read().cwd);
      if (!existingEntry.session.exited) throw preflightFailure("ANTIGRAVITY_SESSION_ALREADY_OPEN", "CLI session is already open; use send_to_antigravity_conversation to continue it");
    }
    const hasPriorReceipt = deliveries.some((record) => {
      if (record.surface !== "cli" || record.conversationId !== args.conversationId) return false;
      try {
        owns(record, identity);
        exactCwd(cwd, record.cwd);
        return true;
      } catch {
        return false;
      }
    });
    if (!hasPriorReceipt) {
      throw preflightFailure("ANTIGRAVITY_SESSION_OWNER_MISMATCH", "Resuming a CLI session requires an earlier CLI delivery receipt for that conversationId from the same sender and workspace");
    }
  };
  const recheckReceipt = recheckCliReceipt(identity, extra);
  if (!await deliveries.readStable(args.requestId, recheckReceipt)) {
    assertValidCliResume();
    if (openSessionCount() + startingSessions >= 4) throw preflightFailure("ANTIGRAVITY_SESSION_CAPACITY", "At most four CLI sessions may be open in one bridge");
  }
  const dispatched = await deliveries.dispatch({ requestId: args.requestId, cwd, prompt: args.prompt, ...(model !== undefined ? { model } : {}), ...(args.effort !== undefined ? { effort: args.effort } : {}), ...(args.conversationId !== undefined ? { conversationId: args.conversationId } : {}), sender: identity, surface: "cli" }, async (turn) => {
    assertValidCliResume();
    recheckScope(scope);
    if (openSessionCount() + startingSessions >= 4) throw preflightFailure("ANTIGRAVITY_SESSION_CAPACITY", "CLI session capacity reached");
    startingSessions++;
    if (args.conversationId !== undefined) resumingSessions.add(args.conversationId);
    let reserved = true;
    let session;
    let sending = false;
    let releaseLease;
    try {
      const leaseDirectory = path.join(directory, "cli-sessions");
      if (args.conversationId !== undefined) releaseLease = acquireCliSessionLease(leaseDirectory, args.conversationId);
      const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(?:CODEX_|CLAUDE|ANTHROPIC_|MCP_)/i.test(name)));
      session = new AntigravityCliSession({ cwd, env, conversationId: args.conversationId, model, effort: args.effort });
      const started = await session.start();
      deliveries.identify(args.requestId, started.conversationId);
      releaseLease ??= acquireCliSessionLease(leaseDirectory, started.conversationId);
      const previous = sessions.get(started.conversationId);
      if (previous && !previous.session.exited) throw preflightFailure("ANTIGRAVITY_SESSION_ALREADY_OPEN", "CLI session is already open; use send_to_antigravity_conversation to continue it");
      sessions.delete(started.conversationId);
      for (const [id, entry] of sessions) if (sessions.size >= 4 && entry.session.exited) sessions.delete(id);
      const entry = { session, sender: identity };
      sessions.set(started.conversationId, entry);
      startingSessions--;
      reserved = false;
      sending = true;
      return await sendCliTurn(entry, handoff(args.prompt, identity), identity, scope, extra, turn);
    } catch (error) {
      if (!sending) {
        error.code ??= "ANTIGRAVITY_CLI_START_FAILED";
        error.phase ??= "startup";
        error.deliveryState = "not_sent";
      }
      if (error.deliveryState !== "unknown") {
        for (const [id, entry] of sessions) if (entry.session === session) sessions.delete(id);
        await session?.close();
      }
      throw error;
    } finally {
      if (reserved) startingSessions--;
      resumingSessions.delete(args.conversationId);
      if (releaseLease) {
        if (!session?.child || session.exited) releaseLease();
        else session.child.once("close", releaseLease);
      }
    }
  }, { component: "antigravity-bridge", operation: "start_antigravity_cli_session" }, { recheckReceipt });
  return waitForDelivery(dispatched, { surface: "cli", requestId: args.requestId, identity, waitSec: args.waitSec, extra });
});

register("read_antigravity_delivery", "Read a receipt after sending. Do not use this tool as a preflight for a new requestId. Desktop accepted means native acceptance. Only reply_received confirms a correlated final reply. Pass waitSec to wait for completion without polling. Never resend after an uncertain outcome.", { surface: z.enum(["desktop", "cli"]), requestId: requestIdSchema, waitSec: waitSecSchema }, true, async (args, extra) => {
  const identity = await sender(extra);
  const initial = await readOwnedReceipt(args.surface, args.requestId, identity, extra);
  return waitForDelivery(initial, { surface: args.surface, requestId: args.requestId, identity, waitSec: args.waitSec, extra });
});

register("close_antigravity_cli_session", "Close an idle bridge-owned CLI session belonging to the caller.", { conversationId: z.string().uuid() }, false, async ({ conversationId }, extra) => {
  const identity = await sender(extra);
  const entry = sessions.get(conversationId);
  if (!entry || !sameSender(entry.sender, identity)) throw preflightFailure("ANTIGRAVITY_SESSION_OWNER_MISMATCH", "CLI session is not owned by this sender");
  verifyProjectScope(identity.cwd, entry.session.read().cwd);
  if (deliveries.turnCount(conversationId) || ["running", "starting"].includes(entry.session.read().status)) throw preflightFailure("ANTIGRAVITY_SESSION_BUSY", "Wait for active and queued CLI deliveries before closing");
  const closed = await entry.session.close();
  if (closed.status !== "closing") sessions.delete(conversationId);
  return { closed: closed.status !== "closing", conversationId, status: closed.status };
});

let stopping = false;
async function stop() {
  if (stopping) return;
  stopping = true;
  await Promise.allSettled([...sessions.values()].map(({ session }) => session.close()));
  await stopProcessInspectors();
  await server.close();
}
await server.connect(new StdioServerTransport());
const shutdown = exitWhenClientCloses({ prepare: () => { draining = true; }, busy: () => startingSessions || deliveries.active.size ? "Antigravity deliveries are still active" : null, stop });
for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => { void shutdown.close(signal); });
reload.listen();
