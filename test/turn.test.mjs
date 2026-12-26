import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { describe, it } from "node:test";

import { runTurn } from "../src/turn.mjs";

const turnModule = new URL("../src/turn.mjs", import.meta.url).href;

/**
 * runTurn only needs three things from the app-server client, so the tests
 * drive it with a stub rather than a socket: it keeps the turn state machine
 * (buffering, terminal statuses, timeout, disconnect, cleanup) testable without
 * a Codex install or a network.
 */
function stubClient({ onRequest } = {}) {
  const threadListeners = new Map();
  const disconnectListeners = new Set();
  let itemSequence = 0;

  return {
    threadListeners,
    disconnectListeners,
    subscribe(threadId, listener) {
      if (!threadListeners.has(threadId)) threadListeners.set(threadId, new Set());
      threadListeners.get(threadId).add(listener);
      return () => {
        const set = threadListeners.get(threadId);
        set.delete(listener);
        if (!set.size) threadListeners.delete(threadId);
      };
    },
    subscribeDisconnect(listener) {
      disconnectListeners.add(listener);
      return () => disconnectListeners.delete(listener);
    },
    async request(method, params) {
      if (onRequest) return onRequest(method, params);
      return { turn: { id: "turn-1" } };
    },
    emit(threadId, method, params) {
      if (method === "item/completed" && params?.item && !params.item.id) params = { ...params, item: { ...params.item, id: `item-${++itemSequence}` } };
      for (const listener of [...(threadListeners.get(threadId) ?? [])]) listener({ method, params });
    },
    drop() {
      for (const listener of [...disconnectListeners]) listener();
    },
  };
}

const completed = (threadId, status = "completed") => ({
  method: "turn/completed",
  params: { turn: { id: "turn-1", status, durationMs: 1234 } },
  threadId,
});

describe("runTurn", () => {
  it("returns the agent text and an activity trail", async () => {
    const client = stubClient();
    const turn = runTurn(client, { threadId: "t1", input: [{ type: "text", text: "hi" }] });

    await new Promise((r) => globalThis.setImmediate(r));
    client.emit("t1", "item/completed", {
      threadId: "t1",
      turnId: "turn-1",
      item: { type: "commandExecution", command: ["ls", "-la"], exitCode: 0 },
    });
    client.emit("t1", "item/completed", {
      threadId: "t1",
      turnId: "turn-1",
      item: { type: "fileChange", changes: [{ path: "src/index.mjs" }] },
    });
    client.emit("t1", "item/completed", {
      threadId: "t1",
      turnId: "turn-1",
      item: { type: "agentMessage", text: "done" },
    });
    client.emit("t1", "turn/completed", completed("t1").params);

    const result = await turn;
    assert.equal(result.status, "completed");
    assert.equal(result.turnId, "turn-1");
    assert.equal(result.text, "done");
    assert.equal(result.durationMs, 1234);
    assert.deepEqual(
      result.activity.map((a) => a.kind),
      ["command", "fileChange"],
    );
    assert.deepEqual(result.activity[1].files, ["src/index.mjs"]);
  });

  /**
   * Notifications can land before `turn/start` returns the turn id. They are
   * buffered until the id is known, and dropping that buffer loses the first
   * commands of every turn.
   */
  it("replays exact-turn notifications that arrive before turn/start acknowledges", async () => {
    let release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    const client = stubClient({
      onRequest: async () => {
        await gate;
        return { turn: { id: "turn-1" } };
      },
    });

    const turn = runTurn(client, { threadId: "t1", input: [] });
    await new Promise((r) => globalThis.setImmediate(r));
    client.emit("t1", "item/completed", {
      threadId: "t1",
      turnId: "turn-1",
      item: { id: "early-item", type: "agentMessage", text: "early" },
    });
    release();
    await new Promise((r) => globalThis.setImmediate(r));
    client.emit("t1", "turn/completed", completed("t1").params);

    const result = await turn;
    assert.equal(result.text, "early");
  });

  it("ignores notifications belonging to another turn", async () => {
    const client = stubClient();
    const turn = runTurn(client, { threadId: "t1", input: [] });
    await new Promise((r) => globalThis.setImmediate(r));

    client.emit("t1", "item/completed", {
      threadId: "t1",
      turnId: "turn-other",
      item: { type: "agentMessage", text: "not mine" },
    });
    client.emit("t1", "item/completed", {
      threadId: "t1",
      turnId: "turn-1",
      item: { type: "agentMessage", text: "mine" },
    });
    client.emit("t1", "turn/completed", completed("t1").params);

    const result = await turn;
    assert.equal(result.text, "mine");
  });

  it("ignores late events from the previous turn and events carrying another thread id", async () => {
    const client = stubClient();
    const turn = runTurn(client, { threadId: "t1", input: [] });
    await new Promise((r) => globalThis.setImmediate(r));
    client.emit("t1", "item/completed", { threadId: "t1", turnId: "turn-old", item: { id: "old", type: "agentMessage", text: "old" } });
    client.emit("t1", "item/completed", { threadId: "t2", turnId: "turn-1", item: { id: "other", type: "agentMessage", text: "other thread" } });
    client.emit("t1", "item/completed", { threadId: "t1", turnId: "turn-1", item: { id: "mine", type: "agentMessage", text: "current" } });
    client.emit("t1", "turn/completed", completed("t1").params);
    const result = await turn;
    assert.equal(result.text, "current");
    assert.deepEqual(result.assistantItems, [{ id: "mine", text: "current" }]);
  });

  it("requires an exact turn id on item notifications after turn/start", async () => {
    const client = stubClient();
    const turn = runTurn(client, { threadId: "t1", input: [] });
    await new Promise((r) => globalThis.setImmediate(r));
    client.emit("t1", "item/completed", { threadId: "t1", item: { id: "unbound", type: "agentMessage", text: "must not bind" } });
    client.emit("t1", "turn/completed", completed("t1").params);
    const result = await turn;
    assert.equal(result.text, "");
    assert.deepEqual(result.assistantItems, []);
  });

  it("ignores terminal notifications without an exact turn binding before and after acknowledgement", async () => {
    const client = stubClient();
    const result = runTurn(client, { threadId: "t1", input: [], timeoutMs: 1000 });
    const unbound = { status: "completed", items: [{ id: "foreign", type: "agentMessage", text: "foreign" }] };
    client.emit("t1", "turn/completed", { threadId: "t1", turn: unbound });
    await new Promise(resolve => setImmediate(resolve));
    client.emit("t1", "turn/completed", { threadId: "t1", turn: { ...unbound, id: "" } });
    client.emit("t1", "turn/completed", { threadId: "t1", turnId: "other", turn: { ...unbound, id: "turn-1" } });
    client.emit("t1", "turn/completed", { threadId: "t1", turnId: "turn-1", turn: { status: "completed", items: [{ id: "own", type: "agentMessage", text: "own" }] } });
    assert.equal((await result).text, "own");
  });

  it("deduplicates identical item notifications and fails conflicting duplicates", async () => {
    for (const conflicting of [false, true]) {
      const client = stubClient();
      const turn = runTurn(client, { threadId: "t1", input: [] });
      await new Promise((r) => globalThis.setImmediate(r));
      client.emit("t1", "item/completed", { threadId: "t1", turnId: "turn-1", item: { id: "same", type: "agentMessage", text: "once" } });
      client.emit("t1", "item/completed", { threadId: "t1", turnId: "turn-1", item: { id: "same", type: "agentMessage", text: conflicting ? "changed" : "once" } });
      if (!conflicting) client.emit("t1", "turn/completed", completed("t1").params);
      const result = await turn;
      assert.equal(result.status, conflicting ? "failed" : "completed");
      assert.equal(result.text, conflicting ? "" : "once");
    }
  });

  it("does not let an empty following turn inherit the previous reply", async () => {
    const client = stubClient();
    const first = runTurn(client, { threadId: "t1", input: [] });
    await new Promise((r) => globalThis.setImmediate(r));
    client.emit("t1", "item/completed", { threadId: "t1", turnId: "turn-1", item: { id: "first", type: "agentMessage", text: "first reply" } });
    client.emit("t1", "turn/completed", completed("t1").params);
    assert.equal((await first).text, "first reply");
    const second = runTurn(client, { threadId: "t1", input: [] });
    await new Promise((r) => globalThis.setImmediate(r));
    client.emit("t1", "turn/completed", completed("t1").params);
    assert.equal((await second).text, "");
  });

  it("reports a timeout without cancelling the turn", async () => {
    const client = stubClient();
    const startedAt = Date.now();
    const result = await runTurn(client, { threadId: "t1", input: [], timeoutMs: 120 });
    assert.equal(result.status, "timeout");
    assert.equal(result.turnId, "turn-1", "the turn id must survive so the caller can read or interrupt it");
    assert.ok(Date.now() - startedAt >= 100);
    client.emit("t1", "item/completed", { threadId: "t1", turnId: "turn-1", item: { id: "late", type: "agentMessage", text: "late reply" } });
    client.emit("t1", "turn/completed", completed("t1").params);
    assert.equal(result.text, "");
    assert.equal(client.threadListeners.size, 0, "late completion after timeout must have no pending consumer");
  });

  it("returns on deadline even when turn/start never acknowledges", async () => {
    const client = stubClient({ onRequest: () => new Promise(() => {}) });
    const result = await runTurn(client, { threadId: "t1", input: [], timeoutMs: 30 });
    assert.equal(result.status, "timeout");
    assert.equal(result.turnId, null);
    assert.equal(client.threadListeners.size, 0);
    assert.equal(client.disconnectListeners.size, 0);
  });

  it("returns promptly on disconnect while turn/start is still pending", async () => {
    let rejectStart;
    const client = stubClient({ onRequest: () => new Promise((_, reject) => { rejectStart = reject; }) });
    const turn = runTurn(client, { threadId: "t1", input: [], timeoutMs: 10000 });
    client.drop();
    assert.equal((await turn).status, "disconnected");
    rejectStart(new Error("late connection error"));
    await new Promise((resolve) => globalThis.setImmediate(resolve));
    assert.equal(client.threadListeners.size, 0);
  });

  it("stops waiting if the thread closes before turn/start acknowledges", async () => {
    const client = stubClient({ onRequest: () => new Promise(() => {}) });
    const turn = runTurn(client, { threadId: "t1", input: [], timeoutMs: 10000 });
    client.emit("t1", "thread/closed", { threadId: "t1" });
    assert.equal((await turn).status, "disconnected");
    assert.equal(client.threadListeners.size, 0);
  });

  it("rejects malformed turn/start responses instead of waiting for an unknown turn", async () => {
    const client = stubClient({ onRequest: () => ({ turn: {} }) });
    await assert.rejects(runTurn(client, { threadId: "t1", input: [] }), /did not return a turn id/);
    assert.equal(client.threadListeners.size, 0);
    assert.equal(client.disconnectListeners.size, 0);
  });

  it("consumes exact assistant items from an already terminal turn/start response", async () => {
    const client = stubClient({ onRequest: () => ({ turn: { id: "turn-1", status: "completed", items: [{ id: "terminal-item", type: "agentMessage", text: " terminal reply\r\n" }] } }) });
    const result = await runTurn(client, { threadId: "t1", input: [] });
    assert.equal(result.status, "completed");
    assert.equal(result.turnId, "turn-1");
    assert.equal(result.text, " terminal reply\r\n");
    assert.deepEqual(result.assistantItems, [{ id: "terminal-item", text: " terminal reply\r\n" }]);
    assert.equal(result.responseStatus, "completed");
  });

  it("consumes and deduplicates exact assistant items carried by turn/completed", async () => {
    const client = stubClient();
    const turn = runTurn(client, { threadId: "t1", input: [] });
    await new Promise((r) => globalThis.setImmediate(r));
    client.emit("t1", "item/completed", { threadId: "t1", turnId: "turn-1", item: { id: "final-item", type: "agentMessage", text: "final" } });
    client.emit("t1", "turn/completed", { threadId: "t1", turnId: "turn-1", turn: { id: "turn-1", status: "completed", items: [{ id: "final-item", type: "agentMessage", text: "final" }] } });
    const result = await turn;
    assert.equal(result.text, "final");
    assert.deepEqual(result.assistantItems, [{ id: "final-item", text: "final" }]);
  });

  it("preserves the authorized thread and input when turn overrides are supplied", async () => {
    let received;
    const client = stubClient({ onRequest: (_, params) => {
      received = params;
      return { turn: { id: "turn-1", status: "completed" } };
    } });
    const input = [{ type: "text", text: "authorized" }];
    await runTurn(client, { threadId: "t1", input, turnOverrides: { threadId: "other", input: [], model: "test" } });
    assert.equal(received.threadId, "t1");
    assert.deepEqual(received.input, input);
    assert.equal(received.model, "test");
  });

  it("ends promptly when the connection drops mid-turn", async () => {
    const client = stubClient();
    const startedAt = Date.now();
    const turn = runTurn(client, { threadId: "t1", input: [], timeoutMs: 20000 });
    await new Promise((r) => globalThis.setImmediate(r));
    client.drop();

    const result = await turn;
    assert.equal(result.status, "disconnected");
    assert.ok(Date.now() - startedAt < 2000, "a dropped socket must not wait out the turn timeout");
  });

  it("fails the turn on a non-retryable error", async () => {
    const client = stubClient();
    const turn = runTurn(client, { threadId: "t1", input: [] });
    await new Promise((r) => globalThis.setImmediate(r));
    client.emit("t1", "error", { threadId: "t1", error: { message: "sandbox denied" }, willRetry: false });

    const result = await turn;
    assert.equal(result.status, "failed");
    assert.deepEqual(result.errors, [{ message: "sandbox denied" }]);
  });

  it("keeps waiting through a retryable error", async () => {
    const client = stubClient();
    const turn = runTurn(client, { threadId: "t1", input: [] });
    await new Promise((r) => globalThis.setImmediate(r));
    client.emit("t1", "error", { threadId: "t1", error: { message: "rate limited" }, willRetry: true });
    client.emit("t1", "item/completed", {
      threadId: "t1",
      turnId: "turn-1",
      item: { type: "agentMessage", text: "recovered" },
    });
    client.emit("t1", "turn/completed", completed("t1").params);

    const result = await turn;
    assert.equal(result.status, "completed");
    assert.equal(result.text, "recovered");
    assert.equal(result.errors.length, 1);
  });

  it("releases its listeners however the turn ends", async () => {
    const client = stubClient();
    for (const finish of ["completed", "interrupted", "failed"]) {
      const turn = runTurn(client, { threadId: "t1", input: [] });
      await new Promise((r) => globalThis.setImmediate(r));
      client.emit("t1", "turn/completed", { turn: { id: "turn-1", status: finish } });
      const result = await turn;
      assert.equal(result.status, finish);
      assert.equal(client.threadListeners.size, 0, `listener leaked after a ${finish} turn`);
      assert.equal(client.disconnectListeners.size, 0, `disconnect listener leaked after a ${finish} turn`);
    }
  });

  it("propagates a failure to start the turn", async () => {
    const client = stubClient({
      onRequest: () => {
        throw new Error("thread 01a0 already has an active writer");
      },
    });
    await assert.rejects(() => runTurn(client, { threadId: "t1", input: [] }), /active writer/);
    assert.equal(client.threadListeners.size, 0, "a failed start must not leak listeners");
  });

  /**
   * A rejected `turn/start` used to also reject the internal completion promise,
   * which nothing awaits on that path - an unhandled rejection, and therefore
   * process exit under Node's default. The tool handler returned a tidy error
   * to a client whose server had already died. Sending into a thread the Codex
   * desktop app holds open is the everyday way to hit it, so this runs in a
   * real child process: an in-process assertion cannot observe the exit.
   */
  it("does not take the process down when turn/start fails", async () => {
    const script = `
      import { runTurn } from ${JSON.stringify(turnModule)};
      const client = {
        subscribe: () => () => {},
        subscribeDisconnect: () => () => {},
        request: async () => { throw new Error("thread 01a0 already has an active writer"); },
      };
      try { await runTurn(client, { threadId: "t1", input: [] }); } catch {}
      await new Promise((r) => setTimeout(r, 200));
      process.stdout.write("survived");
    `;
    const child = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8", timeout: 10000 });
    assert.equal(child.status, 0, `the bridge process died: ${child.stderr}`);
    assert.equal(child.stdout, "survived");
  });
});
