import { createStatsHandler } from "./stats.mjs";
import { deleteExpiredUsage, handleUsage } from "./usage.mjs";

export function createWorker({ now = Date.now, ...options } = {}) {
  const handleStats = createStatsHandler({ now, ...options });
  return {
    async fetch(request, env, ctx) {
      const { pathname } = new URL(request.url);
      if (pathname === "/usage") return handleUsage(request, env, now);
      if (pathname === "/stats") return handleStats(request, env, ctx);
      return Response.json({ status: "not_found" }, { status: 404, headers: { "cache-control": "no-store" } });
    },
    async scheduled(_controller, env) {
      const deleted = await deleteExpiredUsage(env.DB, now());
      console.log(JSON.stringify({ event: "usage_cleanup", deleted }));
    },
  };
}

export default createWorker();
