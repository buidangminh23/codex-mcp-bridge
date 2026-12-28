# Daily Desktop handoffs

Install the messaging MCP entries first. Local Card Bridge Desktop is optional
and is needed only for automatic task-card startup and its settings UI. Neither
component uploads an entire local project. For initial installation see
[Windows setup](new-windows-setup.md) or [macOS setup](new-macos-setup.md); for grants see
[project onboarding](project-onboarding.md).

Workspace trust, project authorization and host tool permission are separate.
Inspect the actual caller and destination with the status/onboarding tools.
Seeing a tool in a list is not proof that it can send. Claude-to-Codex delivery
also requires the sender and recipient to belong to the same project, even
when two unrelated projects are both authorized.

## First send

Sign in to both Desktop apps on Windows or macOS. For new work the bridge can start an installed Desktop app. Codex needs a responding native relay and Claude needs an accessible Code window.
Start from the sending project's conversation. The recipient can be new.
Use the exact absolute local folder for the work. With `prepareProject: true`
(the default), the bridge can create missing folders inside the sender's
verified project and save trust for the exact destination. It respects
[existing permissions and refusals](project-onboarding.md#automatic-desktop-preparation).
Set `prepareProject: false` to skip folder creation, trust changes and automatic
project or session setup.

### Claude to Codex

Call `start_codex_thread` with `cwd`, `prompt` and a fresh `requestId` UUID
for independent work. Use `delegate_to_codex` with the same fields to wait
for a reply. If the project is absent from Codex Desktop, the bridge opens
the directory and waits for one exact local match in Desktop's project list
before sending. It never adds a linked Git worktree as a project. Continue
unfinished work with `send_to_codex_thread` and the original `threadId`.

### Codex to Claude

Call `send_to_claude_session` with `message` and `expectedCwd`. Choose the
target according to the work.

| Intent | Target | What happens |
| --- | --- | --- |
| Reach the project's open conversation, also for independent new work | `target: "auto"` without `expectedTaskId` | Use the only open Code session in that exact folder. Multiple matches require an explicit choice. If none is open, nothing is sent and the result is `CLAUDE_SESSION_NOT_READY`. |
| Continue a specific task | `target: "auto"` with `expectedTaskId` | Only the selected task is eligible, including for queued delivery. |

The bridge never creates a Claude conversation. Claude Desktop offers other
programs only one way to start one, which is to fill in its composer, and the
bridge does not use it. Open a Claude Code session in the project folder once
and keep it open. Messages then go straight to it. Each send has its own
receipt. Use `read_claude_delivery` with its `msgId` and keep the original
receipt when delivery is uncertain.

### Avoid duplicate sends

For a message to an existing Desktop task, generate one UUID in
`idempotencyKey` on the first call to `send_to_claude_session` or
`send_to_codex_thread`. Keep the same key, sender, destination, content and
options if the call is interrupted. A duplicate returns the original receipt.
Use a new key only for a distinct action, including an intentional repetition
of the same words. Changing the key to retry uncertain work can send it twice.

Without a key, identical sends from the same task normally share a receipt for
one hour. The guard works across MCP processes on one host. A waiting Claude
message keeps its queue ID when the session reopens. Read that ID with
`read_claude_delivery`. For a Codex task, use `wait_codex_reply` with the
original `deliveryId`. Creation and Fleet operations still use `requestId`.

If the Codex relay goes offline after a send, a retry can still report the
original receipt and its last verified status. `accepted` confirms the send
or task creation. It does not confirm a reply. `unconfirmed` means delivery
is still uncertain. Wait for the same relay to reconnect, then call
`wait_codex_reply` with that receipt. If the receipt is damaged or belongs
to another sender or account, inspect the original task before taking
further action. Do not submit a replacement.

If Claude disconnects, a matching retry can return the original receipt
without a reply. Use `read_claude_delivery` with the original ID. If the exact
destination is uncertain, the diagnostic reports `retrySafe: false`. A failed
attempt to reconnect does not establish that the first send failed.

For Antigravity and background workers, keep the original `requestId`.
After an ID conflict, inspect `read_antigravity_delivery` or
`read_worker_delivery` with that ID from the original account. A
`not_sent` result describes only the latest attempt. If `retrySafe` is
false, do not resubmit automatically or switch to a new ID.

## Continue an existing Claude task

Use `list_claude_sessions` to verify the account, directory, task title,
native task ID and session ID. Pin `expectedCwd` and `expectedTaskId` for
follow-ups. The bridge never creates a replacement for a pinned task.

If a saved Claude project's directory has moved, discovery reports a separate
`relocatedProjects` candidate when the old directory is missing and the workspace
resolver finds one writable replacement authorized by the shared project policy.
Revoked original paths, revoked targets, ambiguous replacements and existing old
directories do not qualify. Hardened deployments do not remap projects.

The candidate identifies a possible new folder. It cannot resume the old task
or authorize a live session. The new native task, account, process and actual
cwd must still match before delivery.
Discovery does not rewrite Claude metadata, create grants or clear revocations.

If the pinned task is dormant, `target: "auto"` with the exact `expectedTaskId`
can return `status: "queued"` and `sent: false` when the recipient's
`crossSessionInbound` is `accept` and queueing is enabled. Keep the `queueId`
and [check the queue](../REFERENCE.md#queued-delivery-to-a-dormant-session).
The message waits for the same task to open. Do not resend it.
On a fresh request, `CLAUDE_SESSION_NOT_READY` with `sent: false` means the
requested endpoint is unavailable and this attempt did not queue a message.
Check the original receipt before retrying. Retry only if the diagnostic
reports `retrySafe: true` and the same task is available again.
For `CLAUDE_SESSION_NOT_FOUND`, verify the exact identity again.

Peer messages include the bridge's advertised name through Claude's supported
`from-name` envelope field. Claude determines the native wording and verifies
the peer; the bridge does not set trusted-origin flags. Codex Desktop currently
uses its own fixed `Sent by ... from another chat` label and exposes no sender-name
override. Keep the actual `[From Claude ...]` or `[From Codex ...]` author header
in the message. A body header does not rename a native badge, and applications'
private data must not be patched to make that claim.

## Send, execute, receive

1. Send a narrow goal, necessary context, file scope and acceptance criteria.
   Reference longer local documents rather than copying entire conversations.
2. Reuse existing execution tasks. For a new sidebar task, preserve its parent
   session ID, task ID, title and local/worktree mode. Display its parent inside
   Claude before using `start_desktop_card`, then verify the resulting child.
3. Claude may report progress, request help and return results through the
   messaging MCP within the user's authorized collaboration. Acknowledgment is
   not task completion; check the actual result.
4. For a Claude-to-Codex creation/send timeout with a deliveryId, call `wait_codex_reply` with the same
   deliveryId. For Codex-to-Claude, retain the original msgId and inspect its
   receipt. An unconfirmed acknowledgement is not proof of delivery; observe
   the original receipt instead of resending an uncertain task.
   Confirmed native acceptance is retained across reconnects. A message injected
   into an active Codex turn can return that turn's final answer with
   `responseScope: same_turn_final`; it may cover other peer messages in that
   turn. The exact dispatch must occur after the saved watermark, and commentary
   alone is never a final reply. Receipt observation resolves that exact dispatch
   even after newer turns start; it does not substitute the latest turn's answer.
   For Antigravity Desktop, retain `requestId` and use
   `read_antigravity_delivery`. `accepted` confirms only native acceptance;
   `reply_received` requires an exact native message and execution with a public
   final reply. Unsupported transcript formats or ambiguous interleaving keep
   the delivery unconfirmed. Receipts without their original account binding
   cannot disclose recovered reply text. None of these states authorizes a resend.
5. An `interrupted` receipt ends observation only: task outcome is unknown and
   background work may continue. Inspect the existing task before a scoped
   follow-up; do not repeat card creation or file operations.

Use native session/event tools for child completion and bounded waits. Avoid
infinite watcher scripts or regular expressions that depend on JSON field
order. Native background notifications and image companions are correlated by
identity and ancestry, not their visible wording.

Local children share a working directory; assign disjoint file scopes.
Worktree children have separate checkout directories and branches within the
same repository. Switching branches alone does not move a directory. A native
Desktop `create_thread` dispatcher, including one in a worktree, uses its own
verified permissions; it does not inherit the parent's authority.

## Troubleshooting and cleanup

Report the actual failed layer: project grant, host approval, sender identity,
transport/authentication, or reply observation. Preserve real denials; do not
switch identities or routes to bypass them. A configured tool allow rule does
not guarantee every host will permit every call.

Messaging does not require selecting the destination in Claude. Task-card
startup requires the corresponding parent to be displayed. Background redraw
behavior depends on the client; Remote Control is not required.

If an old worker is stuck on an unrecognized pending transcript record, it may
defer hot reload. Save the original receipt and any verified historical reply
before reconnecting. An unknown ID after reconnecting is not evidence of
non-delivery. Verify recovery with one harmless message, not by resending work.

Updated workers can transfer a pending Claude transcript observation only when
the exact native message has already been observed. Held or unobserved deliveries
retain their original callback channel and continue to defer reload. Installing
new code cannot change the migration behavior of an already-running old worker.

Updater success verifies managed settings and the background relay separately
from Desktop connectivity. Check `codex_bridge_status`, `claude_bridge_status`
and `antigravity_bridge_status` in the existing clients. If a native companion
starts and then exits, retain its MCP host stderr and shutdown reason. A missing
relay pipe alone does not identify the cause; do not infer that an empty chat or
a dummy prompt is required to keep it alive.

Card revocation and communication revocation are independent. Archiving a
conversation does not guarantee worktree/branch removal. Check running work,
uncommitted files and unique commits before cleanup; preserve configuration,
receipts and recent validation evidence.

## Brief for a project coordinator

> Use the installed messaging bridge for this project's authorized GPT/Claude
> collaboration. Read this guide, verify the actual caller and target, and
> reuse the corresponding Claude parent. Send bounded tasks, retain message and
> card IDs, continue timed-out observations without resending, and verify the
> complete result before reporting completion. Use the optional card extension
> only when a separate child is needed. Respect the user's existing scope and
> normal host approvals; do not enable Remote Control.

This brief supplies a workflow, not new project or tool authorization.


After an uncertain Desktop creation, keep its `deliveryId` even when `threadId`
is still null. Continue with `wait_codex_reply`; do not create again to obtain the
ID. The updated companion retains late creation acknowledgements. If it reports
unsupported `get_creation_receipt`, reload both bridge workers after installing
the update; that compatibility check occurs before any new task is dispatched.

## Local human dashboards

Local human dashboards can use `src/antigravity-human.mjs`: `inspectHumanConversation({ conversationId, cwd })`, `sendHumanMessage({ requestId, conversationId, cwd, prompt })`, and `readHumanReceipt({ requestId, conversationId, cwd })`. The native app must have launched an updated sidecar advertising `humanDispatchVersion: 1`. Requests use an existing desktop conversation UUID, its canonical workspace and a stable request UUID. The sender is fixed to `human-web` / `minh-spark-company`; caller-supplied agent identities are rejected. Reusing a request ID never resends it, and changed request contents are refused. Poll the receipt after an uncertain outcome. Native acceptance does not prove a reply or completion. This channel does not answer permission prompts or create conversations.
