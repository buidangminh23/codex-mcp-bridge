const BLOCKED = new Set(["held", "refused", "denied", "expired", "dropped"]);

export function createVSCodeClaudeDelivery(peer) {
  const owns = (threadId, msgId) => Boolean(threadId) && peer.sentMessages.get(msgId)?.replyThreadId === threadId;
  return {
    async send(sender, socket, message, options) {
      const receipt = await peer.sendAndWait(socket, message, { ...options, permissionMode: sender.mode, replyThreadId: sender.threadId }).catch((error) => {
        if (error.msgId && !owns(sender.threadId, error.msgId)) {
          if (error.code === "PEER_REPLY_PENDING") throw Object.assign(new Error("An earlier message to this Claude session still awaits a reply. This message was not sent."), { code: error.code, sent: false });
          throw new Error("Could not verify Claude delivery for this task. Inspect the destination before retrying.");
        }
        throw error;
      });
      return classifyClaudeDelivery(receipt, sender.mode);
    },
    read(sender, msgId) {
      if (!owns(sender.threadId, msgId)) throw new Error("This receipt does not belong to the calling task");
      return peer.readDelivery(msgId) ?? { status: "unknown" };
    },
  };
}

export function classifyClaudeDelivery(receipt, senderMode) {
  if (receipt.reply) return { ...receipt, status: "reply_received" };
  const status = receipt.delivery?.status ?? "sent_unconfirmed";
  if (BLOCKED.has(status)) {
    throw Object.assign(new Error(`Claude returned ${status}: ${receipt.delivery.reason ?? "the message was not delivered to the conversation"}. Sender permission class: ${senderMode}. This does not prove an approval control exists in the VS Code extension. Report the receipt to the user; do not resend, change permissions, or claim that the user can click an unverified approval button.`), { msgId: receipt.msgId, delivery: receipt.delivery });
  }
  return { ...receipt, status };
}

const CODEX_TURN_END = new Set(["task_complete", "task_completed", "turn_complete", "turn_completed", "turn_aborted", "task_aborted"]);

export function settledCodexTurn(pending, lifecycle) {
  if (!pending || !CODEX_TURN_END.has(lifecycle?.type) || typeof lifecycle.turn_id !== "string") return null;
  return pending.turnId ? pending.turnId === lifecycle.turn_id ? lifecycle.turn_id : null
    : pending.previousTurnId !== lifecycle.turn_id ? lifecycle.turn_id : null;
}

export function findSettledTurn(pending, lifecycles) {
  const after = pending?.turnId ? 0 : lifecycles.findLastIndex((lifecycle) => lifecycle.turn_id === pending?.previousTurnId) + 1;
  for (const lifecycle of lifecycles.slice(after)) {
    const turnId = settledCodexTurn(pending, lifecycle);
    if (turnId) return turnId;
  }
  return null;
}

export function classifyCodexCompletion(lifecycle, turnId) {
  if (lifecycle?.turn_id !== turnId) return { status: "pending_or_unavailable", turnId };
  if (["turn_aborted", "task_aborted"].includes(lifecycle.type)) return { status: "interrupted", turnId };
  if (!["task_complete", "task_completed", "turn_complete", "turn_completed"].includes(lifecycle.type)) return { status: "pending_or_unavailable", turnId };
  if (lifecycle.error) return { status: "failed", turnId, error: lifecycle.error };
  if (typeof lifecycle.last_agent_message !== "string") return { status: "response_unavailable", turnId };
  return { status: "completed", turnId, text: lifecycle.last_agent_message };
}
