export const PUBLIC_KEY = "cbs_public_1";
export const RETENTION_DAYS = 90;
const DAY_MS = 86400000;

export const utcDay = (time, daysAgo = 0) => new Date(time - daysAgo * DAY_MS).toISOString().slice(0, 10);

export const retentionStart = (time) => utcDay(time, RETENTION_DAYS - 1);

export async function withDeadline(work, milliseconds, code = "deadline_exceeded") {
  let timer;
  try {
    return await Promise.race([
      work,
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(code)), milliseconds); }),
    ]);
  } finally { clearTimeout(timer); }
}

export function logFailure(event, error) {
  console.error(JSON.stringify({ event, error: String(error?.message ?? error).slice(0, 200) }));
}
