#!/usr/bin/env node
import { fork } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createReleaseSnapshot, prepareReleaseSnapshot, pruneReleaseSnapshots, snapshotRoot, sourceRevision } from "./release-snapshot.mjs";
import { createHandshakeCache, handshakeIdentity } from "./handshake-cache.mjs";
import { desktopTasksConfigured } from "./native-relay.mjs";
import { isMainModule, stableInstallPath } from "./install-paths.mjs";
import { CLIENT_CLOSE_DRAIN_MS, CLIENT_CLOSE_STOP_MS } from "./reload-control.mjs";
import { withBridgeDiagnostic } from "./recipient-preflight.mjs";
import { claudeDataPinUsable } from "./claude-data-pin.mjs";
import { currentInstallFiles, isManagedInstall, readCurrentInstall } from "./current-install.mjs";
import { hardenedBridgeEnabled } from "./hardened-root-policy.mjs";
import { LineBuffer } from "./ipc-frames.mjs";

const WORKER_NODE = stableInstallPath(process.execPath);
const ENTRIES = new Set(["index.mjs", "claude-bridge.mjs", "native-relay-companion.mjs", "antigravity-bridge.mjs", "antigravity-outbound-bridge.mjs"]);
const ANTIGRAVITY_ENTRIES = new Set(["antigravity-bridge.mjs", "antigravity-outbound-bridge.mjs"]);
const MAX_FRAME_BYTES = 16 * 1024 * 1024;
const MAX_QUEUE = 256;
const RETIRE_GRACE_MS = 6000;
const CLIENT_CLOSE_GRACE_MS = CLIENT_CLOSE_DRAIN_MS + CLIENT_CLOSE_STOP_MS + 1000;
const MAX_LISTED_TOOLS = 20;
const INITIAL_HANDSHAKE_TIMEOUT_MS = 120000;
const hasId = (message) => Object.hasOwn(message, "id");
const idKey = (id) => JSON.stringify(id);
const errorMessage = (id, message, options = {}) => {
  const result = withBridgeDiagnostic({ content: [] }, new Error(message), { component: "mcp-supervisor", code: "MCP_WORKER_UNAVAILABLE", ...options });
  return { jsonrpc: "2.0", id, error: { code: -32603, message: `${message}\n${result.content[0].text}`, data: { diagnostic: result.structuredContent.diagnostic } } };
};

export function supervisorInterval(value, fallback) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  if (parsed < 100) return 100;
  if (parsed > 2147483647) return 2147483647;
  return parsed;
}

export function installationMarker(files, ...roots) {
  const watched = [...files, ...new Set(roots.filter(Boolean))].flatMap((entry, index) => index < files.length ? [entry]
    : ["package.json", "package-lock.json", "src", path.join("node_modules", ".package-lock.json")].map((name) => path.join(entry, name)));
  return watched.map((file) => {
    const info = fs.statSync(file, { throwIfNoEntry: false });
    return info ? `${info.ino}:${info.size}:${info.mtimeMs}:${info.ctimeMs}` : "-";
  }).join("|");
}

export function clientToolListState(connected, current, relisted) {
  const empty = { added: [], removed: [], changed: [] };
  if (!Array.isArray(connected)) return { state: "unknown", ...empty };
  if (!Array.isArray(current)) return { state: "current", ...empty };
  const before = new Map(connected.map((tool) => [tool.name, JSON.stringify(tool)]));
  const after = new Map(current.map((tool) => [tool.name, JSON.stringify(tool)]));
  const added = [...after.keys()].filter((name) => !before.has(name)).sort();
  const removed = [...before.keys()].filter((name) => !after.has(name)).sort();
  const changed = [...after.keys()].filter((name) => before.has(name) && before.get(name) !== after.get(name)).sort();
  if (!added.length && !removed.length && !changed.length) return { state: "current", ...empty };
  return { state: relisted ? "refreshed" : "stale", added, removed, changed };
}

function clientToolListSummary({ state, added, removed, changed }) {
  if (state !== "stale" && state !== "refreshed") return null;
  const names = [["added", added], ["removed", removed], ["changed", changed]]
    .filter(([, list]) => list.length)
    .map(([label, list]) => `${label}: ${list.slice(0, MAX_LISTED_TOOLS).join(", ")}${list.length > MAX_LISTED_TOOLS ? ", ..." : ""}`)
    .join("; ");
  const advice = state === "stale" ? "The client has not listed the tools again, so" : "The client listed the tools again, but";
  return `client tool list: ${state} (${names}). ${advice} a conversation opened before this update can still show its old list. To use the current tools, start a new conversation; do not call a removed tool.`;
}

export function readMcpFrames(stream, receive, failed, limit = MAX_FRAME_BYTES) {
  const buffer = new LineBuffer();
  function onData(chunk) {
    try {
      let offset = 0;
      while (offset < chunk.length) {
        const incoming = buffer.read(chunk, offset, limit);
        if (!incoming) return;
        if (incoming.overflow) throw new Error("MCP frame exceeds the buffer limit");
        offset = incoming.next;
        const frame = incoming.line.trim();
        if (frame) receive(JSON.parse(frame));
      }
    } catch (error) {
      stream.off("data", onData);
      failed(error);
    }
  }
  stream.on("data", onData);
}

class Worker {
  constructor(release, entry, env, handlers) {
    this.release = release;
    this.handlers = handlers;
    this.rpcPending = new Map();
    this.controlPending = new Map();
    this.clientPending = new Map();
    this.sequence = 0;
    this.retiring = false;
    this.closed = false;
    this.process = fork(path.join(release.directory, "src", entry), [], {
      execPath: WORKER_NODE, execArgv: [], cwd: process.cwd(), windowsHide: true,
      env: { ...env, CODEX_BRIDGE_WORKER: "1", CODEX_BRIDGE_STAGED: "1" },
      stdio: ["pipe", "pipe", "pipe", "ipc"], serialization: "json",
    });
    this.exited = new Promise((resolve) => this.process.once("exit", resolve));
    this.exited.then(() => release.lease?.release());
    this.process.once("error", () => { if (this.process.pid === undefined) release.lease?.release(); });
    this.process.stderr.on("data", (data) => process.stderr.write(data));
    this.process.stdin.on("error", (error) => this.fail(error));
    this.process.on("error", (error) => this.fail(error));
    this.process.on("exit", (code, signal) => this.fail(new Error(`Bridge worker exited (${signal ?? code})`)));
    this.process.on("message", (message) => {
      if (message?.type !== "bridge:control-result") return;
      const pending = this.controlPending.get(message.id);
      if (!pending) return;
      this.controlPending.delete(message.id);
      clearTimeout(pending.timer);
      if (message.error) pending.reject(new Error(message.error));
      else pending.resolve(message.result);
    });
    readMcpFrames(this.process.stdout, (message) => {
      if (!message || message.jsonrpc !== "2.0") throw new Error("Invalid worker JSON-RPC message");
      if (!message.method && hasId(message) && this.rpcPending.has(message.id)) {
        const pending = this.rpcPending.get(message.id);
        this.rpcPending.delete(message.id);
        clearTimeout(pending.timer);
        if (message.error) pending.reject(new Error(message.error.message));
        else pending.resolve(message.result);
      } else handlers.message(this, message);
    }, (error) => this.fail(error));
  }

  write(message) {
    if (this.closed) throw new Error("The bridge worker is unavailable");
    this.process.stdin.write(`${JSON.stringify(message)}\n`);
  }

  rpc(method, params, timeout = 15000) {
    const id = `supervisor:${++this.sequence}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.rpcPending.delete(id); reject(new Error(`Candidate ${method} timed out`)); }, timeout);
      this.rpcPending.set(id, { resolve, reject, timer });
      this.write({ jsonrpc: "2.0", id, method, ...(params === undefined ? {} : { params }) });
    });
  }

  control(action, data, timeout = 15000) {
    const id = ++this.sequence;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.controlPending.delete(id); reject(new Error(`Worker ${action} timed out`)); }, timeout);
      this.controlPending.set(id, { resolve, reject, timer });
      const refuse = (error) => {
        if (!error || !this.controlPending.delete(id)) return;
        clearTimeout(timer);
        reject(error);
      };
      try { this.process.send({ type: "bridge:control", id, action, data }, refuse); }
      catch (error) { refuse(error); }
    });
  }

  fail(error) {
    if (this.closed) return;
    this.closed = true;
    for (const pending of [...this.rpcPending.values(), ...this.controlPending.values()]) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.rpcPending.clear();
    this.controlPending.clear();
    this.handlers.exit(this, error);
  }

  async stop(graceMs = RETIRE_GRACE_MS) {
    this.retiring = true;
    if (this.stopping) return this.stopping;
    this.stopping = (async () => {
      let timer;
      const wait = async (ms) => {
        try {
          return await Promise.race([this.exited.then(() => true), new Promise((resolve) => { timer = setTimeout(() => resolve(false), ms); })]);
        } finally { clearTimeout(timer); }
      };
      this.process.stdin.end();
      if (this.process.connected) this.process.disconnect();
      if (await wait(graceMs)) return;
      if (this.process.exitCode === null && this.process.signalCode === null) {
        this.process.kill("SIGKILL");
      }
      if (!await wait(5000)) throw new Error(`Bridge worker ${this.process.pid} did not close after termination`);
    })();
    return this.stopping;
  }
}

export const runInstalledSupervisor = entry => runSupervisor(entry, { replaceProcess: true });

export async function runSupervisor(entry, options = {}) {
  if (!ENTRIES.has(entry)) throw new Error(`Expected one of: ${[...ENTRIES].join(", ")}`);
  const installRoot = stableInstallPath(fs.realpathSync.native(options.root ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")));
  const env = { ...process.env, CODEX_BRIDGE_SOURCE_ROOT: installRoot };
  const followInstall = options.followInstall ?? (isManagedInstall(installRoot) && !hardenedBridgeEnabled(env));
  const followed = () => followInstall ? readCurrentInstall({ env, ownRoot: installRoot }) : null;
  const currentRoot = () => fs.realpathSync.native(followed()?.packageRoot ?? installRoot);
  const root = currentRoot();
  if (process.argv.includes("--version") || process.argv.includes("-v")) {
    process.stdout.write(`${JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")).version}\n`);
    return;
  }
  if (options.replaceProcess && process.platform !== "win32" && typeof process.execve === "function" && env.CODEX_BRIDGE_SUPERVISOR !== "node") {
    const { supervisorCommand } = await import("./supervisor-command.mjs");
    const { command, args } = supervisorCommand({ root: installRoot, entry, node: WORKER_NODE, env });
    if (args.length === 3) process.execve(command, [command, ...args], process.env);
  }
  const log = (message) => process.stderr.write(`[bridge-supervisor] ${message}\n`);
  process.stderr.on("error", () => {});
  let outputClosed = false;
  const output = (message) => { if (!outputClosed) process.stdout.write(`${JSON.stringify(message)}\n`); };
  let active;
  let preparing = new AbortController();
  const snapshot = async (source, expectedRevision) => {
    const previous = active?.release;
    const helper = previous && path.join(previous.directory, "src", "release-snapshot.mjs");
    const workerModule = helper && fs.existsSync(helper) && sourceRevision(previous.directory) === previous.revision ? helper : undefined;
    const prepare = workerModule || !previous || source === root ? prepareReleaseSnapshot : createReleaseSnapshot;
    const release = await prepare(source, { cache: snapshotRoot(env), expectedRevision, lease: true, signal: preparing.signal, workerModule });
    return { ...release, sourceRoot: source };
  };
  const workerEnv = (release) => {
    const claudeDataRoot = followed()?.claudeDataRoot;
    const repin = claudeDataRoot && env.CLAUDE_DESKTOP_USER_DATA !== undefined && env.CLAUDE_DESKTOP_USER_DATA !== claudeDataRoot && !claudeDataPinUsable(env);
    return { ...env, CODEX_BRIDGE_SOURCE_ROOT: release.sourceRoot ?? installRoot, ...(repin ? { CLAUDE_DESKTOP_USER_DATA: claudeDataRoot } : {}) };
  };
  const recoverable = entry === "native-relay-companion.mjs" || ANTIGRAVITY_ENTRIES.has(entry);
  const routingConfiguration = () => recoverable ? null : desktopTasksConfigured(env);
  if (entry === "native-relay-companion.mjs" && !env.CODEX_APP_TOOLS_PIPE_PATH) {
    const { resolveNativeToolsPipePath } = await import("./native-relay.mjs");
    const pipe = await resolveNativeToolsPipePath();
    if (pipe) env.CODEX_APP_TOOLS_PIPE_PATH = pipe;
  }
  const pollMs = supervisorInterval(env.CODEX_BRIDGE_RELOAD_POLL_MS, 1000);
  const inspectMs = Math.max(pollMs, supervisorInterval(env.CODEX_BRIDGE_RELOAD_INSPECT_MS, env.CODEX_BRIDGE_RELOAD_POLL_MS === undefined ? 30000 : pollMs));
  const settleMs = supervisorInterval(env.CODEX_BRIDGE_RELOAD_SETTLE_MS, 1500);
  const pruneDelayMs = supervisorInterval(env.CODEX_BRIDGE_RUNTIME_PRUNE_DELAY_MS, 60000);
  let initializeParams;
  let initializeResult;
  let initializeCatalog;
  let ready = false;
  let switching = false;
  let stopping = false;
  let failure = null;
  let sequence = 0;
  let observed = null;
  let observedRouting = null;
  let observedAt = 0;
  let retryAt = 0;
  let inspectAt = 0;
  let marker = null;
  let reason = null;
  let reloads = 0;
  let recoveries = 0;
  let recoveryAttempts = 0;
  let recoveryAt = 0;
  let activeSince = Date.now();
  let connectedTools = null;
  let currentTools = null;
  let catalogGeneration = 0;
  let listedGeneration = 0;
  const recordCatalog = (tools, changed) => {
    currentTools = tools;
    if (changed) catalogGeneration++;
  };
  const clientToolList = () => clientToolListState(connectedTools, currentTools, listedGeneration === catalogGeneration && catalogGeneration > 0);
  const earlyHandshakeAllowed = options.earlyHandshake ?? (env.CODEX_BRIDGE_EARLY_HANDSHAKE !== "0" && !hardenedBridgeEnabled(env));
  let handshakeCache = null;
  if (earlyHandshakeAllowed) {
    try { handshakeCache = createHandshakeCache({ directory: snapshotRoot(env), identity: handshakeIdentity({ root, entry, env }) }); }
    catch (error) { log(`saved handshake unavailable: ${error.message}`); }
  }
  let early = null;
  let handshakeSaved = false;
  const saveHandshake = (catalog) => {
    if (!handshakeCache || handshakeSaved || !initializeParams || !initializeResult || !catalog) return;
    handshakeSaved = true;
    handshakeCache.write(initializeParams.protocolVersion, initializeResult, catalog);
  };
  const recoveryDelayMs = Math.min(30000, supervisorInterval(env.CODEX_BRIDGE_RECOVERY_DELAY_MS, 1000));
  const recoveryLimit = 5;
  const canRecover = () => recoverable && ready && initializeResult && initializeCatalog;
  const scheduleRecovery = () => {
    if (recoveryAttempts >= recoveryLimit) return;
    recoveryAt = Date.now() + Math.min(30000, recoveryDelayMs * 2 ** recoveryAttempts);
  };
  const queue = [];
  const requests = new Map();
  const reverse = new Map();
  const workers = new Set();
  const diagnostics = () => ({ enabled: true, supervisorPid: process.pid, workerPid: active?.process.pid ?? null,
    revision: active?.release.revision ?? null, availableRevision: observed,
    routingConfiguration: active?.routingConfiguration ?? null, availableRoutingConfiguration: observedRouting,
    pending: Boolean(observed && (observed !== active?.release.revision || observedRouting !== active?.routingConfiguration)),
    state: failure ? canRecover() && recoveryAttempts < recoveryLimit ? "recovering" : "failed" : switching ? "reloading" : reason ? "deferred" : "current", reason: failure ?? reason, reloads, recoveries, recoveryAttempts, clientToolList: clientToolList() });

  const handlers = {
    message(worker, message) {
      if (message.method === "notifications/cancelled" && !hasId(message)) {
        for (const [key, pending] of reverse) {
          if (pending.worker !== worker || pending.id !== message.params?.requestId) continue;
          reverse.delete(key);
          output({ ...message, params: { ...message.params, requestId: pending.externalId } });
          break;
        }
        return;
      }
      if (message.method && hasId(message)) {
        const id = `bridge-server:${++sequence}`;
        reverse.set(idKey(id), { worker, id: message.id, externalId: id });
        output({ ...message, id });
        return;
      }
      if (message.method) {
        if (worker === active) output(message);
        return;
      }
      const pending = worker.clientPending.get(message.id);
      if (!pending) return;
      worker.clientPending.delete(message.id);
      requests.delete(idKey(pending.id));
      const respond = async () => {
        if (pending.method === "tools/list" && Array.isArray(message.result?.tools)) {
          connectedTools ??= message.result.tools;
          currentTools ??= message.result.tools;
          listedGeneration = catalogGeneration;
          if (!message.result.nextCursor && worker === active && !reloads && !recoveries) saveHandshake(message.result);
        }
        if (pending.method === "initialize" && !message.error) {
          initializeResult = message.result;
          if (recoverable) {
            initializeCatalog = await worker.rpc("tools/list", {});
            if (!Array.isArray(initializeCatalog.tools) || !initializeCatalog.tools.length || initializeCatalog.nextCursor) throw new Error("The bridge tool catalog is incomplete");
          }
          await worker.control("activate");
          ready = true;
        }
        if (message.result && ["codex_bridge_status", "claude_bridge_status", "native_relay_status", "antigravity_bridge_status", "agent_bridge_status"].includes(pending.tool)) {
          const structured = message.result.structuredContent;
          if (structured && typeof structured === "object" && !Array.isArray(structured)) message.result.structuredContent = { ...structured, autoReload: diagnostics() };
          const toolListSummary = clientToolListSummary(clientToolList());
          message.result.content = [...(message.result.content ?? []), { type: "text", text: `automatic reload: ${diagnostics().state}\nsupervisor pid: ${process.pid}\nworker pid: ${worker.process.pid}\nreload count: ${reloads}\nrecovery count: ${recoveries}${reason ? `\nreload detail: ${reason}` : ""}${toolListSummary ? `\n${toolListSummary}` : ""}` }];
        }
        output({ ...message, id: pending.id });
      };
      void respond().catch((error) => { failure = error.message; output(errorMessage(pending.id, error.message, { code: "MCP_RESPONSE_FAILED", operation: pending.tool ?? pending.method, deliveryState: "unknown" })); });
    },
    exit(worker, error) {
      for (const [id, pending] of worker.clientPending) {
        requests.delete(idKey(pending.id));
        const readOnly = pending.method !== "tools/call" || (currentTools ?? connectedTools)?.find((tool) => tool.name === pending.tool)?.annotations?.readOnlyHint === true;
        output(errorMessage(pending.id, readOnly ? `${error.message}. This request only reads and sent nothing. Call it again.`
          : `${error.message}. The operation may already have been dispatched; it was not retried. Retain the original task and receipts.`,
        { code: "MCP_WORKER_EXITED", operation: pending.tool ?? pending.method, ...(readOnly ? { readOnly } : { deliveryState: "unknown" }) }));
        worker.clientPending.delete(id);
      }
      for (const [id, pending] of reverse) if (pending.worker === worker) reverse.delete(id);
      if (worker === active && !worker.retiring && !stopping) {
        preparing?.abort(error);
        failure = `${error.message}; automatic replay is disabled because delivery state may be unknown`;
        if (canRecover()) {
          if (Date.now() - activeSince >= 60000) recoveryAttempts = 0;
          scheduleRecovery();
          if (recoveryAttempts >= recoveryLimit) failure += "; recovery limit reached, reconnect MCP";
        }
        log(failure);
      }
    },
  };
  const spawn = (release, routing) => {
    let worker;
    try {
      if (stopping) throw new Error("The MCP client disconnected before activation");
      worker = new Worker(release, entry, workerEnv(release), handlers);
    } catch (error) {
      release.lease?.release();
      throw error;
    }
    worker.routingConfiguration = routing;
    workers.add(worker);
    return worker;
  };
  const check = async () => {
    if (preparing || switching || !ready || stopping) return;
    if (failure) {
      if (!canRecover() || recoveryAttempts >= recoveryLimit || Date.now() < recoveryAt) return;
      switching = true;
      preparing = new AbortController();
      recoveryAttempts++;
      const previous = active;
      let candidate;
      try {
        await previous.stop();
        workers.delete(previous);
        if (stopping) return;
        const source = currentRoot();
        const release = await snapshot(source, sourceRevision(source));
        candidate = spawn(release, routingConfiguration());
        const initialized = await candidate.rpc("initialize", initializeParams);
        if (initialized.protocolVersion !== initializeResult.protocolVersion || JSON.stringify(initialized.capabilities) !== JSON.stringify(initializeResult.capabilities)) {
          throw new Error("The replacement MCP protocol or capabilities require an explicit client reconnect");
        }
        candidate.write({ jsonrpc: "2.0", method: "notifications/initialized" });
        const catalog = await candidate.rpc("tools/list", {});
        if (!Array.isArray(catalog.tools) || !catalog.tools.length || catalog.nextCursor) throw new Error("The replacement tool catalog is incomplete");
        const catalogChanged = JSON.stringify(catalog) !== JSON.stringify(initializeCatalog);
        if (catalogChanged && initializeResult.capabilities?.tools?.listChanged !== true) throw new Error("The replacement tool catalog requires an explicit client reconnect");
        await candidate.control("activate");
        if (stopping || candidate.closed) throw new Error("The relay replacement stopped before activation completed");
        active = candidate;
        candidate = null;
        initializeCatalog = catalog;
        recordCatalog(catalog.tools, catalogChanged);
        activeSince = Date.now();
        failure = null;
        reason = null;
        recoveries++;
        if (catalogChanged) output({ jsonrpc: "2.0", method: "notifications/tools/list_changed" });
        log(`recovered ${entry} worker after exit; recovery ${recoveries}, no requests replayed`);
        schedulePrune();
      } catch (error) {
        failure = `Bridge worker recovery failed: ${error.message}; no requests were replayed`;
        if (candidate) {
          try {
            await candidate.stop();
            workers.delete(candidate);
          } catch (stopError) {
            recoveryAttempts = recoveryLimit;
            failure += `; replacement shutdown could not be confirmed: ${stopError.message}`;
          }
        }
        scheduleRecovery();
        if (recoveryAttempts >= recoveryLimit) failure += "; recovery limit reached, reconnect MCP";
        log(failure);
      } finally {
        preparing = null;
        switching = false;
      }
      return;
    }
    const installed = installationMarker(followInstall ? currentInstallFiles(env) : [], installRoot, active.release.sourceRoot);
    const settled = observed === active.release.revision && observedRouting === active.routingConfiguration && reason === null;
    if (settled && installed === marker && Date.now() < inspectAt) return;
    if (installed === marker && Date.now() < retryAt && routingConfiguration() === observedRouting) return;
    marker = installed;
    inspectAt = Date.now() + inspectMs;
    let source;
    let revision;
    let routing;
    try { source = currentRoot(); revision = sourceRevision(source); routing = routingConfiguration(); }
    catch (error) { reason = `Installation is not ready: ${error.message}`; return; }
    if (observed !== revision || observedRouting !== routing) { observed = revision; observedRouting = routing; observedAt = Date.now(); retryAt = 0; }
    if (revision === active.release.revision && routing === active.routingConfiguration) { reason = null; return; }
    if (Date.now() - observedAt < settleMs || Date.now() < retryAt) { reason ??= "Waiting for a complete, stable installation"; return; }
    if (active.clientPending.size || reverse.size) { reason = "A request is still running; its worker is retained"; return; }
    preparing = new AbortController();
    switching = active.routingConfiguration !== routing;
    let candidate;
    let quiesced = false;
    const previous = active;
    try {
      const state = await previous.control("inspect");
      if (!state.reloadable) { reason = state.reason ?? "Pending deliveries prevent a safe reload"; retryAt = Date.now() + Math.min(5000, pollMs * 5); return; }
      reason = "Preparing the updated runtime";
      const release = await snapshot(source, revision);
      if (previous.closed || failure) {
        release.lease.release();
        throw new Error("Original worker exited during preparation");
      }
      candidate = spawn(release, routing);
      preparing.signal.addEventListener("abort", () => { void candidate?.stop().catch(() => {}); }, { once: true });
      const initialized = await candidate.rpc("initialize", initializeParams);
      if (initialized.protocolVersion !== initializeResult.protocolVersion || JSON.stringify(initialized.capabilities) !== JSON.stringify(initializeResult.capabilities)) {
        throw new Error("The new MCP protocol or capabilities require an explicit client reconnect");
      }
      candidate.write({ jsonrpc: "2.0", method: "notifications/initialized" });
      const catalog = await candidate.rpc("tools/list", {});
      if (!Array.isArray(catalog.tools) || !catalog.tools.length || catalog.nextCursor) throw new Error("The candidate tool catalog is incomplete");
      const oldCatalog = await previous.rpc("tools/list", {});
      const catalogChanged = JSON.stringify(catalog) !== JSON.stringify(oldCatalog);
      if (catalogChanged && initializeResult.capabilities?.tools?.listChanged !== true) throw new Error("The replacement tool catalog requires an explicit client reconnect");
      if (sourceRevision(currentRoot()) !== revision) throw new Error("The installation changed before activation");
      if (routingConfiguration() !== routing) throw new Error("The routing configuration changed before activation");
      if (previous.clientPending.size || reverse.size) {
        reason = "A request is still running; its worker is retained";
        retryAt = Date.now() + pollMs;
        await candidate.stop();
        workers.delete(candidate);
        return;
      }
      switching = true;
      quiesced = true;
      const exported = await previous.control("quiesce");
      await candidate.control("restore", exported.state);
      await candidate.control("activate");
      if (stopping) throw new Error("The MCP client disconnected during activation");
      if (previous.closed || failure) throw new Error("Original worker exited during activation");
      if (candidate.closed) throw new Error("The replacement worker exited during activation");
      active = candidate;
      candidate = null;
      initializeCatalog = catalog;
      recordCatalog(catalog.tools, catalogChanged);
      activeSince = Date.now();
      failure = null;
      reloads++;
      reason = null;
      if (catalogChanged) output({ jsonrpc: "2.0", method: "notifications/tools/list_changed" });
      await previous.stop().catch((error) => log(`retired ${entry} worker: ${error.message}`));
      workers.delete(previous);
      log(`activated ${entry} revision ${revision.slice(0, 12)}; client connection retained`);
      schedulePrune();
    } catch (error) {
      reason = `Update deferred: ${error.message}`;
      retryAt = Date.now() + Math.max(pollMs, 5000);
      if (candidate) {
        await candidate.stop().catch((stopError) => log(`rejected ${entry} candidate: ${stopError.message}`));
        workers.delete(candidate);
      }
      if (quiesced && active === previous && !previous.closed) {
        try { await previous.control("resume"); }
        catch (resumeError) { failure = `Previous runtime could not resume: ${resumeError.message}`; }
      }
      log(reason);
    } finally {
      preparing = null;
      switching = false;
      for (const message of queue.splice(0)) dispatch(message);
    }
  };
  const answerEarly = (message) => {
    if (!handshakeCache) return false;
    if (message.method === "initialize" && hasId(message) && !early && !initializeParams) {
      const saved = handshakeCache.read(message.params?.protocolVersion);
      if (!saved) return false;
      initializeParams = message.params;
      early = saved;
      output({ jsonrpc: "2.0", id: message.id, result: saved.initialize });
      return true;
    }
    if (!early) return false;
    if (message.method === "notifications/initialized") return true;
    if (message.method === "ping" && hasId(message)) { output({ jsonrpc: "2.0", id: message.id, result: {} }); return true; }
    if (message.method === "tools/list" && hasId(message) && !message.params?.cursor) {
      connectedTools ??= early.catalog.tools;
      output({ jsonrpc: "2.0", id: message.id, result: early.catalog });
      return true;
    }
    return false;
  };
  const adoptEarlyHandshake = async (worker) => {
    const initialized = await worker.rpc("initialize", initializeParams, INITIAL_HANDSHAKE_TIMEOUT_MS);
    if (initialized.protocolVersion !== early.initialize.protocolVersion || JSON.stringify(initialized.capabilities) !== JSON.stringify(early.initialize.capabilities)) {
      throw new Error("The saved handshake no longer matches the MCP protocol or capabilities of this installation");
    }
    worker.write({ jsonrpc: "2.0", method: "notifications/initialized" });
    const catalog = await worker.rpc("tools/list", {}, INITIAL_HANDSHAKE_TIMEOUT_MS);
    if (!Array.isArray(catalog.tools) || !catalog.tools.length || catalog.nextCursor) throw new Error("The bridge tool catalog is incomplete");
    const catalogChanged = JSON.stringify(catalog) !== JSON.stringify(early.catalog);
    if (catalogChanged && initialized.capabilities?.tools?.listChanged !== true) throw new Error("The saved tool list is out of date and this client cannot be told");
    await worker.control("activate", undefined, INITIAL_HANDSHAKE_TIMEOUT_MS);
    if (stopping || worker.closed) throw new Error("The bridge worker stopped before activation completed");
    initializeResult = initialized;
    if (recoverable) initializeCatalog = catalog;
    recordCatalog(catalog.tools, catalogChanged);
    handshakeSaved = !catalogChanged;
    saveHandshake(catalog);
    return catalogChanged;
  };
  const dispatch = (message) => {
    if (stopping) return;
    if (!message.method && hasId(message)) {
      const pending = reverse.get(idKey(message.id));
      if (pending) { reverse.delete(idKey(message.id)); pending.worker.write({ ...message, id: pending.id }); }
      return;
    }
    if (message.method === "notifications/cancelled") {
      const key = idKey(message.params?.requestId);
      const pending = requests.get(key);
      if (pending) {
        if (pending.worker.clientPending.get(pending.workerId)?.method === "initialize") return;
        pending.worker.write({ ...message, params: { ...message.params, requestId: pending.workerId } });
        pending.worker.clientPending.delete(pending.workerId);
        requests.delete(key);
      } else {
        const index = queue.findIndex((queued) => hasId(queued) && idKey(queued.id) === idKey(message.params?.requestId));
        if (index !== -1) { const [cancelled] = queue.splice(index, 1); output({ jsonrpc: "2.0", id: cancelled.id, error: { code: -32800, message: "Request cancelled before dispatch" } }); }
      }
      return;
    }
    if (failure) { if (hasId(message)) output(errorMessage(message.id, `${failure}${canRecover() && recoveryAttempts < recoveryLimit ? "; bridge worker recovery is pending, this request was not sent" : ""}`, { operation: message.params?.name ?? message.method, deliveryState: "not_sent" })); return; }
    if (!active && answerEarly(message)) return;
    if (switching || !active) {
      const bytes = queue.reduce((size, queued) => size + Buffer.byteLength(JSON.stringify(queued)), 0);
      if (queue.length >= MAX_QUEUE || bytes + Buffer.byteLength(JSON.stringify(message)) > MAX_FRAME_BYTES) { if (hasId(message)) output(errorMessage(message.id, "Reload request queue is full; no operation was dispatched", { code: "MCP_QUEUE_FULL", operation: message.params?.name ?? message.method, deliveryState: "not_sent" })); return; }
      queue.push(message);
      return;
    }
    if (message.method === "initialize") initializeParams = message.params;
    if (hasId(message)) {
      if (requests.has(idKey(message.id))) { output(errorMessage(message.id, "Duplicate active JSON-RPC request ID", { code: "MCP_DUPLICATE_REQUEST", operation: message.params?.name ?? message.method, deliveryState: "unknown" })); return; }
      const id = `client:${++sequence}`;
      active.clientPending.set(id, { id: message.id, method: message.method, tool: message.params?.name });
      requests.set(idKey(message.id), { worker: active, workerId: id });
      active.write({ ...message, id });
    } else active.write(message);
  };
  let pruneTimer = null;
  const schedulePrune = () => {
    if (stopping || pruneTimer) return;
    pruneTimer = setTimeout(() => {
      if (stopping) return;
      void pruneReleaseSnapshots({ cache: snapshotRoot(env), keep: [...workers].map((worker) => worker.release.key) })
        .then((report) => { if (report.removed.length) log(`removed ${report.removed.length} unused runtime snapshot(s)`); })
        .catch((error) => log(`runtime snapshot cleanup failed: ${error.message}`))
        .finally(() => { pruneTimer = null; });
    }, pruneDelayMs);
    pruneTimer.unref();
  };
  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    preparing?.abort();
    clearInterval(timer);
    clearTimeout(pruneTimer);
    await Promise.allSettled([...workers].map((worker) => worker.stop(CLIENT_CLOSE_GRACE_MS)));
    process.stdin.pause();
  };
  let timer;
  readMcpFrames(process.stdin, (message) => {
    if (!message || message.jsonrpc !== "2.0" || (!message.method && !hasId(message))) throw new Error("Invalid client JSON-RPC message");
    dispatch(message);
  }, (error) => { log(error.message); void shutdown(); });
  process.stdin.on("end", () => { void shutdown(); });
  process.stdout.on("error", (error) => {
    if (!outputClosed) log(`MCP client output closed: ${error.message}`);
    outputClosed = true;
    void shutdown();
  });
  for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => { void shutdown(); });
  const preparationStarted = performance.now();
  log(`preparing ${entry} runtime`);
  let initial;
  try { initial = await snapshot(root); }
  catch (error) { if (stopping) return; throw error; }
  finally { preparing = null; }
  log(`prepared ${entry} runtime in ${Math.round(performance.now() - preparationStarted)} ms (${initial.copy})`);
  if (stopping) { initial.lease?.release(); return; }
  observed = initial.revision;
  observedRouting = routingConfiguration();
  const first = spawn(initial, observedRouting);
  let earlyCatalogChanged = false;
  if (early) {
    try { earlyCatalogChanged = await adoptEarlyHandshake(first); }
    catch (error) {
      handshakeCache.forget();
      log(`saved handshake rejected: ${error.message}; reconnect MCP`);
      await shutdown();
      process.exitCode = 1;
      return;
    }
  }
  active = first;
  activeSince = Date.now();
  if (early) {
    ready = true;
    if (earlyCatalogChanged) output({ jsonrpc: "2.0", method: "notifications/tools/list_changed" });
    log(`answered the MCP handshake from the saved copy; worker ready after ${Math.round(performance.now() - preparationStarted)} ms`);
  }
  for (const message of queue.splice(0)) dispatch(message);
  timer = setInterval(() => { check().catch((error) => log(`update check failed: ${error.message}`)); }, pollMs);
  schedulePrune();
  log(`supervising ${entry}; installed updates activate after pending work completes`);
}

if (isMainModule(process.argv[1], import.meta.url)) {
  await runSupervisor(process.argv[2]);
}
