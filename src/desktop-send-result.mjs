export function isConfirmedDesktopSend(response, threadId, { allowImplicitTarget = false } = {}) {
  return typeof threadId === "string" && threadId.length > 0 && response !== null && typeof response === "object" && !Array.isArray(response)
    && (response.threadId === threadId || allowImplicitTarget && response.threadId === undefined)
    && (response.targetThreadId === undefined || response.targetThreadId === threadId)
    && (response.success === undefined || response.success === true) && (response.isError === undefined || response.isError === false)
    && response.error == null
    && (response.status === undefined || response.status === "accepted" || response.status === "sent")
    && (response.firstTurn == null || response.firstTurn.status === "accepted");
}
