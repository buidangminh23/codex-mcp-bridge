import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { planDesktopWorkspace } from "../../../src/desktop-workspace.mjs";
import { captureDesktopProjectScope, captureProjectScope, recheckProjectScope } from "../../../src/project-scope.mjs";
import { directoryBinding, editProjectGrant, updateProjectPolicy } from "../../../src/project-policy.mjs";
import { BridgeSecurityPolicy } from "../../../src/security-policy.mjs";

function directory(...parts) {
  const cwd = path.join(...parts);
  fs.mkdirSync(cwd, { recursive: true });
  return cwd;
}

function fixture(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "bridge-desktop-workspace-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }));
  const senderCwd = directory(root, "sender");
  const plan = (cwd, options) => planDesktopWorkspace({ senderCwd, cwd, ...options });
  return { root, senderCwd, plan };
}

function alias(target, link) {
  fs.symlinkSync(target, link, process.platform === "win32" ? "junction" : "dir");
}

function repository(cwd) {
  execFileSync("git", ["-c", "core.hooksPath=", "init", "--quiet"], {
    cwd, windowsHide: true, stdio: "pipe", timeout: 30000,
    env: Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key))),
  });
}

function policy(env) {
  const security = new BridgeSecurityPolicy(env);
  return { rootPolicy: security.hardenedRoots, assertCwd: cwd => security.assertCwd(cwd) };
}

describe("Desktop workspace preparation", () => {
  it("plans without writes and creates only the requested missing components", t => {
    const { plan, senderCwd } = fixture(t);
    const cwd = path.join(senderCwd, "New project & notes", "src");
    const first = plan(cwd);
    assert.equal(first.cwd, cwd);
    assert.equal(first.missing, true);
    assert.deepEqual(fs.readdirSync(senderCwd), []);
    const prepared = first.prepare();
    assert.equal(prepared.cwd, cwd);
    assert.equal(prepared.created, true);
    assert.equal(prepared.identity, directoryBinding(cwd).identity);
    assert.deepEqual(fs.readdirSync(cwd), []);
    if (process.platform !== "win32") {
      for (const entry of [cwd, path.dirname(cwd)]) assert.equal(fs.statSync(entry).mode & 0o077, 0);
    }
    prepared.recheck();
    fs.writeFileSync(path.join(cwd, "keep"), "original");
    const second = plan(cwd);
    assert.equal(second.missing, false);
    assert.equal(second.prepare().created, false);
    assert.equal(fs.readFileSync(path.join(cwd, "keep"), "utf8"), "original");
  });

  it("reuses a directory another caller created between planning and preparation", t => {
    const { plan, senderCwd } = fixture(t);
    const cwd = path.join(senderCwd, "shared", "workspace");
    const first = plan(cwd), second = plan(cwd);
    const created = first.prepare(), reused = second.prepare();
    assert.equal(created.created, true);
    assert.equal(reused.created, false);
    assert.equal(created.identity, reused.identity);
    created.recheck();
    reused.recheck();
  });

  it("rejects nonlocal or unsafe input before planning any directories", t => {
    const { plan, senderCwd } = fixture(t);
    const prefix = senderCwd + path.sep;
    const invalid = [null, "", "relative", prefix + ".git", prefix + ".GIT/objects", prefix + "../child",
      prefix + "./child", prefix + "unsafe\nname", prefix + "extra "];
    if (process.platform === "win32") {
      invalid.push("\\\\server\\share\\project", "\\\\?\\" + senderCwd, "\\relative-to-drive",
        prefix + "aux.txt", prefix + "COM1", prefix + "file:stream", prefix + "child./other");
    }
    for (const cwd of invalid) assert.throws(() => plan(cwd), /absolute local|unsafe Desktop/i);
    assert.deepEqual(fs.readdirSync(senderCwd), []);
  });

  it("does not replace an ordinary file or create descendants through it", t => {
    const { plan, senderCwd } = fixture(t);
    const file = path.join(senderCwd, "existing");
    fs.writeFileSync(file, "unchanged");
    for (const cwd of [file, path.join(file, "child")]) assert.throws(() => plan(cwd), /not a directory|ENOTDIR/i);
    assert.equal(fs.readFileSync(file, "utf8"), "unchanged");
  });

  it("resolves an existing alias inside the workspace and notices retargeting before creation", t => {
    const { plan, senderCwd } = fixture(t);
    const first = directory(senderCwd, "first"), second = directory(senderCwd, "second");
    const link = path.join(senderCwd, "alias");
    alias(first, link);
    const existing = plan(link).prepare();
    assert.equal(existing.cwd, first);
    const pending = plan(path.join(link, "new"));
    assert.equal(pending.cwd, path.join(first, "new"));
    fs.unlinkSync(link);
    alias(second, link);
    assert.throws(existing.recheck, { code: "PROJECT_SCOPE_CHANGED" });
    assert.throws(pending.prepare, { code: "PROJECT_SCOPE_CHANGED" });
    for (const target of [first, second]) assert.deepEqual(fs.readdirSync(target), []);
  });

  it("blocks an alias outside the workspace both before and after planning", t => {
    const { root, plan, senderCwd } = fixture(t);
    const outside = directory(root, "outside");
    const redirect = path.join(senderCwd, "redirect");
    const cwd = path.join(redirect, "new");
    const pending = plan(cwd);
    alias(outside, redirect);
    assert.throws(() => plan(cwd), { code: "PROJECT_SCOPE_MISMATCH" });
    assert.throws(pending.prepare, /redirected/);
    assert.deepEqual(fs.readdirSync(outside), []);
  });

  it("stops before writing the next component if a newly created directory is redirected", t => {
    const { root, senderCwd, plan } = fixture(t);
    const outside = directory(root, "outside");
    const parent = path.join(senderCwd, "parent");
    const pending = plan(path.join(parent, "child"));
    const mkdir = fs.mkdirSync;
    t.mock.method(fs, "mkdirSync", (cwd, options) => {
      const result = mkdir(cwd, options);
      if (cwd === parent) {
        fs.renameSync(parent, parent + "-previous");
        alias(outside, parent);
      }
      return result;
    });
    assert.throws(pending.prepare, /redirected/);
    assert.deepEqual(fs.readdirSync(outside), []);
  });

  it("rejects a canonical destination inside Git metadata even through a local alias", t => {
    const { plan, senderCwd } = fixture(t);
    repository(senderCwd);
    const link = path.join(senderCwd, "metadata");
    alias(path.join(senderCwd, ".git"), link);
    assert.throws(() => plan(path.join(link, "project")), /unsafe Desktop/i);
  });

  it("binds the planned parent and the prepared destination to their original directory identities", t => {
    const { plan, senderCwd } = fixture(t);
    const parent = directory(senderCwd, "parent");
    const cwd = path.join(parent, "new");
    const pending = plan(cwd);
    fs.renameSync(parent, parent + "-old");
    fs.mkdirSync(parent);
    assert.throws(pending.prepare, { code: "PROJECT_SCOPE_CHANGED" });
    assert.equal(fs.existsSync(cwd), false);
    const ready = plan(cwd).prepare();
    fs.renameSync(cwd, cwd + "-old");
    fs.mkdirSync(cwd);
    assert.throws(ready.recheck, { code: "PROJECT_SCOPE_CHANGED" });
  });
});

describe("Desktop sender and project boundaries", () => {
  it("allows plain descendants only on the Desktop route and never siblings or ancestors", t => {
    const { root, senderCwd, plan } = fixture(t);
    const child = directory(senderCwd, "nested", "plain");
    const sibling = directory(root, "sender-copy");
    const scope = captureDesktopProjectScope(senderCwd, child);
    assert.equal(scope.desktopChild, true);
    assert.deepEqual(recheckProjectScope(scope), scope);
    assert.throws(() => captureProjectScope(senderCwd, child), { code: "PROJECT_SCOPE_MISMATCH" });
    for (const cwd of [root, sibling, path.join(sibling, "new"), path.join(root, "missing")]) {
      assert.throws(() => plan(cwd), { code: "PROJECT_SCOPE_MISMATCH" });
    }
    assert.throws(() => captureDesktopProjectScope(child, senderCwd), { code: "PROJECT_SCOPE_MISMATCH" });
  });

  it("does not use a home or filesystem root as a broad sender workspace", t => {
    const { root, senderCwd } = fixture(t);
    t.mock.method(os, "homedir", () => root);
    for (const parent of [root, path.parse(root).root]) {
      assert.throws(() => captureDesktopProjectScope(parent, senderCwd), { code: "PROJECT_SCOPE_MISMATCH" });
    }
    assert.throws(() => planDesktopWorkspace({ senderCwd: root, cwd: path.join(root, "missing") }), /specific project parent/);
  });

  it("preserves same-repository creation while excluding nested independent repositories", t => {
    const { senderCwd, plan } = fixture(t);
    repository(senderCwd);
    const cwd = path.join(senderCwd, "packages", "app");
    const prepared = plan(cwd).prepare();
    assert.equal(prepared.created, true);
    prepared.recheck();
    repository(cwd);
    assert.throws(prepared.recheck, { code: "PROJECT_SCOPE_MISMATCH" });
    assert.throws(() => plan(path.join(cwd, "new")), { code: "PROJECT_SCOPE_MISMATCH" });
    assert.equal(fs.existsSync(path.join(cwd, "new")), false);
  });

  it("stops when an independent repository appears under a plain sender during preparation", t => {
    const { senderCwd, plan } = fixture(t);
    const child = path.join(senderCwd, "new");
    const pending = plan(path.join(child, "workspace"));
    repository(directory(child));
    assert.throws(pending.prepare, { code: "PROJECT_SCOPE_MISMATCH" });
    assert.equal(fs.existsSync(path.join(child, "workspace")), false);
  });
});

describe("Desktop workspace authorization", () => {
  it("refuses new folders in pinned roots and rechecks the configured root for existing ones", t => {
    const { root, senderCwd, plan } = fixture(t);
    const link = path.join(root, "pinned");
    alias(senderCwd, link);
    const options = policy({ CODEX_BRIDGE_HARDENED: "1", CODEX_BRIDGE_THREAD_POLICY: "roots",
      CODEX_BRIDGE_REMAP: "0", CODEX_BRIDGE_AUTOSTART: "0", CODEX_BRIDGE_DESKTOP_TASKS: "1", CODEX_BRIDGE_ALLOWED_ROOTS: link });
    const cwd = path.join(senderCwd, "child");
    assert.throws(() => plan(cwd, options), /pinned roots/i);
    const existing = plan(directory(cwd), options).prepare();
    assert.equal(existing.created, false);
    fs.unlinkSync(link);
    alias(directory(root, "replacement"), link);
    assert.throws(existing.recheck, /retargeted|replaced/);
  });

  it("checks the live allowed roots before writing a missing path", t => {
    const { root, senderCwd, plan } = fixture(t);
    const cwd = path.join(senderCwd, "new");
    const allowed = policy({ CODEX_BRIDGE_ALLOWED_ROOTS: senderCwd });
    const denied = policy({ CODEX_BRIDGE_ALLOWED_ROOTS: directory(root, "other") });
    let active = allowed;
    const pending = plan(cwd, { assertCwd: candidate => active.assertCwd(candidate) });
    active = denied;
    assert.throws(pending.prepare, /outside CODEX_BRIDGE_ALLOWED_ROOTS/);
    assert.equal(fs.existsSync(cwd), false);
  });

  it("preserves a denied original path even when an alias now resolves to a permitted child", t => {
    const { root, senderCwd, plan } = fixture(t);
    const file = path.join(root, "policy.json");
    const blocked = directory(senderCwd, "blocked"), allowed = directory(senderCwd, "allowed");
    updateProjectPolicy(file, data => editProjectGrant(data, "allow-parent", senderCwd));
    updateProjectPolicy(file, data => editProjectGrant(data, "revoke", blocked));
    fs.renameSync(blocked, blocked + "-old");
    alias(allowed, blocked);
    const options = policy({ CODEX_BRIDGE_PROJECT_POLICY: file });
    assert.equal(options.rootPolicy.allows(allowed), true);
    assert.throws(() => plan(path.join(blocked, "new"), options), /revoked/);
    assert.deepEqual(fs.readdirSync(allowed), []);
  });

  it("honors project policy revocation before creation and before delivery", t => {
    const { root, senderCwd, plan } = fixture(t);
    const file = path.join(root, "policy.json");
    const edit = (action, target) => updateProjectPolicy(file, data => editProjectGrant(data, action, target));
    const cwd = path.join(senderCwd, "nested", "new");
    edit("allow-project", senderCwd);
    const options = policy({ CODEX_BRIDGE_PROJECT_POLICY: file });
    const pending = plan(cwd, options);
    edit("revoke", senderCwd);
    assert.throws(pending.prepare, /revoked/);
    assert.deepEqual(fs.readdirSync(senderCwd), []);
    edit("allow-project", senderCwd);
    const prepared = plan(cwd, options).prepare();
    assert.equal(prepared.created, true);
    prepared.recheck();
    edit("revoke", cwd);
    assert.throws(prepared.recheck, /revoked/);
    fs.renameSync(cwd, cwd + "-old");
    assert.throws(() => plan(cwd, options), /revoked/);
    assert.equal(fs.existsSync(cwd), false);
  });
});
