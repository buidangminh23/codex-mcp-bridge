import fs from "node:fs";
import path from "node:path";
import { listAntigravityConversations } from "./antigravity-desktop.mjs";
import { assertAccountIdentity, claudeAccounts, matchClaudeAccount, readBridgeAccounts, requireBridgeAccounts } from "./bridge-account-context.mjs";
import { readCodexAccountContext } from "./codex-account-context.mjs";
import { NativeDesktopRelay } from "./native-relay.mjs";
import { assertClaudeSessionProcess, listClaudeSessions } from "./peer-protocol.mjs";
import { RELAY_UUID } from "./background-relay-config.mjs";
import { captureProjectScope } from "./project-scope.mjs";

const liveStatus = new Map([
  ["active", "running"], ["running", "running"], ["working", "running"], ["busy", "running"],
  ["inprogress", "running"], ["cascaderunstatusrunning", "running"],
  ["idle", "idle"], ["cascaderunstatusidle", "idle"],
  ["waiting", "waiting"], ["waitingforinput", "waiting"], ["waitingforapproval", "waiting"],
  ["waitingforuserinput", "waiting"], ["waitingonuserinput", "waiting"], ["waitingonapproval", "waiting"],
  ["needsinput", "waiting"], ["blocked", "waiting"],
]);
const activityStatus = value => typeof value === "string" ? liveStatus.get(value.toLowerCase().replace(/[_\s-]+/g, "")) : undefined;
const MAX_IDLE_ANTIGRAVITY_DESKTOP = 20;
const MAX_IDLE_ANTIGRAVITY_CLI = 20;

function matchesDirectory(candidate, cwd, authorize) {
  if (typeof candidate !== "string" || !path.isAbsolute(candidate)) return false;
  try {
    const nativeCwd = fs.realpathSync.native(candidate);
    if (path.relative(cwd, nativeCwd) === "") return true;
    if (!authorize) return false;
    captureProjectScope(cwd, nativeCwd);
    return path.relative(authorize(nativeCwd), nativeCwd) === "";
  }
  catch { return false; }
}

function projectMatch(row, cwd, authorize) {
  if (matchesDirectory(row.cwd, cwd, authorize)) return "primary";
  if (Array.isArray(row.workspacePaths) && row.workspacePaths.some(entry => matchesDirectory(entry, cwd, authorize))) return "secondary";
  return null;
}

function sameProject(row, cwd, authorize) {
  return projectMatch(row, cwd, authorize) !== null;
}

async function codexSnapshot() {
  const accountContext = requireBridgeAccounts({ codex: readCodexAccountContext() }, { providers: ["codex"] });
  const { result } = await new NativeDesktopRelay().requestDesktop("list_threads", { limit: 50 }, {
    accountContext, beforeSend: () => assertAccountIdentity(accountContext), timeoutMs: 5000,
  });
  assertAccountIdentity(accountContext);
  if (!Array.isArray(result?.threads) || !Array.isArray(result.pinnedThreads)
    || result.unavailableHosts?.some(host => host === "local" || host?.hostId === "local")) throw new Error("Codex Desktop unavailable");
  return { rows: [...result.pinnedThreads, ...result.threads],
    note: "Codex Desktop cung cấp ảnh chụp các phiên gần đây và đã ghim. Phiên cũ hơn có thể chưa xuất hiện." };
}

function claudeSnapshot(cwd, authorize) {
  const rows = listClaudeSessions({ includeActivity: true }).filter(session => session.alive && RELAY_UUID.test(session.sessionId) && sameProject(session, cwd, authorize));
  if (!rows.length) return { rows: [] };
  const accounts = readBridgeAccounts();
  const used = new Set();
  const sessions = [];
  let incomplete = rows.length > 50;
  for (const session of rows.slice(0, 50)) {
    try { assertClaudeSessionProcess(session); }
    catch { incomplete = true; continue; }
    let title = session.name;
    if (session.entrypoint === "claude-desktop") {
      const match = matchClaudeAccount(accounts, session);
      if (!match) { incomplete = true; continue; }
      used.add(match.account.fingerprint);
      title = match.context.title;
    }
    sessions.push({ id: session.sessionId, title, cwd: session.cwd, activity: session.activity });
  }
  const current = new Set(claudeAccounts(readBridgeAccounts()).map(account => account.fingerprint));
  if ([...used].some(fingerprint => !current.has(fingerprint))) {
    throw new Error("Claude Desktop account changed");
  }
  return { rows: sessions, ...(incomplete ? { note: "Một số phiên Claude chưa xác minh được trong lần kiểm tra này." } : {}) };
}

export async function listFleetSessions(project, { codex = codexSnapshot, claude = claudeSnapshot, antigravity = listAntigravityConversations, authorize } = {}) {
  const cwd = fs.realpathSync.native(project);
  const providers = ["Codex Desktop", "Claude Code", "Antigravity"];
  const snapshots = await Promise.allSettled([
    Promise.resolve().then(codex), Promise.resolve().then(() => claude(cwd, authorize)),
    Promise.resolve().then(async () => {
      const rows = await antigravity();
      return { rows };
    }),
  ]);
  const sessions = [];
  const notes = [];
  const seen = new Set();
  function add(agent, id, title, status, extra = {}) {
    const key = agent + ":" + id;
    if (!RELAY_UUID.test(id) || !status || seen.has(key)) return false;
    seen.add(key);
    sessions.push({ agent, id, title: String(title || id).replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, 256), status, ...extra });
    return true;
  }
  let antigravityDesktopIdle = 0;
  let antigravityCliIdle = 0;
  let antigravityDesktopIdleCut = 0;
  let antigravityCliIdleCut = 0;
  for (const [index, result] of snapshots.entries()) {
    if (result.status !== "fulfilled") continue;
    if (result.value.note) notes.push(result.value.note);
    for (const row of result.value.rows) {
      const match = projectMatch(row, cwd, authorize);
      if (!match) continue;
      if (index === 0 && row.kind === "codex" && row.hostId === "local") {
        const status = row.status?.type ?? row.status;
        const flags = row.status?.activeFlags;
        const waiting = flags != null && (!Array.isArray(flags) || flags.some(flag => typeof flag !== "string" || activityStatus(flag) === "waiting"));
        add("codex", row.id, row.title, waiting ? "waiting" : activityStatus(status));
      } else if (index === 1) {
        add("claude", row.id, row.title, activityStatus(row.activity) || "connected");
      } else if (index === 2) {
        const status = activityStatus(row.status);
        const surface = row.surface === "cli" ? "cli" : "desktop";
        if (status === "idle") {
          if (surface === "cli") {
            if (antigravityCliIdle >= MAX_IDLE_ANTIGRAVITY_CLI) { antigravityCliIdleCut += 1; continue; }
          } else if (antigravityDesktopIdle >= MAX_IDLE_ANTIGRAVITY_DESKTOP) {
            antigravityDesktopIdleCut += 1;
            continue;
          }
        }
        const nonTargetable = match === "secondary" || surface !== "desktop" || typeof row.projectId !== "string" || !row.projectId;
        const extra = nonTargetable ? { targetable: false } : {};
        if (add("antigravity", row.conversationId, row.title, status, extra) && status === "idle") {
          if (surface === "cli") antigravityCliIdle += 1;
          else antigravityDesktopIdle += 1;
        }
      }
    }
  }
  if (antigravityDesktopIdleCut > 0) notes.push(`Đã ẩn ${antigravityDesktopIdleCut} phiên Antigravity Desktop đang rảnh (giới hạn ${MAX_IDLE_ANTIGRAVITY_DESKTOP}).`);
  if (antigravityCliIdleCut > 0) notes.push(`Đã ẩn ${antigravityCliIdleCut} phiên Antigravity CLI đang rảnh (giới hạn ${MAX_IDLE_ANTIGRAVITY_CLI}).`);
  const rank = { running: 0, waiting: 1, connected: 2, idle: 3 };
  sessions.sort((a, b) => rank[a.status] - rank[b.status]);
  const missing = providers.filter((_, i) => snapshots[i].status === "rejected");
  if (missing.length) notes.unshift("Chưa đọc được trạng thái phiên từ " + missing.join(", ") + ".");
  if (sessions.length > 100) notes.push("Đã hiển thị 100 phiên đầu tiên.");
  return { sessions: sessions.slice(0, 100), ...(notes.length ? { note: notes.join(" ") } : {}) };
}
