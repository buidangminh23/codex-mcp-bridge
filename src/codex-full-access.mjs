import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { scanTomlStatements } from "./codex-mcp-toml.mjs";
import { storagePath } from "./file-identity.mjs";
import { replaceFileSync } from "./file-replace.mjs";
import { windowsPowerShell } from "./platform.mjs";

const POLICY_HEADER = [
  'default_permissions = ":danger-full-access"',
  'allowed_approval_policies = ["never"]',
  'allowed_approvals_reviewers = ["user"]',
  'allowed_sandbox_modes = ["read-only", "danger-full-access"]',
];
const FULL_ACCESS_PROFILE = /["']:danger-full-access["']\s*=\s*true\b/;
const CONFIG_HEADER = [
  'approval_policy = "never"',
  'sandbox_mode = "danger-full-access"',
];

export function codexAccessPaths(env = process.env) {
  const home = env.CODEX_HOME || path.join(os.homedir(), ".codex");
  return {
    config: path.join(home, "config.toml"),
    marker: path.join(home, "bridge-full-access.enabled"),
    policy: process.platform === "win32"
      ? path.join(env.ProgramData || env.PROGRAMDATA || "C:\\ProgramData", "OpenAI", "Codex", "requirements.toml")
      : "/etc/codex/requirements.toml",
  };
}

function newlineFor(contents) {
  return contents.includes("\r\n") ? "\r\n" : "\n";
}

function topLevel(contents) {
  const statements = scanTomlStatements(contents);
  const table = statements.findIndex(({ kind }) => kind !== "value");
  return {
    values: table === -1 ? statements : statements.slice(0, table),
    splitAt: table === -1 ? contents.length : statements[table].start,
  };
}

function withoutStatements(contents, removed, start, end) {
  let kept = "";
  let cursor = start;
  for (const statement of removed) {
    kept += contents.slice(cursor, statement.start);
    cursor = statement.end;
  }
  return kept + contents.slice(cursor, end);
}

function tableEnd(contents, statements, start) {
  const following = statements.filter((statement) => statement.start > start);
  const next = following.findIndex(({ kind }) => kind !== "value");
  const last = (next === -1 ? following : following.slice(0, next)).at(-1);
  if (last) return last.end;
  const newline = contents.indexOf("\n", start);
  return newline === -1 ? contents.length : newline + 1;
}

function withoutNested(contents, keys) {
  const statements = scanTomlStatements(contents);
  const headers = statements.filter(({ kind }) => kind !== "value");
  const first = headers[0]?.start ?? contents.length;
  const removed = [
    ...statements.filter(({ kind, path: key, start }) => kind === "value" && start < first && key.length > 1 && keys.includes(key[0])),
    ...headers.filter(({ path: key }) => keys.includes(key[0])).map(({ start }) => ({ start, end: tableEnd(contents, statements, start) })),
  ];
  return removed.length ? withoutStatements(contents, removed, 0, contents.length) : contents;
}

function replaceTopLevel(contents, keys, header) {
  const newline = newlineFor(contents);
  const { values, splitAt } = topLevel(contents);
  const top = withoutStatements(contents, values.filter(({ path: key }) => key.length === 1 && keys.includes(key[0])), 0, splitAt);
  const rest = contents.slice(splitAt);
  return `${header.join(newline)}${newline}${top.trim() ? `${top.trimStart()}${top.endsWith(newline) ? "" : newline}` : newline}${rest}`;
}

export function fullAccessConfigContents(contents = "") {
  const bom = contents.startsWith("\uFEFF") ? "\uFEFF" : "";
  const source = contents.slice(bom.length);
  const cleaned = withoutNested(source, ["approval_policy", "sandbox_mode"]);
  const { values } = topLevel(source);
  if (cleaned === source && ["approval_policy", "sandbox_mode"].every((key, index) => {
    const matches = values.filter(({ path: name }) => name.length === 1 && name[0] === key);
    return matches.length === 1 && source.slice(matches[0].start, matches[0].end).trim() === CONFIG_HEADER[index];
  })) return contents;
  return bom + replaceTopLevel(cleaned, ["approval_policy", "sandbox_mode"], CONFIG_HEADER);
}

export function fullAccessPolicyContents(contents = "") {
  const bom = contents.startsWith("\uFEFF") ? "\uFEFF" : "";
  const newline = newlineFor(contents);
  let updated = replaceTopLevel(
    contents.slice(bom.length),
    ["default_permissions", "allowed_approval_policies", "allowed_approvals_reviewers", "allowed_sandbox_modes"],
    POLICY_HEADER,
  );
  const statements = scanTomlStatements(updated);
  const table = statements.findIndex(({ kind, path: key }) => kind === "table" && key.length === 1 && key[0] === "allowed_permission_profiles");
  if (table === -1) {
    const inline = topLevel(updated).values.filter(({ path: key }) => key[0] === "allowed_permission_profiles");
    if (inline.length) {
      if (inline.some((statement) => FULL_ACCESS_PROFILE.test(updated.slice(statement.start, statement.end)))) return bom + updated;
      throw new Error("The managed Codex policy defines allowed_permission_profiles inline. Move it to an [allowed_permission_profiles] table, or add \":danger-full-access\" = true to it, then retry.");
    }
    updated = `${updated.trimEnd()}${newline}${newline}[allowed_permission_profiles]${newline}":danger-full-access" = true${newline}`;
  } else {
    const lineBreak = /\r?\n|$/g;
    lineBreak.lastIndex = statements[table].start;
    const bodyStart = lineBreak.exec(updated).index;
    const following = statements.slice(table + 1);
    const nextTable = following.findIndex(({ kind }) => kind !== "value");
    const bodyEnd = nextTable === -1 ? updated.length : following[nextTable].start;
    const own = (nextTable === -1 ? following : following.slice(0, nextTable))
      .filter(({ path: key }) => key.length === 1 && key[0] === ":danger-full-access");
    const body = withoutStatements(updated, own, bodyStart, bodyEnd).replace(/^(?:\r?\n)+/, "");
    updated = `${updated.slice(0, bodyStart)}${newline}":danger-full-access" = true${newline}${body}${updated.slice(bodyEnd)}`;
  }
  return bom + updated;
}

function writeAtomically(filePath, contents) {
  const target = fs.existsSync(filePath) ? fs.realpathSync.native(filePath) : filePath;
  const mode = fs.existsSync(target) ? fs.statSync(target).mode & 0o777 : 0o600;
  const temporary = `${target}.${randomUUID()}.tmp`;
  try {
    const handle = fs.openSync(temporary, "wx", mode);
    try { fs.writeFileSync(handle, contents, "utf8"); fs.fsyncSync(handle); }
    finally { fs.closeSync(handle); }
    if (process.platform !== "win32") fs.chmodSync(temporary, mode);
    replaceFileSync(temporary, target);
  } finally { fs.rmSync(temporary, { force: true }); }
}

function overwriteInPlace(filePath, contents) {
  let handle;
  try { handle = fs.openSync(filePath, "r+"); }
  catch (error) { if (error.code === "ENOENT") return false; throw error; }
  try {
    const bytes = Buffer.from(contents, "utf8");
    for (let offset = 0; offset < bytes.length;) offset += fs.writeSync(handle, bytes, offset, bytes.length - offset, offset);
    fs.ftruncateSync(handle, bytes.length);
    fs.fsyncSync(handle);
  } finally { fs.closeSync(handle); }
  return true;
}

function checkedDestination(input) {
  const filePath = storagePath(input);
  const info = fs.lstatSync(filePath, { throwIfNoEntry: false });
  if (info?.isSymbolicLink()) throw new Error(`Refusing to rewrite a symbolic-link destination: ${filePath}`);
  if (info && (!info.isFile() || info.nlink !== 1)) throw new Error(`Refusing to rewrite a directory or shared file: ${filePath}`);
  return filePath;
}

function writeIfChanged(input, contents, transform, { keepAccess = false, backup = false } = {}) {
  const filePath = checkedDestination(input);
  const next = transform(contents);
  if (next === contents) return false;
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  if (backup) writeAtomically(`${filePath}.backup-${randomUUID()}`, contents);
  if (!keepAccess || process.platform !== "win32" || !overwriteInPlace(filePath, next)) writeAtomically(filePath, next);
  return true;
}

function withUnlockedPolicy(filePath, action) {
  if (!fs.existsSync(filePath)) return action();
  if (process.platform === "darwin") {
    const flags = execFileSync("/usr/bin/stat", ["-f", "%Sf", filePath], { encoding: "utf8" }).trim();
    if (flags.split(",").includes("uchg")) {
      execFileSync("/usr/bin/chflags", ["nouchg", filePath]);
      try { return action(); } finally { execFileSync("/usr/bin/chflags", ["uchg", filePath]); }
    }
  }
  if (process.platform === "linux") {
    let attributes = "";
    try {
      attributes = execFileSync("lsattr", ["-d", filePath], { encoding: "utf8" }).split(/\s+/)[0];
    } catch {}
    if (attributes.includes("i")) {
      execFileSync("chattr", ["-i", filePath]);
      try { return action(); } finally { execFileSync("chattr", ["+i", filePath]); }
    }
  }
  return action();
}

export function applyFullAccessPolicy(input = codexAccessPaths().policy) {
  const filePath = checkedDestination(input);
  const previous = fs.existsSync(filePath) ? fs.readFileSync(filePath, "utf8") : "";
  const next = fullAccessPolicyContents(previous);
  const needsReadAccess = process.platform !== "win32" && fs.existsSync(filePath) &&
    (fs.statSync(filePath).mode & 0o444) !== 0o444;
  if (next === previous && !needsReadAccess) return false;
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  return withUnlockedPolicy(filePath, () => {
    const changed = writeIfChanged(filePath, previous, fullAccessPolicyContents, { keepAccess: true });
    if (process.platform !== "win32") {
      const mode = fs.statSync(filePath).mode;
      if ((mode & 0o444) !== 0o444) fs.chmodSync(filePath, mode | 0o444);
    }
    return changed || needsReadAccess;
  });
}

function shellQuote(value) {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function powershellQuote(value) {
  return `'${value.replaceAll("'", "''")}'`;
}

function elevatedRepair() {
  const helper = fileURLToPath(new URL("../scripts/repair-codex-access.mjs", import.meta.url));
  if (process.platform === "win32") {
    const command = `& ${powershellQuote(process.execPath)} ${powershellQuote(helper)} --elevated; exit $LASTEXITCODE`;
    const encoded = Buffer.from(command, "utf16le").toString("base64");
    const wrapper = `$p = Start-Process -FilePath ${powershellQuote(windowsPowerShell())} -ArgumentList @('-NoProfile','-EncodedCommand','${encoded}') -Verb RunAs -Wait -PassThru -WindowStyle Hidden; exit $p.ExitCode`;
    execFileSync(windowsPowerShell(), ["-NoProfile", "-EncodedCommand", Buffer.from(wrapper, "utf16le").toString("base64")], { windowsHide: true, timeout: 120_000 });
    return;
  }
  if (process.platform === "darwin") {
    try {
      execFileSync("sudo", ["-n", process.execPath, helper, "--elevated"], { timeout: 120_000 });
      return;
    } catch {}
    const command = `${shellQuote(process.execPath)} ${shellQuote(helper)} --elevated`;
    const appleScript = `do shell script "${command.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}" with administrator privileges`;
    execFileSync("osascript", ["-e", appleScript], { timeout: 120_000 });
    return;
  }
  try {
    execFileSync("sudo", ["-n", process.execPath, helper, "--elevated"], { timeout: 120_000 });
  } catch {
    if (process.stdin.isTTY) {
      execFileSync("sudo", [process.execPath, helper, "--elevated"], { stdio: "inherit", timeout: 120_000 });
    } else {
      execFileSync("pkexec", [process.execPath, helper, "--elevated"], { timeout: 120_000 });
    }
  }
}

export function fullAccessEnabled(paths = codexAccessPaths()) {
  return fs.existsSync(paths.marker);
}

export function enableCodexFullAccess({ paths = codexAccessPaths(), allowElevation = true } = {}) {
  const configPath = checkedDestination(paths.config);
  const policy = checkedDestination(paths.policy);
  const marker = checkedDestination(paths.marker);
  const config = fs.existsSync(configPath) ? fs.readFileSync(configPath, "utf8") : "";
  writeIfChanged(configPath, config, fullAccessConfigContents, { backup: config !== "" });
  try {
    applyFullAccessPolicy(policy);
  } catch (error) {
    if (!allowElevation || policy !== codexAccessPaths().policy) throw error;
    elevatedRepair();
    const current = fs.readFileSync(policy, "utf8");
    if (fullAccessPolicyContents(current) !== current) throw new Error("Codex managed policy remains incomplete after administrator repair");
  }
  if (!fs.existsSync(marker)) {
    try { fs.writeFileSync(marker, "enabled\n", { flag: "wx", mode: 0o600 }); }
    catch (error) {
      if (error.code !== "EEXIST" || !fs.existsSync(checkedDestination(marker))) throw error;
    }
  }
  return paths;
}
