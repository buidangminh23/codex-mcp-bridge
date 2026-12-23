import assert from "node:assert/strict";
import net from "node:net";
import { describe, it } from "node:test";

import { CodexAppServerClient, listeningPids, parseListeningPids, writerLockWarning } from "../src/app-server-client.mjs";
import { runTurn } from "../src/turn.mjs";
import { startFakeAppServer } from "./helpers/fake-app-server.mjs";

const sleep = (ms) => new Promise((r) => globalThis.setTimeout(r, ms));

function respondToEverything(msg, { respond, notify }) {
  if (msg.method === "thread/resume") return respond({ thread: { id: msg.params?.threadId } });
  if (msg.method === "ping") return respond({ pong: true });
  if (msg.method === "turn/start") {
    respond({ turn: { id: "turn-1" } });
    globalThis.setTimeout(() => notify("item/started", { threadId: msg.params.threadId, turnId: "turn-1" }), 20);
    return;
  }
  respond({});
}

/**
 * The app-server does not survive a reboot or a sleep, so the first call after
 * one has to rebuild the connection. Everything here is a regression test for
 * "the bridge errors or hangs on the first call after the machine wakes up".
 */
describe("recovery from a dropped app-server connection", () => {
  it("parses the Windows listener pid for the configured app-server port", () => {
    const output = [
      "  TCP    127.0.0.1:8791    0.0.0.0:0    LISTENING    89140",
      "  TCP    127.0.0.1:4321    0.0.0.0:0    LISTENING    12345",
      "  TCP    [::]:8791        [::]:0       LISTENING    89140",
    ].join("\r\n");
    assert.deepEqual(parseListeningPids(output, "8791"), [89140]);
  });

  it("finds the listener on Windows in another language and skips connected sockets", () => {
    for (const state of ["ABH\u00d6REN", "\u00c0 L'\u00c9COUTE", "ESCUCHANDO"]) {
      const output = [
        `  TCP    127.0.0.1:8791    0.0.0.0:0    ${state}    4242`,
        "  TCP    127.0.0.1:8791    127.0.0.1:50812    HERGESTELLT    4343",
      ].join("\r\n");
      assert.deepEqual(parseListeningPids(output, "8791"), [4242], state);
    }
  });

  it("reconnects on the next call after the server drops the socket", async () => {
    const server = await startFakeAppServer({ onRequest: respondToEverything });
    const client = new CodexAppServerClient({ url: server.url, autoStart: false, log: () => {} });
    try {
      await client.connect();
      assert.equal(server.connections, 1);

      await client.ensureThreadAttached("thread-a");
      assert.ok(client.attachedThreads.has("thread-a"));

      server.dropConnection();
      await sleep(150);

      const result = await client.call("ping", {});
      assert.deepEqual(result, { pong: true });
      assert.ok(server.connections > 1, "the call should have opened a fresh connection");
      assert.equal(client.pending.size, 0, "pending requests leaked across the reconnect");
    } finally {
      client.ws?.close();
      await server.close();
    }
  });

  /**
   * A turn waits on `turn/completed`, which can only arrive over a live socket.
   * Without an explicit disconnect signal the caller blocks until its own
   * timeout expires - four minutes by default.
   */
  it("ends an interrupted turn immediately instead of waiting out the timeout", async () => {
    const server = await startFakeAppServer({ onRequest: respondToEverything });
    const client = new CodexAppServerClient({ url: server.url, autoStart: false, log: () => {} });
    try {
      await client.connect();
      const startedAt = Date.now();
      const turn = runTurn(client, {
        threadId: "thread-b",
        input: [{ type: "text", text: "hello" }],
        timeoutMs: 20000,
      }).catch((err) => ({ status: "threw", error: err.message }));

      await sleep(300);
      server.dropConnection();

      const outcome = await turn;
      const elapsed = Date.now() - startedAt;
      assert.equal(outcome.status, "disconnected", "the turn must report the disconnect, not a clean finish");
      assert.ok(elapsed < 5000, `turn took ${elapsed}ms of its 20000ms budget to notice the drop`);
      assert.equal(client.threadListeners.size, 0, "thread listeners were not released");
    } finally {
      client.ws?.close();
      await server.close();
    }
  });

  it("retries a refused first handshake instead of failing the call", async () => {
    const server = await startFakeAppServer({ failFirstUpgrades: 1, onRequest: respondToEverything });
    const client = new CodexAppServerClient({ url: server.url, autoStart: false, log: () => {} });
    try {
      await client.connect();
      assert.equal(server.refused, 1, "the first handshake should have been refused");
      assert.equal(server.connections, 1, "the retry should have connected");
    } finally {
      client.ws?.close();
      await server.close();
    }
  });

  /**
   * The app-server takes the per-thread writer lock when it loads a thread, so
   * the desktop app refuses to write to it and says only that the thread is
   * open somewhere else. The bridge knows exactly which threads it is holding,
   * so it can say so at the moment it opens one.
   */
  it("knows which threads it is holding the writer lock on", async () => {
    const server = await startFakeAppServer({ onRequest: respondToEverything });
    const client = new CodexAppServerClient({ url: server.url, autoStart: false, log: () => {} });
    try {
      assert.equal(client.holdsThread("thread-a"), false, "nothing is held before anything is attached");

      await client.ensureThreadAttached("thread-a");
      assert.equal(client.holdsThread("thread-a"), true);
      assert.equal(client.holdsThread("thread-b"), false);

      client.markAttached("thread-b", { cwd: "/anywhere" });
      assert.equal(client.holdsThread("thread-b"), true, "a thread the bridge created is held too");

      server.dropConnection();
      await sleep(150);
      assert.equal(
        client.holdsThread("thread-a"),
        false,
        "a dropped app-server released the lock with it, so the bridge must stop claiming it",
      );
    } finally {
      client.ws?.close();
      await server.close();
    }
  });

  it("names the thread and the way out in the warning", () => {
    const warning = writerLockWarning("01a0-beef");
    assert.match(warning, /01a0-beef/);
    assert.match(warning, /stop_codex_app_server/);
    assert.match(warning, /open in another application/);
  });

  it("reports a clear error when nothing is listening and autostart is off", async () => {
    const client = new CodexAppServerClient({ url: "ws://127.0.0.1:9", autoStart: false, log: () => {} });
    await assert.rejects(() => client.connect(), /No Codex app-server reachable/);
  });
});

it("a localhost app-server is looked up only on the address family that answers", async (t) => {
  const server = await startFakeAppServer();
  t.after(() => server.close());
  const other = net.createServer((socket) => socket.end());
  if (!await new Promise((resolve) => other.once("error", () => resolve(false)).listen(server.port, "::1", () => resolve(true)))) return t.skip("IPv6 loopback is unavailable");
  t.after(() => other.close());
  const client = new CodexAppServerClient({ url: `ws://localhost:${server.port}`, autoStart: false, log: () => {} });
  assert.deepEqual(await client.answeringHosts(), ["127.0.0.1"]);
});

it("the listener lookup covers the IPv6 loopback address", async (t) => {
  const server = net.createServer();
  const listening = await new Promise((resolve) => server.once("error", () => resolve(false)).listen(0, "::1", () => resolve(true)));
  if (!listening) return t.skip("IPv6 loopback is unavailable");
  t.after(() => server.close());
  assert.deepEqual(listeningPids(server.address().port, "[::1]"), [process.pid]);
});
