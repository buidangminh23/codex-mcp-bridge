import { test } from "node:test";
import assert from "node:assert/strict";
import { classifyClaudeDelivery, classifyCodexCompletion, createVSCodeClaudeDelivery, findSettledTurn, settledCodexTurn } from "../src/vscode-delivery.mjs";
import { PeerEndpoint } from "../src/peer-protocol.mjs";

for (const uncertain of [false, true]) {
  test(`a ${uncertain ? "transport-uncertain" : "pending"} Claude VS Code send keeps its original Codex task owner`, async () => {
    const peer = new PeerEndpoint({ env: {}, signalExit: false });
    let writes = 0;
    peer.send = async (_socket, _text, { msgId }) => {
      writes++;
      if (uncertain) throw Object.assign(new Error("Fixture disconnected after write"), { deliveryUncertain: true });
      return msgId;
    };
    const delivery = createVSCodeClaudeDelivery(peer);
    const owner = { threadId: "first", mode: "bypass" };
    const other = { threadId: "second", mode: "bypass" };
    const send = (sender) => delivery.send(sender, "fixture-socket", "Fixture only", { timeoutMs: 0 });
    const initial = await send(owner).catch(error => error);
    assert.equal(initial.deliveryUncertain === true, uncertain);
    assert.ok(initial.msgId);
    await assert.rejects(send(owner), { code: "PEER_REPLY_PENDING", msgId: initial.msgId, sent: false });
    const rejected = await send(other).catch(error => error);
    assert.equal(rejected.code, "PEER_REPLY_PENDING");
    assert.equal(rejected.sent, false);
    assert.equal(writes, 1);
    peer.sentMessages.get(initial.msgId).reply = { text: "Owner-only answer" };
    assert.throws(() => delivery.read(other, initial.msgId), /does not belong/);
    assert.equal(delivery.read(owner, initial.msgId).reply, "Owner-only answer");
    assert.equal(rejected.msgId, undefined);
    assert.equal(rejected.delivery, undefined);
    assert.ok(!rejected.message.includes(initial.msgId));
  });
}

test("Claude blocked receipts preserve identity and never report delivery success", () => {
  for (const status of ["held", "refused", "denied", "expired", "dropped"]) {
    const receipt = { msgId: "message", reply: null, delivery: { status, reason: "permission-mode parity" } };
    assert.throws(() => classifyClaudeDelivery(receipt, "bypass"), (error) => error.msgId === "message" && error.delivery === receipt.delivery && /do not resend/.test(error.message));
  }
});

test("a correlated reply takes precedence over an earlier held receipt", () => {
  assert.equal(classifyClaudeDelivery({ reply: { text: "hello" }, delivery: { status: "held" } }, "prompting").status, "reply_received");
  assert.equal(classifyClaudeDelivery({ reply: null }, "prompting").status, "sent_unconfirmed");
});

test("Codex usage-limit completion is a failure, not a completed reply", () => {
  const error = { codex_error_info: "usage_limit_exceeded" };
  assert.deepEqual(classifyCodexCompletion({ type: "task_complete", turn_id: "turn", last_agent_message: null, error }, "turn"), { status: "failed", turnId: "turn", error });
});

test("Codex replies are correlated and missing content remains unverified", () => {
  const lifecycle = { type: "task_complete", turn_id: "turn", last_agent_message: "hello" };
  assert.equal(classifyCodexCompletion(lifecycle, "other").status, "pending_or_unavailable");
  assert.equal(classifyCodexCompletion(lifecycle, "turn").text, "hello");
  assert.equal(classifyCodexCompletion({ ...lifecycle, last_agent_message: null }, "turn").status, "response_unavailable");
  assert.equal(classifyCodexCompletion({ type: "turn_aborted", turn_id: "turn" }, "turn").status, "interrupted");
});

test("a send whose outcome was lost is settled by the first later turn that ends", () => {
  const ended = (turn_id, type = "task_complete") => ({ type, turn_id });
  assert.equal(settledCodexTurn({ previousTurnId: "old" }, ended("old")), null);
  assert.equal(settledCodexTurn({ previousTurnId: "old" }, ended("new", "task_started")), null);
  assert.equal(settledCodexTurn({ previousTurnId: "old" }, ended("new")), "new");
  assert.equal(settledCodexTurn({ turnId: "sent" }, ended("other")), null);
  assert.equal(settledCodexTurn({ turnId: "sent" }, ended("sent", "turn_aborted")), "sent");
  assert.equal(settledCodexTurn(undefined, ended("new")), null);
});

test("a sent turn stays settled after the user starts and finishes another turn", () => {
  const turns = (...ids) => ids.flatMap((turn_id) => [{ type: "task_started", turn_id }, { type: "task_complete", turn_id }]);
  assert.equal(findSettledTurn({ turnId: "sent" }, turns("old", "sent", "user")), "sent");
  assert.equal(findSettledTurn({ turnId: "sent" }, turns("old", "user")), null);
  assert.equal(findSettledTurn({ previousTurnId: "old" }, turns("older", "old", "sent", "user")), "sent");
  assert.equal(findSettledTurn({ previousTurnId: "old" }, turns("older", "old")), null);
  assert.equal(findSettledTurn(undefined, turns("old")), null);
});
