import { lstatWithDeviceSync } from "./file-identity.mjs";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { NativeDesktopRelay, desktopTaskSocketPath, accountRelaySocketPath } from "./native-relay.mjs";
import { readBridgeAccounts, requireBridgeAccounts, assertAccountIdentity, claudeAccounts, matchClaudeAccount } from "./bridge-account-context.mjs";
import { PeerEndpoint, listClaudeSessions, assertClaudeSessionProcess, readTranscript, readTranscriptOutcome } from "./peer-protocol.mjs";
import { readClaudeDesktopContext, readClaudeDesktopTasks } from "./claude-desktop-context.mjs";
import { readClaudeInboundPolicy } from "./claude-inbound-policy.mjs";
import { assertRecipientClass, bridgeDiagnostic } from "./recipient-preflight.mjs";
import { recoverClaudeDesktopSession, sameClaudeDesktopRecipient } from "./claude-session-router.mjs";
import { createHardenedRootPolicy } from "./hardened-root-policy.mjs";
import { captureCheckoutScope, recheckCheckoutScope } from "./project-scope.mjs";
import { protectCurrentUserPipe } from "./windows-pipe-acl.mjs";
import { cloneReloadState } from "./reload-control.mjs";
import { captureCodexRolloutWatermark, inspectCodexNativeTurn, resolveCodexNativeCreationResponse, resolveCodexNativeDispatchResponse } from "./codex-native-response.mjs";
import { creationRequestHash } from "./native-creation-receipts.mjs";
import { classifyDesktopProject } from "./thread-delivery.mjs";
import { isConfirmedDesktopSend } from "./desktop-send-result.mjs";
import { trustDesktopWorkspace } from "./desktop-workspace-trust.mjs";
import { openCodexDesktopProject } from "./platform.mjs";
import { ensureBridgeDirectory } from "./antigravity-ipc.mjs";
import { antigravityReceiptFile } from "./antigravity-deliveries.mjs";
import { replaceFileSync } from "./file-replace.mjs";
import { prepareClaudeDesktopStart } from "./claude-desktop-start.mjs";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const OBSERVATION_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const OBSERVATION_TMP_RETENTION_MS = 24 * 60 * 60 * 1000;
const OBSERVATION_PRUNE_INTERVAL_MS = 60 * 60 * 1000;

function codexThreadState(thread) {
  const type = thread?.status?.type ?? thread?.status;
  if (thread?.status?.activeFlags?.some((flag) => ["waitingOnApproval", "waitingOnUserInput"].includes(flag))) return "waiting";
  return type === "idle" ? "idle" : type === "active" ? "running" : "unknown";
}

function claudeSessionState(activity) {
  const normalized = typeof activity === "string" ? activity.trim().toLowerCase().replace(/[_\s-]+/g, "") : "";
  if (normalized === "idle") return "idle";
  if (["running", "busy", "working", "active", "inprogress"].includes(normalized)) return "running";
  if (["waiting", "waitingforinput", "waitingforapproval", "needsinput", "blocked"].includes(normalized)) return "waiting";
  return "unknown";
}

function sourceFailure(source, error, operation = "list_agent_tasks") {
  const diagnostic = bridgeDiagnostic(error, { component: "agent-bridge", operation, readOnly: true });
  return { source, code: diagnostic.code, reason: diagnostic.reason };
}

function extractCodexMessages(turns) {
  if (!Array.isArray(turns)) return [];
  const messages = [];
  for (const turn of turns) {
    const turnId = turn?.id ?? turn?.turnId ?? null;
    if (Array.isArray(turn?.items)) {
      for (const item of turn.items) {
        if (item?.type === "userMessage") {
          const text = Array.isArray(item.content) ? item.content.map((c) => c?.type === "text" ? c.text : "").join(" ").trim() : "";
          if (text) messages.push({ turnId, role: "user", text });
        } else if (item?.type === "agentMessage" && typeof item.text === "string" && item.text.trim()) {
          messages.push({ turnId, role: "assistant", phase: item.phase ?? null, text: item.text });
        }
      }
    } else if (typeof turn?.text === "string" && turn.text.trim()) {
      messages.push({ turnId, role: "turn", text: turn.text });
    }
  }
  return messages;
}

function creationTitle(prompt, name) {
  if (typeof name === "string" && name.trim()) return name.trim().replace(/[\s\u0000-\u001f\u007f]+/g, " ").slice(0, 200);
  return prompt.replace(/^\s*\[From [^\]\r\n]*\]\s*/, "").replace(/^\s*\[Source conversation: [^\]\r\n]*\]\s*/i, "").replace(/[\s\u0000-\u001f\u007f]+/g, " ").replace(/^#+ (?:Goal )?/, "").trim().slice(0, 80) || "Antigravity handoff";
}

function blocked(message) {
  return Object.assign(new Error(message), { deliveryState: "not_sent" });
}

const isCompletedTurn = seen => seen.status === "completed" || seen.status === "completed_no_reply";

function completedCodexTurn({ threadId, accountContext }, seen) {
  const result = { target: "codex", threadId, accountContext, completed: true, turnId: seen.turnId, source: seen.source, ...(seen.responseScope ? { responseScope: seen.responseScope } : {}) };
  if (seen.status === "completed_no_reply") return { ...result, status: "completed", replyObservation: { status: seen.status } };
  return { ...result, status: "reply_received", response: seen.text, reply: seen.text, replySha256: seen.replySha256, assistantItems: seen.assistantItems };
}

async function beforeDispatch(lookup) {
  try { return await lookup(); }
  catch (error) {
    error.deliveryState = "not_sent";
    throw error;
  }
}

function captureDirectory(value) {
  if (typeof value !== "string" || !path.isAbsolute(value)) throw blocked("An absolute existing project directory is required");
  const canonical = fs.realpathSync.native(value);
  const stat = fs.statSync(canonical, { bigint: true });
  if (!stat.isDirectory()) throw blocked("The project path must be a directory");
  return { path: canonical, identity: `${stat.dev}:${stat.ino}:${stat.birthtimeNs}` };
}

function sameDirectory(left, right) {
  return path.relative(left, right) === "";
}

function senderIdentity(sender) {
  if (sender?.provider !== "antigravity" || !UUID.test(sender.id ?? "") || sender.conversationId !== sender.id
      || !["bypass", "prompting"].includes(sender.mode) || typeof sender.permissionFingerprint !== "string" || !sender.permissionFingerprint) {
    throw blocked("Verified Antigravity conversation identity and permission evidence are required");
  }
  return Object.freeze({ provider: sender.provider, id: sender.id, conversationId: sender.conversationId, cwd: sender.cwd, mode: sender.mode, permissionFingerprint: sender.permissionFingerprint });
}

export function createAntigravityOutboundTargets(options = {}) {
  const env = options.env ?? process.env;
  const relay = options.relay ?? new NativeDesktopRelay({ env, socketPath: desktopTaskSocketPath(env), accountSocketPath: accountRelaySocketPath(env) });
  const readAccounts = options.readAccounts ?? readBridgeAccounts;
  const assertAccounts = options.assertAccounts ?? ((identity) => assertAccountIdentity(identity, readAccounts()));
  const listSessions = options.listSessions ?? listClaudeSessions;
  const listTasks = options.listTasks ?? ((account) => readClaudeDesktopTasks({ account }));
  const readContext = options.readContext ?? ((session, account) => readClaudeDesktopContext(session, { account }));
  const readInbound = options.readInbound ?? readClaudeInboundPolicy;
  const assertProcess = options.assertProcess ?? assertClaudeSessionProcess;
  const roots = options.roots ?? createHardenedRootPolicy(env);
  const peerFactory = options.peerFactory ?? ((settings) => new PeerEndpoint(settings));
  const captureWatermark = options.captureWatermark ?? captureCodexRolloutWatermark;
  const observeDispatch = options.observeDispatch ?? resolveCodexNativeDispatchResponse;
  const inspectTurn = options.inspectTurn ?? inspectCodexNativeTurn;
  const readClaudeTranscript = options.readClaudeTranscript ?? readTranscript;
  const readClaudeOutcome = options.readClaudeOutcome ?? readTranscriptOutcome;
  const openCodexProject = options.openCodexProject ?? openCodexDesktopProject;
  const trustWorkspace = options.trustWorkspace ?? trustDesktopWorkspace;
  const prepareClaudeStart = options.prepareClaudeStart ?? prepareClaudeDesktopStart;
  const observationDirectory = options.observationDirectory ? ensureBridgeDirectory(options.observationDirectory) : null;
  const now = options.now ?? Date.now;
  const pause = options.pause ?? delay;
  const receipts = new Map();
  const codexReceipts = new Map();
  let lastObservationPruneAt = 0;

  function captureTargetScope(senderCwd, recipientCwd) {
    let scope;
    try {
      scope = captureCheckoutScope(senderCwd, recipientCwd);
    } catch (cause) {
      const suffix = cause?.message ? ` (${cause.message})` : "";
      throw Object.assign(blocked(`Destination directory must match the verified Antigravity sender project or a registered worktree of the same repository${suffix}`), { cause });
    }
    try {
      const senderRoot = roots.capture(scope.sender.path, "Antigravity sender project");
      const recipientRoot = sameDirectory(scope.sender.path, scope.recipient.path) ? senderRoot : roots.capture(scope.recipient.path, "Antigravity destination project");
      return { scope, senderRoot, recipientRoot, cwd: scope.recipient.path };
    } catch (cause) {
      throw Object.assign(blocked(cause?.message ?? "Destination directory is outside allowed roots"), { cause });
    }
  }

  function recheckTargetScope(binding) {
    try {
      const current = recheckCheckoutScope(binding.scope);
      roots.recheck(binding.senderRoot, "Antigravity sender project");
      if (binding.recipientRoot !== binding.senderRoot) roots.recheck(binding.recipientRoot, "Antigravity destination project");
      return current;
    } catch (cause) {
      throw Object.assign(blocked(cause?.message ?? "Destination project scope changed before delivery"), { cause });
    }
  }

  function createScopeMatcher(senderCwd) {
    const cache = new Map();
    return (candidateCwd) => {
      if (typeof candidateCwd !== "string" || !candidateCwd) return null;
      if (cache.has(candidateCwd)) return cache.get(candidateCwd);
      let matched = null;
      try { matched = captureTargetScope(senderCwd, candidateCwd); }
      catch {}
      cache.set(candidateCwd, matched);
      return matched;
    };
  }

  function hasValidStoredScope(senderCwd, recipientCwd) {
    try { captureTargetScope(senderCwd, recipientCwd); return true; }
    catch { return false; }
  }

  function pruneCodexObservations(currentMs = now()) {
    if (!observationDirectory || currentMs - lastObservationPruneAt < OBSERVATION_PRUNE_INTERVAL_MS) return;
    lastObservationPruneAt = currentMs;
    let names;
    try { names = fs.readdirSync(observationDirectory); }
    catch { return; }
    for (const name of names) {
      const temporary = name.endsWith(".tmp");
      if (!temporary && !(name.endsWith(".json") && UUID.test(name.slice(0, -5)))) continue;
      const candidate = path.join(observationDirectory, name);
      try {
        const stat = fs.lstatSync(candidate);
        if (stat.isFile() && !stat.isSymbolicLink() && currentMs - stat.mtimeMs > (temporary ? OBSERVATION_TMP_RETENTION_MS : OBSERVATION_RETENTION_MS)) {
          fs.rmSync(candidate, { force: true });
        }
      } catch {}
    }
  }

  function persistCodexReceipt(requestId, record, { requireDurable = false } = {}) {
    if (typeof requestId !== "string" || !UUID.test(requestId)) return { tracked: false, durable: false };
    requestId = requestId.toLowerCase();
    codexReceipts.set(requestId, record);
    if (!observationDirectory) return { tracked: true, durable: false };
    let temporary;
    try {
      const targetFile = antigravityReceiptFile(observationDirectory, requestId);
      temporary = `${targetFile}.${crypto.randomUUID()}.tmp`;
      fs.writeFileSync(temporary, JSON.stringify(record), { flag: "wx", mode: 0o600 });
      replaceFileSync(temporary, targetFile);
    } catch (cause) {
      const persistError = Object.assign(new Error("Could not persist the durable Codex reply observation receipt"), {
        code: "ANTIGRAVITY_OBSERVATION_PERSIST_FAILED",
        deliveryState: "not_sent",
        cause,
      });
      if (requireDurable) {
        codexReceipts.delete(requestId);
        throw persistError;
      }
      return { tracked: true, durable: false, code: persistError.code, reason: persistError.message };
    } finally {
      if (temporary) fs.rmSync(temporary, { force: true });
    }
    pruneCodexObservations();
    return { tracked: true, durable: true };
  }

  function removeCodexReceipt(requestId) {
    if (typeof requestId !== "string" || !UUID.test(requestId)) return;
    requestId = requestId.toLowerCase();
    codexReceipts.delete(requestId);
    if (!observationDirectory) return;
    try { fs.rmSync(antigravityReceiptFile(observationDirectory, requestId), { force: true }); }
    catch {}
  }

  function loadCodexReceipt(requestId) {
    if (typeof requestId !== "string" || !UUID.test(requestId)) return null;
    requestId = requestId.toLowerCase();
    const cached = codexReceipts.get(requestId);
    if (!observationDirectory) return cached ?? null;
    const file = antigravityReceiptFile(observationDirectory, requestId);
    if (cached) return cached;
    let descriptor;
    try { descriptor = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0)); }
    catch { return null; }
    try {
      const stat = lstatWithDeviceSync(file, { bigint: true });
      if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1n || stat.size > 2n * 1024n * 1024n) return null;
      const opened = fs.fstatSync(descriptor, { bigint: true });
      if (!opened.isFile() || opened.nlink !== 1n || opened.dev !== stat.dev || opened.ino !== stat.ino || opened.size !== stat.size || opened.mtimeNs !== stat.mtimeNs) return null;
      const buffer = Buffer.alloc(Number(opened.size) + 1);
      let bytes = 0;
      while (bytes < buffer.length) {
        const count = fs.readSync(descriptor, buffer, bytes, buffer.length - bytes, bytes);
        if (!count) break;
        bytes += count;
      }
      const after = fs.fstatSync(descriptor, { bigint: true });
      if (bytes !== Number(opened.size) || after.size !== opened.size || after.mtimeNs !== opened.mtimeNs || after.ctimeNs !== opened.ctimeNs) return null;
      const parsed = JSON.parse(buffer.subarray(0, bytes).toString("utf8"));
      if (!parsed || typeof parsed !== "object" || typeof parsed.cwd !== "string" || !path.isAbsolute(parsed.cwd)
          || !parsed.accountContext || typeof parsed.accountContext.codex !== "string" || !parsed.accountContext.codex) return null;
      const identity = senderIdentity(parsed.sender);
      if (!hasValidStoredScope(identity.cwd, parsed.cwd)) return null;
      const normalized = { ...parsed, sender: identity };
      codexReceipts.set(requestId, normalized);
      return normalized;
    } catch { return null; }
    finally { fs.closeSync(descriptor); }
  }
  let peer;
  let peerCwd;
  let paused = false;
  let closed = false;

  function operation(sender, beforeSend, required = false, target, providers) {
    if (closed || paused) throw blocked("Antigravity outbound targets are closed or quiesced");
    if (required && typeof beforeSend !== "function") throw blocked("A live Antigravity sender revalidation callback is required");
    const identity = senderIdentity(sender);
    const cwd = captureDirectory(identity.cwd);
    const root = roots.capture(cwd.path, "Antigravity sender project");
    const rawAccounts = readAccounts();
    const fallbackClaude = target === "codex" || rawAccounts?.claude?.status === "verified" ? null : claudeAccounts(rawAccounts)[0] ?? null;
    const accounts = fallbackClaude ? { ...rawAccounts, claude: fallbackClaude } : rawAccounts;
    const resolvedProviders = providers ?? (target === "codex" ? ["codex"] : target === "claude" ? ["claude"] : ["claude", "codex"]);
    const accountContext = requireBridgeAccounts(accounts, { providers: resolvedProviders });
    const checkLocal = (selected) => {
      if (closed || paused) throw blocked("Antigravity outbound targets are closed or quiesced");
      assertAccounts(selected);
      roots.recheck(root, "Antigravity sender project");
      const current = captureDirectory(identity.cwd);
      if (!sameDirectory(current.path, cwd.path) || current.identity !== cwd.identity) throw blocked("Antigravity sender project changed before delivery");
    };
    const checkFor = (selected) => async () => {
      checkLocal(selected);
      const refreshed = await beforeSend?.();
      if (refreshed?.provider && JSON.stringify(senderIdentity(refreshed)) !== JSON.stringify(identity)) throw blocked("Antigravity sender identity or permissions changed before delivery");
      checkLocal(selected);
    };
    const context = { identity, cwd: cwd.path, accounts, accountContext, check: checkFor(accountContext), checkLocal: () => checkLocal(accountContext) };
    context.forClaude = (account) => {
      if (account.fingerprint === accountContext.claude) return context;
      const selected = Object.freeze({ ...accountContext, claude: account.fingerprint });
      return { ...context, accounts: { ...accounts, claude: account }, accountContext: selected, check: checkFor(selected), checkLocal: () => checkLocal(selected) };
    };
    return context;
  }

  function claudeContexts(context) {
    const fingerprints = new Set();
    return claudeAccounts(context.accounts).filter(({ fingerprint }) => !fingerprints.has(fingerprint) && fingerprints.add(fingerprint)).map(context.forClaude);
  }

  async function claudeOwner(context, sessionId, taskId) {
    const contexts = claudeContexts(context);
    if (contexts.length < 2) return context;
    const live = listSessions().filter((session) => session.sessionId === sessionId && session.alive);
    if (live.length === 1) {
      const match = matchClaudeAccount(context.accounts, live[0], readContext);
      return match ? context.forClaude(match.account) : context;
    }
    const owners = [];
    for (const candidate of contexts) {
      const tasks = await listTasks(candidate.accounts.claude);
      if (Array.isArray(tasks) && tasks.some((task) => task.cliSessionId === sessionId && (taskId === undefined || task.taskId === taskId))) owners.push(candidate);
    }
    return owners.length === 1 ? owners[0] : context;
  }

  async function request(context, name, args, beforeSend = context.check) {
    const response = await relay.requestDesktop(name, args, { accountContext: context.accountContext, beforeSend });
    try { await context.check(); }
    catch (error) { if (name === "send_message_to_thread") error.deliveryState = "unknown"; throw error; }
    return response.result;
  }

  async function projects(context, matchScope = null) {
    const result = await request(context, "list_projects", {});
    if (!Array.isArray(result?.projects)) throw Object.assign(blocked("Native Codex saved projects are unavailable"), { code: "CODEX_PROJECTS_UNAVAILABLE" });
    const idCounts = new Map();
    for (const project of result.projects) {
      if (typeof project?.projectId === "string" && project.projectId) {
        idCounts.set(project.projectId, (idCounts.get(project.projectId) ?? 0) + 1);
      }
    }
    const matcher = matchScope ?? createScopeMatcher(context.cwd);
    const byId = new Map();
    const byCwd = new Map();
    for (const project of result.projects) {
      if (project?.projectKind !== "local" || project.hostId !== "local" || typeof project.projectId !== "string" || !project.projectId) continue;
      const targetScope = matcher(project.path);
      if (!targetScope) continue;
      if (idCounts.get(project.projectId) !== 1 || byCwd.has(targetScope.cwd)) {
        throw Object.assign(blocked("Sender project must match at most one saved local Codex project per checkout"), { code: "CODEX_PROJECT_UNMATCHED" });
      }
      byId.set(project.projectId, project);
      byCwd.set(targetScope.cwd, project);
    }
    if (!byId.size) {
      throw Object.assign(blocked("Sender project must match at least one saved local Codex project"), { code: "CODEX_PROJECT_UNMATCHED" });
    }
    return { byId, byCwd };
  }

  function threadRecord(thread, threadId, projectCatalog, context, requireProjectId = true, matchScope = null, expectedProjectId = undefined) {
    if (thread?.id !== threadId || thread.kind !== "codex" || thread.hostId !== "local") throw blocked("Exact Codex task does not belong to the current account's matching saved project");
    const targetScope = matchScope ? matchScope(thread.cwd) : captureTargetScope(context.cwd, thread.cwd);
    if (!targetScope) throw blocked("Exact Codex task does not belong to the current account's matching saved project");
    if (expectedProjectId !== undefined) {
      if ((requireProjectId || thread.projectId !== undefined) && thread.projectId !== expectedProjectId) {
        throw blocked("Exact Codex task does not belong to the current account's matching saved project");
      }
    } else if (requireProjectId && (typeof thread.projectId !== "string" || !projectCatalog?.byId?.has(thread.projectId))
        || thread.projectId !== undefined && !projectCatalog?.byId?.has(thread.projectId)) {
      throw blocked("Exact Codex task does not belong to the current account's matching saved project");
    }
    const state = codexThreadState(thread);
    return { threadId, conversationId: threadId, projectId: thread.projectId ?? expectedProjectId, cwd: targetScope.cwd, title: thread.title ?? null, status: thread.status ?? null, state, ready: state === "idle", compatible: true, ...(thread.updatedAt ? { updatedAt: thread.updatedAt } : {}), hostId: "local", target: "codex" };
  }

  function assertAutoDestination(context, cwd, idle) {
    if (!sameDirectory(context.cwd, cwd) || !idle) throw blocked("Automatic delivery requires an idle task in the sender's exact checkout");
  }

  async function codexRecipient(context, threadId, automatic = false) {
    if (!UUID.test(threadId ?? "")) throw blocked("An exact existing Codex task UUID is required");
    const projectCatalog = await projects(context);
    const inventory = await request(context, "list_threads", { limit: 50 });
    if (!Array.isArray(inventory?.threads) || !Array.isArray(inventory?.pinnedThreads ?? [])) throw blocked("Native Codex task inventory is unavailable");
    const matches = [...(inventory.pinnedThreads ?? []), ...inventory.threads].filter((thread) => thread?.id === threadId);
    if (!matches.length) throw blocked("Exact Codex task must be an existing recent or pinned task");
    let matched;
    for (const thread of matches) {
      const candidate = threadRecord(thread, threadId, projectCatalog, context, true);
      if (automatic) assertAutoDestination(context, candidate.cwd, candidate.ready);
      if (matched && (matched.projectId !== candidate.projectId || !sameDirectory(matched.cwd, candidate.cwd))) {
        throw blocked("Exact Codex task has conflicting project metadata");
      }
      matched = candidate;
    }
    const targetScope = captureTargetScope(context.cwd, matched.cwd);
    const envelope = await relay.requestDesktop("read_thread", { threadId, hostId: "local", turnLimit: 1, includeOutputs: false, maxOutputCharsPerItem: 1 }, { accountContext: context.accountContext, beforeSend: context.check });
    await context.check();
    const record = threadRecord(envelope.result?.thread, threadId, projectCatalog, context, false, null, matched.projectId);
    if (automatic) assertAutoDestination(context, record.cwd, record.ready);
    if (!sameDirectory(record.cwd, matched.cwd)) throw blocked("Exact Codex task workspace changed during inspection");
    recheckTargetScope(targetScope);
    return { ...record, targetScope, executorThreadId: envelope.executorThreadId ?? null, latestTurnId: envelope.result?.turns?.[0]?.id ?? null, thread: envelope.result?.thread };
  }

  function claudeRecipient(context, sessionId, taskId, matchScope = null, automatic = false) {
    if (typeof sessionId !== "string" || !sessionId || taskId !== undefined && (typeof taskId !== "string" || !taskId)) throw blocked("Exact Claude sessionId and native taskId are required");
    const candidates = listSessions({ includeActivity: automatic }).filter((session) => session.sessionId === sessionId);
    if (candidates.length !== 1) throw blocked("Exact Claude session is missing or ambiguous");
    const session = candidates[0];
    if (!session.alive || session.entrypoint !== "claude-desktop" || !session.socket) throw blocked("Claude destination must be a live Desktop Code session in the sender project");
    const targetScope = matchScope ? matchScope(session.cwd) : captureTargetScope(context.cwd, session.cwd);
    if (!targetScope) throw blocked("Claude destination must be a live Desktop Code session in the sender project");
    if (automatic) assertAutoDestination(context, targetScope.cwd, claudeSessionState(session.activity) === "idle");
    assertProcess(session);
    const desktop = readContext(session, context.accounts.claude);
    const expectedTaskId = taskId ?? desktop?.taskId;
    if (desktop?.status !== "matched" || typeof expectedTaskId !== "string" || !expectedTaskId || desktop.taskId !== expectedTaskId || desktop.accountFingerprint !== context.accountContext.claude
        || !sameDirectory(captureDirectory(desktop.cwd).path, targetScope.cwd)) throw blocked("Claude native task identity or current account does not match");
    return { ...session, cwd: targetScope.cwd, targetScope, desktop, inbound: readInbound(targetScope.cwd) };
  }

  function savedClaudeTask(context, tasks, sessionId, taskId, matchScope = null) {
    if (!Array.isArray(tasks) || tasks.length > 8192) throw blocked("Saved Claude Desktop tasks cannot be verified");
    const matches = taskId !== undefined ? tasks.filter((task) => task.taskId === taskId) : tasks.filter((task) => task.cliSessionId === sessionId && task.isArchived === false);
    const task = matches[0];
    const resolvedTaskId = taskId ?? task?.taskId;
    if (matches.length !== 1 || typeof resolvedTaskId !== "string" || !resolvedTaskId.startsWith("local_") || !UUID.test(resolvedTaskId.slice(6)) || task.fileTaskId !== resolvedTaskId || task.isArchived !== false
        || !UUID.test(sessionId ?? "") || task.cliSessionId !== sessionId
        || typeof task.title !== "string" || !task.title.trim() || task.title.length > 1024 || /[\u0000-\u001f\u007f]/u.test(task.title)) throw blocked("Exact saved Claude Desktop task and session identity cannot be verified");
    const targetScope = matchScope ? matchScope(task.cwd) : captureTargetScope(context.cwd, task.cwd);
    if (!targetScope) throw blocked("Exact saved Claude Desktop task and session identity cannot be verified");
    return { target: "claude", sessionId, taskId: resolvedTaskId, cwd: targetScope.cwd, title: task.title, status: "dormant", recoverable: false, code: "CLAUDE_SESSION_NOT_READY" };
  }

  async function recoverClaudeRecipient(context, sessionId, taskId) {
    if (listSessions().some((session) => session.sessionId === sessionId && session.alive)) return claudeRecipient(context, sessionId, taskId);
    const saved = savedClaudeTask(context, await listTasks(context.accounts.claude), sessionId, taskId);
    await context.check();
    const resolved = await recoverClaudeDesktopSession({
      target: "auto", expectedCwd: saved.cwd, expectedTaskId: saved.taskId, sessions: listSessions(), account: context.accounts.claude, readContext,
    }, {
      listTasks: () => listTasks(context.accounts.claude), listSessions, beforeInspect: context.check,
    });
    await context.check();
    const recovered = claudeRecipient(context, resolved.session.sessionId, saved.taskId);
    if (!sameDirectory(recovered.cwd, saved.cwd)) throw blocked("Claude destination workspace changed during recovery");
    return recovered;
  }

  async function list({ target = "all", sender, beforeSend, searchTerm, status = "all", limit } = {}) {
    if (!["all", "codex", "claude"].includes(target)) throw blocked("Target must be codex, claude, or all");
    const listCodex = async (context) => {
      const matchScope = createScopeMatcher(context.cwd);
      const projectCatalog = await projects(context, matchScope);
      const result = await request(context, "list_threads", { limit: 50 });
      if (!Array.isArray(result?.threads) || !Array.isArray(result?.pinnedThreads ?? [])) throw blocked("Native Codex task inventory is unavailable");
      const records = [];
      const seen = new Set();
      for (const thread of [...(result.pinnedThreads ?? []), ...result.threads]) {
        if (seen.has(thread?.id)) continue;
        try {
          const row = threadRecord(thread, thread.id, projectCatalog, context, true, matchScope);
          if (!UUID.test(row.threadId)) continue;
          records.push(row);
          seen.add(thread.id);
        } catch {}
      }
      return records;
    };
    const listClaude = async (caller) => {
      const rows = [];
      const failures = [];
      let succeeded = 0;
      const sessions = listSessions({ includeActivity: true });
      const matchScope = createScopeMatcher(caller.cwd);
      for (const context of claudeContexts(caller)) {
        try {
          await context.check();
          await listClaudeAccount(context, sessions, rows, matchScope);
          succeeded += 1;
        } catch (error) {
          failures.push(sourceFailure("claude", error));
        }
      }
      if (!rows.length && succeeded === 0 && failures.length > 0) {
        throw Object.assign(blocked(failures.map((item) => `${item.source} (${item.code}): ${item.reason}`).join("; ")), {
          code: failures[0].code,
          unavailable: failures,
        });
      }
      return { rows, failures };
    };
    const listClaudeAccount = async (context, sessions, rows, matchScope) => {
      for (const session of sessions) {
        try {
          const desktop = readContext(session, context.accounts.claude);
          const verified = claudeRecipient(context, session.sessionId, desktop?.taskId, matchScope);
          let compatible = true;
          let compatibilityReason;
          try { assertRecipientClass(verified, context.identity); }
          catch (error) { compatible = false; compatibilityReason = error.message; }
          const state = claudeSessionState(session.activity);
          const ready = state === "idle" && compatible;
          const rowStatus = ready ? "ready" : state === "unknown" ? "connected" : state;
          rows.push({ target: "claude", sessionId: verified.sessionId, conversationId: verified.sessionId, taskId: verified.desktop.taskId, cwd: verified.cwd, title: verified.desktop.title ?? null, permissionClass: verified.desktop.permissionClass ?? null, inboundPolicy: verified.inbound?.value ?? null, status: rowStatus, state, ready, compatible, ...(compatibilityReason ? { compatibilityReason } : {}) });
        } catch {}
      }
      const tasks = await listTasks(context.accounts.claude);
      if (!Array.isArray(tasks) || tasks.length > 8192) throw blocked("Saved Claude Desktop tasks cannot be verified");
      for (const task of tasks) {
        if (rows.some((row) => row.taskId === task.taskId) || sessions.some((session) => session.sessionId === task.cliSessionId && session.alive)) continue;
        try { rows.push({ ...savedClaudeTask(context, tasks, task.cliSessionId, task.taskId, matchScope), conversationId: task.cliSessionId, state: "dormant", ready: false, compatible: false }); } catch {}
      }
    };
    let records = [];
    const unavailable = [];
    if (target === "all") {
      const codexTask = Promise.resolve().then(async () => {
        const ctx = operation(sender, beforeSend, false, "codex");
        await ctx.check();
        return listCodex(ctx);
      });
      const claudeTask = Promise.resolve().then(async () => {
        const ctx = operation(sender, beforeSend, false, "claude", ["claude"]);
        await ctx.check();
        return listClaude(ctx);
      });
      const [codexRes, claudeRes] = await Promise.allSettled([codexTask, claudeTask]);
      if (codexRes.status === "fulfilled") records.push(...codexRes.value);
      else unavailable.push(sourceFailure("codex", codexRes.reason));
      if (claudeRes.status === "fulfilled") {
        records.push(...claudeRes.value.rows);
        unavailable.push(...claudeRes.value.failures);
      } else {
        unavailable.push(sourceFailure("claude", claudeRes.reason));
      }
      if (unavailable.length && codexRes.status === "rejected" && claudeRes.status === "rejected") {
        throw Object.assign(blocked(unavailable.map((item) => `${item.source} (${item.code}): ${item.reason}`).join("; ")), {
          code: unavailable[0].code,
          unavailable,
          cause: codexRes.reason,
        });
      }
    } else {
      const context = operation(sender, beforeSend, false, target, [target]);
      await context.check();
      if (target === "codex") {
        records = await listCodex(context);
      } else {
        const claudeResult = await listClaude(context);
        records = claudeResult.rows;
        unavailable.push(...claudeResult.failures);
      }
      await context.check();
    }
    const needle = searchTerm?.trim().toLowerCase();
    const filtered = records.filter((row) => {
      if (status && status !== "all") {
        if (status === "ready" && row.ready !== true) return false;
        if (status === "idle" && row.state !== "idle") return false;
        if (status === "busy" && row.state !== "running" && row.state !== "waiting") return false;
        if (status === "dormant" && row.state !== "dormant") return false;
      }
      if (needle) {
        const haystack = `${row.title ?? ""} ${row.conversationId ?? ""} ${row.threadId ?? ""} ${row.taskId ?? ""}`.toLowerCase();
        if (!haystack.includes(needle)) return false;
      }
      return true;
    });
    const items = limit ? filtered.slice(0, limit) : filtered;
    return unavailable.length ? { partial: true, items, unavailable } : items;
  }

  async function send({ target, threadId, sessionId, taskId, requestId, cwd, prompt, sender, beforeSend, automatic = false } = {}) {
    let context = operation(sender, beforeSend, true, target);
    const requestedScope = captureTargetScope(context.cwd, cwd);
    if (automatic && !sameDirectory(requestedScope.cwd, context.cwd)) throw blocked("Automatic delivery requires the sender's exact checkout");
    if (typeof prompt !== "string" || !prompt.trim() || Buffer.byteLength(prompt) > 65536) throw blocked("Prompt must contain between 1 and 65536 UTF-8 bytes");
    await context.check();
    const text = `[Agent handoff from Antigravity conversation ${context.identity.id}; native recipient permissions remain in effect.]\n\n${prompt}`;
    if (target === "codex") {
      const recipient = await beforeDispatch(() => codexRecipient(context, threadId, automatic));
      const watermark = captureWatermark({ threadId, expectedCwd: recipient.cwd, desktopEvidence: { thread: recipient.thread, latestTurnId: recipient.latestTurnId } });
      let tracking = { tracked: false, durable: false };
      if (requestId && UUID.test(requestId)) {
        tracking = persistCodexReceipt(requestId, { operation: "send_message_to_thread", threadId, previousTurnId: recipient.latestTurnId, expectedCwd: recipient.cwd, executorThreadId: recipient.executorThreadId, prompt: text, watermark, sender: context.identity, accountContext: context.accountContext, cwd: recipient.cwd }, { requireDurable: Boolean(observationDirectory) });
      }
      try {
        const result = await request(context, "send_message_to_thread", { threadId, prompt: text }, async () => {
          await context.check();
          recheckTargetScope(requestedScope);
          recheckTargetScope(recipient.targetScope);
          const current = await codexRecipient(context, threadId, automatic);
          if (current.projectId !== recipient.projectId || !sameDirectory(current.cwd, recipient.cwd)) throw blocked("Codex destination changed before delivery");
          recheckTargetScope(current.targetScope);
          await context.check();
        });
        if (!isConfirmedDesktopSend(result, threadId)) throw Object.assign(new Error("Codex Desktop did not confirm the requested thread's delivery"), { code: "CODEX_SEND_UNCONFIRMED", deliveryState: "unknown" });
        return { target, threadId, conversationId: threadId, cwd: recipient.cwd, status: "accepted", completed: false, accountContext: context.accountContext, ...(requestId ? { codexTracked: tracking.tracked, codexObservationDurable: tracking.durable } : {}), result };
      } catch (error) {
        if (!error.deliveryState) error.deliveryState = error.sent === false || error.reachedCompanion === false ? "not_sent" : "unknown";
        if (error.deliveryState === "not_sent" && tracking.tracked) {
          removeCodexReceipt(requestId);
        } else if (error.deliveryState === "unknown") {
          error.conversationId = threadId;
          error.accountContext = context.accountContext;
        }
        throw error;
      }
    }
    if (target !== "claude") throw blocked("Target must be codex or claude");
    context = await claudeOwner(context, sessionId, taskId);
    const recipient = automatic ? claudeRecipient(context, sessionId, taskId, null, true) : await recoverClaudeRecipient(context, sessionId, taskId);
    const resolvedTaskId = taskId ?? recipient.desktop.taskId;
    assertRecipientClass(recipient, context.identity);
    if (!peer) {
      peerCwd = context.cwd;
      peer = peerFactory({ name: `antigravity-${process.pid}`, cwd: peerCwd, signalExit: false, env, protectSocket: protectCurrentUserPipe });
    }
    await peer.start();
    let msgId;
    try {
      const outcome = await peer.sendAndWait(recipient.socket, text, {
        timeoutMs: 0, permissionMode: context.identity.mode, transcriptSession: recipient, accountContext: context.accountContext,
        recipient: { permissionMode: recipient.desktop.permissionMode ?? null, permissionClass: recipient.desktop.permissionClass ?? null, inboundPolicy: recipient.inbound?.value ?? null },
        beforeSend: async () => {
          await context.check();
          recheckTargetScope(requestedScope);
          recheckTargetScope(recipient.targetScope);
          const current = claudeRecipient(context, recipient.sessionId, resolvedTaskId, null, automatic);
          if (!sameClaudeDesktopRecipient(recipient, current) || !sameDirectory(recipient.cwd, current.cwd)) throw blocked("Claude session process or socket changed before delivery");
          recheckTargetScope(current.targetScope);
          assertRecipientClass(current, context.identity);
          await context.check();
        },
      });
      msgId = outcome.msgId;
      receipts.set(msgId, { sender: context.identity, accountContext: context.accountContext, cwd: recipient.cwd });
      await context.check();
      return { target, sessionId: recipient.sessionId, conversationId: recipient.sessionId, taskId: resolvedTaskId, cwd: recipient.cwd, msgId, status: outcome.delivery?.status ?? "sent_unconfirmed", completed: false, accountContext: context.accountContext };
    } catch (error) {
      if (error.msgId && error.code !== "PEER_REPLY_PENDING") receipts.set(error.msgId, { sender: context.identity, accountContext: context.accountContext, cwd: recipient.cwd });
      if (msgId) error.msgId = msgId;
      if (msgId || error.deliveryUncertain) error.deliveryState = "unknown";
      else if (!error.deliveryState) error.deliveryState = "not_sent";
      if (error.deliveryState === "unknown") {
        error.conversationId = recipient.sessionId;
        error.accountContext = context.accountContext;
      }
      throw error;
    }
  }

  async function create({ target, requestId, cwd, prompt, name, prepareProject = true, sender, beforeSend } = {}) {
    if (!["codex", "claude"].includes(target)) throw blocked("Creating new conversations is supported only for codex or claude");
    const context = operation(sender, beforeSend, true, target);
    if (!UUID.test(requestId ?? "")) throw blocked("A valid requestId UUID is required");
    if (!sameDirectory(captureDirectory(cwd).path, context.cwd)) throw blocked("Destination directory must match the verified Antigravity sender project");
    if (typeof prompt !== "string" || !prompt.trim() || Buffer.byteLength(prompt) > 65536) throw blocked("Prompt must contain between 1 and 65536 UTF-8 bytes");
    await context.check();
    const text = `[Agent handoff from Antigravity conversation ${context.identity.id}; native recipient permissions remain in effect.]\n\n${prompt}`;
    if (target === "claude") {
      if (!prepareProject) throw blocked("Creating a new Claude Desktop session requires prepareProject: true");
      const started = await prepareClaudeStart({
        target: "new",
        cwd: context.cwd,
        message: text,
        directMessage: text,
        source: `Antigravity conversation ${context.identity.id}`,
        requestId,
        sender: { threadId: context.identity.id, turnId: requestId, cwd: context.cwd, mode: context.identity.mode },
        account: context.accounts.claude,
        accounts: context.accountContext,
        rootPolicy: roots,
        verifyCurrent: () => assertAccounts(context.accountContext),
        verifySender: context.check,
      });
      if (started?.duplicate) {
        return { target: "claude", sessionId: started.duplicate.sessionId, conversationId: started.duplicate.sessionId, taskId: started.duplicate.taskId, cwd: context.cwd, msgId: started.duplicate.msgId, status: "sent_unconfirmed", completed: false, newTask: true, accountContext: context.accountContext };
      }
      const recipient = { ...started.session, inbound: readInbound(started.session.cwd) };
      if (!started.submittedMsgId) assertRecipientClass(recipient, context.identity);
      if (!peer) {
        peerCwd = context.cwd;
        peer = peerFactory({ name: `antigravity-${process.pid}`, cwd: peerCwd, signalExit: false, env, protectSocket: protectCurrentUserPipe });
      }
      try { await peer.start(); }
      catch (error) {
        if (started.submittedMsgId) Object.assign(error, { msgId: started.submittedMsgId, deliveryState: "unknown" });
        throw error;
      }
      let msgId;
      let preparedId;
      let reserved = false;
      try {
        const outcome = await peer.sendAndWait(recipient.socket, text, {
          timeoutMs: 0,
          permissionMode: context.identity.mode,
          transcriptSession: recipient,
          accountContext: context.accountContext,
          ...(started.submittedMsgId ? { submittedMsgId: started.submittedMsgId } : { onPrepared: async (id) => {
            preparedId = id;
            await started.onPrepared(id);
            reserved = true;
          } }),
          recipient: { permissionMode: recipient.desktop.permissionMode ?? null, permissionClass: recipient.desktop.permissionClass ?? null, inboundPolicy: recipient.inbound?.value ?? null },
          beforeSend: started.submittedMsgId ? undefined : async () => {
            await context.check();
            started.assertReady();
            assertRecipientClass(recipient, context.identity);
            await context.check();
          },
        });
        msgId = outcome.msgId;
        receipts.set(msgId, { sender: context.identity, accountContext: context.accountContext, cwd: context.cwd });
        await context.check();
        return { target: "claude", sessionId: recipient.sessionId, conversationId: recipient.sessionId, taskId: recipient.desktop.taskId, cwd: context.cwd, msgId, status: outcome.delivery?.status ?? "sent_unconfirmed", completed: false, newTask: true, accountContext: context.accountContext };
      } catch (error) {
        if (error.msgId && error.code !== "PEER_REPLY_PENDING" && (preparedId ? error.msgId === preparedId : error.sent !== false)) {
          if (started.onUnsent && reserved && error.sent === false) await started.onUnsent(preparedId).catch(() => {});
          receipts.set(error.msgId, { sender: context.identity, accountContext: context.accountContext, cwd: context.cwd });
        }
        if (msgId) error.msgId = msgId;
        if (msgId || error.deliveryUncertain) error.deliveryState = "unknown";
        else if (!error.deliveryState) error.deliveryState = "not_sent";
        if (error.deliveryState === "unknown") {
          error.conversationId = recipient.sessionId;
          error.accountContext = context.accountContext;
        }
        throw error;
      }
    }
    const resolveProject = async () => {
      const listed = await request(context, "list_projects", {});
      if (!Array.isArray(listed?.projects)) throw blocked("Native Codex saved projects are unavailable");
      let match = classifyDesktopProject(listed.projects, context.cwd);
      if (match.status === "absent" && prepareProject) {
        await openCodexProject(context.cwd, { timeoutMs: 15000, beforeOpen: async () => {
          await context.check();
          trustWorkspace(context.cwd, { app: "codex", env, recheck: context.checkLocal });
        } });
        const projectDeadline = now() + 15000;
        while (match.status === "absent" && now() < projectDeadline) {
          await pause(500);
          match = classifyDesktopProject((await request(context, "list_projects", {})).projects ?? [], context.cwd);
        }
      }
      if (match.status !== "matched") throw blocked("Codex Desktop has no single saved local project matching this directory");
      return match.project;
    };
    const project = await beforeDispatch(resolveProject);
    const title = creationTitle(prompt, name);
    const args = { prompt: text, title, target: { type: "project", projectId: project.projectId, environment: { type: "local" } } };
    const receiptId = requestId.toLowerCase();
    const probe = () => relay.requestDesktop("get_creation_receipt", { receiptId, requestHash: creationRequestHash(args) }, { accountContext: context.accountContext, beforeSend: context.check });
    let receiptEnvelope = await probe();
    await context.check();
    let dispatchError;
    let probeError;
    const reprobe = async () => {
      try { receiptEnvelope = await probe(); probeError = undefined; }
      catch (error) { probeError = error; }
    };
    if (receiptEnvelope.result?.status === "missing") {
      try {
        await relay.requestDesktop("create_thread", args, { accountContext: context.accountContext, beforeSend: context.check, creationReceiptId: receiptId, timeoutMs: 30000 });
      } catch (error) { dispatchError = error; }
      await reprobe();
      if (!probeError && receiptEnvelope.result?.status === "missing" && dispatchError?.sent === false) throw dispatchError;
    }
    const deadline = now() + 30000;
    while ((probeError || ["missing", "pending"].includes(receiptEnvelope.result?.status)) && now() < deadline) {
      await pause(500);
      await reprobe();
    }
    if (probeError) throw Object.assign(new Error(`Codex Desktop did not confirm the new task: ${probeError.message}`), { deliveryState: "unknown", accountContext: context.accountContext });
    const created = receiptEnvelope.result?.status === "completed" ? receiptEnvelope.result.result : null;
    if (!UUID.test(created?.threadId ?? "") || created.hostId !== "local" || !isConfirmedDesktopSend(created, created.threadId)) {
      throw Object.assign(new Error(`Codex Desktop did not confirm the new task: ${receiptEnvelope.result?.error?.message ?? dispatchError?.message ?? "unknown outcome"}`), { deliveryState: "unknown", accountContext: context.accountContext });
    }
    const threadId = created.threadId;
    const verifyDeadline = now() + 15000;
    let turnId = null;
    let executorThreadId = receiptEnvelope.executorThreadId ?? null;
    while (now() < verifyDeadline) {
      try {
        const readEnvelope = await relay.requestDesktop("read_thread", { threadId, hostId: "local", turnLimit: 1, includeOutputs: false, maxOutputCharsPerItem: 1 }, { accountContext: context.accountContext, beforeSend: context.check });
        executorThreadId = readEnvelope.executorThreadId ?? executorThreadId;
        turnId = readEnvelope.result?.turns?.[0]?.id ?? null;
        if (turnId) break;
      } catch {}
      await pause(500);
    }
    const tracking = persistCodexReceipt(requestId, { operation: "create_thread", threadId, turnId, expectedCwd: context.cwd, executorThreadId, prompt: text, sender: context.identity, accountContext: context.accountContext, cwd: context.cwd });
    try { await context.check(); }
    catch (error) {
      error.deliveryState = "unknown";
      error.conversationId = threadId;
      error.accountContext = context.accountContext;
      throw error;
    }
    return {
      target: "codex",
      threadId,
      conversationId: threadId,
      turnId,
      cwd: context.cwd,
      title,
      status: "accepted",
      completed: false,
      newTask: true,
      codexTracked: tracking.tracked,
      codexObservationDurable: tracking.durable,
      ...(tracking.code ? { replyObservation: { status: "memory_only", code: tracking.code, reason: tracking.reason } } : {}),
      accountContext: context.accountContext,
    };
  }

  async function read({ target, threadId, sessionId, taskId, cwd, msgId, requestId, turnId, limit, includeOutputs, includeTranscript, sender, beforeSend } = {}) {
    let context = operation(sender, beforeSend, false, target ?? "claude");
    if (cwd !== undefined) captureTargetScope(context.cwd, cwd);
    await context.check();
    if (target === "codex") {
      if (requestId !== undefined) {
        const receipt = loadCodexReceipt(requestId);
        if (!receipt) throw Object.assign(new Error("The native Codex observation receipt is unavailable in this bridge process"), { code: "ANTIGRAVITY_NATIVE_RECEIPT_UNAVAILABLE" });
        if (receipt.sender.id !== context.identity.id || threadId != null && receipt.threadId !== threadId || !hasValidStoredScope(context.cwd, receipt.cwd)) throw blocked("Receipt does not belong to this Antigravity conversation or thread");
        assertAccounts(receipt.accountContext);
        const recipient = await codexRecipient(context, receipt.threadId);
        if (!sameDirectory(recipient.cwd, receipt.cwd)) throw blocked("Codex destination changed");
        if (receipt.executorThreadId && recipient.executorThreadId && recipient.executorThreadId !== receipt.executorThreadId) {
          return { target: "codex", threadId: receipt.threadId, status: "accepted", completed: false, replyObservation: { status: "unavailable", reason: "Codex relay executor changed" } };
        }
        const desktopEvidence = { thread: recipient.thread, latestTurnId: recipient.latestTurnId };
        if (receipt.operation === "create_thread") {
          const resolvedExecutor = receipt.executorThreadId ?? recipient.executorThreadId ?? null;
          if (!resolvedExecutor) {
            return { target: "codex", threadId: receipt.threadId, status: "accepted", completed: false, threadStatus: recipient.state, replyObservation: { status: "pending", turnId: receipt.turnId ?? null } };
          }
          const activeReceipt = { ...receipt, executorThreadId: resolvedExecutor };
          const seen = resolveCodexNativeCreationResponse({ ...activeReceipt, desktopEvidence }, options.observeCreation);
          const complete = isCompletedTurn(seen);
          const resolvedTurnId = typeof seen.turnId === "string" && UUID.test(seen.turnId) ? seen.turnId : null;
          const correlated = Boolean(resolvedTurnId) && (complete || seen.dispatchObserved === true);
          if (correlated && (resolvedTurnId !== receipt.turnId || resolvedExecutor !== receipt.executorThreadId)) {
            persistCodexReceipt(requestId, { ...activeReceipt, turnId: resolvedTurnId });
          }
          if (complete && resolvedTurnId) return completedCodexTurn(receipt, { ...seen, turnId: resolvedTurnId });
          if (/\[check=lifecycle_failure/.test(seen.reason ?? "") && correlated) {
            return { target: "codex", threadId: receipt.threadId, status: "failed", completed: false, reason: seen.reason, replyObservation: { status: "failed", code: "CODEX_TURN_FAILED", reason: seen.reason } };
          }
          return { target: "codex", threadId: receipt.threadId, status: "accepted", completed: false, threadStatus: recipient.state, replyObservation: { status: "pending", turnId: resolvedTurnId } };
        }
        if (receipt.watermark?.status === "available") {
          const seen = observeDispatch({ ...receipt, desktopEvidence });
          if (isCompletedTurn(seen)) return completedCodexTurn(receipt, seen);
          if (seen.status === "pending") {
            return { target: "codex", threadId: receipt.threadId, status: "accepted", completed: false, threadStatus: recipient.state, replyObservation: { status: "pending", ...(seen.turnId ? { turnId: seen.turnId, dispatchObserved: Boolean(seen.dispatchObserved) } : {}) } };
          }
          if (/\[check=lifecycle_failure/.test(seen.reason ?? "")) {
            return { target: "codex", threadId: receipt.threadId, status: "failed", completed: false, reason: seen.reason, replyObservation: { status: "failed", code: "CODEX_TURN_FAILED", reason: seen.reason } };
          }
          return { target: "codex", threadId: receipt.threadId, status: "accepted", completed: false, threadStatus: recipient.state, replyObservation: { status: "unavailable", reason: seen.reason } };
        }
        return { target: "codex", threadId: receipt.threadId, status: "accepted", completed: false, threadStatus: recipient.state, latestTurnId: recipient.latestTurnId, replyObservation: { status: "unavailable", reason: receipt.watermark?.reason ?? "Rollout watermark unavailable" } };
      }
      const recipient = await codexRecipient(context, threadId);
      if (turnId) {
        const inspected = inspectTurn({ threadId, turnId, expectedCwd: recipient.cwd, desktopEvidence: { thread: recipient.thread, latestTurnId: recipient.latestTurnId } });
        return { target: "codex", threadId, conversationId: threadId, cwd: recipient.cwd, turnId, ...inspected };
      }
      const result = await request(context, "read_thread", { threadId, hostId: "local", turnLimit: limit ? Math.min(limit, 10) : 3, includeOutputs: Boolean(includeOutputs), maxOutputCharsPerItem: limit ? 8000 : 4000 });
      const current = threadRecord(result?.thread, threadId, null, context, false, null, recipient.projectId);
      if (!sameDirectory(current.cwd, recipient.cwd)) throw blocked("Codex destination changed");
      return { target: "codex", threadId, conversationId: threadId, cwd: recipient.cwd, threadStatus: codexThreadState(result?.thread), latestTurnId: result?.turns?.[0]?.id ?? null, messages: extractCodexMessages(result?.turns), result };
    }
    if (target !== undefined && target !== "claude") throw blocked("Target must be codex or claude");
    if (sessionId !== undefined) context = await claudeOwner(context, sessionId, taskId);
    if (msgId === undefined) {
      if (!listSessions().some((session) => session.sessionId === sessionId && session.alive)) {
        const task = savedClaudeTask(context, await listTasks(context.accounts.claude), sessionId, taskId);
        const messages = includeTranscript === true ? readClaudeTranscript(sessionId, task.cwd, limit ?? 10).messages : undefined;
        await context.check();
        return { ...task, ...(messages ? { messages } : {}) };
      }
      const recipient = claudeRecipient(context, sessionId, taskId);
      const messages = includeTranscript === true ? readClaudeTranscript(recipient.sessionId, recipient.cwd, limit ?? 10).messages : undefined;
      await context.check();
      return { target: "claude", sessionId, conversationId: sessionId, taskId: recipient.desktop.taskId, cwd: recipient.cwd, title: recipient.desktop.title ?? null, permissionClass: recipient.desktop.permissionClass ?? null, inboundPolicy: recipient.inbound?.value ?? null, ...(messages ? { messages } : {}) };
    }
    const receipt = receipts.get(msgId);
    if (!receipt) {
      if (UUID.test(sessionId ?? "")) {
        let verifiedCwd = null;
        try {
          const live = listSessions().find((item) => item.sessionId === sessionId && item.alive);
          if (live) {
            const desktop = readContext(live, context.accounts.claude);
            verifiedCwd = claudeRecipient(context, sessionId, desktop?.taskId).cwd;
          } else {
            const tasks = await listTasks(context.accounts.claude);
            const matchedTask = Array.isArray(tasks) ? tasks.find((item) => item.cliSessionId === sessionId && item.isArchived === false) : null;
            if (matchedTask) {
              verifiedCwd = savedClaudeTask(context, tasks, sessionId, matchedTask.taskId).cwd;
            }
          }
        } catch { verifiedCwd = null; }
        if (verifiedCwd) {
          const seen = readClaudeOutcome(sessionId, verifiedCwd, msgId, { reportMissing: true });
          await context.check();
          if (seen?.status === "reply_received" && seen.reply?.inReplyTo === msgId && typeof seen.reply.text === "string") {
            return { msgId, status: "reply_received", reply: seen.reply.text, source: "transcript-recovery", sessionId, cwd: verifiedCwd };
          }
          if (seen?.reasonCode === "CLAUDE_RECIPIENT_API_ERROR" && seen.inReplyTo === msgId) {
            return { msgId, status: "failed", reasonCode: seen.reasonCode, reason: seen.reason, source: "transcript-recovery", sessionId, cwd: verifiedCwd };
          }
          if (seen?.status === "interrupted") {
            return { msgId, status: "interrupted", reasonCode: seen.reasonCode, reason: seen.reason, source: "transcript-recovery", sessionId, cwd: verifiedCwd };
          }
        }
      }
      throw Object.assign(new Error("The native receipt is unavailable in this bridge process"), { code: "ANTIGRAVITY_NATIVE_RECEIPT_UNAVAILABLE" });
    }
    if (receipt.sender.id !== context.identity.id || !hasValidStoredScope(context.cwd, receipt.cwd)) throw blocked("Receipt does not belong to this Antigravity conversation");
    assertAccounts(receipt.accountContext?.claude ? { claude: receipt.accountContext.claude } : receipt.accountContext);
    const result = peer.readDelivery(msgId);
    await context.check();
    return result;
  }

  async function close() {
    closed = true;
    peer?.stop();
    await peer?.closed;
  }

  const reloadReason = () => peer?.reloadReason() ?? null;

  async function quiesce() {
    const reason = reloadReason();
    if (reason) throw new Error(reason);
    paused = true;
    await peer?.quiesce();
  }

  function exportReloadState() {
    if (!paused || reloadReason()) throw new Error("Quiesce Antigravity targets before exporting reload state");
    return cloneReloadState({ receipts: [...receipts], ...(codexReceipts.size ? { codexReceipts: [...codexReceipts] } : {}), peer: peer ? { cwd: peerCwd, state: peer.exportReloadState() } : null });
  }

  function restoreReloadState(input) {
    if (peer || receipts.size || codexReceipts.size || closed) throw new Error("Antigravity reload state requires empty targets");
    const state = cloneReloadState(input);
    if (!state || !Array.isArray(state.receipts) || state.receipts.length > 100000
      || (state.codexReceipts !== undefined && (!Array.isArray(state.codexReceipts) || state.codexReceipts.length > 100000))
      || state.peer !== null && (!state.peer || typeof state.peer.cwd !== "string" || !path.isAbsolute(state.peer.cwd))) {
      throw new Error("Invalid Antigravity target reload state");
    }
    const restored = new Map();
    for (const pair of state.receipts) {
      if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== "string" || !pair[0] || restored.has(pair[0])) throw new Error("Invalid Antigravity receipt reload record");
      const record = pair[1];
      const identity = senderIdentity(record?.sender);
      if (typeof record.cwd !== "string" || !path.isAbsolute(record.cwd) || typeof identity.cwd !== "string" || !hasValidStoredScope(identity.cwd, record.cwd)
        || !record.accountContext || (record.accountContext.codex !== undefined && (typeof record.accountContext.codex !== "string" || !record.accountContext.codex))
        || typeof record.accountContext.claude !== "string" || !record.accountContext.claude) throw new Error("Invalid Antigravity receipt ownership reload record");
      restored.set(pair[0], { ...record, sender: identity });
    }
    const restoredCodex = new Map();
    for (const pair of state.codexReceipts ?? []) {
      if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== "string" || !UUID.test(pair[0]) || restoredCodex.has(pair[0].toLowerCase())) throw new Error("Invalid Antigravity Codex receipt reload record");
      const record = pair[1];
      const identity = senderIdentity(record?.sender);
      if (typeof record.cwd !== "string" || !path.isAbsolute(record.cwd) || typeof identity.cwd !== "string" || !hasValidStoredScope(identity.cwd, record.cwd)
        || !record.accountContext || typeof record.accountContext.codex !== "string" || !record.accountContext.codex) throw new Error("Invalid Antigravity Codex receipt ownership reload record");
      restoredCodex.set(pair[0].toLowerCase(), { ...record, sender: identity });
    }
    if (!state.peer && restored.size) throw new Error("Antigravity receipts require their native peer state");
    if (state.peer) {
      const nativeMessages = state.peer.state?.sentMessages;
      if (!Array.isArray(nativeMessages) || nativeMessages.length !== restored.size || nativeMessages.some(([id]) => !restored.has(id))) throw new Error("Antigravity receipt ownership does not match native peer state");
      const candidate = peerFactory({ name: `antigravity-${process.pid}`, cwd: state.peer.cwd, signalExit: false, env, protectSocket: protectCurrentUserPipe });
      candidate.restoreReloadState(state.peer.state);
      peer = candidate;
      peerCwd = state.peer.cwd;
    }
    for (const [id, record] of restored) receipts.set(id, record);
    for (const [id, record] of restoredCodex) codexReceipts.set(id, record);
  }

  async function activate() {
    if (closed) throw new Error("Antigravity targets are closed");
    await peer?.resume();
    paused = false;
  }

  async function readiness({ sender, beforeSend } = {}) {
    const accounts = readAccounts();
    const accountSummary = {
      codex: accounts?.codex?.status ?? "unavailable",
      claude: claudeAccounts(accounts).length ? "verified" : (accounts?.claude?.status ?? "unavailable"),
    };
    const [codexRes, claudeRes] = await Promise.allSettled([
      list({ target: "codex", sender, beforeSend }),
      list({ target: "claude", sender, beforeSend }),
    ]);
    const codex = codexRes.status === "fulfilled"
      ? (() => {
          const codexRows = Array.isArray(codexRes.value) ? codexRes.value : codexRes.value.items;
          return {
            available: true,
            total: codexRows.length,
            idle: codexRows.filter((row) => row.state === "idle").length,
            busy: codexRows.filter((row) => row.state === "running" || row.state === "waiting").length,
            ready: codexRows.filter((row) => row.ready === true).length,
            canCreate: true,
          };
        })()
      : (() => {
          const failed = sourceFailure("codex", codexRes.reason, "agent_bridge_status");
          return { available: false, code: failed.code, reason: failed.reason };
        })();
    const claude = claudeRes.status === "fulfilled"
      ? (() => {
          const claudeRows = Array.isArray(claudeRes.value) ? claudeRes.value : claudeRes.value.items;
          return {
            available: true,
            total: claudeRows.length,
            idle: claudeRows.filter((row) => row.state === "idle").length,
            busy: claudeRows.filter((row) => row.state === "running" || row.state === "waiting").length,
            ready: claudeRows.filter((row) => row.ready === true).length,
            compatible: claudeRows.filter((row) => row.compatible === true).length,
            dormant: claudeRows.filter((row) => row.state === "dormant").length,
            ...(claudeRes.value?.partial ? { partial: true, unavailable: claudeRes.value.unavailable } : {}),
          };
        })()
      : (() => {
          const failed = sourceFailure("claude", claudeRes.reason, "agent_bridge_status");
          return { available: false, code: failed.code, reason: failed.reason };
        })();
    return { accounts: accountSummary, codex, claude };
  }

  return { list, send, create, read, readiness, close, reloadReason, quiesce, exportReloadState, restoreReloadState, activate };
}
