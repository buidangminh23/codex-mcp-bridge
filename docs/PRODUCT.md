# codex-mcp-bridge: product principles

Read this before working in the repository. See also [DESIGN.md](DESIGN.md), [SECURITY.md](SECURITY.md) and [CONTRIBUTING.md](../CONTRIBUTING.md).

## Who it is for and what it does

- Connects Claude, Codex and Antigravity through MCP, so a user can send work between native Desktop conversations or to independent CLI background workers. (README)
- Supports Windows, macOS and Linux; native Desktop integration is Windows and macOS. (README)

## Main flows

- One command installs the package, applies client settings and verifies the background relay. Rerun it to update. (README)
- Claude to Codex and Codex to Claude handoffs between Desktop apps, sent from the user's project. (README)
- Background workers that run while Desktop apps are closed, for authorized projects. (README)
- Cross-machine sessions, an operator dashboard, `plan_work` to split a job, and a hosted ChatGPT connector. (README, REFERENCE.md)

## Deliberately not done

- It does not bypass Desktop approval prompts or an app's security checks.
- Desktop mode never starts or falls back to an external app-server. (REFERENCE.md)
- Setup does not open apps or chats, kill them, or dispatch a prompt to make a relay look ready. (CONTRIBUTING.md, docs/project-onboarding.md)
- A linked Git worktree is never added as a project. (docs/daily-handoffs.md)
- Usage telemetry is off unless the user enables it. (README)
- No Antigravity CLI outbound and no automatic forwarding of Antigravity App replies. (README, bridge server description)

## Invariants

- A new independent task gets a new conversation; unfinished work continues in its verified original conversation. A matching project or recent activity is not proof it is the same task.
- A target project is matched by its real path to exactly one saved local project.
- An uncertain delivery is checked by its original receipt and never silently resent or rerouted. (README, SECURITY.md)
- A saved configuration is not proof of a live connection; confirm a reply on each route used. (README)
- Accepted, held and refused are reported as what they are; do not report delivery or a reply that was not observed.
- Every release keeps the single-command upgrade path, preserves accounts and permissions, and exits with a failure for incomplete configuration. (CONTRIBUTING.md)
- The relay between Claude and Codex is meant to stay available.

## Finishing work

- After a fix or feature passes its checks, release it (version, changelog, CI, npm, GitHub Release) and verify the public artifacts. Then reply to the reporter with the version and how to update, and close the issue.
- Use `Refs #N` rather than `Fixes #N`, so an issue does not close before the release exists.
