import path from "node:path";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { BACKGROUND_AGENTS, RELAY_UUID } from "./background-relay-config.mjs";
import { authorizedProject, fleetSshArgs } from "./fleet-host.mjs";
import { readRemoteHostsConfig, readRemoteProfile, repositoryIdentity } from "./remote-codex.mjs";
import { captureProjectScope, recheckProjectScope } from "./project-scope.mjs";
import { canReceiveFollowup, CREATABLE_AGENTS, CREATE_CAPABILITY, creationRequest, fail, hash, MAX_PROMPT_BYTES, publicResult, RESEND_MS, sameRequestId, senderIdentity, SessionReceipts, settled, targetIdentity, unconfirmedDelivery, validName, validText } from "./fleet-session-protocol.mjs";

const exactMapping = host => host.sourceScope && path.relative(host.sourceScope.sender.path, host.sourceScope.recipient.path) === "";

export function sessionHostConfiguration(cwd, { env = process.env } = {}) {
  const config = readRemoteHostsConfig({ env });
  if (config?.version !== 1 || !config.hosts || typeof config.hosts !== "object" || Array.isArray(config.hosts)
    || Object.keys(config.hosts).length > 32) throw fail("CONFIG", "Configure up to 32 SSH host profiles");
  const hosts = [];
  for (const [id, entry] of Object.entries(config.hosts)) {
    if (!validName(id) || ["auto", "local"].includes(id) || !validText(entry?.localCwd, 4096) || !path.isAbsolute(entry.localCwd)) throw fail("CONFIG", "Invalid session host mapping");
    let sourceScope;
    try { sourceScope = captureProjectScope(cwd, entry.localCwd); }
    catch (error) {
      if (path.relative(cwd, entry.localCwd) === "") throw error;
      continue;
    }
    let host;
    if (entry.platform) {
      const style = entry.platform === "win32" ? path.win32 : path.posix;
      if (!["win32","darwin","linux"].includes(entry.platform) || !validText(entry.remoteCwd, 4096) || !style.isAbsolute(entry.remoteCwd)
        || Object.keys(entry).some(key => !["platform","sshHost","localCwd","remoteCwd"].includes(key))) throw fail("CONFIG", "Invalid cross-platform session host mapping");
      host = { id, sshHost: entry.sshHost, cwd: entry.remoteCwd, platform: entry.platform };
    } else {
      const profile = readRemoteProfile(id, { env });
      if (profile.localCwd !== entry.localCwd) throw fail("CONFIG", "The remote project profile changed");
      const src = path.posix.dirname(profile.receiver);
      const runtime = path.posix.basename(profile.receiver) === "remote-codex-receiver.mjs" && path.posix.basename(src) === "src"
        ? { node: profile.node, cli: path.posix.resolve(src, "../scripts/worker-relay.mjs") } : undefined;
      host = { id, sshHost: profile.sshHost, cwd: profile.remoteCwd, platform: profile.remoteCwd.startsWith("/Users/") ? "darwin" : "linux", runtime };
    }
    host.sourceScope = recheckProjectScope(sourceScope);
    fleetSshArgs(host, "fleet-session-host");
    hosts.push(host);
  }
  const mappings = [];
  for (const sshHost of new Set(hosts.map(h => h.sshHost.toLowerCase()))) {
    const group = hosts.filter(h => h.sshHost.toLowerCase() === sshHost);
    const exact = group.filter(exactMapping);
    const matches = exact.length ? exact : group;
    if (matches.length > 1) throw fail("CONFIG", "Ambiguous project mappings for the same session SSH host");
    mappings.push(matches[0]);
  }
  return { hosts: mappings };
}

async function exchange(host, frame) {
  const args = fleetSshArgs(host, "fleet-session-host");
  const data = JSON.stringify(frame);
  if (Buffer.byteLength(data) > 256 * 1024) throw fail("INPUT", "Fleet session frame exceeds its size limit");
  const unavailable = (started = true) => started
    ? unconfirmedDelivery(fail("TRANSPORT", "SSH did not confirm this session operation. Inspect the original receipt before retrying"))
    : Object.assign(fail("TRANSPORT", "SSH could not start."), { nativeWriteStarted: false });
  const response = await new Promise((resolve, reject) => {
    const child = execFile("ssh", args, { encoding: "utf8", shell: false, windowsHide: true, timeout: 45000, maxBuffer: 2 * 1024 * 1024 },
      (error, stdout) => error ? reject(unavailable(Boolean(child.pid))) : resolve(stdout));
    child.stdin?.on("error", () => reject(unavailable(Boolean(child.pid))));
    child.stdin?.end(data + "\n");
  });
  let parsed;
  try { parsed = JSON.parse(response); } catch { throw unavailable(); }
  if (parsed?.version !== 1 || parsed.nonce !== frame.nonce) throw unavailable();
  if (parsed.error) {
    const error = new Error(String(parsed.error.message).slice(0, 512));
    error.code = String(parsed.error.code).slice(0, 80);
    throw error;
  }
  return parsed.result;
}

function choose(inspections, { agent, sessionId, sender }) {
  const options = [];
  for (const { host, sample } of inspections) {
    if (!Array.isArray(sample?.targets) || sample.targets.length > 100) continue;
    for (const row of sample.targets) {
      if (!canReceiveFollowup(row?.status) || row.id !== sessionId || row.id === sender.id && row.agent === sender.agent || agent !== "auto" && row.agent !== agent) continue;
      options.push({ host, target: targetIdentity(row), running: row.status === "running", title: typeof row.title === "string" ? row.title.replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, 256) : "",
        length: ["too_long", "within_limit"].includes(row.length?.status) ? row.length.status : "unknown",
        canCreate: supportsCreation(sample), requiresMinFreeBytes: sample.requiresMinFreeBytes !== false });
    }
  }
  if (options.length > 1) throw fail("AMBIGUOUS", "This session ID matches multiple destinations; specify the exact host and assistant");
  if (!options.length) throw fail("UNAVAILABLE", "The selected session is missing, unverified, waiting for user input or reserved by another handoff on " + inspections.map(({ host }) => host.id).join(", ") + ". Omit sessionId only when this is independent work for a new session");
  return options[0];
}

const supportsCreation = sample => Array.isArray(sample?.capabilities) && sample.capabilities.includes(CREATE_CAPABILITY);

function creationRoute(host, create, supported) {
  if (!supported) throw fail("VERSION", "Update the bridge on " + host.id + " to 2.9.0 or later to create sessions there. Nothing was created");
  return { host, create: creationRequest(create), sentAt: Date.now() };
}

function creatingAgent(agent, sender) {
  const selected = agent === "auto" ? "codex" : agent;
  if (!CREATABLE_AGENTS.includes(selected)) throw fail("INPUT", selected === "claude"
    ? "The bridge cannot create a Claude session on another computer without typing into its window. Use Claude Desktop's SSH session for that computer, choose agent codex, or pass the sessionId of an open Claude session"
    : "Choose agent codex for a new session. To continue an Antigravity conversation, pass its sessionId");
  if (sender.mode !== "bypass") throw fail("SENDER", "Creating a Codex session requires a verified full-access sender. Nothing was created");
  return selected;
}

function describe(requestId, route, result) {
  if (!route.create) return { ...publicResult(requestId, route.target, route.host.id, result), ...(route.length ? { sessionLength: route.length } : {}) };
  const { agent, previous } = route.create;
  return { ...publicResult(requestId, { agent, id: result.target?.id ?? null }, route.host.id, result), newSession: true,
    ...(previous ? { previousSessionId: previous.id, newSessionReason: "previous_session_too_long" } : {}) };
}

const REFUSAL_SETTLE_MS = 15 * 60 * 1000;
const REFUSALS = ["FLEET_SESSION_BUSY", "FLEET_SESSION_MEMORY", "FLEET_SESSION_INPUT"];
const EXISTING_RECEIPT_ERRORS = ["FLEET_SESSION_OWNER", "FLEET_SESSION_COLLISION", "FLEET_SESSION_EXPIRED"];

export function createFleetSessionRouter({ config = sessionHostConfiguration, authorize = authorizedProject, identify = repositoryIdentity,
  capture = captureProjectScope, recheck = recheckProjectScope, contact = exchange, receipts = () => new SessionReceipts("source"), env = process.env } = {}) {
  async function run(action, { sender: raw, checkSender, requestId, prompt, host = "auto", agent = "auto", sessionId, signal }) {
    if (env.AGENT_RELAY_TOKEN || env.AGENT_RELAY_WORKER_ID || env.AGENT_RELAY_ENDPOINT) throw fail("SENDER", "A scoped background worker cannot dispatch from a native session");
    const sender = senderIdentity(raw);
    if (typeof checkSender !== "function" || !RELAY_UUID.test(requestId ?? "") || !validName(host) || agent !== "auto" && !BACKGROUND_AGENTS.includes(agent)
      || sessionId !== undefined && !RELAY_UUID.test(sessionId) || action === "send" && (typeof prompt !== "string" || !prompt.trim())) throw fail("INPUT", "Invalid session delivery parameters");
    let mayHaveDispatched = false;
    const checkCancellation = () => {
      if (signal?.aborted) throw fail("CANCELLED", mayHaveDispatched ? "Stopped waiting for the original fleet receipt." : "The fleet request was cancelled before dispatch.");
    };
    checkCancellation();
    await checkSender();
    checkCancellation();
    const cwd = authorize(sender.cwd);
    const repository = identify(cwd);
    const scope = capture(cwd, cwd);
    const owner = hash([sender, repository]);
    const digest = action === "send" || prompt !== undefined ? hash([owner, prompt, host, agent, sessionId ?? null]) : undefined;
    const check = async route => {
      await checkSender();
      recheck(scope);
      if (authorize(sender.cwd) !== cwd || identify(cwd) !== repository) throw fail("PROJECT", "The sending project changed during this delivery");
      if (!route) return;
      if (route.host.sourceScope) recheck(route.host.sourceScope);
      const sameRoute = config(cwd).hosts.some(h => {
        if (route.host.sourceScope || !h.sourceScope) return hash(h) === hash(route.host);
        const { sourceScope, ...originalFields } = h;
        return exactMapping(h) && hash(originalFields) === hash(route.host);
      });
      if (!sameRoute) throw fail("CONFIG", "The original destination host profile changed");
    };
    const store = receipts();
    let dispatch = false, resent = false;
    const recordUncertain = (deliveryState, extra) => {
      if (dispatch || resent) store.update(requestId, "uncertain", { status: "uncertain", deliveryState, ...extra }, "reserved");
    };
    try {
      let row = store.get(requestId, owner, digest);
      mayHaveDispatched = Boolean(row);
      const sendFields = { prompt };
      if (!row) {
        if (action !== "send") throw fail("MISSING", "No session receipt exists for this caller and request ID");
        if (Buffer.byteLength(prompt) > MAX_PROMPT_BYTES) throw fail("INPUT", `The prompt exceeds ${MAX_PROMPT_BYTES} UTF-8 bytes. Nothing was sent. Shorten it or put the details in a project file`);
        const createAgent = sessionId === undefined ? creatingAgent(agent, sender) : null;
        const settings = config(cwd);
        const hosts = settings.hosts.filter(h => host === "auto" || h.id === host);
        if (!hosts.length) throw fail("CONFIG", "No configured SSH host matches this project and host selection");
        if (createAgent && hosts.length > 1) throw fail("AMBIGUOUS", "Choose the receiving computer for a new session with host: " + hosts.map(h => h.id).join(", "));
        const samples = await Promise.allSettled(hosts.map(async h => ({ host: h, sample: await contact(h, {
          version: 1, nonce: randomUUID(), action: "inspect", cwd: h.cwd, repository, sender, includeFreeBytes: false,
          ...(createAgent ? { create: true } : { sessionId, ...(agent !== "auto" ? { agent } : {}) }),
        }) })));
        const viable = samples.flatMap(s => s.status === "fulfilled" ? [s.value] : []);
        if (!viable.length) throw fail("INSPECTION", "Could not inspect configured session hosts: " + samples.map((s,i) => hosts[i].id + " (" + (s.reason?.code ?? "unavailable") + ")").join(", "));
        let route;
        if (createAgent) route = creationRoute(viable[0].host, { agent: createAgent }, supportsCreation(viable[0].sample));
        else {
          const choice = choose(viable, { agent, sessionId, sender });
          if (choice.length === "too_long" && choice.running) throw fail("LENGTH", "The selected session is still running and has reached the length limit. Nothing was sent or created.");
          if (choice.length === "too_long" && !CREATABLE_AGENTS.includes(choice.target.agent)) throw fail("LENGTH", "The selected session is too long to continue. Start a new " + choice.target.agent + " session on " + choice.host.id + ", then pass its sessionId, or choose agent codex without sessionId. Nothing was sent");
          if (choice.length === "too_long") route = creationRoute(choice.host, { agent: choice.target.agent, previous: { id: choice.target.id, title: choice.title } }, choice.canCreate);
          else {
            if (choice.requiresMinFreeBytes) sendFields.minFreeBytes = 1;
            route = { host: choice.host, target: choice.target, length: choice.length, sentAt: Date.now(), ...sendFields.minFreeBytes ? { minFreeBytes: 1 } : {} };
          }
        }
        await check(route);
        checkCancellation();
        dispatch = store.reserve(requestId, owner, digest, route);
        mayHaveDispatched = !dispatch;
        row = store.get(requestId, owner, digest);
      }
      const route = row.route;
      await check(route);
      const known = route.create && row.result?.target?.id ? row.result.target : null;
      if (settled(row)) return describe(requestId, route, row.result);
      const sendAction = route.create ? "create" : "send";
      const frame = { version: 1, nonce: randomUUID(), action: dispatch ? sendAction : "read", cwd: route.host.cwd, repository,
        sender, ...(route.create ? { create: route.create } : { target: route.target }), requestId: row.id, ...(dispatch ? sendFields : {}) };
      let result;
      checkCancellation();
      mayHaveDispatched = true;
      try {
        try {
          result = await contact(route.host, frame);
          if (frame.action === "read" && row.result?.deliveryState === "not_sent") store.claimRetry(row.id);
        }
        catch (error) {
          if (action !== "send" || frame.action !== "read" || error.code !== "FLEET_SESSION_MISSING" || !(Date.now() - route.sentAt < RESEND_MS)) throw error;
          await check(route);
          checkCancellation();
          if (!store.claimRetry(row.id)) throw error;
          resent = true;
          result = await contact(route.host, { ...frame, nonce: randomUUID(), action: sendAction, prompt, ...(route.minFreeBytes ? { minFreeBytes: route.minFreeBytes } : {}) });
        }
        if (action === "send" && route.create && !known && frame.action === "read" && !resent
          && sameRequestId(result?.requestId, row.id) && result.target?.agent === route.create.agent && result.target.id === null
          && result.status === "uncertain" && result.resumeRequired === true && !result.final) {
          await check(route);
          checkCancellation();
          const current = store.get(row.id, owner);
          if (settled(current) || current.result?.target?.id) return describe(requestId, route, current.result);
          result = await contact(route.host, { ...frame, nonce: randomUUID(), action: "create", prompt, resumeOnly: true });
        }
      }
      catch (error) {
        await check(route);
        const current = store.get(requestId, owner);
        if (settled(current)) return describe(requestId, route, current.result);
        const refusal = REFUSALS.includes(error.code);
        if ((dispatch || resent) && !refusal && current.state === "reserved" && error.nativeWriteStarted === false) {
          mayHaveDispatched = false;
          throw error;
        }
        if (error.code === "FLEET_SESSION_CANCELLED") throw error;
        if (!resent && error.code === "FLEET_SESSION_MISSING" && current.result?.deliveryState === "not_sent"
            && Date.now() - current.result.refusedAt > REFUSAL_SETTLE_MS) {
          const refused = describe(requestId, route, { status: "failed", output: "Nothing was sent. The destination refused this request and has no receipt for it" });
          store.update(row.id, refused.status, refused, "uncertain");
          return describe(requestId, route, store.get(row.id, owner).result);
        }
        const declined = dispatch && current.state === "reserved" && refusal;
        const reason = declined ? error.message : unconfirmedDelivery(error).message;
        const reply = describe(requestId, route, { status: declined ? "failed" : "uncertain", output: String(reason).slice(0,512), ...(known ? { target: known } : {}) });
        if (declined) {
          store.update(row.id, reply.status, reply, "reserved");
          const latest = store.get(row.id, owner);
          if (settled(latest)) return describe(requestId, route, latest.result);
          return { ...reply, status: "uncertain" };
        }
        if (resent && refusal) recordUncertain("not_sent", { refusedAt: Date.now() });
        else recordUncertain("unknown");
        const code = /^(?:FLEET_SESSION|BRIDGE_ACCOUNT)_[A-Z0-9_]{1,64}$/.test(error.code) ? error.code : "FLEET_SESSION_TRANSPORT";
        return { ...reply, code };
      }
      await check(route);
      const expected = route.target ?? { agent: route.create.agent, id: known?.id };
      if (!sameRequestId(result?.requestId, row.id) || result.target?.agent !== expected.agent || expected.id !== undefined && result.target.id !== expected.id
        || route.create && result.target.id !== null && !RELAY_UUID.test(result.target.id ?? "")) throw fail("RECEIPT", "The destination returned a different session receipt");
      const reply = describe(requestId, route, result);
      const updated = store.update(row.id, reply.status, reply);
      const latest = store.get(requestId, owner).result;
      if (!updated && route.create && reply.target.id && latest.target?.id && reply.target.id !== latest.target.id) {
        throw fail("RECEIPT", "The destination returned a different session receipt");
      }
      return describe(requestId, route, latest);
    } catch (error) {
      try { recordUncertain(mayHaveDispatched ? "unknown" : "not_sent"); }
      catch (storageError) { throw unconfirmedDelivery(storageError); }
      if (mayHaveDispatched || EXISTING_RECEIPT_ERRORS.includes(error?.code)) throw unconfirmedDelivery(error);
      throw error;
    } finally { store.close(); }
  }
  return { send: input => run("send", input), read: input => run("read", input) };
}

export const sendFleetSession = input => createFleetSessionRouter().send(input);
export const readFleetSession = input => createFleetSessionRouter().read(input);
