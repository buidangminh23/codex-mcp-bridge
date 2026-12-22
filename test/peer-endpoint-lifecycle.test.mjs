import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { after, it } from "node:test";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-peers-"));
process.env.CLAUDE_CONFIG_DIR = root;
after(() => fs.rmSync(root, { recursive: true, force: true }));
const { PeerEndpoint } = await import("../src/peer-protocol.mjs");

const registry = () => JSON.parse(fs.readFileSync(path.join(root, "sessions", `${process.pid}.json`), "utf8"));
const reachable = (socketPath) => new Promise((resolve) => {
  const socket = net.connect(socketPath, () => { socket.destroy(); resolve(true); });
  socket.on("error", () => resolve(false));
});

it("keeps the main peer registered and reachable after a temporary peer stops", async () => {
  const main = new PeerEndpoint({ name: "main", signalExit: false });
  const temporary = new PeerEndpoint({ name: "temporary", signalExit: false });
  await main.start();
  await temporary.start();
  try {
    assert.notEqual(main.socketPath, temporary.socketPath);
    assert.equal(registry().messagingSocketPath, temporary.socketPath);
    main.rename("renamed");
    assert.equal(registry().name, "temporary");
    temporary.stop();
    await temporary.closed;
    assert.equal(registry().messagingSocketPath, main.socketPath);
    assert.equal(registry().name, "renamed");
    assert.equal(fs.existsSync(main.keyPath), true);
    assert.equal(fs.existsSync(temporary.keyPath), false);
    assert.equal(await reachable(main.socketPath), true);
  } finally {
    temporary.stop();
    main.stop();
    await main.closed;
  }
  assert.equal(fs.existsSync(main.registryPath), false);
});

it("leaves the newer peer registered when the older one stops first", async () => {
  const older = new PeerEndpoint({ name: "older", signalExit: false });
  const newer = new PeerEndpoint({ name: "newer", signalExit: false });
  await older.start();
  await newer.start();
  older.stop();
  await older.closed;
  assert.equal(registry().name, "newer");
  assert.equal(await reachable(newer.socketPath), true);
  newer.stop();
  await newer.closed;
});

it("does not add a process listener for every endpoint", async () => {
  const before = process.listenerCount("exit");
  for (let index = 0; index < 12; index += 1) {
    const peer = new PeerEndpoint({ name: `peer-${index}`, signalExit: false });
    await peer.start();
    peer.stop();
    await peer.closed;
  }
  assert.equal(process.listenerCount("exit"), before);
});
