import assert from "node:assert/strict";
import { test } from "node:test";
import { constants } from "node:fs";
import { fileURLToPath } from "node:url";
import { readAntigravityConfigurationJson, resolveAntigravitySenderContext } from "../src/antigravity-sender-context.mjs";

const id = "11111111-1111-4111-8111-111111111111";
const projectId = "22222222-2222-4222-8222-222222222222";
const prefix = "antigravity.google/";

function fixture() {
  const meta = { [prefix + "conversation_id"]: id, [prefix + "workspace_paths"]: ["C:\\Work\\Project"], [prefix + "root_conversation_id"]: id };
  const ancestry = [{ pid: 200, parentPid: 100, processStart: "2000" }, { pid: 100, parentPid: 50, processStart: "1000" }];
  const images = [{ pid: 200, executable: "C:\\Apps\\Antigravity\\resources\\bin\\language_server.exe" }, { pid: 100, executable: "C:\\Apps\\Antigravity\\Antigravity.exe" }];
  const global = { userSettings: { autoExecutionPolicy: "CASCADE_COMMANDS_AUTO_EXECUTION_EAGER", enableTerminalSandbox: false, nonWorkspaceFileAccessPolicy: "AGENT_SETTING_POLICY_ALLOW", artifactReviewMode: "ARTIFACT_REVIEW_MODE_TURBO", browserJsExecutionPolicy: "BROWSER_JS_EXECUTION_POLICY_TURBO", permissionGrantsV2Migrated: true, globalPermissionGrants: { allow: ["mcp(*)"] } } };
  const project = { id: projectId, projectResources: { resources: [{ gitFolder: { folderUri: "file:///C:/Work/Project" } }] }, settings: {}, permissionGrants: { v2Migrated: true } };
  const native = { conversationId: id, cwd: "C:\\Work\\Project", projectId, surface: "desktop" };
  const deps = { home: "C:\\Home", platform: "win32", parentPid: 200, readAncestry: async () => ancestry, readExecutables: async () => images, realpath: async (value) => value, stat: async () => ({ isDirectory: () => true }), readNative: async (requested) => { assert.equal(requested, id); return native; }, readJson: async (file) => structuredClone(file.endsWith("config.json") ? global : project) };
  return { meta, ancestry, images, global, project, native, deps, resolve: () => resolveAntigravitySenderContext(meta, deps) };
}

function darwinFixture() {
  const f = fixture();
  f.deps.platform = "darwin";
  f.deps.home = "/Users/<user>";
  delete f.meta[prefix + "workspace_paths"];
  f.meta[prefix + "artifacts_dir"] = `/Users/<user>/.gemini/antigravity/brain/${id}`;
  f.images[0].executable = "/Applications/Antigravity.app/Contents/Resources/bin/language_server";
  f.images[1].executable = "/Applications/Antigravity.app/Contents/MacOS/Antigravity";
  f.ancestry[0].processStart = "Wed Oct 28 10:00:01 2026";
  f.ancestry[1].processStart = "Wed Oct 28 10:00:00 2026";
  f.native.cwd = "/Users/<user>/Work/Example Project";
  f.project.projectResources.resources[0].gitFolder.folderUri = "file:///Users/<user>/Work/Example%20Project";
  f.deps.readJson = async (file) => {
    assert.ok(["/Users/<user>/.gemini/config/config.json", `/Users/<user>/.gemini/config/projects/${projectId}.json`].includes(file));
    return structuredClone(file.endsWith("config.json") ? f.global : f.project);
  };
  return f;
}

test("supervisor ancestry preserves the exact native host check on Windows and macOS", async () => {
  for (const make of [fixture, darwinFixture]) {
    const f = make();
    f.ancestry.unshift({ pid: 300, parentPid: 200, processStart: f.deps.platform === "win32" ? "3000" : "Wed Oct 28 10:00:02 2026" });
    f.images.unshift({ pid: 300, executable: f.deps.platform === "win32" ? "C:\\Program Files\\nodejs\\node.exe" : "/usr/local/bin/node" });
    f.deps.parentPid = 300;
    assert.equal((await f.resolve()).status, "verified");
    f.images[1].executable = f.deps.platform === "win32" ? "C:\\agy\\agy.exe" : "/usr/local/bin/agy";
    assert.equal((await f.resolve()).status, "unverified");
  }
});

test("darwin App ancestry and exact native project verify without optional workspace metadata", async () => {
  const f = darwinFixture();
  const result = await f.resolve();
  assert.equal(result.status, "verified");
  assert.equal(result.cwd, "/Users/<user>/Work/Example Project");
  assert.equal(result.projectId, projectId);
  assert.equal(result.conversationId, id);
  assert.equal(result.surface, "desktop");
  assert.equal(result.mode, "bypass");
  f.meta[prefix + "workspace_paths"] = [f.native.cwd];
  f.project.permissionGrants.permissionGrants = { ask: ["shell(*)"] };
  const restricted = await f.resolve();
  assert.equal(restricted.status, "verified");
  assert.equal(restricted.mode, "prompting");
  assert.notEqual(restricted.permissionFingerprint, result.permissionFingerprint);
});

test("darwin denies mismatched installations, CLI ancestors, native identity and project workspace", async () => {
  for (const change of [
    (f) => { f.images[1].executable = "/Users/<user>/Applications/Antigravity.app/Contents/MacOS/Antigravity"; },
    (f) => { f.images[0].executable = "/Users/<user>/.local/bin/agy"; },
    (f) => { f.ancestry[0].parentPid = 99; },
    (f) => { f.native.conversationId = projectId; },
    (f) => { f.native.surface = "cli"; },
    (f) => { f.native.cwd = "/Users/<user>/Work/Other"; },
    (f) => { f.project.projectResources.resources[0].gitFolder.folderUri = "file:///Users/<user>/Work/Other"; },
    (f) => { f.meta[prefix + "workspace_paths"] = ["/Users/<user>/Work/Other"]; },
  ]) {
    const f = darwinFixture();
    change(f);
    assert.equal((await f.resolve()).status, "unverified");
  }
});

test("verifies exact native caller and complete legacy unrestricted policy without an account claim", async () => {
  const f = fixture();
  const result = await f.resolve();
  assert.equal(result.status, "verified");
  assert.equal(result.mode, "bypass");
  assert.equal(result.id, id);
  assert.equal(result.conversationId, id);
  assert.equal(result.cwd, "c:\\work\\project");
  assert.equal(result.projectId, projectId);
  assert.equal(result.surface, "desktop");
  assert.match(result.permissionFingerprint, /^[a-f0-9]{64}$/);
  assert.equal(result.accountId, undefined);
});

test("rejects absent, malformed and nested caller metadata before native reads", async () => {
  const cases = [null, {}, { [prefix + "conversation_id"]: "invalid" }, { [prefix + "workspace_paths"]: [] }, { [prefix + "workspace_paths"]: null }, { [prefix + "workspace_paths"]: "C:\\Work\\Project" }, { [prefix + "parent_conversation_id"]: projectId }, { [prefix + "root_conversation_id"]: projectId }];
  for (const patch of cases) {
    const f = fixture();
    let reads = 0;
    f.deps.readNative = async () => { reads++; return f.native; };
    const result = await resolveAntigravitySenderContext(patch === null ? null : Object.keys(patch).length ? { ...f.meta, ...patch } : {}, f.deps);
    assert.equal(result.status, "unverified");
    assert.equal(reads, 0);
  }
});

test("derives absent workspace metadata from exact native Desktop conversation and project", async () => {
  const f = fixture();
  delete f.meta[prefix + "workspace_paths"];
  f.meta[prefix + "artifacts_dir"] = "C:\\Home\\.gemini\\antigravity\\brain\\" + id;
  const result = await f.resolve();
  assert.equal(result.status, "verified");
  assert.equal(result.conversationId, id);
  assert.equal(result.cwd, "c:\\work\\project");
  assert.equal(result.projectId, projectId);
  f.native.cwd = "C:\\Other";
  assert.equal((await f.resolve()).status, "unverified");
  f.native.cwd = undefined;
  assert.equal((await f.resolve()).status, "unverified");
});

test("macOS multi-root projects keep the native cwd and policy with absent, reordered or partial workspace paths", async () => {
  const f = darwinFixture();
  const parent = "/Users/<user>/Work";
  f.project.settings.sandboxMode = true;
  const expected = await f.resolve();
  assert.equal(expected.mode, "prompting");
  f.project.projectResources.resources.unshift({ folderUri: "file:///Users/<user>/Work" });
  assert.deepEqual(await f.resolve(), expected);
  for (const paths of [[parent, f.native.cwd], [f.native.cwd, parent], [parent], [f.native.cwd]]) {
    f.meta[prefix + "workspace_paths"] = paths;
    assert.deepEqual(await f.resolve(), expected);
  }
  f.native.cwd = parent;
  assert.deepEqual(await f.resolve(), { ...expected, cwd: parent });
});

test("native multi-root conversations keep their primary folder and verify every native path without MCP paths", async () => {
  const f = darwinFixture();
  const primary = f.native.cwd;
  const child = primary + "/test";
  f.project.projectResources.resources.unshift({ gitFolder: { folderUri: "file:///Users/<user>/Work/Example%20Project/test" } });
  f.native.workspacePaths = [primary, child];
  const sender = await f.resolve();
  assert.equal(sender.status, "verified");
  assert.equal(sender.cwd, primary);
  f.meta[prefix + "workspace_paths"] = [child];
  assert.deepEqual(await f.resolve(), sender);
  for (const paths of [[child, primary], [primary, "/unregistered"], [primary, primary], [], null, "bad"]) {
    f.native.workspacePaths = paths;
    assert.equal((await f.resolve()).status, "unverified");
  }
});

test("Windows multi-root projects match canonical folders across aliases and casing", async () => {
  const f = fixture();
  const expected = await f.resolve();
  assert.equal(expected.mode, "bypass");
  f.project.projectResources.resources.push({ folderUri: "file:///C:/Other%20Folder" });
  f.deps.realpath = async (value) => value === "C:\\Alias" ? "C:\\Other Folder" : value;
  f.meta[prefix + "workspace_paths"] = ["C:\\Alias", "C:\\WORK\\project"];
  assert.deepEqual(await f.resolve(), expected);
});

test("rejects unlisted native and reported workspaces even below a registered parent", async () => {
  const f = fixture();
  f.project.projectResources.resources.push({ folderUri: "file:///C:/Work" });
  for (const path of ["C:\\Other", "C:\\Work\\Other", "C:\\Work\\Project\\src", "relative", null]) {
    f.meta[prefix + "workspace_paths"] = [f.native.cwd, path];
    assert.equal((await f.resolve()).status, "unverified");
  }
  f.meta[prefix + "workspace_paths"] = ["C:\\Work", "C:\\Work\\Project"];
  f.native.cwd = "C:\\Work\\Other";
  assert.equal((await f.resolve()).status, "unverified");
});

test("validates every project folder even after a match and rejects duplicate canonical roots", async () => {
  const folderUri = "file:///C:/Other";
  for (const resource of [null, {}, { folderUri, gitFolder: { folderUri } }, { gitFolder: {} },
    { folderUri: "https://example.invalid/other" }, { folderUri: folderUri + "?query" },
    { folderUri: folderUri + "#fragment" }, { folderUri: "file:///C:/WORK/project" }]) {
    const f = fixture();
    f.project.projectResources.resources.push(resource);
    assert.equal((await f.resolve()).status, "unverified");
  }
});

test("rejects an existing file registered as a secondary project folder", async () => {
  const f = process.platform === "win32" ? fixture() : darwinFixture();
  delete f.deps.stat;
  const directory = new URL(".", import.meta.url);
  f.native.cwd = fileURLToPath(directory);
  f.meta[prefix + "workspace_paths"] = [f.native.cwd];
  f.project.projectResources.resources = [{ folderUri: directory.href }];
  assert.equal((await f.resolve()).status, "verified");
  f.project.projectResources.resources.push({ gitFolder: { folderUri: import.meta.url } });
  assert.equal((await f.resolve()).status, "unverified");
});

test("rejects inconsistent workspace metadata instead of silently using native fallback", async () => {
  for (const workspaces of [["C:\\Other"], ["relative"], ["C:\\Work\\Project", "C:\\Other"]]) {
    const f = fixture();
    f.meta[prefix + "workspace_paths"] = workspaces;
    assert.equal((await f.resolve()).status, "unverified");
  }
});

test("rejects CLI, IDE, unrelated app installation, broken ancestry and PID reuse", async () => {
  for (const change of [
    (f) => { f.images[0].executable = "C:\\agy\\agy.exe"; },
    (f) => { f.images[1].executable = "C:\\Apps\\Antigravity IDE\\Antigravity IDE.exe"; },
    (f) => { f.images[1].executable = "C:\\Other\\Antigravity.exe"; },
    (f) => { f.ancestry[0].parentPid = 99; },
    (f) => { f.images.push(f.images[0]); },
    (f) => { let calls = 0; f.deps.readAncestry = async () => ++calls === 1 ? f.ancestry : [{ ...f.ancestry[0], processStart: "new" }, f.ancestry[1]]; },
  ]) {
    const f = fixture(); change(f);
    assert.equal((await f.resolve()).status, "unverified");
  }
});

test("requires exact native conversation, Desktop surface, cwd and project resources", async () => {
  for (const change of [
    (f) => { f.native.conversationId = projectId; },
    (f) => { f.native.surface = "cli"; },
    (f) => { f.native.cwd = "C:\\Other"; },
    (f) => { f.native.projectId = "../../secrets"; },
    (f) => { f.project.id = id; },
    (f) => { f.project.projectResources.resources = []; },
    (f) => { f.project.projectResources.resources[0].gitFolder.folderUri = "file:///C:/Other"; },
    (f) => { f.project.projectResources.resources.push(f.project.projectResources.resources[0]); },
  ]) {
    const f = fixture(); change(f);
    assert.equal((await f.resolve()).status, "unverified");
  }
});

test("verifies a plain folder on Windows and macOS with the native project policy", async () => {
  for (const make of [fixture, darwinFixture]) {
    const f = make();
    f.project.settings.sandboxMode = true;
    const expected = await f.resolve();
    assert.equal(expected.mode, "prompting");
    const [resource] = f.project.projectResources.resources;
    f.project.projectResources.resources = [{ folderUri: resource.gitFolder.folderUri }];
    assert.deepEqual(await f.resolve(), expected);
  }
});

test("rejects ambiguous, missing and mismatched plain folder resources", async () => {
  const folderUri = "file:///C:/Work/Project";
  for (const resource of [{ folderUri, gitFolder: { folderUri } }, { folderUri, gitFolder: null }, {}, { folderUri: "file:///C:/Other" }]) {
    const f = fixture();
    f.project.projectResources.resources = [resource];
    assert.equal((await f.resolve()).status, "unverified");
  }
});

test("project settings override global settings and denial or ask always prevents bypass", async () => {
  const changes = [
    (f) => { f.project.settings.permissionPreset = "AGENT_PERMISSION_PRESET_DEFAULT"; },
    (f) => { f.project.settings.permissionPreset = "AGENT_PERMISSION_PRESET_REQUEST_REVIEW"; },
    (f) => { f.project.settings.permissionPreset = "AGENT_PERMISSION_PRESET_AUTO"; },
    (f) => { f.project.settings.sandboxMode = true; },
    (f) => { f.project.settings.autoExecutionPolicy = "CASCADE_COMMANDS_AUTO_EXECUTION_OFF"; },
    (f) => { f.project.settings.fileAccessPolicy = "AGENT_SETTING_POLICY_ASK"; },
    (f) => { f.project.settings.artifactReviewMode = "ARTIFACT_REVIEW_MODE_ALWAYS"; },
    (f) => { f.global.userSettings.browserJsExecutionPolicy = "BROWSER_JS_EXECUTION_POLICY_ALWAYS_ASK"; },
    (f) => { f.global.userSettings.globalPermissionGrants.deny = ["shell(*)"]; },
    (f) => { f.project.permissionGrants.permissionGrants = { ask: ["mcp(*)"] }; },
  ];
  for (const change of changes) {
    const f = fixture(); change(f);
    const result = await f.resolve();
    assert.equal(result.status, "verified");
    assert.equal(result.mode, "prompting");
  }
  const f = fixture();
  f.global.userSettings.enableTerminalSandbox = true;
  f.project.settings = { permissionPreset: "AGENT_PERMISSION_PRESET_TURBO", sandboxMode: false };
  assert.equal((await f.resolve()).mode, "bypass");
});

test("verifies migrated presets without an explicit artifact review mode", async () => {
  const f = fixture();
  const settings = f.global.userSettings;
  delete settings.artifactReviewMode;
  delete settings.globalPermissionGrants;
  settings.permissionPreset = "AGENT_PERMISSION_PRESET_TURBO";
  assert.equal((await f.resolve()).mode, "bypass");
  for (const preset of ["AGENT_PERMISSION_PRESET_DEFAULT", "AGENT_PERMISSION_PRESET_AUTO", "AGENT_PERMISSION_PRESET_REQUEST_REVIEW"]) {
    f.project.settings.permissionPreset = preset;
    assert.equal((await f.resolve()).mode, "prompting");
  }
  delete f.project.settings.permissionPreset;
  f.project.settings.artifactReviewMode = "ARTIFACT_REVIEW_MODE_ALWAYS";
  assert.equal((await f.resolve()).mode, "prompting");
  delete f.project.settings.artifactReviewMode;
  f.project.permissionGrants.permissionGrants = { deny: ["shell(*)"] };
  assert.equal((await f.resolve()).mode, "prompting");
});

test("Antigravity 2.42 migrated defaults require review and reject partial or malformed policies", async () => {
  const f = darwinFixture();
  const defaults = { permissionGrantsV2Migrated: true, sandboxEnabledAtV2Migration: true, globalPermissionGrants: { allow: ["mcp(*)"] } };
  f.global.userSettings = structuredClone(defaults);
  const sender = await f.resolve();
  assert.equal(sender.status, "verified");
  assert.equal(sender.mode, "prompting");
  f.global.userSettings.globalPermissionGrants.ask = ["shell(*)"];
  const updated = await f.resolve();
  assert.equal(updated.mode, "prompting");
  assert.notEqual(updated.permissionFingerprint, sender.permissionFingerprint);
  for (const change of [
    () => { delete f.global.userSettings.sandboxEnabledAtV2Migration; },
    () => { f.global.userSettings.sandboxEnabledAtV2Migration = "true"; },
    () => { f.global.userSettings.permissionGrantsV2Migrated = false; },
    () => { f.global.userSettings.permissionPreset = "AGENT_PERMISSION_PRESET_TURBO"; },
    () => { f.global.userSettings.globalPermissionGrants = { allow: "mcp(*)" }; },
    () => { f.global.userSettings.enableTerminalSandbox = false; },
    () => { f.project.settings.autoExecutionPolicy = null; },
    () => { f.project.settings.fileAccessPolicy = "AGENT_SETTING_POLICY_ALLOW"; },
    () => { delete f.project.permissionGrants.v2Migrated; },
  ]) {
    f.global.userSettings = structuredClone(defaults);
    f.project.settings = {};
    change();
    assert.equal((await f.resolve()).status, "unverified");
  }
});

test("requires a known migrated preset for omitted artifact review and rejects malformed explicit modes", async () => {
  for (const change of [
    (f) => { delete f.global.userSettings.permissionPreset; },
    (f) => { f.global.userSettings.permissionGrantsV2Migrated = false; },
    (f) => { f.project.settings.permissionPreset = "unknown"; },
    (f) => { f.project.settings.permissionPreset = null; },
    (f) => { f.global.userSettings.artifactReviewMode = "unknown"; },
    (f) => { f.project.settings.artifactReviewMode = null; },
    (f) => { delete f.global.userSettings.autoExecutionPolicy; },
  ]) {
    const f = fixture();
    delete f.global.userSettings.artifactReviewMode;
    f.global.userSettings.permissionPreset = "AGENT_PERMISSION_PRESET_TURBO";
    change(f);
    assert.equal((await f.resolve()).status, "unverified");
  }
});

test("blocks missing, unmigrated, future or malformed permission schemas", async () => {
  for (const change of [
    (f) => { delete f.global.userSettings.enableTerminalSandbox; },
    (f) => { delete f.global.userSettings.permissionGrantsV2Migrated; },
    (f) => { f.project.permissionGrants.v2Migrated = false; },
    (f) => { f.project.settings.permissionPreset = "AGENT_PERMISSION_PRESET_FUTURE"; },
    (f) => { f.global.userSettings.autoExecutionPolicy = "unknown"; },
    (f) => { f.global.userSettings.globalPermissionGrants = { deny: "shell(*)" }; },
    (f) => { f.global.userSettings.globalPermissionGrants = { allow: [{ value: "shell(*)" }] }; },
    (f) => { f.project.permissionGrants = { future: true }; },
  ]) {
    const f = fixture(); change(f);
    assert.equal((await f.resolve()).status, "unverified");
  }
});

test("detects configuration changes during validation and binds permission fingerprint to overrides", async () => {
  const f = fixture();
  const before = await f.resolve();
  f.project.permissionGrants.permissionGrants = { allow: ["mcp(other/*)"] };
  assert.notEqual((await f.resolve()).permissionFingerprint, before.permissionFingerprint);
  let calls = 0;
  f.deps.readJson = async (file) => {
    const value = structuredClone(file.endsWith("config.json") ? f.global : f.project);
    if (++calls > 2 && value.userSettings) value.userSettings.enableTerminalSandbox = true;
    return value;
  };
  assert.equal((await f.resolve()).status, "unverified");
});

test("never leaks native transport errors or reads a fallback conversation", async () => {
  const f = fixture();
  f.deps.readNative = async () => { throw new Error("Native sensitive stderr csrf_token=secret"); };
  const result = await f.resolve();
  assert.equal(result.status, "unverified");
  assert.doesNotMatch(JSON.stringify(result), /secret|csrf/);
});

test("ignores inaccessible ancestors above the verified app and requires canonical workspace equality", async () => {
  const f = fixture();
  f.ancestry.push({ pid: 50, parentPid: 0, processStart: "500" });
  f.images.push({ pid: 50, executable: null });
  f.meta[prefix + "workspace_paths"] = ["C:\\Alias"];
  f.deps.realpath = async (value) => value === "C:\\Alias" ? "C:\\Work\\Project" : value;
  assert.equal((await f.resolve()).status, "verified");
  f.deps.realpath = async (value) => value;
  assert.equal((await f.resolve()).status, "unverified");
});

function configurationReader() {
  const state = { data: Buffer.from('{"safe":true}'), closed: false, reads: 0, opened: false };
  state.stat = { dev: 1n, ino: 2n, nlink: 1n, size: BigInt(state.data.length), mtimeNs: 3n, ctimeNs: 4n, isFile: () => true };
  const handle = {
    stat: async () => ({ ...state.stat }),
    read: async (buffer, offset, length, position) => {
      state.reads++;
      assert.ok(buffer.length <= 1048577);
      const bytesRead = state.data.copy(buffer, offset, position, position + Math.min(length, 4));
      return { bytesRead };
    },
    close: async () => { state.closed = true; },
  };
  const filesystem = {
    lstat: async () => { assert.equal(state.opened, true); return { ...state.stat }; },
    open: async (_file, flags) => {
      state.opened = true;
      if (constants.O_NOFOLLOW) assert.equal(flags & constants.O_NOFOLLOW, constants.O_NOFOLLOW);
      if (constants.O_NONBLOCK) assert.equal(flags & constants.O_NONBLOCK, constants.O_NONBLOCK);
      return handle;
    },
  };
  return { state, filesystem, handle, read: () => readAntigravityConfigurationJson("config.json", { filesystem }) };
}

test("reads configuration through a bounded descriptor and closes it", async () => {
  const f = configurationReader();
  assert.deepEqual(await f.read(), { safe: true });
  assert.ok(f.state.reads > 1);
  assert.equal(f.state.closed, true);
});

test("rejects FIFO, symlink, hardlink and oversized configuration before reading", async () => {
  for (const patch of [{ isFile: () => false }, { nlink: 2n }, { size: 1048577n }]) {
    const f = configurationReader();
    Object.assign(f.state.stat, patch);
    await assert.rejects(f.read(), /bounded regular file/);
    assert.equal(f.state.opened, true);
    assert.equal(f.state.reads, 0);
    assert.equal(f.state.closed, true);
  }
  const linked = configurationReader();
  linked.filesystem.lstat = async () => ({ ...linked.state.stat, isFile: () => false });
  await assert.rejects(linked.read(), /bounded regular file/);
  assert.equal(linked.state.reads, 0);
  assert.equal(linked.state.closed, true);
});

test("rejects configuration replacement, growth and same-size mutation while always closing", async () => {
  for (const scenario of ["open-race", "path-race", "growth", "timestamp", "short-read"]) {
    const f = configurationReader();
    if (scenario === "open-race") f.handle.stat = async () => ({ ...f.state.stat, ino: 9n });
    if (scenario === "path-race") {
      let calls = 0;
      f.filesystem.lstat = async () => ({ ...f.state.stat, ino: ++calls > 1 ? 9n : 2n });
    }
    if (scenario === "growth") f.state.data = Buffer.concat([f.state.data, Buffer.from("x")]);
    if (scenario === "timestamp") {
      let calls = 0;
      f.handle.stat = async () => ({ ...f.state.stat, mtimeNs: ++calls > 1 ? 99n : 3n });
    }
    if (scenario === "short-read") f.state.data = f.state.data.subarray(0, 2);
    await assert.rejects(f.read(), /changed while/);
    assert.equal(f.state.closed, true);
    if (scenario === "open-race") assert.equal(f.state.reads, 0);
  }
});
