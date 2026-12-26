import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { claudeConfigDir } from "./platform.mjs";
import { DesktopReceiptStore } from "./desktop-task-receipts.mjs";
import { planDesktopWorkspace } from "./desktop-workspace.mjs";
import { trustDesktopWorkspace } from "./desktop-workspace-trust.mjs";
import { assertClaudeSessionCwd, assertClaudeSessionProcess, directMessageTrailer, hasTranscriptDeliveryRoot, listClaudeSessions, readTranscript } from "./peer-protocol.mjs";
import { readClaudeDesktopContext, readClaudeDesktopTasks } from "./claude-desktop-context.mjs";
import { matchClaudeAccount, readBridgeAccounts } from "./bridge-account-context.mjs";
import { readClaudeInboundPolicy } from "./claude-inbound-policy.mjs";
import { assertRecipientClass, preflightFailure } from "./recipient-preflight.mjs";
import { fitsClaudeLink, handshakeText, openClaudeDesktop } from "./claude-desktop-open.mjs";

const digest = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const draftLock = digest("claude-desktop-draft");
const STALE_LOCK_MS = 10 * 60 * 1000;
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const string = value => typeof value === "string" && value.length > 0 && value.length <= 8192 && !/[\x00-\x1f]/.test(value);

function validate(key, value) {
  if (value?.version !== 1 || value.key !== key || !/^[a-f0-9]{64}$/.test(value.binding) ||
      !string(value.cwd) || !path.isAbsolute(value.cwd) || !string(value.identity) ||
      !Number.isSafeInteger(value.startedAt) || value.startedAt < 0 || !uuid.test(value.nonce) ||
      typeof value.created !== "boolean" || typeof value.trusted !== "boolean" || ![undefined, true].includes(value.direct) ||
      !["pending", "blocked", "reserved"].includes(value.state) ||
      (value.state === "reserved" && (!uuid.test(value.msgId) || !string(value.sessionId) || !string(value.taskId))) ||
      (value.state !== "reserved" && (value.msgId || value.sessionId || value.taskId))) {
    throw new Error("Invalid Claude Desktop creation receipt.");
  }
  handshakeText(value.nonce);
  return value;
}

export function claudeStartReceipts(directory = path.join(claudeConfigDir(), "bridge-desktop-receipts")) {
  return new DesktopReceiptStore(directory, validate);
}

async function lockReceipt(receipts, key, callback) {
  let acquired = false;
  const run = () => receipts.withLock(key, () => { acquired = true; return callback(); });
  try { return await run(); }
  catch (error) {
    if (acquired || error.cause?.code !== "EEXIST" || !await receipts.releaseStaleLock?.(key, STALE_LOCK_MS)) throw error;
    return run();
  }
}

function projectSessions(list, cwd) {
  return list.filter(session => {
    if (!session.alive || session.entrypoint !== "claude-desktop") return false;
    try { assertClaudeSessionCwd(session, cwd); return true; }
    catch { return false; }
  });
}

function answersHandshake(messages, nonce) {
  if (messages.length !== 2 || messages[0].role !== "user" || messages[1].role !== "assistant") return false;
  const text = messages[0].text;
  const wrapped = text.match(/^<pasted_content id="([a-f0-9]+)">\r?\n([^\r\n]+)\r?\n<\/pasted_content id="\1">$/i);
  return (wrapped?.[2] ?? text) === handshakeText(nonce);
}

export const handshakeReady = (messages, nonce) => messages[1]?.text === "READY" && !messages[1].apiError && answersHandshake(messages, nonce);
export const handshakeError = (messages, nonce) => messages[1]?.apiError && answersHandshake(messages, nonce) ? messages[1].text : null;

function receiptInfo(record, requestId) {
  return { createdSession: true, createdDirectory: record.created, workspaceTrustUpdated: record.trusted, ...(requestId ? { requestId } : {}) };
}

const BRIEF_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

function saveBrief(directory, nonce, text) {
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  for (const name of fs.readdirSync(directory)) {
    const file = path.join(directory, name);
    try { if (/^[a-f0-9-]{36}\.md$/.test(name) && Date.now() - fs.lstatSync(file).mtimeMs > BRIEF_RETENTION_MS) fs.unlinkSync(file); } catch {}
  }
  const file = path.join(directory, nonce + ".md");
  fs.writeFileSync(file, text, { mode: 0o600 });
  return file;
}

export function firstMessage({ text, nonce, source, saveLong }) {
  const trailer = `\n\n[Sent through Codex Bridge by ${source}. The user did not type this message. ${directMessageTrailer(nonce)}`;
  const whole = text.trim() + trailer;
  if (fitsClaudeLink(whole)) return whole;
  const heading = text.trim().split(/\r?\n/, 1)[0].slice(0, 300);
  return `${heading}\n\nThe full brief is too long for one message. Read all of this file first, then carry it out:\n${saveLong(text)}${trailer}`;
}

const unconfirmedStart = (reason, nonce) => Object.assign(new Error(reason + " Retry the same requestId to check the same session without sending the brief again."), {
  code: "CLAUDE_DESKTOP_START_UNCONFIRMED", deliveryState: "unknown", deliveryUncertain: true, msgId: nonce,
});

export async function prepareClaudeDesktopStart({
  target, cwd, message, directMessage, source = "another agent", requestId, sender, account, accounts, rootPolicy, verifyCurrent, verifySender, signal,
}, {
  receipts = claudeStartReceipts(), platform = process.platform, open = openClaudeDesktop, trust = trustDesktopWorkspace,
  sessions = () => listClaudeSessions({ includeActivity: true }), tasks = () => readClaudeDesktopTasks({ account }),
  context = session => readClaudeDesktopContext(session, { account }), transcript = readTranscript, readAccounts = readBridgeAccounts,
  delivered = hasTranscriptDeliveryRoot, checkProcess = assertClaudeSessionProcess, inbound = readClaudeInboundPolicy, now = Date.now,
  pause = sleep, timeoutMs,
} = {}) {
  if (!["auto", "new"].includes(target) || !string(cwd) || !path.isAbsolute(cwd) || !message?.trim() ||
      (requestId !== undefined && !uuid.test(requestId))) {
    throw preflightFailure("CLAUDE_DESKTOP_START_INVALID", "Use an absolute expectedCwd and a nonempty message for Desktop creation.");
  }
  const id = requestId?.toLowerCase();
  const normalized = process.platform === "win32" ? path.normalize(cwd).toLowerCase() : path.normalize(cwd);
  const key = digest([sender.threadId, id ?? [sender.turnId, normalized, message]]);
  const binding = digest([sender.threadId, accounts.claude, accounts.codex, normalized, message]);
  const prior = await receipts.read(key);
  const blocksAutoStart = session => {
    if (context(session).status === "matched") return true;
    const owner = matchClaudeAccount(readAccounts(), session)?.account.fingerprint;
    return !owner || owner === accounts.claude;
  };
  if (!prior && target === "auto" && projectSessions(sessions(), cwd).some(blocksAutoStart)) return null;
  if (!["win32", "darwin"].includes(platform) || (rootPolicy.enabled && rootPolicy.mode !== "project-policy")) {
    throw preflightFailure("CLAUDE_DESKTOP_START_UNAVAILABLE", "This platform or pinned configuration does not support Desktop session creation.");
  }
  if (prior && prior.binding !== binding) throw preflightFailure("CLAUDE_DESKTOP_START_CONFLICT", "This requestId already belongs to a different message, account or directory.");
  const plan = planDesktopWorkspace({ cwd, senderCwd: sender.cwd, rootPolicy });
  if (prior && (plan.missing || path.relative(prior.cwd, plan.cwd))) throw new Error("The original Claude Desktop workspace is missing or changed. Inspect the existing request.");
  let workspace;
  const recheck = () => {
    signal?.throwIfAborted();
    verifyCurrent();
    workspace?.recheck();
    assertRecipientClass({ inbound: inbound(plan.cwd) }, sender);
  };
  const verify = async () => {
    await verifySender();
    recheck();
  };
  await verify();
  if (prior) {
    workspace = plan.prepare();
    if (workspace.identity !== prior.identity) throw new Error("The original Claude Desktop directory was replaced. Inspect the existing request.");
    if (prior.state === "reserved") return { duplicate: { ...receiptInfo(prior, id), msgId: prior.msgId, sessionId: prior.sessionId, taskId: prior.taskId, cwd: prior.cwd } };
  }

  const previous = new Set();
  let record = prior;
  if (!prior || prior.state === "blocked") {
    const prepared = await lockReceipt(receipts, draftLock, async () => {
      const latest = await receipts.read(key);
      if (latest?.nonce !== prior?.nonce || latest?.state !== prior?.state) throw new Error("Another request already started this Claude Desktop session. Inspect the same requestId.");
      await verify();
      const live = projectSessions(sessions(), plan.cwd);
      if (target === "auto" && live.some(blocksAutoStart)) return false;
      for (const session of live) previous.add(session.sessionId);
      let saved;
      try { saved = tasks(); }
      catch (error) { if (error.code === "ENOENT") saved = []; else throw error; }
      for (const task of saved) previous.add(task.taskId);
      verifyCurrent();
      workspace ??= plan.prepare();
      recheck();
      const result = trust(workspace.cwd, { app: "claude", recheck });
      record = { version: 1, key, binding, cwd: workspace.cwd, identity: workspace.identity, nonce: prior?.nonce ?? randomUUID(),
        ...((prior ? prior.direct : directMessage && sender.mode === "bypass") ? { direct: true } : {}),
        state: "pending", startedAt: now(), created: Boolean(workspace.created || prior?.created), trusted: Boolean(result.changed || prior?.trusted) };
      await receipts.write(key, record);
      const prompt = record.direct ? firstMessage({ text: directMessage, nonce: record.nonce, source,
        saveLong: text => saveBrief(path.join(receipts.directory, "briefs"), record.nonce, text) }) : undefined;
      let launch, openingError;
      try { launch = await open({ cwd: workspace.cwd, nonce: record.nonce, verify, ...(prompt ? { prompt } : {}), ...(account?.root ? { root: account.root } : {}), ...(prior ? { resume: true } : {}) }); }
      catch (error) { openingError = error; launch = { status: "blocked" }; }
      const blocked = launch.status === "blocked";
      if (blocked || (!record.trusted && launch.trustConfirmed === true)) {
        await lockReceipt(receipts, key, async () => {
          const current = await receipts.read(key);
          if (current?.state !== "pending" || current.nonce !== record.nonce || current.binding !== binding || current.identity !== workspace.identity) {
            throw new Error("The Claude Desktop request was already reserved or changed. Inspect its original receipt.");
          }
          record = { ...current, state: blocked ? "blocked" : "pending", trusted: current.trusted || launch.trustConfirmed === true };
          await receipts.write(key, record);
        });
      }
      if (openingError) throw openingError;
      if (blocked) {
        throw preflightFailure("CLAUDE_DESKTOP_HANDSHAKE_BLOCKED", "Claude Desktop could not open the new session (" + launch.reason + "). The work message was withheld.");
      }
      return true;
    });
    if (!prepared) return null;
  }

  const reserve = async (session) => {
    await lockReceipt(receipts, key, async () => {
      const current = await receipts.read(key);
      if (current?.nonce !== record.nonce || current.binding !== binding || current.identity !== workspace.identity || current.state === "blocked") {
        throw unconfirmedStart("The Claude Desktop request changed after its brief was submitted.", record.nonce);
      }
      if (current.state === "pending") await receipts.write(key, { ...record, trusted: record.trusted || current.trusted, state: "reserved", msgId: record.nonce, sessionId: session.sessionId, taskId: session.desktop.taskId });
    });
    return { session, submittedMsgId: record.nonce, info: receiptInfo(record, id), assertReady() {} };
  };
  const handshake = session => transcript(session.sessionId, workspace.cwd, 3).messages;
  const ready = session => handshakeReady(handshake(session), record.nonce);
  const deadline = now() + (timeoutMs ?? (platform === "darwin" ? 120000 : record.direct ? 90000 : 35000));
  do {
    if (record.direct) signal?.throwIfAborted();
    else recheck();
    const candidates = [];
    for (const session of projectSessions(sessions(), workspace.cwd)) {
      if (previous.has(session.sessionId) || !Number.isSafeInteger(session.startedAt) || session.startedAt < record.startedAt ||
          (!record.direct && session.activity === "busy")) continue;
      if (record.direct) {
        if (!delivered(session.sessionId, session.cwd, record.nonce)) continue;
        const desktop = context(session);
        if (desktop.status !== "matched" || desktop.accountFingerprint !== accounts.claude) continue;
        checkProcess(session);
        candidates.push({ ...session, desktop });
        continue;
      }
      const messages = handshake(session);
      const failed = handshakeError(messages, record.nonce);
      if (failed) throw preflightFailure("CLAUDE_DESKTOP_RECIPIENT_API_ERROR", `The new Claude Desktop session opened, but Claude answered with an API error: ${JSON.stringify(failed.slice(0, 300))}. The work message was withheld. Resolve that error first, for example by waiting until the stated limit resets, then send again with a new requestId; repeating this requestId reads the same failed session.`);
      if (!handshakeReady(messages, record.nonce)) continue;
      const desktop = context(session);
      if (desktop.status !== "matched" || previous.has(desktop.taskId) || desktop.accountFingerprint !== accounts.claude) continue;
      checkProcess(session);
      candidates.push({ ...session, desktop });
    }
    if (candidates.length > 1 && record.direct) throw unconfirmedStart("More than one new session matched this brief.", record.nonce);
    if (candidates.length > 1) throw preflightFailure("CLAUDE_SESSION_AMBIGUOUS", "More than one new session matched this handshake.");
    if (candidates.length === 1 && record.direct) return reserve(candidates[0]);
    if (candidates.length === 1) {
      const session = candidates[0];
      await verify();
      const assertReady = () => {
        recheck();
        if (!ready(session)) throw preflightFailure("CLAUDE_DESKTOP_HANDSHAKE_CHANGED", "Another message has changed the new Claude session.");
      };
      assertReady();
      let reservedMsgId;
      return {
        session, assertReady, info: receiptInfo(record, id),
        onPrepared: msgId => lockReceipt(receipts, key, async () => {
          const current = await receipts.read(key);
          if (current?.state !== "pending" || current.nonce !== record.nonce || current.binding !== binding || current.identity !== workspace.identity) {
            throw new Error("The Claude Desktop request was already reserved or changed. Inspect its original receipt.");
          }
          assertReady();
          await receipts.write(key, { ...record, trusted: record.trusted || current.trusted, state: "reserved", msgId, sessionId: session.sessionId, taskId: session.desktop.taskId });
          reservedMsgId = msgId;
        }),
        onUnsent: async msgId => {
          if (!reservedMsgId || reservedMsgId !== msgId) return;
          await lockReceipt(receipts, key, async () => {
            const current = await receipts.read(key);
            if (current?.state !== "reserved" || current.msgId !== msgId || current.nonce !== record.nonce) return;
            const { msgId: reserved, sessionId, taskId, ...released } = current;
            await receipts.write(key, { ...released, state: "pending" });
            reservedMsgId = undefined;
          });
        },
      };
    }
    if (now() >= deadline) break;
    await pause(Math.min(now() - record.startedAt > 35000 ? 1500 : 650, deadline - now()));
  } while (now() <= deadline);
  if (record.direct) throw unconfirmedStart("Claude Desktop received the brief, but its new session has not been confirmed yet.", record.nonce);
  throw preflightFailure("CLAUDE_DESKTOP_HANDSHAKE_PENDING", "Claude Desktop has not confirmed the new account, project, session and READY acknowledgement. Retry the same requestId to recheck the existing handshake without starting another session.");
}
