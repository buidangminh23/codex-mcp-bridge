import { z } from "zod";
import { DIFFICULTIES, WORK_KINDS, planWork, quotaStatus } from "./work-router.mjs";
import { readWorkers } from "./work-router-sources.mjs";

export const WORK_ROUTER_TOOLS = ["plan_work"];
const id = z.string().min(1).max(64);
const unknownFields = (issue) => issue.code === "unrecognized_keys"
  ? `Task ${issue.input?.id ?? "without an id"} has unknown fields: ${issue.keys.join(", ")}. Allowed fields: ${Object.keys(taskFields).join(", ")}` : undefined;
const taskFields = {
  id,
  title: z.string().min(1).max(200),
  kind: z.enum(WORK_KINDS).describe("The main kind of work"),
  difficulty: z.enum(DIFFICULTIES).describe("critical: hardest or hard to undo; complex: needs reasoning; routine: the approach is known; mechanical: errors are obvious at once"),
  files: z.array(z.string().min(1).max(500)).max(200).optional().describe("Files or folders this task changes, relative to the project. An absolute folder or glob runs apart from every task with relative paths. Use [] when it changes nothing. A writing task without this list runs apart from every other writing task."),
  dependsOn: z.array(id).max(30).optional(),
  reviewOf: id.optional().describe("The task whose result this one reviews. The author's agent is chosen only when no other agent has usable quota."),
  irreversible: z.boolean().optional().describe("True for releases, deletions, messages to people and anything hard to undo"),
};

export const WORK_ROUTER_GUIDANCE =
  "When the user asks to split or distribute work across Claude, Codex and Antigravity, break it into tasks and call plan_work, show the assignment table, then follow it. ";

export function registerWorkRouterTools(register, { caller, identify = async () => ({}), load = readWorkers }) {
  register("plan_work", {
    title: "Split work across agents",
    description: "Assign tasks to Claude, Codex and Antigravity by the kind of work, the remaining quota of each signed-in account this conversation can use, and the newest suitable model each account offers. Nothing is sent. "
      + "Split the job yourself first: each task must stand alone and list the files it changes, so tasks that touch the same files never run at once. "
      + "When the user asked for the work to be distributed, show the table and dispatch every 'dispatch' row without asking again, one wave at a time, starting a wave only after the previous one is finished and checked. "
      + "Ask the user before an 'ask_user' row, and report a 'wait' row with its reset time. When modelApplied is false, tell the user that the model is a recommendation. Show each row's notes: they name accounts with more quota, tasks without a file list and raised models. "
      + "A row never authorizes work the user did not request, and host approvals still apply.",
    inputSchema: {
      tasks: z.array(z.strictObject(taskFields, { error: unknownFields })).min(1).max(30).describe("The tasks to assign, 1 to 30"),
    },
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  }, async ({ tasks }, extra) => {
    try {
      const { workers, others, quotaAvailable } = await load({ caller, ...await identify(extra) });
      const assignments = planWork({ tasks, workers, others });
      const plan = { assignments, quota: quotaStatus(workers, quotaAvailable) };
      return { content: [{ type: "text", text: JSON.stringify(plan, null, 2) }], structuredContent: plan };
    } catch (error) {
      return { isError: true, content: [{ type: "text", text: error.message }], structuredContent: { error: { code: error.code ?? "WORK_PLAN_FAILED", message: error.message } } };
    }
  });
}
