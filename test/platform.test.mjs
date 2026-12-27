import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import {
  IS_WINDOWS,
  PLATFORM_LABEL,
  claudeConfigDir,
  claudeDesktopConfigPath,
  codexDesktopListed,
  codexHome,
  codexThreadUrl,
  homeDir,
  isCodexDesktopRunning,
  openCodexDesktopProject,
  startCodexDesktopIfClosed,
  openThreadInCodexApp,
  isWritableDir,
  launchAgentPath,
  resolveCodexBin,
  resolvePackagedCodexBin,
  resolveCodexDesktopNodeBin,
  resolveWorkspacePath,
  spawnEnv,
} from "../src/platform.mjs";

const realEnv = {
  HOME: process.env.HOME,
  USERPROFILE: process.env.USERPROFILE,
  APPDATA: process.env.APPDATA,
  XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
  CODEX_BRIDGE_REMAP: process.env.CODEX_BRIDGE_REMAP,
  CODEX_BRIDGE_WORKSPACE_ROOTS: process.env.CODEX_BRIDGE_WORKSPACE_ROOTS,
  CODEX_BRIDGE_PATH_MAP: process.env.CODEX_BRIDGE_PATH_MAP,
  CODEX_BRIDGE_WORKER: process.env.CODEX_BRIDGE_WORKER,
  CODEX_BRIDGE_SOURCE_ROOT: process.env.CODEX_BRIDGE_SOURCE_ROOT,
};
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-platform-"));

before(() => {
  process.env.HOME = sandbox;
  process.env.USERPROFILE = sandbox;
  /**
   * On Linux the config path is `${XDG_CONFIG_HOME:-~/.config}`, and a CI
   * runner may well export XDG_CONFIG_HOME outside the sandbox home. Clearing
   * it here is what makes the default path assertion mean the same thing on
   * every machine; the override itself is asserted separately below.
   */
  delete process.env.XDG_CONFIG_HOME;
  /**
   * Windows resolves the config under APPDATA rather than the home directory,
   * and that preference is correct - a roaming profile is where the file
   * genuinely lives. Point APPDATA into the sandbox too, so the assertion
   * below means "follows the environment" on all three platforms instead of
   * silently only testing two.
   */
  process.env.APPDATA = path.join(sandbox, "AppData", "Roaming");
});

after(() => {
  for (const [key, value] of Object.entries(realEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  fs.rmSync(sandbox, { recursive: true, force: true });
});

it("resolves the default Codex directory inside the supplied home even when the process uses another home", () => {
  const host = path.join(sandbox, "host");
  assert.equal(codexHome({ HOME: host, USERPROFILE: host }), path.join(host, ".codex"));
  assert.equal(codexHome({ CODEX_HOME: host }), host);
  assert.equal(codexHome({}), path.join(os.homedir(), ".codex"));
});

describe("Codex Desktop links on Windows", () => {
  const desktop = String.raw`C:\Program Files\WindowsApps\OpenAI.Codex_26.1016.6573.0_x64__2p2nqsd0c76g0\app\ChatGPT.exe`;

  it("opens a task through Start-Process so a successful launch is not reported as a failure", async () => {
    const threadId = "01a15bb7-0f83-7e60-9e06-08b4be53c66a";
    let call;
    const url = await openThreadInCodexApp(threadId, { activate: true, platform: "win32", env: { SystemRoot: "D:\\caller" }, run: async (...args) => { call = args; } });
    assert.equal(url, codexThreadUrl(threadId));
    const root = IS_WINDOWS ? process.env.SystemRoot : "C:\\Windows";
    assert.equal(call[0].toLowerCase(), path.win32.join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe").toLowerCase());
    assert.equal(call[1].at(-2), "-EncodedCommand");
    const script = Buffer.from(call[1].at(-1), "base64").toString("utf16le");
    assert.match(script, /\$ErrorActionPreference='Stop'; Start-Process -FilePath/);
    assert.ok(script.includes(Buffer.from(url, "utf8").toString("base64")));
    assert.ok(!script.includes(url));
    assert.equal(call[2].windowsHide, true);
  });

  it("recognises only the packaged Codex Desktop executable", async () => {
    const chatgpt = String.raw`C:\Program Files\WindowsApps\OpenAI.ChatGPT-Desktop_1.0.0.0_x64__2p2nqsd0c76g0\app\ChatGPT.exe`;
    assert.equal(codexDesktopListed(`${chatgpt}\r\n${desktop}\r\n`), true);
    assert.equal(codexDesktopListed(chatgpt), false);
    assert.equal(codexDesktopListed(String.raw`C:\Users\me\Downloads\ChatGPT.exe`), false);
    assert.equal(codexDesktopListed(""), false);
    assert.equal(await isCodexDesktopRunning({ platform: "win32", env: {}, run: async () => ({ stdout: `${desktop}\n` }) }), true);
    assert.equal(await isCodexDesktopRunning({ platform: "win32", env: {}, run: async () => { throw new Error("powershell missing"); } }), false);
    assert.equal(await isCodexDesktopRunning({ platform: "linux", run: async () => assert.fail("must not probe") }), false);
    assert.equal(await isCodexDesktopRunning({ platform: "darwin", macos: () => true }), true);
  });

  it("starts only the single packaged app after rechecking the caller when the native endpoint is down", async () => {
    const calls = [];
    const options = { platform: "win32", async run(file, args) {
      if (args.at(-1).includes("Get-Process")) return { stdout: "" };
      assert.match(args.at(-1), /Get-AppxPackage -Name OpenAI\.Codex/);
      return { stdout: desktop };
    }, async beforeStart() { calls.push("checked"); }, async launch(file) { calls.push(file); } };
    assert.equal(await startCodexDesktopIfClosed(options), true);
    assert.deepEqual(calls, ["checked", desktop]);
    assert.equal(await startCodexDesktopIfClosed({ ...options, run: async () => ({ stdout: desktop }) }), false);
    assert.equal(await startCodexDesktopIfClosed({ ...options, run: async () => ({ stdout: "C:\\Other\\ChatGPT.exe" }) }), false);
    await assert.rejects(startCodexDesktopIfClosed({ ...options, beforeStart: () => { throw new Error("revoked"); } }), /revoked/);
    assert.deepEqual(calls, ["checked", desktop]);
  });

  it("starts the installed macOS app without a prompt or a project argument", async () => {
    const calls = [];
    const opts = { platform: "darwin", installed: () => true, running: () => false,
      beforeStart: () => calls.push("checked"), run: (file, args) => calls.push([file, args]) };
    assert.equal(await startCodexDesktopIfClosed(opts), true);
    assert.equal(await startCodexDesktopIfClosed({ ...opts, running: () => true }), false);
    assert.equal(await startCodexDesktopIfClosed({ ...opts, installed: () => false }), false);
    assert.equal(await startCodexDesktopIfClosed({ ...opts, platform: "linux" }), false);
    assert.deepEqual(calls, ["checked", ["/usr/bin/open", ["-a", "/Applications/ChatGPT.app"]]]);
  });

  it("passes the selected project as one literal argument to a verified running Windows Desktop", async () => {
    const cwd = fs.realpathSync.native(fs.mkdtempSync(path.join(sandbox, "A & B $(label) ' ")));
    const calls = [];
    let checked = false;
    await openCodexDesktopProject(cwd, {
      platform: "win32", timeoutMs: 4321,
      beforeOpen() { assert.equal(calls.length, 1); checked = true; },
      async run(...args) {
        calls.push(args);
        if (calls.length === 1) return { stdout: `C:\\Unrelated\\ChatGPT.exe\r\n${desktop}\r\n${desktop}\r\n` };
        assert.equal(checked, true);
      },
    });
    assert.equal(calls.length, 2);
    assert.match(calls[0][0], /WindowsPowerShell\\v1\.0\\powershell\.exe$/i);
    assert.ok(!calls[0][1].join(" ").includes(cwd));
    assert.equal(calls[1][0], desktop);
    assert.deepEqual(calls[1][1], ["--open-project", cwd]);
    assert.equal(calls[1][2].shell, false);
    for (const [, , options] of calls) {
      assert.ok(options.timeout > 0 && options.timeout <= 4321);
      assert.equal(options.windowsHide, true);
    }
  });

  it("never launches an unverified, ambiguous or stale Windows Desktop destination", async () => {
    const cwd = fs.realpathSync.native(sandbox);
    for (const stdout of ["", "C:\\Other\\ChatGPT.exe", `${desktop}\n${desktop.replace("x64", "arm64")}`]) {
      let calls = 0;
      await assert.rejects(openCodexDesktopProject(cwd, {
        platform: "win32", run: async () => { calls++; return { stdout }; },
      }), /single running packaged/);
      assert.equal(calls, 1);
    }
    let called = 0;
    const run = async () => { called++; return { stdout: desktop }; };
    await assert.rejects(openCodexDesktopProject(cwd, {
      platform: "win32", run, beforeOpen: () => { throw new Error("Sender changed"); },
    }), /Sender changed/);
    await assert.rejects(openCodexDesktopProject(cwd, { platform: "win32", run, timeoutMs: 0 }), /deadline/);
    for (const target of ["", ".", path.parse(cwd).root, cwd + path.sep + "..", cwd + "\n", cwd + " "]) {
      await assert.rejects(openCodexDesktopProject(target, { platform: "win32", run }), /exact local project/);
    }
    assert.equal(called, 1);
  });

  it("targets the running macOS Desktop application explicitly and refuses unsupported hosts", async () => {
    const cwd = fs.realpathSync.native(sandbox);
    const calls = [];
    const run = async (...args) => { calls.push(args); };
    await openCodexDesktopProject(cwd, { platform: "darwin", macos: () => true, run });
    assert.equal(calls[0][0], "/usr/bin/open");
    assert.deepEqual(calls[0][1], ["-a", "/Applications/ChatGPT.app", cwd]);
    assert.equal(calls[0][2].shell, false);
    for (const platform of ["darwin", "linux"]) {
      await assert.rejects(openCodexDesktopProject(cwd, { platform, macos: () => false, run }), /running Codex Desktop/);
    }
    assert.equal(calls.length, 1);
  });
});

describe("platform facts", () => {
  it("labels the platform it is running on", () => {
    assert.ok(["macOS", "Windows", "Linux"].includes(PLATFORM_LABEL) || PLATFORM_LABEL === process.platform);
  });

  it("builds codex deep links", () => {
    assert.equal(codexThreadUrl("01a0-beef"), "codex://threads/01a0-beef");
  });

  it("points at the Claude Desktop config for this OS", () => {
    const cfg = claudeDesktopConfigPath();
    assert.ok(path.isAbsolute(cfg));
    assert.equal(path.basename(cfg), "claude_desktop_config.json");
    assert.ok(cfg.startsWith(sandbox), "the config path must follow the home directory");
  });

  it(
    "lets XDG_CONFIG_HOME override the Linux config location",
    { skip: process.platform === "linux" ? false : "XDG only applies to the Linux branch" },
    () => {
      process.env.XDG_CONFIG_HOME = path.join(sandbox, "xdg");
      try {
        assert.equal(
          claudeDesktopConfigPath(),
          path.join(sandbox, "xdg", "Claude", "claude_desktop_config.json"),
        );
      } finally {
        delete process.env.XDG_CONFIG_HOME;
      }
    },
  );

  it("names the LaunchAgent plist under the user's LaunchAgents", () => {
    assert.equal(path.basename(launchAgentPath()), "com.codex-mcp-bridge.app-server.plist");
  });

  /**
   * MCP servers are spawned with a trimmed PATH, and the macOS/Linux `codex`
   * launcher is a Node script with a `#!/usr/bin/env node` shebang - so a child
   * process without node on PATH dies at the shebang before it runs a line.
   */
  it("puts the running node directory on the PATH it hands to children", () => {
    const env = spawnEnv();
    const separator = IS_WINDOWS ? ";" : ":";
    const dirs = env.PATH.split(separator);
    assert.ok(dirs.includes(path.dirname(process.execPath)), "node's own directory is missing from PATH");
    assert.equal(new Set(dirs).size, dirs.length, "PATH contains duplicate entries");
  });

  it("keeps extra environment entries passed to it", () => {
    assert.equal(spawnEnv({ CODEX_BRIDGE_TEST: "1" }).CODEX_BRIDGE_TEST, "1");
  });

  /**
   * The probe order decides which codex build spawns the app-server, and the
   * wrong build writes the same ~/.codex sqlite state as the desktop app.
   * An explicit override has to win over every guessed location.
   */
  it("prefers an explicit codex path over the probe order", () => {
    const explicit = path.join(sandbox, "codex-explicit");
    fs.writeFileSync(explicit, "#!/bin/sh\n", { mode: 0o755 });
    assert.equal(resolveCodexBin(explicit), explicit);
  });

  it("ignores an override that is not runnable", () => {
    const missing = path.join(sandbox, "definitely-not-here");
    assert.notEqual(resolveCodexBin(missing), missing);
  });

  it("validates configured executable paths while preserving external installations", () => {
    const directory = path.join(sandbox, "external install", "custom cli.exe");
    const executable = path.join(sandbox, "external install", "custom executable.exe");
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(executable, "fixture", { mode: 0o755 });
    const options = { env: {}, candidates: [], packaged: () => null };
    assert.equal(resolveCodexBin(executable, options), executable);
    assert.equal(resolveCodexBin(undefined, { ...options, env: { CODEX_BIN: executable } }), executable);
    for (const candidate of [directory, `${executable}\0suffix`, Buffer.from(executable), 123, ""]) {
      assert.equal(resolveCodexBin(candidate, options), "codex");
    }
  });

  it("uses the supplied Windows environment without leaking host discovery paths", () => {
    const directory = path.join(sandbox, "supplied-windows");
    const native = path.join(directory, "codex.exe");
    const override = path.join(directory, "explicit.exe");
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(native, "fixture", { mode: 0o755 });
    fs.writeFileSync(override, "fixture", { mode: 0o755 });
    const options = { platform: "win32", env: { PATH: `${path.join(sandbox, "missing-path")};${directory}` }, packaged: () => null };
    assert.equal(resolveCodexBin(undefined, options), native);
    assert.equal(resolveCodexBin(undefined, { ...options, env: { Path: options.env.PATH } }), native);
    assert.equal(resolveCodexBin(undefined, { ...options, env: { ...options.env, CODEX_CLI_PATH: override } }), override);
    const inspected = [];
    assert.equal(resolveCodexBin(undefined, { platform: "win32", env: {}, runnable: candidate => { inspected.push(candidate); return false; }, packaged: () => null }), "codex");
    assert.deepEqual(inspected, []);
  });

  it("prefers the executable packaged beside an npm shim over the shim", () => {
    const directory = path.join(sandbox, "npm-shim");
    const shim = path.join(directory, "codex.cmd");
    const manifest = path.join(directory, "node_modules", "@openai", "codex", "package.json");
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(shim, "fixture");
    const resolve = packaged => resolveCodexBin(undefined, { platform: "win32", env: {}, candidates: [shim], runnable: candidate => candidate === shim, packaged });
    assert.equal(resolve(value => value.manifest === manifest ? "native.exe" : null), "native.exe");
    assert.equal(resolve(() => null), shim);
  });

  it("skips incomplete Windows updates and rediscovers the replacement executable", () => {
    const local = path.join(sandbox, "update-local");
    const root = path.join(local, "OpenAI", "Codex", "bin");
    const older = path.join(root, "version-1", "codex.exe");
    const newer = path.join(root, "version-2", "codex.exe");
    const malformed = path.join(root, "version-3", "codex.exe");
    fs.mkdirSync(path.dirname(older), { recursive: true });
    fs.mkdirSync(path.dirname(newer), { recursive: true });
    fs.mkdirSync(malformed, { recursive: true });
    fs.writeFileSync(older, "fixture", { mode: 0o755 });
    fs.utimesSync(path.dirname(older), 1000, 1000);
    fs.utimesSync(path.dirname(newer), 2000, 2000);
    fs.utimesSync(path.dirname(malformed), 3000, 3000);
    const options = { platform: "win32", env: { LOCALAPPDATA: local }, packaged: () => null };
    assert.equal(resolveCodexBin(undefined, options), older);
    fs.writeFileSync(newer, "replacement", { mode: 0o755 });
    assert.equal(resolveCodexBin(undefined, options), newer);
  });

  it(
    "finds the versioned Codex Desktop binary on Windows",
    { skip: IS_WINDOWS ? false : "Windows Codex Desktop path regression" },
    () => {
      const binary = path.join(sandbox, "AppData", "Local", "OpenAI", "Codex", "bin", "version-1", "codex.exe");
      fs.mkdirSync(path.dirname(binary), { recursive: true });
      fs.writeFileSync(binary, "");
      const previous = {
        LOCALAPPDATA: process.env.LOCALAPPDATA,
        CODEX_BIN: process.env.CODEX_BIN,
        CODEX_CLI_PATH: process.env.CODEX_CLI_PATH,
      };
      process.env.LOCALAPPDATA = path.join(sandbox, "AppData", "Local");
      delete process.env.CODEX_BIN;
      delete process.env.CODEX_CLI_PATH;
      try {
        assert.equal(resolveCodexBin(), binary);
      } finally {
        for (const [key, value] of Object.entries(previous)) {
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        }
      }
    },
  );
});

describe("Claude Code config directory", () => {
  const options = { home: sandbox, platform: "win32" };
  const defaultDir = path.join(sandbox, ".claude");
  const relocatedDir = path.join(sandbox, "relocated profile");
  const worker = { CODEX_BRIDGE_WORKER: "1" };

  it("prefers an explicit process setting and keeps the default for an empty setting", () => {
    const readWindowsUserSetting = () => assert.fail("must not read the Windows setting");
    assert.equal(claudeConfigDir({ ...options, env: { ...worker, CLAUDE_CONFIG_DIR: relocatedDir }, readWindowsUserSetting }), relocatedDir);
    assert.equal(claudeConfigDir({ ...options, env: { ...worker, CLAUDE_CONFIG_DIR: "" }, readWindowsUserSetting }), defaultDir);
  });

  it("consults the Windows user setting only for supervised Windows workers when the process setting is absent", () => {
    assert.equal(claudeConfigDir({ ...options, env: worker, readWindowsUserSetting: (...args) => {
      assert.deepEqual(args, []);
      return relocatedDir;
    } }), relocatedDir);
    assert.equal(claudeConfigDir({ ...options, env: worker, readWindowsUserSetting: () => "" }), defaultDir);
    const readWindowsUserSetting = () => assert.fail("must not read the Windows setting");
    assert.equal(claudeConfigDir({ ...options, env: {}, readWindowsUserSetting }), defaultDir);
    assert.equal(claudeConfigDir({ ...options, platform: "linux", env: worker, readWindowsUserSetting }), defaultDir);
  });
});

describe("packaged Codex binary discovery", () => {
  it("resolves each official platform package from the optional Codex dependency", () => {
    for (const [platform, arch, target] of [
      ["win32", "x64", "x86_64-pc-windows-msvc"],
      ["win32", "arm64", "aarch64-pc-windows-msvc"],
      ["darwin", "x64", "x86_64-apple-darwin"],
      ["darwin", "arm64", "aarch64-apple-darwin"],
      ["linux", "x64", "x86_64-unknown-linux-musl"],
      ["linux", "arm64", "aarch64-unknown-linux-musl"],
      ["android", "arm64", "aarch64-unknown-linux-musl"],
    ]) {
      const packagePlatform = platform === "android" ? "linux" : platform;
      const codexManifest = path.join(sandbox, "bridge", "node_modules", "@openai", "codex", "package.json");
      const nativeRoot = path.join(path.dirname(codexManifest), "node_modules", "@openai", `codex-${packagePlatform}-${arch}`);
      const binary = path.join(nativeRoot, "vendor", target, "bin", platform === "win32" ? "codex.exe" : "codex");
      const resolved = resolvePackagedCodexBin({
        platform,
        arch,
        resolvePackage(specifier, from) {
          if (specifier === "@openai/codex/package.json") return codexManifest;
          if (from === codexManifest && specifier === `@openai/codex-${packagePlatform}-${arch}/package.json`) return path.join(nativeRoot, "package.json");
          throw new Error("Package is not hoisted");
        },
        exists: (candidate) => candidate === binary,
      });
      assert.equal(resolved, binary, `${platform}/${arch}`);
    }
  });

  it("finds a hoisted platform package even when the wrapper package is absent", () => {
    const nativeRoot = path.join(sandbox, "node_modules", "@openai", "codex-win32-x64");
    const binary = path.join(nativeRoot, "vendor", "x86_64-pc-windows-msvc", "bin", "codex.exe");
    assert.equal(resolvePackagedCodexBin({
      platform: "win32",
      arch: "x64",
      resolvePackage(specifier, from) {
        assert.ok(from.startsWith("file:"));
        if (specifier === "@openai/codex-win32-x64/package.json") return path.join(nativeRoot, "package.json");
        throw new Error("Missing wrapper");
      },
      exists: (candidate) => candidate === binary,
    }), binary);
  });

  it("supports the official legacy vendor directory when the platform package is absent", () => {
    const codexRoot = path.join(sandbox, "node_modules", "@openai", "codex");
    const binary = path.join(codexRoot, "vendor", "aarch64-apple-darwin", "bin", "codex");
    assert.equal(resolvePackagedCodexBin({
      platform: "darwin",
      arch: "arm64",
      resolvePackage(specifier) {
        if (specifier === "@openai/codex/package.json") return path.join(codexRoot, "package.json");
        throw new Error("Missing optional package");
      },
      exists: (candidate) => candidate === binary,
    }), binary);
  });

  it("returns no binary for unsupported systems, missing packages, or absent executables", () => {
    for (const [platform, arch] of [["freebsd", "x64"], ["win32", "ia32"], ["linux", "riscv64"]]) {
      assert.equal(resolvePackagedCodexBin({ platform, arch, resolvePackage: () => assert.fail("must not resolve unsupported packages") }), null);
    }
    assert.equal(resolvePackagedCodexBin({ platform: "win32", arch: "x64", resolvePackage: () => { throw new Error("Missing"); } }), null);
    assert.equal(resolvePackagedCodexBin({
      platform: "win32",
      arch: "x64",
      resolvePackage: () => path.join(sandbox, "missing-package", "package.json"),
      exists: () => false,
    }), null);
  });

  it("preserves explicit and installed native binaries ahead of the optional dependency", () => {
    const options = {
      platform: "win32",
      env: { CODEX_BIN: "configured.exe" },
      candidates: ["desktop.exe", "standalone.exe"],
      runnable: () => true,
      packaged: () => assert.fail("must preserve the installed native binary"),
    };
    assert.equal(resolveCodexBin("explicit.exe", options), "explicit.exe");
    assert.equal(resolveCodexBin(undefined, options), "configured.exe");
    assert.equal(resolveCodexBin(undefined, { ...options, env: {} }), "desktop.exe");
  });

  it("uses native packaged Codex before Windows command shims", () => {
    const options = {
      platform: "win32",
      arch: "arm64",
      env: {},
      candidates: ["global.cmd", "path.BAT"],
      runnable: () => true,
      packaged: ({ platform, arch }) => {
        assert.equal(platform, "win32");
        assert.equal(arch, "arm64");
        return "packaged.exe";
      },
    };
    assert.equal(resolveCodexBin("explicit.cmd", options), "packaged.exe");
    assert.equal(resolveCodexBin(undefined, { ...options, candidates: ["global.cmd", "path-native.exe"] }), "path-native.exe");
    assert.equal(resolveCodexBin(undefined, { ...options, packaged: () => null }), "global.cmd");
    assert.equal(resolveCodexBin(undefined, { ...options, packaged: () => null, runnable: () => false }), "codex");
  });
});

describe("workspace resolution", () => {
  it("finds sibling projects beside the original source when running a snapshot worker", () => {
    const sourceRoot = path.join(sandbox, "original", "bridge");
    const project = path.join(sandbox, "original", "snapshot-sibling");
    fs.mkdirSync(project, { recursive: true });
    process.env.CODEX_BRIDGE_WORKER = "1";
    process.env.CODEX_BRIDGE_SOURCE_ROOT = sourceRoot;
    try {
      assert.equal(resolveWorkspacePath("/Volumes/Shared/snapshot-sibling").path, project);
      process.env.CODEX_BRIDGE_WORKSPACE_ROOTS = path.join(sandbox, "explicit-roots");
      assert.throws(() => resolveWorkspacePath("/Volumes/Shared/snapshot-sibling"), /No usable working directory/);
    } finally {
      for (const key of ["CODEX_BRIDGE_WORKER", "CODEX_BRIDGE_SOURCE_ROOT", "CODEX_BRIDGE_WORKSPACE_ROOTS"]) {
        if (realEnv[key] === undefined) delete process.env[key];
        else process.env[key] = realEnv[key];
      }
    }
  });

  it("returns an absolute path for a relative workspace", () => {
    assert.equal(resolveWorkspacePath(".").path, process.cwd());
  });

  it("refuses a regular file as a workspace", () => {
    const file = path.join(sandbox, "workspace-file");
    fs.writeFileSync(file, "text");
    assert.equal(isWritableDir(file), false);
    assert.throws(() => resolveWorkspacePath(file), /No usable working directory/);
  });

  it("accepts a directory that exists and is writable", () => {
    const workspace = resolveWorkspacePath(sandbox);
    assert.equal(workspace.path, sandbox);
    assert.equal(workspace.remapped, false);
    assert.equal(workspace.writable, true);
    assert.equal(workspace.note, null);
  });

  it("passes an empty path straight through", () => {
    assert.equal(resolveWorkspacePath("").path, "");
  });

  /**
   * Handing Codex a directory that does not exist opens the thread somewhere
   * wrong and only shows up much later, so this fails loudly instead.
   */
  it("fails loudly when no candidate directory exists", () => {
    assert.throws(
      () => resolveWorkspacePath(path.join(sandbox, "no", "such", "place")),
      /No usable working directory/,
    );
  });

  it("reports the checkout it could not write to", () => {
    assert.equal(isWritableDir(sandbox), true);
    assert.equal(isWritableDir(path.join(sandbox, "missing")), false);
  });

  /**
   * The same project sits at D:\X on Windows, /Volumes/<label>/X through the
   * NTFS mount on macOS (read-only there) and a native checkout under $HOME.
   * A brief written on one machine quotes a path the other cannot use.
   */
  it(
    "remaps a Windows-share path onto the local checkout",
    { skip: IS_WINDOWS ? "the remap targets POSIX homes" : false },
    () => {
      const project = path.join(sandbox, "shared-project");
      fs.mkdirSync(project, { recursive: true });

      const workspace = resolveWorkspacePath("/Volumes/Shared/shared-project");
      assert.equal(workspace.path, project);
      assert.equal(workspace.remapped, true);
      assert.equal(workspace.writable, true);
      assert.match(workspace.note, /cwd remapped/);
    },
  );

  it(
    "remaps a drive-letter path the same way",
    { skip: IS_WINDOWS ? "the remap targets POSIX homes" : false },
    () => {
      fs.mkdirSync(path.join(sandbox, "nested-project"), { recursive: true });
      const workspace = resolveWorkspacePath("D:\\nested-project");
      assert.equal(workspace.path, path.join(sandbox, "nested-project"));
      assert.equal(workspace.remapped, true);
    },
  );

  /**
   * The bridge's own checkout tells us where this user keeps projects, so a
   * sibling of the bridge is found without anybody configuring a thing. This
   * is what replaced a hardcoded directory name in the source, and it asserts
   * against the real repo rather than a fixture: the bridge is always a
   * sibling of itself.
   */
  it(
    "finds a project sitting next to the bridge's own checkout",
    { skip: IS_WINDOWS ? "the remap targets POSIX homes" : false },
    () => {
      const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
      const workspace = resolveWorkspacePath(`/Volumes/Shared/${path.basename(repoRoot)}`);
      assert.equal(workspace.path, repoRoot, "the sibling lookup should have found this repo");
      assert.equal(workspace.remapped, true);
      assert.ok(!workspace.path.startsWith(sandbox), "HOME does not contain it, so this came from the derived root");
    },
  );

  it("lets CODEX_BRIDGE_WORKSPACE_ROOTS take over the search order", () => {
    const first = path.join(sandbox, "roots", "first");
    const second = path.join(sandbox, "roots", "second");
    fs.mkdirSync(path.join(second, "only-here"), { recursive: true });
    fs.mkdirSync(path.join(first, "in-both"), { recursive: true });
    fs.mkdirSync(path.join(second, "in-both"), { recursive: true });

    process.env.CODEX_BRIDGE_WORKSPACE_ROOTS = [first, second].join(path.delimiter);
    try {
      assert.equal(resolveWorkspacePath("/Volumes/Shared/only-here").path, path.join(second, "only-here"));
      assert.equal(resolveWorkspacePath("\\\\server\\share\\only-here").path, path.join(second, "only-here"));
      assert.equal(
        resolveWorkspacePath("/Volumes/Shared/in-both").path,
        path.join(first, "in-both"),
        "the configured order decides, not the filesystem",
      );
      assert.throws(() => resolveWorkspacePath("/Volumes/Shared/in-both", { requireUnique: true }), /Multiple usable workspace/);
      assert.equal(resolveWorkspacePath("/Volumes/Shared/only-here", { requireUnique: true }).path, path.join(second, "only-here"));
    } finally {
      delete process.env.CODEX_BRIDGE_WORKSPACE_ROOTS;
    }
  });

  it("applies an explicit path map before trusting a stale writable alias", () => {
    const alias = path.join(sandbox, "stale-alias");
    const target = path.join(sandbox, "real-project");
    fs.mkdirSync(alias, { recursive: true });
    fs.mkdirSync(path.join(target, "src"), { recursive: true });

    process.env.CODEX_BRIDGE_PATH_MAP = JSON.stringify({ [alias]: target });
    try {
      const workspace = resolveWorkspacePath(path.join(alias, "src"));
      assert.equal(workspace.path, path.join(target, "src"));
      assert.equal(workspace.remapped, true);
      assert.match(workspace.note, /CODEX_BRIDGE_PATH_MAP/);
    } finally {
      delete process.env.CODEX_BRIDGE_PATH_MAP;
    }
  });

  /**
   * No volume label or drive letter is blessed: the shape of the path is the
   * whole signal, so a setup with any label on any of these mount roots works
   * without configuring a thing.
   */
  it(
    "recognises any drive letter and any attached volume",
    { skip: IS_WINDOWS ? "the remap targets POSIX homes" : false },
    () => {
      const project = path.join(sandbox, "any-root-project");
      fs.mkdirSync(project, { recursive: true });
      for (const quoted of [
        "D:\\any-root-project",
        "z:/any-root-project",
        "/Volumes/Whatever Label/any-root-project",
        "/mnt/data/any-root-project",
        "/media/someone/backup/any-root-project",
      ]) {
        const workspace = resolveWorkspacePath(quoted);
        assert.equal(workspace.path, project, `${quoted} was not recognised as a foreign root`);
        assert.equal(workspace.remapped, true);
      }
    },
  );

  /**
   * Rewriting a path this machine can already write to would be guessing over
   * an explicit instruction - the input wins whenever it is usable, and that
   * is what makes recognising every volume safe rather than reckless.
   */
  it(
    "keeps a usable path exactly as given",
    { skip: IS_WINDOWS ? "the remap targets POSIX homes" : false },
    () => {
      const decoy = path.join(sandbox, "both-places");
      const real = path.join(sandbox, "volumes", "Scratch", "both-places");
      fs.mkdirSync(decoy, { recursive: true });
      fs.mkdirSync(real, { recursive: true });

      process.env.CODEX_BRIDGE_WORKSPACE_ROOTS = sandbox;
      try {
        const workspace = resolveWorkspacePath(real);
        assert.equal(workspace.path, real, "a writable path must not be rewritten to a same-named sibling");
        assert.equal(workspace.remapped, false);
      } finally {
        delete process.env.CODEX_BRIDGE_WORKSPACE_ROOTS;
      }
    },
  );

  it("does not remap at all when CODEX_BRIDGE_REMAP is off", () => {
    fs.mkdirSync(path.join(sandbox, "opt-out"), { recursive: true });
    process.env.CODEX_BRIDGE_REMAP = "0";
    try {
      assert.throws(() => resolveWorkspacePath("/Volumes/Anything/opt-out"), /No usable working directory/);
    } finally {
      delete process.env.CODEX_BRIDGE_REMAP;
    }
  });

  it("leaves unrelated absolute paths alone", () => {
    const other = path.join(sandbox, "elsewhere");
    fs.mkdirSync(other, { recursive: true });
    const workspace = resolveWorkspacePath(other);
    assert.equal(workspace.path, other);
    assert.equal(workspace.remapped, false);
  });
});

describe("resolveCodexDesktopNodeBin", () => {
  const runtimeDir = path.join(sandbox, "runtimes");

  const stub = (name) => {
    const target = path.join(runtimeDir, name);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, "#!/bin/sh\nexit 0\n");
    fs.chmodSync(target, 0o755);
    return target;
  };

  /**
   * The resolver names the binary from the platform it is told about, not the
   * one running the suite, so a bundle written for the host would miss on
   * every cross-platform case. Writing both names keeps each assertion about
   * the rung that was chosen rather than about the runner's file extension.
   */
  const bundle = (label, platform = "darwin") => {
    const resourcesDir = path.join(runtimeDir, label, "Contents", "Resources");
    const binDir = path.join(resourcesDir, "cua_node", "bin");
    fs.mkdirSync(binDir, { recursive: true });
    let target = "";
    for (const name of ["node", "node.exe"]) {
      const candidate = path.join(binDir, name);
      fs.writeFileSync(candidate, "#!/bin/sh\nexit 0\n");
      fs.chmodSync(candidate, 0o755);
      if (name === (platform === "win32" ? "node.exe" : "node")) target = candidate;
    }
    return { resourcesDir, target };
  };

  it("prefers the explicit runtime over every discovered one", () => {
    const explicit = stub("explicit-node");
    const { resourcesDir } = bundle("explicit-case");
    const runtime = resolveCodexDesktopNodeBin(explicit, {
      env: { CODEX_NATIVE_RELAY_NODE: stub("env-node") },
      platform: "darwin",
      resourcesDir,
    });
    assert.equal(runtime.path, explicit);
    assert.equal(runtime.source, "explicit");
  });

  it("honours CODEX_NATIVE_RELAY_NODE on every platform", () => {
    const override = stub("override-node");
    for (const platform of ["darwin", "win32", "linux"]) {
      const runtime = resolveCodexDesktopNodeBin(undefined, {
        env: { CODEX_NATIVE_RELAY_NODE: override },
        platform,
        resourcesDir: path.join(runtimeDir, "absent"),
      });
      assert.equal(runtime.path, override, platform);
      assert.equal(runtime.source, "CODEX_NATIVE_RELAY_NODE", platform);
    }
  });

  it("falls back to the Codex Desktop bundle on macOS", () => {
    const { resourcesDir, target } = bundle("bundle-case");
    const runtime = resolveCodexDesktopNodeBin(undefined, { env: {}, platform: "darwin", resourcesDir });
    assert.equal(runtime.path, target);
    assert.equal(runtime.source, "Codex Desktop bundle");
  });

  it("prefers the runtime the app itself declares over the default bundle path", () => {
    const declared = stub("declared-node");
    const { resourcesDir } = bundle("declared-case");
    const runtime = resolveCodexDesktopNodeBin(undefined, {
      env: { CODEX_MCP_NODE_PATH: declared },
      platform: "darwin",
      resourcesDir,
    });
    assert.equal(runtime.path, declared);
    assert.equal(runtime.source, "CODEX_MCP_NODE_PATH");
  });

  it("resolves the bundle relative to CODEX_ELECTRON_RESOURCES_PATH before the default location", () => {
    const relocated = bundle("relocated-case");
    const fallback = bundle("default-case");
    const runtime = resolveCodexDesktopNodeBin(undefined, {
      env: { CODEX_ELECTRON_RESOURCES_PATH: relocated.resourcesDir },
      platform: "darwin",
      resourcesDir: fallback.resourcesDir,
    });
    assert.equal(runtime.path, relocated.target);
    assert.equal(runtime.source, "CODEX_ELECTRON_RESOURCES_PATH");
  });

  /**
   * The vendor rungs exist because macOS rejects a foreign code-signing
   * identity on its native tools pipe. No other platform was measured to do
   * that, and Windows already runs the relay under the user's own Node, so
   * this asserts the patch cannot quietly move a working install onto a
   * binary nobody has tested there.
   */
  it("ignores the vendor runtimes off macOS even when the app variables are set", () => {
    const declared = stub("windows-declared-node");
    const { resourcesDir } = bundle("off-macos-case", "win32");
    for (const platform of ["win32", "linux"]) {
      const runtime = resolveCodexDesktopNodeBin(undefined, {
        env: {
          CODEX_MCP_NODE_PATH: declared,
          CODEX_BROWSER_USE_NODE_PATH: declared,
          CODEX_ELECTRON_RESOURCES_PATH: resourcesDir,
        },
        platform,
        resourcesDir,
      });
      assert.equal(runtime.path, process.execPath, platform);
      assert.equal(runtime.source, "process.execPath", platform);
    }
  });

  it("skips candidates that do not exist and reports the running runtime last", () => {
    const runtime = resolveCodexDesktopNodeBin(path.join(runtimeDir, "missing-explicit"), {
      env: { CODEX_NATIVE_RELAY_NODE: path.join(runtimeDir, "missing-env") },
      platform: "darwin",
      resourcesDir: path.join(runtimeDir, "missing-bundle"),
    });
    assert.equal(runtime.path, process.execPath);
    assert.equal(runtime.source, "process.execPath");
  });
});

it("percent-encodes the thread id before opening a codex:// link", async () => {
  const calls = [];
  const url = await openThreadInCodexApp("a b&c\"d", { platform: "win32", env: { SystemRoot: "C:\\Windows" }, run: async (...args) => { calls.push(args); } });
  assert.equal(url, "codex://threads/a%20b%26c%22d");
  assert.equal(calls.length, 1);
  await assert.rejects(openThreadInCodexApp("", { platform: "win32", run: async () => {} }), /thread id is required/);
});

 it("refuses silent Windows navigation without launching a URI or changing focus", async () => {
   await assert.rejects(openThreadInCodexApp("task", {
     activate: false, platform: "win32", run: async () => assert.fail("must not launch Windows navigation"),
   }), { code: "BACKGROUND_NAVIGATION_UNAVAILABLE" });
 });

it("uses the Windows profile as home even when HOME points elsewhere", () => {
  const env = { HOME: "/tools/home", USERPROFILE: "/profiles/user" };
  assert.equal(homeDir(env, "win32"), "/profiles/user");
  for (const platform of ["darwin", "linux"]) assert.equal(homeDir(env, platform), "/tools/home");
  assert.equal(homeDir({ HOME: "/tools/home" }, "win32"), "/tools/home");
  assert.equal(homeDir({ USERPROFILE: "/profiles/user", HOME: "" }, "linux"), "/profiles/user");
  assert.equal(homeDir({}), os.homedir());
});
