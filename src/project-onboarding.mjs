import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { randomUUID } from "node:crypto";
import { directoryBinding, repositoryBinding, editProjectGrant, readProjectPolicy, parseProjectPolicy, createProjectScope, readRegularConfigFile, backupRegularConfigFile } from "./project-policy.mjs";
import { replaceFileSync } from "./file-replace.mjs";
import { acquireFileLock } from "./file-lock.mjs";
import { homeDir } from "./platform.mjs";

const MAX_CONFIG_BYTES = 8 * 1024 * 1024;
const object = value => value && typeof value === "object" && !Array.isArray(value);
const samePath = (a, b) => path.relative(a, b) === "";
const inside = (a, b) => { const r = path.relative(a, b); return r === "" || (!path.isAbsolute(r) && r !== ".." && !r.startsWith(`..${path.sep}`)); };

export function onboardingPaths(env = process.env, { requirePolicy = true, allowHardened = false } = {}) {
  if (env.CODEX_BRIDGE_HARDENED === "1" && !allowHardened) throw new Error("Project onboarding cannot change a hardened deployment's pinned roots.");
  const policyFile = env.CODEX_BRIDGE_PROJECT_POLICY && path.isAbsolute(env.CODEX_BRIDGE_PROJECT_POLICY) ? env.CODEX_BRIDGE_PROJECT_POLICY : null;
  if (!policyFile && requirePolicy) throw new Error("Configure the shared CODEX_BRIDGE_PROJECT_POLICY before onboarding projects.");
  const home = homeDir(env);
  const configFile = env.CLAUDE_CONFIG_DIR ? path.join(env.CLAUDE_CONFIG_DIR, ".claude.json") : path.join(home, ".claude.json");
  if (!path.isAbsolute(configFile)) throw new Error("Claude configuration directory must be absolute.");
  if (policyFile && samePath(configFile, policyFile)) throw new Error("Trust configuration and project policy must be separate files.");
  return { configFile, policyFile, home };
}

function read(file, maxBytes = MAX_CONFIG_BYTES) {
  return readRegularConfigFile(file, { maxBytes, missing: true });
}
function parse(raw) {
  const value = raw === null ? {} : JSON.parse(raw.replace(/^\uFEFF/, ""));
  if (!object(value)) throw new Error("Configuration must be a JSON object");
  return value;
}

function target(cwd, options) {
  const directory = directoryBinding(cwd);
  const repo = repositoryBinding(directory.path, options);
  // A failed Git check must not accidentally trust a worktree as an unrelated folder.
  if (!repo) {
    for (let dir = directory.path;; dir = path.dirname(dir)) {
      if (fs.existsSync(path.join(dir, ".git"))) throw new Error("Git metadata exists but repository identity could not be verified. Check ownership/Git availability; no trust or grants were changed.");
      if (path.dirname(dir) === dir) break;
    }
  }
  const root = repo?.primary ?? directory;
  if (samePath(root.path, path.parse(root.path).root) || samePath(root.path, directoryBinding(options.home).path)) throw new Error("Choose an exact project, not a drive root or the user home directory");
  return { directory, root, repo, key: root.path.split(path.sep).join("/") };
}

function trustEntry(config, project, inspect) {
  if (config.projects !== undefined && !object(config.projects)) throw new Error("Invalid Claude projects configuration");
  const keys = Object.keys(config.projects ?? {}).filter(k => path.isAbsolute(k) && samePath(k, project.root.path));
  const canonical = keys.includes(project.key);
  if (keys.length > 1 && !canonical) throw new Error("Ambiguous duplicate Claude trust paths; review them before onboarding");
  const key = canonical ? project.key : keys[0] ?? project.key;
  const entry = config.projects?.[key];
  if (entry !== undefined && !object(entry)) throw new Error("Invalid Claude project configuration");
  const trusted = entry?.hasTrustDialogAccepted === true;
  if (keys.length > 1 && !trusted && !inspect) throw new Error("Ambiguous duplicate Claude trust paths; accept the trust prompt for this project in Claude Code before onboarding");
  return { key, trusted };
}

function denied(policy, project) {
  return policy.denies.filter(d => inside(d.path, project.directory.path) || inside(d.path, project.root.path)
    || (d.repository && project.repo && samePath(d.repository.path, project.repo.common.path)));
}

function loadPolicy(file, project, options, tolerant) {
  const unavailable = problem => ({ policyRaw: null, policy: { version: 1, grants: [], denies: [] }, denials: [], authorized: false, policyProblem: problem });
  if (!file) return unavailable({ status: "policy_not_configured", detail: "CODEX_BRIDGE_PROJECT_POLICY is not set to an absolute file in this bridge process." });
  try {
    const policyRaw = read(file, 256 * 1024);
    const policy = policyRaw === null ? { version: 1, grants: [], denies: [] } : parseProjectPolicy(policyRaw).policy;
    const authorized = policyRaw !== null && createProjectScope(file, options).allows(project.directory.path);
    return { policyRaw, policy, denials: denied(policy, project), authorized, policyProblem: null };
  } catch (error) {
    if (!tolerant) throw error;
    return unavailable({ status: "policy_invalid", detail: error.message });
  }
}

function load(cwd, options, { inspect = false } = {}) {
  const files = onboardingPaths(options.env, { requirePolicy: !inspect, allowHardened: inspect && Boolean(options.evaluateAuthorization) });
  const project = target(cwd, { ...options, home: files.home });
  const configRaw = read(files.configFile);
  const config = parse(configRaw);
  const trust = trustEntry(config, project, inspect);
  return { files, project, configRaw, config, trust, policyRegistration: options.policyRegistration, evaluateAuthorization: options.evaluateAuthorization, ...loadPolicy(files.policyFile, project, options, inspect) };
}

const POLICY_REGISTRATION = {
  "claude-code": file => `register that file with codex-bridge-code-install --policy "${file}" (review the plan, then add --apply --clients-stopped), and reconnect this MCP server`,
  codex: file => `register that file by running claude-mcp-bridge-install with CODEX_BRIDGE_PROJECT_POLICY="${file}" set, then restart Codex Desktop once so this MCP server loads it`,
};

const AUTHORIZATION_MODE_DETAIL = {
  "allowed-roots": "This bridge process authorizes native delivery by CODEX_BRIDGE_ALLOWED_ROOTS.",
  "all-directories": "CODEX_BRIDGE_ALLOWED_ROOTS allows every directory in this bridge process.",
  "pinned-roots": "This hardened deployment authorizes native delivery by its pinned CODEX_BRIDGE_ALLOWED_ROOTS.",
  "no-root-restriction": "This bridge process applies no directory allowlist without a project policy; CODEX_BRIDGE_ALLOWED_ROOTS is not consulted here.",
};

const POLICY_FILE_ONLY = "This result reads only the policy file and does not show what a running bridge enforces. Use inspect_bridge_project in the calling session before treating it as a prerequisite.";
const EXISTING_TASK_LIMIT = "Existing tasks this bridge did not create need CODEX_BRIDGE_THREAD_POLICY=roots or an allowlisted thread ID.";
const OUTSIDE_SCOPE_ACTION = { setting: "CODEX_BRIDGE_ALLOWED_ROOTS", ownerDecision: true, then: "This directory is outside this bridge's authorized scope. Ask the user whether it belongs in scope; changing the bridge registration needs their decision and a reconnect. Never widen scope to work around a refusal." };
const UNTESTED_CONNECTION = { status: "not_tested", ready: null, detail: "Saved configuration does not prove a live sender, target, tool permission or successful round trip." };
const joinDetail = (...parts) => parts.filter(Boolean).join(" ");

const LIVE_CHECKS = {
  "claude-code": {
    senderDestination: "Each native Codex Desktop delivery separately requires the verified Claude sender and the destination to share a directory or registered Git repository, or use a subdirectory of the sender's non-Git project. A project grant or allowed root does not replace this. Check codex_bridge_status with this cwd in the calling session.",
    creationTarget: "Desktop preparation can create, trust and register a missing local directory within the verified project. Creation verifies exactly one saved local project at the exact directory before sending.",
    existingTasks: "Sending to an existing task does not need this match.",
    pinnedExistingTasks: "In this hardened deployment, every native operation on an existing task needs the same match for that task's directory.",
  },
  codex: {
    senderDestination: "Each Claude delivery separately verifies the Codex sender, the recipient session, its permission class and the accounts. A project grant does not replace these checks. Check claude_bridge_status in the calling task.",
    creationTarget: "For first contact, send_to_claude_session with target auto or new can prepare the directory and start a verified Claude Desktop session. This inspection does not open or check one.",
  },
};

function communicationAuthorization(state) {
  const file = state.files.policyFile;
  const live = state.evaluateAuthorization?.(state.project.directory.path);
  const threads = live?.existingTasks ? { threadPolicy: live.threadPolicy, existingTasks: live.existingTasks } : {};
  const taskLimit = live?.existingTasks === "owned-or-allowlisted" ? EXISTING_TASK_LIMIT : "";
  if (live && live.mode !== "project-policy") {
    return { mode: live.mode, status: live.authorized ? "authorized" : "outside_allowed_roots", detail: joinDetail(AUTHORIZATION_MODE_DETAIL[live.mode], taskLimit), ...threads, file: null };
  }
  const decided = state.policyProblem ?? { status: state.authorized ? "authorized" : state.denials.length ? "revoked" : "missing" };
  const detail = joinDetail(decided.detail, taskLimit, live ? "" : POLICY_FILE_ONLY);
  return { mode: live?.mode ?? "not_evaluated", ...decided, ...(detail ? { detail } : {}), ...threads, file };
}

const usesPolicyForNativeDelivery = authorization => authorization.mode === "project-policy" || authorization.mode === "not_evaluated";

function suggestedPolicySetup(state) {
  const suggestedFile = path.join(state.files.home, ".config", "GptClaudeBridge", "projects.json");
  const registration = POLICY_REGISTRATION[state.policyRegistration ?? "claude-code"];
  if (!registration) throw new Error(`Unknown project policy registration: ${state.policyRegistration}`);
  return { setting: "CODEX_BRIDGE_PROJECT_POLICY", suggestedFile, then: `Run bridge-projects prepare "${state.project.directory.path}" --file "${suggestedFile}", ${registration(suggestedFile)}. prepare_bridge_project is available once the setting is loaded.` };
}

function projectPolicyState(state, authorization) {
  const status = state.policyProblem?.status === "policy_invalid" ? "invalid" : !state.files.policyFile ? "not_configured" : state.policyRaw === null ? "file_missing" : "configured";
  const canMigrate = status === "not_configured" && authorization.status === "authorized" && !usesPolicyForNativeDelivery(authorization) && authorization.mode !== "pinned-roots";
  return {
    status,
    file: state.files.policyFile,
    requiredForNativeDelivery: authorization.mode === "not_evaluated" ? null : authorization.mode === "project-policy",
    backgroundWorkers: "Independent background workers use their own explicit project grant; check worker_status for them.",
    ...(canMigrate ? { optionalMigration: { ...suggestedPolicySetup(state), detail: "Optional configuration migration for a shared project policy. It is not needed to restore native communication and needs the user's request." } } : {}),
  };
}

function policyActions(state) {
  if (!state.policyProblem) return [{ tool: "prepare_bridge_project", cwd: state.project.directory.path }];
  if (state.policyProblem.status === "policy_invalid") return [{ setting: "CODEX_BRIDGE_PROJECT_POLICY", file: state.files.policyFile, then: "Repair or restore this policy file from a backup; prepare_bridge_project does not overwrite an unreadable policy. Run inspect_bridge_project again afterwards." }];
  return [suggestedPolicySetup(state)];
}

function setupActions(state, authorization) {
  if (usesPolicyForNativeDelivery(authorization)) return policyActions(state);
  return [
    ...(authorization.status === "authorized" ? [] : [OUTSIDE_SCOPE_ACTION]),
    ...(state.trust.trusted ? [] : [{ setting: "workspaceTrust", ownerDecision: true, then: "Claude has not recorded workspace trust for this project. Ask the user to open it in Claude Code and accept the trust prompt." }]),
  ];
}

function report(state, taskCards, extra = {}) {
  const authorization = communicationAuthorization(state);
  const configured = state.trust.trusted && authorization.status === "authorized";
  const liveChecks = LIVE_CHECKS[state.policyRegistration] ?? LIVE_CHECKS["claude-code"];
  const existingTaskMatch = authorization.mode === "pinned-roots" ? liveChecks.pinnedExistingTasks : liveChecks.existingTasks;
  return {
    status: configured ? "configured" : "needs_setup",
    project: { cwd: state.project.directory.path, root: state.project.root.path, kind: state.project.repo ? "git" : "directory", repository: state.project.repo?.common.path ?? null },
    workspaceTrust: { status: state.trust.trusted ? "configured" : "missing", file: state.files.configFile, key: state.trust.key },
    communicationAuthorization: authorization,
    projectPolicy: projectPolicyState(state, authorization),
    connection: UNTESTED_CONNECTION,
    liveChecks: { senderDestination: { status: "not_checked", detail: liveChecks.senderDestination }, creationTarget: { status: "not_checked", detail: joinDetail(liveChecks.creationTarget, existingTaskMatch) } },
    taskCards: { status: taskCards ? "requires_extension_check" : "not_requested", detail: "The card extension owns its authorization and connection; this tool does not edit its settings or restart it." },
    nextActions: [
      ...(!configured ? setupActions(state, authorization) : []),
      ...(taskCards ? [{ component: "Local Card Bridge Desktop", tool: "list_projects", cwd: state.project.root.path, then: "If absent, use authorize_project for this exact project under the user's onboarding request; verify desktop_bridge_info after saving. Stop on any denial or disconnected extension." }] : []),
      { tools: ["claude_bridge_status", "codex_bridge_status"], then: "Check in the actual calling sessions, then perform one authorized round trip in each direction. Do not create a new conversation without user authorization." },
    ],
    ...extra,
  };
}

function outsidePinnedRoots() {
  return {
    status: "needs_setup",
    communicationAuthorization: { mode: "pinned-roots", status: "outside_allowed_roots", detail: AUTHORIZATION_MODE_DETAIL["pinned-roots"], file: null },
    connection: UNTESTED_CONNECTION,
    nextActions: [OUTSIDE_SCOPE_ACTION],
  };
}

export function inspectBridgeProject({ cwd, taskCards = false }, options = {}) {
  const requested = options.evaluateAuthorization?.(cwd);
  if (requested?.mode === "pinned-roots" && !requested.authorized) return outsidePinnedRoots();
  return report(load(cwd, options, { inspect: true }), taskCards);
}

// Two small configuration files, not a fake 'connected' flag. Preserve full backups,
// compare before replacement, and roll back only bytes this transaction still owns.
export function prepareBridgeProject({ cwd, reauthorize = false, taskCards = false }, options = {}) {
  const files = onboardingPaths(options.env);
  target(cwd, { ...options, home: files.home });
  const locks = [], changed = [], backups = [];
  const suffix = randomUUID();
  const pending = [];
  try {
    for (const file of [files.configFile + ".bridge-setup.lock", files.policyFile + ".lock"].sort()) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      locks.push(acquireFileLock(file));
    }
    const state = load(cwd, options);
    if (state.denials.length && !reauthorize) throw new Error("Project access was revoked. Re-onboarding does not clear a revocation; reauthorize=true requires the user's explicit request.");
    const nextConfig = structuredClone(state.config);
    nextConfig.projects ??= {};
    nextConfig.projects[state.trust.key] = { ...nextConfig.projects[state.trust.key], hasTrustDialogAccepted: true };
    const nextPolicy = structuredClone(state.policy);
    if (!state.authorized) editProjectGrant(nextPolicy, "allow-project", state.project.root.path, options);
    if (denied(nextPolicy, state.project).length) throw new Error("An enclosing directory is revoked. Project onboarding cannot remove a parent-directory revocation.");
    const changes = [
      { file: files.configFile, before: state.configRaw, after: state.trust.trusted ? state.configRaw : JSON.stringify(nextConfig, null, 2) + "\n" },
      { file: files.policyFile, before: state.policyRaw, after: state.authorized ? state.policyRaw : JSON.stringify(nextPolicy, null, 2) + "\n" },
    ].filter(item => item.before !== item.after);
    const checkTarget = () => {
      const now = target(cwd, { ...options, home: files.home });
      if (JSON.stringify(now) !== JSON.stringify(state.project)) throw new Error("Project directory or repository changed during onboarding");
    };
    for (const item of changes) {
      if (read(item.file) !== item.before) throw new Error("Configuration changed concurrently; retry inspection before applying");
      if (item.before !== null) {
        const backup = `${item.file}.backup-${suffix}`;
        backupRegularConfigFile(item.file, backup, item.before, MAX_CONFIG_BYTES);
        backups.push(backup);
      }
      item.temp = `${item.file}.pending-${suffix}`;
      pending.push(item.temp);
      const fd = fs.openSync(item.temp, "wx", 0o600);
      try { fs.writeFileSync(fd, item.after); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
      if (item.file === files.policyFile) readProjectPolicy(item.temp);
    }
    options.beforeCommit?.(); // Deterministic fault/race injection in isolated tests.
    checkTarget();
    for (const item of changes) {
      if (read(item.file) !== item.before) throw new Error("Configuration changed concurrently; no overwrite attempted");
    }
    for (const item of changes) {
      checkTarget();
      if (read(item.file) !== item.before) throw new Error("Configuration changed concurrently; no overwrite attempted");
      replaceFileSync(item.temp, item.file);
      changed.push(item);
      options.afterWrite?.(item.file);
    }
    const verified = load(cwd, options);
    if (!verified.trust.trusted || !verified.authorized) throw new Error("Saved configuration failed readback verification");
    return report(verified, taskCards, { changedFiles: changed.map(i => i.file), backups, idempotent: changed.length === 0 });
  } catch (error) {
    const remaining = [];
    for (const item of changed.reverse()) {
      try {
        if (read(item.file) !== item.after) { remaining.push(item.file); continue; }
        if (item.before === null) fs.unlinkSync(item.file);
        else {
          const temp = `${item.file}.rollback-${suffix}`;
          pending.push(temp);
          fs.writeFileSync(temp, item.before, { flag: "wx", mode: 0o600 });
          replaceFileSync(temp, item.file);
        }
      } catch { remaining.push(item.file); }
    }
    error.onboarding = { status: remaining.length ? "partial_needs_review" : "failed", remainingFiles: remaining, backups, connection: { status: "not_tested", ready: null } };
    throw error;
  } finally {
    for (const file of pending) { try { fs.rmSync(file, { force: true }); } catch {} }
    for (const lock of locks.reverse()) lock.release();
  }
}
