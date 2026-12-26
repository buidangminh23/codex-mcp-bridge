import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { Transform } from "node:stream";
import { isMainThread } from "node:worker_threads";
import { readCurrentInstall } from "./current-install.mjs";
import { createHandshakeCache } from "./handshake-cache.mjs";
import { LineBuffer } from "./ipc-frames.mjs";
import { createNativeRelayParentResolver, desktopTasksConfigured } from "./native-relay.mjs";
import { leaseSnapshot, pruneReleaseSnapshots, sourceRevision } from "./release-snapshot.mjs";

const MAX_CONTROL_BYTES = 16 * 1024 * 1024 + 4096;

function installTransport(context) {
  const { directory, key, installRoot, entry, managed, handshake } = context;
  if (process.env.CODEX_BRIDGE_WORKER !== "1" || process.env.CODEX_BRIDGE_STAGED !== "1" ||
      path.resolve(process.argv[1]) !== path.join(directory, "src", entry) || !path.isAbsolute(directory) ||
      !fs.lstatSync(directory).isDirectory()) throw new Error("The worker does not match the prepared runtime");
  const cache = path.dirname(directory);
  leaseSnapshot(cache, key, directory);
  const saved = handshake && createHandshakeCache(handshake);
  const channel = new EventEmitter();
  if (entry === "native-relay-companion.mjs") channel.resolveRelayParent = createNativeRelayParentResolver();
  channel.send = message => process.stdout.write("\x1e" + JSON.stringify(message) + "\n");
  globalThis[Symbol.for("bridge.reloadChannel")] = channel;
  const handle = message => {
    const { id, action, data } = message;
    if (message.type !== "bridge:control") throw new Error("Invalid supervisor control message");
    if (action === "saveHandshake") {
      if (saved) saved.write(data.protocolVersion, data.initialize, data.catalog);
      return;
    }
    if (action === "forgetHandshake") {
      saved?.forget();
      return;
    }
    if (action === "prune") {
      void pruneReleaseSnapshots({ cache, keep: [key] }).catch(error => process.stderr.write("[bridge-supervisor] runtime snapshot cleanup failed: " + error.message + "\n"));
      return;
    }
    if (action === "observe") {
      try {
        const current = managed ? readCurrentInstall({ ownRoot: installRoot }) : null;
        const source = fs.realpathSync.native(current?.packageRoot ?? installRoot);
        const routing = entry === "native-relay-companion.mjs" || entry.startsWith("antigravity-") ? null : desktopTasksConfigured();
        const result = { revision: sourceRevision(source), routing, root: source };
        channel.send({ type: "bridge:control-result", id, result });
      } catch (error) {
        channel.send({ type: "bridge:control-result", id, error: error.message });
      }
      return;
    }
    if (!channel.emit("message", message)) {
      channel.send({ type: "bridge:control-result", id, error: "Worker reload channel is unavailable" });
    }
  };

  const input = process.stdin;
  let control = null;
  const stream = new Transform({
    transform(chunk, encoding, callback) {
      try {
        let offset = 0;
        while (offset < chunk.length) {
          if (!control) {
            const next = chunk.indexOf(30, offset);
            if (next < 0) {
              this.push(offset ? chunk.subarray(offset) : chunk);
              break;
            }
            if (next !== offset) this.push(chunk.subarray(offset, next));
            offset = next + 1;
            control = new LineBuffer();
          }
          const incoming = control.read(chunk, offset, MAX_CONTROL_BYTES);
          if (!incoming) break;
          if (incoming.overflow) throw new Error("Supervisor control frame too large");
          control = null;
          offset = incoming.next;
          handle(JSON.parse(incoming.line));
        }
        callback();
      } catch (error) { callback(error); }
    },
  });
  input.on("error", error => stream.destroy(error));
  Object.defineProperty(process, "stdin", { value: stream, configurable: true });
  input.pipe(stream);
  channel.send({ type: "bridge:leased" });
}

if (isMainThread && process.env.BRIDGE_MCP_CONTEXT) {
  const context = JSON.parse(process.env.BRIDGE_MCP_CONTEXT);
  delete process.env.BRIDGE_MCP_CONTEXT;
  installTransport(context);
}
