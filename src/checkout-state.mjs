import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);
export const validRevision = value => typeof value === "string" && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value);

export async function checkoutState(cwd) {
  const options = { cwd, windowsHide: true, timeout: 5000, maxBuffer: 256 * 1024, encoding: "utf8",
    env: Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key))) };
  try {
    const { stdout } = await run("git", ["--no-optional-locks", "status", "--porcelain=v2", "--branch", "--untracked-files=normal", "--ignore-submodules=none"], options);
    const rows = stdout.split(/\r?\n/).filter(Boolean);
    const revision = rows.find(line => line.startsWith("# branch.oid "))?.slice(13);
    if (validRevision(revision)) return { revision, clean: rows.every(line => line.startsWith("# ")) };
  } catch {}
  return { revision: null, clean: null };
}
