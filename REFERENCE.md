# Configuration and technical reference

[Quick start](README.md)

### Split work across agents

`plan_work` is registered by `codex-mcp-bridge` (Claude), `claude-bridge` (Codex) and `agent-bridge` (Antigravity). The calling agent splits the job into tasks and the tool decides who does each one. It is read-only: the agent then sends the work with the usual tools, so every send keeps its own project, account and permission checks.

Each task has a `kind` (`architecture`, `backend`, `frontend`, `debugging`, `review`, `tests`, `docs`, `research`, `visual`) and a `difficulty`:

| Difficulty | Claude | Codex | Antigravity (Gemini) |
|---|---|---|---|
| `critical` | `fable`, or `opus` when the account has no Fable quota | strongest current model, `xhigh` | first family the app lists, highest effort |
| `complex` | `opus` | strongest current model, `high` | first family, `high` |
| `routine` | `sonnet` | everyday model, `medium` | first family, `medium` |
| `mechanical` | `haiku` | light model, `low` | first family, `low` |

Codex models are read from that account's own model list, so a new model is used as soon as Codex offers it. Models described as previous generation or legacy are skipped. `review`, `architecture` and `debugging` tasks use at least the `complex` model on Claude and Codex, while effort still follows the stated difficulty. The row's `notes` say when this raised the model. Gemini uses one model family at every difficulty, so only its effort changes.

Every task needs `id`, `title`, `kind` and `difficulty`. `files`, `dependsOn`, `reviewOf`, `irreversible`, `size`, `area`, `status`, `doneBy`, `failure` and `spentAccounts` are optional. An unknown field, also inside `doneBy`, is rejected with its name, the task id and the allowed fields.

- **Quota** comes from [Quota Control](https://github.com/buidangminh23/quota-control) on the same computer (`127.0.0.1:6736`). An account with nothing left is skipped, and an agent whose accounts here are all below 20% ranks lower. An account with an out-of-date reading is used after the accounts of the same agent that have a current one, but it still counts as usable, for example as a fallback, after an error, or for a `critical` task when the current ones are below 20%. An empty window counts as empty until its reset time. The plan's `quota` field is one of:
  - `live`: every account in the plan has a current reading.
  - `partial: ...`: Quota Control is running, but the named accounts have no current reading, or several Antigravity accounts are signed in, not all of them are empty, and the bridge cannot tell which one the app uses.
  - `unavailable: ...`: Quota Control is not running, or it is running without a current reading for any account here. The text says which.
- **Backend work** stays on Codex while any Codex account this conversation can use has quota, then moves to Claude on the same condition, and goes to Antigravity only when both are out. `debugging` and `tests` tasks follow the same rule with `area: "backend"`, and use the `frontend` order with `area: "frontend"`; the reason says that the area decided. Other kinds ignore `area`. A backend task with `reviewOf` follows the review rule first.
- **Reviews:** a task with `reviewOf` goes to an agent other than the author whenever one has usable quota, even if that agent is busy or low. Unknown quota counts as usable. The author reviews its own work only when no other agent is left, and the reason says so. The `notes` then name any other signed-in account that could review it independently.
- **Capacity:** the tool estimates how much of an account's quota each task uses. These numbers are estimates, not measurements, and they never block a task.
  - Cost in percent of the account's quota: `critical` 10, `complex` 5, `routine` 2, `mechanical` 1. `size` multiplies it: `small` 0.5, `medium` 1 (the default), `large` 2.
  - Load counts only tasks of the same wave, so a chain on one file stays with its best agent. Within a wave, an agent's rank drops once for every full round of tasks over its accounts that are not below 20%: after each task with one such account, after every second task with two.
  - Tasks of one wave are divided over the accounts of an agent in proportion to their remaining quota, less the estimated cost of earlier waves. Ten equal tasks on 100% and 21% split 8 and 2. Accounts without any reading share evenly.
  - A `critical` task avoids an account below 20% when the rules allow another usable account. Two retry rules come first: after an `error` the failed account goes last even when the others are low, and after a `poor_result` the retry stays with the previous agent while it has a stronger model.
  - `summary.warnings` names an account planned beyond its remaining quota, the estimated share and an account with more room. An account without a current reading gets no estimate and no such warning.
- **Accounts:** a plan uses only accounts that this conversation can send new work to.
  - From Claude: the Claude account of this session, and each Codex account with a registered bridge.
  - From Codex: the main Claude account and the Codex account of this task.
  - From Antigravity: the main Claude account (or the first signed-in one when the main account is signed out), and each Codex account with a registered bridge.
  - When another signed-in account has more quota, `notes` on the affected rows name it, its remaining quota and how to use it.
- **Antigravity** is offered to Claude and Codex only when its bridge is registered and `agy models` lists a Gemini model. Otherwise the reason says it is not available here.
- **Waves:** tasks in the same wave can run together. Tasks that depend on each other, or change the same files, are placed in different waves.
  - List files and folders relative to the project. A glob covers everything under the folder before its first wildcard. An absolute path matches a relative one when they share the same trailing folders and file name.
  - The tool does not know where the project is, so an absolute folder or glob, such as `C:/repo` or `C:/repo/**`, may contain it. A task that lists one never shares a wave with a task that lists relative paths. An absolute path counts as a folder when it ends with a slash, its last name has no extension, or the plan lists another path beneath it.
  - A `backend`, `frontend`, `debugging`, `tests`, `docs` or `visual` task without `files` runs apart from every other writing task, and its `notes` say so. Use `files: []` for a task that changes nothing. `review`, `research` and `architecture` tasks without `files` can run in parallel.
- **Actions:** `dispatch` can be sent. `ask_user` needs the user's approval first, or, with `agent: null`, a decision because no stronger option is left or the model list needed to find one is unavailable. In that case send the task where the user chooses, then report it with `status` and `doneBy`. `wait` means every account that could take the task is out of quota; `resetsAt` is the earliest known reset. Irreversible tasks carry `needsApproval: true`, also while they wait.
- **Reasons and notes:** `reason` explains the chosen agent and why each better-placed agent was skipped. `notes` appears only when there is something to tell the user.
- **Fallback:** each `dispatch` and `ask_user` row carries `fallback`, the next best usable `agent`, `account`, `model`, `effort` and `route`, or `null` with `fallbackReason`. It follows the backend and review rules. So a backend task on the only Codex account with quota has no fallback: Claude takes it only when Codex is out, which you report by planning again with `failure: "quota"`. After using a fallback, plan again before the next wave with `doneBy` set to the agent, account and model that really did the work. Later reviews were planned against the first choice, so without this an agent could review its own work.
- **Rows** also repeat `dependsOn` and `reviewOf`, and `checkBeforeNext` says what to verify before the next wave starts. When a reviewed task has a fallback, it also reminds you to plan again if the fallback did the work. `spentAccounts` appears on a task that has accounts excluded for lack of quota.
- **`summary`** holds `waves`, `toDo`, `done`, `perAccount` (`account`, `agent`, `tasks`, `estimatedShare`, `remainingPercent`) and `warnings`. Besides capacity, the warnings cover a `review` task that has `dependsOn` without `reviewOf`, because the plan cannot keep it away from the author, finished tasks whose dependency runs again, and failed accounts that the plan could not avoid or whose reading still shows quota.
- **`route.modelApplied: false`** means the bridge cannot set the model there. Claude Desktop sessions keep the model selected in the app, so the row is a recommendation. For Antigravity, pass `model` to `create_antigravity_conversation`; Antigravity may still run another model, such as its flash tier, so the receipt reports `modelRequested`, and `modelApplied: true` only after the bridge read the requested model back. That is normally with the reply, when Antigravity has recorded the model it used; before that, `false` means not confirmed yet. If another model answered, `model` on the receipt names it. An existing conversation keeps its own model: Antigravity accepts a model there only for messages sent as the user, which the bridge never does. When the model list is unavailable, `model` is `null` and `route.how` tells the agent to omit the model and effort.

**Planning again.** The tool stores nothing. After a wave or a failure, call it with all the same tasks, including the finished ones, and add what happened. The plan then lists only the tasks still to do. Wait until every task of the wave has finished, because a task that is still running would be assigned again.

| Field | Meaning |
|---|---|
| `status: "done"` | Not assigned again. It satisfies `dependsOn` and `reviewOf`, and `doneBy.agent` counts as the author for the review rule. |
| `status: "failed"` | Assigned again. Tasks that depend on it wait for the new attempt. `failure` is required. |
| `doneBy` | Who really did the last attempt, which is the fallback when that was used. Only `agent`, `account` and `model` are accepted. `agent` is required with `status`; the other two may be `null` when unknown. `account` is needed to avoid the failed account when the agent has several; `model` is the starting point for a stronger retry. |
| `failure: "quota"` | The account is excluded for this task, so backend work can move on to the next agent. Send the task without `status` and `spentAccounts` to allow the account again after its reset. |
| `spentAccounts` | Accounts that ran out on this task in earlier attempts. Copy the list from the task's row each time. `doneBy` describes only the last attempt, so without this list a task could return to an account that ran out before and whose reading is missing or out of date. |
| `failure: "error"` | Another account goes first when the rules allow one. A backend task on the only Codex account with quota, or a review whose only other agent is the author, is tried on the same route again. |
| `failure: "poor_result"` | The retry uses a stronger model, as described below. |

After `quota` or `error` the new attempt keeps at least the model tier of `doneBy.model`, so a raised model is not lowered again. An earlier route that failed with `error` is not remembered; only the last attempt counts.

After a poor result the same agent retries one model tier above `doneBy.model`: `haiku`, `sonnet`, `opus`, `fable` on Claude, and light, everyday, strongest on Codex. Antigravity goes to the next higher effort of its model family. The retry never uses a lower tier than the difficulty and kind ask for, and when `doneBy.model` is missing or unknown it starts one tier above the model the task would normally get. From the top tier the task moves to the next agent in the order of its kind, on that agent's strongest model; agents earlier in the order count as used. When the previous agent still had a stronger model but is out of quota, the first other usable agent in the order takes the retry. The backend and review rules still apply. The reason says `raised from X to Y because the previous result was poor`. When no stronger option is left, or the previous agent's model list is unavailable and no later agent can take over, the row is `ask_user` with `agent: null`; when the remaining ones are only out of quota it is `wait`.

### Cross-machine AI sessions

From the sending conversation, call `send_to_fleet_session` with a new UUID in `requestId` and the task in `prompt`. The bridge verifies the calling session.

| Work | Call | Destination |
| --- | --- | --- |
| New, independent | Omit `sessionId` | A new Codex Desktop task at the mapped directory |
| Related to an existing session | Pass its `sessionId` | That exact session |
| Related work in an idle Codex session at the length limit | Pass its `sessionId` | A new Codex task with `previousSessionId` on the receipt |
| Related, but the Claude session is too long | Pass its `sessionId` | Nothing is sent; the reason is reported |

Set `host` when the project is mapped to several computers. A named running session can receive a distinct follow-up. A missing session, a running session over its length limit or a session waiting for user input or approval receives no new work. While a reply is pending, only the same verified sender can add a different message after the previous delivery is confirmed. Keep the same `requestId` for every attempt at a single action. A session is too long at 70% of its context window, measured on the receiving computer from the latest recorded token usage. Claude transcripts omit the window size, so the limit there is 700,000 tokens. An unknown length continues in the same session and appears as `sessionLength: "unknown"`.

The bridge does not create Claude sessions on another computer because that requires typing into the Claude window. An SSH session in Claude Desktop can start one at a chosen directory.

Creating a task requires a sender with verified full access, a signed-in desktop session and Codex Desktop running on the receiving computer. On Windows the receiver runs creation once through a temporary scheduled task in that desktop session.

Use `read_fleet_session_delivery` in the sending conversation with the original `requestId`. The receipt identifies the chosen machine and session. Registered Git worktrees can share the project's host mapping. The bridge verifies the shared Git directory and checks the conversation in its actual working directory. Check `replyAbsorbed` for Claude and `responseScope: "same_turn_final"` for Codex. These indicate that a reply closes a turn that was already in progress and may cover other work.

For an idle Claude destination, Fleet reports an uncertain outcome after one minute without a readable request or after 30 minutes with the request but no verified reply. A later availability check can release the idle slot after two minutes of uncertainty. The original ID remains available for a late reply. A busy session continues to report its work as running.

After a timeout, keep reading the same receipt. Reads never restart task creation. If a receipt returns `resumeRequired: true`, repeat the original `send_to_fleet_session` call with the same UUID, prompt and routing arguments. The receiver can start work that never reached the desktop. Once a native send may have started, recovery only checks for the original task. For a final uncertain result, inspect the receiving desktop before starting independent work.

Update both computers together. The sender and receiver treat UUID casing as equivalent and retain the original destination. Each keeps at least the latest 1,000 closed receipts and every receipt closed within the last hour. Older results can expire. The bridge keeps their request IDs to prevent accidental replay. A new UUID starts independent work.

Install the bridge on both computers. Configure a project grant for each checkout and an SSH alias with key authentication and a verified host key for each sending direction. The sending MCP server verifies the calling conversation, and the receiving computer trusts its authenticated SSH operator to convey that identity. The router reads the sending user's `~/.codex/bridge-remote-hosts.json` (or the directory set by `CODEX_HOME`). Existing POSIX Codex profiles also work. A Mac sending to a Windows computer can use the following mapping in that file. The Windows SSH account must be able to run `worker-relay.cmd`. Preserve any existing host entries.

```json
{
  "version": 1,
  "hosts": {
    "pc": {
      "sshHost": "windows-workstation",
      "platform": "win32",
      "localCwd": "/Users/<user>/project",
      "remoteCwd": "D:\\Projects\\project"
    }
  }
}
```

Update both computers to 2.9.0 or later to create tasks. Available RAM does not affect session messages. Senders older than 2.8.4 can still apply their own limit. The dashboard's memory setting applies only to queued worker jobs.

A Codex destination requires a verified full-access sender. A Claude destination checks its own inbound settings. Antigravity Desktop requires its native sidecar. The result of a completed read is returned through the sending conversation's MCP call.

### Codex to Codex over SSH

Update both computers with the [one-command updater](README.md#package--npm). If an existing task still shows the old tool catalog, allow its managed worker to reload when idle or reconnect its MCP server normally. Do not create or open a task to load the relay.

The native companion exposes `remote_codex` for an existing Codex Desktop task on another computer. It uses an existing SSH alias and the receiving computer's running native relay. It does not start an agent, create a task, change permissions, or delegate through Claude. The sender and recipient can use different Codex accounts. Each call discovers the current signed-in identities, and a change during delivery stops that operation.

Install this bridge on both computers. Keep Codex Desktop and its updated native companion running on the receiver. The dedicated `-codex-remote-v1` socket verifies Codex independently of Claude login state; the Claude bridge's existing account protocol is unchanged. The receiver currently needs a POSIX shell with `zsh`, Node 22+, an authenticated SSH alias and a saved local Codex project. SSH uses batch mode and existing known-host verification. Configure `$CODEX_HOME/bridge-remote-hosts.json` (default `~/.codex/bridge-remote-hosts.json`) on the sender, using absolute paths:

```json
{
  "version": 1,
  "hosts": {
    "mac": {
      "sshHost": "mac",
      "node": "/absolute/path/to/node",
      "receiver": "/absolute/bridge/src/remote-codex-receiver.mjs",
      "localCwd": "C:\\Projects\\example",
      "remoteCwd": "/Users/<user>/code/example"
    }
  }
}
```

Keep that file private to the local user (`0600` on POSIX). The calling task must work in `localCwd` or a registered worktree of its repository. The exact remote directory must be an existing saved local project, and both checkouts must have the same canonical `origin` repository. HTTPS and SSH origin spellings are equivalent; credential-bearing HTTPS URLs are rejected. A path mapping is selected explicitly and does not search other repositories.

Call `remote_codex` with `{"host":"mac","action":"list"}` to discover matching recent and pinned tasks. Use `action: "read"` with the exact `threadId` to inspect the intended task, then `action: "send"` with that ID, an authorized `message` and a fresh v4 UUID `requestId`. Sending requires the host-verified calling turn to use Full access; the bridge does not change either task's permissions. The destination prompt identifies its real Codex author and originating task.

`status: "submitted"` confirms native acceptance only. Read the same task to verify the reply. A signed receipt in the receiver's `$CODEX_HOME/bridge-remote-deliveries` records the exact request before dispatch. Repeating the same request ID and body recovers that receipt without sending again, including after process restart. A pending, failed or uncertain receipt never authorizes another attempt; inspect the original task. Changing either account, the prompt or destination cannot reuse an old receipt. A new call discovers a newly signed-in account without pinning the installation to the previous account.

### VS Code extension bridge (Windows preview)

`src/vscode-bridge.mjs` connects existing Claude Code and Codex extension conversations inside VS Code. It is a separate MCP registration and does not replace the Desktop bridge. Start it with `node src/vscode-bridge.mjs claude` in Claude's MCP registry and `node src/vscode-bridge.mjs codex` in Codex's registry. Set `VSCODE_BRIDGE_ALLOWED_ROOTS` to explicit project directories, separated by semicolons. Reload the VS Code window after registering both servers.

Both extension conversations must use the same project directory. Call `vscode_bridge_status` from the sending extension to discover the counterpart. Claude uses `send_to_codex_vscode` and `read_codex_vscode_reply` (when a send returned no turn ID, omit `turnId` to read the first turn that finished after it); Codex uses `send_to_claude_vscode` and `read_claude_vscode_delivery`. Codex delivery uses the existing owner's IPC endpoint and preserves that conversation's selected permissions. Claude delivery uses its authenticated peer inbox and respects its inbound policy. Desktop callers are rejected by this registration.

This preview uses internal extension IPC and is currently Windows-only. A submission receipt is not a completed response. Inspect the exact turn or message receipt after a timeout; do not resend or restart the bridge to evade an unresolved delivery. Receipts are held in the current MCP process. Avoid nested calls back into a sender that is synchronously waiting for the recipient. Restricted Codex permission profiles are not yet supported by sender verification and fail closed. Live two-way validation is required after extension updates.

### Visible tasks in the correct Desktop project

On Windows or macOS, sign in to both apps. For new work with automatic preparation, the bridge can start the installed Desktop app. Codex still needs its native relay to answer before delivery. Install the native companion and enable Desktop task delivery.

```bash
codex-native-relay-install --desktop-tasks
```

Reload the native companion and the Claude MCP client after upgrading. The installer stores the opt-in in the existing `~/.codex/native-relay.json`; `CODEX_BRIDGE_DESKTOP_TASKS=1` also enables it, and an explicit `0` overrides the shared setting. Desktop mode uses **Codex Desktop permissions**, while the bridge's workspace and thread authorization checks still apply. Existing installations keep their app-server permission settings unless they opt in.

Call `start_codex_thread` or `delegate_to_codex` with the exact absolute `cwd`, the initial `prompt` and an optional `name`. Use a fresh `requestId` UUID for each independent task. Both tools default to `prepareProject: true` in Desktop mode.

For a missing directory, the bridge verifies the sender's project and the nearest existing parent before creating the path. For a missing local project, it records trust for the exact destination and asks Codex Desktop to open it using `--open-project` on Windows or `open -a` on macOS. It rereads Desktop's project list and requires one eligible local project at that exact directory before sending the prompt. A conflicting or ambiguous match stops creation. The bridge never adds a linked Git worktree as a project or substitutes a parent folder or remote project.

Set `prepareProject: false` to require an existing directory and saved project. Hardened deployments keep this restriction. The `openInApp` option controls navigation to the resulting task independently of project registration. It defaults to `false` unless `CODEX_BRIDGE_OPEN_IN_APP=1`. Opening an absent project can still bring Desktop into view.

`start_codex_thread` requires `prompt` in Desktop mode and returns after acceptance. Use `delegate_to_codex` to also wait for the reply. `send_to_codex_thread` continues the existing Desktop task without attaching another writer; its cwd cannot be changed. On timeout, the task continues. Inspect it in Desktop and use its Stop button to interrupt it. Quota failures and approval/input requests remain visible; delivery does not bypass them. An uncertain creation or send is never automatically repeated through another backend.

Desktop calls share a maximum 40-second budget across creation, opening, queueing, and observation, so a slow task returns its confirmed ID before the caller's usual 60-second timeout. The task keeps running in Desktop. If creation itself cannot be confirmed, the bridge reports uncertainty and blocks another creation instead of inventing an ID.

### Retrying an existing Desktop delivery

Both `send_to_codex_thread` and `send_to_claude_session` accept an optional UUID named `idempotencyKey`. Generate one per action before the first call. Keep it through timeouts and reconnects. The bridge checks the original sender, recipient, accounts, workspace and exact message before returning an existing receipt. Changing the key for uncertain work can duplicate that work. Use a new key only for a deliberate second action. Creation and Fleet operations continue to use their own `requestId`.

The reservation is local to the sending host and its receipt store. Codex task sends keep keys in `$CODEX_HOME/bridge-reply-receipts` for 30 days. Claude delivery records normally remain for 7 days after their last update. Retain the original `deliveryId`, `msgId` or `queueId` for inspection. Without an explicit key, the same text from the same sender to the same task reuses the receipt for an hour after a Claude socket write or Codex acceptance. Pending queue entries and uncertain writes remain protected while their records are retained. A new key cannot bypass destination policy or a pending peer reply. Expired or unavailable records never prove non-delivery.

Keep the entire receipt directory together when restoring a backup. The Codex send index (`send-index.db`) and its identity file (`send-index.identity`) belong to the same store. A missing or mismatched index or an unreadable Claude delivery blocks another send. Check the original task before restoring a consistent backup. Deleting the store or switching to a different machine can lose duplicate protection.

If `send_to_codex_thread` has confirmed native acceptance before its outer response deadline expires, the deadline result preserves `deliveryStatus: accepted`, `status: timeout`, and `responseStatus: unavailable`. This confirms acceptance, not completion or a final reply. The underlying operation retains its thread lock until it settles; expired queued sends never dispatch. Inspect the existing task instead of resending. A deadline before acceptance remains an error.

Native final-response observation recognizes the exact Desktop origins `Codex Desktop` and `codex_work_desktop`. Automatic collection requires the pre-send rollout watermark and an exact dispatch envelope for the selected executor, prompt, and new turn. Both historical raw prompt text and current XML text escaping are supported; arbitrary decoding or substring matches are not used. The final text, assistant item IDs, and SHA-256 are returned only when the existing identity and completion checks pass.

Creation receipts persist in `$CODEX_HOME/bridge-task-receipts` (default `~/.codex/bridge-task-receipts`). Keep the same `requestId` and canonical workspace when checking the same creation. A new UUID identifies independent work. If omitted, the bridge falls back to the explicit title or, without one, the exact prompt hash. Matching a receipt can return an earlier task even after completion or a bridge restart. An edited brief is never resent through a creation receipt. Continue the verified task with `send_to_codex_thread`. Receipts store hashes and do not grant thread permissions. Pending or uncertain receipts and abandoned creation locks have no automatic expiry. When a `deliveryId` is available, check `wait_codex_reply` with that ID even if `threadId` is still unknown. A reused task is returned without a `deliveryId` when its reply receipt belongs to another Claude session or is no longer stored; continue it with `send_to_codex_thread` and the returned `threadId`.

Reusing a receipt also verifies that the saved project still has the same identity and exact directory, then checks the task's current project membership in Desktop's recent/pinned listing. A moved task or deleted/repointed project is rejected before sending or creating anything. A task omitted from that listing keeps its known ID and reports `project assignment: unverified`; stored receipt metadata is not presented as current membership. If a checkout has moved, edit the existing project's folder in Desktop, then inspect the existing task's workspace. Do not add another project or append the obsolete directory merely to satisfy a match.

The updated companion exposes a separate `-desktop-tasks` endpoint so a previous companion holding the legacy reply socket need not be killed during an upgrade. `codex_bridge_status` verifies the native connection through Desktop's local project list; `native_relay_status` reports both endpoints. Reconnect the companion after upgrading so it accepts the current native operations.

On Windows, the companion supports both legacy inline app-server configuration and current Codex Desktop plugin startup. When no native pipe is inherited, discovery checks the companion's Desktop process ancestry and the named pipe's server process, then uses a read-only project-list probe to distinguish app tools from browser-only pipes. A running companion alone does not establish readiness: verify that `native_relay_status` reports its account relay listening and that `codex_bridge_status` can read Desktop projects.

Desktop mode never contacts, starts, or falls back to an external app-server, including during status checks and thread discovery. The Claude Desktop installer records `CODEX_BRIDGE_AUTOSTART=0` in this mode. If Desktop or its companion is unavailable, the bridge reports the failure and leaves existing tasks in Desktop. `stop_codex_app_server` is a no-op in Desktop mode; stop an obsolete external service through its own launcher after confirming it has no active work.

`list_codex_threads` filters Desktop's recent/pinned task snapshot by authorization, workspace/title, and result limit. The snapshot can omit agent-created tasks visible in the sidebar and does not cover the complete archive. Absence from this list does not mean creation failed: read the returned task ID directly. Desktop does not expose the external server's `loadedOnly` state; requesting it returns an explanation without contacting that server.

### Bounded reads and response preferences

In Desktop mode, `read_codex_thread` and `wait_codex_reply` accept optional
`responsePreferences`. Without it, existing response formats and selection
behavior remain unchanged. Legacy app-server mode rejects preferences. Check
the tool's advertised input schema before sending them: older bridges may
silently discard unknown arguments, and some clients reject them locally.

```json
{
  "threadId": "...",
  "responsePreferences": {
    "delivery": {
      "type": "cursorPagination",
      "options": { "maxBytes": 65536 }
    },
    "filter": {
      "includeReasoning": true,
      "includeToolPayloads": false
    }
  }
}
```

With preferences present, omitted filter fields default to reasoning included
and tool payloads excluded. Preferred history reads request up to 16,000
characters per native item and include native outputs only when tool payloads
are explicitly enabled. Desktop history can still truncate source items; use
an exact `turnId` for authoritative assistant text. Payload exclusion removes arguments, commands,
outputs, delegated prompts, and patch bodies, while retaining execution
identity/status/timing and file-change paths/kinds. Unknown item types retain
only recognized metadata. Filtering is not a secrecy boundary: retained
messages and reasoning can describe tool activity. Omission counts identify
what the filter reduced. `responsePreferences: {}` selects these defaults
without paging; the complete filtered selection is returned or an oversize
error is reported. Unknown preferences and unsupported delivery modes fail.
Malformed preference fields are rejected by MCP input validation; runtime
preference and cursor conflicts return structured error codes.

Cursor delivery defaults to a **64 KiB** page; `maxBytes` accepts **8–96 KiB**.
The budget includes the complete MCP tool result, including its JSON text and
`structuredContent` copies. Opted-in results have `responseVersion: 1`,
`appliedResponsePreferences`, snapshot/turn metadata, `items`, and `page` fields
`complete`, `nextCursor`, `remainingItems`, and `expiresAt`. Execution completion
is independent of page completion. History pages show the newest activity
first and retain source indices; exact final replies retain reading order.

Continue with the same tool and original `threadId` or `deliveryId`:

```json
{
  "threadId": "...",
  "responsePreferences": {
    "delivery": {
      "type": "cursorPagination",
      "options": { "cursor": "..." }
    }
  }
}
```

The cursor retains selection, filters, and budget. Conflicting overrides fail;
omit `timeoutSec` on a wait continuation because it reads a frozen page rather
than waiting again. A wait timeout has no content cursor; keep its `deliveryId`
to observe the original operation without resending. Each cached page still
requires live caller, account, workspace, and receipt authorization.

An oversized item is returned as JSON text fragments with the same item ID and
source index, plus byte offsets and total size; concatenate the UTF-8 segments
before parsing the item. `remainingItems` includes partially delivered items.
Page completion covers only the selected history window; `sourceHasMore`
identifies older native history outside that window. Paging cannot restore
content Desktop already omitted or truncated.

Cursors expire 30 minutes after creation and can expire earlier after cache
eviction, restart, or hot reload. `CURSOR_EXPIRED` requires a fresh read; a
cursor never silently switches to new activity. Start a read without a cursor
to obtain current progress. Filtered snapshots use a bounded 32 MiB cache per
worker. An empty filtered current turn reports its status, not an older answer.

Both internal response hops allow **8 MiB**, while requests remain limited to
**128 KiB**. Non-paged opted-in results and plain Desktop reads also have an
8 MiB serialized result limit, so formatting and escaping cannot overflow the
supervisor's 16 MiB frame limit.
`RESPONSE_TOO_LARGE` reports the boundary and size/limit when known. Responses
above the native limit still fail before bridge-side filtering or paging can
help. This is a size failure, not an instruction to reconnect or repeat a send.

### Switching Desktop accounts

Desktop calls reread account identity on each invocation and immediately before dispatch. Switching A → B → A does not require a manual peer binding. For Codex → Claude, use `send_to_claude_session` with `target: "auto"` and the exact `expectedCwd`. It selects the current account's only live Code task there. If none is running, [open a Code session in that folder](docs/daily-handoffs.md#codex-to-claude) or supply the exact ID of a verified dormant task eligible for queueing. Conflicting account claims block delivery. A pinned task remains the sole destination through process restarts.

Claude → Codex verifies the calling Code task through the MCP process's parent ancestry and current-account task metadata. A Claude session that Claude Desktop opened over SSH has no task record on the computer where it runs. There the bridge instead requires the live CLI and its parent SSH server to run as the current user from Claude's own `~/.claude/remote` installation. The Claude account of that session may differ from the account signed in to Claude Desktop on the host. Project scope and permission checks are unchanged. macOS and Linux hosts are supported. Desktop creation, sending, renaming and navigation require the caller and destination to share a project, independently of allowed-root or thread overrides. Identical canonical directories and registered checkouts of the same Git repository can match. A sender working outside Git can use a child directory inside its own project, provided neither directory is a home or drive root and the child does not enter a separate repository. The bridge rechecks directory and repository identities and the native destination before writing. A separate clone, nested independent repository or unrelated directory fails verification.

On Windows the ancestry comes from a native process snapshot taken by a short-lived Windows PowerShell helper: the helper has up to 25 seconds to start, and the snapshot itself must finish within 5 seconds. Either expiry refuses the call, reported as `INSPECTOR_START_TIMEOUT` or `INSPECTION_TIMEOUT`. An old-account process that remains alive cannot dispatch under the new login. Replies and creation receipts retain both original account fingerprints. A login change during a pending operation hides the old reply and blocks forwarding to the new account; it never repeats an uncertain send or creates a replacement task. Legacy creation receipts without account identity require inspection of their existing task before reuse.

Claude detection reads its Desktop sign-in snapshot, including Windows Store installations. Codex detection currently supports file-backed ChatGPT login identity in `auth.json`; keyring, automatic/ephemeral credential storage, API keys, and external tokens return an unavailable state. These local records establish routing identity, not a fresh server authentication check. During logout or an incomplete sign-in, dispatch stops; the next call inspects the records again. The bridge returns fingerprints and status, never tokens or email addresses.

After installing this update, reconnect both MCP clients once. Codex may defer its MCP reload until the next active turn; verify the loaded version and `runtime state: current` from that task. Subsequent account changes are detected without a source reload. Account-bound requests use protocol v2 through a separate `-accounts-v2` companion endpoint, so a previous companion holding the legacy socket does not need to be killed and cannot silently ignore the identity checks. Automatically discovered native relay endpoints are discarded after disconnect so the next request discovers the new endpoint; explicit endpoint overrides remain fixed.

### Using several accounts at the same time

Several Claude Desktop accounts and several Codex Desktop accounts can stay signed in on one computer. The bridge identifies each session by the account that owns it and never moves a message to another account.

**Claude.** Nothing to set up. Besides the main data folder, the bridge reads sibling folders named `Claude-<name>`, for example a window started with `--user-data-dir` pointing to `Claude-Work`. A session is accepted only when exactly one signed-in account owns it. `new` and automatic selection use the main account; name the task or session to reach another one.

**Codex.** Start the second Codex window with `CODEX_HOME` set to `~/.codex-<name>` and its own app data folder, sign in to the other account there, then run:

```
codex-bridge-add-account <name>
```

The name takes lowercase letters and digits. The command adds these entries and leaves the first account unchanged:

| Where | Entry |
|---|---|
| Claude Code | `codex-bridge-<name>` |
| Antigravity | `agent-bridge-<name>` |
| The second Codex | `claude-bridge`, `codex-native-relay`, `antigravity-bridge` |

Reopen the second Codex window once, and start a new Claude Code session. Automatic setup updates only the first account. Run `codex-bridge-add-account <name>` for each additional account after moving the package or upgrading the supervisor, even when the installation path stays the same.

**Antigravity.** The app stores one sign-in per operating system user and allows one running copy, so only one Antigravity account can be active at a time. The bridge follows whichever account is signed in.

## Architecture

Two MCP servers, one living inside each agent:

```
                     ┌──────────────── codex-mcp-bridge (runs inside Claude) ──────────────┐
Claude Desktop ──────┤ stdio                                    WebSocket                  ├──> separate codex app-server
                     └────────────────────────────────────────────────────────────────────┘

                     ┌──────────────── claude-bridge (runs inside Codex) ──────────────────┐
Codex ───────────────┤ stdio             unix socket / named pipe for the Claude session       ├──> Claude Code session ──> message shows in Claude Desktop
                     └────────────────────────────────────────────────────────────────────┘

Codex TUI  ──codex --remote ws://127.0.0.1:8791──> same app-server, same live thread

                     ┌── codex-native-relay (launched by Codex Desktop, Windows/macOS) ────┐
both bridges ───────┤ named pipe / unix socket                         native tools       ├──> visible project tasks in Codex Desktop
                     └────────────────────────────────────────────────────────────────────┘
```

- In app-server mode, the app-server is a **singleton per port**. The bridge probes `http://127.0.0.1:8791/readyz`; with autostart enabled, if nothing answers it spawns a detached `codex app-server --listen ws://127.0.0.1:8791`, which keeps running after the bridge exits. Desktop mode does not use this path.
- Every client pointed at the same URL shares **one app-server**, so `thread/resume` with a `threadId` rejoins the running thread instead of opening a new session.
- The bridge keeps exactly one WebSocket, calls `initialize` once, and routes notifications by `threadId`, so parallel threads never bleed into each other.
- In app-server mode, `delegate_to_codex` starts the thread at the supplied `cwd`, names it, sends the prompt, and unsubscribes that thread after a terminal turn. It opens `codex://threads/<id>` only after unload is confirmed; other threads on the shared app-server keep running. Desktop mode instead creates and assigns the task through the app immediately.
- The **native relay** (Windows/macOS, optional) is the third line: a thread the human is watching in Codex Desktop belongs to the app, and a second app-server cannot write to it. Instead of taking the thread away, `claude-bridge` hands the message to a companion the app itself launched, and the app delivers it. See [Codex Desktop native relay](#codex-desktop-native-relay).

## Requirements

### Hardened bridge deployment profile

Set `CODEX_BRIDGE_HARDENED=1` only with explicit existing absolute `CODEX_BRIDGE_ALLOWED_ROOTS`, `CODEX_BRIDGE_DESKTOP_TASKS=1`, `CODEX_BRIDGE_THREAD_POLICY=roots`, `CODEX_BRIDGE_REMAP=0`, and `CODEX_BRIDGE_AUTOSTART=0`; leave `CODEX_BRIDGE_PATH_MAP` unset and do not use a wildcard thread override. All three bridge processes reject an incomplete or conflicting profile. Hardened native requests bind the current account, executor task, exact target task, canonical directory identity, and unique saved local project before dispatch, immediately before native I/O, and again before returning. Project, thread, and wait results are filtered to those bindings. Creation may target a different allowed saved local project from the executor, but it cannot substitute a worktree, remote host, or cloud task. Accountless and legacy native frames remain disabled, and this mode never falls back to a legacy relay endpoint.

Hardened mode supports ordinary replies correlated to a bridge request and preserves their original account and root bindings through receipts and supervised reload. Unsolicited peer messages are disabled because they have no original sender/recipient binding. Standalone CLI diagnostics also lack the host-supplied Desktop calling-turn identity required for a hardened send; invoke the MCP tools from the existing Desktop task instead.

| Requirement | Why |
|---|---|
| Node.js 22.13 or newer | the bridge uses the built-in `WebSocket` and `node --test` |
| [Codex CLI](https://developers.openai.com/codex) (`codex`), logged in | the bridge drives its app-server |
| An MCP client that launches stdio servers | Claude Desktop, Claude Code, or Codex itself |

Install the prerequisites:

```bash
# macOS
brew install node
npm install -g @openai/codex
codex login
```

```powershell
# Windows (PowerShell 7+)
winget install OpenJS.NodeJS.LTS
npm install -g @openai/codex
codex login
```

```bash
# Linux
curl -fsSL https://fnm.vercel.app/install | bash && exec $SHELL
fnm install 22 && fnm use 22
npm install -g @openai/codex
codex login
```

Verify before going further — both commands must print a version:

```bash
node --version && codex --version
```

## Install

### 1. Get the bridge

Two ways in. Pick by what you intend to do with it.

**Install it — no clone, no checkout to keep in sync.** Right for a machine that only has to run the bridge:

```bash
npm exec --yes --ignore-scripts --package=@minhspark/codex-mcp-bridge@latest -- codex-bridge-update
```

Use `npm.cmd` in Windows PowerShell. The same command handles fresh installs and upgrades, including 1.26.0/1.26.1 Windows services that can lock the global package directory. npm fetches the latest updater with setup disabled in the cache; the updater installs its exact resolved version globally with managed setup enabled and verifies that installation. No second install command is required. See [Upgrading an install you already have](#upgrading-an-install-you-already-have).

Direct installation from the repository is an advanced alternative for an intentionally selected source version. It bypasses the updater's legacy service migration:

```bash
npm install -g git+https://github.com/buidangminh23/codex-mcp-bridge.git
```

Either route puts the bridge servers, configuration installers, native relay, and `codex-npm-footer-install` on your PATH. Wherever this README runs `node scripts/install-claude-desktop.mjs`, an installed copy runs `codex-mcp-bridge-install` instead. Every packaged command supports `--version` and `-v` without starting a server or changing configuration.

#### Upgrading an install you already have

The published package includes a Rust MCP supervisor for Windows, macOS and Linux on x64 and arm64. Setup checks the SHA-256 of the packaged executable and copies it to `~/.codex-bridge/supervisors/<platform>-<arch>/<sha256>/`. The managed command starts that copy directly. Its three arguments identify the bridge script, worker and absolute Node executable. This keeps the package replaceable even while Windows has the supervisor executable open. The native relay on macOS is the exception: Codex Desktop accepts it only when its processes carry the app's signature, so it always uses the Node supervisor under the Node runtime inside the app.

A short-lived Node process prepares and verifies the worker snapshot. It exits after the worker has acquired its own lease. During a compatible update a second worker can exist briefly while the old one finishes and transfers state. The background relay and the workers still use Node.js.

Existing connections keep their original supervisor until the MCP host reconnects. A worker version alone cannot confirm the switch. Look for `autoReload.engine` equal to `rust` in a status response. A stable supervisor PID and a changed worker PID indicate that an update preserved the connection.

Run setup with `CODEX_BRIDGE_SUPERVISOR=node` in its environment to register the Node supervisor. Clear the variable and run setup again to select the packaged supervisor. An explicit override in a server's own environment takes precedence. Missing platform builds and source checkouts without binaries use the Node supervisor. A failed integrity check stops setup. Reinstall from the same registry to repair damaged package files.

For a source build, compile the Rust crate from `supervisor/` with `cargo build --release --locked --target <triple>`. Use the host triple from the [native workflow](.github/workflows/native.yml), including its Linux musl linker flags. From the repository root, run `node scripts/check-supervisor.mjs --collect --host-only`. Set `CODEX_BRIDGE_TEST_RUST=1` to run the shared MCP tests against that binary. On POSIX hosts with `process.execve`, the three packaged CLI launchers can replace their own Node process with Rust. On Windows use managed setup to register the native executable directly.

Use the same updater command above. It handles package replacement and all managed Claude Code, shared Claude Desktop, Codex, Antigravity and background-service settings. If an owned legacy Windows relay holds the global npm directory as its working directory, the updater first moves that service to newer code using private relay storage as its working directory and waits for active work to drain and replacement transport readiness. The temporary service runtime points to the downloaded updater package. A pending migration reports `UPDATE_RELAY_PENDING`; rerun the same command after work finishes. It does not kill processes, open apps or chats, remove project grants or enable deliberately disabled services.

Managed setup migrates recognized direct MCP registrations to supervisors while preserving unrelated entries and access settings. A process already launched directly remains on its loaded version until its native host reconnects normally; changing files on disk cannot add a supervisor to that process. This native-host boundary is separate from the independent background service's automatic migration. Use status tools already available in the actual clients to distinguish saved configuration from the version they loaded; do not open replacement chats to force activation.

After this one-time migration, the stable supervisor keeps the client's MCP stdio connection open while it starts each worker from an immutable source snapshot. The installers prepare this snapshot before changing the registration, avoiding a slow first copy during MCP initialization. Compatible installed-source changes become candidates after the tree stabilizes. A candidate must initialize successfully before it can replace an idle worker. Active calls, pending deliveries, late replies, and relay work defer the switch; an update never silently resends a prompt. A failed candidate leaves the existing worker and its delivery state available.

Snapshot verification reuses previously calculated dependency hashes when file identity, size, modification time, and change time still match. Changed files are read and hashed again; directory inventories still detect additions and deletions. Missing or invalid hash metadata falls back to reading file contents. This reduces repeated disk reads during simultaneous MCP startup, especially just after Windows boots. Supervisor stderr logs show when runtime preparation starts and how long it takes.

Call `codex_bridge_status`, `claude_bridge_status`, or `native_relay_status` from the actual app task to inspect `autoReload`, the loaded version, and any pending update or blocker. Reading an old message receipt still refers to the worker that accepted that message. Pending or uncertain messages can keep an update deferred until they are resolved; a new process or an unknown message ID is never evidence that a send failed. If the supervisor protocol itself changes incompatibly, reconnect that MCP server once again.

Auto-reload watches the **installed source at the configured path**. It does not poll npm, download a release, run `git pull`, or upgrade Claude/Codex themselves. Keep the normal package update mechanism to install new versions. Changes to environment variables or access settings supplied by the MCP client require a client MCP reload to pass the new configuration to the supervisor. Subsequent account switches remain detectable per call without this configuration reload.

The installers preserve existing environment and access settings; explicit supported environment variables override their stored values. Claude's `--reset` explicitly returns to defaults. Codex entries with custom access, timeout, or transport settings are left intact with the exact command and arguments to update in place. `CLAUDE_DESKTOP_USER_DATA` pins only the data directory, never an account identity. Re-running an installer is unnecessary for later compatible source updates. The global install path remains stable across package versions.

To migrate a legacy Claude registration to native Desktop task delivery, run `codex-mcp-bridge-install --desktop-tasks` (from a checkout: `node scripts/install-claude-desktop.mjs --desktop-tasks`). This explicit flag overrides a stored or inherited `CODEX_BRIDGE_DESKTOP_TASKS=0` and disables external app-server autostart while preserving access settings. Without the flag or an explicit routing setting, the installer leaves routing automatic so a later native relay installation can enable Desktop tasks. Existing explicit `0` settings remain unchanged until the flag or an environment override is supplied.

Reconnect `codex-bridge` in the existing Claude task after changing its registration; source auto-reload cannot replace environment variables inherited by a running MCP process. If the task has a separate Claude Code MCP registration, update that registration too. Verify `codex_bridge_status` from the actual sending task reports Desktop tasks enabled, the native relay available, and a current runtime. Keep the destination open in Codex Desktop. An earlier unconfirmed send must be inspected before sending again.

#### Show the final npm installation result

Enable the optional shell integration once after installing the package:

```sh
codex-npm-footer-install --shell zsh
```

Use `--shell bash` on Bash or `--shell powershell` in PowerShell 7. A source checkout can run `npm run install:footer -- --shell zsh`. The installer backs up existing profiles, preserves unrelated content, and prints a command to load the integration into the current terminal. New login and interactive Bash/Zsh shells load it automatically; PowerShell uses its current-user all-hosts profile. A terminal started before setup must run the printed reload command or open a new shell. Existing unmanaged `npm` functions are refused for review rather than overwritten. Use `--profile /absolute/path` to select a custom profile or `--remove` to remove the managed loader.

This optional integration reports direct global npm installations without changing their command. The recommended `npm exec` updater reports its own installation and verification results and does not require this shell integration.

| Measured result | Final line |
| --- | --- |
| No previous installation | `Successfully installed: @minhspark/codex-mcp-bridge v<version>` |
| Version changed | `Successfully updated: @minhspark/codex-mcp-bridge v<before> -> v<after>` |
| Same version after reinstalling | `Installation completed: @minhspark/codex-mcp-bridge v<version> (version unchanged)` |
| npm failed | `Failed to install: ... (exit code <code>). See npm error above.` |
| Dry run | `Dry run completed: ... (no changes applied).` |
| Mode or installed metadata cannot be verified | A warning instead of a success claim |

The footer runs after npm finishes and keeps npm's output and exit code. It supports `install`/`i`, explicit global installation, one bridge package, dry-run flags, common install booleans, and a single `--prefix`. Other commands, multiple packages, unknown options, and machine-readable or silent output modes pass through without a footer. Installing the package itself does not alter shell profiles. A successful install confirms files on disk; the app's bridge status separately confirms whether its supervisor has activated that version.

An unchanged version does not mean npm skipped installation: it may still replace package files or dependencies and report `changed ... packages`. The footer compares installed versions; it does not independently check whether a pinned version is the latest registry release.

**Clone it** — right if you intend to read, test or change the code:

```bash
git clone https://github.com/buidangminh23/codex-mcp-bridge.git
cd codex-mcp-bridge
npm install
```

A clone upgrades with `git pull && npm ci`; a registered supervisor activates a compatible stable update when its worker is safely idle. Direct `node src/index.mjs` and `node src/claude-bridge.mjs` remain available for diagnostics but bypass automatic reload. Use the registered supervisor or packaged bridge commands for long-lived clients.

Confirm the tree is healthy before wiring it into anything:

```bash
npm test
```

### 2. Claude → Codex, into Claude Desktop

```bash
node scripts/install-claude-desktop.mjs
```

The script detects the platform, creates the config file if it does not exist, backs up the previous one (`*.bak-<date>-codexbridge`) and preserves every other key:

| OS | Config path |
|---|---|
| macOS | `~/Library/Application Support/Claude/claude_desktop_config.json` |
| Windows | `%APPDATA%\Claude\claude_desktop_config.json` |
| Linux | `${XDG_CONFIG_HOME:-~/.config}/Claude/claude_desktop_config.json` |

The v1.11.2 installer accepts threads from every usable workspace by default, so it does not bake one machine's clone path into the config. Narrow the scope to named projects when you want that:

```bash
# macOS and Linux separate entries with ":", Windows with ";"
CODEX_BRIDGE_ALLOWED_ROOTS="/path/to/project-a:/path/to/project-b" codex-mcp-bridge-install
```

On an older config, existing values are preserved. To migrate that entry to the cross-machine behaviour explicitly, run:

```bash
CODEX_BRIDGE_ALLOWED_ROOTS="*" CODEX_BRIDGE_THREAD_POLICY=roots codex-mcp-bridge-install
```

The wildcard means every usable workspace; the bridge still resolves the thread's reported `cwd` and refuses a path that does not exist or cannot be written.

Pass defaults through the environment if you want them written into the entry:

```bash
CODEX_BRIDGE_MODEL=gpt-5.6-luna CODEX_BRIDGE_EFFORT=xhigh node scripts/install-claude-desktop.mjs
```

The result on macOS:

```json
{
  "mcpServers": {
    "codex-bridge": {
      "command": "/Users/<user>/.local/node/v24.18.0/bin/node",
      "args": ["/Users/<user>/code/codex-mcp-bridge/src/mcp-supervisor.mjs", "index.mjs"],
      "env": {
        "CODEX_BIN": "/Users/<user>/.local/bin/codex",
        "CODEX_APP_SERVER_URL": "ws://127.0.0.1:8791"
      }
    }
  }
}
```

Reconnect `codex-bridge` once in the existing Claude task, then verify `codex_bridge_status` reports auto-reload enabled. To write the same entry by hand, use absolute paths for `command` and the supervisor script; its second argument is the worker filename.

### 3. Claude → Codex, into Claude Code (CLI)

Claude Code keeps its own MCP registry, so it needs its own registration. Run this from the repo root:

```bash
claude mcp add codex-bridge --scope user -e CODEX_BIN="$(command -v codex)" -- "$(command -v node)" "$PWD/src/mcp-supervisor.mjs" index.mjs
```

```powershell
# Windows (PowerShell 7+)
claude mcp add codex-bridge --scope user -e CODEX_BIN="$((Get-Command codex).Source)" -- "$((Get-Command node).Source)" "$PWD\src\mcp-supervisor.mjs" index.mjs
```

Check and remove it with:

```bash
claude mcp list
claude mcp get codex-bridge
claude mcp remove codex-bridge --scope user
```

`--scope user` makes the bridge available in every project. Use `--scope project` instead to commit the entry into a repo's `.mcp.json` and share it with the team. For an existing registration, preserve its environment and access settings while replacing only the launcher command/arguments. Use the current session's `/mcp` reconnect action once, then verify `codex_bridge_status` from that session.

### 4. Codex → Claude, into Codex

```bash
node scripts/install-codex-mcp.mjs
```

The installer registers a new entry through `codex mcp add`. An existing entry whose environment does not change is retargeted in place, keeping every other setting and comment; one whose environment must change goes through `codex mcp add`. It preserves existing environment settings, pins the configured Desktop policy, and disables external autostart in Desktop mode. It refuses to reset custom access, timeout, or transport settings, and restores the previous configuration if Codex does not read the new entry back. It never infers the sender permission class from the recipient. The basic registration by hand is:

```bash
codex mcp add claude-bridge --env CLAUDE_BRIDGE_PEER_NAME=codex-desktop -- "$(command -v node)" "$PWD/src/mcp-supervisor.mjs" claude-bridge.mjs
```

Verify and remove:

```bash
codex mcp list
codex mcp get claude-bridge
node scripts/install-codex-mcp.mjs --remove
```

Restart Codex Desktop once after active work finishes so it starts the supervisor. Verify `claude_bridge_status` **from an existing task**: it must report `automatic reload: current` with a supervisor pid, `runtime state` must be `current`, and `session policy` must match the intended mode. Codex may apply a requested reload on its next active turn. Do not create a replacement task. `npm run check:claude` starts a separate diagnostic process and cannot prove that the app's existing MCP connection reloaded.

`CLAUDE_BRIDGE_PEER_NAME` sets the name Claude shows for this bridge in its agent list.

### 5. Windows/macOS: the Codex Desktop native relay

Optional, and only worth installing if you keep the bound thread **open in Codex Desktop** while Claude messages back. See [Codex Desktop native relay](#codex-desktop-native-relay) for what it does and why.

```bash
node scripts/install-native-relay.mjs
```

This registers the companion with Codex (`codex mcp add codex-native-relay -- <node> src/mcp-supervisor.mjs native-relay-companion.mjs`) and bootstraps the executor thread the native dispatch needs, writing its id to `~/.codex/native-relay.json`. An existing entry is retargeted in place as described in [Upgrading an install you already have](#upgrading-an-install-you-already-have). On Windows and macOS the installer also adds `CODEX_APP_TOOLS_PIPE_PATH` to the entry's `env_vars`. The installer preserves the existing environment and refuses to reset custom access, timeout, or transport settings. The `<node>` is resolved rather than inherited: Codex Desktop authenticates the code-signing identity of any process that connects to its native tools pipe, so on macOS the installer registers the runtime the app ships and prints the `relay runtime:` line naming it and where it came from. `CODEX_NATIVE_RELAY_NODE` overrides that on any platform; Windows and Linux keep the Node running the installer, as before. The supervisor uses that same runtime for its worker. The bootstrap creates one thread, unsubscribes it, and closes its connection. It leaves other clients and threads running; an idle server may retain the executor until its configured unload delay expires.

```bash
codex mcp get codex-native-relay
node scripts/install-native-relay.mjs --no-bootstrap   # register only; supply CODEX_RELAY_ID yourself
node scripts/install-native-relay.mjs --remove         # unregister, and remove the relay config and thread id
```

Reconnect `codex-native-relay` once in the existing Codex Desktop task so it launches the supervisor, then call its `native_relay_status` tool and verify auto-reload is enabled. `claude_bridge_status` also names the active delivery backend. Until both the companion and the executor thread are in place, `claude-bridge` keeps using the app-server path exactly as before.

### 6. macOS only: keep the app-server alive with launchd

> ⚠️ **Do not enable the LaunchAgent while using the Codex desktop app.** The app runs its **own** stdio app-server against the **same** `~/.codex` sqlite state. Two app-servers contend even while idle — measured here: the launchd one burned ~11% CPU doing nothing and **the Codex app UI stuttered**. Keep exactly one alive; `codex_bridge_status` detects and warns about this.
>
> The LaunchAgent makes sense on a machine **without** the desktop app (headless box, CLI/TUI only). With the app running, drop it and let the bridge spawn an app-server on demand — contention then lasts only while you are actually delegating work, not 24/7.

```bash
node scripts/install-launch-agent.mjs
```

Writes `~/Library/LaunchAgents/com.codex-mcp-bridge.app-server.plist` (`RunAtLoad` plus `KeepAlive` on crash, 10s `ThrottleInterval`) and bootstraps it into `gui/$UID`.

```bash
launchctl print gui/$UID/com.codex-mcp-bridge.app-server | head -20   # status
tail -f ~/Library/Logs/codex-mcp-bridge/app-server.err.log            # logs
node scripts/install-launch-agent.mjs --uninstall                     # remove
```

### 7. Verify the install

```bash
npm run check          # boots the bridge, autostarts an app-server, lists threads
npm run check:claude   # lists the live Claude Code sessions Codex can reach
```

From inside Claude, call the `codex_bridge_status` tool; from inside Codex, call `claude_bridge_status`. Both print the resolved binary, the endpoint and whether anything is listening. `claude_bridge_status` also prints a `delivery:` line naming the backend that would carry a relayed message, and the reason when it is not the native one.

### 8. Uninstall everything

```bash
claude mcp remove codex-bridge --scope user
node scripts/install-codex-mcp.mjs --remove
node scripts/install-native-relay.mjs --remove
node scripts/install-launch-agent.mjs --uninstall
node scripts/install-antigravity-bridge.mjs --remove
node scripts/install-background-relay.mjs --remove
```

`install-background-relay.mjs --remove` also removes the `worker-relay` entry and its four permissions from Antigravity. Then delete the `codex-bridge` and `codex-bridge-desktop` entries from `claude_desktop_config.json` (a dated `.bak-*` copy from before the install sits next to it) and remove the clone.

**Resolving the `codex` binary:** Claude Desktop (and launchd) start MCP servers with a trimmed PATH, so `codex` is usually not on it. The bridge probes `CODEX_BIN` first, then the usual install locations for the platform, then PATH:

| OS | Probe order |
|---|---|
| macOS / Linux | `/Applications/ChatGPT.app/Contents/Resources/codex` (macOS, when the desktop app is installed) → `~/.local/bin/codex` → `~/.npm-global/bin/codex` → `/opt/homebrew/bin/codex` → `/usr/local/bin/codex` → `~/.volta/bin` → `~/.bun/bin` → `~/.cargo/bin` → `~/.codex/packages/standalone/current/codex` |
| Windows | `CODEX_CLI_PATH` → `%LOCALAPPDATA%\OpenAI\Codex\bin\*\codex.exe` → `%LOCALAPPDATA%\Programs\OpenAI\Codex\bin\codex.exe` → `codex.exe` on PATH → the executable inside an installed `@openai/codex` package → `%APPDATA%\npm\codex.cmd` → `%ProgramFiles%\nodejs\codex.cmd` |

On macOS and Linux the `codex` launcher is a Node script with a `#!/usr/bin/env node` shebang, so the bridge also rebuilds `PATH` for the child process (current node directory + `/opt/homebrew/bin` + `/usr/local/bin` + system dirs). Without that step, spawning the app-server dies at the shebang.

## Tools — `codex-mcp-bridge` (runs inside Claude)

| Tool | What it does | Hints |
|---|---|---|
| `delegate_to_codex` | Creates a Codex task at `cwd`, sends the initial `prompt` and waits for a reply. In Desktop mode it can prepare a missing local project. | destructive |
| `send_to_codex_thread` | Sends a prompt as a user turn into `threadId`, waits for `turn/completed`, returns Codex's reply plus an activity trail (commands run, files changed). | destructive |
| `list_codex_threads` | Lists threads (id, title, cwd, last update, status) so you can pick the **exact** `threadId`. Desktop mode uses recent/pinned authorized local tasks; app-server mode supports `loadedOnly: true`. Windows and macOS rows carry a `codex://threads/<id>` deep link. | read-only |
| `start_codex_thread` | Starts a Codex task at an authorized `cwd`. Desktop mode requires the initial `prompt` and returns after acceptance. | writes |
| `read_codex_thread` | Reads the recent conversation without sending anything. | read-only |
| `interrupt_codex_turn` | Stops a turn that is still running. | destructive |
| `open_codex_thread` | **Windows or macOS**: brings a thread to the front in the Codex desktop app via `codex://threads/<id>` so a human can watch it work. Pass `background: true` to open without stealing focus. | writes |
| `stop_codex_app_server` | Stops the shared app-server once a hand-off is done, so it stops competing with Codex Desktop for the `~/.codex` state. The bridge starts a new one when it next needs it. | destructive |
| `codex_bridge_status` | Reports the environment: platform, resolved `codex` binary, whether the app-server endpoint is live, plus the macOS integrations (LaunchAgent, desktop app), and **warns when two app-servers are running**. Start here when something misbehaves. | read-only |
| `plan_work` | Splits a job across the Claude, Codex and Antigravity accounts this conversation can use, by task kind, difficulty, quota and file overlap. It sends nothing. See [Split work across agents](#split-work-across-agents). | read-only |

In Desktop mode, `delegate_to_codex` and `start_codex_thread` accept [automatic project preparation](#visible-tasks-in-the-correct-desktop-project) and a creation `requestId`. Use `send_to_codex_thread` with the verified `threadId` for follow-ups. After the native send is acknowledged and its receipt is saved, a distinct follow-up can reach the same running task while an earlier caller waits. `wait_codex_reply` only observes its original delivery. Keep the original `deliveryId` and reuse the same `idempotencyKey` on retries. If the receipt database is busy, the bridge can recheck a committed delivery without writing again. An unverifiable result must be inspected before further action. The legacy app-server route does not support creation IDs. On that route `delegate_to_codex` accepts `cwd`, `prompt`, optional `name`, `timeoutSec` (default 240), `model`, `effort`, `openInApp` and `releaseAfterTurn`. A timeout leaves the turn running. Use `read_codex_thread` to follow it or `interrupt_codex_turn` to stop it.

Prompt fields on every sending tool, in both bridges and the VS Code bridge, carry one shared guidance string from `src/prompt-guidance.mjs`: write the prompt in English with the sections `Goal`, `Context`, `Task`, `Scope`, `Constraints`, `Done when` and `Reply format`, in that order and omitting any that do not apply, after a first line naming the sender, project and purpose. User-supplied text, file names, identifiers and user-facing strings are sent unchanged. The bridge does not rewrite or reject messages; the guidance shapes what the calling agent writes.

`releaseAfterTurn` uses `thread/unsubscribe`, never an automatic process stop. The server may keep a thread loaded during its idle grace period or while another client subscribes. The bridge reports that state and defers Desktop opening rather than claiming the writer lock is released. Older servers without `thread/unsubscribe` return an explicit release failure. `stop_codex_app_server` remains a separate, destructive operation that affects every client on that endpoint.

Concurrent sends to the same Codex thread are serialized; different threads can run in parallel. After a timeout or disconnect, the bridge checks unresolved turn state before allowing another turn. `loadedOnly` resolves the server's thread IDs and searches subsequent pages before applying workspace and title filters.

For legacy app-server handoffs, the bridge uses `thread/name/set` before the first turn and reports the session name, working directory, rollout path and Desktop link when available. If naming fails, the thread is kept and the result notes the reason. Native Desktop creation assigns the project and title through the app itself.

Thread operations are checked before the bridge attaches, and `CODEX_BRIDGE_THREAD_POLICY` decides what counts as permission:

| Policy | A thread is reachable when | Use it when |
|---|---|---|
| `owned` *(runtime default)* | the bridge created it with `start_codex_thread`, or its exact ID is listed in `CODEX_BRIDGE_ALLOWED_THREADS` | the bridge drives only threads it opens itself |
| `roots` *(v1.11.2 installer default)* | it is working inside a directory allowed by `CODEX_BRIDGE_ALLOWED_ROOTS` | you open threads in the Codex app or VS Code and want Claude to talk to them |

Under `owned`, a thread a human opened is **unreachable rather than merely restricted**: Codex assigns its ID at the moment it opens, so the ID cannot have been allowlisted beforehand, and the bridge-owned set lives in memory and empties whenever the MCP server restarts. If every live thread answers `NOT AUTHORIZED`, that is the cause — switch to `roots`.

`roots` does not remove a gate; it moves it from the ID to the workspace, which is the containment every tool already applies to the `cwd` it is handed. The bridge resolves a thread's workspace with a read **before** attaching, so a thread outside every root is refused without ever taking its writer lock. `CODEX_BRIDGE_ALLOWED_ROOTS=*` means every usable workspace. Otherwise set it to absolute project directories, separated by `:` (`;` on Windows). A root as broad as `/` or `C:\` has the same all-directories meaning, but `*` is portable across operating systems and machines.

## Tools — `claude-bridge` (runs inside Codex)

In Desktop task mode on Windows or macOS, `send_to_claude_session` takes a nonempty `message` and the exact absolute `expectedCwd`. Sign in to both apps and keep a Code session open in that folder. The bridge never creates a Claude session.

| Target | Behavior |
| --- | --- |
| `"auto"` without `expectedTaskId` | Use the only live Claude Desktop Code session at that path. If none is open, a fresh request returns `CLAUDE_SESSION_NOT_READY`. Multiple matches require a specific task. |
| `"auto"` with `expectedTaskId` | Rediscover only this task or use its [dormant queue](#queued-delivery-to-a-dormant-session) when eligible. |
| Exact session ID, PID or name with `expectedTaskId` | Require a unique matching endpoint and the specified native task. |

`target: "new"` is refused with `CLAUDE_DESKTOP_START_UNAVAILABLE`. An exact identity or pinned task never starts a replacement conversation. `list_claude_sessions` includes saved tasks whose Code processes are dormant. If the pinned endpoint is unavailable and no queue entry can be created, a fresh request returns `CLAUDE_SESSION_NOT_READY` with `sent: false`. A stale exact identity can return `CLAUDE_SESSION_NOT_FOUND` while another session is running there. Check the original task before retrying. A matching retry can return an existing receipt when the session is closed. If the destination is uncertain, follow `diagnostic.retrySafe` and inspect the original receipt. A `sent: false` preflight only describes the current attempt.

On macOS, two Claude Desktop accounts can be open at once when the second one is a separate copy of the app started with its own `--user-data-dir`, in a folder named like `Claude-Second` next to the main `Claude` data folder. `list_claude_sessions` lists the signed-in accounts under `claudeAccounts`. To reach a session in the second window, pass its `name` or `fingerprint` as `claudeAccount` with `target: "auto"`; without it the main window is used. Exact sessions and `expectedTaskId` already identify their account and do not accept `claudeAccount`.

| Tool | What it does | Hints |
|---|---|---|
| `list_claude_sessions` | Lists live Claude Code sessions and verified saved Desktop tasks, including their exact IDs, titles, cwd and live state. | read-only |
| `send_to_claude_session` | Sends to a verified Claude session and waits for a correlated reply. It never creates one. `waitSec: 0` skips waiting for the work reply. | destructive |
| `read_claude_delivery` | Inspects the latest recipient receipt or correlated reply by original message or queue ID without resending or clearing the inbox. Desktop receipts survive reconnects. An unknown ID never proves non-delivery. | read-only |
| `read_claude_inbox` | Reads and consumes the oldest requested page of messages, including late replies, preserving unread messages. Includes reply forwarding status. | destructive |
| `read_claude_transcript` | Reads a Claude session's recent conversation without sending anything. | read-only |
| `bind_codex_thread` | Sets the peer label and legacy reply destination. Desktop replies always return to their verified original sending task; binding neither authorizes nor redirects them. An empty string disables legacy forwarding. | writes |
| `claude_bridge_status` | Reports the peer endpoint, how many Claude sessions are live, the relay thread and the inbox depth. | writes |
| `plan_work` | Splits a job across the Claude, Codex and Antigravity accounts this conversation can use, by task kind, difficulty, quota and file overlap. It sends nothing. See [Split work across agents](#split-work-across-agents). | read-only |

Every tool declares MCP annotation hints (`readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`), because a client decides whether a call needs a human in the loop from those hints and a missing one reads as "unknown". Two are worth naming: `read_claude_inbox` empties the inbox as it reads it, so it is **not** read-only despite the name, and `claude_bridge_status` registers the peer endpoint on first call, so it writes too.

Desktop task mode (`CODEX_BRIDGE_DESKTOP_TASKS=1` or the shared setting written by `codex-native-relay-install --desktop-tasks`) applies in both directions. Live recipients must advertise `entrypoint: claude-desktop`. The bridge rejects partial names, CLI sessions and unknown entrypoints. Legacy mode still supports CLI sessions.

`claude_bridge_status` reports the destination policy and eligible session count. Outside hardened mode it also reports the excluded non-Desktop count. Send receipts include the destination's `entrypoint`, `cwd` and `sessionId`. The bridge checks the exact resolved destination at dispatch. Reconnect the MCP client after upgrading if the old tool schema is still loaded.

Use `list_claude_sessions({expectedCwd})` to inspect native task titles, IDs and account-matched session metadata. The bridge checks the Claude Code session ID, native task ID, canonical directory, archive state, optional bridge ID and live process identity again at dispatch. Missing, stale, ambiguous or unreadable metadata blocks the send. A matched row also reports the task's permission mode and Claude parity class. `bypassPermissions` maps to `bypass`. `default`, `acceptEdits`, `auto` and `dontAsk` map to `prompting`. `plan` and unknown modes have no class.

A `held` receipt confirms that the recipient has withheld a work message. Inspect the exact task before assuming an approval button exists. A preflight failure with `sent: false` and no message ID means the work message was withheld.

The bridge serializes writes to a Claude peer. A verified Desktop session can receive a distinct follow-up before its first reply when a matching delivery control or transcript entry proves receipt. Each reply stays tied to its own message ID, even when replies arrive out of order. Claude can change its working directory while processing a request. A transcript record in a subdirectory only confirms delivery when it belongs to the original project and session and matches the locally verified peer, message text and destination. Keep targeting the original Desktop project. A `delivered` receipt can still have `pending: true` until the reply arrives. A peer without verified transcript routing still allows only one outstanding message. Changing the wait time cannot release a held or uncertain delivery. An explicit hold also blocks the resumed queue past the ordinary reply timeout. For a named Fleet session, the same sender can check a late acknowledgement by inspecting the session, reading the original receipt or sending a distinct follow-up. Use `read_claude_delivery` with the original message ID to observe `held`, `expired`, `refused` or a late reply. Direct Desktop sends reserve an ID before writing. A second process on the same host checks that reservation even if the destination opens or closes. The record contains routing metadata and a digest of the message. After reconnecting, the original sender can inspect the stored status and any correlated transcript reply. A transport error after writing began leaves the outcome uncertain.

Both bridge status tools report the loaded source fingerprint and process identity. Supervised workers read immutable snapshots while the supervisor observes updates in the configured installation. An update waits for safe idle before activation; inspect `autoReload` for pending work or a failed candidate. Direct-entry workers retain the stale-source guard and require reconnect after source changes. Desktop-routing configuration changes still block new sends until the correct configuration is loaded, while Claude inbox/receipt reads remain available.

Claude's [inbound permission controls](https://code.claude.com/docs/en/cross-session-messaging#control-inbound-messages) remain authoritative, and their default rule is symmetric: when no `crossSessionInbound` value applies, a message is delivered only when the sender's attested class matches the recipient's. A recipient that bypasses permission prompts holds every sender that does not attest `bypass`; a recipient that prompts (default, `acceptEdits`, `auto`, `dontAsk`) holds every sender that attests `bypass`. The bridge attests the sender's true class from the verified Codex turn and never adjusts it to suit a recipient. Claude Desktop does not declare the `peer_inbound_approval` dialog kind to Claude Code, so a message held by a Desktop-hosted session has no approval button there; Claude Code keeps it until `dialogExpiry` (five minutes by default) and then reports it as expired. A `held` receipt in Desktop mode therefore means the two tasks run in different permission classes, not that the sender was misread. Report that to the user: only they can run the recipient task in the matching class or set `crossSessionInbound` to `accept` in that session's own settings. Because that outcome is predictable, `send_to_claude_session` first reads the recipient session's effective `crossSessionInbound` from the same files Claude Desktop loads (managed settings, then the user's `~/.claude/settings.json`, with the recipient project's `.claude/settings.json` and `settings.local.json` able only to tighten it) and refuses at preflight with `CLAUDE_RECIPIENT_INBOUND_POLICY` when that value is `refuse` or `hold`, since nothing could reach Claude or be approved. An explicit `accept` sends without a class check, because Claude delivers regardless of class. Otherwise the parity default applies: the recipient task's permission mode from Claude Desktop metadata is compared with the verified sender class and a mismatch is refused with `CLAUDE_RECIPIENT_CLASS_MISMATCH`, naming both classes and the user-only remedies on either side; both checks repeat immediately before writing. A task whose mode is unknown is sent as before and Claude decides. Flags passed at launch such as `--settings` are invisible to the bridge, so put the value in a settings file. `list_claude_sessions` shows an explicit inbound value with its source, and receipts carry `senderApprovalPolicy`, `recipientPermissionMode`, `recipientPermissionClass`, and `recipientInboundPolicy`; a held receipt repeats both classes. Do not change `CLAUDE_BRIDGE_PERMISSION_MODE`, fabricate a sender class, or edit recipient settings on the user's behalf. Legacy CLI configuration must truthfully represent every session using that MCP entry; Desktop sends derive their class from the verified calling turn. If the Desktop UI does not expose the pending approval, keep the original receipt rather than creating a CLI session.

### Queued delivery to a dormant session

When `send_to_claude_session` uses `target: "auto"` with the exact `expectedTaskId` of a verified dormant task, an effective `crossSessionInbound` of `accept` allows queued delivery if the queue is enabled. The bridge verifies the sending turn and returns `status: "queued"` with `sent: false`. Nothing opens or wakes the task. If queueing is unavailable, a fresh pinned request returns `CLAUDE_SESSION_NOT_READY` and never starts a replacement.

The `codex-bridge` process inside that session delivers the message when the session next starts. It proves its identity through its own process ancestry, so no outside process acts for it. Before writing it checks the task, account, directory and the `accept` setting again. A task in another directory or a setting other than `accept` ends the entry as `refused`, and nothing is redirected. The frame carries no `from-mode`, because the sending turn has ended, and it tells the recipient that the text comes from another agent, may be stale, and how to answer with `send_to_codex_thread`.

Delivery can start a turn in that session as soon as it opens, without anyone reading the message first. That is the accepted cost of this mode. Set `CLAUDE_BRIDGE_QUEUED_DELIVERY=0` to turn it off for both the queueing and the delivering side. Hardened deployments do not use queued delivery. With a project policy it works when the policy authorizes both the sender and the recipient directory; both are checked again when the message is queued, immediately before it is written, and when its receipt is read. A grant revoked while a message waits ends that message as `refused` with `CLAUDE_QUEUE_SCOPE_REVOKED`.

Pass the original `queueId` as `msgId` to `read_claude_delivery`. It reports queue state, write status, recipient control responses such as `held`, `refused`, `denied`, `expired` and `dropped`, and correlated replies. An interrupted write becomes `unknown` and is never replayed automatically. Entries for one session go out one at a time, waiting for a reply to the previous one for up to 30 minutes. Both accounts must still match. A session with no working `codex-bridge` never drains, and queued messages expire after 7 days. Limits are 256 KiB per message, 8 waiting entries per session and 64 overall. The private store at `~/.claude/bridge-delivery-queue` removes message bodies after dispatch or expiry.

Claude Desktop disables the CLI-native `SendMessage` tool. For Desktop targets, the bridge requests an ordinary answer in the destination conversation and reads only a completed assistant turn descended from the transcript entry that records the injected message. Unrelated human prompts and sidechains are excluded. Late answers remain available through the inbox while the bridge process is running. This does not change Desktop tool permissions or the receiver's inbound policy. Claude Code records the injected message in one of two shapes: an idle recipient starts a new turn with a user entry whose uuid is the message id, while a busy recipient absorbs the message into its running turn as a `queued_command` attachment whose `source_uuid` (Claude Code 2.1.260 and later) or `origin.msg_id` (earlier builds such as 2.1.229 and 2.1.237, where `source_uuid` is unrelated) is the message id, and that turn's closing text is the reply. Both shapes are recognised; before 1.13.7 only the idle one was, so a reply to an absorbed message was visible in the app yet reported as `reply_timeout` with the message still pending. A reply taken from an absorbed turn is that turn's closing text, which may not address the message, so the receipt marks it `replyAbsorbed: true`, the tool result says so, and the text forwarded to Codex carries the same note.

In Desktop-only mode, the sender is resolved separately for every MCP call. Codex supplies `x-codex-turn-metadata` with the calling task and turn IDs; the bridge matches them to one active, local Codex Desktop rollout and reads its effective permission profile and approval settings. The diagnostic `sandbox_mode` label is never used to authorize a send. Missing or invalid host review flags, a completed or superseded turn, or an unsupported permission profile blocks sending before any message bytes are written. Status distinguishes enabled, disabled, missing, and invalid review flags. Do not supply fabricated MCP metadata or use another process to make a blocked send succeed. The only exception is the queued delivery below, which the owner approved: it claims no sender class and needs the recipient's explicit `accept`.

Desktop sender verification accepts the exact local originators `Codex Desktop` and `codex_work_desktop`, with source `vscode`. This does not include `codex_work_web`, CLI callers, subagents, or the separate VS Code extension registration. The task ID, active turn, and unchanged canonical workspace must still match. Changing a chat's folder does not bypass the existing workspace identity check.

The class answers the question Claude's parity gate asks: does the sender bypass permission checks? Claude puts only `bypassPermissions` in that class and counts `dontAsk` (deny without asking) and `auto` (a classifier approves) as prompting. Two Codex permission shapes are supported:

- **Full access**: an explicitly disabled permission profile with a matching `danger-full-access` sandbox and a `user` approval reviewer. With `approval_policy: never` it maps to `bypass`; with `on-request`, `on-failure`, or `untrusted` it maps to `prompting`.
- **Codex-managed sandbox**: a `managed` permission profile whose file system is `restricted`, with a matching `read-only` or `workspace-write` sandbox and a `user` or `auto_review` reviewer. It always maps to `prompting`, whatever its approval policy (`never`, `on-request`, `on-failure`, `untrusted`, or `granular`): a sandbox that never asks is the `dontAsk` case and escalations decided by the `auto_review` subagent are the `auto` case, so nothing inside the sandbox bypasses the checks. Codex Desktop's **Ask for approval** and **Approve for me** run this way; only **Full access** can attest `bypass`. A granular policy is reported as `granular(<allowed categories>)`, for example `granular(mcp_elicitations,request_permissions,rules,sandbox_approval,skill_approval)`.

A managed profile still gets no class, and fails closed, when its file system is unrestricted; when any entry grants write access to the file-system root, to a literal root path, to a glob, or to a special path other than the project roots and temporary directories; or when its entries, network setting, legacy sandbox, reviewer, or approval policy have a shape the bridge does not recognise. Read and deny entries naming an unrecognised special path are ignored, as Codex ignores them. So is every other profile, including an external sandbox. A sandboxed sender attests `prompting`, so a Claude Desktop task in `bypassPermissions` refuses it at preflight with `CLAUDE_RECIPIENT_CLASS_MISMATCH`; run that task in a prompting mode, give the Codex task Full access with `approval_policy: never`, or set `crossSessionInbound` to `accept` in the recipient's own settings. `claude_bridge_status` reports the sender's permission profile and approval reviewer next to its approval policy.

Codex's two host review flags never change the class: `node_repl_auto_review_required` is a per-model catalog attribute that Codex Desktop derives from `autoReview.requiredOnModels`, describing automated review of Node REPL code, and `auto_review_enabled` names an automated Guardian reviewer; neither adds a human prompt. The live `gpt-6-astra` task carried `node_repl_auto_review_required: true` together with `approvals_reviewer: user` and `auto_review_enabled: false`, and its messages are delivered to a bypassing Claude Desktop task. `auto_review_enabled: true` alongside a user reviewer has not been observed; the class still follows the rules above there. Both flags must still be present as booleans and are reported in status and preserved in receipts as evidence. The receiver may still require approval for a prompting sender. The context, permission profile, approval reviewer, approval policy, and review flags are checked again before each connection attempt and immediately before writing, so queued messages cannot inherit another turn's permissions.

`CLAUDE_BRIDGE_PERMISSION_MODE` remains a legacy CLI setting and is ignored for Desktop sends. A manually bound relay task is not proof of the sender's identity. Correlated Desktop replies retain the original sending task ID even if the relay binding later changes.

`npm run check:claude` without `CLAUDE_TARGET` checks discovery only. A standalone diagnostic has no host-supplied calling-turn identity and therefore cannot send in Desktop-only mode. Run the MCP tools in the existing Codex Desktop task for a real Desktop test. In legacy mode, a diagnostic with a target requires `reply_received`; a socket write, a held message, or a timeout fails the roundtrip check.

### How each side sees the other

- **Claude sees Codex:** `claude-bridge` registers a peer under `~/.claude/sessions/`. CLI sessions can use their permitted peer messaging tools to reply; Desktop replies use the correlated transcript path described above. The default name is `codex-<pid>`; `bind_codex_thread` renames it to `codex-<first 8 chars of threadId>`.
- **Codex sees Claude:** `list_claude_sessions` reads that same registry, and `read_claude_transcript` shows what a Claude session is working on.
- **Visible in chat:** messages accepted by Claude appear in the target conversation. Correlated Desktop replies return to their verified sending task; legacy replies use the bound Codex task. A `held` receipt means the receiver has not released the message to Claude yet.

### Peer protocol

Claude Code advertises local inboxes in `~/.claude/sessions/<pid>.json`. The bridge uses a Unix socket on macOS/Linux and `\\.\pipe\LOCAL\cc-msg-<32 hex characters>` on Windows. Frames are **NDJSON**, one message per line. A Windows connection starts with an authentication line using the destination's peer key; it never uses the separate child-process token:

```json
{"type":"auth","token":"<destination peer token>"}
```

The message carries an explicit UUID for transcript correlation:

```json
{"msgV":1,"msg_id":"<uuid>","uuid":"<uuid>","type":"user","message":{"role":"user",
 "content":"<cross-session-message from=\"uds:/tmp/cc-socks/<pid>.sock\">\n...\n</cross-session-message>"},
 "priority":"next","from":"uds:/tmp/cc-socks/<pid>.sock"}
```

Peer key names are `<pid>.<sha256(canonical socket)>.key`. Windows pipe names are normalized for hashing, and reply addresses are percent-encoded on the wire. Authentication and control frames are not user replies. `peer_message_status` receipts are matched to the original message ID and destination. A successful socket write alone is not a delivery acknowledgement.

See [Claude Code cross-session messaging](https://code.claude.com/docs/en/cross-session-messaging) for authentication and inbound-policy behavior. Wire compatibility was checked against installed Claude Code 2.1.260; peer internals can change between releases.

### Ping-pong guard

The relay has two hard limits in `src/claude-bridge.mjs`: at most **one forwarding attempt every 5s** and **50 per bridge run**. Replies arriving together are queued in order rather than discarded. Rebinding cannot reset the limit. Every queued reply keeps its original destination task and an inspectable forwarding status: `queued`, `sending`, `forwarded`, `failed`, `unknown`, or `blocked`. Read `read_claude_delivery` for a specific request or `read_claude_inbox` for late replies; status includes queue totals. A confirmed relay acknowledgement marks `forwarded`, while visibility in the Desktop conversation requires a separate UI check.

Uncertain delivery is never retried automatically or routed through another backend. Replies blocked by the session limit remain readable with an explicit reason. Source updates defer worker replacement while deliveries or replies remain pending. The supervisor preserves the worker responsible for accepted prompts until it is safe to switch. A direct-entry worker instead blocks new prompts until reconnect after source changes. A manual restart still loses in-memory state: inspect pending messages before restarting; a new process does not prove that an old request failed. Two agents left talking to each other unattended still come to a stop.

## Tools — `codex-native-relay` (launched by Codex Desktop, macOS)

| Tool | What it does | Hints |
|---|---|---|
| `native_relay_status` | Reports the local socket the companion listens on, the executor thread it dispatches through, and the dispatch method in force. | read-only |

The companion carries no work of its own. Its job is the socket and the dispatch; everything a human asks for still goes through the two bridges above.

## Tools — `antigravity-bridge` and `agent-bridge`

`antigravity-bridge` runs inside Codex and Claude to inspect, create, and send authorized handoffs to Antigravity Desktop (through its app-launched native sidecar) or to bridge-owned headless Antigravity CLI streaming sessions in the same project. `agent-bridge` runs inside Antigravity Desktop and Antigravity CLI to discover, create, message, and read Codex Desktop tasks and connected Claude Desktop Code sessions in the same project.

| Server | Tool | What it does | Hints |
|---|---|---|---|
| `antigravity-bridge` | `antigravity_bridge_status` | Checks sidecar connectivity and supported routes (`includeSummary: true` adds project conversation counts or a structured summary diagnostic). | read-only |
| `antigravity-bridge` | `create_antigravity_conversation` | Creates a new Antigravity Desktop conversation in the sender's project and sends the initial prompt (`model`, `title`, and `waitSec` optional). | destructive |
| `antigravity-bridge` | `list_antigravity_conversations` | Lists Desktop conversations and owned CLI sessions in the sender's project (`surface`, `searchTerm`, `idleOnly`, `limit`). | read-only |
| `antigravity-bridge` | `read_antigravity_conversation` | Reads status and bounded recent public messages of an exact Desktop conversation or owned CLI session. | read-only |
| `antigravity-bridge` | `send_to_antigravity_conversation` | Sends one authorized handoff to an existing Desktop conversation or an owned CLI session. A running Desktop turn sets `deliveredWhileBusy: true`. The CLI processes follow-ups in order in the original session. Omit `conversationId` to prefer one idle match, then one running match. `title` applies only to Desktop. `waitSec` controls observation. Use `create_antigravity_conversation` to choose a model. | destructive |
| `antigravity-bridge` | `start_antigravity_cli_session` | Starts a bridge-owned headless CLI streaming session, or resumes an exited CLI session previously started by the same sender in the same project (`conversationId`, `model`, `effort`, and `waitSec` optional). At most four CLI sessions may be open in one bridge (`ANTIGRAVITY_SESSION_CAPACITY`). Resuming requires the session's exact original directory; a sibling worktree of the same repository is refused. | destructive |
| `antigravity-bridge` | `read_antigravity_delivery` | Reads an owned delivery receipt and observes correlated native Desktop replies (`waitSec` optional). | read-only |
| `antigravity-bridge` | `list_antigravity_deliveries` | Lists recent owned inbound delivery receipts across Desktop and CLI (`surface`, `status`, `limit`). | read-only |
| `antigravity-bridge` | `close_antigravity_cli_session` | Closes an idle CLI session owned by the caller. | destructive |
| `agent-bridge` | `agent_bridge_status` | Verifies the calling Antigravity Desktop conversation or CLI session and outbound capabilities (`checkReadiness: true` probes live Codex and Claude readiness). | read-only |
| `agent-bridge` | `list_agent_tasks` | Lists Codex Desktop tasks and Claude Desktop sessions in the caller's project (`target`, `searchTerm`, `status`, `limit`). | read-only |
| `agent-bridge` | `create_agent_task` | Creates a new Codex Desktop task in the caller's project and sends the initial prompt (`target` defaults to `codex`; `name`, `prepareProject`, and `waitSec` optional). A Claude target is refused; use `send_to_agent_task` for a session that is already open. | destructive |
| `agent-bridge` | `send_to_agent_task` | Sends an authorized handoff to an existing Codex task or connected Claude Desktop session (`conversationId` may be omitted only when a single `ready: true` task matches; supports `waitSec`). | destructive |
| `agent-bridge` | `read_agent_delivery` | Reads an owned outbound delivery receipt and correlated Codex rollout or Claude transcript reply (`waitSec` optional). | read-only |
| `agent-bridge` | `list_agent_deliveries` | Lists recent owned outbound delivery receipts in the caller's project (`target`, `status`, `limit`). | read-only |
| `agent-bridge` | `read_agent_task` | Reads an exact Codex task or Claude session state and bounded recent messages or turn output. | read-only |
| `agent-bridge` | `plan_work` | Splits a job across the Claude, Codex and Antigravity accounts this conversation can use, by task kind, difficulty, quota and file overlap. It sends nothing. See [Split work across agents](#split-work-across-agents). | read-only |

### Concurrent deliveries

Use one `requestId` per message. When a receipt is still being written, the bridge briefly retries the read. A second sender can reuse a verified receipt for the same request. A partial record that disappears or remains unreadable produces `ANTIGRAVITY_RECEIPT_INVALID` with `retrySafe: false`. Check the original ID with `read_antigravity_delivery` for a message to Antigravity or `read_agent_delivery` for a message from Antigravity. An `unknown` state can mean the original process still has the message. Keep the original ID and wait for a confirmed outcome.

### Git worktrees and prompt limits

Both `antigravity-bridge` and `agent-bridge` match registered Git worktrees of the same repository (main checkout to worktree, worktree to main checkout, and sibling worktrees) while keeping plain non-git directories matched to themselves:

- **Inbound (`antigravity-bridge`):** `list_antigravity_conversations` and `antigravity_bridge_status` (`includeSummary: true`) include conversations across every registered checkout of the sender's repository, each row with its own `cwd`, omitting unverifiable directories without failing the list. `create_antigravity_conversation`, `send_to_antigravity_conversation`, and `start_antigravity_cli_session` dispatch to the canonical `cwd` requested by the caller; Desktop create and send pass the captured checkout scope to the sidecar for a pre-dispatch recheck, and CLI start and send recheck it immediately before sending the prompt. When `conversationId` is omitted on `send_to_antigravity_conversation`, automatic selection prefers idle conversations in the exact `args.cwd` and falls back to a single running conversation on the selected surface there. The sidecar serializes native writes per conversation. The CLI serializes complete turns and rechecks ownership and delivery state before each queued send. A failed or uncertain predecessor stops its queued follow-ups. Read the original receipts before sending more work.
- **Outbound (`agent-bridge`):** `list_agent_tasks`, `read_agent_task`, `send_to_agent_task`, `read_agent_delivery`, and `list_agent_deliveries` reach exact Codex Desktop tasks (keeping the saved local Codex project ID check) and Claude Desktop sessions in registered checkouts of the sender's repository. They return and store the recipient's real directory, use it for reply observation and transcript recovery, and recheck the scope immediately before dispatch. When `conversationId` is omitted on `send_to_agent_task`, automatic selection prefers a single ready task in the sender's exact directory. With no idle match, one compatible running task there can receive the handoff. Multiple eligible candidates require a specific destination. `create_agent_task` keeps creating in the sender's exact directory.
- **Scope and ownership boundaries:** both sender and destination directories must satisfy the configured root policy. Unrelated repositories, nested separate repositories, non-root subdirectories, unregistered or tampered worktrees, and mid-flight scope changes are refused before dispatch (`deliveryState: "not_sent"`, with code `ANTIGRAVITY_PROJECT_SCOPE_INVALID` for inbound scope refusals). Sharing a repository never lets another sender read a delivery receipt or control a CLI session.
- **Prompt limits:** `create_antigravity_conversation` advertises a 30,000-character maximum on `prompt`. `send_to_antigravity_conversation` keeps the 65,536-character schema limit for CLI sessions and notes the 30,000-character Desktop limit (including the bridge handoff header), enforced before dispatch. Outbound `create_agent_task` and `send_to_agent_task` accept up to 30,000 characters and 65,536 UTF-8 bytes on `prompt` (multi-byte UTF-8 text can hit the 65,536-byte cap before 30,000 characters). Fleet `send_to_fleet_session` enforces 30,000 characters including the fleet handoff header (and 65,536 UTF-8 bytes) at the sender before dispatch.

### Listing result shape and partial availability

`list_antigravity_conversations`, `list_antigravity_deliveries`, and `list_agent_tasks` share one result contract so an empty project is never confused with an unreachable sidecar or unavailable provider:

- **All requested sources succeeded:** returns a JSON array of matching rows (`[]` means every requested source was checked and had no matching entries).
- **Some sources succeeded and at least one failed** (for example `surface: "all"` when the Desktop sidecar is unreachable, or `target: "all"` when one provider is signed out or has no matching saved local Codex project): returns `{ "partial": true, "items": [...], "unavailable": [{ "source": "desktop" | "cli" | "codex" | "claude", "code": "...", "reason": "..." }] }`.
- **Every requested source failed:** returns a tool error (`isError: true`) with structured bridge diagnostics naming every failed source. One exception: `list_antigravity_deliveries` with `surface: "desktop"` returns the receipts stored on disk as a partial result when the sidecar is unreachable. Their status may be out of date.

When the listing for the target is partial, `send_to_agent_task` without `conversationId` refuses with `ANTIGRAVITY_RECIPIENT_UNVERIFIED` (`not_sent`) and asks for an exact `conversationId`. Sending to a Claude task only requires a verified Claude account (even when Codex is signed out); if no Claude account is verified, `agent_bridge_status` reports `readiness.claude` with `available: false`, `code`, and `reason`.

### Readiness, activity state, and sidecar parent checks

For outbound targets, `row.state` is `"idle"`, `"running"`, `"waiting"`, `"unknown"`, or `"dormant"`. A Claude session whose activity is missing or unrecognized reports `state: "unknown"` and `ready: false`. Only confirmed `"idle"` tasks with compatible permissions set `ready: true`, match `status: "ready"` and count toward `readiness.<provider>.ready`. The running fallback keeps `ready: false`. Targets waiting for approval or input stay readable and ineligible for new work. `status: "idle"` matches `row.state === "idle"`, and `status: "busy"` matches `row.state === "running"` or `"waiting"`.

The app-launched Antigravity sidecar checks its parent `language_server` process identity before handling requests and on a 5-second timer. A confirmed parent exit or PID reuse closes the sidecar with exit status `0`. An empty ancestry read while the parent PID is still alive (or any transient process-inspection timeout or helper error) refuses the active request with `deliveryState: "not_sent"`, keeps the sidecar listening, and resets the failure count on the next verified check; reaching six consecutive inspection failures exits with status `1`. Before it exits, the sidecar answers requests it has already received, for at most one second. Managed sidecar definitions use `restart_policy: "always"` (migrating legacy `"on-failure"` entries while preserving explicit custom values such as `"never"`) so the host always restarts the sidecar if it stops unexpectedly. On Windows, `serveAntigravityDesktop` retries transient `EADDRINUSE` named-pipe binds briefly while a replaced sidecar releases the pipe.

## macOS notes

### Watch a thread in the Codex desktop app

The Codex desktop app on macOS is `/Applications/ChatGPT.app` and registers the `codex://` URL scheme. The bridge uses `codex://threads/<threadId>` to open the exact thread:

```
open_codex_thread { threadId: "01a0…", background: true }
send_to_codex_thread { threadId: "01a0…", prompt: "…", openInApp: true }
```

This is how a human watches Codex work in real time instead of reading the rollout at `~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl` after the fact.

### Codex Desktop native relay

Returning a Claude response requires delivery into a Codex task: the verified sender in Desktop-only mode, or the bound task in legacy mode. Codex takes a per-thread writer lock when the app loads a thread and holds it for as long as the thread is open, so the external app-server path, which has to `thread/resume` before it can send, is refused:

```
thread <id> already has an active writer
```

Closing the thread first is not a fix. It is the opposite of the point: Codex Desktop is meant to stay the permanent owner of the thread and the surface the human is looking at.

The native relay removes the second writer rather than fighting it. A companion MCP process, **launched by Codex Desktop's own app-server**, already sits inside the app's context, so it can ask that app-server to deliver the message. Nothing attaches, nothing resumes, no second app-server starts, and the lock never changes hands:

```
Claude
  → claude-bridge
  → Windows named pipe / macOS ~/.codex/native-relay.sock (unix socket, mode 0600)
  → codex-native-relay                  (launched by Codex Desktop's app-server)
  → codex_app.send_message_to_thread    (over that same connection)
  → the thread already open in Codex Desktop
```

**The executor thread.** `codex_app.send_message_to_thread` runs against an executor thread, and that thread is not the destination — it is validated, so a synthetic UUID is rejected with `NATIVE_DISPATCH_FAILED`. A dedicated relay thread keeps that requirement away from the thread you are watching. It is created once by `scripts/install-native-relay.mjs` and recorded in `~/.codex/native-relay.json`:

```json
{ "relayThreadId": "<uuid>" }
```

Resolution order is `CODEX_RELAY_ID` → that file → an error naming both. Never a guess: an invented executor fails inside Codex with a message that says nothing about the configuration that actually caused it. The recorded thread works as an executor even if it has never been opened in the app.

**Desktop-only delivery.** With Desktop tasks enabled, both `send_to_codex_thread` and correlated Claude replies use the native relay. Desktop keeps its writer lock throughout delivery. If the relay is unavailable, the bridge reports that failure and does not start or use an external app-server.

**Legacy reply delivery.** When Desktop tasks are explicitly disabled, `claude-bridge` can choose between native and external app-server delivery. The native path requires:

| Condition | Otherwise |
|---|---|
| Windows or macOS, companion endpoint exists | the app-server path (`CODEX_BRIDGE_NATIVE_RELAY=1` forces the attempt anyway) |
| `CODEX_BRIDGE_NATIVE_RELAY` is not `0` | switched off by hand |
| the Windows named pipe or macOS unix socket exists | the companion is not installed, or Codex Desktop is not running |

Only legacy reply delivery falls back to the app-server path when a companion cannot be reached before sending. Once a request has been written, a refusal, timeout, or lost acknowledgement does not trigger another delivery: the first attempt may already have succeeded. Invalid or oversized messages are also refused rather than passed to another backend.

The companion uses `CODEX_APP_TOOLS_PIPE_PATH` when inherited. Desktop builds that supply it only to their bundled `codex_app` MCP are also supported: the companion reads the exact `mcp_servers.codex_app.env` override from its launching app-server. It never picks a pipe from another session or saves a restart-specific address. The native connection remains separate from MCP stdio. If neither source provides a valid pipe, the relay stays unavailable; if a configured pipe is late during startup, it retries in the background. When several MCP instances start, status identifies a reachable shared companion instead of reporting that the relay is down.

> ⚠️ `codex_app.send_message_to_thread` and the native tools pipe are **Codex Desktop internals with no public documentation**, on the same footing as the Claude peer protocol above. That is why the relay is Windows/macOS, feature-detected, optional and fallback-safe. If Codex changes it, the two places to fix are `NATIVE_DISPATCH_METHOD` and `nativeDispatchParams()` in `src/native-relay.mjs`; `CODEX_NATIVE_RELAY_METHOD` overrides the method name without a release. The request the companion sends is:
>
> ```json
> {"jsonrpc":"2.0","id":1,"method":"tools/call",
>  "params":{"arguments":{"threadId":"<destination>","prompt":"..."},
>    "callId":"<unique call id>","namespace":"codex_app","threadId":"<relay thread>",
>    "tool":"send_message_to_thread","turnId":"<unique turn id>"}}
> ```

The native pipe uses a 4-byte UInt32LE payload length followed by UTF-8 JSON-RPC, and delivery requires `response.result.success === true`. `callId` and `turnId` are fresh for each dispatch. The local bridge-to-companion protocol remains NDJSON. Both transports preserve Unicode across arbitrary stream chunk boundaries. This wire format follows [Seb's measured prototype in issue #23](https://github.com/buidangminh23/codex-mcp-bridge/issues/23#issuecomment-5547163688).

**Security.** On macOS/Linux the relay socket is mode `0600` inside `~/.codex`; Windows uses the Claude-compatible local named-pipe namespace. Requests remain capped at 128 KiB; native and companion response frames are capped separately at 8 MiB. The companion validates its allowlisted operation shapes and account/project bindings, and refuses a message destination that is its own executor thread — otherwise a mistaken bind would deliver into the invisible relay thread and report success.

**Desktop observation limits.** Default `read_codex_thread` snapshots omit tool outputs and cap each included item at 2,000 characters. Internal receipt, scope, and observation reads request one turn with outputs omitted and a one-character item budget; authoritative assistant replies still come from the verified rollout. Formatted snapshot results above 8 MiB return `RESPONSE_TOO_LARGE`; reduce `limit` or inspect an exact `turnId`. Native frames above 8 MiB, rollout files above 16 MiB, and authoritative replies above 1 MiB remain explicit limits. When the `wait_threads` renderer reports that it failed to produce a result, observation switches to bounded `read_thread` snapshots for that wait, preserving the original deadline and all reply validation. It never resends the prompt. Other failures, including authorization and account errors, remain errors. Rollout validation diagnostics identify checks and record byte offsets without exposing message contents.

### Caveats

- Codex Desktop runs its own app-server. Its internal IPC endpoint is not an external app-server connection. The [native relay](#codex-desktop-native-relay), launched in Desktop's context, invokes Desktop's own tools to deliver into an existing task without resuming it through another server.
- **The writer-lock limitation applies to the legacy external app-server path.** A second writer receives `thread <id> already has an active writer`; an `idle` task can still be owned by Desktop. Native Desktop delivery supports tasks open in the app. Check `codex_bridge_status` in the actual sending task and migrate a legacy registration with `--desktop-tasks`; do not delete lock files, stop Desktop, or ask for manual copying merely because Desktop owns the task.
- **New Desktop tasks receive their saved project and title through Desktop's native creation tool.** Legacy bridge-created threads instead use the app-server's `thread/name/set` and an exact `codex://threads/<id>` link. Both paths preserve the requested workspace.
- A repo living on the NTFS partition of a dual-boot machine (`/Volumes/<label>/...`) is **read-only** under macOS. Keep a separate checkout on an APFS volume to run and edit it.
- `codex app-server daemon start` uses the `unix://` transport with a control socket at `~/.codex/app-server-control/app-server-control.sock`. The legacy external bridge uses `ws://` instead; Desktop-only delivery uses the native relay.

## Troubleshooting

**A turn fails with "model requires a newer version of Codex" after upgrading Desktop.** An app-server already listening at `CODEX_APP_SERVER_URL` keeps running its original executable. Resolving a newer `CODEX_EXE` does not replace that process. Check the listening process and its executable version, then restart that server with the current Codex binary when its active work has finished. An isolated server on another local port can verify the upgrade without interrupting shared work.

**`readyz` never returns 200 after restarting the app-server.** The log says `failed to initialize sqlite state runtime under ~/.codex`. Cause: an older app-server is still alive and holding the sqlite state of `~/.codex` — only **one** process may hold it. Hard kills (`pkill -9`) or repeated `launchctl kickstart -k` leave zombies that `pkill -f "app-server --listen ws://…"` misses, because the process name is the vendored binary path.

```bash
ps aux | grep "[a]pp-server --listen"
pkill -9 -f "codex-darwin-arm64/vendor.*app-server"
launchctl bootstrap gui/$UID ~/Library/LaunchAgents/com.codex-mcp-bridge.app-server.plist
```

**A turn runs a few steps then freezes, as if Codex paused itself.** The app-server **blocks on the client's reply** to each server request before continuing, so an unanswered method never surfaces as an error — the turn simply stops. Before 1.4.0 the bridge answered only 7 of 10 methods; the three that fell through to `default:` and got `-32601` were `item/permissions/requestApproval` (Codex asking to widen permissions — by far the most common), `mcpServer/elicitation/request` and `item/tool/call`. Verify with `npm test`. Get the authoritative method list from Codex itself rather than guessing:

```bash
codex app-server generate-json-schema --out /tmp/codex-schema
python3 -c "import json;[print(v['properties']['method'].get('const') or v['properties']['method'].get('enum')) for v in json.load(open('/tmp/codex-schema/ServerRequest.json'))['oneOf']]"
```

**The bridge disappears from Claude after sending into a busy thread.** Fixed in 1.6.0. A rejected `turn/start` — which is exactly what a thread locked by the desktop app produces — also rejected an internal promise nothing was awaiting. Node treats that as an unhandled rejection and, by default, exits the process, so the MCP server died while the tool handler was still formatting a tidy error message for a client that no longer had a server. Pinned by a test that runs the failure in a real child process and asserts it exits 0.

**The Codex app says a thread is "open in another application".** The app-server holds a writer lock while the thread is loaded. With `releaseAfterTurn: true`, the bridge unsubscribes after completion; unload can still wait for the server's idle delay or another subscriber. Open the thread after it unloads. Use `stop_codex_app_server` only when all work on that shared server may be stopped. A thread held by a different Codex window must be released there. To keep a thread open in Codex Desktop while Claude messages into it, use the [native relay](#codex-desktop-native-relay), which never takes a second writer lock.

**Desktop delivery fails on macOS while the relay reports itself installed.** The companion still creates its socket and `native_relay_status` still reports the native pipe, because Codex Desktop accepts the connection and only then closes it: it authenticates the connecting process's code-signing identity first, and a companion running under a Node build signed by anyone other than the vendor is refused. Every send then fails hard as `NATIVE_DELIVERY_UNCONFIRMED` rather than falling back, since the companion was reached. The app records the refusal as `dynamic_app_tools_peer_rejected reason=untrusted-code-signing-identity` (`~/Library/Logs/com.openai.codex/<date>/`; `missing-code-signing-identity` means the app did not spawn the process, or an unsigned process sits between them, as with the Rust supervisor in 2.16.0 and 3.0.0). Re-run `scripts/install-native-relay.mjs` and check its `relay runtime:` line — it must not say `process.execPath` when Codex Desktop is installed. Point `CODEX_NATIVE_RELAY_NODE` at the runtime inside the app bundle if discovery misses it, and restart Codex Desktop so it relaunches the companion.

**`claude_bridge_status` says the delivery backend is `app-server` on Windows or macOS with the relay installed.** The `delivery:` line carries the reason: *"no companion socket at …"* means Codex Desktop has not launched the companion, so restart the app after `install-native-relay.mjs` and check `codex mcp get codex-native-relay`; *"disabled by CODEX_BRIDGE_NATIVE_RELAY=0"* means it was switched off in the MCP server's `env`; *"unavailable on Linux"* means the native relay is not supported there. A relay that is reachable but has no executor thread fails at send time instead, with `RELAY_THREAD_UNCONFIGURED` naming both `CODEX_RELAY_ID` and the file to bootstrap.

**A thread opens against the wrong directory.** Check that the caller supplies the intended local path. A first Desktop send with automatic preparation can create a missing absolute local directory in the verified sender's project. To use a checkout that already exists on this machine, supply its exact writable local path. When resolving an existing checkout, the bridge prints a `note: cwd remapped …` line if it rewrites the path.

**Resolving an existing checkout from another machine.** The workspace resolver checks an explicit `CODEX_BRIDGE_PATH_MAP` first. Otherwise it keeps an existing writable directory and then tries portable candidates for foreign drive letters, mount points or UNC shares. It reports the paths it tried if nothing usable exists. A missing absolute path requested for automatic Desktop preparation goes through the local project checks directly.

A path counts as coming from elsewhere when it names a drive letter (`D:\project`), a UNC share (`\\server\share\project`), or an attached volume (`/Volumes/<label>/project`, `/mnt/<label>/project`, `/media/<user>/<label>/project`). No particular letter, share, or label is blessed, so any dual-boot or external-disk layout works without configuration. The bridge then looks for that project under `$HOME`, then under **its own parent directory** — a bridge checked out at `~/code/codex-mcp-bridge` makes `~/code` the obvious place to find a sibling project. Override the list with `CODEX_BRIDGE_WORKSPACE_ROOTS`, provide deterministic source/target pairs with `CODEX_BRIDGE_PATH_MAP='{"L:\\project":"C:\\project"}'`, or set `CODEX_BRIDGE_REMAP=0` to switch heuristic rewriting off entirely.

Desktop task mode assigns tasks to a verified saved local project through Desktop's native API. For a new local directory, [automatic preparation](#visible-tasks-in-the-correct-desktop-project) checks the exact path inside the sender's project before registering it. A separate app-server thread's `cwd` alone does not establish Desktop project membership.

**Connection errors or a silent stall on the first call after rebooting.** The app-server does not survive a restart, so the first call after boot has to bring it back. Since 1.5.0 `connect()` retries once for boot-time transients, `onclose` only tears down its own socket (a late close from the previous one used to wipe the freshly established connection), and **a turn interrupted by a dropped connection ends immediately with status `disconnected`** instead of waiting out `timeoutSec` (240s by default). Verify with `npm test`. No LaunchAgent is needed for this — the bridge spawns an app-server on demand, and running a LaunchAgent alongside Codex Desktop only contends for the `~/.codex` state.

**Codex hangs when opening a new thread after adding an MCP server.** An MCP client waits on the `initialize` handshake, so a server that dies before answering looks like a *hang*, not an error. Paid for in practice here: `claude-bridge` called `execFileSync("ps", …)` while Codex spawns MCP servers with an **empty PATH** → `ENOENT` → death before the handshake → every `thread/start` timed out after 60s. Fix: call `/bin/ps` by absolute path inside a try/catch (`src/peer-protocol.mjs`). General lesson: **an MCP server must not depend on its parent's PATH** — test with `env -i PATH="" node <server>` before shipping.

## Environment variables

The bridge reads these from the environment its MCP client hands it — there is no `.env` file and no configuration to commit.

| Variable | Default | Meaning |
|---|---|---|
| `CODEX_APP_SERVER_URL` | `ws://127.0.0.1:8791` | Shared **loopback-only** app-server endpoint. Non-loopback endpoints are rejected because this bridge does not implement remote WebSocket authentication. |
| `CODEX_BIN` | auto-detected | Path to `codex` used for autostart. |
| `CODEX_BRIDGE_AUTOSTART` | `1` in app-server mode | `0` = never spawn an external app-server. Always off in Desktop mode, which does not need one. |
| `CODEX_BRIDGE_THREAD_POLICY` | `owned` in the direct server; installer writes `roots` for new v1.11.2 entries | What authorizes a thread: `owned` (created by this bridge, or listed in `CODEX_BRIDGE_ALLOWED_THREADS`) or `roots` (working inside `CODEX_BRIDGE_ALLOWED_ROOTS`). Existing config values are preserved on upgrade. |
| `CODEX_BRIDGE_ALLOWED_THREADS` | empty | Exact comma-separated thread IDs permitted for read/send/interrupt/open/list; `*` explicitly permits every thread ID. Under `roots`, the workspace check still runs. |
| `CODEX_BRIDGE_ALLOWED_ROOTS` | `*` in the v1.11.2 installer | Absolute project directories permitted for `cwd`, separated by `:` (`;` on Windows); `*` means every usable workspace. |
| `CODEX_BRIDGE_APPROVAL` | `deny` | How to answer approval requests from Codex. `approve` is ignored unless `CODEX_BRIDGE_AUTO_APPROVE_ACK=1` is also set. |
| `CODEX_BRIDGE_AUTO_APPROVE_ACK` | empty | Explicit acknowledgement required to enable automatic command/file approval; set to `1` only after reviewing the risk. |
| `CODEX_BRIDGE_APPROVAL_POLICY` | `on-request` | Policy applied to threads created by the bridge. It is no longer caller-controlled. |
| `CODEX_BRIDGE_SANDBOX` | `workspace-write` | Sandbox applied to threads created by the bridge: `read-only`, `workspace-write` or `danger-full-access`. |
| `CODEX_BRIDGE_REMAP` | `1` | `0` disables cwd remapping between a shared drive and a local checkout. |
| `CODEX_BRIDGE_PATH_MAP` | empty | Optional JSON object mapping absolute source paths to absolute target paths; use it when the same project has a known different path on another machine. |
| `CODEX_BRIDGE_WORKSPACE_ROOTS` | `$HOME` and the bridge's parent directory | Where to look for a project by name, most preferred first, separated by `:` (`;` on Windows). Setting it replaces the derived roots rather than adding to them. |
| `CODEX_BRIDGE_MODEL` | from `~/.codex/config.toml` | Default model for threads and turns the bridge creates, e.g. `gpt-5.6-luna`. |
| `CODEX_BRIDGE_EFFORT` | from `~/.codex/config.toml` | Default reasoning effort: `minimal` · `low` · `medium` · `high` · `xhigh` · `ultra`. |
| `CODEX_BRIDGE_OPEN_IN_APP` | `0` | Open delegated or sent threads through the `codex://threads/<id>` desktop link. |
| `CODEX_BRIDGE_RELEASE_AFTER_TURN` | `1` on Windows, `0` elsewhere | Unsubscribe the completed thread without stopping other work; defer Desktop opening until unload is confirmed. |
| `CODEX_BRIDGE_NATIVE_RELAY` | `auto` | Delivery backend for relayed Claude messages. `auto` uses the Codex Desktop native relay on Windows/macOS when its companion endpoint exists; `0` never does; `1` attempts it on any platform. |
| `CODEX_RELAY_ID` | from `~/.codex/native-relay.json` | Executor thread for `codex_app.send_message_to_thread`. Not the destination — see [Codex Desktop native relay](#codex-desktop-native-relay). |
| `CODEX_HOME` | `~/.codex` | Where `native-relay.json` lives; POSIX relay sockets also live here, while Windows uses a named pipe. |
| `CODEX_NATIVE_RELAY_SOCKET` | Windows named pipe or `$CODEX_HOME/native-relay.sock` on macOS | Override the companion endpoint on both halves of the relay. |
| `CODEX_BRIDGE_RELAY_WAKE` | on (macOS, Windows) | Set to `0` to stop the bridge from opening a Codex Desktop task in the background when the native relay is missing. |
| `CODEX_NATIVE_RELAY_METHOD` | `tools/call` | The undocumented Codex Desktop JSON-RPC method the companion dispatches through; override only for a verified protocol change. |
| `CODEX_NATIVE_RELAY_NAME` | `codex-native-relay` | The MCP server name `scripts/install-native-relay.mjs` registers with Codex. |
| `CODEX_NATIVE_RELAY_NODE` | the runtime Codex Desktop ships on macOS, otherwise `process.execPath` | Node runtime `scripts/install-native-relay.mjs` registers the companion under. Codex Desktop rejects a peer whose code-signing identity is not its own, so the companion has to run under a runtime the app trusts. |
| `CLAUDE_BRIDGE_PEER_NAME` | `codex-<pid>` | The name Claude shows for this bridge in its agent list. |
| `CLAUDE_BRIDGE_CWD` | the process cwd | The working directory the peer advertises. |
| `CLAUDE_DESKTOP_CONFIG` | auto-detected | Override the config path used by `install-claude-desktop.mjs`. |
| `CODEX_EXE` | auto-detected | Override the `codex` path used by the install scripts. |

**About model and effort:** the Codex desktop app **does not read** `model`/`model_reasoning_effort` from `~/.codex/config.toml` — it runs its own. A thread opened through the bridge can therefore be quietly weaker than the same work done in the app. Set `CODEX_BRIDGE_MODEL` and `CODEX_BRIDGE_EFFORT` in the MCP server's `env` so both paths match; `codex_bridge_status` prints what is in effect. Verify by reading Codex's own state rather than trusting that the override applied:

```bash
sqlite3 ~/.codex/state_5.sqlite "select model, reasoning_effort from threads order by updated_at desc limit 3;"
```

**About approvals:** Codex asks for command and patch approval unless `approval_policy` is `never`. The bridge denies those requests by default and logs each decision to stderr. Automatic approval is an explicit opt-in requiring both `CODEX_BRIDGE_APPROVAL=approve` and `CODEX_BRIDGE_AUTO_APPROVE_ACK=1`; keep the sandbox at `workspace-write` or `read-only`.

## Sharing the app-server with an interactive Codex session

Point the TUI at the same endpoint so the TUI thread and the bridge thread are literally the same thread:

```bash
codex --remote ws://127.0.0.1:8791
```

Run the app-server manually (independent of bridge autostart):

```bash
codex app-server --listen ws://127.0.0.1:8791
```

## Tests

```bash
npm test
```

Runs the whole suite with `node --test`. It needs no Codex install, no login and no quota: connection behaviour is exercised against a fake app-server (`test/helpers/fake-app-server.mjs`, a hand-rolled WebSocket with no extra dependency), and everything touching `~/.claude` or `~/.codex` runs against a throwaway `HOME`.

| File | Covers |
|---|---|
| `test/mcp-supervisor.test.mjs` | live reload of all three real MCP workers over unchanged client connections, immutable dependencies, rollback, pending deliveries, and no replay after crashes |
| `test/reload-control.test.mjs` | safe quiescence, retained receipts and account bindings, original task ownership, and forwarding limits |
| `test/native-relay-companion.test.mjs` | active socket handlers, startup races, listener handoff, and failed activation rollback |
| `test/tool-contract.test.mjs` | all three servers boot over stdio and every tool declares a title, a description, per-parameter descriptions and complete annotation hints |
| `test/server-requests.test.mjs` | all 10 app-server requests get a reply in the shape their schema declares — the regression test for "the turn pauses itself" |
| `test/reconnect.test.mjs` | reconnect after a dropped socket, no leaked pending requests or listeners, an interrupted turn ending promptly, a refused first handshake being retried |
| `test/app-server-lifecycle.test.mjs` | concurrent initialization, failed sends, per-thread serialization and unsubscribe, and reconciliation of turns after reconnect |
| `test/bridge-integration.test.mjs` | real MCP children against isolated app-servers: workspace authorization, loaded-thread pagination, diagnostic exit status, and concurrent handoffs |
| `test/turn.test.mjs` | the turn state machine: buffered notifications, terminal statuses, timeout, disconnect, retryable vs fatal errors, and that a failed `turn/start` cannot kill the process |
| `test/peer-protocol.test.mjs` | frame round-trips, the session registry, transcript scanning, and a live peer endpoint over a real unix socket |
| `test/platform.test.mjs` | binary resolution, the PATH handed to child processes, per-OS config paths and cwd remapping |
| `test/native-relay.test.mjs` | the Codex Desktop relay: executor thread resolution, feature detection, Windows named-pipe and POSIX socket round trips, backend selection and fallback, and the companion answering a real MCP client that plays Codex Desktop |
| `test/repo-hygiene.test.mjs` | no environment file or build output is ever tracked, versions do not drift, documentation stays in English |

GitHub Actions runs the suite on every push and pull request, across Node 22 and 24 on Linux, macOS and Windows (`.github/workflows/ci.yml`). Windows runners limit concurrent test files to two so immutable snapshot copies do not starve the bounded PowerShell process-identity checks. The Codex → Claude direction uses unix sockets on macOS/Linux and named pipes on Windows; the native relay has matching platform-specific coverage.

Two checks need a real Codex and are not part of `npm test`:

```bash
npm run check    # boots the bridge against a real app-server and lists threads
npm run smoke    # creates a thread, sends two turns, asserts Codex still remembers a codeword from the first
```

`npm run smoke` spends quota — run it when a change touches turn handling, not on every commit.

The Codex → Claude direction has its own live check:

```bash
npm run check:claude                                    # list the Claude sessions Codex can see
CLAUDE_TARGET=<sessionId> CLAUDE_EXPECTED_CWD=/absolute/project CLAUDE_WAIT=150 npm run check:claude   # deliver a message and wait for the answer
```

A reply coming back proves both directions work.
