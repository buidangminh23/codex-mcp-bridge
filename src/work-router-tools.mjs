import { z } from "zod";
import { AGENTS, AREAS, DIFFICULTIES, FAILURES, SIZES, STATUSES, WORK_KINDS, buildPlan, quotaStatus } from "./work-router.mjs";
import { readWorkers } from "./work-router-sources.mjs";

export const WORK_ROUTER_TOOLS = ["plan_work"];
const id = z.string().min(1).max(64);
const unknownFields = (issue) => issue.code === "unrecognized_keys"
  ? `Task ${issue.input?.id ?? "without an id"} has unknown fields: ${issue.keys.join(", ")}. Allowed fields: ${listFields(taskFields)}` : undefined;
const listFields = (fields) => Object.keys(fields).join(", ");
const doneByFields = {
  agent: z.enum(AGENTS),
  account: z.string().min(1).max(64).nullable().optional().describe("The account that did the work. Needed to avoid it after a failure when the agent has several accounts."),
  model: z.string().min(1).max(100).nullable().optional().describe("The model that did the work, or null when it is unknown. A retry after a poor result goes one tier above it, and other retries do not go below it."),
};
const taskFields = {
  id,
  title: z.string().min(1).max(200),
  kind: z.enum(WORK_KINDS).describe("The main kind of work"),
  difficulty: z.enum(DIFFICULTIES).describe("critical: hardest or hard to undo; complex: needs reasoning; routine: the approach is known; mechanical: errors are obvious at once"),
  files: z.array(z.string().min(1).max(500)).max(200).optional().describe("Files or folders this task changes, relative to the project. An absolute folder or glob runs apart from every task with relative paths. Use [] when it changes nothing. A writing task without this list runs apart from every other writing task."),
  dependsOn: z.array(id).max(30).optional().describe("Tasks that must finish first. For a review, set reviewOf as well, or the plan cannot keep it away from the author."),
  reviewOf: id.optional().describe("The task whose result this one reviews. The author's agent is chosen only when no other agent has usable quota."),
  irreversible: z.boolean().optional().describe("True for releases, deletions, messages to people and anything hard to undo"),
  size: z.enum(SIZES).optional().describe("How much work the task is, medium when omitted. It is used only to estimate quota use."),
  area: z.enum(AREAS).optional().describe("For debugging and tests only: which side the code is on. backend uses the strict backend order, frontend the frontend order. Other kinds ignore it."),
  status: z.enum(STATUSES).optional().describe("Only when planning again. done: finished and checked, so it is not assigned again. failed: assign it again. Omit it for work still to do."),
  doneBy: z.looseObject(doneByFields).meta({ additionalProperties: false }).optional().describe("Who really did the last attempt: only agent, account and model from its row, or from the row's fallback when that did the work. Required with status."),
  failure: z.enum(FAILURES).optional().describe("Required with status failed. quota: the account ran out, so it is excluded for this task; error: the route failed, so another allowed account goes first; poor_result: retry on a stronger model, or ask the user when none is left."),
  spentAccounts: z.array(z.string().min(1).max(64)).max(30).optional().describe("Accounts that ran out of quota on this task in earlier attempts, copied from its row. They are excluded for this task."),
};
const checkDoneBy = ({ id: taskId, doneBy }, context) => {
  const unknown = Object.keys(doneBy ?? {}).filter((name) => !(name in doneByFields));
  if (unknown.length) context.addIssue({ code: "custom", path: ["doneBy"], message: `Task ${taskId} has unknown doneBy fields: ${unknown.join(", ")}. Allowed fields: ${listFields(doneByFields)}` });
};

export const WORK_ROUTER_GUIDANCE =
  "When the user asks to split or distribute work across Claude, Codex and Antigravity, break it into tasks and call plan_work, show the assignment table, then follow it. ";

export function registerWorkRouterTools(register, { caller, identify = async () => ({}), load = readWorkers }) {
  register("plan_work", {
    title: "Split work across agents",
    description: "Assign tasks to Claude, Codex and Antigravity by the kind of work, the remaining quota of each signed-in account this conversation can use, and the newest suitable model each account offers. Nothing is sent. "
      + "Split the job yourself first: each task must stand alone and list the files it changes, so tasks that touch the same files never run at once. "
      + "When the user asked for the work to be distributed, show the table and dispatch every 'dispatch' row without asking again, one wave at a time, starting a wave only after the previous one is finished and checked. "
      + "Ask the user before an 'ask_user' row. One without an agent means that no stronger option is left: send the task where the user chooses, then report it with status and doneBy. Report a 'wait' row with its reset time. When modelApplied is false, tell the user that the model is a recommendation. Show each row's notes: they name accounts with more quota, tasks without a file list and raised models. "
      + "Do each row's checkBeforeNext before the next wave, and tell the user about summary.warnings: they cover accounts planned beyond their estimated quota and reviews without reviewOf. "
      + "When a route fails, use the row's fallback; when it is null, fallbackReason says why. After using a fallback, plan again before the next wave, with doneBy naming the agent, account and model that really did the work, or a later review may go to its own author. "
      + "To plan again after a wave or a failure, call this tool with all the same tasks plus status, doneBy and, for a failed task, failure and the row's spentAccounts. Wait until every task of the wave has finished: a task that is still running would be assigned again. Nothing is remembered between calls. "
      + "A row never authorizes work the user did not request, and host approvals still apply.",
    inputSchema: {
      tasks: z.array(z.strictObject(taskFields, { error: unknownFields }).superRefine(checkDoneBy)).min(1).max(30).describe("The tasks to assign, 1 to 30"),
    },
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  }, async ({ tasks }, extra) => {
    try {
      const { workers, others, quotaAvailable } = await load({ caller, ...await identify(extra) });
      const { assignments, summary } = buildPlan({ tasks, workers, others });
      const plan = { assignments, quota: quotaStatus(workers, quotaAvailable), summary };
      return { content: [{ type: "text", text: JSON.stringify(plan) }], structuredContent: plan };
    } catch (error) {
      return { isError: true, content: [{ type: "text", text: error.message }], structuredContent: { error: { code: error.code ?? "WORK_PLAN_FAILED", message: error.message } } };
    }
  });
}
