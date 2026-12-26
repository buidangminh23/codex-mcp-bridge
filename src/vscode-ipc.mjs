import net from "node:net";
import { randomUUID } from "node:crypto";
import { LengthPrefixedBuffer } from "./ipc-frames.mjs";

export class VSCodeIpc {
  constructor({ socketPath = "\\\\.\\pipe\\codex-ipc", timeoutMs = 10000 } = {}) {
    this.socketPath = socketPath;
    this.timeoutMs = timeoutMs;
    this.pending = new Map();
  }

  async connect() {
    if (this.socket && !this.socket.destroyed) {
      if (this.clientId) return this;
      throw new Error("IPC initialization already in progress");
    }
    if (this.pending.size) this.close(new Error("IPC connection closed before reconnect"));
    const socket = net.createConnection(this.socketPath);
    const frames = new LengthPrefixedBuffer(16 * 1024 * 1024);
    this.socket = socket;
    this.clientId = undefined;
    const fail = error => {
      if (this.socket === socket) this.close(error);
    };
    socket.on("data", (data) => {
      if (this.socket !== socket || socket.destroyed) return;
      try {
        let offset = 0;
        while (offset < data.length) {
          const incoming = frames.read(data, offset);
          if (!incoming) return;
          offset = incoming.next;
          const frame = JSON.parse(incoming.body.toString("utf8"));
          if (frame.type !== "response") continue;
          const pending = this.pending.get(frame.requestId);
          if (!pending) continue;
          this.pending.delete(frame.requestId);
          clearTimeout(pending.timer);
          const checkOwner = frame.resultType === "success" || frame.handledByClientId !== undefined;
          if (frame.method !== undefined && frame.method !== pending.method) pending.reject(new Error("IPC response method changed"));
          else if (pending.target && checkOwner && frame.handledByClientId !== pending.target) pending.reject(new Error("IPC owner changed"));
          else if (frame.resultType !== "success") {
            const reason = String(frame.error ?? "request failed");
            pending.reject(Object.assign(new Error(`IPC ${pending.method}: ${reason}`), { rejected: typeof frame.error === "string" && !/time[d-]?\s?-?out|disconnect|closed/i.test(reason) }));
          } else pending.resolve(frame);
        }
      } catch (error) { fail(error); }
    });
    socket.on("error", fail);
    socket.on("close", () => fail(new Error("IPC connection closed")));
    try {
      const response = await this.request("initialize", { clientType: "codex-mcp-bridge" }, 0);
      if (socket !== this.socket || socket.destroyed) throw new Error("IPC connection closed during initialization");
      if (typeof response.result?.clientId !== "string" || !response.result.clientId.trim()) throw new Error("IPC initialization omitted client identity");
      this.clientId = response.result.clientId;
      return this;
    } catch (error) {
      fail(error);
      throw error;
    }
  }

  request(method, params, version = 1, target) {
    return new Promise((resolve, reject) => {
      const socket = this.socket;
      if (!socket?.writable || socket.destroyed) throw Object.assign(new Error("IPC connection closed before dispatch"), { rejected: true });
      const requestId = randomUUID();
      const body = Buffer.from(JSON.stringify({ type: "request", requestId, sourceClientId: this.clientId ?? "initializing-client", version, method, params, ...(target ? { targetClientId: target } : {}) }));
      const header = Buffer.alloc(4);
      header.writeUInt32LE(body.length);
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        reject(new Error(`IPC ${method} timed out; inspect the original task before retrying a send`));
      }, this.timeoutMs);
      this.pending.set(requestId, { resolve, reject, timer, method, target });
      try { socket.write(Buffer.concat([header, body])); }
      catch (error) {
        clearTimeout(timer);
        this.pending.delete(requestId);
        reject(error);
      }
    });
  }

  async owner(threadId) {
    const response = await this.request("thread-owner-discovery", { hostId: "local", conversationId: threadId });
    if (typeof response.handledByClientId !== "string" || !response.handledByClientId.trim()) throw new Error("No live owner for this task");
    return response.handledByClientId;
  }

  async send(threadId, message, { beforeSend } = {}) {
    const socket = this.socket;
    const owner = await this.owner(threadId);
    await beforeSend?.();
    if (socket !== this.socket) throw Object.assign(new Error("IPC connection changed before submission"), { rejected: true });
    const response = await this.request("thread-follower-start-turn", {
      conversationId: threadId,
      turnStart: { request: { threadId, input: [{ type: "text", text: message, text_elements: [] }] }, context: { inheritThreadSettings: true } },
    }, 2, owner);
    const turnId = response.result?.result?.turn?.id;
    if (typeof turnId !== "string" || !turnId.trim()) throw new Error("Submission was acknowledged without a turn ID; inspect the original task before retrying");
    return { threadId, turnId, owner, status: "submitted" };
  }

  close(error = new Error("IPC client closed")) {
    this.socket?.destroy();
    for (const entry of this.pending.values()) { clearTimeout(entry.timer); entry.reject(error); }
    this.pending.clear();
  }
}
