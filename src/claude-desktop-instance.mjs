import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";
import { homeDir } from "./platform.mjs";

const runFile = promisify(execFile);
export const CLAUDE_DESKTOP_APP_MACOS = "/Applications/Claude.app";
const executable = /^(\/.+\.app)\/Contents\/MacOS\/Claude$/;
const signature = '=anchor apple generic and identifier "com.anthropic.claudefordesktop" and certificate leaf[subject.OU] = "Q6L2SF6YDW"';

export const defaultClaudeDataRoot = (env = process.env) => path.posix.join(homeDir(env), "Library", "Application Support", "Claude");

function dataRoot(args, fallback) {
  const selected = /(?:^|\s)--user-data-dir=(.+?)(?=\s+(?:--|claude:)|\s*$)/.exec(args)?.[1];
  return path.posix.resolve(selected ?? fallback);
}

export async function locateClaudeDesktop(root, { run = runFile, fallback = defaultClaudeDataRoot() } = {}) {
  const read = async (file, args) => (await run(file, args, { shell: false, timeout: 8000, maxBuffer: 4 * 1024 * 1024, encoding: "utf8" })).stdout;
  const wanted = path.posix.resolve(root ?? fallback);
  const primary = wanted === path.posix.resolve(fallback);
  const processes = (await read("/bin/ps", ["-xww", "-o", "pid=,comm="])).split("\n").flatMap((line) => {
    const [, pid, command] = /^\s*(\d+)\s+(.+?)\s*$/.exec(line) ?? [];
    const app = executable.exec(command ?? "")?.[1];
    return app && !app.includes("/Contents/") ? [{ pid: Number(pid), app, command }] : [];
  });
  const windows = [];
  for (const { pid, app, command } of processes) {
    let args;
    try { args = (await read("/bin/ps", ["-ww", "-p", String(pid), "-o", "args="])).trim(); }
    catch { continue; }
    if (args !== command && !args.startsWith(command + " ")) continue;
    windows.push({ pid, app, root: dataRoot(args.slice(command.length), fallback) });
  }
  const matches = windows.filter((window) => window.root === wanted);
  const shared = (app) => windows.filter((window) => window.app === app).length;
  if (!matches.length) {
    if (!primary) return { status: "blocked", reason: "account_window_closed" };
    return shared(CLAUDE_DESKTOP_APP_MACOS) ? { status: "blocked", reason: "app_ambiguous" } : { status: "closed", pid: 0, app: CLAUDE_DESKTOP_APP_MACOS };
  }
  const { pid, app } = matches[0];
  if (matches.length > 1 || shared(app) > 1) return { status: "blocked", reason: "app_ambiguous" };
  if (app !== CLAUDE_DESKTOP_APP_MACOS) {
    try { await read("/usr/bin/codesign", ["--verify", "-R", signature, String(pid)]); }
    catch { return { status: "blocked", reason: "app_unverified" }; }
  }
  return { status: "running", pid, app };
}
