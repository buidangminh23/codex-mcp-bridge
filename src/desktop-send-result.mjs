export function isConfirmedDesktopSend(response, threadId) {
  return typeof threadId === "string" && threadId.length > 0 && response?.threadId === threadId
    && response.success !== false && response.isError !== true
    && (response.status === undefined || response.status === "accepted" || response.status === "sent")
    && (response.firstTurn == null || response.firstTurn.status === "accepted");
}
