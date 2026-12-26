import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { test } from "node:test";
import { createProjectScope, editProjectGrant, readProjectPolicy, updateProjectPolicy, readRegularConfigFile, backupRegularConfigFile } from "../src/project-policy.mjs";
import { inspectBridgeProject } from "../src/project-onboarding.mjs";
import { registerProjectManager } from "../src/project-manager-registration.mjs";
import { planMessageAutomation } from "../src/message-automation.mjs";
import { createHardenedRootPolicy } from "../src/hardened-root-policy.mjs";
import { BridgeSecurityPolicy } from "../src/security-policy.mjs";
import { bridgeReadiness } from "../src/bridge-readiness.mjs";
import { captureProjectScope } from "../src/project-scope.mjs";
import { RELAY_DOWN_GUIDANCE } from "../src/thread-delivery.mjs";

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-project-scope-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const parent = path.join(root, "projects");
  fs.mkdirSync(parent);
  const file = path.join(root, "policy.json");
  updateProjectPolicy(file, () => {});
  const edit = (action, directory) => updateProjectPolicy(file, (policy) => editProjectGrant(policy, action, directory));
  const scope = createProjectScope(file);
  return { root, parent, file, edit, scope };
}
function git(cwd, ...args) { return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", windowsHide: true, stdio: "pipe" }); }

for (const consumer of ["policy", "onboarding", "manager", "automation"]) test(`${consumer} rejects a configuration replaced between inspection and open`, t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-config-race-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const cwd = path.join(root, "project"); fs.mkdirSync(cwd);
  const policyFile = path.join(root, "policy.json");
  fs.writeFileSync(policyFile, JSON.stringify({ version: 1, grants: [], denies: [] }));
  const env = { ...process.env, HOME: root, USERPROFILE: root, CLAUDE_CONFIG_DIR: "", CODEX_BRIDGE_PROJECT_POLICY: policyFile, CODEX_BRIDGE_HARDENED: "0" };
  let file = policyFile, operation = () => readProjectPolicy(file);
  if (consumer === "onboarding") {
    file = path.join(root, ".claude.json"); fs.writeFileSync(file, "{}");
    operation = () => inspectBridgeProject({ cwd }, { env });
  } else if (consumer === "manager") {
    file = registerProjectManager({ policyFile, env }).file;
    operation = () => registerProjectManager({ policyFile, env });
  } else if (consumer === "automation") {
    file = path.join(root, "code.json");
    fs.writeFileSync(file, JSON.stringify({ mcpServers: { "codex-bridge": { args: [path.resolve("src/mcp-supervisor.mjs"), "index.mjs"], env: { CODEX_BRIDGE_DESKTOP_TASKS: "1", CODEX_BRIDGE_PROJECT_POLICY: policyFile } } } }));
    operation = () => planMessageAutomation({ claudeHome: root, codeFile: file });
  }
  const replacement = `${file}.replacement`;
  fs.copyFileSync(file, replacement);
  let swapped = false;
  for (const method of ["lstatSync", "statSync"]) {
    const original = fs[method];
    t.mock.method(fs, method, function(candidate, ...args) {
      const stat = original.call(this, candidate, ...args);
      if (candidate === file && !swapped) { swapped = true; fs.renameSync(replacement, file); }
      return stat;
    });
  }
  assert.throws(operation, /changed during access/);
  assert.equal(swapped, true);
});

test("configuration reads reject growth during descriptor reads and close the descriptor", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-config-growth-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, "config.json"); fs.writeFileSync(file, "{}");
  const original = fs.readSync, close = fs.closeSync;
  let descriptor, closed = false, grew = false;
  t.mock.method(fs, "readSync", function(fd, ...args) {
    descriptor = fd;
    if (!grew) { grew = true; fs.appendFileSync(file, " ".repeat(1024)); }
    return original.call(this, fd, ...args);
  });
  t.mock.method(fs, "closeSync", function(fd) { if (fd === descriptor) closed = true; return close.call(this, fd); });
  assert.throws(() => readRegularConfigFile(file, { maxBytes: 16 }), /changed during access/);
  assert.equal(closed, true);
});

test("configuration backup preserves exact bytes without following a second unchecked read", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-config-backup-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, "config"), backup = path.join(root, "backup");
  const bytes = Buffer.from([0xef, 0xbb, 0xbf, 0x7b, 0x7d, 0x0d, 0x0a, 0xff]);
  fs.writeFileSync(file, bytes);
  backupRegularConfigFile(file, backup, bytes.toString("utf8"));
  assert.deepEqual(fs.readFileSync(backup), bytes);
  assert.throws(() => backupRegularConfigFile(file, `${backup}-other`, "changed"), /concurrently/);
  assert.equal(fs.existsSync(`${backup}-other`), false);
});

test("snapshot CLI refuses a file swapped between inspection and reading", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-snapshot-race-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, "snapshot.json"); fs.writeFileSync(file, "{}");
  fs.writeFileSync(`${file}.replacement`, "{}");
  const hook = `import fs from 'node:fs'; const original = fs.lstatSync; let swapped = false; fs.lstatSync = function(file, ...args) { const result = original.call(this, file, ...args); if (file === process.env.BRIDGE_TEST_SNAPSHOT && !swapped) { swapped = true; fs.renameSync(file + '.replacement', file); } return result; };`;
  const result = spawnSync(process.execPath, ["--import", `data:text/javascript,${encodeURIComponent(hook)}`, path.resolve("scripts/bridge-projects.mjs"), "sync-card-settings", file], { encoding: "utf8", windowsHide: true, env: { ...process.env, BRIDGE_TEST_SNAPSHOT: file } });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /changed during access/);
});
function repo(f, name = "案例项目") {
  const main = path.join(f.parent, name);
  fs.mkdirSync(main);
  git(main, "init", "-b", "main");
  git(main, "-c", "user.name=Bridge test", "-c", "user.email=bridge@example.invalid", "commit", "--allow-empty", "-m", "fixture");
  const worktree = path.join(f.root, `outside-${name}`);
  git(main, "worktree", "add", "--detach", worktree);
  return { main, worktree };
}

test("a new project and its registered outside worktree inherit an authorized parent without per-project configuration", (t) => {
  const f = fixture(t);
  f.edit("allow-parent", f.parent);
  const { main, worktree } = repo(f);
  assert.equal(f.scope.allows(main), true);
  assert.equal(f.scope.allows(worktree), true);
  assert.equal(f.scope.capture(worktree).authorizedBy.path, fs.realpathSync.native(f.parent));
  const readiness = bridgeReadiness({ sender: { status: "verified", cwd: main }, scope: f.scope, targetCwd: worktree, verifyTargetProject: captureProjectScope });
  assert.equal(readiness.ready, true);
  assert.equal(readiness.target.sameProject, true);
  assert.equal(readiness.target.authorizedBy.path, fs.realpathSync.native(f.parent));
  assert.equal(readiness.target.repository.path, fs.realpathSync.native(path.join(main, ".git")));
  const security = new BridgeSecurityPolicy({ CODEX_BRIDGE_PROJECT_POLICY: f.file, CODEX_BRIDGE_ALLOWED_ROOTS: "", CODEX_BRIDGE_THREAD_POLICY: "roots" });
  assert.equal(security.isThreadAuthorized("future-thread", worktree), true);
  assert.equal(security.summary().allowAllRoots, false);
});

test("an authorized destination in another repository is not ready for same-project delivery", (t) => {
  const f = fixture(t);
  const { main } = repo(f, "sender");
  const { main: other } = repo(f, "recipient");
  f.edit("allow-parent", f.parent);
  const readiness = bridgeReadiness({ sender: { status: "verified", cwd: main }, scope: f.scope, targetCwd: other, verifyTargetProject: captureProjectScope });
  assert.equal(readiness.target.authorized, true);
  assert.equal(readiness.target.sameProject, false);
  assert.equal(readiness.ready, false);
  assert.deepEqual(readiness.issues.map(issue => issue.code), ["PROJECT_SCOPE_MISMATCH"]);
});

test("granting an outside project once enables its main directory, worktree and future sessions", (t) => {
  const f = fixture(t); const { main, worktree } = repo(f);
  assert.equal(f.scope.allows(worktree), false);
  f.edit("allow-project", worktree);
  assert.equal(f.scope.allows(main), true);
  assert.equal(f.scope.allows(worktree), true);
  const reloaded = createProjectScope(f.file);
  assert.equal(reloaded.allows(main), true);
});

test("revocation applies live to all worktrees and beats parent grants until explicit project reauthorization", (t) => {
  const f = fixture(t); const { main, worktree } = repo(f);
  f.edit("allow-parent", f.parent);
  const binding = f.scope.capture(worktree);
  f.edit("revoke", worktree);
  assert.equal(f.scope.allows(main), false);
  assert.throws(() => f.scope.recheck(binding), /revoked/);
  f.edit("allow-parent", f.parent);
  assert.equal(f.scope.allows(worktree), false);
  f.edit("allow-project", main);
  assert.equal(f.scope.allows(worktree), true);
});

test("a forged git pointer cannot impersonate a registered worktree outside scope", (t) => {
  const f = fixture(t); const { main, worktree } = repo(f);
  f.edit("allow-project", main);
  const fake = path.join(f.root, "forged"); fs.mkdirSync(fake);
  fs.copyFileSync(path.join(worktree, ".git"), path.join(fake, ".git"));
  assert.equal(f.scope.allows(fake), false);
  assert.equal(f.scope.allows(f.root), false);
});

test("symlink escapes and similar directory prefixes do not inherit parent authorization", (t) => {
  const f = fixture(t); f.edit("allow-parent", f.parent);
  const outside = path.join(f.root, "projects-other"); fs.mkdirSync(outside);
  fs.symlinkSync(outside, path.join(f.parent, "escape"), process.platform === "win32" ? "junction" : "dir");
  assert.equal(f.scope.allows(outside), false);
  assert.equal(f.scope.allows(path.join(f.parent, "escape")), false);
});

test("non-Git projects use directory scope and pending operations detect replacement", (t) => {
  const f = fixture(t); f.edit("allow-project", f.parent);
  const binding = f.scope.capture(f.parent);
  fs.renameSync(f.parent, `${f.parent}-old`); fs.mkdirSync(f.parent);
  assert.equal(f.scope.allows(f.parent), false);
  assert.throws(() => f.scope.recheck(binding), /not authorized|replaced/);
});

test("malformed, missing and oversized policy fail closed instead of falling back to legacy wildcard roots", (t) => {
  const f = fixture(t); f.edit("allow-parent", f.parent);
  const security = new BridgeSecurityPolicy({ CODEX_BRIDGE_PROJECT_POLICY: f.file, CODEX_BRIDGE_ALLOWED_ROOTS: "*" });
  fs.writeFileSync(f.file, "{");
  assert.equal(security.isCwdAuthorized(f.parent), false);
  assert.throws(() => security.assertCwd(f.parent));
  assert.ok(security.summary().projectPolicy.error);
  fs.writeFileSync(f.file, " ".repeat(300000));
  assert.throws(() => readProjectPolicy(f.file), /size limit/);
  fs.rmSync(f.file);
  assert.equal(security.isCwdAuthorized(f.parent), false);
});

test("shared policy does not silently replace a hardened profile", (t) => {
  const f = fixture(t);
  assert.throws(() => createHardenedRootPolicy({ CODEX_BRIDGE_HARDENED: "1", CODEX_BRIDGE_PROJECT_POLICY: f.file }), /cannot replace/);
});

test("scope policy writes are serialized, preserve the old file on errors, and keep backups", (t) => {
  const f = fixture(t); const original = fs.readFileSync(f.file, "utf8");
  fs.writeFileSync(`${f.file}.lock`, "");
  assert.throws(() => f.edit("allow-parent", f.parent), /EEXIST/);
  fs.rmSync(`${f.file}.lock`);
  assert.throws(() => updateProjectPolicy(f.file, () => { throw new Error("abort"); }), /abort/);
  assert.equal(fs.readFileSync(f.file, "utf8"), original);
  f.edit("allow-parent", f.parent);
  assert.ok(fs.readdirSync(f.root).some((name) => name.startsWith("policy.json.backup-")));
});

test("readiness diagnoses unknown callers and out-of-scope targets before sending", (t) => {
  const f = fixture(t); f.edit("allow-parent", f.parent);
  const sender = { status: "verified", cwd: f.parent, taskId: "existing" };
  assert.equal(bridgeReadiness({ sender, scope: f.scope, targetCwd: f.parent }).ready, true);
  assert.equal(bridgeReadiness({ sender, scope: f.scope, targetCwd: f.parent }).readyScope, "transport-identity-and-project");
  const sameProject = () => {};
  const unchecked = bridgeReadiness({ sender, scope: f.scope, targetCwd: f.parent, verifyTargetProject: sameProject, authorizationMode: "project-policy", existingTasks: "in-scope" });
  assert.equal(unchecked.authorizationMode, "project-policy");
  assert.equal(unchecked.existingTasks, "in-scope");
  assert.equal(unchecked.target.savedProject.status, "not_checked");
  const absentProject = { status: "absent", detail: "No saved project has this exact path." };
  const absent = bridgeReadiness({ sender, scope: f.scope, targetCwd: f.parent, verifyTargetProject: sameProject, savedProject: absentProject });
  assert.equal(absent.ready, true);
  assert.equal(absent.target.savedProject.status, "absent");
  const pinned = bridgeReadiness({ sender, scope: f.scope, targetCwd: f.parent, verifyTargetProject: sameProject, authorizationMode: "pinned-roots", savedProject: absentProject });
  assert.equal(pinned.ready, false);
  assert.deepEqual(pinned.issues.map((issue) => issue.code), ["NATIVE_SCOPE_UNVERIFIED"]);
  const matched = { status: "matched", projectId: "other-project", detail: "One saved local project matches this exact directory." };
  const crossProject = bridgeReadiness({ sender, scope: f.scope, targetCwd: f.parent, verifyTargetProject: () => { throw Object.assign(new Error("different project"), { code: "PROJECT_SCOPE_MISMATCH" }); }, savedProject: matched });
  assert.equal(crossProject.target.savedProject.status, "not_checked");
  assert.equal(crossProject.target.savedProject.projectId, undefined);
  const unverified = bridgeReadiness({ sender: { status: "unavailable", reason: "shared entry" }, scope: f.scope, targetCwd: f.parent, savedProject: matched });
  assert.equal(unverified.target.savedProject.projectId, undefined);
  const outsideRoots = bridgeReadiness({ sender, scope: { assert: () => { throw new Error("Working directory is outside CODEX_BRIDGE_ALLOWED_ROOTS"); } }, targetCwd: f.root, authorizationMode: "allowed-roots", savedProject: { status: "matched", detail: "visible only when authorized" } });
  assert.equal(outsideRoots.target.savedProject, undefined);
  assert.match(outsideRoots.issues[0].action, /CODEX_BRIDGE_ALLOWED_ROOTS/);
  assert.doesNotMatch(outsideRoots.issues[0].action, /shared project policy/);
  const bad = bridgeReadiness({ sender: { status: "unavailable", reason: "shared entry" }, scope: f.scope, targetCwd: f.root });
  assert.deepEqual(bad.issues.map((issue) => issue.code), ["SENDER_UNVERIFIED", "TARGET_NOT_AUTHORIZED"]);
});

test("readiness states the relay guidance once whether or not the diagnostic already carries it", (t) => {
  const f = fixture(t); f.edit("allow-parent", f.parent);
  const sender = { status: "verified", cwd: f.parent };
  for (const reason of [`Codex Desktop operation list_projects failed. ${RELAY_DOWN_GUIDANCE} Inspect the existing task before retrying a send.`, "Relay handshake failed", undefined]) {
    const { ready, issues: [issue] } = bridgeReadiness({ sender, scope: f.scope, nativeAvailable: false, nativeDiagnostic: { code: "RELAY_DOWN", reason } });
    assert.equal(ready, false);
    assert.equal(issue.detail, reason);
    assert.ok(issue.action);
    assert.equal(`${issue.detail ?? ""} ${issue.action}`.split(RELAY_DOWN_GUIDANCE).length - 1, 1);
  }
});

test("repository-bound project grants reject missing, broken and replaced Git metadata", (t) => {
  for (const change of ["missing", "broken", "replaced"]) {
    const f = fixture(t); const { main } = repo(f, change);
    f.edit("allow-project", main);
    fs.renameSync(path.join(main, ".git"), path.join(f.root, "saved-git"));
    if (change === "broken") fs.writeFileSync(path.join(main, ".git"), "gitdir: missing\n");
    if (change === "replaced") git(main, "init", "-b", "main");
    assert.equal(createProjectScope(f.file).allows(main), false, change);
  }
});

test("revocation retains registered worktree paths when their Git metadata disappears", (t) => {
  const f = fixture(t); const { main } = repo(f);
  const linked = path.join(f.parent, "linked");
  git(main, "worktree", "add", "--detach", linked);
  f.edit("allow-parent", f.parent);
  f.edit("revoke", main);
  fs.renameSync(path.join(linked, ".git"), path.join(f.root, "saved-pointer"));
  assert.equal(createProjectScope(f.file).allows(linked), false);
  f.edit("allow-project", main);
  assert.equal(f.scope.allows(linked), true);
});

test("revocation preserves saved repository evidence after missing metadata or directories", (t) => {
  for (const change of ["metadata", "directory"]) {
    const f = fixture(t); const { main, worktree } = repo(f, change);
    f.edit("allow-parent", f.parent);
    f.edit("allow-project", worktree);
    fs.renameSync(change === "metadata" ? path.join(worktree, ".git") : worktree, path.join(f.root, "removed"));
    f.edit("revoke", worktree);
    assert.equal(createProjectScope(f.file).allows(main), false, change);
  }
});

test("repository revocation survives common directory replacement under an authorized parent", (t) => {
  const f = fixture(t); const { main, worktree } = repo(f);
  f.edit("allow-parent", f.parent);
  f.edit("revoke", worktree);
  fs.renameSync(path.join(main, ".git"), path.join(f.root, "saved-common"));
  git(main, "init", "-b", "main");
  assert.equal(createProjectScope(f.file).allows(main), false);
  f.edit("allow-project", main);
  assert.equal(f.scope.allows(main), true);
});

test("broken Git metadata cannot downgrade to an authorized plain folder", (t) => {
  const f = fixture(t);
  f.edit("allow-parent", f.parent);
  const broken = path.join(f.parent, "broken"); fs.mkdirSync(broken);
  fs.writeFileSync(path.join(broken, ".git"), "gitdir: missing\n");
  assert.equal(f.scope.allows(broken), false);
  assert.throws(() => f.edit("allow-project", broken), /repository|Git/);
  const plain = path.join(f.parent, "plain"); fs.mkdirSync(plain);
  assert.equal(f.scope.allows(plain), true);
});


test("revocation refreshes late worktrees through the saved common directory after its grant path disappears", (t) => {
  const f = fixture(t); const { main, worktree } = repo(f);
  f.edit("allow-parent", f.parent);
  f.edit("allow-project", worktree);
  const late = path.join(f.parent, "late");
  git(main, "worktree", "add", "--detach", late);
  fs.renameSync(worktree, path.join(f.root, "removed-grant"));
  f.edit("revoke", worktree);
  assert.equal(f.scope.allows(late), false);
  fs.renameSync(path.join(late, ".git"), path.join(f.root, "late-pointer"));
  assert.equal(createProjectScope(f.file).allows(late), false);
});


test("revocation retains saved denials when the common Git directory is corrupt", (t) => {
  const f = fixture(t); const { main, worktree } = repo(f);
  f.edit("allow-parent", f.parent);
  f.edit("allow-project", worktree);
  fs.renameSync(path.join(main, ".git", "HEAD"), path.join(f.root, "saved-head"));
  f.edit("revoke", worktree);
  const policy = readProjectPolicy(f.file).policy;
  assert.equal(policy.grants.some(entry => entry.kind === "project"), false);
  assert.equal(policy.denies.length, 1);
  assert.match(f.scope.status().warnings.join(" "), /discovery failed/);
  fs.renameSync(path.join(worktree, ".git"), path.join(f.root, "saved-worktree-pointer"));
  assert.equal(f.scope.allows(worktree), false);
});

test("a policy saved with a byte order mark is accepted", (t) => {
  const f = fixture(t); const { main } = repo(f);
  f.edit("allow-project", main);
  fs.writeFileSync(f.file, `\uFEFF${fs.readFileSync(f.file, "utf8")}`);
  assert.equal(readProjectPolicy(f.file).policy.grants.length, 1);
  assert.equal(f.scope.allows(main), true);
});
