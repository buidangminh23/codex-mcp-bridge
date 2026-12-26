import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { scanTomlStatements, tomlString } from "./codex-mcp-toml.mjs";
import { desktopDirectory } from "./desktop-workspace.mjs";
import { lstatWithDeviceSync, sameFileIdentity } from "./file-identity.mjs";
import { onboardingPaths } from "./project-onboarding.mjs";
import { backupRegularConfigFile, directoryBinding, readRegularConfigFile, repositoryBinding } from "./project-policy.mjs";
import { replaceFileSync } from "./file-replace.mjs";
import { acquireFileLock } from "./file-lock.mjs";

const MAX_BYTES = 8 * 1024 * 1024;
const object = value => value && typeof value === "object" && !Array.isArray(value);
const normalize = value => process.platform === "win32" ? path.normalize(value).replace(/^\\\\\?\\(?=[a-z]:\\)/i, "") : value;
const samePath = (left, right) => path.isAbsolute(left) && path.relative(normalize(left), normalize(right)) === "";
const stat = file => lstatWithDeviceSync(file, { bigint: true, throwIfNoEntry: false });
const sameEntry = (left, right) => Boolean(left && right) && sameFileIdentity(left, right);

function jsonFields(text, start = 0) {
  const token = /"(?:[^"\\]|\\.)*"(\s*:)?|[{}]/g;
  token.lastIndex = start;
  const fields = new Map();
  let depth = 0, match, position;
  while ((match = token.exec(text))) {
    if (match[0] === "{") {
      if (!depth++) position = token.lastIndex;
    } else if (match[0] === "}") {
      if (!--depth) return { fields, position };
    } else if (depth === 1 && match[1]) {
      const key = JSON.parse(match[0].slice(0, -1));
      if (fields.has(key)) throw new Error("Duplicate key in Claude workspace configuration");
      fields.set(key, token.lastIndex);
    }
  }
  throw new Error("Invalid Claude workspace configuration");
}

function insertField(text, { fields, position }, name, value) {
  const pair = JSON.stringify(name) + ": " + JSON.stringify(value);
  return text.slice(0, position) + pair + (fields.size ? "," : "") + text.slice(position);
}

function claudeTrust(raw, cwd, env) {
  const text = raw ?? "{}\n";
  let config;
  try { config = JSON.parse(text.replace(/^\uFEFF/, "")); }
  catch { throw new Error("Invalid Claude configuration JSON"); }
  if (!object(config) || (config.projects !== undefined && !object(config.projects))) throw new Error("Invalid Claude projects configuration");
  const root = jsonFields(text);
  const projects = config.projects && jsonFields(text, root.fields.get("projects"));
  const entry = directory => {
    const keys = Object.keys(config.projects ?? {}).filter(key => samePath(key, directory));
    const canonical = directory.split(path.sep).join("/");
    if (keys.length > 1 && (!keys.includes(canonical) || config.projects[canonical]?.hasTrustDialogAccepted !== true)) throw new Error("Ambiguous Claude workspace trust paths");
    if (!keys.length) return null;
    const key = keys.length > 1 ? canonical : keys[0];
    const project = config.projects[key];
    if (!object(project)) throw new Error("Invalid Claude project entry");
    const location = jsonFields(text, projects.fields.get(key));
    if (Object.hasOwn(project, "hasTrustDialogAccepted") && project.hasTrustDialogAccepted !== true) {
      throw new Error("Claude workspace trust was declined or is invalid");
    }
    return { location, trusted: project.hasTrustDialogAccepted === true };
  };
  const exact = entry(cwd);
  const repository = repositoryBinding(cwd, { env, strict: true });
  if (repository && !samePath(repository.primary.path, cwd)) entry(repository.primary.path);
  if (exact?.trusted) return text;
  if (exact) return insertField(text, exact.location, "hasTrustDialogAccepted", true);
  const key = cwd.split(path.sep).join("/");
  const trusted = { hasTrustDialogAccepted: true };
  return projects ? insertField(text, projects, key, trusted) : insertField(text, root, "projects", { [key]: trusted });
}

function codexTrust(raw, cwd, only) {
  const text = raw ?? "";
  if (/\r(?!\n)/.test(text)) throw new Error("Invalid Codex configuration line ending");
  const newline = text.includes("\r\n") ? "\r\n" : "\n";
  const fields = new Set();
  let table = [], key, header, projects = false, trusted = false, dotted = false;
  for (const statement of scanTomlStatements(text)) {
    const value = statement.kind === "value";
    if (!value) table = statement.path;
    const parts = value ? [...table, ...statement.path] : table;
    if (parts[0] !== "projects") continue;
    if (parts.length === 1) {
      if (statement.kind !== "table" || projects) throw new Error("Duplicate or unsupported Codex projects configuration");
      projects = true;
      continue;
    }
    if (!samePath(parts[1], cwd) || only !== undefined && parts[1] !== only) continue;
    if (key !== undefined && key !== parts[1]) {
      if ([key, parts[1]].every((name) => codexTrust(text, cwd, name) === text)) {
        continue;
      }
      throw new Error("Ambiguous Codex workspace trust paths");
    }
    key = parts[1];
    if (value && parts.length === 3) {
      if (fields.has(parts[2])) throw new Error("Duplicate Codex project key");
      fields.add(parts[2]);
    }
    if (parts.length === 2) {
      if (statement.kind !== "table" || header || dotted) throw new Error("Duplicate or unsupported Codex project table");
      header = statement;
    } else if (parts[2] === "trust_level") {
      if (!value || parts.length !== 3) throw new Error("Invalid Codex trust level");
      const level = text.slice(statement.valueStart, statement.valueEnd);
      if (level !== '"trusted"' && level !== "'trusted'") throw new Error("Codex workspace is explicitly untrusted or has an invalid trust level");
      trusted = true;
    }
    if (value && table.length < 2) {
      if (header) throw new Error("Duplicate Codex project definition");
      dotted = true;
    }
  }
  if (trusted) return text;
  if (dotted) throw new Error("Cannot safely extend a dotted Codex workspace configuration");
  const setting = 'trust_level = "trusted"' + newline;
  if (!header) {
    const separator = text.trim() && !text.endsWith("\n") ? newline : "";
    return text + separator + "[projects." + tomlString(key ?? cwd) + "]" + newline + setting;
  }
  const end = text.indexOf("\n", header.start);
  return end < 0 ? text + newline + setting : text.slice(0, end + 1) + setting + text.slice(end + 1);
}

function snapshot(file) {
  const identity = stat(file);
  if (!identity) return { identity, text: null };
  const bytes = readRegularConfigFile(file, { maxBytes: MAX_BYTES, encoding: null });
  if (!sameEntry(identity, stat(file))) throw new Error("Workspace settings changed during inspection");
  return { identity, text: new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes) };
}

function unchanged(file, saved) {
  const current = snapshot(file);
  return saved.text === current.text && (saved.text === null || sameEntry(saved.identity, current.identity));
}

function writePrivate(file, text) {
  const fd = fs.openSync(file, "wx", 0o600);
  let identity, complete = false;
  try {
    identity = fs.fstatSync(fd, { bigint: true });
    fs.writeFileSync(fd, text);
    fs.fsyncSync(fd);
    complete = true;
    return { text, identity };
  } finally {
    fs.closeSync(fd);
    if (!complete) removeOwned(file, identity);
  }
}

function removeOwned(file, identity) {
  if (identity && sameEntry(identity, stat(file))) fs.unlinkSync(file);
}

export function trustDesktopWorkspace(cwd, { app, env = process.env, recheck = () => {} } = {}) {
  if (app !== "codex" && app !== "claude") throw new Error("Unknown workspace trust application");
  const { configFile, home, policyFile } = onboardingPaths(env, { requirePolicy: false });
  const project = directoryBinding(cwd);
  if (samePath(project.path, path.parse(project.path).root) || samePath(project.path, directoryBinding(home).path)) {
    throw new Error("Cannot grant workspace trust to a drive root or user home");
  }
  const parent = desktopDirectory(app === "claude" ? env.CLAUDE_CONFIG_DIR || home : env.CODEX_HOME ?? path.join(home, ".codex"));
  const filename = app === "claude" ? ".claude.json" : "config.toml";
  const selected = path.join(parent, filename);
  if ((app === "claude" && !samePath(selected, configFile)) || (policyFile && samePath(selected, policyFile))) {
    throw new Error("Invalid workspace configuration path");
  }
  const edit = app === "claude" ? claudeTrust : (text, directory) => codexTrust(text, directory);
  const result = { app, cwd: project.path, changed: false };
  const check = () => {
    const verified = recheck();
    if (verified === false || verified?.then) throw new Error("Workspace trust requires a successful synchronous scope check");
    const current = directoryBinding(cwd);
    if (current.identity !== project.identity || !samePath(current.path, project.path)) throw new Error("Project directory changed during trust setup");
  };
  check();
  fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
  if (!stat(parent)?.isDirectory()) throw new Error("Workspace settings require a regular configuration directory");
  const boundary = directoryBinding(parent);
  const file = path.join(boundary.path, filename);
  if (policyFile && samePath(file, policyFile)) throw new Error("Invalid workspace configuration path");
  const verify = () => {
    check();
    const current = directoryBinding(parent);
    if (current.identity !== boundary.identity || !samePath(current.path, boundary.path) || !stat(parent)?.isDirectory()) {
      throw new Error("Workspace configuration directory changed during trust setup");
    }
  };
  const lock = file + ".bridge-setup.lock";
  const owner = acquireFileLock(lock);
  const suffix = randomUUID();
  const temporary = file + ".pending-" + suffix;
  let before, pending, committed = false;
  try {
    before = snapshot(file);
    const text = edit(before.text, project.path, env);
    verify();
    if (!unchanged(file, before)) throw new Error("Workspace settings changed concurrently");
    if (text === before.text) return result;
    if (Buffer.byteLength(text) > MAX_BYTES || edit(text, project.path, env) !== text) throw new Error("Workspace trust update could not be verified");
    if (before.text !== null) {
      result.backup = file + ".backup-" + suffix;
      backupRegularConfigFile(file, result.backup, before.text, MAX_BYTES);
    }
    pending = writePrivate(temporary, text);
    verify();
    if (!owner.held() || !unchanged(temporary, pending) || !unchanged(file, before)) throw new Error("Workspace settings changed concurrently");
    replaceFileSync(temporary, file);
    committed = true;
    verify();
    if (!unchanged(file, pending)) throw new Error("Saved workspace trust failed readback");
    return { ...result, changed: true };
  } catch (error) {
    if (committed) {
      try {
        if (!unchanged(file, pending)) throw new Error("Concurrent configuration change");
        if (before.text === null) removeOwned(file, pending.identity);
        else {
          const restore = writePrivate(temporary, before.text);
          try {
            if (!unchanged(file, pending) || !unchanged(temporary, restore)) throw new Error("Concurrent configuration change");
            replaceFileSync(temporary, file);
          } finally { removeOwned(temporary, restore.identity); }
        }
      } catch { error.onboarding = { status: "partial_needs_review", remainingFiles: [file], backups: result.backup ? [result.backup] : [] }; }
    }
    throw error;
  } finally {
    removeOwned(temporary, pending?.identity);
    owner.release();
  }
}
