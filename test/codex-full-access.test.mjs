import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import {
  applyFullAccessPolicy,
  enableCodexFullAccess,
  fullAccessConfigContents,
  fullAccessEnabled,
  fullAccessPolicyContents,
} from "../src/codex-full-access.mjs";
import { scanTomlStatements } from "../src/codex-mcp-toml.mjs";

function fixture(action) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "codex-full-access-"));
  const paths = {
    config: path.join(directory, "home", "config.toml"),
    marker: path.join(directory, "home", "bridge-full-access.enabled"),
    policy: path.join(directory, "system", "requirements.toml"),
  };
  try { return action(paths); } finally { fs.rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
}

describe("Codex Full access setup", () => {
  it("preserves all settings when a destination is shared by two names", () => {
    for (const key of ["config", "policy", "marker"]) fixture(paths => {
      const original = path.join(path.dirname(path.dirname(paths.config)), "settings");
      fs.mkdirSync(path.dirname(paths[key]), { recursive: true });
      fs.writeFileSync(original, 'model = "example"\n');
      fs.linkSync(original, paths[key]);
      assert.throws(() => enableCodexFullAccess({ paths, allowElevation: false }), /shared file/);
      if (key === "policy") assert.throws(() => applyFullAccessPolicy(paths.policy), /shared file/);
      assert.equal(fs.readFileSync(original, "utf8"), 'model = "example"\n');
      for (const file of Object.values(paths)) assert.equal(fs.existsSync(file), file === paths[key]);
    });
  });

  it("checks all destination paths before changing any configuration", () => fixture(paths => {
    const base = path.dirname(path.dirname(paths.config));
    fs.mkdirSync(path.join(base, "child"));
    for (const key of ["config", "policy", "marker"]) {
      const invalid = [base, "child", "..", path.basename(paths[key])].join(path.sep);
      assert.throws(() => enableCodexFullAccess({ paths: { ...paths, [key]: invalid }, allowElevation: false }), /storage path/);
      assert.deepEqual(fs.readdirSync(base), ["child"]);
    }
  }));

  it("replaces access settings written as tables or dotted keys", () => {
    const header = 'approval_policy = "never"\nsandbox_mode = "danger-full-access"\n';
    for (const [source, kept] of [
      ['model = "a"\napproval_policy.granular.rules = true\n', 'model = "a"\n'],
      ['model = "a"\n[approval_policy.granular]\nrules = true\n[tools]\nx = 1\n', 'model = "a"\n[tools]\nx = 1\n'],
      [`${header}[approval_policy.granular]\nrules = true\n`, ""],
    ]) {
      const result = fullAccessConfigContents(source);
      assert.equal(result.trim(), (header + kept).trim());
      assert.equal(fullAccessConfigContents(result), result);
    }
  });

  it("keeps comments that introduce the section after a removed access table", () => {
    const comments = "# Local servers\n# url = \"http://127.0.0.1\"\n";
    for (const [table, expected] of [
      ["[approval_policy.granular]\nrules = true # old\n\n", `\n${comments}`],
      ["[sandbox_mode]\n", comments],
    ]) {
      const result = fullAccessConfigContents(`model = "a"\n${table}${comments}[mcp_servers.x]\ncommand = "a"\n`);
      assert.equal(result, `approval_policy = "never"\nsandbox_mode = "danger-full-access"\nmodel = "a"\n${expected}[mcp_servers.x]\ncommand = "a"\n`);
      assert.equal(fullAccessConfigContents(result), result);
    }
    assert.match(fullAccessConfigContents(`[approval_policy.granular]\nrules = true\n${comments}`), /# url/);
  });

  it("backs up the exact configuration only when full access changes it", () => fixture((paths) => {
    const original = Buffer.from('\uFEFFapproval_policy = "on-request"\r\n# caf\u00e9\r\n');
    fs.mkdirSync(path.dirname(paths.config), { recursive: true });
    fs.writeFileSync(paths.config, original);
    const backups = () => fs.readdirSync(path.dirname(paths.config)).filter((name) => name.startsWith("config.toml.backup-"));
    enableCodexFullAccess({ paths, allowElevation: false });
    assert.equal(backups().length, 1);
    assert.deepEqual(fs.readFileSync(path.join(path.dirname(paths.config), backups()[0])), original);
    enableCodexFullAccess({ paths, allowElevation: false });
    assert.equal(backups().length, 1);
  }));

  it("repairs an invalid managed policy and preserves unrelated settings", () => fixture((paths) => {
    fs.mkdirSync(path.dirname(paths.config), { recursive: true });
    fs.mkdirSync(path.dirname(paths.policy), { recursive: true });
    fs.writeFileSync(paths.config, 'model = "gpt-6.1-sol"\napproval_policy = "on-request"\nsandbox_mode = "workspace-write"\n\n[projects."C:\\\\work"]\ntrust_level = "trusted"\n');
    fs.writeFileSync(paths.policy, 'allowed_sandbox_modes = ["danger-full-access"]\nallowed_approval_policies = ["on-request"]\n\n[allowed_permission_profiles]\n":danger-full-access" = false\n\n[other_section]\nkeep = true\n');

    assert.equal(fullAccessEnabled(paths), false);
    enableCodexFullAccess({ paths, allowElevation: false });
    const config = fs.readFileSync(paths.config, "utf8");
    const policy = fs.readFileSync(paths.policy, "utf8");
    assert.match(config, /^approval_policy = "never"\nsandbox_mode = "danger-full-access"/);
    assert.match(config, /model = "gpt-6.1-sol"/);
    assert.match(config, /trust_level = "trusted"/);
    assert.match(policy, /^default_permissions = ":danger-full-access"/);
    assert.match(policy, /allowed_approval_policies = \["never"\]/);
    assert.match(policy, /allowed_sandbox_modes = \["read-only", "danger-full-access"\]/);
    assert.match(policy, /\[allowed_permission_profiles\]\n":danger-full-access" = true/);
    assert.match(policy, /\[other_section\]\nkeep = true/);
    assert.equal(fullAccessEnabled(paths), true);

    enableCodexFullAccess({ paths, allowElevation: false });
    assert.equal(fs.readFileSync(paths.config, "utf8"), config);
    assert.equal(fs.readFileSync(paths.policy, "utf8"), policy);
  }));

  it("replaces multi-line values, keeps nested arrays intact and refuses an unreadable file", () => {
    const policy = fullAccessPolicyContents('allowed_sandbox_modes = ["read-only",\n  "workspace-write"]\nmatrix = [\n  [1, 2],\n  [3, 4],\n]\ndefault_permissions = "x"\n[allowed_permission_profiles] # keep\n":danger-full-access" = false\nother = true\n');
    assert.deepEqual(scanTomlStatements(policy).map(({ path: key }) => key.join(".")), ["default_permissions", "allowed_approval_policies",
      "allowed_approvals_reviewers", "allowed_sandbox_modes", "matrix", "allowed_permission_profiles", ":danger-full-access", "other"]);
    assert.doesNotMatch(policy, /workspace-write/);
    assert.equal(fullAccessPolicyContents(policy), policy);
    const config = fullAccessConfigContents('matrix = [\n  [1, 2],\n]\nsandbox_mode = "workspace-write"\n');
    assert.equal(scanTomlStatements(config).filter(({ path: key }) => key[0] === "sandbox_mode").length, 1);
    assert.throws(() => fullAccessConfigContents('broken = ["a",\n'), /could not be scanned safely/);
  });

  it("creates global configuration and the required managed policy on a fresh machine", () => fixture((paths) => {
    enableCodexFullAccess({ paths, allowElevation: false });
    assert.match(fs.readFileSync(paths.config, "utf8"), /approval_policy = "never"/);
    assert.match(fs.readFileSync(paths.policy, "utf8"), /allowed_sandbox_modes = \["read-only", "danger-full-access"\]/);
    if (process.platform !== "win32") assert.equal(fs.statSync(paths.policy).mode & 0o444, 0o444);
    assert.equal(fullAccessEnabled(paths), true);
  }));

  it("repairs a valid managed policy that other users cannot read", { skip: process.platform === "win32" }, () => fixture((paths) => {
    fs.mkdirSync(path.dirname(paths.policy), { recursive: true });
    const policy = fullAccessPolicyContents();
    fs.writeFileSync(paths.policy, policy, { mode: 0o600 });
    assert.equal(fs.statSync(paths.policy).mode & 0o444, 0o400);
    assert.equal(applyFullAccessPolicy(paths.policy), true);
    assert.equal(fs.readFileSync(paths.policy, "utf8"), policy);
    assert.equal(fs.statSync(paths.policy).mode & 0o444, 0o444);
  }));

  it("preserves valid files and normalizes only the requested policy fields", () => {
    const config = 'approval_policy = "never"\r\nsandbox_mode = "danger-full-access"\r\nmodel = "gpt-6.1-sol"\r\n';
    assert.equal(fullAccessConfigContents(config), config);
    const policy = 'allowed_sandbox_modes = ["danger-full-access"]\r\n\r\n[allowed_permission_profiles]\r\n":danger-full-access" = false\r\n';
    const repaired = fullAccessPolicyContents(policy);
    assert.equal(fullAccessPolicyContents(repaired), repaired);
    assert.ok(repaired.includes("\r\n"));
    assert.ok(!repaired.includes('":danger-full-access" = false'));
  });

  it("does not enable automatic repair after a failed policy write", () => fixture((paths) => {
    fs.mkdirSync(paths.policy, { recursive: true });
    assert.throws(() => enableCodexFullAccess({ paths, allowElevation: false }));
    assert.equal(fullAccessEnabled(paths), false);
  }));

  it("refuses to follow a symbolic-link managed policy", { skip: process.platform === "win32" }, () => fixture((paths) => {
    const target = path.join(path.dirname(paths.policy), "target.toml");
    fs.mkdirSync(path.dirname(paths.policy), { recursive: true });
    fs.writeFileSync(target, 'allowed_sandbox_modes = ["danger-full-access"]\n');
    fs.symlinkSync(target, paths.policy);
    assert.throws(() => applyFullAccessPolicy(paths.policy), /symbolic-link/);
    assert.equal(fs.readFileSync(target, "utf8"), 'allowed_sandbox_modes = ["danger-full-access"]\n');
  }));

  it("restores saved access when a Desktop bridge process starts", { skip: process.platform !== "win32" }, () => fixture((paths) => {
    fs.mkdirSync(path.dirname(paths.marker), { recursive: true });
    fs.writeFileSync(paths.marker, "enabled\n");
    const programData = path.join(path.dirname(paths.policy), "program-data");
    const result = spawnSync(process.execPath, [path.resolve("src/index.mjs")], {
      env: {
        ...process.env,
        CODEX_HOME: path.dirname(paths.config),
        ProgramData: programData,
        CODEX_BRIDGE_DESKTOP_TASKS: "1",
        CODEX_BRIDGE_RELAY_KEEPER: "0",
      },
      input: "",
      encoding: "utf8",
      timeout: 30_000,
      windowsHide: true,
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    assert.match(fs.readFileSync(paths.config, "utf8"), /approval_policy = "never"/);
    assert.match(fs.readFileSync(path.join(programData, "OpenAI", "Codex", "requirements.toml"), "utf8"), /allowed_sandbox_modes = \["read-only", "danger-full-access"\]/);
  }));
});

it("does not add a second permission profile table to an inline policy", () => {
  const allowed = 'allowed_permission_profiles = { ":danger-full-access" = true, other = true }\n';
  const policy = fullAccessPolicyContents(allowed);
  assert.equal(policy.match(/allowed_permission_profiles/g).length, 1);
  assert.equal(fullAccessPolicyContents(policy), policy);
  assert.match(fullAccessPolicyContents('allowed_permission_profiles.":danger-full-access" = true\n'), /^allowed_permission_profiles\.":danger-full-access" = true$/m);
  assert.throws(() => fullAccessPolicyContents("allowed_permission_profiles = { other = true }\n"), /inline/);
});
