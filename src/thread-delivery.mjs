import { NativeDesktopRelay, NativeRelayError, accountRelaySocketPath, desktopTaskSocketPath, desktopTasksConfigured } from "./native-relay.mjs";
import { runTurn } from "./turn.mjs";
import { realpathSync } from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { creationRequestHash } from "./native-creation-receipts.mjs";
import { DesktopTaskReceipts } from "./desktop-task-receipts.mjs";
import { captureCodexRolloutWatermark, inspectCodexNativeTurn, readCodexNativeTurnResponse, readCodexNativeCreationResponse, resolveCodexNativeDispatchResponse } from "./codex-native-response.mjs";
import { captureDesktopProjectScope, recheckProjectScope } from "./project-scope.mjs";
import { repositoryBinding } from "./project-policy.mjs";
import { isRolloutChangedDuringRead, isTransientRolloutRead } from "./rollout-segments.mjs";
import { requireClaudeSenderContext } from "./claude-sender-context.mjs";
import { bridgeDiagnostic } from "./recipient-preflight.mjs";
import { isConfirmedDesktopSend } from "./desktop-send-result.mjs";

const UNCONFIRMED_CODES = new Set(["RELAY_TIMEOUT", "RELAY_DELIVERY_UNCONFIRMED", "NATIVE_DELIVERY_UNCONFIRMED"]);
const BEFORE_DISPATCH_CODES = new Set(["RELAY_RELOADING", "RELAY_STOPPING", "RELAY_UNREACHABLE", "RELAY_MESSAGE_TOO_LARGE", "NATIVE_PIPE_UNAVAILABLE", "BRIDGE_ACCOUNT_UNVERIFIED", "BRIDGE_ACCOUNT_CHANGED"]);

/**
 * Which backend puts a message into a Codex thread.
 *
 * There are two, and they are not interchangeable. The app-server path resumes
 * the thread through a second app-server, which takes the per-thread writer
 * lock - correct for a thread nobody else has open, and guaranteed to fail with
 * `thread <id> already has an active writer` for a thread Codex Desktop is
 * showing. The native path asks Codex Desktop's own app-server to deliver the
 * message, so the app stays the single writer and the thread stays open.
 *
 * Naming the choice here rather than branching inside the relay keeps
 * `claude-bridge` unaware of either mechanism: it asks for delivery and is told
 * which backend did it.
 */
export const NATIVE_BACKEND = "codex-desktop-native";
export const APP_SERVER_BACKEND = "app-server";
export const DESKTOP_TOOL_BUDGET_MS = 40000;
export function desktopCreationBudgetMs({ missingLocal, timeoutSec, platform = process.platform }) {
  const limit = platform === "darwin" && missingLocal ? 120000 : DESKTOP_TOOL_BUDGET_MS;
  return timeoutSec === undefined ? limit : Math.min(timeoutSec * 1000, limit);
}

export const OBSERVATION_UNAVAILABLE_GUIDANCE = "The response could not be verified; this does not establish that delivery or the task failed. Inspect the existing task and this receipt; do not resend the prompt.";
export const WORKSPACE_UNASSIGNED = "DESKTOP_WORKSPACE_UNASSIGNED";
export const UNASSIGNED_WORKSPACE_GRACE_MS = 120000;
const RELEASE_STATUSES = new Set(["completed", "interrupted", "failed"]);
const UNMATCHED_REPLY_GRACE_MS = 3000;
const ROLLOUT_RETRY_DELAYS_MS = [40, 120, 340, 800];
const STALE_PROJECT_LOCK_MS = 300000;
const METADATA_READ_OPTIONS = { includeOutputs: false, maxOutputCharsPerItem: 1 };

function observeCreation(binding) {
  const seen = readCodexNativeCreationResponse(binding);
  if (seen.status !== "unavailable") return seen;
  if (seen.dispatchObserved && /check=lifecycle_completion_count; count=0;/.test(seen.reason)
      || !seen.turnId && /check=rollout_discovery/.test(seen.reason)) {
    return { ...seen, status: "pending" };
  }
  return seen;
}

function unavailableWaitRenderer(error) {
  const cause = error.cause ?? error;
  return cause.code === "NATIVE_DISPATCH_FAILED" &&
    /^(Codex app tool request failed\.?|The app tool call ended before producing a result\.?)$/.test(cause.message);
}

function isFilesystemRoot(value) {
  if (typeof value !== "string" || !path.isAbsolute(value)) return false;
  const resolved = path.resolve(value);
  return path.parse(resolved).root === resolved;
}

function acceptedCreationError(threadId, error) {
  if (error.acceptedCreation) return error;
  return Object.assign(new Error(`Codex Desktop created task ${threadId}, but its post-creation verification failed: ${error.message}. threadId: ${threadId}. Task was accepted; do not resend. Its reply was withheld until the verification error is resolved.`, { cause: error }), { code: "DESKTOP_CREATION_VERIFICATION_FAILED", threadId, acceptedCreation: true });
}

function sameAccountContext(expected, current) {
  return Boolean(expected && current && ["claude", "codex"].every((provider) =>
    typeof expected[provider] === "string" && expected[provider] === current[provider]));
}

const PROJECT_REJECTION_TEXT = {
  kind: "its project kind is not local",
  host: "its host is not local",
  metadata: "its project ID is missing",
  roots: "its saved path and primary root do not both match the selected directory",
};

const projectRejections = (project) => [
  project.projectKind !== "local" && "kind",
  project.hostId !== "local" && "host",
  (typeof project.projectId !== "string" || !project.projectId.trim()) && "metadata",
].filter(Boolean);

export function classifyDesktopProject(projects, cwd, { canonicalize = realpathSync.native, paths = path } = {}) {
  const requested = canonicalize(cwd);
  const resolveSaved = (value, remote = false) => {
    if (typeof value !== "string" || !paths.isAbsolute(value)) return null;
    try { return canonicalize(value); }
    catch { return remote ? value : null; }
  };
  const matches = (value) => value !== null && paths.relative(requested, value) === "";
  const eligible = [];
  const rejected = new Set();
  let uncomparable = 0;
  for (const project of projects) {
    const remote = (project?.projectKind && project.projectKind !== "local") || (project?.hostId && project.hostId !== "local");
    const saved = resolveSaved(project?.path, remote);
    const roots = project?.rootPaths;
    const matchesRoot = (root) => matches(root === project.path ? saved : resolveSaved(root));
    if (!matches(saved)) {
      if (!remote && saved === null) uncomparable += 1;
      if (!remote && Array.isArray(roots) && roots.some(matchesRoot)) rejected.add("roots");
      continue;
    }
    const reasons = projectRejections(project);
    if (!remote && roots != null && (!Array.isArray(roots) || (roots.length && !matchesRoot(roots[0])))) reasons.push("roots");
    if (reasons.length) reasons.forEach((reason) => rejected.add(reason));
    else eligible.push(project);
  }
  if (eligible.length === 1) return { status: "matched", project: eligible[0], reasons: [], uncomparable };
  if (eligible.length) return { status: "ambiguous", reasons: [], uncomparable };
  return { status: rejected.size ? "rejected" : "absent", reasons: [...rejected], uncomparable };
}

function describeProjectMatch({ status, reasons, uncomparable }) {
  if (status === "matched") return "One saved local project matches this exact directory.";
  if (status === "ambiguous") return "More than one saved local project matches this exact directory.";
  const uncompared = uncomparable ? ` ${uncomparable} saved project${uncomparable === 1 ? " was" : "s were"} not compared because the saved path is missing or no longer resolves.` : "";
  if (status === "rejected") return `A saved project has this exact path but is not eligible: ${reasons.map((reason) => PROJECT_REJECTION_TEXT[reason]).join(", ")}.${uncompared}`;
  return `No saved project has this exact path.${uncompared}`;
}

export function savedProjectStatus(projects, cwd, options) {
  let match;
  try { match = classifyDesktopProject(projects, cwd, options); }
  catch { return { status: "unresolved", reasons: [], uncomparable: 0, detail: "The requested directory could not be resolved, so its saved project was not checked." }; }
  const { project, ...summary } = match;
  return { ...summary, ...(project ? { projectId: project.projectId } : {}), detail: describeProjectMatch(match) };
}

export function matchDesktopProject(projects, cwd, options) {
  return requireDesktopProject(classifyDesktopProject(projects, cwd, options), cwd);
}

function requireDesktopProject(match, cwd) {
  if (match.status === "matched") return match.project;
  throw Object.assign(new Error(match.status === "ambiguous"
    ? `Multiple Codex Desktop projects match ${cwd}; keep one saved project for this directory before delegating.`
    : `No saved local Codex Desktop project exactly matches ${cwd}. ${describeProjectMatch(match)} Choose an existing saved project's directory or continue an existing task in this workspace. The bridge will not create a project or substitute a different directory.`), { code: "DESKTOP_PROJECT_UNMATCHED", projectMatch: { status: match.status, reasons: match.reasons, uncomparable: match.uncomparable } });
}

export const RELAY_DOWN_GUIDANCE = "The Codex Desktop native relay is not listening after waiting for silent recovery. On Windows the background relay service keeps it ready whenever Codex Desktop is running, with no conversation open; allow up to 30 seconds after Desktop starts. On macOS it needs a loaded Codex conversation, because Desktop refuses any process it did not launch. Inspect codex_bridge_status and include its diagnostic in a report. Never open an app or an old, new, empty or failed chat to load a relay.";

function relayUnreachable(error) {
  return error?.code === "RELAY_UNREACHABLE" && error.sent === false;
}

export class DesktopTaskDelivery {
  #unsent = new WeakSet();

  constructor({ relay = new NativeDesktopRelay({ socketPath: desktopTaskSocketPath(), accountSocketPath: accountRelaySocketPath() }), security, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)), now = Date.now, receipts = new DesktopTaskReceipts(), beforeRequest, accountContext, senderContext, captureResponse = captureCodexRolloutWatermark, readResponse = readCodexNativeTurnResponse, inspectResponse = inspectCodexNativeTurn, resolveResponse = readResponse === readCodexNativeTurnResponse ? resolveCodexNativeDispatchResponse : null, wakeRelay = null, openProject = null } = {}) {
    this.relay = relay;
    this.security = security;
    this.sleep = sleep;
    this.now = now;
    this.receipts = receipts;
    this.beforeRequest = beforeRequest;
    this.accountContext = accountContext;
    this.senderContext = senderContext;
    this.captureResponse = captureResponse;
    this.readResponse = readResponse;
    this.inspectResponse = inspectResponse;
    this.resolveResponse = resolveResponse;
    this.wakeRelay = wakeRelay;
    this.openProject = openProject;
    this.threadOperations = new Map();
    this.threadWriters = new Map();
  }

  #unassignedSince = new Map();

  senderProjectScope(cwd) {
    if (!this.senderContext) return null;
    const sender = requireClaudeSenderContext(this.senderContext());
    return captureDesktopProjectScope(sender.cwd, cwd);
  }

  async mutationProjectScope(operation, args, { deadline } = {}) {
    if (!this.senderContext) return null;
    if (operation === "create_thread") {
      const listed = await this.request("list_projects", {}, { deadline });
      const projects = listed?.projects?.filter((project) => project?.projectId === args.target?.projectId && project.projectKind === "local" && project.hostId === "local");
      if (projects?.length !== 1) throw new Error("Desktop did not confirm the destination project before creation");
      this.security.assertCwd(projects[0].path);
      if (matchDesktopProject(listed.projects, projects[0].path) !== projects[0]) throw new Error("The Desktop target project changed before creation");
      return this.senderProjectScope(projects[0].path);
    }
    if (!["send_message_to_thread", "set_thread_title", "navigate_to_codex_page"].includes(operation)) return null;
    const inspected = await this.inspect(args.threadId, undefined, { deadline });
    return inspected.projectScope;
  }

  async request(operation, args, options = {}) {
    let relayed = false;
    try { return await this.#request(operation, args, options, (value) => { relayed = value; }); }
    catch (error) {
      if (!relayed) this.#unsent.add(error);
      throw error;
    }
  }

  async #request(operation, args, { deadline, includeRelayContext = false, scopeBinding, creationReceiptId, projectScope: expectedScope, beforeWrite, ackTimeoutMs }, onRelay) {
    try {
      await this.beforeRequest?.({ operation, args });
      if (scopeBinding) this.security.hardenedRoots.recheck(scopeBinding);
      const projectScope = expectedScope ?? await this.mutationProjectScope(operation, args, { deadline });
      if (expectedScope) recheckProjectScope(expectedScope, this.senderProjectScope(expectedScope.recipient.input));
      const accountContext = this.accountContext?.();
      const send = () => {
        const remaining = deadline === undefined ? undefined : deadline - this.now();
        if (remaining !== undefined && remaining <= 0) throw Object.assign(new Error("The bridge's response deadline has elapsed; this operation was not sent"), { code: "DESKTOP_RESPONSE_DEADLINE" });
        onRelay(true);
        return this.relay.requestDesktop(operation, args, {
          ...(remaining === undefined ? {} : { timeoutMs: remaining }),
          ...(ackTimeoutMs === undefined ? {} : { ackTimeoutMs }),
          ...(beforeWrite ? { beforeWrite: () => {
            if (deadline !== undefined && this.now() >= deadline) {
              throw Object.assign(new Error("The Desktop response deadline elapsed before the prompt was dispatched. No prompt was sent."), { code: "DESKTOP_RESPONSE_DEADLINE", sent: false });
            }
            beforeWrite();
          } } : {}),
          ...(this.beforeRequest || projectScope || scopeBinding ? { beforeSend: async () => {
            onRelay(false);
            await this.beforeRequest?.({ operation, args, phase: "write" });
            if (projectScope) {
              recheckProjectScope(projectScope);
              recheckProjectScope(projectScope, await this.mutationProjectScope(operation, args, { deadline }));
            }
            await this.beforeRequest?.({ operation, args, phase: "dispatch" });
            if (scopeBinding) this.security.hardenedRoots.recheck(scopeBinding);
            onRelay(true);
          } } : {}),
          ...(accountContext ? { accountContext } : {}),
          ...(creationReceiptId ? { creationReceiptId } : {}),
        });
      };
      let response;
      try {
        response = await send();
      } catch (error) {
        if (!relayUnreachable(error) || typeof this.wakeRelay !== "function") throw error;
        const socketPath = accountContext ? this.relay.accountSocketPath : this.relay.socketPath;
        if (!await this.wakeRelay({ operation, socketPath, threadId: args?.threadId, deadline })) throw error;
        response = await send();
      }
      return includeRelayContext ? { result: response.result, executorThreadId: response.executorThreadId } : response.result;
    } catch (err) {
      if (err.code === "RESPONSE_TOO_LARGE") throw err;
      if (err.code?.startsWith("PROJECT_SCOPE_") || err.code === "CLAUDE_SENDER_CONTEXT_UNVERIFIED") throw err;
      const guidance = relayUnreachable(err) ? `${RELAY_DOWN_GUIDANCE} ` : "";
      throw new Error(`Codex Desktop operation ${operation} failed: ${String(err.message).replace(/[.\s]+$/, "")}. Desktop-only mode will not start or use an external app-server. ${guidance}Inspect the existing task before retrying a send.`, { cause: err });
    }
  }

  async withThread(threadId, operation, { deadline, onDeadline, readOnly = false } = {}) {
    const previous = readOnly ? null : this.threadWriters.get(threadId);
    const writer = readOnly ? null : Promise.withResolvers();
    const releaseWrite = () => {
      if (!writer) return;
      if (this.threadWriters.get(threadId) === writer.promise) this.threadWriters.delete(threadId);
      writer.resolve();
    };
    if (writer) this.threadWriters.set(threadId, writer.promise);
    let expired = false;
    const current = (previous ?? Promise.resolve()).then(() => {
      if (deadline !== undefined && this.now() >= deadline) expired = true;
      if (expired) throw new Error(`The response deadline elapsed ${previous ? "while another operation held this thread" : "before the operation started"}. No new prompt was sent.`);
      return operation(releaseWrite);
    });
    this.threadOperations.set(current, threadId);
    const cleanup = () => {
      releaseWrite();
      this.threadOperations.delete(current);
    };
    current.then(cleanup, cleanup);
    if (deadline === undefined) return current;
    let timer;
    try {
      return await Promise.race([current, new Promise((_, reject) => {
        timer = setTimeout(() => {
          expired = true;
          reject(new Error("The Desktop response deadline elapsed. A previous operation may still be running; inspect the existing task before sending anything again."));
        }, Math.max(1, deadline - this.now()));
      })]);
    } catch (error) {
      // Preserve confirmed dispatch state while the underlying operation retains its lock.
      if (expired && onDeadline) return onDeadline(error);
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  async status({ cwd } = {}) {
    const accountContext = this.accountContext?.();
    const socketPath = this.relay.status?.({ accountContext })?.socketPath ?? this.relay.socketPath;
    if (this.accountContext && !accountContext) {
      const reason = "The current Claude and Codex accounts could not both be verified. Finish signing in and inspect the account diagnostics before sending work.";
      return { available: false, socketPath, code: "BRIDGE_ACCOUNT_UNVERIFIED", reason, diagnostic: bridgeDiagnostic(new Error(reason), { component: "codex-bridge", operation: "codex_bridge_status", code: "BRIDGE_ACCOUNT_UNVERIFIED", readOnly: true }) };
    }
    try {
      const response = await this.request("list_projects", {});
      if (!Array.isArray(response?.projects)) throw new Error("Desktop returned no project list");
      return { available: true, socketPath, localProjects: response.projects.filter((project) => project.projectKind === "local" && project.hostId === "local").length, ...(cwd ? { targetProject: savedProjectStatus(response.projects, cwd) } : {}) };
    } catch (err) {
      const diagnostic = bridgeDiagnostic(err, { component: "codex-bridge", operation: "codex_bridge_status", readOnly: true });
      return { available: false, socketPath, code: diagnostic.code, reason: err.message, diagnostic };
    }
  }

  async list({ limit = 15, cwd, searchTerm, loadedOnly = false } = {}) {
    if (loadedOnly) throw new Error("Codex Desktop does not expose a loaded-only thread list. Omit loadedOnly to list its recent and pinned local tasks; no external app-server was contacted.");
    if (cwd) this.security.assertCwd(cwd);
    const response = await this.request("list_threads", { limit: 50 });
    if (!Array.isArray(response?.threads) || !Array.isArray(response?.pinnedThreads)) throw new Error("Codex Desktop returned an invalid thread list");
    if (response.unavailableHosts?.some((host) => host === "local" || host?.hostId === "local")) throw new Error("The local Codex Desktop host is unavailable; its thread list could not be confirmed");
    const seen = new Set();
    const rows = [...response.pinnedThreads, ...response.threads].filter((thread) => {
      if (thread.kind !== "codex" || thread.hostId !== "local" || !thread.id || !thread.cwd || seen.has(thread.id)) return false;
      seen.add(thread.id);
      if (!this.security.isThreadAuthorized(thread.id, thread.cwd)) return false;
      try {
        this.security.assertCwd(thread.cwd);
        if (cwd && path.relative(realpathSync.native(cwd), realpathSync.native(thread.cwd))) return false;
      } catch {
        return false;
      }
      return !searchTerm || String(thread.title ?? "").toLowerCase().includes(searchTerm.toLowerCase());
    }).slice(0, limit);
    return { rows, coverage: "Codex Desktop's recent/pinned snapshot; local Codex workspaces only. Agent-created tasks visible in the sidebar can be omitted; read a known task ID directly before assuming creation failed." };
  }

  async reuseReceipt(receipt, { cwd, promptHash, deadline, accountContext, includeReplyReceipt, projectId }) {
    if (!receipt) return null;
    if (accountContext && (!receipt.accountContext || ["claude", "codex"].some((provider) => receipt.accountContext[provider] !== accountContext[provider]))) {
      throw new Error(`The existing Desktop creation receipt ${receipt.threadId ? `for task ${receipt.threadId} ` : ""}${receipt.accountContext ? "belongs to different accounts" : "has no verified original account binding"}. Its receipt and task ID were retained. No creation or prompt resend was attempted; inspect the explicit existing task before continuing.`);
    }
    if (path.relative(cwd, realpathSync.native(receipt.cwd))) throw new Error("The stored Desktop creation receipt belongs to another workspace. No prompt was sent.");
    if (receipt.state === "not_sent") {
      if (!accountContext || receipt.promptHash !== promptHash || (projectId && receipt.projectId !== projectId)) {
        throw new Error("The original unsent request requires the same accounts, prompt and project. No prompt was sent.");
      }
      return null;
    }
    if ((receipt.state === "unknown" || receipt.state === "pending" && receipt.promptHash === promptHash) && includeReplyReceipt && receipt.deliveryId) return {
      threadId: null, cwd, deliveryId: receipt.deliveryId, deliveryStatus: "unconfirmed", reused: true, name: receipt.name,
      projectId: receipt.projectId, projectName: receipt.projectName, promptChanged: receipt.promptHash !== promptHash,
    };
    if (receipt.state !== "known") throw new Error(`An earlier Desktop creation is ${receipt.state} and may already have started. ${receipt.threadId ? `threadId: ${receipt.threadId}. ` : ""}Do not resend or create another task; inspect the existing Desktop task and resolve its creation receipt first.`);
    let response;
    try {
      this.security.assertThread(receipt.threadId, cwd);
      response = await this.request("read_thread", { threadId: receipt.threadId, hostId: "local", turnLimit: 1, ...METADATA_READ_OPTIONS }, { deadline });
    } catch (err) {
      throw new Error(`Existing Desktop task ${receipt.threadId} could not be verified. No prompt was resent and no duplicate task was created: ${err.message}`, { cause: err });
    }
    const thread = response?.thread;
    if (thread?.id !== receipt.threadId || thread.hostId !== "local" || !thread.cwd || path.relative(cwd, realpathSync.native(thread.cwd))) throw new Error(`Existing Desktop task ${receipt.threadId} did not confirm the requested local workspace. No prompt was sent.`);
    this.security.assertCwd(thread.cwd);
    this.security.assertThread(thread.id, thread.cwd);
    const assignment = await this.receiptProjectAssignment(receipt, cwd, { deadline });
    return { threadId: receipt.threadId, name: thread.title ?? receipt.name ?? "(unnamed)", cwd, ...assignment, backend: NATIVE_BACKEND, reused: true, promptChanged: receipt.promptHash !== promptHash, ...(includeReplyReceipt && receipt.deliveryId ? { deliveryId: receipt.deliveryId } : {}) };
  }

  async receiptProjectAssignment(receipt, cwd, { deadline }) {
    let project;
    try {
      const listed = await this.request("list_projects", {}, { deadline });
      if (!Array.isArray(listed?.projects)) throw new Error("Desktop returned no project list");
      project = matchDesktopProject(listed.projects, cwd);
      if (receipt.projectId && receipt.projectId !== project.projectId) throw new Error("The saved project identity changed for this directory");
    } catch (err) {
      throw new Error(`Existing Desktop task ${receipt.threadId}'s saved project could not be verified: ${err.message}. No prompt was resent and no duplicate task was created. Inspect this existing task and its project settings.`, { cause: err });
    }
    const unverified = (reason) => ({
      expectedProjectId: project.projectId,
      expectedProjectName: project.label,
      projectAssignmentStatus: "unverified",
      projectAssignmentNote: `${reason} The task's current project assignment is unverified. Its workspace and existing ID were retained; no prompt was resent and no duplicate task was created. Inspect this task in Codex Desktop.`,
    });
    let snapshot;
    try {
      snapshot = await this.request("list_threads", { limit: 50 }, { deadline });
      if (!Array.isArray(snapshot?.threads) || !Array.isArray(snapshot?.pinnedThreads)) throw new Error("Desktop returned an invalid thread list");
      if (snapshot.unavailableHosts?.some((host) => host === "local" || host?.hostId === "local")) throw new Error("The local Desktop host is unavailable");
    } catch (err) {
      return unverified(`Desktop's recent/pinned listing could not be confirmed: ${err.message}.`);
    }
    const observed = [...snapshot.pinnedThreads, ...snapshot.threads].filter((thread) => thread?.id === receipt.threadId && thread.kind === "codex" && thread.hostId === "local");
    if (observed.length === 0) return unverified("This task is absent from Desktop's recent/pinned listing.");
    for (const thread of observed) {
      if (thread.projectId !== undefined && thread.projectId !== project.projectId) throw new Error(`Existing Desktop task ${receipt.threadId}'s project assignment changed. No prompt was resent and no duplicate task was created. Inspect its assignment in Codex Desktop.`);
      if (thread.cwd) {
        this.security.assertCwd(thread.cwd);
        if (path.relative(cwd, realpathSync.native(thread.cwd))) throw new Error(`Existing Desktop task ${receipt.threadId}'s listed workspace changed. No prompt was resent and no duplicate task was created.`);
      }
    }
    if (observed.some((thread) => thread.projectId === undefined || !thread.cwd)) return unverified("Desktop's listing omitted this task's project or workspace metadata.");
    return { projectId: project.projectId, projectName: project.label, projectAssignmentStatus: "verified" };
  }

  async #creationProject(cwd, { prepareProject, deadline, accountContext, projectScope, scopeBinding }) {
    const read = async () => {
      const listed = await this.request("list_projects", {}, { deadline });
      if (!Array.isArray(listed?.projects)) throw new Error("Codex Desktop returned no project list; no task was created.");
      return classifyDesktopProject(listed.projects, cwd);
    };
    const initial = await read();
    const pinned = this.security.hardenedRoots?.enabled && !scopeBinding;
    if (initial.status !== "absent" || !prepareProject || !this.openProject || pinned || isFilesystemRoot(cwd)
        || !projectScope || !accountContext || !this.beforeRequest) return requireDesktopProject(initial, cwd);

    const guard = () => {
      if (this.now() >= deadline) throw new Error("The response deadline elapsed before Desktop project registration. No prompt was sent.");
      if (!sameAccountContext(accountContext, this.accountContext())) throw new Error("The Desktop account changed during project registration. No prompt was sent.");
      if (scopeBinding) this.security.hardenedRoots.recheck(scopeBinding);
      else this.security.assertCwd(cwd);
      recheckProjectScope(projectScope, this.senderProjectScope(projectScope.recipient.input));
    };
    const current = async () => {
      const match = await read();
      guard();
      return match.status === "absent" ? null : requireDesktopProject(match, cwd);
    };
    const waitForProject = async () => {
      for (let attempt = 0; attempt < 24 && this.now() < deadline; attempt++) {
        const project = await current();
        if (project) return project;
        if (attempt < 23) await this.sleep(Math.min(500, Math.max(0, deadline - this.now())));
      }
      throw Object.assign(new Error("Codex Desktop did not confirm the exact local project after opening the directory. No prompt was sent."), { code: "DESKTOP_PROJECT_UNCONFIRMED", sent: false });
    };
    const key = createHash("sha256").update("open-project\0").update(process.platform === "win32" ? cwd.toLowerCase() : cwd).digest("hex");
    let acquired = false;
    const register = () => this.receipts.withLock(key, async () => {
        acquired = true;
        const existing = await current();
        if (existing) return existing;
        const repo = repositoryBinding(cwd, { strict: true });
        if (repo && repo.primary.identity !== repo.top.identity) throw new Error("The bridge will not add a linked Git worktree as a Desktop project. No prompt was sent.");
        await this.beforeRequest({ operation: "open_project", args: { cwd }, phase: "write" });
        guard();
        await this.openProject(cwd, {
          timeoutMs: deadline - this.now(),
          beforeOpen: async () => {
            await this.beforeRequest({ operation: "open_project", args: { cwd }, phase: "launch" });
            guard();
          },
        });
        return waitForProject();
      });
    try {
      return await register();
    } catch (error) {
      if (acquired || error.cause?.code !== "EEXIST") throw error;
      if (await this.receipts.releaseStaleLock?.(key, STALE_PROJECT_LOCK_MS)) return register();
      return waitForProject();
    }
  }

  async create({ cwd, prompt, name, dedupeName = name, requestId, model, effort, onAccepted, onPrepared, prepareProject = true, deadline = this.now() + DESKTOP_TOOL_BUDGET_MS }) {
    this.security.assertCwd(cwd);
    const projectScope = this.senderProjectScope(cwd);
    cwd = realpathSync.native(cwd);
    this.security.assertCwd(cwd);
    const scopeBinding = this.security.hardenedRoots?.mode === "project-policy" ? this.security.hardenedRoots.capture(cwd) : undefined;
    dedupeName = dedupeName?.normalize("NFC").trim().replace(/\s+/g, " ") || undefined;
    const identity = this.receipts.key({ cwd, prompt, name: dedupeName, requestId });
    const accounts = this.accountContext?.();
    const accountContext = accounts && { ...accounts };
    if (this.accountContext && !accountContext) throw new Error("Desktop creation requires the original verified account context.");
    const options = { cwd, promptHash: identity.promptHash, deadline, accountContext, includeReplyReceipt: Boolean(onAccepted || onPrepared) };
    const reused = await this.reuseReceipt(await this.receipts.read(identity.key), options);
    if (reused) return reused;
    if (!prompt.trim()) throw new Error("A nonempty prompt is required to create a Desktop task.");
    const project = await this.#creationProject(cwd, { prepareProject, deadline, accountContext, projectScope, scopeBinding });
    return this.receipts.withLock(identity.key, async () => {
      const existing = await this.reuseReceipt(await this.receipts.read(identity.key), { ...options, projectId: project.projectId });
      if (existing) return existing;
      if (this.now() >= deadline) throw new Error("The response deadline elapsed before Desktop creation. No task was created.");
      const receipt = { version: 1, ...identity, cwd, state: "pending", startedAt: this.now(), ...(accountContext ? { accountContext: { ...accountContext } } : {}), ...(dedupeName ? { name: dedupeName } : {}), projectId: project.projectId, ...(project.label ? { projectName: project.label } : {}) };
      const creationArgs = { prompt, title: name,
        target: { type: "project", projectId: project.projectId, environment: { type: "local" } },
        ...(model ? { model } : {}), ...(effort ? { thinking: effort } : {}) };
      const creationReceiptId = onPrepared ? randomUUID() : undefined;
      if (onPrepared) {
        // Feature-detect before mutation; old companions refuse this read-only
        // probe. Never create first and discover missing recovery afterwards.
        if (!accountContext) throw new Error("Creation continuation requires verified accounts");
        const requestHash = creationRequestHash(creationArgs);
        const probe = await this.request("get_creation_receipt", { receiptId: creationReceiptId, requestHash }, { deadline });
        if (probe?.status !== "missing") throw new Error("Native creation receipt capability could not be confirmed; no task was created");
        receipt.deliveryId = onPrepared({ threadId: null, cwd, previousTurnId: null, deliveryStatus: "unconfirmed",
          creationObservation: { receiptId: creationReceiptId, requestHash, receiptKey: identity.key, args: creationArgs, accountContext: { ...accountContext } } });
      }
      await this.receipts.write(identity.key, receipt);
      let threadId;
      let creationConfirmed = false;
      let writeStarted = false;
      try {
        const envelope = await this.request("create_thread", creationArgs,
          { deadline, projectScope, scopeBinding, creationReceiptId, includeRelayContext: true, beforeWrite: () => { writeStarted = true; } });
        const response = envelope.result;
        const confirmedId = response?.threadId ?? response?.conversationId;
        threadId = confirmedId;
        if (!threadId && (response?.status === "outcome-unknown" || response?.firstTurn?.status === "outcome-unknown")) threadId = response?.clientThreadId;
        if (typeof confirmedId !== "string" || !confirmedId.trim() || response?.status === "outcome-unknown" || response.hostId !== "local") throw Object.assign(new Error("Desktop creation is not confirmed; inspect the original native receipt."), { code: "CODEX_CREATION_UNCONFIRMED", deliveryState: "unknown", phase: "creation" });
        await this.receipts.write(identity.key, { ...receipt, state: "known", threadId });
        creationConfirmed = true;
        this.security.registerThread(threadId);
        if (response.firstTurn && response.firstTurn.status !== "accepted") throw Object.assign(new Error(`Desktop created task ${threadId}; its first turn reports ${["failed", "waitingOnApproval", "waitingOnUserInput", "outcome-unknown"].includes(response.firstTurn.status) ? response.firstTurn.status : "an unconfirmed state"}. Inspect the original native receipt.`), { code: "CODEX_FIRST_TURN_NOT_ACCEPTED", deliveryState: "sent", phase: "first_turn" });
        const created = { threadId, name, cwd, projectId: project.projectId, projectName: project.label, backend: NATIVE_BACKEND };
        const delivered = { ...created, previousTurnId: null, deliveryStatus: "accepted", responseObservation: {
            operation: "create_thread", threadId, previousTurnId: null, expectedCwd: cwd,
            executorThreadId: envelope.executorThreadId ?? null, prompt,
            accountContext: accountContext ? { ...accountContext } : null,
          },
        };
        const deliveryId = receipt.deliveryId ?? onAccepted?.(delivered);
        if (deliveryId) {
          await this.receipts.write(identity.key, { ...receipt, state: "known", threadId, deliveryId });
          created.deliveryId = deliveryId;
        }
        return created;
      } catch (err) {
        const cause = err.cause ?? err;
        const refused = cause instanceof NativeRelayError && cause.sent === false && cause.reachedCompanion === false;
        if (!creationConfirmed && !threadId && identity.requestId && accountContext && (refused && (!writeStarted || BEFORE_DISPATCH_CODES.has(cause.code)) || !writeStarted && this.#unsent.has(err))) {
          const unsent = { ...receipt, state: "not_sent" };
          delete unsent.deliveryId;
          await this.receipts.write(identity.key, unsent);
          throw new Error(`${cause.message}. No creation was dispatched. Continue with the same requestId and prompt.`, { cause });
        }
        if (!creationConfirmed) await this.receipts.write(identity.key, { ...receipt, state: "unknown", ...(typeof threadId === "string" && threadId ? { threadId } : {}) }).catch(() => {});
        if (receipt.deliveryId && cause.reachedCompanion === true && UNCONFIRMED_CODES.has(cause.code)) {
          return { threadId: null, cwd, name, projectId: project.projectId, projectName: project.label, deliveryStatus: "unconfirmed", deliveryId: receipt.deliveryId };
        }
        throw new Error(`${err.message}. ${threadId ? `threadId: ${threadId}. ` : ""}Do not resend the prompt. The creation receipt blocks duplicate tasks even after a bridge restart.`, { cause: err });
      }
    });
  }

  async resolveCreation(delivered, { deadline = this.now() + DESKTOP_TOOL_BUDGET_MS } = {}) {
    const binding = delivered.creationObservation;
    if (!binding) return delivered;
    let confirmedThreadId = null;
    try {
      return await this.#resolveCreationLoop(delivered, binding, deadline, (threadId) => { confirmedThreadId = threadId; });
    } catch (error) {
      throw confirmedThreadId ? acceptedCreationError(confirmedThreadId, error) : error;
    }
  }

  async #resolveCreationLoop(delivered, binding, deadline, onConfirmed) {
    for (;;) {
      if (this.now() >= deadline) return null;
      this.security.assertCwd(delivered.cwd);
      this.senderProjectScope(delivered.cwd);
      if (!sameAccountContext(binding.accountContext, this.accountContext?.())) throw new Error("Creation receipt account changed");
      const receipt = await this.receipts.read(binding.receiptKey);
      if (!receipt || !sameAccountContext(receipt.accountContext, binding.accountContext) || receipt.cwd !== delivered.cwd ||
          receipt.promptHash !== this.receipts.key({ cwd: delivered.cwd, prompt: binding.args.prompt }).promptHash) throw new Error("Original creation receipt binding changed");
      let envelope;
      try { envelope = await this.request("get_creation_receipt", { receiptId: binding.receiptId, requestHash: binding.requestHash }, { deadline, includeRelayContext: true }); }
      catch (error) { if (this.now() >= deadline && ["RELAY_TIMEOUT", "RELAY_UNREACHABLE"].includes(error.cause?.code)) return null; throw error; }
      const row = envelope.result;
      if (row?.status === "completed") {
        const response = row.result, threadId = response?.threadId;
        if (typeof threadId !== "string" || !threadId.trim() || response.hostId !== "local" || response.status === "outcome-unknown" ||
            response.firstTurn && response.firstTurn.status !== "accepted" || receipt.threadId && receipt.threadId !== threadId) throw new Error("Native creation is not confirmed; do not resend");
        onConfirmed(threadId);
        let inspected;
        try { inspected = await this.#inspectMetadata(threadId, delivered.cwd, { deadline, tolerance: { since: receipt.startedAt } }); }
        catch (error) {
          if (error.code === WORKSPACE_UNASSIGNED) {
            await this.sleep(Math.min(1000, Math.max(0, deadline - this.now())));
            continue;
          }
          if (this.now() >= deadline && /deadline|within \d+ms/.test(error.message)) return null;
          throw acceptedCreationError(threadId, error);
        }
        try {
          if (inspected.executorThreadId !== envelope.executorThreadId) throw new Error("Native creation executor changed");
          if (!sameAccountContext(binding.accountContext, this.accountContext?.())) throw new Error("Creation receipt account changed");
          this.security.assertCwd(delivered.cwd);
          this.senderProjectScope(delivered.cwd);
          if (this.security.hardenedRoots?.mode === "project-policy") this.security.hardenedRoots.recheck(inspected.scopeBinding);
          if (inspected.projectScope) recheckProjectScope(inspected.projectScope);
          this.security.registerThread(threadId);
          this.security.assertThread(threadId, inspected.thread.cwd);
        } catch (error) {
          throw acceptedCreationError(threadId, error);
        }
        return { threadId, cwd: delivered.cwd, previousTurnId: null, deliveryStatus: "accepted",
          responseObservation: { operation: "create_thread", threadId, previousTurnId: null, expectedCwd: delivered.cwd,
            executorThreadId: envelope.executorThreadId, prompt: binding.args.prompt, accountContext: binding.accountContext } };
      }
      if (row?.status === "failed") throw new Error(`Native creation remains unconfirmed: ${row.error?.message ?? "unknown failure"}. Do not resend.`);
      if (!["missing", "pending"].includes(row?.status)) throw new Error("Invalid native creation receipt response");
      await this.sleep(Math.min(1000, Math.max(0, deadline - this.now())));
    }
  }

  async inspect(threadId, cwd, { deadline, tolerateUnassigned = false } = {}) {
    const inspected = await this.#inspectMetadata(threadId, cwd, { deadline, ...(tolerateUnassigned ? { tolerance: {} } : {}) });
    this.security.assertThread(threadId, inspected.thread.cwd);
    return inspected;
  }

  async #inspectMetadata(threadId, cwd, { deadline, tolerance } = {}) {
    const envelope = await this.request("read_thread", { threadId, hostId: "local", turnLimit: 1, ...METADATA_READ_OPTIONS }, { deadline, includeRelayContext: true });
    const response = envelope.result;
    const thread = response?.thread;
    if (thread?.id !== threadId || thread.hostId !== "local" || !thread.cwd) throw new Error("Desktop did not confirm the task's local workspace.");
    this.#assertReportedWorkspace(threadId, thread.cwd, cwd, tolerance);
    const projectScope = this.senderProjectScope(thread.cwd);
    if (cwd && path.relative(realpathSync.native(cwd), realpathSync.native(thread.cwd))) {
      throw new Error("Native Desktop delivery cannot change an existing task's workspace; create a new task at the requested cwd.");
    }
    const scopeBinding = this.security.hardenedRoots?.mode === "project-policy" ? this.security.hardenedRoots.capture(thread.cwd) : undefined;
    return { thread, latestTurnId: response.turns?.[0]?.id ?? null, projectScope, scopeBinding, executorThreadId: envelope.executorThreadId ?? null };
  }

  /**
   * Codex Desktop can briefly report a filesystem root as a task's workspace
   * before it finishes assigning the task's saved project (observed as "/"
   * right after creation, following an account switch). Only observers that
   * pass a tolerance - creation confirmation and reply observation, both of
   * which already know the expected workspace - treat a root that differs from
   * that workspace as "not yet assigned", and only for a bounded grace period
   * measured from creation or from the first such report. During it the bridge
   * acts on nothing at that path, grants no access and keeps observing. After
   * it, and for every other caller or path, the normal fail-closed
   * allowed-roots check applies.
   */
  #assertReportedWorkspace(threadId, reported, expected, tolerance) {
    if (!isFilesystemRoot(reported)) this.#unassignedSince.delete(threadId);
    else if (tolerance && expected && !this.#isExpectedWorkspace(reported, expected)) {
      const now = this.now();
      if (tolerance.since === undefined && !this.#unassignedSince.has(threadId)) this.#unassignedSince.set(threadId, now);
      const since = tolerance.since ?? this.#unassignedSince.get(threadId);
      if (now - since < UNASSIGNED_WORKSPACE_GRACE_MS) {
        throw Object.assign(new Error(`Codex Desktop has not yet reported task ${threadId}'s project workspace (it currently reports ${reported}); the bridge did not act on that path.`), { code: WORKSPACE_UNASSIGNED, threadId });
      }
    }
    this.security.assertCwd(reported);
  }

  #isExpectedWorkspace(reported, expected) {
    try {
      return path.relative(realpathSync.native(expected), realpathSync.native(reported)) === "";
    } catch {
      return false;
    }
  }

  async send({ threadId, prompt, cwd, model, effort, name, deadline, beforeDispatch, onPrepared, ackTimeoutMs }) {
    let inspected = await this.inspect(threadId, cwd, { deadline });
    const scopeBinding = this.security.hardenedRoots?.mode === "project-policy" ? this.security.hardenedRoots.capture(inspected.thread.cwd) : undefined;
    const expectedCwd = realpathSync.native(inspected.thread.cwd);
    const accountContext = this.accountContext?.();
    const captureDeadline = Math.min(deadline ?? Infinity, this.now() + 3000);
    let watermark = this.captureResponse({ threadId, expectedCwd, desktopEvidence: inspected });
    for (const delay of ROLLOUT_RETRY_DELAYS_MS) {
      if (watermark.status !== "unavailable" || !isTransientRolloutRead(watermark.reason) &&
          !/Multiple rollouts require|rollout is empty/.test(watermark.reason)) break;
      const remaining = captureDeadline - this.now();
      if (remaining <= 0) break;
      await this.sleep(Math.min(delay, remaining));
      if (this.now() >= captureDeadline) break;
      const refreshed = await this.inspect(threadId, expectedCwd, { deadline });
      if (refreshed.executorThreadId !== inspected.executorThreadId || accountContext && !sameAccountContext(accountContext, this.accountContext())) {
        throw Object.assign(new Error("The native executor or account changed during rollout verification. No prompt was sent."), { sent: false });
      }
      inspected = refreshed;
      const next = this.captureResponse({ threadId, expectedCwd, desktopEvidence: inspected });
      watermark = next.status === "available" ? next : { ...next, blockDispatch: true };
    }
    if (watermark.blockDispatch || isTransientRolloutRead(watermark.reason)) {
      throw Object.assign(new Error("The pre-send Codex rollout could not be verified. No prompt was sent."), { code: "DESKTOP_ROLLOUT_UNVERIFIED", sent: false });
    }
    // Preserve the exact pre-send observation before any possibly ambiguous write.
    // An unconfirmed receipt permits observation, never resending or an approval bypass.
    const delivered = {
      threadId, cwd: expectedCwd, name: inspected.thread.title, previousTurnId: inspected.latestTurnId, backend: NATIVE_BACKEND,
      deliveryStatus: "unconfirmed",
      responseObservation: {
        threadId, previousTurnId: inspected.latestTurnId, expectedCwd,
        executorThreadId: inspected.executorThreadId, prompt,
        accountContext: accountContext ? { ...accountContext } : null, watermark,
      },
    };
    if (beforeDispatch) await beforeDispatch(delivered);
    if (name) await this.request("set_thread_title", { threadId, title: name.trim().slice(0, 200) }, { deadline, projectScope: inspected.projectScope, scopeBinding });
    let envelope;
    try { envelope = await this.request("send_message_to_thread", {
      threadId, prompt,
      ...(model ? { model } : {}),
      ...(effort ? { thinking: effort } : {}),
    }, { deadline, includeRelayContext: true, projectScope: inspected.projectScope, scopeBinding, ackTimeoutMs,
      beforeWrite: () => onPrepared?.(delivered),
    });
    } catch (error) {
      const cause = error.cause ?? error;
      if (onPrepared && cause.reachedCompanion === true && UNCONFIRMED_CODES.has(cause.code)) {
        return { ...delivered, deliveryNote: error.message };
      }
      throw error;
    }
    const response = envelope.result;
    if (!isConfirmedDesktopSend(response, threadId)) {
      throw new Error(`Desktop send is not confirmed for ${threadId}. Do not resend: ${JSON.stringify(response)}`);
    }
    if ((envelope.executorThreadId ?? null) !== inspected.executorThreadId) throw new Error("Native executor changed during dispatch; inspect the existing task without resending");
    return { ...delivered, deliveryStatus: "accepted" };
  }

  async open(threadId, { deadline } = {}) {
    const response = await this.request("navigate_to_codex_page", { threadId }, { deadline });
    if (response?.navigated !== true) throw new Error(`Desktop did not confirm opening task ${threadId}`);
  }

  async observeNativeResponse(threadId, turnId, responseObservation, { deadline, resolveDispatch = false } = {}) {
    if (!responseObservation) return unavailableObservation("Codex Desktop completed the turn without exposing assistant response text or a pre-send observation binding.");
    const { expectedCwd } = responseObservation;
    const args = { threadId, hostId: "local", turnLimit: 1 };
    const recheck = async () => {
      await this.beforeRequest?.({ operation: "read_thread", args, phase: "observe" });
      if (this.accountContext && !sameAccountContext(responseObservation.accountContext, this.accountContext())) throw new Error("The original account changed while the native response was being observed; reply content was withheld");
      this.security.assertCwd(expectedCwd);
      this.security.assertThread(threadId, expectedCwd);
      if (realpathSync.native(expectedCwd) !== expectedCwd) throw new Error("The selected native task workspace changed while its response was being observed");
    };
    await recheck();
    let initial = await this.inspect(threadId, expectedCwd, { deadline, tolerateUnassigned: true });
    if (!resolveDispatch && initial.latestTurnId !== turnId) throw new Error("The selected native task changed before its response could be read; reply content was withheld");
    const read = responseObservation.operation === "create_thread" ? observeCreation : resolveDispatch ? this.resolveResponse : this.readResponse;
    for (let attempt = 0; ; attempt++) {
      const observed = read({ ...responseObservation, threadId, turnId, desktopEvidence: initial });
      await recheck();
      const inspected = await this.inspect(threadId, expectedCwd, { deadline, tolerateUnassigned: true });
      await recheck();
      if (inspected.latestTurnId === initial.latestTurnId && inspected.executorThreadId === initial.executorThreadId) return observed;
      if (responseObservation.operation === "create_thread") return unavailableObservation("The latest native turn changed while reading the creation reply");
      if (attempt || !resolveDispatch || responseObservation.watermark?.status !== "available" ||
          !initial.executorThreadId || inspected.executorThreadId !== initial.executorThreadId ||
          inspected.executorThreadId !== responseObservation.executorThreadId || this.now() >= deadline) {
        throw new Error("The selected native task changed before its response could be confirmed; reply content was withheld");
      }
      initial = inspected;
    }
  }

  async inspectNativeTurn(threadId, turnId, cwd, { deadline } = {}) {
    const initial = await this.inspect(threadId, cwd, { deadline });
    const expectedCwd = realpathSync.native(initial.thread.cwd);
    const accountContext = this.accountContext?.() ?? null;
    const args = { threadId, hostId: "local", turnLimit: 1 };
    const recheck = async () => {
      await this.beforeRequest?.({ operation: "read_thread", args, phase: "inspect-turn" });
      if (this.accountContext && !sameAccountContext(accountContext, this.accountContext())) throw new Error("The account changed while the native turn was being inspected; response content was withheld");
      this.security.assertCwd(expectedCwd);
      this.security.assertThread(threadId, expectedCwd);
      if (realpathSync.native(expectedCwd) !== expectedCwd) throw new Error("The selected native task workspace changed while its turn was being inspected");
    };
    await recheck();
    const result = this.inspectResponse({ threadId, turnId, expectedCwd, desktopEvidence: initial });
    await recheck();
    await this.inspect(threadId, expectedCwd, { deadline });
    await recheck();
    return result;
  }

  async wait(threadId, { timeoutMs = 240000, previousTurnId = null, responseObservation = null } = {}) {
    const startedAt = this.now();
    const creation = responseObservation?.operation === "create_thread";
    let cursor;
    let turnId = null;
    let readSnapshots = false;
    let deferredReason = null;
    let deferredTurn = null;
    let unmatchedTerminal = null;
    const readSnapshot = async () => {
      const result = await this.request("read_thread", { threadId, hostId: "local", turnLimit: 1, ...METADATA_READ_OPTIONS }, { deadline: startedAt + timeoutMs });
      const thread = result?.thread;
      if (thread?.id !== threadId || thread.hostId !== "local" || !thread.cwd) throw new Error("Desktop did not confirm the observed task's local workspace.");
      this.#assertReportedWorkspace(threadId, thread.cwd, responseObservation?.expectedCwd, {});
      this.security.assertThread(threadId, thread.cwd);
      this.senderProjectScope(thread.cwd);
      if (responseObservation?.expectedCwd && realpathSync.native(thread.cwd) !== responseObservation.expectedCwd) throw new Error("The selected native task workspace changed during observation");
      return { polls: [{ thread, latestTurn: result.turns?.[0] ?? null }] };
    };
    const expired = () => ({ threadId, turnId, status: "timeout", text: "", responseStatus: "unavailable", ...(deferredReason ? { observationStatus: "unavailable", observationReason: deferredReason } : {}), assistantItems: [], replySha256: null, activity: [], errors: [], durationMs: this.now() - startedAt });
    const deadlineError = (error) => {
      const cause = error.cause ?? error;
      return this.now() - startedAt >= timeoutMs && (["DESKTOP_RESPONSE_DEADLINE", "RELAY_TIMEOUT"].includes(cause.code) ||
        cause.code === "RELAY_UNREACHABLE" && cause.message === "The Codex Desktop relay send deadline elapsed before dispatch");
    };
    const observeLater = Symbol("observe-later");
    const observe = async (selectedTurnId, resolveDispatch = false) => {
      try {
        const observed = await this.observeNativeResponse(threadId, selectedTurnId, responseObservation, { deadline: startedAt + timeoutMs, resolveDispatch });
        const transient = creation ? isTransientRolloutRead : isRolloutChangedDuringRead;
        deferredReason = observed?.status === "unavailable" && transient(observed.reason) ? observed.reason : null;
        return deferredReason ? observeLater : observed;
      } catch (error) {
        if (deadlineError(error)) return null;
        if (error.code === WORKSPACE_UNASSIGNED) {
          deferredReason = null;
          return observeLater;
        }
        throw error;
      }
    };
    const pause = () => this.sleep(Math.min(1500, timeoutMs - (this.now() - startedAt)));
    const uncorrelated = (observationReason) => ({
      threadId, turnId: null, status: "observation_unavailable", responseStatus: "unavailable", observationStatus: "unavailable",
      observationReason, text: "", assistantItems: [], replySha256: null, responseSource: null, activity: [], errors: [], durationMs: this.now() - startedAt,
    });
    for (;;) {
      if (this.now() - startedAt >= timeoutMs) return expired();
      let response;
      try {
        response = readSnapshots ? await readSnapshot() : await this.request("wait_threads", {
          targets: [{ threadId, hostId: "local", ...(cursor ? { afterCursor: cursor } : {}) }], timeoutMs: 0,
        }, { deadline: startedAt + timeoutMs });
      } catch (err) {
        if (deadlineError(err)) return expired();
        if (err.code === WORKSPACE_UNASSIGNED) {
          unmatchedTerminal = null;
          await pause();
          continue;
        }
        if (readSnapshots || !unavailableWaitRenderer(err)) throw err;
        readSnapshots = true;
        try {
          response = await readSnapshot();
        } catch (readError) {
          if (deadlineError(readError)) return expired();
          if (readError.code !== WORKSPACE_UNASSIGNED) throw readError;
          await pause();
          continue;
        }
      }
      const poll = response?.polls?.find((item) => item.thread?.id === threadId && item.thread?.hostId === "local");
      if (response?.errors?.length || !poll) throw new Error(`Could not observe task ${threadId}; it may still be running. Read it before retrying: ${JSON.stringify(response)}`);
      cursor = poll.cursor;
      const turn = poll.latestTurn;
      const threadStatus = typeof poll.thread.status === "string" ? poll.thread.status : poll.thread.status?.type;
      const needsAttention = ["systemError", "waitingOnApproval", "waitingOnUserInput"].includes(threadStatus);
      const attention = () => ({ threadId, turnId: creation ? turnId : turn?.id !== previousTurnId ? turn?.id ?? null : null, status: threadStatus, text: "", activity: [], errors: [], durationMs: this.now() - startedAt });
      if (creation || this.resolveResponse && responseObservation?.watermark?.status === "available") {
        const observed = await observe(creation ? turnId : null, true);
        if (!observed) return expired();
        if (observed === observeLater) {
          unmatchedTerminal = null;
          await pause();
          continue;
        }
        turnId = observed.turnId ?? null;
        if (observed.status !== "pending") {
          const nativeFailure = turnId && turn?.id === turnId && ["failed", "interrupted"].includes(turn.status) ? turn.status : null;
          return {
            threadId, turnId, status: observed.status === "unavailable" ? nativeFailure ?? "observation_unavailable" : "completed",
            responseStatus: observed.status, observationStatus: observed.status,
            text: observed.status === "completed" ? observed.text : "",
            ...(observed.reason ? { observationReason: observed.reason } : {}),
            assistantItems: observed.assistantItems ?? [], replySha256: observed.replySha256 ?? null,
            responseSource: observed.source ?? null,
            ...(observed.responseScope ? { responseScope: observed.responseScope } : {}),
            activity: [], errors: [], durationMs: this.now() - startedAt,
          };
        }
        if (needsAttention && (!creation || turnId && turnId === turn?.id)) return attention();
        if (turnId === null && observed.dispatchObserved !== true && threadStatus === "idle" &&
            typeof turn?.id === "string" && turn.id && turn.id !== previousTurnId && RELEASE_STATUSES.has(turn.status)) {
          if (unmatchedTerminal?.id !== turn.id || unmatchedTerminal.status !== turn.status) {
            unmatchedTerminal = { id: turn.id, status: turn.status, since: this.now(), polls: 1 };
          } else unmatchedTerminal.polls++;
          if (unmatchedTerminal.polls >= 3 && this.now() - unmatchedTerminal.since >= UNMATCHED_REPLY_GRACE_MS) {
            let snapshot;
            try { snapshot = (await readSnapshot()).polls[0]; }
            catch (error) {
              if (deadlineError(error)) return expired();
              if (error.code === WORKSPACE_UNASSIGNED) {
                unmatchedTerminal = null;
                await pause();
                continue;
              }
              throw error;
            }
            const status = typeof snapshot.thread.status === "string" ? snapshot.thread.status : snapshot.thread.status?.type;
            if (status === "idle" && snapshot.latestTurn?.id === unmatchedTerminal.id && snapshot.latestTurn.status === unmatchedTerminal.status) {
            return uncorrelated("Codex Desktop reports an idle task, but its latest finished turn could not be correlated to this delivery after the rollout grace period. Inspect the existing task and receipt; do not resend the prompt.");
            }
            unmatchedTerminal = null;
          }
        } else unmatchedTerminal = null;
        if (this.now() - startedAt >= timeoutMs) return expired();
        await this.sleep(Math.min(1500, timeoutMs - (this.now() - startedAt)));
        continue;
      }
      if (needsAttention) return attention();
      const released = deferredTurn ?? turn;
      const existingTurn = released?.id === previousTurnId;
      if (released?.id && (!existingTurn || responseObservation?.previousTurnId === previousTurnId)) {
        if (!existingTurn) turnId = released.id;
        const status = released.status;
        if (RELEASE_STATUSES.has(status)) {
          const observed = await observe(released.id);
          if (!observed) return expired();
          if (observed === observeLater) {
            deferredTurn = deferredReason ? released : null;
            await pause();
            continue;
          }
          deferredTurn = null;
          const responseStatus = observed.status;
        if (responseObservation?.watermark?.status === "unavailable" && responseStatus === "unavailable" &&
            !observed.dispatchObserved && status === "completed") {
          return uncorrelated("No trusted pre-send rollout watermark is available for this delivery. Inspect the existing task and receipt; do not resend the prompt.");
        }
          if (existingTurn && !observed.dispatchObserved && !["completed", "completed_no_reply"].includes(responseStatus)) {
            turnId = null;
            if (this.now() - startedAt >= timeoutMs) return expired();
            await this.sleep(Math.min(1500, timeoutMs - (this.now() - startedAt)));
            continue;
          }
          turnId = released.id;
          return {
            threadId, turnId, status,
            text: responseStatus === "completed" ? observed.text : "",
            responseStatus,
            observationStatus: responseStatus,
            ...(observed.reason ? { observationReason: observed.reason } : {}),
            assistantItems: observed.assistantItems ?? [],
            replySha256: observed.replySha256 ?? null,
            responseSource: observed.source ?? null,
            ...(observed.responseScope ? { responseScope: observed.responseScope } : {}),
            activity: [], errors: released.error ? [released.error] : [], durationMs: released.durationMs ?? this.now() - startedAt,
          };
        }
      }
      if (this.now() - startedAt >= timeoutMs) return expired();
      await this.sleep(Math.min(1500, timeoutMs - (this.now() - startedAt)));
    }
  }
}

function unavailableObservation(reason) {
  return { status: "unavailable", reason };
}

export function createThreadDelivery({
  codex,
  relay = new NativeDesktopRelay(),
  log = () => {},
  timeoutMs = 240000,
  desktopOnly = desktopTasksConfigured(),
  releaseAfterTurn =
    process.env.CODEX_BRIDGE_RELEASE_AFTER_TURN !== undefined
      ? process.env.CODEX_BRIDGE_RELEASE_AFTER_TURN === "1"
      : process.platform === "win32",
} = {}) {
  let reportedUnavailable = null;

  /**
   * Falling back is right when the companion never answered - an absent relay
   * says nothing about the target thread, and the older path is exactly as good
   * as it was before this backend existed. It is wrong once the companion has
   * answered: Codex has already refused, and retrying through a second
   * app-server only spawns a process that contends for the ~/.codex state and
   * then fails on the writer lock the native path exists to avoid.
   */
  async function deliver(threadId, text, options = {}) {
    const status = relay.status(options);
    if (status.enabled) {
      try {
        const ack = await relay.sendMessage(threadId, text, options);
        reportedUnavailable = null;
        return { backend: NATIVE_BACKEND, threadId, ack };
      } catch (err) {
        if (err.reachedCompanion || err.code !== "RELAY_UNREACHABLE") throw err;
        if (desktopOnly) throw Object.assign(new Error(`Codex Desktop relay is unavailable: ${err.message}. Desktop-only mode will not start or use an external app-server.`), { code: "RELAY_UNREACHABLE", sent: false });
        log(`native relay unreachable (${err.message}); falling back to the app-server path`);
      }
    } else if (status.reason !== reportedUnavailable) {
      reportedUnavailable = status.reason;
      log(`native relay not in use: ${status.reason}`);
    }

    if (desktopOnly) throw Object.assign(new Error(`Codex Desktop relay is unavailable: ${status.reason ?? "no native acknowledgement"}. Desktop-only mode will not start or use an external app-server.`), { code: "RELAY_UNREACHABLE", sent: false });
    if (!codex) throw new Error("No Codex app-server client is configured to deliver this message");
    const send = async () => {
      await codex.ensureThreadAttached(threadId);
      const turn = await runTurn(codex, {
        threadId,
        input: [{ type: "text", text }],
        timeoutMs,
      });
      if (releaseAfterTurn && RELEASE_STATUSES.has(turn.status) && typeof codex.releaseThread === "function") {
        try {
          const released = await codex.releaseThread(threadId);
          if (!released?.released) log("thread release pending: " + (released?.reason ?? released?.status ?? "awaiting unload"));
        } catch (err) {
          log("thread release failed: " + err.message);
        }
      }
      return { backend: APP_SERVER_BACKEND, threadId, turn };
    };
    return codex.withThread ? codex.withThread(threadId, send) : send();
  }

  function describe() {
    const status = relay.status();
    return status.enabled
      ? `${NATIVE_BACKEND} via ${status.socketPath}`
      : desktopOnly ? `${NATIVE_BACKEND} unavailable (${status.reason}); external app-server disabled` : `${APP_SERVER_BACKEND} (${status.reason})`;
  }

  return { deliver, describe };
}
