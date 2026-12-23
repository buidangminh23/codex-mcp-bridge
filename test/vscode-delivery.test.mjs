import { test } from "node:test";
import assert from "node:assert/strict";
import { classifyClaudeDelivery, classifyCodexCompletion, findSettledTurn, settledCodexTurn } from "../src/vscode-delivery.mjs";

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
