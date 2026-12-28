import os from "node:os";
import path from "node:path";
import { BACKGROUND_AGENTS, RELAY_UUID } from "./background-relay-config.mjs";
import { authorizedProject } from "./fleet-host.mjs";
import { repositoryIdentity } from "./remote-codex.mjs";
import { captureProjectScope, recheckProjectScope } from "./project-scope.mjs";
import { canReceiveFollowup, CREATE_CAPABILITY, creationRequest, fail, hash, MAX_PROMPT_BYTES, publicResult, senderIdentity, SessionReceipts, settled, targetIdentity, targetSlot, validDigest, validText } from "./fleet-session-protocol.mjs";
import { launchSessionCreator } from "./fleet-session-creator.mjs";

const byteLimit = 256 * 1024;
const RESERVATION_MS = 10 * 60 * 1000;
const REQUEST_BUDGET_MS = 35000;
const availableMemory = () => Math.min(os.totalmem(), process.availableMemory?.() ?? os.freemem());
const sameTarget = (row, target) => row.agent === target.agent && row.id === target.id && row.accountFingerprint === target.accountFingerprint
  && row.taskId === target.taskId && (!target.scopeFingerprint || row.scopeFingerprint === target.scopeFingerprint);

function boundedOutcome(result) {
  if (typeof result?.output !== "string" || Buffer.byteLength(result.output) <= 240 * 1024) return result;
  const bytes = Buffer.from(result.output);
  let end = 240 * 1024;
  while ((bytes[end] & 0xc0) === 0x80) end--;
  return { ...result, output: bytes.toString("utf8", 0, end) + "\n[Reply truncated at 240 KiB]" };
}

async function observe(record, native, store, check, deadline, acceptanceOnly = false) {
  const { target, sender, cwd, repository } = record.route;
  if (hash([sender, repository, cwd, record.route.create ? { create: record.route.create } : target]) !== record.owner) return;
  if (!record.result?.adapterReceipt) {
    if (record.state === "reserved" && Number.isSafeInteger(record.route.receiverPid) && record.route.receiverPid > 0) {
      let exited = Date.now() - record.route.reservedAt > RESERVATION_MS;
      try { process.kill(record.route.receiverPid, 0); }
      catch (error) { exited ||= error.code === "ESRCH"; }
      if (exited) store.update(record.id, "failed", { output: "The receiver exited before preparing a native delivery" }, "reserved");
    }
    return record.state === "uncertain" ? "uncertain" : undefined;
  }
  const result = boundedOutcome(await native.readSessionReply({ cwd, target, sender, requestId: record.id, receipt: record.result.adapterReceipt, reservedAt: record.route.reservedAt, check, deadline }));
  check();
  publicResult(record.id, target, undefined, result);
  if (acceptanceOnly && (result.status !== "running" || result.confirmed !== true)) return;
  let confirmed = record.result.confirmed;
  if (target.agent === "claude" && record.state === "running" && result.status === "running") {
    if (confirmed || result.confirmed !== true || !validDigest(record.result.adapterReceipt.deliveryProof)) return "running";
    confirmed = { owner: record.owner, digest: record.digest };
  }
  const updated = store.update(record.id, result.status, storedOutcome(result, record.result.adapterReceipt, confirmed),
    result.status === "running" ? record.state : null);
  if (!updated || result.final) return;
  return result.releaseSlot ? "released" : result.status;
}

function storedOutcome(result, receipt, confirmed) {
  let adapterReceipt = result.adapterReceipt ?? receipt;
  if (adapterReceipt?.deliveryProof && result.status !== "running") {
    const { deliveryProof, targetSocket, ...binding } = adapterReceipt;
    adapterReceipt = binding;
  }
  return {
    output: result.output,
    adapterReceipt,
    ...(result.status === "running" && confirmed ? { confirmed } : {}),
    ...(result.replyAbsorbed === true ? { replyAbsorbed: true } : {}),
    ...(result.responseScope === "same_turn_final" ? { responseScope: result.responseScope } : {}),
    ...(result.final === true ? { final: true } : {}),
    ...(result.status === "uncertain" && result.releaseSlot === true ? { releaseSlot: true } : {}),
  };
}

async function observeIdle(record, native, store, check, deadline, now) {
  if (now() >= deadline) return;
  let status;
  try { status = await observe(record, native, store, check, deadline); }
  catch (error) {
    if (error?.code === "FLEET_SESSION_BUDGET_EXCEEDED" || now() >= deadline) return;
    check();
    status = "uncertain";
  }
  if (status === "uncertain") {
    if (now() < deadline) store.releaseUnreadable(record.id);
  } else if (status) store.readable(record.id);
}

async function handleCreation(input, { cwd, sender, check, native, store, launch, deadline }) {
  const { requestId: suppliedId, prompt } = input;
  const create = creationRequest(input.create);
  if (!RELAY_UUID.test(suppliedId ?? "") || input.action === "create" && (typeof prompt !== "string" || !prompt.trim() || Buffer.byteLength(prompt) > MAX_PROMPT_BYTES || prompt.includes("\0"))) throw fail("INPUT", "Invalid session creation request");
  if (sender.mode !== "bypass") throw fail("SENDER", "Creating a Codex session requires a verified full-access sender");
  const owner = hash([sender, input.repository, cwd, { create }]);
  const digest = input.action === "create" ? hash([owner, prompt]) : undefined;
  let record = store.get(suppliedId, owner, digest);
  if (!record) {
    if (input.action === "read" || input.resumeOnly) throw fail("MISSING", "The destination has no matching receipt for the original request");
    check();
    store.reserve(suppliedId, owner, digest, { create, sender, cwd, repository: input.repository, prompt, nativeAttempted: false });
    record = store.get(suppliedId, owner, digest);
  }
  const requestId = record.id;
  if (!settled(record) && !store.creatorActive(requestId)) {
    if (record.route.target) await observe(record, native, store, check, deadline);
    else if (record.state === "uncertain") store.update(requestId, "uncertain", { ...record.result, final: true }, "uncertain");
    else if (record.state === "reserved" && input.action === "create") {
      const token = store.claimCreator(requestId);
      if (token) {
        try { await launch({ requestId, token }); }
        catch {
          const retry = store.creatorAttempts(requestId) > 1;
          const output = retry ? "The replacement session creator could not start. The first attempt may have reached Codex. Inspect the receiving desktop before sending anything else."
            : "The session creator could not start in the signed-in desktop session. The work was not delivered.";
          store.failUnstartedCreator(requestId, token, output, retry);
        }
      } else store.exhaustCreator(requestId, "The session creator stopped before confirming a new session. Check that a user is signed in to the desktop of the receiving computer, then inspect its newest session before sending this work again.");
    }
  }
  check();
  record = store.get(requestId, owner);
  const active = !settled(record) && store.creatorActive(requestId);
  const target = { agent: create.agent, id: record.route.target?.id ?? null };
  if (record.state === "reserved" && !active) return publicResult(suppliedId, target, undefined, {
    status: "uncertain", resumeRequired: true,
    output: (record.result?.output ?? "The session creator stopped before confirmation.") + " Repeat the original send with the same requestId and unchanged arguments to recover this request.",
  });
  return publicResult(suppliedId, target, undefined, { status: active ? "running" : record.state, output: active ? undefined : record.result?.output, final: record.result?.final });
}

export async function handleFleetSessionRequest(input, { authorize = authorizedProject, identify = repositoryIdentity,
  capture = captureProjectScope, recheck = recheckProjectScope, freeBytes = availableMemory,
  adapters, launch = launchSessionCreator, receipts = () => new SessionReceipts("receiver"), now = Date.now, env = process.env } = {}) {
  if (env.AGENT_RELAY_TOKEN || env.AGENT_RELAY_WORKER_ID || env.AGENT_RELAY_ENDPOINT) throw fail("OPERATOR", "A scoped worker cannot receive native session handoffs");
  if (input?.version !== 1 || !RELAY_UUID.test(input.nonce ?? "") || !["inspect", "create", "send", "read"].includes(input.action)
    || !validText(input.cwd, 4096) || !path.isAbsolute(input.cwd) || !validText(input.repository, 4096)) throw fail("INPUT", "Invalid fleet session frame");
  const deadline = now() + REQUEST_BUDGET_MS;
  const cwd = authorize(input.cwd);
  const scope = capture(cwd, cwd);
  const check = () => {
    recheck(scope);
    if (authorize(input.cwd) !== cwd || identify(cwd) !== input.repository) throw fail("PROJECT", "The destination project grant or repository changed");
  };
  check();
  const native = adapters ?? await import("./fleet-session-destination.mjs");
  const sender = senderIdentity(input.sender);
  const refreshClaude = async (store, row, owner) => {
    if (row.agent !== "claude" || row.status !== "running" || now() >= deadline) return;
    const pending = store.pendingClaudeAcceptance(targetSlot(cwd, row), owner);
    if (!pending || !validDigest(pending.result?.adapterReceipt?.deliveryProof) || !sameTarget(row, pending.route.target)) return;
    try { await observe(pending, native, store, check, deadline, true); }
    catch { check(); }
  };
  if (input.action === "create" || input.action === "read" && input.create !== undefined) {
    const store = receipts();
    try { return await handleCreation(input, { cwd, sender, check, native, store, launch, deadline }); }
    finally { store.close(); }
  }
  if (input.action === "inspect" && input.create === true) return { targets: [], capabilities: [CREATE_CAPABILITY], requiresMinFreeBytes: false };
  if (input.action === "inspect") {
    const requestedAgents = BACKGROUND_AGENTS.includes(input.agent) ? [input.agent] : undefined;
    const { sessions } = await native.listSessionTargets(cwd, { sender, ...(requestedAgents ? { agents: requestedAgents } : {}), deadline });
    check();
    const store = receipts();
    try {
      const idle = sessions.filter(row => row.status === "idle").slice(0,256);
      const keys = idle.map(row => targetSlot(cwd, row));
      const previous = now() >= deadline ? [] : store.claimIdleChecks(keys).filter(record => record && record.route.repository === input.repository
        && idle.some(row => sameTarget(row, record.route.target)));
      await Promise.allSettled(previous.map(async record => {
        if (record.route.cwd === cwd) return observeIdle(record, native, store, check, deadline, now);
        const original = record.route.cwd;
        const originalScope = capture(original, cwd);
        const verify = () => {
          check();
          recheck(originalScope);
          if (authorize(original) !== original || identify(original) !== input.repository) throw fail("PROJECT", "The original project grant or repository changed");
        };
        verify();
        return observeIdle(record, native, store, verify, deadline, now);
      }));
      check();
      if (input.sessionId !== undefined) {
        const named = sessions.filter(row => row.id === input.sessionId && row.agent === "claude");
        if (named.length === 1) await refreshClaude(store, named[0], hash([sender, input.repository, cwd, targetIdentity(named[0])]));
      }
      const occupied = store.occupied();
      const targets = sessions.slice(0, 256)
        .filter(row => input.sessionId === undefined || row.id === input.sessionId)
        .filter(row => {
          if (row.status === "idle") return !occupied.has(targetSlot(cwd, row));
          if (row.status !== "running" || input.sessionId === undefined) return false;
          const owner = hash([sender, input.repository, cwd, targetIdentity(row)]);
          return store.canFollowUp(targetSlot(cwd, row), owner);
        })
        .map(row => ({ ...targetIdentity(row), status: row.status, title: String(row.title ?? "").slice(0, 256),
          ...(input.sessionId === undefined ? {} : { length: native.sessionLength?.(row) ?? { status: "unknown" } }) }));
      const result = { targets: targets.slice(0,100), capabilities: [CREATE_CAPABILITY], requiresMinFreeBytes: false };
      if (input.includeFreeBytes !== false) {
        try {
          const available = freeBytes();
          if (Number.isSafeInteger(available) && available >= 0) result.freeBytes = available;
        } catch {}
      }
      return result;
    } finally { store.close(); }
  }
  const target = targetIdentity(input.target);
  if (!RELAY_UUID.test(input.requestId ?? "") || input.action === "send" && (typeof input.prompt !== "string"
      || !input.prompt.trim() || Buffer.byteLength(input.prompt) > MAX_PROMPT_BYTES)) {
    throw fail("INPUT", "Invalid session request");
  }
  const requestId = input.requestId.toLowerCase();
  const owner = hash([sender, input.repository, cwd, target]);
  const digest = input.action === "send" ? hash([owner, input.prompt]) : undefined;
  const store = receipts();
  const status = row => publicResult(input.requestId, target, undefined, { ...row.result, status: row.state === "reserved" ? "uncertain" : row.state });
  try {
    let record = store.get(requestId, owner, digest);
    if (!record && input.action === "read") throw fail("MISSING", "The destination has no matching receipt for the original request");
    if (!record) {
      const { sessions } = await native.listSessionTargets(cwd, { sender, agents: [target.agent], deadline });
      check();
      record = store.get(requestId, owner, digest);
      const matched = sessions.filter(row => sameTarget(row, target));
      if (!record && (matched.length !== 1 || !canReceiveFollowup(matched[0].status))) throw fail("BUSY", "The selected AI session is no longer ready under its original identity");
      if (!record) await refreshClaude(store, matched[0], owner);
      const fresh = !record && store.reserve(requestId, owner, digest,
        { target, sender, cwd, repository: input.repository, receiverPid: process.pid, reservedAt: Date.now() }, targetSlot(cwd, target), matched[0].status === "running");
      if (fresh) {
        let prepared;
        const onPrepared = receipt => {
          check();
          if (!store.update(requestId, "uncertain", { adapterReceipt: receipt }, "reserved")) throw fail("EXPIRED", "This handoff expired before delivery");
          prepared = receipt;
        };
        try {
          check();
          const result = boundedOutcome(await native.dispatchSession({ cwd, target, sender, prompt: input.prompt, requestId, check, onPrepared, deadline }));
          check();
          publicResult(requestId, target, undefined, result);
          const confirmed = result.confirmed === true && prepared ? { owner, digest } : undefined;
          store.update(requestId, result.status, storedOutcome(result, prepared, confirmed));
        } catch (error) {
          const state = error.nativeWriteStarted !== false && (prepared || error.deliveryState === "unknown") ? "uncertain" : "failed";
          store.update(requestId, state, { adapterReceipt: prepared, output: state === "failed" ? ("Nothing was sent. " + error.message).slice(0, 512) : undefined });
        }
        check();
        return status(store.get(requestId, owner));
      }
      record = store.get(requestId, owner, digest);
    }
    if (!settled(record)) {
      await observe(record, native, store, check, deadline);
    }
    check();
    return status(store.get(requestId, owner));
  } finally { store.close(); }
}

export async function runFleetSessionHost(stream = process.stdin) {
  let input;
  try {
    const chunks = [];
    let size = 0;
    for await (const chunk of stream) {
      size += chunk.length;
      if (size > byteLimit) throw fail("INPUT", "Fleet session frame exceeds its size limit");
      chunks.push(chunk);
    }
    input = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    return { version: 1, nonce: input.nonce, result: await handleFleetSessionRequest(input) };
  } catch (error) {
    return { version: 1, nonce: input?.nonce, error: { code: error.code ?? "FLEET_SESSION_FAILED", message: String(error.message).slice(0, 512) } };
  }
}
