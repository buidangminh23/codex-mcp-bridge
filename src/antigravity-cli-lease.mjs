import path from "node:path";
import { ensureBridgeDirectory } from "./antigravity-ipc.mjs";
import { preflightFailure } from "./recipient-preflight.mjs";

const SQLITE_BUSY = 5;

export function acquireCliSessionLease(directory, conversationId) {
  const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
  const database = new DatabaseSync(path.join(ensureBridgeDirectory(directory), `${conversationId}.lock`));
  try {
    database.exec("PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE");
  } catch (error) {
    database.close();
    if ((error.errcode & 0xff) !== SQLITE_BUSY) throw error;
    throw preflightFailure("ANTIGRAVITY_SESSION_ALREADY_OPEN", "CLI session is open in another bridge process; close it there before resuming it here");
  }
  let open = true;
  return () => {
    if (!open) return;
    open = false;
    database.close();
  };
}
