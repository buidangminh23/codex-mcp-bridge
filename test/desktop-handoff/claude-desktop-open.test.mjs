import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { it } from "node:test";
import { fileURLToPath } from "node:url";
import { handshakeText, openClaudeDesktop } from "../../src/claude-desktop-open.mjs";

const nonce = "52bb6b69-23a9-4e4a-89a6-ef8ebcb0fbb0";
const marker = "[Codex Bridge " + nonce + "] Reply only READY. Do not use tools or change files.";
const message = "Private work brief &folder=other";
const windowsCwd = "C:\\Projects\\A & B + 50% #café";
const macCwd = "/tmp/A & B + 50% #café?folder=other";
const windowId = 4294967301;
const opened = { status: "opened", reason: "new_code_draft_requested", windowId };
const ready = { status: "ready", reason: "no_unsent_draft" };
const selected = { status: "opened", reason: "folder_selected" };
const submitted = { status: "submitted", reason: "handshake_invoked" };
const main = { status: "running", pid: 457, app: "/Applications/Claude.app" };
const second = { status: "running", pid: 458, app: "/Users/<user>/Applications/Claude Two.app" };
const uncertain = { status: "uncertain", reason: "handshake_result_unavailable" };
const helper = extension => fileURLToPath(new URL("../../src/claude-desktop-handshake." + extension, import.meta.url));

function fixture(platform, overrides = {}) {
  const windows = platform === "win32";
  const calls = [], order = [], located = [];
  const verify = async () => {
    await Promise.resolve();
    order.push("verify");
    if (calls.length === overrides.stopBefore) throw new Error("Workspace changed");
  };
  const run = async (file, args, options) => {
    order.push("run");
    calls.push({ file, args, options });
    const reply = calls.length === 1 ? overrides.initial ?? (windows ? opened : ready)
      : file === "/usr/bin/open" ? overrides.launch ?? ""
      : args[5] === "select" ? overrides.selection ?? selected
      : overrides.final ?? (windows ? { ...submitted, windowId } : submitted);
    if (reply instanceof Error) throw reply;
    return { stdout: typeof reply === "string" ? reply : JSON.stringify(reply) + "\r\n" };
  };
  const open = input => openClaudeDesktop({ cwd: windows ? windowsCwd : macCwd, nonce, verify, message, ...input }, { platform, run, locate: async root => { located.push(root); return overrides.locations?.shift() ?? main; }, pause: async () => {} });
  return { open, calls, order, located };
}

it("keeps the inert marker identical in Node, PowerShell and JXA", () => {
  assert.equal(handshakeText(nonce), marker);
  assert.ok(readFileSync(helper("ps1"), "utf8").includes(marker.replace(nonce, "$Nonce")));
  assert.ok(readFileSync(helper("cjs"), "utf8").includes(marker.replace(nonce, '" + nonce + "')));
});

it("keeps the folder out of the external link and verifies before and after native selection", async () => {
  const { open, calls, order } = fixture("darwin");
  assert.deepEqual(await open(), submitted);
  assert.deepEqual(order, ["verify", "run", "verify", "run", "verify", "run", "verify", "run"]);
  const args = ["-l", "JavaScript", helper("cjs"), macCwd, nonce];
  const url = "claude://code/new?q=" + encodeURIComponent(marker);
  assert.deepEqual(calls.map(({ file, args }) => [file, ...args]), [
    ["/usr/bin/osascript", ...args, "preflight", "457", main.app],
    ["/usr/bin/open", "-a", "/Applications/Claude.app", url],
    ["/usr/bin/osascript", ...args, "select", "457", main.app],
    ["/usr/bin/osascript", ...args, "trust", "457", main.app],
  ]);
  assert.deepEqual([...new URL(calls[1].args[2]).searchParams], [["q", marker]]);
});

it("never submits when native Mac folder selection fails or is not confirmed", async () => {
  const blocked = { status: "blocked", reason: "folder_panel_changed" };
  for (const selection of [blocked, { ...selected, reason: "existing_handshake" }, ready, submitted, uncertain]) {
    const { open, calls } = fixture("darwin", { selection });
    if (selection === blocked) assert.deepEqual(await open(), blocked);
    else await assert.rejects(open(), /selection/);
    assert.equal(calls.length, 3);
    assert.equal(calls.at(-1).args[5], "select");
  }
});

it("passes the UTF-8 Windows directory separately and pins Submit to the opened window", async () => {
  const { open, calls, order } = fixture("win32");
  assert.equal((await open()).status, "submitted");
  assert.deepEqual(order, ["verify", "run", "verify", "run"]);
  assert.match(calls[0].file, /\\System32\\WindowsPowerShell\\v1\.0\\powershell\.exe$/i);
  assert.equal(calls[1].file, calls[0].file);
  const args = ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", helper("ps1"), "-Nonce", nonce,
    "-Directory64", Buffer.from(windowsCwd, "utf8").toString("base64"), "-Action"];
  assert.deepEqual(calls[0].args, [...args, "Open"]);
  assert.deepEqual(calls[1].args, [...args, "Submit", "-WindowId", String(windowId), "-TrustWorkspace"]);
});

it("never submits against a missing, ambiguous or changed Windows window", async () => {
  for (const id of [undefined, 0, -1, 1.5, "12", Number.MAX_SAFE_INTEGER + 1]) {
    const { open, calls } = fixture("win32", { initial: { ...opened, windowId: id } });
    await assert.rejects(open(), /window could not be verified/);
    assert.equal(calls.length, 1);
  }
  const final = { status: "blocked", reason: "desktop_window_changed", windowId: 2 };
  const { open, calls } = fixture("win32", { final });
  assert.equal((await open()).reason, final.reason);
  assert.equal(calls.length, 2);
});

it("does not accept a Windows submission receipt from a different window", async () => {
  for (const id of [undefined, windowId + 1, String(windowId)]) {
    const { open, calls } = fixture("win32", { final: { ...submitted, windowId: id } });
    assert.equal((await open()).status, "uncertain");
    assert.equal(calls.length, 2);
  }
});

it("does not submit when macOS refuses the deep link", async () => {
  const { open, calls } = fixture("darwin", { launch: new Error("Open failed") });
  await assert.rejects(open());
  assert.equal(calls.length, 2);
});

it("resumes a blocked macOS handshake without reopening the marked draft", async () => {
  const existing = { status: "opened", reason: "existing_handshake" };
  const { open, calls, order } = fixture("darwin", { initial: existing });
  assert.deepEqual(await open({ resume: true }), submitted);
  assert.deepEqual(calls.map(c => [c.file, c.args[5]]), [
    ["/usr/bin/osascript", "resume"],
    ["/usr/bin/osascript", "select"],
    ["/usr/bin/osascript", "trust"],
  ]);
  assert.deepEqual(order, ["verify", "run", "verify", "run", "verify", "run"]);
  const dialog = fixture("darwin", { initial: { ...existing, reason: "existing_trust_dialog" } });
  assert.deepEqual(await dialog.open({ resume: true }), submitted);
  assert.deepEqual(dialog.calls.map(c => c.args[5]), ["resume", "trust"]);
  const empty = fixture("darwin");
  assert.deepEqual(await empty.open({ resume: true }), submitted);
  assert.equal(empty.calls[1].file, "/usr/bin/open");
  const changed = fixture("darwin", { initial: existing, stopBefore: 1 });
  await assert.rejects(changed.open({ resume: true }), /Workspace changed/);
  assert.equal(changed.calls.length, 1);
  for (const initial of [existing, { ...existing, reason: "unexpected" }]) {
    const attempt = fixture("darwin", { initial });
    await assert.rejects(attempt.open({ resume: initial !== existing }), /preflight/);
    assert.equal(attempt.calls.length, 1);
  }
});

for (const platform of ["darwin", "win32"]) {
  const count = platform === "darwin" ? 4 : 2;

  it(platform + " keeps work out of process arguments and runs without a shell", async () => {
    const { open, calls } = fixture(platform);
    await open();
    assert.equal(calls.length, count);
    for (const { options } of calls) {
      assert.equal(options.shell, false);
      assert.ok(options.timeout > 0 && options.maxBuffer <= 4096);
      if (platform === "win32") assert.equal(options.windowsHide, true);
    }
    for (const value of [message, encodeURIComponent(message), Buffer.from(message).toString("base64")]) {
      assert.equal(JSON.stringify(calls).includes(value), false);
    }
  });

  it(platform + " stops before each operation if caller verification fails", async () => {
    for (let stopBefore = 0; stopBefore < count; stopBefore++) {
      const { open, calls } = fixture(platform, { stopBefore });
      await assert.rejects(open(), /Workspace changed/);
      assert.equal(calls.length, stopBefore);
    }
  });

  it(platform + " leaves blocked or unconfirmed drafts alone", async () => {
    const blocked = { status: "blocked", reason: "existing_unsent_draft" };
    const { open, calls } = fixture(platform, { initial: blocked });
    assert.deepEqual(await open(), blocked);
    assert.equal(calls.length, 1);
    for (const initial of [platform === "win32" ? ready : opened, submitted, "invalid", { status: "ready", reason: "unsafe text" }]) {
      const attempt = fixture(platform, { initial });
      await assert.rejects(attempt.open());
      assert.equal(attempt.calls.length, 1);
    }
  });

  it(platform + " rejects malformed helper reasons before opening or confirming a submission", async () => {
    for (const reason of [undefined, null, ["valid"], false, "", "private text"]) {
      const first = fixture(platform, { initial: { ...(platform === "win32" ? opened : ready), reason } });
      await assert.rejects(first.open());
      assert.equal(first.calls.length, 1);
      const last = fixture(platform, { final: { ...submitted, windowId, reason } });
      assert.equal((await last.open()).status, "uncertain");
      assert.equal(last.calls.length, count);
    }
  });

  it(platform + " returns uncertainty without retrying a possibly successful action", async () => {
    const reported = { status: "uncertain", reason: "send_unconfirmed" };
    for (const final of [reported, new Error(message), "unreadable", ready, { ...submitted, reason: message }]) {
      const { open, calls } = fixture(platform, { final });
      assert.deepEqual(await open(), final === reported ? reported : uncertain);
      assert.equal(calls.length, count);
    }
  });
}

it("refuses invalid project paths, nonce values and unsupported systems before any OS call", async () => {
  for (const platform of ["darwin", "win32"]) {
    const { open, order } = fixture(platform);
    for (const invalid of ["", nonce.toUpperCase(), nonce.replace("-4e4a-", "-1e4a-"), nonce + "&folder=other"]) {
      await assert.rejects(open({ nonce: invalid }), /handshake id/);
    }
    for (const cwd of ["relative", (platform === "win32" ? windowsCwd : macCwd) + "\nother"]) {
      await assert.rejects(open({ cwd }), /project directory/);
    }
    assert.deepEqual(order, []);
  }
  const { open, order } = fixture("linux");
  assert.deepEqual(await open(), { status: "blocked", reason: "desktop_platform_unsupported" });
  assert.deepEqual(order, []);
});

it("addresses every step to the window that owns the requested account", async () => {
  const root = "/Users/<user>/Library/Application Support/Claude-Two";
  const { open, calls, located } = fixture("darwin", { locations: [second] });
  assert.deepEqual(await open({ root }), submitted);
  assert.deepEqual(located, [root]);
  assert.equal(calls[1].args[1], second.app);
  for (const index of [0, 2, 3]) assert.deepEqual(calls[index].args.slice(-2), ["458", second.app]);
});

it("waits for the main window to start and refuses an account window that is closed or ambiguous", async () => {
  const closed = { status: "closed", pid: 0, app: main.app };
  const cold = fixture("darwin", { locations: [closed, closed, main] });
  assert.deepEqual(await cold.open(), submitted);
  assert.deepEqual(cold.calls[0].args.slice(-2), ["0", main.app]);
  assert.deepEqual(cold.calls[2].args.slice(-2), ["457", main.app]);
  const never = fixture("darwin", { locations: Array.from({ length: 41 }, () => closed) });
  assert.deepEqual(await never.open(), { status: "blocked", reason: "desktop_not_running" });
  assert.equal(never.calls.length, 2);
  for (const reason of ["account_window_closed", "app_ambiguous", "app_unverified"]) {
    const attempt = fixture("darwin", { locations: [{ status: "blocked", reason }] });
    assert.deepEqual(await attempt.open(), { status: "blocked", reason });
    assert.equal(attempt.calls.length, 0);
  }
});

for (const platform of ["darwin", "win32"]) {
  it(platform + " opens the brief itself from a private file that is removed afterwards", async t => {
    const temporary = mkdtempSync(path.join(os.tmpdir(), "claude-open-test-"));
    t.after(() => rmSync(temporary, { recursive: true, force: true }));
    const windows = platform === "win32";
    const prompt = "[From Codex · Project · Work]\n\nPrivate brief\n\n[Bridge request " + nonce + "]";
    const seen = [], links = [];
    const replies = windows ? [opened, { ...submitted, windowId }] : [ready, "", selected, submitted];
    const result = await openClaudeDesktop({ cwd: windows ? windowsCwd : macCwd, nonce, prompt, verify: async () => {} }, {
      platform, temporary, pause: async () => {}, locate: async () => main,
      run: async (file, args) => {
        if (file === "/usr/bin/open") links.push(new URL(args.at(-1)));
        else {
          const target = windows ? Buffer.from(args[args.indexOf("-PromptFile64") + 1], "base64").toString("utf8") : args.at(-1);
          seen.push(readFileSync(target, "utf8"));
          assert.equal(JSON.stringify(args).includes("Private brief"), false);
        }
        const reply = replies.shift();
        return { stdout: typeof reply === "string" ? reply : JSON.stringify(reply) };
      },
    });
    assert.equal(result.status, "submitted");
    assert.deepEqual(seen, Array(windows ? 2 : 3).fill(prompt));
    if (!windows) assert.deepEqual([...links[0].searchParams], [["q", prompt]]);
    assert.deepEqual(readdirSync(temporary), []);
    await assert.rejects(openClaudeDesktop({ cwd: macCwd, nonce, prompt: "no marker", verify: async () => {} }, { platform, temporary }), /Invalid first message/);
  });
}

it("never puts the folder in the external Windows link", () => {
  assert.doesNotMatch(readFileSync(helper("ps1"), "utf8"), /&folder=/);
});
