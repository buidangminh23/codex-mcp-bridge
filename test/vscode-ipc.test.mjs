import assert from "node:assert/strict";
import { test } from "node:test";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { VSCodeIpc } from "../src/vscode-ipc.mjs";

async function fixture(t, handler, timeoutMs = 100) {
  const socketPath = process.platform === "win32" ? `\\\\.\\pipe\\vscode-bridge-test-${randomUUID()}` : path.join(os.tmpdir(), `vsc-${randomUUID()}.sock`);
  const sockets = new Set();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    let buffer = Buffer.alloc(0);
    socket.on("data", (data) => {
      buffer = Buffer.concat([buffer, data]);
      while (buffer.length >= 4 && buffer.length >= buffer.readUInt32LE(0) + 4) {
        const length = buffer.readUInt32LE(0);
        const request = JSON.parse(buffer.subarray(4, length + 4));
        buffer = buffer.subarray(length + 4);
        const response = handler(request);
        if (!response) continue;
        const body = Buffer.from(JSON.stringify({ type: "response", requestId: request.requestId, resultType: "success", method: request.method, handledByClientId: "owner", ...response }));
        const header = Buffer.alloc(4);
        header.writeUInt32LE(body.length);
        const frame = Buffer.concat([header, body]);
        socket.write(frame.subarray(0, 2));
        socket.write(frame.subarray(2));
      }
    });
  });
  await new Promise((resolve) => server.listen(socketPath, resolve));
  t.after(() => { for (const socket of sockets) socket.destroy(); server.close(); });
  const ipc = await new VSCodeIpc({ socketPath, timeoutMs }).connect();
  t.after(() => ipc.close());
  return ipc;
}

test("targets the existing owner and sends no permission overrides", async (t) => {
  const requests = [];
  const ipc = await fixture(t, (request) => {
    requests.push(request);
    if (request.method === "initialize") return { result: { clientId: "bridge" } };
    if (request.method === "thread-owner-discovery") return { result: {} };
    return { result: { result: { turn: { id: "turn" } } } };
  });
  let checked = false;
  assert.equal((await ipc.send("task", "hello", { beforeSend: () => { checked = true; } })).turnId, "turn");
  assert.equal(checked, true);
  assert.equal(requests[2].targetClientId, "owner");
  assert.deepEqual(requests[2].params.turnStart, { request: { threadId: "task", input: [{ type: "text", text: "hello", text_elements: [] }] }, context: { inheritThreadSettings: true } });
});

test("refuses changed recipient evidence without submitting", async (t) => {
  const requests = [];
  const ipc = await fixture(t, (request) => {
    requests.push(request);
    return { result: request.method === "initialize" ? { clientId: "bridge" } : {} };
  });
  await assert.rejects(ipc.send("task", "hello", { beforeSend: () => { throw new Error("changed"); } }), /changed/);
  assert.equal(requests.length, 2);
});

test("an IPC disconnect during recipient checks is a definite refusal before submission", async t => {
  const methods = [];
  const ipc = await fixture(t, request => {
    methods.push(request.method);
    return { result: request.method === "initialize" ? { clientId: "bridge" } : {} };
  });
  await assert.rejects(ipc.send("task", "hello", { beforeSend: () => ipc.close() }), { rejected: true });
  assert.deepEqual(methods, ["initialize", "thread-owner-discovery"]);
  assert.equal(ipc.pending.size, 0);
});

test("a fresh connection ignores the prior socket and cannot inherit its authorization to send", async t => {
  const requests = [];
  const ipc = await fixture(t, request => {
    requests.push(request);
    return { result: request.method === "initialize" ? { clientId: randomUUID() } : {} };
  }, 1500);
  const previous = ipc.socket;
  await assert.rejects(ipc.send("task", "hello", { beforeSend: async () => {
    ipc.close();
    await ipc.connect();
  } }), { rejected: true });
  previous.emit("close");
  assert.equal(await ipc.owner("task"), "owner");
  assert.deepEqual(requests.map(r => r.method), ["initialize", "thread-owner-discovery", "initialize", "thread-owner-discovery"]);
  assert.equal(requests[2].sourceClientId, "initializing-client");
});

test("a large split IPC response does not copy all earlier payload bytes for every packet", async t => {
  const payload = "ế🌐".repeat(250000);
  const ipc = await fixture(t, request => ({ result: request.method === "initialize" ? { clientId: "bridge" } : { payload } }), 3000);
  const concat = t.mock.method(Buffer, "concat");
  const response = await ipc.request("read", {});
  assert.equal(response.result.payload, payload);
  const copied = concat.mock.calls.reduce((sum, call) => sum + call.result.length, 0);
  assert.ok(copied < 4 * Buffer.byteLength(payload));
});

test("a mismatched IPC receipt never releases an uncertain submission or confirms a blank turn", async t => {
  let result;
  const ipc = await fixture(t, request => request.method === "thread-follower-start-turn" ? result
    : { result: request.method === "initialize" ? { clientId: "bridge" } : {} });
  result = { handledByClientId: "other", resultType: "error", error: "thread is not loaded" };
  await assert.rejects(ipc.send("task", "hello"), error => !error.rejected && /owner changed/.test(error.message));
  result = { method: "different", result: { result: { turn: { id: "another" } } } };
  await assert.rejects(ipc.send("task", "hello"), /method/);
  result = { result: { result: { turn: { id: "  " } } } };
  await assert.rejects(ipc.send("task", "hello"), /turn ID/);
  assert.equal(ipc.pending.size, 0);
});

test("reconnecting before the old close event rejects its in-flight call only", async t => {
  const ipc = await fixture(t, request => request.method === "wait" ? null
    : { result: request.method === "initialize" ? { clientId: "bridge" } : {} }, 1500);
  const pending = assert.rejects(ipc.request("wait", {}), /IPC .*closed/);
  ipc.socket.destroy();
  await ipc.connect();
  assert.equal(ipc.pending.size, 0);
  await pending;
  assert.equal(await ipc.owner("task"), "owner");
});

test("does not retry a submission after timeout", async (t) => {
  let submissions = 0;
  const ipc = await fixture(t, (request) => {
    if (request.method === "thread-follower-start-turn") { submissions++; return null; }
    return { result: request.method === "initialize" ? { clientId: "bridge" } : {} };
  });
  await assert.rejects(ipc.send("task", "hello"), /timed out/);
  assert.equal(submissions, 1);
});

test("a refused turn is distinguished from an unknown outcome", async (t) => {
  let error = "thread is not loaded";
  const ipc = await fixture(t, (request) => request.method === "thread-follower-start-turn" ? { resultType: "error", error }
    : { result: request.method === "initialize" ? { clientId: "bridge" } : {} });
  await assert.rejects(ipc.send("task", "hello"), { rejected: true });
  error = "request timed out";
  await assert.rejects(ipc.send("task", "hello"), { rejected: false });
});
