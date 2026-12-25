import assert from "node:assert/strict";
import { it } from "node:test";
import { locateClaudeDesktop } from "../../src/claude-desktop-instance.mjs";

const support = "/Users/<user>/Library/Application Support";
const fallback = support + "/Claude";
const secondRoot = support + "/Claude-Two";
const mainApp = "/Applications/Claude.app";
const copy = "/Users/<user>/Applications/Acc 2/Claude (Two).app";
const binary = (app) => app + "/Contents/MacOS/Claude";
const helper = mainApp + "/Contents/Frameworks/Claude Helper.app/Contents/MacOS/Claude Helper";

function machine(processes, { signed = true } = {}) {
  const checked = [];
  const run = async (file, args) => {
    if (file === "/usr/bin/codesign") {
      checked.push(args.at(-1));
      if (!signed) throw new Error("code failed to satisfy specified code requirement(s)");
      return { stdout: "" };
    }
    assert.equal(file, "/bin/ps");
    if (args.includes("-p")) {
      const entry = processes.find(({ pid }) => String(pid) === args[args.indexOf("-p") + 1]);
      if (entry.gone) throw new Error("exited");
      return { stdout: entry.command + (entry.args ? " " + entry.args : "") + "\n" };
    }
    return { stdout: processes.map(({ pid, command }) => `${String(pid).padStart(5)} ${command}`).join("\n") + "\n" };
  };
  return { locate: (root) => locateClaudeDesktop(root, { run, fallback }), checked };
}

const main = { pid: 10, command: binary(mainApp) };
const second = { pid: 20, command: binary(copy), args: "--user-data-dir=" + secondRoot };
const noise = [{ pid: 30, command: helper, args: "--type=renderer --user-data-dir=" + secondRoot }, { pid: 31, command: "/bin/zsh", args: "-c " + binary(mainApp) }];

it("finds each account by its data folder while both windows are open", async () => {
  const { locate, checked } = machine([main, second, ...noise]);
  assert.deepEqual(await locate(), { status: "running", pid: 10, app: mainApp });
  assert.deepEqual(await locate(fallback), { status: "running", pid: 10, app: mainApp });
  assert.deepEqual(checked, []);
  assert.deepEqual(await locate(secondRoot), { status: "running", pid: 20, app: copy });
  assert.deepEqual(checked, ["20"]);
});

it("reads a data folder followed by other arguments", async () => {
  for (const tail of [" --lang=vi", " claude://code/new?q=x", ""]) {
    const { locate } = machine([main, { ...second, args: "--force-dark --user-data-dir=" + secondRoot + tail }]);
    assert.equal((await locate(secondRoot)).pid, 20);
  }
});

it("starts only the main window when it is closed", async () => {
  const { locate } = machine([second, ...noise]);
  assert.deepEqual(await locate(), { status: "closed", pid: 0, app: mainApp });
  assert.deepEqual(await machine([main, { ...second, gone: true }]).locate(secondRoot), { status: "blocked", reason: "account_window_closed" });
});

it("refuses windows it cannot tell apart, because a link could reach the wrong account", async () => {
  const shared = { ...second, command: binary(mainApp) };
  for (const [processes, root] of [[[main, shared], undefined], [[main, shared], secondRoot], [[shared], undefined], [[second, { ...second, pid: 21 }], secondRoot]]) {
    assert.deepEqual(await machine(processes).locate(root), { status: "blocked", reason: "app_ambiguous" });
  }
});

it("refuses a copy that Anthropic did not sign", async () => {
  assert.deepEqual(await machine([main, second], { signed: false }).locate(secondRoot), { status: "blocked", reason: "app_unverified" });
});
