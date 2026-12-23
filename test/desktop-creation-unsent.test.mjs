import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, it } from "node:test";

import { DesktopTaskReceipts } from "../src/desktop-task-receipts.mjs";
import { NativeRelayError } from "../src/native-relay.mjs";
import { DesktopTaskDelivery } from "../src/thread-delivery.mjs";

const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "bridge-unsent-")));
after(() => fs.rmSync(root, { recursive: true, force: true }));

function fixture({ beforeRequest, failDispatch = () => false }) {
  const cwd = fs.mkdtempSync(path.join(root, "project-"));
  const state = { created: 0 };
  const relay = { socketPath: "x", accountSocketPath: "y", status: () => ({}),
    async requestDesktop(operation, args, options) {
      if (operation === "list_projects") return { ok: true, result: { projects: [{ projectId: "p1", projectKind: "local", hostId: "local", path: cwd, rootPaths: [cwd], label: "x" }] } };
      await options.beforeSend?.();
      await options.beforeWrite?.();
      if (failDispatch()) throw new Error("connection lost");
      state.created += 1;
      return { ok: true, result: { threadId: randomUUID(), hostId: "local" } };
    } };
  const delivery = new DesktopTaskDelivery({ relay, security: { assertCwd() {}, hardenedRoots: { enabled: false }, registerThread() {} },
    receipts: new DesktopTaskReceipts({ directory: path.join(cwd, "receipts") }),
    accountContext: () => ({ claude: "a".repeat(64), codex: "b".repeat(64) }), beforeRequest });
  const requestId = randomUUID();
  return { state, create: () => delivery.create({ cwd, prompt: "hello", name: "t", requestId, prepareProject: false }) };
}

for (const failingPhase of [undefined, "write", "dispatch"]) {
  it(`lets the same request continue when the bridge refused it before sending (${failingPhase ?? "start"})`, async () => {
    let stale = true;
    const f = fixture({ beforeRequest: async ({ operation, phase }) => {
      if (stale && operation === "create_thread" && phase === failingPhase) throw new Error("Bridge source changed");
    } });
    await assert.rejects(f.create(), /Bridge source changed.*Continue with the same requestId/);
    stale = false;
    assert.match((await f.create()).threadId, /^[0-9a-f-]{36}$/);
    assert.equal(f.state.created, 1);
  });
}

it("still blocks a resend when the failure came from the relay", async () => {
  let failing = true;
  const f = fixture({ beforeRequest: async () => {}, failDispatch: () => failing });
  await assert.rejects(f.create(), /connection lost.*Do not resend/);
  failing = false;
  await assert.rejects(f.create(), /Do not resend/);
  assert.equal(f.state.created, 0);
});

for (const code of ["RELAY_RELOADING", "RELAY_STOPPING", "BRIDGE_ACCOUNT_UNVERIFIED", "BRIDGE_ACCOUNT_CHANGED"]) it(`lets the same request continue after the companion refuses it without dispatching (${code})`, async () => {
  let failure = Object.assign(new NativeRelayError("relay refused", code), { sent: false });
  const f = fixture({ beforeRequest: async () => {}, failDispatch: () => { if (failure) throw failure; } });
  await assert.rejects(f.create(), /Continue with the same requestId/);
  failure = null;
  assert.match((await f.create()).threadId, /^[0-9a-f-]{36}$/);
});
