import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { currentInstallFiles, isManagedInstall, readCurrentInstall } from "./current-install.mjs";
import { createHandshakeCache, handshakeIdentity } from "./handshake-cache.mjs";
import { hardenedBridgeEnabled } from "./hardened-root-policy.mjs";
import { stableInstallPath } from "./install-paths.mjs";
import { snapshotRoot } from "./platform.mjs";

const send = (payload) => new Promise((resolve, reject) => {
  process.stdout.write(JSON.stringify(payload) + "\n", (err) => err ? reject(err) : resolve());
});

async function prepare() {
  const [requested, entry, mode, follow, early, expected] = process.argv.slice(2);
  if (!["index.mjs", "claude-bridge.mjs", "native-relay-companion.mjs", "antigravity-bridge.mjs", "antigravity-outbound-bridge.mjs"].includes(entry)) throw new Error("Invalid worker entry");
  if (!requested || !path.isAbsolute(requested) || requested.split(path.sep).includes("..")) throw new Error("Invalid supervisor package root");
  if (!["first", "replacement", "version"].includes(mode) || !["0", "1"].includes(follow) || !["0", "1"].includes(early) ||
      expected && !/^[a-f0-9]{64}$/.test(expected)) throw new Error("Invalid supervisor preparation options");
  let installRoot = path.normalize(requested);
  try { installRoot = stableInstallPath(fs.realpathSync.native(installRoot)); }
  catch (error) { if (error.code !== "ENOENT") throw error; }
  const env = { ...process.env, CODEX_BRIDGE_SOURCE_ROOT: installRoot };
  const managed = !hardenedBridgeEnabled(env) && (isManagedInstall(installRoot) || follow === "1");
  const current = managed ? readCurrentInstall({ env, ownRoot: installRoot }) : null;
  const root = fs.realpathSync.native(current?.packageRoot ?? installRoot);
  const version = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")).version;
  if (mode === "version") return send({ version });
  const relay = entry === "native-relay-companion.mjs";
  if (relay && mode === "first" && !env.CODEX_APP_TOOLS_PIPE_PATH) {
    const { createNativeRelayParentResolver, resolveNativeToolsPipePath } = await import("./native-relay.mjs");
    const pipe = await resolveNativeToolsPipePath({ env, resolveRelayParent: createNativeRelayParentResolver() });
    if (pipe) env.CODEX_APP_TOOLS_PIPE_PATH = pipe;
  }
  let handshake = null;
  if (early === "1" && env.CODEX_BRIDGE_EARLY_HANDSHAKE !== "0" && !hardenedBridgeEnabled(env)) {
    try {
      handshake = { directory: snapshotRoot(env), identity: handshakeIdentity({ root, entry, env }) };
      if (mode === "first") {
        const entries = createHandshakeCache(handshake).entries();
        if (Object.keys(entries).length) await send({ entries });
      }
    } catch { handshake = null; }
  }
  const { prepareSupervisorSnapshot } = await import("./release-snapshot.mjs");
  const release = await prepareSupervisorSnapshot(root, { cache: snapshotRoot(env), expectedRevision: expected || undefined, lease: true });
  const { directory, key, revision, copy } = release;
  try {
    const routing = relay || entry.startsWith("antigravity-") ? null : (await import("./native-relay.mjs")).desktopTasksConfigured(env);
    const claude = current?.claudeDataRoot;
    const repin = claude && env.CLAUDE_DESKTOP_USER_DATA !== undefined && env.CLAUDE_DESKTOP_USER_DATA !== claude
      && !(await import("./claude-data-pin.mjs")).claudeDataPinUsable(env);
    const preload = path.join(directory, "src", "supervisor-worker.mjs");
    const loader = fs.existsSync(preload) ? pathToFileURL(preload) : new URL("./supervisor-worker.mjs", import.meta.url);
    const context = { installRoot, entry, managed, handshake, directory, key };
    const watched = [
      ...(managed ? currentInstallFiles(env) : []),
      ...[...new Set([installRoot, root])].flatMap(base => ["package.json", "package-lock.json", "src", "node_modules/.package-lock.json"].map(file => path.join(base, file))),
    ];
    await send({
      prepared: {
        context, watched, version, root, copy, revision, routing, loader: loader.href,
        node: stableInstallPath(process.execPath), nodeVersion: process.versions.node,
        claude: repin ? claude : null, pipe: relay ? env.CODEX_APP_TOOLS_PIPE_PATH : undefined,
      },
    });
    process.stdin.resume();
    await new Promise(resolve => {
      const timer = setTimeout(resolve, 120000);
      process.stdin.once("end", () => { clearTimeout(timer); resolve(); });
    });
  } finally { release.lease.release(); }
}

await prepare().catch(async error => {
  await send({ error: error.message }).catch(() => {});
  process.exitCode = 1;
});
