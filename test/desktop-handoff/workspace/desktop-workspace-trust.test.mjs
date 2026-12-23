import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { trustDesktopWorkspace } from "../../../src/desktop-workspace-trust.mjs";
import { scanTomlStatements } from "../../../src/codex-mcp-toml.mjs";

function fixture(t, app) {
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "desktop-trust-")));
  t.after(() => fs.rmSync(home, { recursive: true, force: true, maxRetries: 4 }));
  const env = { HOME: home, USERPROFILE: home, PATH: process.env.PATH, SystemRoot: process.env.SystemRoot };
  const cwd = path.join(home, "New project 'a.b' [12] 新");
  fs.mkdirSync(cwd);
  const file = app === "claude" ? path.join(home, ".claude.json") : path.join(home, ".codex", "config.toml");
  const write = raw => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, raw);
  };
  const read = () => fs.readFileSync(file, "utf8");
  const trust = options => trustDesktopWorkspace(cwd, { app, env, ...options });
  const key = cwd.split(path.sep).join("/");
  const header = "[projects." + JSON.stringify(cwd) + "]";
  return { app, home, cwd, env, file, read, write, trust, key, header };
}

for (const app of ["claude", "codex"]) {
  const initial = app === "claude" ? '{"theme":"light"}' : 'model = "example"\n';
  test(app + " creates trust only at the exact directory and leaves future requests unchanged", t => {
    const f = fixture(t, app);
    const first = f.trust();
    assert.deepEqual(first, { changed: true, cwd: f.cwd, app });
    const raw = f.read();
    if (app === "claude") {
      assert.deepEqual(JSON.parse(raw), { projects: { [f.key]: { hasTrustDialogAccepted: true } } });
    } else {
      assert.deepEqual(scanTomlStatements(raw).map(s => s.path), [["projects", f.cwd], ["trust_level"]]);
      assert.equal(raw, f.header + '\ntrust_level = "trusted"\n');
    }
    assert.equal(f.trust().changed, false);
    assert.equal(f.read(), raw);
    assert.equal(fs.readdirSync(path.dirname(f.file)).some(name => /backup|pending|lock/.test(name)), false);
    assert.equal(fs.existsSync(path.join(f.home, ".config", "GptClaudeBridge", "projects.json")), false);
  });

  test(app + " refuses unsafe targets and hardened mode before changing settings", t => {
    const f = fixture(t, app);
    for (const cwd of [f.home, path.parse(f.cwd).root, "relative", path.join(f.home, "missing")]) {
      assert.throws(() => trustDesktopWorkspace(cwd, { app, env: f.env }));
    }
    assert.throws(() => f.trust({ app: "other" }), /Unknown/);
    assert.throws(() => f.trust({ env: { ...f.env, CODEX_BRIDGE_HARDENED: "1" } }), /hardened/);
    assert.throws(() => f.trust({ recheck: () => false }), /scope/);
    assert.throws(() => f.trust({ recheck: async () => {} }), /synchronous/);
    assert.equal(fs.existsSync(f.file), false);
  });

  test(app + " refuses malformed, linked and concurrently locked configuration", t => {
    const f = fixture(t, app);
    for (const raw of ["{broken", Buffer.from([0xFF])]) {
      f.write(raw);
      assert.throws(() => f.trust());
      assert.deepEqual(fs.readFileSync(f.file), Buffer.from(raw));
    }
    f.write(initial);
    const linked = path.join(f.home, "original");
    fs.linkSync(f.file, linked);
    assert.throws(() => f.trust(), /linked/);
    assert.equal(f.read(), initial);
    fs.unlinkSync(linked);
    const lock = f.file + ".bridge-setup.lock";
    fs.writeFileSync(lock, "other owner");
    assert.throws(() => f.trust(), /EEXIST/);
    assert.equal(fs.readFileSync(lock, "utf8"), "other owner");
    assert.equal(f.read(), initial);
  });

  test(app + " detects configuration replacement even if all bytes match", t => {
    const f = fixture(t, app);
    f.write(initial);
    let checks = 0;
    assert.throws(() => f.trust({ recheck() {
      if (++checks === 2) {
        fs.renameSync(f.file, f.file + ".old");
        f.write(initial);
      }
    } }), /concurrently/);
    assert.equal(f.read(), initial);
  });

  test(app + " refuses replacement of a lock or a newly created settings file", t => {
    for (const replaceLock of [true, false]) {
      const f = fixture(t, app);
      const target = replaceLock ? f.file + ".bridge-setup.lock" : f.file;
      let checks = 0;
      assert.throws(() => f.trust({ recheck() {
        if (++checks !== 3) return;
        if (replaceLock) fs.renameSync(target, target + ".first");
        fs.writeFileSync(target, "external change");
      } }), /concurrently/);
      assert.equal(fs.readFileSync(target, "utf8"), "external change");
      assert.equal(fs.existsSync(f.file), !replaceLock);
    }
  });

  test(app + " refuses a redirected settings directory and whole-home aliases", t => {
    const f = fixture(t, app);
    const alias = path.join(f.home, "alias");
    fs.symlinkSync(f.home, alias, process.platform === "win32" ? "junction" : "dir");
    const env = { ...f.env, [app === "claude" ? "CLAUDE_CONFIG_DIR" : "CODEX_HOME"]: alias };
    assert.throws(() => f.trust({ env }), /configuration directory/);
    assert.throws(() => trustDesktopWorkspace(alias, { app, env: f.env }), /user home/);
    assert.equal(fs.existsSync(path.join(f.home, path.basename(f.file))), false);
  });

  test(app + " detects a replaced workspace before committing and removes its own lock", t => {
    const f = fixture(t, app);
    f.write(initial);
    let checks = 0;
    assert.throws(() => f.trust({ recheck() {
      if (++checks === 3) {
        fs.renameSync(f.cwd, f.cwd + ".old");
        fs.mkdirSync(f.cwd);
      }
    } }), /directory changed/);
    assert.equal(f.read(), initial);
    assert.equal(fs.readdirSync(path.dirname(f.file)).some(name => /pending|lock/.test(name)), false);
  });

  test(app + " restores only its own edits if the final authorization check fails", t => {
    for (const original of [initial, null]) {
      const f = fixture(t, app);
      if (original) f.write(initial);
      let checks = 0;
      assert.throws(() => f.trust({ recheck() { if (++checks === 4) throw new Error("revoked"); } }), /revoked/);
      assert.equal(fs.existsSync(f.file) ? f.read() : null, original);
    }
  });

  test(app + " preserves a concurrent user change during verification", t => {
    const f = fixture(t, app);
    f.write(initial);
    let checks = 0;
    assert.throws(() => f.trust({ recheck() {
      if (++checks === 4) f.write("new content from another app");
    } }), error => error.onboarding?.status === "partial_needs_review");
    assert.equal(f.read(), "new content from another app");
  });

  test(app + " uses the configured settings directory without modifying the defaults", t => {
    const f = fixture(t, app);
    const dir = path.join(f.home, "different");
    const env = { ...f.env, [app === "claude" ? "CLAUDE_CONFIG_DIR" : "CODEX_HOME"]: dir };
    assert.equal(f.trust({ env }).changed, true);
    assert.equal(fs.existsSync(path.join(dir, path.basename(f.file))), true);
    assert.equal(fs.existsSync(f.file), false);
  });

  test(app + " rejects ambiguous settings roots before creating files or directories", t => {
    const f = fixture(t, app);
    const variable = app === "claude" ? "CLAUDE_CONFIG_DIR" : "CODEX_HOME";
    const original = fs.readdirSync(f.home);
    for (const dir of [path.parse(f.home).root, "relative", f.home + "/other/../redirect", f.home + "/./nested", f.home + "/new\nline"]) {
      assert.throws(() => f.trust({ env: { ...f.env, [variable]: dir } }), /directory|path/);
    }
    assert.deepEqual(fs.readdirSync(f.home), original);
  });
}

test("Claude preserves unrelated JSON bytes and extends the exact project", t => {
  const f = fixture(t, "claude");
  const original = '\uFEFF{\r\n "metadata": {"unrelated": [{"value":"}"}], "large":123456789123456789123456789},\r\n "projects": {' +
    JSON.stringify(f.key) + ': {"history":[]}, "elsewhere": {"hasTrustDialogAccepted":false}}}\r\n';
  f.write(original);
  const result = f.trust();
  assert.equal(fs.readFileSync(result.backup, "utf8"), original);
  assert.equal(f.read(), original.replace('{"history":[]}', '{"hasTrustDialogAccepted": true,"history":[]}'));
  assert.equal(f.trust().changed, false);
});

test("Claude refuses ambiguous, invalid and explicitly declined project trust", t => {
  const f = fixture(t, "claude");
  const key = JSON.stringify(f.key);
  for (const raw of [
    "[]", '{"projects":false}', '{"projects":{},"projects":{}}', '{"projects":{' + key + ':null}}',
    '{"projects":{' + key + ':{},"' + f.key + '/":{}}}',
    '{"projects":{' + key + ':{"hasTrustDialogAccepted":false}}}',
    '{"projects":{' + key + ':{"hasTrustDialogAccepted":null}}}',
    '{"projects":{' + key + ':{"hasTrustDialogAccepted":false,"hasTrustDialogAccepted":true}}}',
  ]) {
    f.write(raw);
    assert.throws(() => f.trust());
    assert.equal(f.read(), raw);
  }
});

test("Claude leaves duplicate records alone and never trusts past a declined one", t => {
  const f = fixture(t, "claude");
  const records = (canonical, duplicate) => JSON.stringify({ projects: { [f.key + "/"]: duplicate, [f.key]: canonical } });
  const accepted = { hasTrustDialogAccepted: true }, declined = { hasTrustDialogAccepted: false };
  f.write(records(accepted, declined));
  assert.equal(f.trust().changed, false);
  assert.equal(f.read(), records(accepted, declined));
  for (const raw of [records({}, declined), records(declined, accepted), records({}, accepted)]) {
    f.write(raw);
    assert.throws(() => f.trust(), /Ambiguous/);
    assert.equal(f.read(), raw);
  }
});

test("Claude records exact child trust even under a trusted Git root and respects root denials", t => {
  const f = fixture(t, "claude");
  execFileSync("git", ["-C", f.cwd, "init", "-b", "main"], { env: f.env, stdio: "pipe", windowsHide: true });
  const nested = path.join(f.cwd, "nested");
  fs.mkdirSync(nested);
  const trustChild = () => trustDesktopWorkspace(nested, { app: f.app, env: f.env });
  f.write(JSON.stringify({ projects: { [f.key]: { hasTrustDialogAccepted: true } } }));
  assert.equal(trustChild().changed, true);
  assert.deepEqual(JSON.parse(f.read()).projects, {
    [f.key]: { hasTrustDialogAccepted: true },
    [f.key + "/nested"]: { hasTrustDialogAccepted: true },
  });
  assert.equal(trustChild().changed, false);
  f.write("{}");
  assert.equal(trustChild().changed, true);
  assert.deepEqual(Object.keys(JSON.parse(f.read()).projects), [f.key + "/nested"]);
  f.write(JSON.stringify({ projects: {
    [f.key]: { hasTrustDialogAccepted: false },
    [f.key + "/nested"]: { hasTrustDialogAccepted: true },
  } }));
  assert.throws(trustChild, /declined/);
});

test("Codex preserves comments, unrelated tables, line endings and quoted dots", t => {
  const f = fixture(t, "codex");
  const original = '\uFEFFmodel = "example"\r\n' + f.header + ' # keep\r\nkey = "value"\r\n[other]\r\ntrust_level = "untrusted"\r\n';
  f.write(original);
  const result = f.trust();
  assert.equal(fs.readFileSync(result.backup, "utf8"), original);
  assert.equal(f.read(), original.replace('key =', 'trust_level = "trusted"\r\nkey ='));
  assert.equal(f.trust().changed, false);
});

test("Codex preserves unrelated string content and recognizes a dotted trusted value", t => {
  const f = fixture(t, "codex");
  const original = 'notes = """\n' + f.header + '\ntrust_level = "untrusted"\n"""';
  f.write(original);
  f.trust();
  assert.equal(f.read(), original + '\n' + f.header + '\ntrust_level = "trusted"\n');
  const dotted = 'projects.' + JSON.stringify(f.cwd) + ".trust_level = 'trusted'";
  f.write(dotted);
  assert.equal(f.trust().changed, false);
  assert.equal(f.read(), dotted);
});

test("Codex rejects conflicting aliases, malformed tables and previous denials", t => {
  const f = fixture(t, "codex");
  for (const raw of [
    f.header + '\ntrust_level = "untrusted"\n',
    f.header + '\ntrust_level = [1,2]\n',
    f.header + '\ntrust_level = "trusted"\ntrust_level = "trusted"\n',
    f.header + '\nother = 1\n"other" = 2\n',
    f.header + ' trust_level = "untrusted"',
    f.header + '\rtrust_level = "untrusted"',
    f.header + '\n[projects]\n' + JSON.stringify(f.cwd) + '.trust_level = "trusted"',
    '[projects]\n[projects]',
    '[[other]] trailing text',
    f.header + '\n' + f.header,
    f.header + '\n[projects.' + JSON.stringify(f.cwd + path.sep) + ']\n',
    "projects = {}",
    "[projects]\n" + JSON.stringify(f.cwd) + ' = {trust_level="untrusted"}',
    "projects." + JSON.stringify(f.cwd) + '.trust_level = "untrusted"',
  ]) {
    f.write(raw);
    assert.throws(() => f.trust());
    assert.equal(f.read(), raw);
  }
});

test("Windows trust matching recognizes extended drive paths", { skip: process.platform !== "win32" }, t => {
  const f = fixture(t, "codex");
  const extended = "[projects." + JSON.stringify(path.toNamespacedPath(f.cwd).toUpperCase()) + "]";
  f.write(extended + "\ntrust_level = 'trusted'");
  assert.equal(f.trust().changed, false);
  f.write(extended + "\ntrust_level = 'untrusted'");
  assert.throws(() => f.trust(), /untrusted/);
});

test("Codex accepts one folder saved under two spellings only when both are trusted", { skip: process.platform !== "win32" }, t => {
  const f = fixture(t, "codex");
  const other = f.key[0].toLowerCase() + f.key.slice(1).toUpperCase();
  const table = (name, level) => "[projects." + JSON.stringify(name) + "]\ntrust_level = \"" + level + "\"\n";
  const both = table(f.key, "trusted") + table(other, "trusted");
  f.write(both);
  assert.equal(f.trust().changed, false);
  assert.equal(f.read(), both);
  for (const raw of [table(f.key, "trusted") + table(other, "untrusted"), table(f.key, "untrusted") + table(other, "trusted"),
    table(f.key, "trusted") + "[projects." + JSON.stringify(other) + "]\n"]) {
    f.write(raw);
    assert.throws(() => f.trust());
    assert.equal(f.read(), raw);
  }
});
