import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

test("reinstalling waits until launchd has finished stopping the previous agent", { skip: process.platform !== "darwin" }, (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "launch-agent-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const bin = path.join(home, "bin");
  const log = path.join(home, "calls.log");
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, "launchctl"), `#!/bin/sh
echo "$1" >> "${log}"
stopping=$(grep -c '^print$' "${log}")
case "$1" in
  print) [ "$stopping" -lt 3 ] ;;
  bootstrap) [ "$stopping" -ge 3 ] || exit 5 ;;
esac
`, { mode: 0o755 });
  const result = spawnSync(process.execPath, [path.resolve(import.meta.dirname, "..", "scripts", "install-launch-agent.mjs")], {
    encoding: "utf8", env: { HOME: home, PATH: `${bin}:/usr/bin:/bin`, CODEX_EXE: process.execPath },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(fs.readFileSync(log, "utf8").trim().split("\n"), ["bootout", "print", "print", "print", "enable", "bootstrap"]);
});
