# Work router design

**Intent.** The user asks once for a job to be split, and each part goes to the agent and model that suits it, without asking who should do what.

**Decided by the user.** Dispatch without a confirmation step. Antigravity work runs in the Desktop app, not the CLI.

**Approaches.**
1. A read-only `plan_work` tool, with the calling agent sending through the existing tools (chosen). Every send keeps its sender, project and permission checks.
2. A tool that plans and sends. Rejected: it would need a second send path beside the verified ones.
3. Instructions only, no tool. Rejected: an agent cannot see the quota of the other accounts.

**Rules.**
- The calling agent splits the job, because it knows the job. The tool chooses the agent, account and model.
- Accounts out of quota are skipped. Accounts under 20 % and accounts that already have tasks in the plan rank lower.
- Codex models come from each account's own catalog, Claude models from the family aliases, Gemini models from `agy models`. No version numbers are written in the code.
- Irreversible tasks are marked `ask_user`. Tasks that change the same files go in different waves.

**Limits.** The bridge cannot change the model of a Claude Desktop session, or of an existing Antigravity Desktop conversation; a new Antigravity conversation takes a requested model that is not guaranteed. Those rows carry a recommendation and say so (`modelApplied: false`). Account emails are never returned.
