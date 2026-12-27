import fs from "node:fs";
import { monitorSourceRevision, prepareReleaseSnapshot, snapshotRoot } from "./release-snapshot.mjs";
import { updateInProgress } from "./update-lock.mjs";
import { fileURLToPath } from "node:url";
import { isMainModule } from "./install-paths.mjs";
import { readRelayConfiguration, relayFailure, writeRelayJson } from "./background-relay-config.mjs";
import { BackgroundRelay, backgroundAdapters, serveBackgroundRelay } from "./background-relay.mjs";
import { bridgeDiagnostic } from "./recipient-preflight.mjs";
import path from "node:path";

async function startDesktopRelay({ env, statusFile, relayHosts }) {
  try {
    const { desktopRelayEnvironments, relayHostEnabled, startDesktopRelayHost } = relayHosts ?? await import("./desktop-relay-host.mjs");
    const { codexAccountName } = await import("./native-relay.mjs");
    const hosts = new Map();
    const refresh = () => {
      for (const [index, hostEnv] of desktopRelayEnvironments(env).entries()) {
        const account = index ? codexAccountName(hostEnv) : null;
        if (hosts.has(account) || !relayHostEnabled(hostEnv)) continue;
        const file = account ? statusFile.replace(/\.json$/, `-${account}.json`) : statusFile;
        hosts.set(account, startDesktopRelayHost({ env: hostEnv,
          log: message => process.stderr.write(`[desktop-relay-host${account ? ` ${account}` : ""}] ${message}\n`),
          onState: status => { try { writeRelayJson(file, { schemaVersion: 1, ...status, at: new Date().toISOString() }); } catch {} } }));
      }
    };
    refresh();
    return { refresh, async stop() { await Promise.all([...hosts.values()].map(host => host.stop())); } };
  } catch (error) {
    process.stderr.write(`[desktop-relay-host] unavailable: ${error.message}\n`);
    return null;
  }
}

export function monitorRelaySource(root, updateActive = updateInProgress) {
  const changed = monitorSourceRevision(root);
  const required = ["package.json", "src/background-relay-service.mjs", "src/background-relay-daemon.mjs"]
    .map(file => path.join(root, file));
  return () => !updateActive() && required.every(file => fs.statSync(file, { throwIfNoEntry: false })?.isFile()) && changed();
}

export async function runBackgroundDaemon({ env = process.env, exit = code => process.exit(code), relayHosts } = {}) {
  const config = readRelayConfiguration({ env });
  if (!config.enabled) throw relayFailure("WORKER_RELAY_DISABLED", "The independent background relay is disabled");
  const configuration = JSON.stringify(config);
  const root = fileURLToPath(new URL("..", import.meta.url));
  const sourceChanged = monitorRelaySource(root);
  const relay = new BackgroundRelay({ config, env, adapters: await backgroundAdapters() });
  let transport;
  try { transport = await serveBackgroundRelay(relay); }
  catch (error) {
    if (error.code === "EADDRINUSE") throw relayFailure("WORKER_RELAY_ALREADY_RUNNING", "A relay already owns this endpoint; another daemon was not started");
    throw error;
  }
  if (env.AGENT_RELAY_RUNTIME_ID && Object.values(config.providers).some(provider => provider.enabled)) {
    relay.workerRuntime = prepareReleaseSnapshot(root, { cache: snapshotRoot(env), lease: true }).catch(() => {
      process.stderr.write("Worker runtime snapshot unavailable. Using the installed worker entry while present.\n");
      return null;
    });
  }
  const close = async () => {
    try { await transport.close(); }
    finally { (await relay.workerRuntime)?.lease.release(); }
  };
  try { await relay.initialize(); }
  catch (error) { await close(); throw error; }
  const desktopRelay = await startDesktopRelay({ env, statusFile: path.join(config.paths.root, "desktop-relay-host.json"), relayHosts });
  let stopping = false;
  let requestedExit = null;
  const stop = async code => {
    if (stopping) return;
    stopping = true;
    clearInterval(poll);
    clearInterval(health);
    await close();
    await desktopRelay?.stop().catch(error => process.stderr.write(`native relay host shutdown failed: ${error.message}\n`));
    exit(code);
  };
  const requestStop = code => { requestedExit = code; relay.accepting = false; };
  const poll = setInterval(() => {
    if (stopping) return;
    try {
      if (requestedExit === null && (!relay.accepting || JSON.stringify(readRelayConfiguration({ env })) !== configuration || sourceChanged())) requestStop(75);
      if (requestedExit === null) desktopRelay?.refresh();
      if (requestedExit !== null && relay.idle) void stop(requestedExit);
    } catch (error) {
      const diagnostic = bridgeDiagnostic(error, { component: "background-relay", operation: "watch_update", readOnly: true });
      try { writeRelayJson(path.join(config.paths.root, "last-service-error.json"), diagnostic); } catch {}
    }
  }, 2000);
  const health = setInterval(() => { void relay.refreshHealth(); }, 60000);
  process.once("SIGTERM", () => requestStop(0));
  process.once("SIGINT", () => requestStop(0));
  process.stdout.write(JSON.stringify({ event: "relay_ready", pid: process.pid, version: JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8")).version, desktopRequired: false }) + "\n");
  return { relay, transport, stop: () => requestStop(0) };
}

if (isMainModule(process.argv[1], import.meta.url)) {
  runBackgroundDaemon().catch(error => {
    const diagnostic = bridgeDiagnostic(error, { component: "background-relay", operation: "startup" });
    process.stderr.write(JSON.stringify({ diagnostic }) + "\n");
    process.exitCode = 1;
  });
}
