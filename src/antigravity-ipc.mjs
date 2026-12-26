import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { protectCurrentUserPipe } from "./windows-pipe-acl.mjs";
import { releasePrivateSocketLinks, relayFileIdentity, removeRelayFile, staleSocketIdentity } from "./native-relay-files.mjs";
import { bridgeDiagnostic } from "./recipient-preflight.mjs";

const LIMIT = 2 * 1024 * 1024;
export const ANTIGRAVITY_IPC_TIMEOUT_MS = 30000;

async function socketRefused(socketPath) {
  return new Promise((resolve) => {
    const socket = net.createConnection(socketPath);
    let settled = false;
    const done = (refused) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(refused);
    };
    const timer = setTimeout(() => done(false), 1000);
    socket.on("connect", () => done(false));
    socket.on("error", (error) => done(error.code === "ECONNREFUSED"));
  });
}

export function antigravityBridgeDirectory(home = os.homedir()) {
  return path.join(home, ".codex", "antigravity-bridge");
}

export function antigravitySocket(directory = antigravityBridgeDirectory()) {
  const hash = crypto.createHash("sha256").update(path.resolve(directory).toLowerCase()).digest("hex").slice(0, 24);
  return process.platform === "win32" ? `\\\\.\\pipe\\LOCAL\\codex-bridge-antigravity-${hash}` : path.join(directory, "desktop.sock");
}

export function ensureBridgeDirectory(directory) {
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("Bridge directory must be a real directory");
  if (typeof process.getuid === "function" && (stat.uid !== process.getuid() || (stat.mode & 0o077))) throw new Error("Bridge directory must be owned by this user with mode 0700");
  return directory;
}

export function callAntigravityDesktop(request, { directory = antigravityBridgeDirectory(), timeoutMs = ANTIGRAVITY_IPC_TIMEOUT_MS } = {}) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(antigravitySocket(directory));
    let buffer = Buffer.alloc(0);
    let finished = false;
    let dispatched = false;
    const done = (error, result) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      socket.destroy();
      if (error) {
        error.deliveryState ??= dispatched ? "unknown" : "not_sent";
        error.phase ??= dispatched ? "dispatch" : "connect";
        error.diagnostic = bridgeDiagnostic(error, { component: "antigravity-sidecar", operation: request?.operation, requestId: request?.requestId, conversationId: request?.conversationId, readOnly: ["status", "list", "read", "receipt", "list-receipts"].includes(request?.operation) });
        reject(error);
      } else resolve(result);
    };
    const timer = setTimeout(() => done(Object.assign(new Error("Antigravity sidecar did not reply; inspect the original requestId before retrying"), { code: "ANTIGRAVITY_IPC_TIMEOUT" })), timeoutMs);
    socket.on("error", (error) => done(error));
    socket.on("end", () => done(Object.assign(new Error("Antigravity sidecar disconnected before replying"), { code: "ANTIGRAVITY_IPC_DISCONNECTED" })));
    socket.on("connect", () => {
      const frame = JSON.stringify(request) + "\n";
      if (Buffer.byteLength(frame) > LIMIT) return done(Object.assign(new Error("Request exceeds size limit"), { code: "ANTIGRAVITY_REQUEST_TOO_LARGE", phase: "validation" }));
      dispatched = true;
      socket.write(frame);
    });
    socket.on("data", (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (buffer.length > LIMIT) return done(Object.assign(new Error("Sidecar response exceeds size limit"), { code: "ANTIGRAVITY_RESPONSE_TOO_LARGE", phase: "response" }));
      const end = buffer.indexOf(10);
      if (end < 0) return;
      try {
        const response = JSON.parse(buffer.subarray(0, end).toString("utf8"));
        if (response.error) return done(Object.assign(new Error(response.error), { code: response.code, phase: response.phase, deliveryState: response.deliveryState, diagnostic: response.diagnostic, fromSidecar: true }));
        done(null, response.result);
      } catch (error) { done(Object.assign(new Error("Antigravity sidecar returned an invalid response"), { code: "ANTIGRAVITY_RESPONSE_INVALID", phase: "response", cause: error })); }
    });
  });
}

export async function serveAntigravityDesktop(handler, { directory = antigravityBridgeDirectory(), listenRetryMs = 2500, listenRetryStepMs = 75, closeDrainMs = 1000 } = {}) {
  ensureBridgeDirectory(directory);
  const socketPath = antigravitySocket(directory);
  let ready = false;
  const connections = new Set();
  const answering = new Set();
  const server = net.createServer((socket) => {
    if (!ready || connections.size >= 32) return socket.destroy();
    connections.add(socket);
    socket.on("close", () => { connections.delete(socket); answering.delete(socket); });
    socket.on("error", () => {});
    socket.setTimeout(35000, () => socket.destroy());
    let buffer = Buffer.alloc(0);
    let received = false;
    socket.on("data", async (chunk) => {
      if (received) return;
      buffer = Buffer.concat([buffer, chunk]);
      if (buffer.length > LIMIT) return socket.destroy();
      const end = buffer.indexOf(10);
      if (end < 0) return;
      received = true;
      answering.add(socket);
      let request;
      try {
        try { request = JSON.parse(buffer.subarray(0, end).toString("utf8")); }
        catch { throw Object.assign(new Error("Invalid Antigravity sidecar request"), { code: "ANTIGRAVITY_REQUEST_INVALID", phase: "validation", deliveryState: "not_sent" }); }
        const result = await handler(request);
        const frame = JSON.stringify({ result }) + "\n";
        if (Buffer.byteLength(frame) > LIMIT) throw Object.assign(new Error("Sidecar response exceeds size limit"), { code: "ANTIGRAVITY_RESPONSE_TOO_LARGE", phase: "response" });
        socket.end(frame);
      } catch (error) {
        const diagnostic = bridgeDiagnostic(error, { component: "antigravity-sidecar", operation: request?.operation, requestId: request?.requestId, conversationId: request?.conversationId, readOnly: ["status", "list", "read", "receipt", "list-receipts"].includes(request?.operation), deliveryState: error.deliveryState ?? "unknown" });
        socket.end(JSON.stringify({ error: diagnostic.reason, code: diagnostic.code, phase: diagnostic.phase, deliveryState: diagnostic.deliveryState, diagnostic }) + "\n");
      }
    });
  });
  const privatePath = process.platform === "win32" ? socketPath : path.join(directory, `.${crypto.randomBytes(6).toString("hex")}.sock`);
  let identity;
  const retryBudget = process.platform === "win32" && Number.isFinite(listenRetryMs) && listenRetryMs > 0 ? listenRetryMs : 0;
  const deadline = Date.now() + retryBudget;
  let stepMs = Number.isFinite(listenRetryStepMs) && listenRetryStepMs > 0 ? Math.max(10, listenRetryStepMs) : 75;
  while (true) {
    try {
      await new Promise((resolve, reject) => {
        const onError = (error) => { server.off("listening", onListening); reject(error); };
        const onListening = () => { server.off("error", onError); resolve(); };
        server.once("error", onError);
        server.once("listening", onListening);
        server.listen(privatePath);
      });
      break;
    } catch (error) {
      if (process.platform !== "win32" || error?.code !== "EADDRINUSE" || Date.now() >= deadline) throw error;
      await delay(Math.min(stepMs, Math.max(10, deadline - Date.now())));
      stepMs = Math.min(300, stepMs * 2);
    }
  }
  try {
    if (process.platform === "win32") await protectCurrentUserPipe(socketPath);
    else {
      fs.chmodSync(privatePath, 0o600);
      try { fs.linkSync(privatePath, socketPath); }
      catch (error) {
        if (error.code !== "EEXIST") throw error;
        const existing = staleSocketIdentity(socketPath);
        if (existing !== null) {
          if (!await socketRefused(socketPath)) throw new Error("Another Antigravity sidecar owns the socket");
          releasePrivateSocketLinks(socketPath, existing);
          removeRelayFile(socketPath, { expected: existing });
        }
        fs.linkSync(privatePath, socketPath);
      }
      fs.unlinkSync(privatePath);
      identity = relayFileIdentity(socketPath, "socket");
    }
    ready = true;
  } catch (error) { server.close(); throw error; }
  return { server, close: () => new Promise((resolve) => {
    ready = false;
    for (const socket of connections) if (!answering.has(socket)) socket.destroy();
    const drain = setTimeout(() => { for (const socket of connections) socket.destroy(); }, closeDrainMs);
    if (identity) removeRelayFile(socketPath, { expected: identity });
    server.close(() => { clearTimeout(drain); resolve(); });
  }) };
}
