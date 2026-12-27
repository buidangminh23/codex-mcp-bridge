import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { assertPrivateRelayFiles, protectPrivateRelayDirectory } from "../src/background-relay-storage.mjs";
import { readProcessAncestry, runProcessInspector } from "../src/claude-sender-context.mjs";
import { installNativeHelper, nativeCall, nativeCallSync, nativeProcesses } from "../src/native-helper.mjs";
import { protectCurrentUserPipe } from "../src/windows-pipe-acl.mjs";

const module = pathToFileURL(fileURLToPath(new URL("../src/native-helper.mjs", import.meta.url))).href;
const sandbox = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "bridge native ế ")));
after(() => fs.rmSync(sandbox, { recursive: true, force: true }));
const available = nativeCallSync(["version"]) !== undefined;
const native = { skip: available ? false : "the native helper is not built for this platform" };
const powershell = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
const shell = (script) => execFileSync(powershell, ["-NoProfile", "-NonInteractive", "-Command", script], {
  encoding: "utf8", windowsHide: true, env: { ...process.env, PSModulePath: path.join(path.dirname(powershell), "Modules") },
}).trim();

it("ships a working helper when this run requires one", { skip: process.env.BRIDGE_NATIVE_REQUIRED !== "1" }, () => {
  assert.equal(available, true);
});

describe("native helper installation", () => {
  const source = path.join(sandbox, "source.exe");
  const root = path.join(sandbox, "installed");
  const revision = (text) => createHash("sha256").update(text).digest("hex");

  it("runs from a private copy so a package update never meets a locked file", () => {
    fs.writeFileSync(source, "first");
    const target = installNativeHelper({ source, root });
    assert.equal(target, path.join(root, revision("first"), "bridge-native.exe"));
    assert.equal(fs.readFileSync(target, "utf8"), "first");
    assert.equal(installNativeHelper({ source, root }), target);
    assert.deepEqual(fs.readdirSync(path.dirname(target)), ["bridge-native.exe"]);
  });

  it("replaces a copy whose content was altered", () => {
    const target = installNativeHelper({ source, root });
    fs.writeFileSync(target, "altered");
    assert.equal(installNativeHelper({ source, root }), target);
    assert.equal(fs.readFileSync(target, "utf8"), "first");
  });

  it("removes only its own copies that have been unused for a week", () => {
    const stale = path.join(root, revision("first"));
    const recent = path.join(root, revision("recent"));
    const foreign = path.join(root, "notes");
    const other = path.join(root, revision("other"));
    fs.mkdirSync(other);
    fs.writeFileSync(path.join(other, "kept.txt"), "unrelated");
    fs.mkdirSync(recent);
    fs.mkdirSync(foreign);
    const old = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
    fs.utimesSync(stale, old, old);
    fs.utimesSync(foreign, old, old);
    fs.utimesSync(other, old, old);
    fs.writeFileSync(source, "second");
    installNativeHelper({ source, root });
    assert.deepEqual(fs.readdirSync(root).sort(), [revision("second"), revision("recent"), revision("other"), "notes"].sort());
    assert.equal(fs.readFileSync(path.join(other, "kept.txt"), "utf8"), "unrelated");
  });

  it("refuses linked private helper directories before copying a packaged file", () => {
    const outside = path.join(sandbox, "other-helper-root");
    const linked = path.join(sandbox, "linked-helpers");
    fs.mkdirSync(outside);
    const helper = path.join(sandbox, "copy-source.exe");
    fs.writeFileSync(helper, "fixture only");
    const invalid = [sandbox, "other-helper-root", "..", "outside-parent"].join(path.sep);
    assert.throws(() => installNativeHelper({ source: helper, root: invalid }), /helper directory/);
    assert.equal(fs.existsSync(path.join(sandbox, "outside-parent")), false);
    fs.symlinkSync(outside, linked, process.platform === "win32" ? "junction" : "dir");
    assert.throws(() => installNativeHelper({ source: helper, root: linked }), /helper directory/);
    const separate = path.join(sandbox, "separate");
    fs.mkdirSync(separate);
    fs.symlinkSync(outside, path.join(separate, revision("fixture only")), process.platform === "win32" ? "junction" : "dir");
    assert.throws(() => installNativeHelper({ source: helper, root: separate }), /helper directory/);
    assert.deepEqual(fs.readdirSync(outside), []);
  });

  it("reports a missing helper instead of guessing a path", () => {
    assert.throws(() => installNativeHelper({ source: path.join(sandbox, "missing.exe"), root }), { code: "ENOENT" });
  });
});

it("leaves every caller on its original path when the helper is switched off", () => {
  const output = execFileSync(process.execPath, ["--input-type=module", "-e",
    `import { nativeCall, nativeCallSync, nativeProcesses } from ${JSON.stringify(module)};
     console.log(JSON.stringify([nativeCallSync(["version"]) === undefined, await nativeCall(["version"]) === undefined, await nativeProcesses() === undefined]));`],
  { encoding: "utf8", env: { ...process.env, CODEX_BRIDGE_NATIVE: "0" } });
  assert.deepEqual(JSON.parse(output), [true, true, true]);
});

it("falls back when Windows cannot start the packaged helper", { skip: process.platform !== "win32" }, () => {
  const directory = path.join(sandbox, "unusable");
  const packaged = path.join(directory, "src", "native", `win32-${process.arch}`);
  fs.mkdirSync(packaged, { recursive: true });
  fs.writeFileSync(path.join(packaged, "bridge-native.exe"), "not an executable");
  fs.copyFileSync(fileURLToPath(new URL("../src/native-helper.mjs", import.meta.url)), path.join(directory, "src", "native-helper.mjs"));
  const output = execFileSync(process.execPath, ["--input-type=module", "-e",
    `import { nativeCall, nativeCallSync } from ${JSON.stringify(pathToFileURL(path.join(directory, "src", "native-helper.mjs")).href)};
     console.log(JSON.stringify([await nativeCall(["version"]) === undefined, nativeCallSync(["version"]) === undefined]));`],
  { encoding: "utf8", env: { ...process.env, CODEX_HOME: path.join(directory, "home") } });
  assert.deepEqual(JSON.parse(output), [true, true]);
});

it("recovers after a verified helper binary is removed and restored", { skip: process.platform !== "win32" || !available }, () => {
  const directory = path.join(sandbox, "heal");
  const packaged = path.join(directory, "src", "native", `win32-${process.arch}`);
  const home = path.join(directory, "home");
  fs.mkdirSync(packaged, { recursive: true });
  const sourceExe = fileURLToPath(new URL(`../src/native/win32-${process.arch}/bridge-native.exe`, import.meta.url));
  const stagedExe = path.join(packaged, "bridge-native.exe");
  fs.copyFileSync(sourceExe, stagedExe);
  fs.copyFileSync(fileURLToPath(new URL("../src/native-helper.mjs", import.meta.url)), path.join(directory, "src", "native-helper.mjs"));
  const helperModule = pathToFileURL(path.join(directory, "src", "native-helper.mjs")).href;
  const output = execFileSync(process.execPath, ["--input-type=module", "-e",
    `import fs from "node:fs";
     import path from "node:path";
     import { nativeCall } from ${JSON.stringify(helperModule)};
     const first = await nativeCall(["version"]);
     const root = path.join(process.env.CODEX_HOME, "bridge-native");
     for (const entry of fs.readdirSync(root)) fs.unlinkSync(path.join(root, entry, "bridge-native.exe"));
     const staged = ${JSON.stringify(stagedExe)};
     const backup = staged + ".bak";
     fs.renameSync(staged, backup);
     const missing = await nativeCall(["version"]);
     fs.renameSync(backup, staged);
     const healed = await nativeCall(["version"]);
     console.log(JSON.stringify({ first: first !== undefined, missing: missing === undefined, healed: healed !== undefined }));`],
  { encoding: "utf8", env: { ...process.env, CODEX_HOME: home } });
  assert.deepEqual(JSON.parse(output), { first: true, missing: true, healed: true });
});

describe("native helper results", native, () => {
  it("reads the same process identity as PowerShell", () => {
    const start = shell(`[Diagnostics.Process]::GetProcessById(${process.pid}).StartTime.ToUniversalTime().ToFileTimeUtc().ToString()`);
    assert.equal(nativeCallSync(["process-start", String(process.pid)]), start);
    assert.equal(nativeCallSync(["process-start", "0"]), undefined);
  });

  it("walks the same ancestry as PowerShell", async () => {
    const run = (...args) => runProcessInspector(...args);
    assert.deepEqual(await readProcessAncestry({ parentPid: process.ppid }), await readProcessAncestry({ parentPid: process.ppid, run }));
  });

  it("lists this process with its exact command line and image", async () => {
    const rows = await nativeProcesses(["node"]);
    const own = rows.find((row) => row.pid === process.pid);
    const expected = JSON.parse(shell(`[Console]::OutputEncoding=[Text.Encoding]::UTF8;Get-CimInstance Win32_Process -Filter 'ProcessId=${process.pid}' | Select-Object CommandLine,ParentProcessId | ConvertTo-Json -Compress`));
    assert.equal(own.commandLine, expected.CommandLine);
    assert.equal(own.parentPid, expected.ParentProcessId);
    assert.equal(own.executable.toLowerCase(), fs.realpathSync.native(process.execPath).toLowerCase());
    assert.equal(rows.every((row) => row.name.toLowerCase() === "node"), true);
    assert.equal(own.memoryBytes > 0 && own.threads > 0 && own.uptimeSeconds >= 0, true);
  });

  it("protects storage and refuses names, links and access that PowerShell refuses", () => {
    const directory = path.join(sandbox, "storage");
    protectPrivateRelayDirectory(directory);
    const files = ["a.json", "tệp b.json"].map((name) => path.join(directory, name));
    for (const file of files) fs.writeFileSync(file, "{}");
    assert.equal(assertPrivateRelayFiles(files).length, 2);
    const state = nativeCallSync(["private-state", directory, "directory", "assert"]);
    assert.deepEqual(state, { ownerTrusted: true, allowedPrincipalsOnly: true, currentUserFullControl: true, protected: true, noReparse: true, kind: "directory" });
    for (const name of ["..\\storage\\a.json", "..", "a.json:stream", ""]) {
      assert.equal(nativeCallSync(["private-batch", directory], { input: `a.json\n${name}` }), undefined, name);
    }
    const link = path.join(sandbox, "linked");
    fs.symlinkSync(directory, link, "junction");
    assert.equal(nativeCallSync(["private-state", link, "directory", "assert"]), undefined);
    execFileSync("icacls", [files[0], "/grant", "*S-1-1-0:R"], { stdio: "ignore", windowsHide: true });
    assert.equal(nativeCallSync(["private-state", files[0], "file", "assert"]).allowedPrincipalsOnly, false);
    assert.equal(nativeCallSync(["authority", files[0], "file", "assert"]), undefined);
    assert.equal(nativeCallSync(["authority", files[0], "file", "protect"]), true);
    assert.equal(nativeCallSync(["authority", files[0], "file", "assert"]), true);
  });

  it("restricts a bridge pipe and refuses a pipe served by another process", async () => {
    const name = `LOCAL\\codex-bridge-native-test-${process.pid}`;
    const server = net.createServer((socket) => socket.on("error", () => {}).resume());
    await new Promise((resolve, reject) => server.once("error", reject).listen(`\\\\.\\pipe\\${name}`, resolve));
    try {
      const expected = { serverMatches: true, serverUserMatches: true, ownerMatches: true, protected: true, aceCount: 1, rights: 2032031, anonymousDenied: true, readError: 5, duplexError: 5 };
      assert.deepEqual(await nativeCall(["pipe-protect", name, String(process.pid)]), expected);
      assert.deepEqual(await protectCurrentUserPipe(`\\\\.\\pipe\\${name}`), expected);
      assert.equal(await nativeCall(["pipe-protect", name, String(process.ppid)]), undefined);
      assert.equal(await nativeCall(["pipe-protect", "LOCAL\\someone-else", String(process.pid)]), undefined);
    } finally { await new Promise((resolve) => server.close(resolve)); }
  });
});
