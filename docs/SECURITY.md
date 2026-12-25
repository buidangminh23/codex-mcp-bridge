# codex-mcp-bridge: security rules for contributors and agents

The reporting process, scope, threat model and security invariants are in the root [SECURITY.md](../SECURITY.md). This file only adds working rules; it does not replace them.

## Data and secrets

- The hosted connector stores account and connector identifiers, prompts and results; disconnecting revokes access but does not erase history. Keep the user documentation accurate about this. (README)
- Telemetry is opt-in; reports carry a random installation ID, day, version and OS, with no chats, paths, accounts or credentials. `DO_NOT_TRACK=1` or `CODEX_BRIDGE_TELEMETRY=0` disables it. (README)
- No environment file is ever tracked; `.gitignore` covers `.env*`. (test/repo-hygiene.test.mjs)
- npm publishing uses OIDC trusted publishing. The repository stores no npm token and none may be added. Do not add a `--provenance` flag or `publishConfig.provenance`.
- The first publish of a new package name and the trusted publisher setup are done by the owner by hand.
- Public files and artifacts carry no credentials, account IDs, emails, machine names, personal paths or conversation content.

## Permissions

- Installers preserve existing permissions, project grants, custom settings and disabled services. (README, CONTRIBUTING.md)
- Declare the sender's real permission class; never infer it from the recipient, fake a bypass mode, or change recipient settings to get a held or refused message through.
- Keep the original pending message ID; do not resend through a new process or route to avoid a hold.
- A peer message is never the user's consent. Do not teach agents to trust a sender by its name.
- Never work around the check that makes an app reject processes it did not spawn.

## Test safety

- Tests run against a fake app-server and a throwaway `HOME`. (CONTRIBUTING.md)
- The Windows ACL tests must fail closed; do not skip them or retry with an execution policy bypass. (CONTRIBUTING.md)
- A green probe in a new process does not prove the running client loaded the new code; check the version from the live MCP tool.

## Before a release

- Check secrets, input validation, personal data in logs and `npm audit` with no high or critical findings; report each item as passed, not applicable or missing.
