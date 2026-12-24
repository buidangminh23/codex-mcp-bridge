import { z } from "zod";
import { DIFFICULTIES, WORK_KINDS, planWork } from "./work-router.mjs";
import { readWorkers } from "./work-router-sources.mjs";

export const WORK_ROUTER_TOOLS = ["plan_work"];
const id = z.string().min(1).max(64);

export const WORK_ROUTER_GUIDANCE =
  "When the user asks to split or distribute work across Claude, Codex and Antigravity, break it into tasks and call plan_work, show the assignment table, then follow it. ";

export function registerWorkRouterTools(register, { caller, identify = async () => ({}), load = readWorkers }) {
  register("plan_work", {
    title: "Split work across agents",
    description: "Assign tasks to Claude, Codex and Antigravity by the kind of work, the remaining quota of each signed-in account, and the newest suitable model each account offers. Nothing is sent. "
      + "Split the job yourself first: each task must stand alone and list the files it changes, so tasks that touch the same files never run at once. "
      + "When the user asked for the work to be distributed, show the table and dispatch every 'dispatch' row without asking again, one wave at a time, starting a wave only after the previous one is finished and checked. "
      + "Ask the user before an 'ask_user' row, and report a 'wait' row with its reset time. When modelApplied is false, tell the user that the model is a recommendation. "
      + "A row never authorizes work the user did not request, and host approvals still apply.",
    inputSchema: {
      tasks: z.array(z.object({
        id,
        title: z.string().min(1).max(200),
        kind: z.enum(WORK_KINDS).describe("The main kind of work"),
        difficulty: z.enum(DIFFICULTIES).describe("critical: hardest or hard to undo; complex: needs reasoning; routine: the approach is known; mechanical: errors are obvious at once"),
        files: z.array(z.string().min(1).max(500)).max(200).optional().describe("Files or folders this task changes, relative to the project"),
        dependsOn: z.array(id).max(30).optional(),
        reviewOf: id.optional().describe("The task whose result this one reviews. A different agent is chosen when possible."),
        irreversible: z.boolean().optional().describe("True for releases, deletions, messages to people and anything hard to undo"),
      })).min(1).max(30).describe("The tasks to assign, 1 to 30"),
    },
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  }, async ({ tasks }, extra) => {
    try {
      const { workers, quotaAvailable } = await load({ caller, ...await identify(extra) });
      const assignments = planWork({ tasks, workers });
      const plan = { assignments, quota: quotaAvailable ? "live" : "unavailable: Quota Control is not running here, so accounts were ranked by fit only" };
      return { content: [{ type: "text", text: JSON.stringify(plan, null, 2) }], structuredContent: plan };
    } catch (error) {
      return { isError: true, content: [{ type: "text", text: error.message }], structuredContent: { error: { code: error.code ?? "WORK_PLAN_FAILED", message: error.message } } };
    }
  });
}
