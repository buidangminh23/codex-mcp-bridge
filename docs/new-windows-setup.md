# Windows setup and initial permissions

Install Node.js 22.13+. Native handoffs use signed-in Desktop apps and the same
local project saved in Codex Desktop and Claude Desktop's **Code tab**.
Independent background work uses separately authenticated provider CLIs and
does not require the Desktop apps to be open. Use this one PowerShell command
for a fresh installation or an update, including from 1.26.0 or 1.26.1:

```powershell
npx.cmd -y @minhspark/codex-mcp-bridge@latest
```

Run this directly in an interactive terminal. The bare npm package launch
selects the complete updater and defaults to `%APPDATA%\npm` on Windows instead
of a protected Node installation directory such as `Program Files`;
administrator rights are not required. The updater installs its exact resolved
version globally with lifecycle scripts disabled, then runs managed setup
directly using Node. It displays progress and verifies the global version,
saved settings and relay activation.
No second installation or setup command is required.

For scripts or redirected input/output, select the updater explicitly:

```powershell
npx.cmd -y --ignore-scripts -p @minhspark/codex-mcp-bridge@latest codex-bridge-update --user
```

MCP clients keep using the package's normal stdio launch. Piped launches do not
select the terminal updater. An installed package also accepts
`codex-mcp-bridge.cmd update` for an explicit update from that package version.

An older Windows background service can keep the global npm package directory
locked as its working directory. Before replacing the package, the updater
moves only this package's owned legacy service to newer code using private relay
storage as its working directory when needed. The temporary runtime points to
the downloaded updater package. It waits for active work to drain and the
replacement transport to become ready, without killing processes or opening
apps or chats. If that migration
remains pending, `UPDATE_RELAY_PENDING` leaves jobs and receipts intact; rerun
the same command after the active work finishes. Deliberately disabled services
remain disabled and are not reported as ready.

The global installation configures the bridges and verifies their saved
registrations. It reuses an available native Codex CLI, or installs a pinned
official package in the current user's `.config\GptClaudeBridge\tools`
directory. It also configures native pipe forwarding and bootstraps the relay
executor. A failed component is reported as incomplete rather than ready. If
setup or update exits nonzero, inspect the reported component and installed
version, correct the cause, and rerun the same updater command. A completed
package installation is preserved when managed setup fails.

The same command installs the independent worker relay as a hidden per-user
scheduled task and applies its managed settings on every update. It registers
worker communication and adds only the four Antigravity relay tool grants;
existing disabled settings, permission denials and unrelated settings remain.
Install Claude Code and `agy` separately when those workers are needed; setup
supplies a missing Codex CLI. CLI authentication is separate from Desktop sign-in.

Once the selected CLIs are authenticated and the project is authorized,
`send_to_worker` supports all six directions between Claude, Codex and
Antigravity workers, even while Desktop apps are closed or frozen. The operating
system and user service must be running; network/provider access, quota and tool
permissions still apply. A frozen window cannot accept new user input or show
results until it responds. Use `worker-relay.cmd` in a terminal or another
responsive MCP client to submit authorized work and read receipts. The relay
does not open apps or resume native chats.

Use `worker-relay.cmd status` to inspect service and CLI readiness separately,
and `read_worker_delivery` for durable results and diagnostic reports. Authorize
a selected project with `bridge-projects.cmd allow-project <absolute-project-path>`
before sending work if it has no existing grant.

## Installed entries

| Client | Entry | Purpose |
| --- | --- | --- |
| Codex | `claude-bridge` | Send to Claude and observe replies |
| Codex | `codex-native-relay` | Deliver Claude requests through the Desktop host |
| Claude Code, user scope | `codex-bridge` | Send to Codex and continue reply observation |
| Claude Desktop shared connectors | `codex-bridge-desktop` | Connect ordinary chat to local Codex app-server sessions |
| Codex and Claude Code | `antigravity-bridge` | Send to Antigravity App or bridge-owned CLI sessions |
| Antigravity | `agent-bridge` and `codex-bridge` sidecar | Outbound agent messages and native App connectivity |
| Independent CLI workers | `worker-relay` | Authorized background jobs and all six worker-to-worker directions |

The shared `codex-bridge-desktop` connector does not establish a native Code
sender identity. Use the actual Code session for native Codex Desktop work.
Existing project restrictions, permission modes, and custom settings are
preserved. Setup does not sign in, grant workspace trust, or close applications.

On x64 and arm64, setup registers the packaged Rust supervisor. Existing MCP
connections adopt it on their next reconnect. Check `autoReload.engine` for
`rust`. Run `codex-bridge-add-account.cmd <name>` again for each extra account.

Managed MCP supervisors adopt compatible updates when idle. An old direct MCP
process remains stale until its host reconnects normally; setup does not open
or create a chat to load it. A conversation refresh may leave the previous
process loaded. When the tools are available, check `codex_bridge_status` inside
the sending Claude Code task, `claude_bridge_status` and `native_relay_status`
in Codex, and
`agent_bridge_status` in Antigravity. Configuration verification is separate
from a completed live exchange.

## Checks and recovery

```powershell
codex-bridge-setup.cmd --check
codex-bridge-setup.cmd --dry-run
codex-bridge-setup.cmd
```

These are optional configuration-only checks and repairs after installation.
The first command inspects configuration; the second previews components and
paths without writes or downloads; the third applies setup again. Add `--json`
for structured output or `--no-download` to require an existing Codex CLI.
Explicit setup and `--check` return a nonzero exit status if configuration is
incomplete.
`codex-mcp-bridge.cmd setup` is an equivalent setup entry point. If Claude Code
has no bridge tools, inspect and reconnect `codex-bridge` using `/mcp` before
attempting delivery.

### Claude Desktop MSIX data migration

Discovery includes `%LOCALAPPDATA%\Claude-Data\claude_*` as well as
`%APPDATA%\Claude` and the older
`%LOCALAPPDATA%\Packages\Claude_*\LocalCache\Roaming\Claude` layout.
Directories containing only regular `.user-data-left*` migration markers are
ignored. An old directory link is ignored only when it points to another
discovered marker-only directory. A marker beside real data does not make that
data disposable, and setup never deletes these directories.

If multiple directories still contain account data, setup refuses to guess.
Select the actual directory used by the signed-in app for that invocation:

```powershell
$env:CLAUDE_DESKTOP_USER_DATA = 'C:\Users\YourUser\AppData\Local\Claude-Data\claude_YourPackageId'
codex-bridge-setup.cmd --check --json
```

Replace the example with the existing directory; do not create an empty
directory to bypass discovery. Explicit data-root and config-file overrides
remain authoritative. Configuration discovery without account state does not
establish a signed-in account or prove native delivery readiness.

### Older source registrations and incomplete setup

Managed setup can retarget a recognized older source installation, including a
renamed checkout. Another installation must have the bridge's exact package
identity and regular source files, with supported Node arguments. Custom
launchers, extra arguments, unrelated packages and missing old source cannot
be adopted automatically. Inspect the named registration before replacing its
`command` and `args`; preserve its environment, project restrictions and
disabled settings. Existing changed configuration files receive backups.

If only Antigravity's `sidecars["codex-bridge"]` setting remains after its
`sidecar.json` was removed, setup restores the definition when that setting is
empty or contains only a boolean `enabled`. A saved `false` stays disabled.
Custom residual settings still require inspection; deleting `sidecar.json`
alone does not remove the registration in `.gemini\config\config.json`.

The updater names recognized failed components and provides static recovery
guidance. For the detailed local report, run:

```powershell
codex-bridge-setup.cmd --json
```

This command applies setup again; `--check --json` only inspects it. Review and
redact local details before sharing them. After a successful migration, let
active work finish and reconnect the affected MCP clients so direct processes
load the new registration. A saved configuration change does not restart them.

Local `npm install` and `npm ci` do not configure apps. For a deliberate
package-only installation, a direct global npm install can use
`CODEX_BRIDGE_SKIP_SETUP=1` or `--ignore-scripts`. This differs from the
recommended updater command, which disables lifecycle scripts and runs managed
setup directly after the final global installation. A direct install skips the
updater's migration of legacy Windows services that can lock the package.
The optional card extension, hosted ChatGPT pairing, and VS Code preview have
separate installation steps.

## If startup still fails

Check the version reported by `codex_bridge_status` in the actual Claude Code
session against the installed package:

```powershell
npm.cmd list -g @minhspark/codex-mcp-bridge --depth=0
```

Also inspect the session's MCP command and script path. A source checkout can
keep an older version running even after npm updates the global package. If
the tool is unavailable, the startup log and configured path identify which
installation Claude tried to load. Rerun setup and reconnect the affected
client after active work finishes before comparing another result.

Setup prepares runtime snapshots in advance. However, a startup message such
as `prepared ... (reused)` means only that the runtime directory already
existed; missing or invalid integrity metadata can still require verification
work. If a 30-second connection timeout persists after the intended global
installation is loaded, collect the runtime version, startup log and exact
timeout. Configuration repair and a reused directory do not prove that the
reported startup delay has been resolved.

Claude may label ordinary startup diagnostics as `Server stderr`, including
`preparing`, `prepared`, and `ready` lines. Check the real connection status and
error rather than treating that label alone as failure. Keep diagnostics off
stdout: MCP uses stdout for protocol messages.

## Optional source installation and project policy

For a pinned source checkout in a stable directory, `node scripts/setup.mjs`
runs the same setup. The individual installers remain available for deliberate
manual configuration. For example, with an available Codex CLI and an explicitly
selected test project:

```powershell
node scripts/bridge-projects.mjs allow-project 'C:\Projects\BridgeTest'
$env:CODEX_BIN = (Get-Command codex.exe).Source
$env:CODEX_EXE = $env:CODEX_BIN
$env:CODEX_BRIDGE_PROJECT_POLICY = Join-Path $env:USERPROFILE '.config\GptClaudeBridge\projects.json'
$env:CODEX_BRIDGE_DESKTOP_TASKS = '1'
$env:CODEX_BRIDGE_AUTOSTART = '0'
node scripts/install-claude-code.mjs --install
node scripts/install-native-relay.mjs
node scripts/install-codex-mcp.mjs
```

`--install` creates a missing Code entry or updates a recognized one;
`--install --dry-run` previews it. For an existing entry with a different scope,
use the explicit policy migration in [project onboarding](project-onboarding.md).
`--check` on that helper checks the optional shared policy arrangement; it is
not the general setup check. Keep CC Switch or another configuration manager
consistent with the saved entries so it does not restore an obsolete copy.

Do not copy login caches, session identities, unfinished receipts or
directory-identity grants from another machine. This guide is not evidence
that a particular second machine or client build has passed live verification.

## Permissions are separate

- Prepare workspace trust for the explicitly selected project using
  `prepare_bridge_project`; verify with `inspect_bridge_project`.
- Grant specific communication projects or parents, not all local projects by
  default. A card extension's grants are separate. Denials take precedence.
- If the user opts into automatic messaging, preview and apply
  `configure-message-automation.mjs` as described in the onboarding guide. It
  permits only the exact send/wait tools and preserves other host checks.

If card management is wanted, select its precise tools independently in the
actual Code permission configuration. Do not assume ordinary-chat connector
settings apply to Code, or that a query/authorization allow rule includes card
startup, cleanup or permanent deletion. `ready=true` is not host approval.

For a compatible optional card extension, install its MCPB and run
`node scripts/bridge-projects.mjs register-card-settings`. Verify separate card
and communication lists in its original settings page. Do not edit Claude's
private settings file to force a UI refresh. A local launcher using
`--disable-backgrounding-occluded-windows --disable-renderer-backgrounding`
helped background card redraw on the measured machine, but must be retested on
each client build. Remote Control is not required.

## One small end-to-end acceptance

Create one Claude collaboration parent from the intended Code project sidebar
and verify its real cwd first; see [daily handoffs](daily-handoffs.md).

1. Check both identities, target projects and normal tool permissions.
2. Send Codex-to-Claude and automatically receive the exact complete answer.
3. Send Claude-to-Codex; also test one accepted timeout followed by automatic
   continuation with the same receipt and no second send.
4. In the authorized test directory, create, read back and delete one clearly
   named test file. Respect normal file-operation approval.
5. If using cards, verify local and worktree startup, parent/child identity,
   directory, branch, Remote Control off and no duplicate on repeated startup.
6. Revoke and restore test-only card authorization, checking UI and effective
   state while communication grants remain unchanged. Run another normal task.

Record incomplete steps instead of calling tool discovery a full pass. Before
upgrading, back up configuration and receipts without publishing personal data.
Archive historical files with an inventory; verify dependencies and unique
worktree changes before deletion. Conversation archival does not prove that
its checkout or branch was removed.
