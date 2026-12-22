import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { claudeConfigDir } from "./platform.mjs";
import { permissionClassOf, permissionModeOf } from "./claude-desktop-context.mjs";
import { readTranscriptPermissionMode } from "./peer-protocol.mjs";

const execute = promisify(execFile);
const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const SESSION_ID = new RegExp(`^${UUID}$`, "i");
const HOST_SESSION_ID = new RegExp(`^local_${UUID}$`, "i");
const SERVER_BUILD = /^[0-9a-f]{40,64}$/i;
const GROUP_OR_WORLD_WRITABLE = 0o022;

const refuse = (reason) => ({ status: "missing", reason });

async function readSshProcesses(pids, { platform = process.platform, run = execute } = {}) {
  const { stdout } = await run("/bin/ps", ["-p", pids.join(","), "-o", "pid=,ppid=,uid=,comm="], {
    timeout: 5000, maxBuffer: 16384, env: { ...process.env, LC_ALL: "C" },
  });
  return stdout.split("\n").filter((line) => line.trim()).map((line) => {
    const match = line.match(/^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.+?)\s*$/);
    if (!match) throw new Error("Invalid process response");
    const pid = Number(match[1]);
    return { pid, parentPid: Number(match[2]), uid: Number(match[3]),
      executable: platform === "linux" ? fs.readlinkSync(`/proc/${pid}/exe`) : match[4] };
  });
}

function ownedExecutable(executable, uid) {
  if (!path.isAbsolute(executable)) throw new Error("Process image is not absolute");
  const canonical = fs.realpathSync.native(executable);
  const stat = fs.statSync(canonical);
  if (!stat.isFile() || stat.uid !== uid || stat.mode & GROUP_OR_WORLD_WRITABLE) throw new Error("Process image is not owned by this user");
  return canonical;
}

export async function readClaudeSshContext(session, {
  platform = process.platform, uid = process.getuid?.(), configDir = claudeConfigDir(),
  readProcesses = readSshProcesses, readPermissionMode = readTranscriptPermissionMode,
} = {}) {
  if (!["darwin", "linux"].includes(platform) || !Number.isSafeInteger(uid)) return refuse("SSH-hosted Claude sessions are not supported on this platform.");
  if (session?.entrypoint !== "claude-desktop" || !SESSION_ID.test(session.sessionId ?? "") || !HOST_SESSION_ID.test(session.hostSessionId ?? "")
      || !Number.isSafeInteger(session.pid) || session.pid <= 1) return refuse("The live session has no Claude Desktop SSH identity.");
  try {
    const [child] = await readProcesses([session.pid], { platform });
    if (child?.pid !== session.pid || child.uid !== uid || child.parentPid <= 1) return refuse("The session was not started by a Claude Desktop SSH server.");
    const [server] = await readProcesses([child.parentPid], { platform });
    if (server?.pid !== child.parentPid || server.uid !== uid) return refuse("The session was not started by a Claude Desktop SSH server.");
    const remote = path.join(fs.realpathSync.native(configDir), "remote");
    const cli = path.relative(path.join(remote, "ccd-cli"), ownedExecutable(child.executable, uid)).split(path.sep);
    const host = path.relative(path.join(remote, "srv"), ownedExecutable(server.executable, uid)).split(path.sep);
    if (cli.length !== 1 || !/^\d/.test(cli[0]) || host.length !== 2 || !SERVER_BUILD.test(host[0]) || host[1] !== "server") {
      return refuse("The session was not started by a Claude Desktop SSH server.");
    }
    if (typeof session.cwd !== "string" || !path.isAbsolute(session.cwd)) return refuse("The SSH session directory is invalid.");
    const cwd = fs.realpathSync.native(session.cwd);
    if (!fs.statSync(cwd).isDirectory()) return refuse("The SSH session directory is invalid.");
    const permissionMode = permissionModeOf(readPermissionMode(session.sessionId, session.cwd));
    return { status: "matched", taskId: session.hostSessionId, cwd, permissionMode, permissionClass: permissionClassOf(permissionMode),
      reason: "The live session was started by this user's Claude Desktop SSH server." };
  } catch {
    return refuse("The SSH session process could not be verified.");
  }
}
