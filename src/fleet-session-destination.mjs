import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { DESKTOP_STOP_CODES, isDeliverableAntigravityStatus } from "./antigravity-desktop.mjs";
import { ANTIGRAVITY_IPC_TIMEOUT_MS, callAntigravityDesktop } from "./antigravity-ipc.mjs";
import { assertAccountIdentity, claudeAccounts, matchClaudeAccount, readBridgeAccounts, requireBridgeAccounts } from "./bridge-account-context.mjs";
import { readClaudeDesktopContext } from "./claude-desktop-context.mjs";
import { readClaudeInboundPolicy } from "./claude-inbound-policy.mjs";
import { sameClaudeDesktopRecipient } from "./claude-session-router.mjs";
import { readCodexAccountContext } from "./codex-account-context.mjs";
import { captureCodexRolloutWatermark, replyHash, resolveCodexNativeCreationResponse, resolveCodexNativeDispatchResponse } from "./codex-native-response.mjs";
import { readClaudeAccountContext, readClaudeAccountProfiles } from "./desktop-account-context.mjs";
import { isConfirmedDesktopSend } from "./desktop-send-result.mjs";
import { trustDesktopWorkspace } from "./desktop-workspace-trust.mjs";
import { creationRequestHash } from "./native-creation-receipts.mjs";
import { NativeDesktopRelay } from "./native-relay.mjs";
import { openCodexDesktopProject } from "./platform.mjs";
import { sessionLength } from "./fleet-session-length.mjs";
import { canReceiveFollowup, fleetHandoffHeader, MAX_FLEET_PROMPT_CHARS, MAX_PROMPT_BYTES, sameRequestId, validDigest } from "./fleet-session-protocol.mjs";
import { isRolloutChangedDuringRead, isTransientRolloutRead } from "./rollout-segments.mjs";
import { assertClaudeSessionProcess, listClaudeSessions, PeerEndpoint, readTranscriptOutcome } from "./peer-protocol.mjs";
import { captureCheckoutScope, recheckCheckoutScope } from "./project-scope.mjs";
import { assertRecipientClass } from "./recipient-preflight.mjs";
import { classifyDesktopProject, matchDesktopProject } from "./thread-delivery.mjs";
import { protectCurrentUserPipe } from "./windows-pipe-acl.mjs";

const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const fingerprint = /^[a-f0-9]{64}$/;
const agents = ["codex", "claude", "antigravity"];
const REFUSAL_WAIT_MS = 5000;
const ARRIVAL_WAIT_MS = 60000;
const IDLE_REPLY_WAIT_MS = 30 * 60 * 1000;
const SIDECAR_STATUS_TIMEOUT_MS = 5000;
const PERMANENT_ANTIGRAVITY_STOP_CODES = new Set(["ANTIGRAVITY_REPLY_AMBIGUOUS", "ANTIGRAVITY_REPLY_INTERLEAVED", "ANTIGRAVITY_TRANSCRIPT_REPLACED"]);
const unavailable = message => Object.assign(new Error(message), { code: "FLEET_SESSION_UNAVAILABLE", deliveryState: "not_sent" });
const neverSent = error => Object.assign(new Error(String(error?.message ?? error)), { code: error?.code ?? "FLEET_SESSION_UNAVAILABLE", deliveryState: "not_sent", nativeWriteStarted: false });
const budgetExceeded = message => Object.assign(unavailable(message), { code: "FLEET_SESSION_BUDGET_EXCEEDED", nativeWriteStarted: false });

function sameProject(directory, cwd) {
  try { return typeof directory === "string" && path.isAbsolute(directory) && path.relative(fs.realpathSync.native(directory), cwd) === ""; }
  catch { return false; }
}

function checkoutScope(cwd, nativeCwd) {
  try { return captureCheckoutScope(cwd, nativeCwd); } catch { return null; }
}

function sessionRow(agent, id, title, status, accountFingerprint, taskId, scope) {
  const { path: cwd, identity, repository } = scope.recipient;
  const scopeFingerprint = createHash("sha256").update(JSON.stringify([cwd, identity, repository?.path, repository?.identity])).digest("hex");
  return { agent, id, title: String(title || id).replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, 256), status, accountFingerprint, taskId, cwd, scopeFingerprint };
}

function matchTarget(rows, target, forDelivery = false, { matchAccount = true } = {}) {
  const found = rows.filter(row => row.id === target.id && (!matchAccount || row.accountFingerprint === target.accountFingerprint) && row.taskId === target.taskId
    && (!target.scopeFingerprint || row.scopeFingerprint === target.scopeFingerprint));
  if (found.length !== 1 || forDelivery && !canReceiveFollowup(found[0].status)) throw unavailable("The selected native session is missing, changed, unverified or waiting for user input");
  return found[0];
}

function messageFor(input) {
  const { sender, requestId, prompt } = input;
  if (!agents.includes(sender?.agent) || !uuid.test(sender.id) || !/^[a-zA-Z0-9_.-]{1,255}$/.test(sender.host)
      || !fingerprint.test(sender.account) || !["bypass", "prompting"].includes(sender.mode) || !uuid.test(requestId)
      || typeof prompt !== "string" || !prompt.trim() || Buffer.byteLength(prompt) > MAX_PROMPT_BYTES || prompt.includes("\0")) throw unavailable("Invalid fleet session handoff");
  return fleetHandoffHeader(sender, requestId) + prompt;
}

function creationText(input) {
  const note = input.previous ? "[Continues work from session " + input.previous.id + (input.previous.title ? " (" + input.previous.title + ")" : "")
    + ". That session was too long, so this is a new one. Its conversation is not included here.]\n\n" : "";
  return messageFor({ ...input, prompt: note + input.prompt });
}

const creationTitle = prompt => prompt.replace(/^\s*\[From [^\]\r\n]*\]\s*/, "").replace(/[\s\u0000-\u001f\u007f]+/g, " ").replace(/^#+ (?:Goal )?/, "").trim().slice(0, 80) || "Cross-machine work";

function activityStatus(activity) {
  const value = typeof activity === "string" ? activity.toLowerCase().replace(/[_\s-]+/g, "") : "";
  if (value === "idle") return "idle";
  if (["running", "busy", "working", "active", "inprogress"].includes(value)) return "running";
  if (["waiting", "waitingforinput", "waitingforuserinput", "waitingonuserinput", "waitingforapproval", "waitingonapproval", "needsinput", "blocked"].includes(value)) return "waiting";
  return null;
}

function codexStatus(thread) {
  const flags = thread?.status?.activeFlags;
  if (flags != null && (!Array.isArray(flags) || flags.some(flag => typeof flag !== "string" || activityStatus(flag) === "waiting"))) return "waiting";
  return activityStatus(thread?.status?.type ?? thread?.status);
}

function codexAdapter(cwd, deps, check, storedIdentity) {
  const { codex, watermark, observe } = deps;
  const legacy = Boolean(storedIdentity?.claude);
  const accounts = deps.accounts ?? (legacy ? readBridgeAccounts : () => ({ codex: readCodexAccountContext() }));
  const identity = requireBridgeAccounts(accounts(), { providers: legacy ? ["claude", "codex"] : ["codex"] });
  const guard = async () => { await check(); assertAccountIdentity(identity, accounts()); };
  function remaining(deadline, cap = 8000) {
    if (deadline === undefined) return cap;
    const left = deadline - deps.now();
    if (left < 1) throw budgetExceeded("Codex Desktop timed out before completing the request");
    return Math.min(cap, left);
  }
  async function call(name, args, beforeSend = guard, options = {}) {
    const { deadline, timeoutMs = 8000, ...rest } = options;
    const readOnly = ["list_projects", "list_threads", "read_thread"].includes(name);
    await guard();
    let envelope;
    try {
      envelope = await codex.requestDesktop(name, args, { accountContext: identity, beforeSend, timeoutMs: remaining(deadline, timeoutMs), ...rest });
    } catch (error) {
      throw readOnly ? neverSent(error) : error;
    }
    await guard();
    return envelope;
  }
  async function list(sender, { deadline } = {}) {
    if (sender && sender.mode !== "bypass") return [];
    const { result } = await call("list_projects", {}, guard, { deadline });
    const { result: snapshot, executorThreadId } = await call("list_threads", { limit: 50 }, guard, { deadline });
    if (!uuid.test(executorThreadId) || !Array.isArray(snapshot.threads) || !Array.isArray(snapshot.pinnedThreads)
        || snapshot.unavailableHosts?.some(host => (host?.hostId ?? host) === "local")) throw unavailable("Codex Desktop did not confirm the local host");
    const rows = new Map();
    for (const thread of [...snapshot.pinnedThreads, ...snapshot.threads]) {
      const status = codexStatus(thread);
      if (!status || !uuid.test(thread.id) || thread.id === executorThreadId || thread.kind !== "codex" || thread.hostId !== "local") continue;
      const scope = checkoutScope(cwd, thread.cwd);
      if (!scope) continue;
      let project;
      try { project = matchDesktopProject(result.projects, scope.recipient.path); } catch { continue; }
      if (thread.projectId !== project.projectId) continue;
      rows.set(thread.id, sessionRow("codex", thread.id, thread.title, status, identity.codex, project.projectId, scope));
    }
    return [...rows.values()];
  }
  async function inspect(target, forDelivery, { deadline } = {}) {
    matchTarget(await list(undefined, { deadline }), target, forDelivery);
    const { result, executorThreadId } = await call("read_thread", { threadId: target.id, hostId: "local", turnLimit: 1, includeOutputs: false, maxOutputCharsPerItem: 1 }, guard, { deadline });
    const thread = result.thread;
    if (!uuid.test(executorThreadId) || executorThreadId === target.id || thread?.id !== target.id || thread.kind !== "codex"
        || thread.hostId !== "local" || thread.projectId !== undefined && thread.projectId !== target.taskId || !sameProject(thread.cwd, cwd)
        || forDelivery && (thread.status !== undefined && !canReceiveFollowup(codexStatus(thread)) || codexStatus(result.turns?.[0]) === "waiting")) {
      throw unavailable("Codex Desktop no longer confirms the selected session");
    }
    return { thread, latestTurnId: result.turns?.[0]?.id ?? null, executorThreadId };
  }
  async function savedProject(deadline, recoverOnly) {
    const read = async () => classifyDesktopProject((await call("list_projects", {})).result.projects, cwd);
    let match = await read();
    if (match.status === "absent" && !recoverOnly) {
      await deps.openProject(cwd, { timeoutMs: 15000, beforeOpen: async () => {
        await guard();
        deps.trust(cwd, { app: "codex", recheck: check });
      } });
      while (match.status === "absent" && deps.now() < deadline) {
        await deps.pause(500);
        match = await read();
      }
    }
    if (match.status !== "matched") throw unavailable("Codex Desktop has no single saved local project for the mapped directory");
    return match.project;
  }
  async function create(input, prepare) {
    if (input.sender.mode !== "bypass") throw unavailable("Remote Codex creation requires a verified full-access sender");
    const text = creationText(input);
    const project = await savedProject(deps.now() + 30000, input.recoverOnly);
    const args = { prompt: text, title: creationTitle(input.prompt), target: { type: "project", projectId: project.projectId, environment: { type: "local" } } };
    const receiptId = input.requestId.toLowerCase();
    const probe = () => call("get_creation_receipt", { receiptId, requestHash: creationRequestHash(args) });
    let receipt;
    let failure;
    let probeFailure;
    const reprobe = async () => {
      try { receipt = await probe(); probeFailure = undefined; }
      catch (error) { probeFailure = error; }
    };
    if (input.recoverOnly) await reprobe();
    else receipt = await probe();
    const deadline = deps.now() + 90000;
    if (!input.recoverOnly && receipt.result?.status === "missing") {
      try { await call("create_thread", args, guard, { creationReceiptId: receiptId, timeoutMs: 40000, beforeWrite: input.beforeWrite }); }
      catch (error) { failure = error; }
      await reprobe();
      if (!probeFailure && receipt.result?.status === "missing" && failure?.sent === false) throw failure;
    }
    const unconfirmed = reason => Object.assign(new Error("Codex Desktop did not confirm the new task: " + reason), { deliveryState: "unknown" });
    while ((probeFailure || ["missing", "pending"].includes(receipt.result?.status)) && deps.now() < deadline) {
      await deps.pause(1000);
      await reprobe();
    }
    if (probeFailure) throw unconfirmed(probeFailure.message);
    if (receipt.result?.status === "failed") throw Object.assign(unconfirmed(receipt.result.error?.message ?? "native creation failed"), { creationFinal: true });
    const created = receipt.result?.status === "completed" ? receipt.result.result : null;
    if (!uuid.test(created?.threadId) || created.hostId !== "local" || created.status === "outcome-unknown"
        || created.firstTurn && created.firstTurn.status !== "accepted") throw unconfirmed(receipt.result?.error?.message ?? failure?.message ?? "unknown outcome");
    let last;
    while (deps.now() < deadline) {
      try {
        const row = (await list()).find(item => item.id === created.threadId);
        const evidence = row && await inspect(row, false);
        if (evidence?.latestTurnId) {
          const binding = { operation: "create_thread", threadId: row.id, turnId: evidence.latestTurnId, expectedCwd: cwd, executorThreadId: receipt.executorThreadId, prompt: text, accountContext: identity };
          await prepare(row, binding);
          return { status: "running", confirmed: isConfirmedDesktopSend(created, row.id), adapterReceipt: binding };
        }
      } catch (error) { last = error; }
      await deps.pause(1000);
    }
    throw unconfirmed("task " + created.threadId + " was created but could not be verified" + (last ? ": " + last.message : ""));
  }
  return {
    list,
    create,
    async send(input, text, prepare) {
      if (input.sender.mode !== "bypass") throw unavailable("Remote Codex dispatch requires a verified full-access sender");
      const deadline = input.deadline;
      const evidence = await inspect(input.target, true, { deadline });
      const binding = { threadId: input.target.id, previousTurnId: evidence.latestTurnId, expectedCwd: cwd, executorThreadId: evidence.executorThreadId, prompt: text,
        watermark: watermark({ threadId: input.target.id, expectedCwd: cwd, desktopEvidence: evidence }), accountContext: identity };
      if (binding.watermark?.status !== "available") throw unavailable("The exact Codex session has no verifiable reply watermark");
      await prepare(binding);
      let cleared = false;
      let envelope;
      try {
        await guard();
        const sendTimeout = remaining(deadline, 8000);
        envelope = await codex.requestDesktop("send_message_to_thread", { threadId: input.target.id, prompt: text }, { accountContext: identity, timeoutMs: sendTimeout, beforeSend: async () => {
          const now = await inspect(input.target, true, { deadline });
          if (now.executorThreadId !== evidence.executorThreadId || now.latestTurnId !== evidence.latestTurnId) throw unavailable("Codex session changed before delivery");
          await guard();
          remaining(deadline);
          cleared = true;
        } });
      } catch (error) { throw !cleared || error.sent === false ? neverSent(error) : error; }
      await guard();
      const { result, executorThreadId } = envelope;
      if (executorThreadId !== evidence.executorThreadId || !isConfirmedDesktopSend(result, input.target.id)) return { status: "uncertain" };
      return { status: "running", confirmed: true };
    },
    async read(input, binding) {
      if (!isDeepStrictEqual(binding.accountContext, identity) || binding.threadId !== input.target.id || binding.expectedCwd !== cwd) throw unavailable("The receiving Codex account or task changed");
      const deadline = input.deadline;
      const initial = await inspect(input.target, false, { deadline });
      if (initial.executorThreadId !== binding.executorThreadId) throw unavailable("Codex relay executor changed");
      const creation = binding.operation === "create_thread";
      const evidence = { ...binding, desktopEvidence: initial };
      const seen = creation ? resolveCodexNativeCreationResponse(evidence, deps.observeCreation) : observe(evidence);
      if (creation && initial.latestTurnId === (seen.turnId ?? binding.turnId) && initial.thread.status !== undefined && codexStatus(initial.thread) !== "idle") return { status: "running" };
      const final = await inspect(input.target, false, { deadline });
      if (final.executorThreadId !== initial.executorThreadId || final.latestTurnId !== initial.latestTurnId) return { status: "running" };
      if (seen.status === "completed" && seen.threadId === input.target.id && uuid.test(seen.turnId) && typeof seen.text === "string"
          && replyHash(seen.text) === seen.replySha256) return { status: "completed", output: seen.text, ...(seen.responseScope === "same_turn_final" ? { responseScope: seen.responseScope } : {}) };
      if (seen.status === "completed_no_reply") return { status: "completed", output: "" };
      const settling = creation && (/check=lifecycle_completion_count; count=0;/.test(seen.reason) || isTransientRolloutRead(seen.reason) || isRolloutChangedDuringRead(seen.reason));
      return { status: seen.status === "pending" || settling ? "running" : "uncertain" };
    },
  };
}

function claudeAdapter(cwd, deps, check) {
  const profiles = () => {
    const claude = deps.claudeAccount();
    return { claude, claudeProfiles: deps.claudeProfiles?.() ?? [] };
  };
  if (!claudeAccounts(profiles()).some((account) => fingerprint.test(account.fingerprint))) throw unavailable("The Claude Desktop account is unavailable");
  async function candidates() {
    await check();
    const list = [];
    const accounts = profiles();
    const current = deps.claudeSessions({ includeActivity: true });
    for (const session of current) {
      if (!session.alive || session.entrypoint !== "claude-desktop" || !uuid.test(session.sessionId) || !session.socket) continue;
      const scope = checkoutScope(cwd, session.cwd);
      if (!scope) continue;
      try {
        deps.assertProcess(session);
        const match = matchClaudeAccount(accounts, session, (entry, account) => deps.claudeContext(entry, { account }));
        if (!match) continue;
        const { account, context: desktop } = match;
        if (desktop.accountFingerprint !== account.fingerprint || !desktop.taskId || !sameProject(desktop.cwd, scope.recipient.path)) continue;
        const status = activityStatus(session.activity) ?? "connected";
        list.push({ row: sessionRow("claude", session.sessionId, desktop.title, status, account.fingerprint, desktop.taskId, scope),
          session: { ...session, desktop, inbound: deps.inbound(scope.recipient.path) } });
      } catch {}
    }
    const confirmed = new Set(claudeAccounts(profiles()).map((account) => account.fingerprint));
    if (!confirmed.has(accounts.claude.fingerprint ?? claudeAccounts(accounts)[0]?.fingerprint) || list.some((item) => !confirmed.has(item.session.desktop.accountFingerprint))) throw unavailable("Claude Desktop account changed");
    await check();
    return list;
  }
  async function inspect(target, forDelivery) {
    const candidatesNow = await candidates();
    const row = matchTarget(candidatesNow.map(item => item.row), target, forDelivery);
    return candidatesNow.find(item => item.row === row).session;
  }
  async function send(input, text, prepare) {
    const selected = await inspect(input.target, true);
    assertRecipientClass(selected, input.sender);
    const peer = deps.peer({ name: "fleet-" + input.sender.agent, cwd, signalExit: false, protectSocket: protectCurrentUserPipe });
    try {
      await peer.start();
      let pendingProof;
      const delivery = await peer.sendAndWait(selected.socket, text, { timeoutMs: REFUSAL_WAIT_MS, permissionMode: input.sender.mode, transcriptSession: selected,
        allowConcurrentReplies: true, accountContext: { claude: selected.desktop.accountFingerprint,
          ...(input.sender.agent === "codex" ? { codex: input.sender.account } : {}) },
        onPrepared: (msgId, deliveryProof) => {
          if (validDigest(deliveryProof)) pendingProof = { msgId, deliveryProof, targetSocket: selected.socket };
          return prepare({ msgId, pid: selected.pid, processStart: selected.processStart, sentAt: deps.now() });
        },
        beforeSend: async () => {
          const now = await inspect(input.target, true);
          if (!sameClaudeDesktopRecipient(selected, now)) throw unavailable("The Claude process or socket changed");
          assertRecipientClass(now, input.sender);
          await check();
        } });
      const control = delivery.delivery;
      if (["refused", "denied", "expired", "dropped"].includes(control?.status)) return ended(control.reason, `Claude reported this message as ${control.status}`);
      const confirmed = control?.status === "delivered" || !control && delivery.reply?.inReplyTo === delivery.msgId && uuid.test(delivery.msgId);
      const keepProof = !delivery.reply && (!control || control.status === "delivered") && pendingProof?.msgId === delivery.msgId;
      return { status: "running", confirmed, ...(keepProof ? { pendingProof } : {}) };
    } catch (error) {
      throw error.sent === false ? neverSent(error) : error;
    } finally { peer.stop(); await peer.closed; }
  }
  return {
    async list(sender) {
      const rows = await candidates();
      return rows.filter(({ session }) => {
        if (!sender) return true;
        try { assertRecipientClass(session, sender); return true; }
        catch { return false; }
      }).map(item => item.row);
    },
    send,
    async read(input, binding) {
      const proof = validDigest(binding.deliveryProof) && typeof binding.targetSocket === "string" && binding.targetSocket.length > 0;
      const confirm = async () => {
        const session = await inspect(input.target, false);
        if (!uuid.test(binding.msgId) || session.pid !== binding.pid || session.processStart !== binding.processStart) throw unavailable("The receiving Claude process changed");
        if (proof && session.socket !== binding.targetSocket) throw unavailable("The receiving Claude socket changed");
        assertRecipientClass(session, input.sender);
        return session;
      };
      const initial = await confirm();
      const seen = deps.claudeReply(input.target.id, cwd, binding.msgId, { reportMissing: true,
        ...(proof ? { deliveryProof: binding.deliveryProof, targetSocket: initial.socket } : {}) });
      const session = await confirm();
      if (proof && seen?.status === "delivered" && seen.source === "transcript" && seen.inReplyTo === binding.msgId
          && activityStatus(initial.activity) === "running" && activityStatus(session.activity) === "running") return { status: "running", confirmed: true };
      if (activityStatus(session.activity) === "idle") {
        const sentAt = Number.isFinite(binding.sentAt) ? binding.sentAt : input.reservedAt;
        const age = Number.isFinite(sentAt) ? deps.now() - sentAt : Infinity;
        let reason;
        if (age > ARRIVAL_WAIT_MS && seen?.status === "missing") reason = "The request is missing from the Claude transcript";
        if (age > ARRIVAL_WAIT_MS && seen?.status === "unreadable") reason = "The Claude transcript is unreadable";
        if (age > IDLE_REPLY_WAIT_MS && (!seen || seen.status === "delivered")) reason = "Claude is idle and the delivered request has no verified reply";
        if (reason) return { status: "uncertain", output: reason + ". Read this receipt again. Do not resend while the outcome is unknown." };
      }
      if (seen?.status === "reply_received" && seen.reply?.inReplyTo === binding.msgId && typeof seen.reply.text === "string") {
        return { status: "completed", output: seen.reply.text, ...(seen.reply.absorbed ? { replyAbsorbed: true } : {}) };
      }
      if (seen?.reasonCode === "CLAUDE_RECIPIENT_API_ERROR" && seen.inReplyTo === binding.msgId) return { status: "failed", output: seen.reason };
      return { status: seen?.status === "interrupted" ? "uncertain" : "running" };
    },
  };
}

function antigravityAdapter(cwd, { antigravity, now }, check) {
  function remaining(deadline, cap = ANTIGRAVITY_IPC_TIMEOUT_MS) {
    const left = deadline - now();
    if (left < 1) throw budgetExceeded("The Antigravity sidecar timed out before completing the request");
    return Math.min(cap, left);
  }
  async function call(request, deadline, cap = ANTIGRAVITY_IPC_TIMEOUT_MS) {
    await check();
    let result;
    try { result = await antigravity(request, { timeoutMs: remaining(deadline, cap) }); }
    catch (error) { throw neverSent(error); }
    await check();
    return result;
  }
  async function instance(deadline) {
    const { instanceId } = await call({ operation: "fleet-status" }, deadline, SIDECAR_STATUS_TIMEOUT_MS);
    if (!uuid.test(instanceId)) throw unavailable("The Antigravity sidecar needs fleet session support");
    return instanceId;
  }
  function rowFor(row) {
    if (row.surface !== "desktop" || !uuid.test(row.conversationId) || typeof row.projectId !== "string" || !row.projectId) return null;
    const scope = checkoutScope(cwd, row.cwd);
    if (!scope) return null;
    const status = row.status === "CASCADE_RUN_STATUS_IDLE" ? "idle" : isDeliverableAntigravityStatus(row.status) ? "running" : "unknown";
    const binding = createHash("sha256").update(JSON.stringify(["antigravity", row.projectId])).digest("hex");
    return sessionRow("antigravity", row.conversationId, row.title, status, binding, row.projectId, scope);
  }
  async function inspect(target, forDelivery, deadline, { matchAccount = true } = {}) {
    const instanceId = await instance(deadline);
    const native = await call({ operation: "read", instanceId, conversationId: target.id }, deadline);
    const row = rowFor(native);
    matchTarget(row ? [row] : [], target, forDelivery, { matchAccount });
    return instanceId;
  }
  return {
    async list(_sender, { deadline } = {}) {
      const opDeadline = deadline ?? (now() + ANTIGRAVITY_IPC_TIMEOUT_MS);
      const instanceId = await instance(opDeadline);
      const rows = await call({ operation: "list", instanceId }, opDeadline);
      return rows.map(row => rowFor(row)).filter(Boolean);
    },
    async send(input, text, prepare) {
      if (text.length > MAX_FLEET_PROMPT_CHARS) throw unavailable("The prompt exceeds the Antigravity Desktop limit");
      const deadline = input.deadline ?? (now() + ANTIGRAVITY_IPC_TIMEOUT_MS);
      const instanceId = await inspect(input.target, true, deadline);
      const sender = { provider: input.sender.agent, id: input.sender.id, host: input.sender.host, accountFingerprint: input.sender.account };
      await prepare({ sender });
      try { await check(); } catch (error) { throw neverSent(error); }
      let receipt;
      let sendTimeout;
      try { sendTimeout = remaining(deadline); } catch (error) { throw neverSent(error); }
      try { receipt = await antigravity({ operation: "send", instanceId, conversationId: input.target.id, cwd, prompt: text, requestId: input.requestId, expectedProjectId: input.target.taskId, projectScope: input.projectScope, sender }, { timeoutMs: sendTimeout }); }
      catch (error) { throw error.deliveryState === "not_sent" ? neverSent(error) : error; }
      await check();
      if (!sameRequestId(receipt?.requestId, input.requestId) || receipt.conversationId !== input.target.id || !sameProject(receipt.cwd, cwd)
          || !isDeepStrictEqual(receipt.sender, sender)) return { status: "uncertain" };
      if (["failed", "refused"].includes(receipt.status)) return ended(receipt.reason, ANTIGRAVITY_FAILED);
      if (receipt.status === "unknown") return { status: "uncertain" };
      return { status: "running", confirmed: ["accepted", "reply_received"].includes(receipt.status) };
    },
    async read(input, binding) {
      const deadline = input.deadline ?? (now() + ANTIGRAVITY_IPC_TIMEOUT_MS);
      const instanceId = await inspect(input.target, false, deadline, { matchAccount: false });
      const record = await call({ operation: "receipt", requestId: input.requestId, instanceId }, deadline);
      if (!sameRequestId(record?.requestId, input.requestId) || record.conversationId !== input.target.id || !sameProject(record.cwd, cwd)
          || !isDeepStrictEqual(record.sender, binding.sender)) throw unavailable("The Antigravity reply belongs to another delivery");
      if (record.status === "reply_received" && record.replyObservation?.status === "reply_received" && typeof record.result?.reply === "string"
          && createHash("sha256").update(record.result.reply).digest("hex") === record.replyObservation.replySha256) return { status: "completed", output: record.result.reply };
      if (["failed", "refused"].includes(record.status)) return ended(record.reason, ANTIGRAVITY_FAILED);
      const stop = record.replyObservation?.code;
      if (DESKTOP_STOP_CODES.has(stop)) {
        const prefix = record.status === "accepted"
          ? "Antigravity accepted this delivery but its reply cannot be confirmed ("
          : "This Antigravity delivery outcome could not be confirmed (";
        return {
          status: "uncertain",
          output: prefix + stop + "). Inspect the conversation before sending the work again.",
          releaseSlot: true,
          ...(PERMANENT_ANTIGRAVITY_STOP_CODES.has(stop) ? { final: true } : {}),
        };
      }
      return { status: record.status === "unknown" ? "uncertain" : "running" };
    },
  };
}

const ANTIGRAVITY_FAILED = "Antigravity did not complete this delivery";
function ended(reason, fallback) {
  return { status: "failed", output: typeof reason === "string" && reason.trim() ? reason.slice(0, 512) : fallback };
}

const factories = { codex: codexAdapter, claude: claudeAdapter, antigravity: antigravityAdapter };
export function createSessionDestinations(overrides = {}) {
  const deps = { codex: new NativeDesktopRelay(), watermark: captureCodexRolloutWatermark, observe: resolveCodexNativeDispatchResponse,
    claudeSessions: listClaudeSessions, claudeAccount: readClaudeAccountContext, claudeProfiles: readClaudeAccountProfiles, claudeContext: readClaudeDesktopContext, assertProcess: assertClaudeSessionProcess,
    inbound: readClaudeInboundPolicy, peer: options => new PeerEndpoint(options), claudeReply: readTranscriptOutcome, antigravity: callAntigravityDesktop,
    openProject: openCodexDesktopProject, trust: trustDesktopWorkspace,
    now: Date.now, pause: delay, ...overrides };
  async function boundDestination(input, receipt) {
    if (!agents.includes(input.target?.agent) || !uuid.test(input.target.id) || !fingerprint.test(input.target.accountFingerprint)
        || typeof input.target.taskId !== "string" || !input.target.taskId || typeof input.check !== "function"
        || input.target.scopeFingerprint !== undefined && !fingerprint.test(input.target.scopeFingerprint)) throw unavailable("The native recipient is not bound to a project and identity");
    const cwd = fs.realpathSync.native(input.cwd);
    const factory = factories[input.target.agent];
    let scope = receipt?.projectScope;
    if (!scope) {
      const rows = await factory(cwd, deps, input.check).list(undefined, { deadline: input.deadline });
      const selected = matchTarget(rows, input.target);
      if (!input.target.scopeFingerprint && !sameProject(selected.cwd, cwd)) throw unavailable("Dispatch to a linked worktree requires a pinned checkout identity");
      scope = checkoutScope(cwd, selected.cwd);
    }
    if (!scope || !sameProject(scope.sender.path, cwd)) throw unavailable("The destination checkout changed");
    const guard = async () => { await input.check(); recheckCheckoutScope(scope); };
    await guard();
    return { scope, guard, destination: factory(scope.recipient.path, deps, guard, receipt?.accountContext) };
  }
  return {
    sessionLength,
    async createSession(input) {
      if (input.agent !== "codex" || typeof input.check !== "function") throw unavailable("New sessions can be created directly only in Codex Desktop");
      const cwd = fs.realpathSync.native(input.cwd);
      const scope = captureCheckoutScope(cwd, cwd);
      const guard = async () => { await input.check(); recheckCheckoutScope(scope); };
      await guard();
      const destination = factories[input.agent](cwd, deps, guard);
      const wrap = receipt => ({ ...receipt, projectScope: scope });
      const result = await destination.create(input, async (row, receipt) => {
        await guard();
        await input.onPrepared(row, wrap(receipt));
      });
      return { ...result, adapterReceipt: wrap(result.adapterReceipt) };
    },
    async listSessionTargets(project, { sender, agents: requestedAgents, deadline } = {}) {
      const cwd = fs.realpathSync.native(project);
      const selected = Array.isArray(requestedAgents) ? agents.filter(agent => requestedAgents.includes(agent)) : agents;
      const snapshots = await Promise.allSettled(selected.map(async agent => factories[agent](cwd, deps, () => {}).list(sender, { deadline })));
      const sessions = snapshots.flatMap(result => result.status === "fulfilled" ? result.value : []);
      const missing = selected.filter((agent, i) => snapshots[i].status === "rejected");
      return { sessions: sessions.slice(0, 256), ...(missing.length ? { note: "Unavailable session sources: " + missing.join(", ") } : {}) };
    },
    async dispatchSession(input) {
      const text = messageFor(input);
      const { destination, scope, guard } = await boundDestination(input);
      let adapterReceipt;
      const { pendingProof, ...result } = await destination.send({ ...input, projectScope: scope }, text, async binding => {
        adapterReceipt = { ...binding, projectScope: scope };
        await guard();
        await input.onPrepared?.(adapterReceipt);
      });
      if (!adapterReceipt) throw new Error("No native observation receipt was prepared");
      await guard();
      return { ...result, adapterReceipt: pendingProof ? { ...adapterReceipt, ...pendingProof } : adapterReceipt };
    },
    async readSessionReply(input) {
      if (!input.receipt || typeof input.receipt !== "object") return { status: "uncertain" };
      const { destination, guard } = await boundDestination(input, input.receipt);
      const result = await destination.read(input, input.receipt);
      await guard();
      return result;
    },
  };
}

export const { listSessionTargets, dispatchSession, readSessionReply, createSession } = createSessionDestinations();
export { sessionLength };
