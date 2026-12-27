#!/usr/bin/env node
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { LineBuffer } from "./ipc-frames.mjs";

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

import {
  MAX_REQUEST_FRAME_BYTES,
  MAX_RESPONSE_FRAME_BYTES,
  responseTooLargeError,
  NATIVE_DISPATCH_METHOD,
  NativeToolsClient,
  NativeDesktopRelay,
  NativeRelayError,
  RELAY_PROTOCOL_VERSION,
  ACCOUNT_RELAY_PROTOCOL_VERSION,
  checkRelayAccount,
  codexAccountName,
  codexHome,
  accountRelaySocketPath,
  relayAccountContext,
  relaySocketPath,
  resolveRelayThreadId,
  desktopTaskSocketPath,
  desktopTasksConfigured,
  validateDesktopOperation,
  decodeNativeToolResult,
  confirmsNativeMessage,
} from "./native-relay.mjs";
import { IS_WINDOWS, PLATFORM_LABEL } from "./platform.mjs";
import { exitForVersionRequest } from "./cli-version.mjs";
import { accountIdentity, assertAccountIdentity, readBridgeAccounts } from "./bridge-account-context.mjs";
import { createReloadControl, drainPendingAccepts, exitWhenClientCloses } from "./reload-control.mjs";
import { createRuntimeState } from "./runtime-state.mjs";
import { hardenedBridgeEnabled } from "./hardened-root-policy.mjs";
import { protectCurrentUserPipe } from "./windows-pipe-acl.mjs";
import { createHardenedRootPolicy } from "./hardened-root-policy.mjs";
import { releasePrivateSocketLinks, removeRelayFile, relayFileIdentity, staleSocketIdentity, verifyRelaySocketMode } from "./native-relay-files.mjs";

import { NativeCreationReceipts, creationIdValid, persistCreationOutcome } from "./native-creation-receipts.mjs";
import { UNASSIGNED_WORKSPACE_GRACE_MS } from "./thread-delivery.mjs";
import { registerRemoteCodexTools } from "./remote-codex-tools.mjs";
import { remoteCodexSocketPath, remoteDeliveryReceipts, remoteNativeAdapter, remoteRequestResponse } from "./remote-codex.mjs";

exitForVersionRequest(import.meta.url);

const VERSION = "3.1.0";
const log = (msg) => process.stderr.write(`[native-relay] ${msg}\n`);

function errorResponse(code, message, sent, details) {
  const size = code === "RESPONSE_TOO_LARGE" && details ? { boundary: details.boundary, bytes: details.bytes, limit: details.limit } : {};
  return { ok: false, v: RELAY_PROTOCOL_VERSION, error: { code, message, ...size, ...(sent === false ? { sent: false } : {}) } };
}

const RELAY_RELOADING_REFUSAL = Object.freeze({ code: "RELAY_RELOADING", message: "The native relay is reloading; no message was sent" });
const RELAY_STOPPING_REFUSAL = Object.freeze({ code: "RELAY_STOPPING", message: "The native relay is shutting down; no message was sent" });

function boundRequest(payload) {
  return payload?.v === ACCOUNT_RELAY_PROTOCOL_VERSION;
}

function accountCreationReceipts(env) {
  const home = codexHome(env);
  const legacyDirectory = codexAccountName(env) ? path.join(path.dirname(home), ".codex", "bridge-native-creations") : undefined;
  return new NativeCreationReceipts({ directory: path.join(home, "bridge-native-creations"), legacyDirectory });
}

function validProtocol(payload) {
  return boundRequest(payload) ? Object.hasOwn(payload, "accountContext") : (payload?.v === undefined || payload.v === RELAY_PROTOCOL_VERSION) && !Object.hasOwn(payload, "accountContext");
}

async function checkAccountContext(payload, assertAccount) {
  const accounts = relayAccountContext(payload.accountContext);
  if (boundRequest(payload) && !accounts) throw new NativeRelayError("Protocol 2 requires the original account context", "RELAY_BAD_REQUEST");
  if (accounts) await assertAccount(accounts);
  return accounts;
}

/**
 * A JSON-RPC error arrives with a numeric code, and passing that straight back
 * would put `-32601` in a field whose other values read `RELAY_TIMEOUT`. Only a
 * string code from this project's own errors is carried through.
 */
function errorCode(err) {
  return typeof err?.code === "string" ? err.code : "NATIVE_DISPATCH_FAILED";
}

export function createNativeScopeAuthorizer({ dispatchDesktop, env = process.env } = {}) {
  const roots = createHardenedRootPolicy(env);
  if (typeof dispatchDesktop !== "function") throw new Error("Native metadata dispatcher is required");
  const call = async (executorThreadId, operation, arguments_, accountContext) => decodeNativeToolResult(await dispatchDesktop({ executorThreadId, operation, arguments: arguments_ }, { accountContext }));
  const fail = (message) => { throw new NativeRelayError(message, "NATIVE_SCOPE_UNVERIFIED"); };
  const projectRecord = (project) => {
    if (project?.projectKind !== "local" || project.hostId !== "local" || typeof project.projectId !== "string" || !project.projectId) return null;
    try {
      return { project, projectId: project.projectId, root: roots.capture(project.path, "Saved project directory") };
    } catch {
      return null;
    }
  };
  const projectsFor = async (executorThreadId, accountContext) => {
    const result = await call(executorThreadId, "list_projects", {}, accountContext);
    if (!Array.isArray(result?.projects)) fail("Native project metadata is unavailable");
    const projects = result.projects.map(projectRecord).filter(Boolean);
    return projects.filter((candidate) =>
      projects.filter((other) => other.projectId === candidate.projectId).length === 1
      && projects.filter((other) => other.root.path === candidate.root.path).length === 1);
  };
  const validateThread = (thread, threadId, projects, awaitingProject) => {
    if (thread?.id !== threadId || thread.kind !== "codex" || thread.hostId !== "local") fail("Native task metadata does not prove the exact allowed local task");
    if (awaitingProject) {
      if (thread.projectId !== undefined && thread.projectId !== awaitingProject.projectId) fail("Native creation project identity changed");
      if (typeof thread.cwd === "string" && path.isAbsolute(thread.cwd) && path.parse(thread.cwd).root === thread.cwd) return null;
    }
    const root = roots.capture(thread.cwd, "Native task working directory");
    const matching = projects.filter((project) => project.root.path === root.path);
    if (awaitingProject && !matching.length && thread.projectId === awaitingProject.projectId) {
      const relative = path.relative(awaitingProject.root.path, root.path);
      if (relative && relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative)) return null;
    }
    if (matching.length !== 1) fail("Native task does not map to exactly one allowed local saved project");
    if (thread.projectId !== undefined && thread.projectId !== matching[0].projectId) fail("Native task project identity conflicts with its saved project directory");
    return { threadId, kind: thread.kind, hostId: thread.hostId, root, projectId: matching[0].projectId };
  };
  const threadFor = async (executorThreadId, threadId, accountContext, projects, awaitingProject) => {
    if (typeof threadId !== "string" || !threadId) fail("Operation has no target task");
    const result = await call(executorThreadId, "read_thread", { threadId, hostId: "local", includeTurns: false }, accountContext);
    return validateThread(result?.thread, threadId, projects, awaitingProject);
  };
  const targetIds = (operation, args, targetThreadId) => {
    if (["read_thread", "send_message_to_thread", "navigate_to_codex_page", "set_thread_title"].includes(operation)) return [targetThreadId ?? args?.threadId];
    if (operation === "wait_threads") {
      if (!Array.isArray(args?.targets) || !args.targets.length) fail("Wait targets are not verifiable");
      const ids = args.targets.map((target) => target?.threadId);
      if (ids.some((id) => typeof id !== "string" || !id) || new Set(ids).size !== ids.length) fail("Wait targets must be distinct exact task ids");
      return ids;
    }
    return [];
  };
  const contextFor = async ({ executorThreadId, targetThreadId, operation, arguments: args, accountContext }) => {
    const projects = await projectsFor(executorThreadId, accountContext);
    const executor = await threadFor(executorThreadId, executorThreadId, accountContext, projects);
    if (operation === "wait_threads" && targetIds(operation, args, targetThreadId).includes(executorThreadId)) {
      fail("The native wait operation cannot target its calling executor task");
    }
    const targets = [];
    for (const id of targetIds(operation, args, targetThreadId)) targets.push(await threadFor(executorThreadId, id, accountContext, projects));
    if (operation === "create_thread") {
      const requested = args?.target?.type === "project" ? args.target.projectId : null;
      const matching = projects.filter((project) => project.projectId === requested);
      if (matching.length !== 1 || args?.target?.environment?.type !== "local") fail("Creation target is not the exact allowed saved local project");
      return { executor, targets, requestedProject: matching[0], projects };
    }
    return { executor, targets, requestedProject: null, projects };
  };
  const compare = (expected, current) => {
    if (!expected) return;
    roots.recheck(expected.executor.root, "Relay executor working directory");
    if (expected.executor.threadId !== current.executor.threadId || expected.executor.projectId !== current.executor.projectId
        || expected.executor.root.path !== current.executor.root.path) fail("Relay executor identity changed while the operation was pending");
    if (expected.targets.length !== current.targets.length) fail("Native target set changed while the operation was pending");
    for (let index = 0; index < expected.targets.length; index += 1) {
      const before = expected.targets[index];
      const after = current.targets[index];
      roots.recheck(before.root, "Native target working directory");
      if (before.threadId !== after.threadId || before.kind !== after.kind || before.hostId !== after.hostId
          || before.projectId !== after.projectId || before.root.path !== after.root.path) fail("Native target identity changed while the operation was pending");
    }
    if (expected.requestedProject) {
      roots.recheck(expected.requestedProject.root, "Creation project directory");
      if (!current.requestedProject || expected.requestedProject.projectId !== current.requestedProject.projectId
          || expected.requestedProject.root.path !== current.requestedProject.root.path) fail("Creation project identity changed while the operation was pending");
    }
  };
  const filterProjects = (result, current) => {
    if (!Array.isArray(result?.projects)) fail("Native project list result is invalid");
    const allowed = new Map(current.projects.map((project) => [project.projectId, project]));
    return { projects: result.projects.filter((project) => {
      const scope = projectRecord(project);
      const expected = scope && allowed.get(scope.projectId);
      return Boolean(expected && expected.root.path === scope.root.path);
    }) };
  };
  const filterThreads = (result, current) => {
    if (!Array.isArray(result?.threads) || !Array.isArray(result?.pinnedThreads)) fail("Native thread list result is invalid");
    const seen = new Set();
    const filter = (rows) => rows.filter((thread) => {
      if (typeof thread?.id !== "string" || seen.has(thread.id)) return false;
      try {
        validateThread(thread, thread.id, current.projects);
        seen.add(thread.id);
        return true;
      } catch {
        return false;
      }
    });
    return { pinnedThreads: filter(result.pinnedThreads), threads: filter(result.threads) };
  };
  const filterWait = (result, current) => {
    if (typeof result?.timedOut !== "boolean" || !Array.isArray(result?.polls)) fail("Native wait result is invalid");
    const allowed = new Map(current.targets.map((target) => [target.threadId, target]));
    const checkReturnedBinding = (row, target) => {
      // Native wait rows may omit these fields; explicit contradictions cannot
      // override the independently reread target binding.
      if ((row.kind !== undefined && row.kind !== target.kind)
          || (row.projectId !== undefined && row.projectId !== target.projectId)) fail("Native wait result contradicts the selected task identity");
      if (row.cwd !== undefined) {
        const returned = roots.capture(row.cwd, "Native wait result working directory");
        if (returned.path !== target.root.path || returned.identity !== target.root.identity) fail("Native wait result contradicts the selected task directory");
      }
    };
    const seen = new Set();
    const polls = result.polls.filter((poll) => {
      const id = poll?.thread?.id;
      if (typeof id !== "string" || poll?.thread?.hostId !== "local" || !allowed.has(id) || seen.has(id)) return false;
      checkReturnedBinding(poll.thread, allowed.get(id));
      seen.add(id);
      return true;
    });
    const wake = result.wake && typeof result.wake === "object"
      && result.wake.hostId === "local" && allowed.has(result.wake.threadId)
      ? result.wake : null;
    if (wake) checkReturnedBinding(wake, allowed.get(wake.threadId));
    return { timedOut: result.timedOut, wake, polls };
  };
  return async (request) => {
    try {
      const current = await contextFor(request);
      compare(request.expected, current);
      if (request.phase !== "return") return current;
      const result = request.result;
      if (request.operation === "list_projects") return { ...current, result: filterProjects(result, current) };
      if (request.operation === "list_threads") return { ...current, result: filterThreads(result, current) };
      if (request.operation === "wait_threads") return { ...current, result: filterWait(result, current) };
      if (request.operation === "read_thread") {
        const returned = validateThread(result?.thread, request.targetThreadId ?? request.arguments?.threadId, current.projects);
        const selected = current.targets[0];
        if (!selected || returned.projectId !== selected.projectId || returned.root.path !== selected.root.path
            || returned.root.identity !== selected.root.identity) fail("Native read result does not match the selected task binding");
      }
      if (request.operation === "create_thread") {
        const createdId = result?.threadId;
        if (typeof createdId !== "string" || !createdId.trim()) throw new NativeRelayError("Native creation did not return a confirmed task id; inspect the existing outcome before any further creation", "NATIVE_DELIVERY_UNCONFIRMED");
        if (result.hostId !== undefined && result.hostId !== "local") fail("Native creation result does not identify the requested local host");
        if (createdId === request.executorThreadId || result.conversationId !== undefined && result.conversationId !== createdId ||
            result.projectId !== undefined && result.projectId !== current.requestedProject.projectId) fail("Native creation result has contradictory task or project identity");
        const created = await threadFor(request.executorThreadId, createdId, request.accountContext, current.projects,
          request.allowUnassigned ? current.requestedProject : undefined);
        roots.recheck(current.requestedProject.root, "Creation project directory");
        if (!created) return { awaitingWorkspace: true };
        if (created.projectId !== current.requestedProject.projectId || created.root.path !== current.requestedProject.root.path
            || created.root.identity !== current.requestedProject.root.identity) fail("Created task does not belong to the requested saved project");
      }
      return { ...current, result };
    } catch (error) {
      if (typeof error?.code === "string") throw error;
      fail(error?.message ?? String(error));
    }
  };
}

/**
 * The whole request handler, kept free of sockets and of the MCP connection so
 * the rules it enforces can be tested against a stub dispatcher rather than
 * against a running Codex Desktop.
 */
export async function handleRelayRequest(
  payload,
  { dispatch, dispatchDesktop, resolveExecutor = resolveRelayThreadId, env = process.env, assertAccount = identity => checkRelayAccount(identity, env), authorize, creationReceipts = accountCreationReceipts(env), strict = hardenedBridgeEnabled(env) } = {},
) {
  if (strict && (!boundRequest(payload) || !validProtocol(payload))) return errorResponse("RELAY_BAD_REQUEST", "Hardened relay accepts only protocol 2 requests with account context", false);
  if (strict && typeof authorize !== "function") return errorResponse("NATIVE_SCOPE_UNVERIFIED", "Hardened relay requires verified current native project and task metadata; no dispatch was attempted", false);
  if (payload && typeof payload === "object" && Object.hasOwn(payload, "operation")) {
    return handleDesktopRequest(payload, { dispatchDesktop, resolveExecutor, env, assertAccount, authorize, creationReceipts, strict });
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload) ||
      Object.keys(payload).some((key) => !["v", "targetThreadId", "message", "accountContext"].includes(key)) || !validProtocol(payload)) {
    return errorResponse("RELAY_BAD_REQUEST", "expected a relay request with targetThreadId and message");
  }
  const targetThreadId = typeof payload?.targetThreadId === "string" ? payload.targetThreadId.trim() : "";
  const message = typeof payload?.message === "string" ? payload.message : "";

  if (!targetThreadId) return errorResponse("RELAY_BAD_REQUEST", "targetThreadId must be a non-empty string");
  if (!message.trim()) return errorResponse("RELAY_BAD_REQUEST", "message must be a non-empty string");

  let executorThreadId;
  let accountContext;
  try {
    accountContext = await checkAccountContext(payload, assertAccount);
    executorThreadId = resolveExecutor(env).threadId;
    var authorization;
    if (strict) authorization = await authorize({ executorThreadId, targetThreadId, operation: "send_message_to_thread", accountContext });
  } catch (err) {
    return errorResponse(errorCode(err), err.message, false, err);
  }

  /**
   * Codex validates the executor thread, so a destination that is also the
   * executor would be dispatched rather than refused - and the message would
   * land in the relay thread instead of the thread the human is watching.
   * Nothing downstream can tell those two apart afterwards.
   */
  if (executorThreadId === targetThreadId) {
    return errorResponse(
      "RELAY_BAD_REQUEST",
      `${targetThreadId} is the relay's own executor thread, not a destination. Bind the thread you are watching in Codex Desktop.`,
    );
  }

  let dispatched = false;
  try {
    const result = await dispatch({ executorThreadId, targetThreadId, message }, {
      accountContext,
      ...(strict ? { beforeSend: () => authorize({ executorThreadId, targetThreadId, operation: "send_message_to_thread", accountContext, phase: "write", expected: authorization }) } : {}),
    });
    dispatched = true;
    if (strict) await authorize({ executorThreadId, targetThreadId, operation: "send_message_to_thread", accountContext, phase: "return", expected: authorization, result });
    if (result?.success !== true || result?.isError === true) {
      const detail = typeof result?.error === "string" ? result.error : result?.error?.message;
      return errorResponse("NATIVE_DISPATCH_FAILED", detail ?? "Codex Desktop did not confirm successful native dispatch");
    }
    if (!confirmsNativeMessage(result, targetThreadId)) return errorResponse("NATIVE_DELIVERY_UNCONFIRMED", "Codex Desktop returned an inconsistent acknowledgement. Inspect the original thread before retrying.");
    return { ok: true, v: boundRequest(payload) ? ACCOUNT_RELAY_PROTOCOL_VERSION : RELAY_PROTOCOL_VERSION, targetThreadId, executorThreadId, result: result ?? null };
  } catch (err) {
    return errorResponse(errorCode(err), err?.message ?? String(err), !dispatched && err?.sent === false && err?.reachedCompanion !== true ? false : undefined, err);
  }
}

async function handleDesktopRequest(payload, { dispatchDesktop, resolveExecutor, env, assertAccount, authorize, creationReceipts, strict = hardenedBridgeEnabled(env) }) {
  if (strict && !boundRequest(payload)) return errorResponse("RELAY_BAD_REQUEST", "Hardened relay accepts only protocol 2 Desktop operations", false);
  if (Array.isArray(payload) || ![RELAY_PROTOCOL_VERSION, ACCOUNT_RELAY_PROTOCOL_VERSION].includes(payload.v) || !validProtocol(payload) ||
      Object.keys(payload).some((key) => !["v", "operation", "arguments", "accountContext", "creationReceiptId"].includes(key))) {
    return errorResponse("RELAY_BAD_REQUEST", "expected an allowlisted Desktop operation");
  }
  let dispatched = false;
  try {
    validateDesktopOperation(payload.operation, payload.arguments);
    if (payload.creationReceiptId !== undefined && (payload.operation !== "create_thread" || !boundRequest(payload) || !creationIdValid(payload.creationReceiptId))) throw new NativeRelayError("Invalid creation receipt binding", "RELAY_BAD_REQUEST");
    let accountContext;
    try {
      accountContext = await checkAccountContext(payload, assertAccount);
    } catch (error) {
      return errorResponse(errorCode(error), error.message, false, error);
    }
    if (typeof dispatchDesktop !== "function") {
      return errorResponse("NATIVE_OPERATION_UNAVAILABLE", "This companion does not support Desktop operations; reload the native relay");
    }
    const executorThreadId = resolveExecutor(env).threadId;
    if (payload.operation === "get_creation_receipt") {
      if (!accountContext) throw new NativeRelayError("Creation receipts require bound accounts", "RELAY_BAD_REQUEST");
      let row = creationReceipts.read(payload.arguments.receiptId, accountContext, payload.arguments.requestHash);
      if (row && row.executorThreadId !== executorThreadId) throw new NativeRelayError("Creation receipt executor changed", "NATIVE_SCOPE_UNVERIFIED");
      const original = row ? { executorThreadId, operation: "create_thread", arguments: row.args, accountContext } : { executorThreadId, operation: "list_projects", arguments: {}, accountContext };
      if (row?.workspaceCheck) {
        const { workspaceCheck, ...reservation } = row;
        const elapsed = Date.now() - workspaceCheck.startedAt;
        if (!strict || row.state !== "pending" || !workspaceCheck.expected?.requestedProject ||
            !Number.isSafeInteger(elapsed) || elapsed < 0 || elapsed >= UNASSIGNED_WORKSPACE_GRACE_MS) {
          throw new NativeRelayError("Native creation workspace could not be verified within the assignment window. Inspect the existing task before continuing.", "NATIVE_SCOPE_UNVERIFIED");
        }
        const checked = await authorize({ ...original, phase: "return", expected: workspaceCheck.expected, result: workspaceCheck.result, allowUnassigned: true });
        if (!checked?.awaitingWorkspace) {
          if (!checked?.result || checked.result.threadId !== workspaceCheck.result.threadId) throw new NativeRelayError("Native creation identity changed", "NATIVE_SCOPE_UNVERIFIED");
          await assertAccount(accountContext);
          row = { ...reservation, state: "completed", result: checked.result };
          persistCreationOutcome(creationReceipts, row);
        }
      } else if (strict) {
        const initial = await authorize(original);
        if (row?.state === "completed") await authorize({ ...original, phase: "return", expected: initial, result: row.result });
      }
      await assertAccount(accountContext);
      return { ok: true, v: payload.v, operation: payload.operation, executorThreadId,
        result: { status: row?.state ?? "missing", ...(row?.state === "completed" ? { result: row.result } : {}), ...(row?.state === "failed" ? { error: row.error } : {}) } };
    }
    const request = { executorThreadId, targetThreadId: payload.arguments?.threadId, operation: payload.operation, arguments: payload.arguments, accountContext };
    const authorization = strict ? await authorize(request) : null;
    if (payload.operation === "send_message_to_thread" && payload.arguments.threadId === executorThreadId) {
      return errorResponse("RELAY_BAD_REQUEST", "The relay executor cannot receive its own relayed message");
    }
    if (payload.operation === "navigate_to_codex_page" && payload.arguments.threadId === executorThreadId) {
      return errorResponse("RELAY_BAD_REQUEST", "The internal relay executor has no user conversation to open");
    }
    // Reserve before dispatch. A disconnected caller must not discard a late
    // result, and even identical duplicate writes must not dispatch twice.
    const creation = payload.creationReceiptId ? creationReceipts.reserve(payload.creationReceiptId, payload.arguments, accountContext, executorThreadId) : null;
    let nativeResult;
    try { nativeResult = await dispatchDesktop({
      executorThreadId,
      operation: payload.operation,
      arguments: payload.arguments,
    }, {
      accountContext,
      ...(strict ? { beforeSend: () => authorize({ ...request, phase: "write", expected: authorization }) } : {}),
    });
    dispatched = true;
    const decoded = decodeNativeToolResult(nativeResult);
    const checked = strict ? await authorize({ ...request, phase: "return", expected: authorization, result: decoded, allowUnassigned: Boolean(creation) }) : null;
    if (creation) {
      await assertAccount(accountContext);
      if (checked?.awaitingWorkspace) {
        const { executor, requestedProject } = authorization;
        const expected = { executor, targets: [], requestedProject: { projectId: requestedProject.projectId, root: requestedProject.root } };
        persistCreationOutcome(creationReceipts, { ...creation, workspaceCheck: { expected, result: decoded, startedAt: Date.now() } });
        return errorResponse("NATIVE_DELIVERY_UNCONFIRMED", "Desktop has not assigned the verified project yet. Check the original creation receipt. Do not resend.");
      }
      persistCreationOutcome(creationReceipts, { ...creation, state: "completed", result: checked?.result ?? decoded });
    }
    return {
      ok: true,
      v: boundRequest(payload) ? ACCOUNT_RELAY_PROTOCOL_VERSION : RELAY_PROTOCOL_VERSION,
      operation: payload.operation,
      executorThreadId,
      result: checked?.result ?? decoded,
    };
    } catch (error) {
      if (creation) {
        persistCreationOutcome(creationReceipts, { ...creation, state: "failed", error: { code: errorCode(error), message: error.message } });
      }
      throw error;
    }
  } catch (err) {
    return errorResponse(errorCode(err), err?.message ?? String(err), !dispatched && err?.sent === false && err?.reachedCompanion !== true ? false : undefined, err);
  }
}

/**
 * Listens on a private local socket or Windows named pipe and answers one NDJSON line per request.
*
 * POSIX sockets are mode 0600 inside the Codex home directory. Windows uses the
 * Claude-compatible local named-pipe namespace instead of a filesystem mode.
 */
export class RelaySocketServer {
  constructor({
    env = process.env,
    socketPath,
    dispatch,
    dispatchDesktop,
    resolveExecutor = () => resolveRelayThreadId(env),
    assertAccount = identity => checkRelayAccount(identity, env),
    authorize,
    creationReceipts = accountCreationReceipts(env),
    requireAccountContext = false,
    requestHandler,
    strict = hardenedBridgeEnabled(env),
    protectSocket = protectCurrentUserPipe,
    restrictSocket = (target, expected) => {
      if (!IS_WINDOWS) verifyRelaySocketMode(target, expected);
    },
    signalExit = true,
    log: logFn = () => {},
  } = {}) {
    this.env = env;
    this.socketPath = socketPath;
    this.dispatch = dispatch;
    this.dispatchDesktop = dispatchDesktop;
    this.resolveExecutor = resolveExecutor;
    this.assertAccount = assertAccount;
    this.authorize = authorize;
    this.creationReceipts = creationReceipts;
    this.requireAccountContext = requireAccountContext;
    this.requestHandler = requestHandler;
    this.strict = strict;
    this.protectSocket = protectSocket;
    this.restrictSocket = restrictSocket;
    this.log = logFn;
    this.signalExit = signalExit;
    this.server = null;
    this.started = false;
    this.connections = new Set();
    this.handlers = new Set();
    this.accepting = true;
    this.refusal = RELAY_RELOADING_REFUSAL;
    this.closed = Promise.resolve();
    this.processHandlers = new Map();
    this.aclReady = !IS_WINDOWS || !strict;
    this.provisionalSockets = new Set();
    this.startGeneration = 0;
    this.startPromise = null;
    this.withdrawn = false;
    this.boundIdentity = null;
  }

  withdraw() {
    if (!this.started || IS_WINDOWS || this.withdrawn || !this.#ownsPublicPath()) return;
    this.withdrawn = true;
    try { fs.rmSync(this.socketPath, { force: true }); } catch {}
  }

  start() {
    if (this.started) return this.socketPath;
    if (this.startPromise) return this.startPromise;
    const starting = this.#startOnce();
    const shared = starting.finally(() => {
      if (this.startPromise === shared) this.startPromise = null;
    });
    this.startPromise = shared;
    return shared;
  }

  async #startOnce() {
    if (!IS_WINDOWS) fs.mkdirSync(path.dirname(this.socketPath), { recursive: true });

    const generation = ++this.startGeneration;
    this.withdrawn = false;
    this.boundIdentity = null;
    this.aclReady = !IS_WINDOWS || !this.strict;
    this.server = net.createServer((socket) => this.#handleConnection(socket));
    await this.#listen({ replaceStale: true });

    /**
     * The file mode is the whole security boundary, so a socket whose mode
     * could not be set is not a degraded relay - it is an open one. Refuse it
     * and let the caller fall back to the app-server path, rather than serving
     * thread writes on an address anyone can open.
     */
    try {
      if (IS_WINDOWS && this.strict) {
        await this.protectSocket(this.socketPath);
        if (generation !== this.startGeneration) throw new Error("Windows pipe ACL startup was cancelled");
        this.aclReady = true;
        for (const provisional of this.provisionalSockets) provisional.destroy();
        this.provisionalSockets.clear();
      } else this.restrictSocket(this.socketPath, this.boundIdentity);
      if (generation !== this.startGeneration) throw new Error("Relay socket startup was cancelled");
    } catch (err) {
      this.aclReady = !IS_WINDOWS || !this.strict;
      for (const socket of this.provisionalSockets) socket.destroy();
      this.provisionalSockets.clear();
      if (!IS_WINDOWS && this.boundIdentity && this.#ownsPublicPath()) {
        try { fs.rmSync(this.socketPath, { force: true }); } catch {}
      }
      this.boundIdentity = null;
      await this.#closeServer();
      throw new Error(`refusing to serve on ${this.socketPath}: its mode could not be restricted (${err.message})`);
    }
    this.started = true;

    for (const signal of this.signalExit ? ["SIGINT", "SIGTERM"] : []) {
      const handler = () => {
        this.stop();
        process.exit(0);
      };
      this.processHandlers.set(signal, handler);
      process.on(signal, handler);
    }
    const onExit = () => this.stop();
    this.processHandlers.set("exit", onExit);
    process.on("exit", onExit);

    this.log(`relay socket listening on ${this.socketPath}`);
    return this.socketPath;
  }

  #closeServer() {
    const server = this.server;
    return new Promise((resolve) => {
      if (!server) return resolve();
      try {
        if (!server.listening) return resolve();
        server.close(() => resolve());
      } catch {
        resolve();
      }
    });
  }

  /**
   * A companion killed with SIGKILL leaves its socket file behind, and the next
   * one then fails to bind a path nothing is listening on. Removing it blindly
   * would be worse: Codex Desktop can launch more than one companion, and the
   * second would silently steal the address from the first. So an in-use path
   * is probed - a refused connection means the owner is gone and the file is
   * swept, an accepted one means a live companion already has the socket and
   * this process leaves it alone.
   */
  #bind(target) {
    return new Promise((resolve, reject) => {
      this.server.once("error", reject);
      const previousMask = IS_WINDOWS ? null : process.umask(0o177);
      try {
        this.server.listen(target, () => {
          this.server.off("error", reject);
          resolve();
        });
      } finally {
        if (previousMask !== null) process.umask(previousMask);
      }
    });
  }

  #ownsPublicPath() {
    if (!this.boundIdentity) return false;
    try {
      const current = fs.lstatSync(this.socketPath, { bigint: true });
      return current.dev === this.boundIdentity.dev && current.ino === this.boundIdentity.ino;
    } catch { return false; }
  }

  async #listenLinked(replaceStale) {
    const privatePath = path.join(path.dirname(this.socketPath), `.${randomBytes(6).toString("hex")}.sock`);
    try { await this.#bind(privatePath); }
    catch (error) {
      if (["ENAMETOOLONG", "EINVAL"].includes(error.code)) return false;
      throw error;
    }
    try {
      for (let attempt = 0; ; attempt++) {
        try { fs.linkSync(privatePath, this.socketPath); break; }
        catch (error) {
          if (error.code !== "EEXIST") throw error;
          if (!replaceStale || attempt) throw new Error(`another native relay companion already owns ${this.socketPath}`);
          const stale = staleSocketIdentity(this.socketPath);
          if (stale === null) continue;
          if (await this.#socketIsLive()) throw new Error(`another native relay companion already owns ${this.socketPath}`);
          this.log(`removing the stale relay socket left at ${this.socketPath}`);
          releasePrivateSocketLinks(this.socketPath, stale);
          removeRelayFile(this.socketPath, { expected: stale });
        }
      }
      const identity = fs.lstatSync(this.socketPath, { bigint: true });
      this.boundIdentity = { dev: identity.dev, ino: identity.ino };
    } catch (error) {
      await this.#closeServer();
      throw error;
    } finally {
      fs.rmSync(privatePath, { force: true });
    }
    return true;
  }

  async #listen({ replaceStale }) {
    if (!IS_WINDOWS && await this.#listenLinked(replaceStale)) return;
    try {
      await this.#bind(this.socketPath);
      if (!IS_WINDOWS) this.boundIdentity = relayFileIdentity(this.socketPath, "socket");
    } catch (err) {
      if (err.code !== "EADDRINUSE" || !replaceStale) throw err;
      if (IS_WINDOWS) {
        if (await this.#socketIsLive()) {
          throw new Error(`another native relay companion already owns ${this.socketPath}`);
        }
        await new Promise((resolve) => globalThis.setTimeout(resolve, 100));
        return this.#listen({ replaceStale: false });
      }
      if (await this.#socketIsLive()) {
        throw new Error(`another native relay companion already owns ${this.socketPath}`);
      }
      this.log(`removing the stale relay socket left at ${this.socketPath}`);
      removeRelayFile(this.socketPath);
      await this.#listen({ replaceStale: false });
    }
  }

  #socketIsLive() {
    return new Promise((resolve) => {
      const probe = net.connect({ path: this.socketPath });
      const timer = globalThis.setTimeout(() => done(false), 1000);
      const done = (answer) => {
        globalThis.clearTimeout(timer);
        probe.destroy();
        resolve(answer);
      };
      probe.on("connect", () => done(true));
      probe.on("error", () => done(false));
    });
  }

  async isListening() {
    if (this.startPromise) {
      try { await this.startPromise; } catch { return false; }
      return this.started;
    }
    return this.started || this.#socketIsLive();
  }

  #handleConnection(socket) {
    if (IS_WINDOWS && !this.aclReady) {
      this.provisionalSockets.add(socket);
      socket.once("close", () => this.provisionalSockets.delete(socket));
      socket.once("error", () => {});
      return;
    }
    if (!this.accepting) {
      socket.on("error", () => {});
      socket.setTimeout(5000, () => socket.destroy());
      socket.resume();
      socket.end(`${JSON.stringify(errorResponse(this.refusal.code, this.refusal.message, false))}\n`);
      return;
    }
    const buffer = new LineBuffer();
    let handled = false;
    this.connections.add(socket);
    socket.on("close", () => this.connections.delete(socket));
    socket.setTimeout(30000, () => socket.destroy());
    socket.on("error", (err) => this.log(`relay socket error: ${err.message}`));
    socket.on("data", (chunk) => {
      if (handled) return;
      if (buffer.byteLength + chunk.length > MAX_REQUEST_FRAME_BYTES) {
        handled = true;
        this.#reply(socket, errorResponse("RELAY_MESSAGE_TOO_LARGE", `a relay frame may not exceed ${MAX_REQUEST_FRAME_BYTES} bytes`));
        return;
      }
      const incoming = buffer.read(chunk);
      if (!incoming) return;
      handled = true;
      socket.setTimeout(0);
      const handler = this.#handleLine(socket, incoming.line);
      this.handlers.add(handler);
      void handler.catch((error) => {
        this.log(`relay request failed: ${error.message}`);
        this.#reply(socket, errorResponse("NATIVE_DISPATCH_FAILED", "The native relay request failed before delivery was confirmed"));
      }).finally(() => this.handlers.delete(handler));
    });
  }

  async #handleLine(socket, line) {
    let payload;
    try {
      payload = JSON.parse(line);
    } catch (err) {
      this.#reply(socket, errorResponse("RELAY_BAD_REQUEST", `malformed JSON: ${err.message}`));
      return;
    }
    if (this.requestHandler) {
      this.#reply(socket, await this.requestHandler(payload));
      return;
    }
    if ((this.requireAccountContext || this.strict) && !boundRequest(payload)) {
      this.#reply(socket, errorResponse("RELAY_BAD_REQUEST", "The account relay requires protocol 2 and the original account context", false));
      return;
    }
    const response = await handleRelayRequest(payload, {
      env: this.env,
      dispatch: this.dispatch,
      dispatchDesktop: this.dispatchDesktop,
      resolveExecutor: this.resolveExecutor,
      assertAccount: this.assertAccount,
      authorize: this.authorize,
      strict: this.strict,
      creationReceipts: this.creationReceipts,
    });
    if (!response.ok) this.log(`relay refused ${payload?.targetThreadId ?? "?"}: ${response.error.message}`);
    else this.log(response.operation ? `completed Desktop operation ${response.operation}` : `relayed a message into thread ${response.targetThreadId}`);
    this.#reply(socket, response);
  }

  #reply(socket, response) {
    if (socket.destroyed) return;
    let line = `${JSON.stringify(response)}\n`;
    const bytes = Buffer.byteLength(line, "utf8");
    if (bytes > MAX_RESPONSE_FRAME_BYTES) {
      const error = responseTooLargeError("companion-to-bridge", bytes);
      line = `${JSON.stringify({ ...errorResponse(error.code, error.message, undefined, error), v: response.v })}\n`;
    }
    socket.setTimeout(30000);
    socket.end(line);
  }

  stop() {
    this.startGeneration += 1;
    this.aclReady = !IS_WINDOWS || !this.strict;
    for (const socket of this.provisionalSockets) socket.destroy();
    this.provisionalSockets.clear();
    for (const [event, handler] of this.processHandlers) process.off(event, handler);
    this.processHandlers.clear();
    for (const socket of this.connections) socket.destroy();
    this.connections.clear();
    const server = this.server;
    this.closed = new Promise((resolve) => {
      if (!server) return resolve();
      try { server.close(() => resolve()); }
      catch { resolve(); }
    });
    try {
      if (this.started && !IS_WINDOWS && !this.withdrawn && (!this.boundIdentity || this.#ownsPublicPath())) fs.rmSync(this.socketPath, { force: true });
    } catch {}
    this.started = false;
  }
}

export function startRelayWhenAvailable({ nativeTools, relay, log: logFn = () => {}, retryDelayMs = 250, maxRetryDelayMs = 30000 }) {
  let stopped = false;
  let timer = null;
  let delayMs = retryDelayMs;
  let resolveReady;
  const ready = new Promise((resolve) => { resolveReady = resolve; });
  let pendingAttempt = null;
  let nativeConnected = false;
  const attempt = async () => {
    if (stopped) return;
    nativeConnected = false;
    try {
      await nativeTools.connect();
      nativeConnected = true;
      if (stopped) {
        nativeTools.close();
        return;
      }
      await relay.start();
      if (stopped) {
        relay.stop();
        nativeTools.close();
        return;
      }
      resolveReady(true);
    } catch (err) {
      if (stopped) return;
      if (!nativeConnected) nativeTools.close();
      logFn(`native relay unavailable (${err.message}); retrying in ${delayMs}ms`);
      timer = globalThis.setTimeout(() => {
        timer = null;
        runAttempt();
      }, delayMs);
      timer.unref();
      delayMs = Math.min(delayMs * 2, maxRetryDelayMs);
    }
  };
  const runAttempt = () => {
    const running = attempt();
    pendingAttempt = running;
    void running.finally(() => { if (pendingAttempt === running) pendingAttempt = null; });
    return running;
  };
  const firstAttempt = runAttempt();
  return {
    ready,
    firstAttempt,
    get connected() { return nativeConnected; },
    get busy() { return pendingAttempt !== null; },
    stop() {
      if (stopped) return pendingAttempt ?? Promise.resolve();
      stopped = true;
      globalThis.clearTimeout(timer);
      nativeTools.close();
      relay.stop();
      resolveReady(false);
      return (pendingAttempt ?? Promise.resolve()).then(() => relay.closed);
    },
  };
}

export function createNativeRelayLifecycle({ nativeTools, relays, log: logFn = () => {} }) {
  const servers = [...new Set(relays)];
  let startups = [];
  let ownedSockets = [];
  let stopping = false;
  const deliveryReason = () => {
    if (servers.some((relay) => relay.handlers.size)) return "Native relay requests are still active";
    if (servers.some((relay) => relay.connections.size)) return "Native relay clients are still connected";
    if (nativeTools.pending.size) return "Native Desktop dispatches are still pending";
    return null;
  };
  const inspect = () => {
    const reason = deliveryReason();
    if (reason) return reason;
    if (nativeTools.connecting || startups.some((startup) => startup.busy)) return "Native relay startup is still pending";
    return null;
  };
  const stop = async () => {
    for (const relay of servers) relay.accepting = false;
    const active = startups;
    startups = [];
    await Promise.all(active.map((startup) => startup.stop()));
    for (const relay of servers) relay.stop();
    await Promise.all(servers.map((relay) => relay.closed));
    nativeTools.close();
  };
  const activate = async () => {
    if (stopping) throw new Error("The native relay is shutting down");
    for (const relay of servers) relay.refusal = RELAY_RELOADING_REFUSAL;
    if (startups.length) {
      for (const relay of servers) relay.accepting = true;
      return;
    }
    for (const relay of servers) relay.accepting = true;
    startups = servers.map((relay) => startRelayWhenAvailable({ nativeTools, relay, log: logFn }));
    await Promise.all(startups.map((startup) => startup.firstAttempt));
    const restoredListeners = await Promise.all(servers.map(async (relay, index) =>
      !ownedSockets.includes(relay.socketPath) || startups[index].connected && await relay.isListening()));
    if (restoredListeners.some((available) => !available)) {
      await stop();
      throw new Error("The replacement native relay could not reclaim its listening sockets");
    }
  };
  return {
    inspect,
    deliveryReason,
    activate,
    stop,
    refuseNewDeliveries() {
      stopping = true;
      for (const relay of servers) {
        relay.refusal = RELAY_STOPPING_REFUSAL;
        relay.accepting = false;
      }
    },
    async quiesce() {
      for (const relay of servers) relay.accepting = false;
      const reason = inspect();
      if (reason) throw new Error(reason);
      ownedSockets = servers.filter((relay) => relay.started).map((relay) => relay.socketPath);
      for (const relay of servers) relay.withdraw();
      await drainPendingAccepts();
      const late = inspect();
      await stop();
      if (late) throw new Error(late);
    },
    exportState: () => ({ ownedSockets }),
    restore(payload) {
      if (Object.keys(payload).some((key) => key !== "ownedSockets") || !Array.isArray(payload.ownedSockets)
          || payload.ownedSockets.length > servers.length || new Set(payload.ownedSockets).size !== payload.ownedSockets.length
          || payload.ownedSockets.some((socket) => typeof socket !== "string" || !servers.some((relay) => relay.socketPath === socket))) {
        throw new Error("Native relay listener state does not match this worker");
      }
      ownedSockets = [...payload.ownedSockets];
    },
  };
}

export async function probeRelayDispatch({ env = process.env, timeoutMs = 3000, accounts = () => readBridgeAccounts({ env }), relay = new NativeDesktopRelay({ env, socketPath: desktopTaskSocketPath(env), accountSocketPath: accountRelaySocketPath(env) }) } = {}) {
  try {
    const accountContext = accountIdentity(accounts());
    const response = await relay.requestDesktop("list_projects", {}, {
      timeoutMs,
      ...(accountContext ? { accountContext, beforeSend: () => assertAccountIdentity(accountContext, accounts()) } : {}),
    });
    if (!Array.isArray(response?.result?.projects)) throw new Error("Native Desktop did not return a project list");
    return { ready: true, checkedAt: new Date().toISOString(), scope: "shared-relay-native-dispatch" };
  } catch (error) {
    return { ready: false, checkedAt: new Date().toISOString(), scope: "shared-relay-native-dispatch", code: error.code ?? "NATIVE_HEALTH_CHECK_FAILED", reason: error.message };
  }
}

export function createRelayServers({ nativeTools, env = process.env, signalExit = true, log: logFn = () => {} }) {
  const hardened = hardenedBridgeEnabled(env);
  if (hardened && !desktopTasksConfigured(env)) throw new Error("CODEX_BRIDGE_HARDENED=1 requires CODEX_BRIDGE_DESKTOP_TASKS=1; legacy relay listeners are disabled");
  const dispatch = (args, options) => nativeTools.dispatch(args, options);
  const dispatchDesktop = (args, options) => nativeTools.dispatchDesktop(args, options);
  const shared = { env, signalExit, log: logFn, creationReceipts: accountCreationReceipts(env) };
  const relay = new RelaySocketServer({ socketPath: relaySocketPath(env), dispatch, dispatchDesktop, ...shared });
  const desktopRelay = desktopTaskSocketPath(env) === relay.socketPath ? relay : new RelaySocketServer({ socketPath: desktopTaskSocketPath(env), dispatchDesktop, ...shared });
  const accountRelay = new RelaySocketServer({
    socketPath: accountRelaySocketPath(env),
    requireAccountContext: true,
    strict: hardened,
    dispatch,
    dispatchDesktop,
    authorize: hardened ? createNativeScopeAuthorizer({ dispatchDesktop, env }) : undefined,
    ...shared,
  });
  const strictDesktop = hardened && desktopTasksConfigured(env);
  const remote = { env, relay: remoteNativeAdapter(nativeTools, env), receipts: remoteDeliveryReceipts(env) };
  const remoteRelay = new RelaySocketServer({
    socketPath: remoteCodexSocketPath(env), strict: true,
    requestHandler: (request) => remoteRequestResponse(request, remote),
    ...shared,
  });
  return { relay, desktopRelay, accountRelay, remoteRelay, strictDesktop, relays: strictDesktop ? [accountRelay, remoteRelay] : [relay, desktopRelay, accountRelay, remoteRelay] };
}

/**
 * `import.meta.main` is Node 24 and up, and this project supports Node 22, so
 * the entry point is detected by comparing the resolved argv path instead.
 */
const invokedDirectly =
  Boolean(process.argv[1]) && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (invokedDirectly) {
  const mcp = new McpServer(
    { name: "codex-native-relay", version: VERSION },
    {
      instructions:
        "Companion process for the Codex Desktop native relay. It carries no work of its own: it accepts " +
        "authorized Codex handoffs over SSH and messages from claude-bridge on private local sockets, and asks the Codex Desktop app-server that " +
        "launched it to deliver them into an already-open thread, so that thread keeps its writer lock.",
    },
  );

  const nativeTools = new NativeToolsClient();
  const { relay, desktopRelay, accountRelay, remoteRelay, strictDesktop, relays } = createRelayServers({ nativeTools, signalExit: false, log });
  const runtime = createRuntimeState();
  const lifecycle = createNativeRelayLifecycle({ nativeTools, relays, log });
  const reload = createReloadControl({ entry: "native-relay-companion.mjs", ...lifecycle });
  registerRemoteCodexTools(mcp, { nativeTools, runtime, reload });

  mcp.registerTool(
    "native_relay_status",
    {
      title: "Check the Codex Desktop native relay",
      description:
        "Report the local socket this companion listens on, the executor thread it dispatches through, and " +
        "whether the relay is ready to deliver messages into threads Codex Desktop has open.",
      inputSchema: {},
      annotations: {
        readOnlyHint: true,
        openWorldHint: false,
      },
    },
    async () => reload.run(async () => {
      const listening = await (strictDesktop ? accountRelay : relay).isListening();
      let executor = "(unconfigured)";
      try {
        const resolved = resolveRelayThreadId();
        executor = `${resolved.threadId}  (from ${resolved.source}; internal executor task, opening it in Codex Desktop reports a missing rollout by design)`;
      } catch (err) {
        executor = err.message;
      }
      const nativeDispatch = listening ? await probeRelayDispatch() : { ready: false, reason: "Relay transport is not listening" };
      return {
        structuredContent: { runtime: runtime.status(), nativeDispatch },
        content: [
          {
            type: "text",
            text: [
              `platform:       ${PLATFORM_LABEL} (${process.platform}/${process.arch})`,
              `companion:      codex-native-relay ${VERSION}`,
              `runtime state:  ${runtime.status().current ? "current" : "stale"} (${reload.inspect().phase}, PID ${process.pid})`,
               `relay socket:   ${strictDesktop ? "disabled by hardened Desktop profile" : relay.started ? relay.socketPath : `${relay.socketPath} (${listening ? "shared companion listening" : "not listening"})`}`,
               `desktop tasks:  ${strictDesktop ? "disabled by hardened Desktop profile" : `${desktopRelay.socketPath} (${await desktopRelay.isListening() ? "listening" : "not listening"})`}`,
              `account relay:  ${accountRelay.socketPath} (protocol ${ACCOUNT_RELAY_PROTOCOL_VERSION}, ${await accountRelay.isListening() ? "listening" : "not listening"})`,
              `remote Codex:   ${remoteRelay.socketPath} (${await remoteRelay.isListening() ? "listening" : "not listening"})`,
              `executor:       ${executor}`,
              `dispatch:       ${process.env.CODEX_NATIVE_RELAY_METHOD ?? NATIVE_DISPATCH_METHOD}`,
              `native dispatch: ${nativeDispatch.ready ? "verified (read-only list_projects)" : `unavailable (${nativeDispatch.reason})`}`,
              `native pipe:    ${nativeTools.socketPath ?? "unavailable (requires Codex Desktop)"}`,
            ].join("\n"),
          },
        ],
      };
    }),
  );

  if (!reload.staged) void lifecycle.activate().catch((error) => log(`native relay startup failed: ${error.message}`));
  await mcp.connect(new StdioServerTransport());
  const shutdown = exitWhenClientCloses({ prepare: () => lifecycle.refuseNewDeliveries(), busy: lifecycle.deliveryReason, stop: lifecycle.stop, log });
  mcp.server.onclose = () => { void shutdown.close("MCP transport closed"); };
  let signals = 0;
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, () => { if (++signals > 1) process.exit(1); void shutdown.close(signal); });
  reload.listen();
  log(`ready on ${PLATFORM_LABEL} (${reload.staged ? "relay listeners staged for reload" : `relay listeners starting on ${(strictDesktop ? accountRelay : relay).socketPath}`})`);
}
