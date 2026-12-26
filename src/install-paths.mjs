import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { storagePath } from "./file-identity.mjs";
import { readRegularConfigFile } from "./project-policy.mjs";

const KEG_PATH = /^(\/.*?)\/Cellar\/([^/]+)\/[^/]+(\/.*)?$/;

function resolved(target) {
  try { return fs.realpathSync.native(target); } catch { return null; }
}

/**
 * Homebrew installs every version of a formula into its own Cellar keg and
 * deletes the old keg on upgrade, while <prefix>/opt/<formula> is retargeted to
 * the current one. A path that outlives this process - written into a client
 * configuration, or watched for an upgrade - therefore has to name the opt
 * alias. A keg path is rewritten only when the alias resolves to the same file
 * right now; every other path is returned unchanged.
 */
export function stableInstallPath(target, env = process.env) {
  if (process.platform === "win32" || typeof target !== "string") return target;
  const match = KEG_PATH.exec(target);
  if (!match) return target;
  const real = resolved(target);
  if (!real) return target;
  const [, base, formula, rest = ""] = match;
  const prefixes = [...new Set([env.HOMEBREW_PREFIX, base].filter((prefix) => prefix && path.isAbsolute(prefix)))];
  for (const prefix of prefixes) {
    const alias = path.join(prefix, "opt", formula) + rest;
    if (resolved(alias) === real) return alias;
  }
  return target;
}

/** The node binary to record for later launches. */
export function stableNodeBin(env = process.env) {
  return stableInstallPath(process.execPath, env);
}

export function isNodeLauncher(command) {
  return typeof command === "string" && !command.includes("\0")
    && /^(?:node|node\.exe)$/i.test(path.basename(command))
    && (path.isAbsolute(command) || command === path.basename(command));
}

export function isBridgePackage(name) {
  return name === "@minhspark/codex-mcp-bridge" || name === "@buidangminh23/codex-mcp-bridge";
}

export function isBridgeSource(script, sources = [], workers = []) {
  if (typeof script !== "string" || !path.isAbsolute(script) || script.includes("\0")) return false;
  const source = path.dirname(path.resolve(script));
  if ([...sources].some(value => path.relative(value, source) === "")) return true;
  if (path.basename(source) !== "src") return false;
  return bridgeSourceVersion(path.dirname(source), [path.basename(script), ...workers]) !== null;
}

export function bridgeSourceVersion(root, entries) {
  if (typeof root !== "string" || !path.isAbsolute(root) || /[\u0000-\u001f\u007f]/.test(root)) return null;
  try {
    const base = storagePath(root);
    const source = storagePath("src", base);
    for (const directory of [base, source]) {
      const stat = fs.lstatSync(directory);
      if (!stat.isDirectory() || stat.isSymbolicLink()) return null;
    }
    const metadata = JSON.parse(readRegularConfigFile(storagePath("package.json", base), { maxBytes: 128 * 1024 }));
    if (!isBridgePackage(metadata?.name) || typeof metadata.version !== "string"
      || !/^\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.+-]+)?$/.test(metadata.version)) return null;
    for (const name of new Set(entries)) {
      if (typeof name !== "string" || path.basename(name) !== name) return null;
      const stat = fs.lstatSync(storagePath(name, source));
      if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) return null;
    }
    return metadata.version;
  } catch { return null; }
}

export function bridgeEntrypointConflict(label, node, args, detail = "an unrecognized or customized entrypoint") {
  const code = "SETUP_ENTRYPOINT_CONFLICT";
  return Object.assign(new Error(`${code}: ${label} has ${detail}; no configuration was changed. Restore the previous bridge package so setup can verify its package.json, or back up this registration and update only command=${JSON.stringify(node)} and args=${JSON.stringify(args)}. Preserve its other settings, then rerun setup.`), { code });
}

/**
 * True when `entry` names the running main module, however it was reached.
 * Node resolves the main module with the JavaScript realpath, which follows
 * symlinks but keeps the spelling of the path as typed (case, 8.3 names,
 * substituted drives), so that is the form compared first.
 */
export function isMainModule(entry, moduleUrl) {
  if (!entry) return false;
  const file = path.resolve(entry);
  const module = fileURLToPath(moduleUrl);
  let typed;
  try { typed = fs.realpathSync(file); } catch { typed = file; }
  if (typed === module) return true;
  const canonical = resolved(file);
  return canonical !== null && canonical === resolved(module);
}

export function npmCliCandidates(env = process.env, { platform = process.platform, execPath = process.execPath } = {}) {
  const paths = platform === "win32" ? path.win32 : path.posix;
  const cli = ["node_modules", "npm", "bin", "npm-cli.js"];
  const directory = paths.dirname(execPath);
  const name = Object.keys(env).find((key) => key === "PATH" || (platform === "win32" && key.toUpperCase() === "PATH"));
  const search = String(name ? env[name] : "").split(platform === "win32" ? ";" : ":").filter((entry) => paths.isAbsolute(entry));
  return [
    env.npm_execpath,
    paths.join(directory, ...cli),
    ...(platform === "win32" ? [] : [paths.join(directory, "..", "lib", ...cli)]),
    ...search.map((entry) => platform === "win32" ? paths.join(entry, ...cli) : paths.join(entry, "npm")),
  ].filter((candidate) => typeof candidate === "string" && paths.isAbsolute(candidate));
}
