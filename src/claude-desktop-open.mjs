import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { setTimeout as sleep } from "node:timers/promises";
import { locateClaudeDesktop } from "./claude-desktop-instance.mjs";
import { windowsPowerShell } from "./platform.mjs";

const runFile = promisify(execFile);
const helper = extension => fileURLToPath(new URL("./claude-desktop-handshake." + extension, import.meta.url));
const noncePattern = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;

export function handshakeText(nonce) {
  if (typeof nonce !== "string" || !noncePattern.test(nonce)) throw new Error("Invalid Desktop handshake id.");
  return "[Codex Bridge " + nonce + "] Reply only READY. Do not use tools or change files.";
}

// Claude Desktop keeps at most 14,336 characters of a linked prompt, and Windows
// limits a whole command line to 32,767. Longer briefs travel in a file.
export const fitsClaudeLink = text => text.length <= 14000 && encodeURIComponent(text).length <= 30000;

export async function openClaudeDesktop({ prompt, ...input }, dependencies = {}) {
  if (prompt === undefined) return submitClaudeDesktop(input, dependencies);
  if (typeof prompt !== "string" || !fitsClaudeLink(prompt) || !prompt.endsWith(`Bridge request ${input.nonce}]`)) throw new Error("Invalid first message for Claude Desktop.");
  const directory = await mkdtemp(path.join(dependencies.temporary ?? os.tmpdir(), "claude-first-message-"));
  try {
    const promptFile = path.join(directory, "prompt.txt");
    await writeFile(promptFile, prompt, { mode: 0o600, flag: "wx" });
    return await submitClaudeDesktop({ ...input, prompt, promptFile }, dependencies);
  } finally {
    await rm(directory, { recursive: true, force: true, maxRetries: 5 });
  }
}

async function submitClaudeDesktop({ cwd, nonce, verify, root, resume = false, prompt, promptFile }, { platform = process.platform, run = runFile, locate = locateClaudeDesktop, pause = sleep } = {}) {
  const marker = prompt ?? handshakeText(nonce);
  const windows = platform === "win32";
  if (!windows && platform !== "darwin") return { status: "blocked", reason: "desktop_platform_unsupported" };
  if (!(windows ? path.win32 : path.posix).isAbsolute(cwd) || /[\x00-\x1f]/.test(cwd)) throw new Error("Invalid Claude project directory.");
  const call = async (file, args, timeout = 16000) => {
    const { stdout } = await run(file, args, { windowsHide: true, shell: false, timeout, maxBuffer: 4096, encoding: "utf8" });
    const result = JSON.parse(stdout);
    if (typeof result?.reason !== "string" || !/^[a-z_]{1,80}$/.test(result.reason) || !["ready", "opened", "submitted", "uncertain", "blocked"].includes(result.status)) {
      throw new Error("Unrecognized Desktop handshake result.");
    }
    return result;
  };
  let submit, windowId;
  if (windows) {
    if (root !== undefined && (typeof root !== "string" || !/^[a-zA-Z]:[\\/]/.test(root) || /[\x00-\x1f]/.test(root))) {
      throw new Error("Invalid Claude data directory.");
    }
    const rootArgs = root !== undefined ? ["-UserDataRoot64", Buffer.from(root, "utf8").toString("base64")] : [];
    const args = ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", helper("ps1"), "-Nonce", nonce, "-Directory64", Buffer.from(cwd).toString("base64"), ...rootArgs, ...(promptFile ? ["-PromptFile64", Buffer.from(promptFile, "utf8").toString("base64")] : []), "-Action"];
    const shell = windowsPowerShell();
    await verify();
    const opened = await call(shell, [...args, "Open", ...(resume ? ["-ResumeDraft"] : [])]);
    if (opened.status === "blocked") return opened;
    if (opened.status !== "opened" || !Number.isSafeInteger(opened.windowId) || opened.windowId <= 0) throw new Error("Claude Desktop window could not be verified.");
    windowId = opened.windowId;
    submit = () => call(shell, [...args, "Submit", "-WindowId", String(opened.windowId), "-TrustWorkspace"], 110000);
  } else {
    await verify();
    let target = await locate(root);
    if (target.status === "blocked") return { status: "blocked", reason: target.reason };
    const script = (mode) => ["-l", "JavaScript", helper("cjs"), cwd, nonce, mode, String(target.pid), target.app, ...(promptFile ? [promptFile] : [])];
    const ready = await call("/usr/bin/osascript", script(resume ? "resume" : "preflight"));
    if (ready.status === "blocked") return ready;
    if (ready.status === "ready") {
      await verify();
      const link = "claude://code/new?q=" + encodeURIComponent(marker);
      await run("/usr/bin/open", ["-a", target.app, link], { shell: false, timeout: 8000, maxBuffer: 4096 });
      for (let attempt = 0; target.status === "closed" && attempt < 40; attempt += 1) {
        target = await locate(root);
        if (target.status === "closed") await pause(500);
      }
      if (target.status !== "running") return { status: "blocked", reason: target.reason ?? "desktop_not_running" };
    } else if (!resume || ready.status !== "opened" || !["existing_handshake", "existing_trust_dialog"].includes(ready.reason)) {
      throw new Error("Claude Desktop preflight was not confirmed.");
    }
    if (ready.status !== "opened" || ready.reason !== "existing_trust_dialog") {
      await verify();
      const selected = await call("/usr/bin/osascript", script("select"), 55000);
      if (selected.status === "blocked") return selected;
      if (selected.status !== "opened" || selected.reason !== "folder_selected") {
        throw new Error("Claude Desktop folder selection was not confirmed.");
      }
    }
    submit = () => call("/usr/bin/osascript", script("trust"), 26000);
  }
  await verify();
  try {
    const result = await submit();
    if (windows && result.status === "submitted" && result.windowId !== windowId) return { status: "uncertain", reason: "desktop_window_changed" };
    if (["submitted", "blocked", "uncertain"].includes(result.status)) return result;
  } catch {}
  return { status: "uncertain", reason: "handshake_result_unavailable" };
}
