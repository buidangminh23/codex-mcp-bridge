# codex-mcp-bridge: tool, CLI and output design rules

## MCP tools

- Every tool declares all four annotation hints, a description, and a description for every parameter. `test/tool-contract.test.mjs` enforces this and pins which tools are read-only or destructive. (CONTRIBUTING.md)
- Be literal about `readOnlyHint`: a call that drains an inbox or registers an endpoint is not read-only. (CONTRIBUTING.md)
- `plan_work` is read-only; sending uses the normal tools with their own permission checks. (REFERENCE.md)
- Do not guess method names or payload shapes; generate the app-server schema. (CONTRIBUTING.md)

## Undocumented protocols

- Features relying on the Claude peer protocol or the Codex Desktop native pipe are optional, feature-detected and safe when absent. Never make them a hard dependency of a tool that otherwise works. (CONTRIBUTING.md)
- Keep each unverified shape in one named function with one test pinning it. (CONTRIBUTING.md)

## Delivery behavior and messages

- Report the diagnostic block when a relay call fails, and keep the request or delivery ID after a timeout. (README)
- A message names its real author and does not impersonate the user; a header does not claim to change the host's native label. (docs/daily-handoffs.md)
- Agent-to-agent briefs are written in English.
- Add `.cmd` to terminal command examples for Windows. (README)

## Platform and portability

- CI runs `npm test` on Linux, macOS and Windows with Node 22 and 24. On Windows use `--test-concurrency=2`. (CONTRIBUTING.md)
- Use `resolveWorkspacePath()` in `src/platform.mjs` for paths written on another machine. (CONTRIBUTING.md)
- Nothing tracked may name a real home directory, volume or checkout, or point to instructions outside this repository. Documentation is English only. `test/repo-hygiene.test.mjs` enforces this. (CONTRIBUTING.md)

## README header

- Centered logo, centered `h1`, centered badge rows, in that order; badge images 20 px high.

## Testing

- `npm test` is the gate and needs no login or quota. `npm run smoke` spends quota; run it only when turn handling changes. (CONTRIBUTING.md)
- In a temporary worktree use `npm ci`; do not symlink `node_modules`.
- Do not edit repository files while the suite is running.

## Releasing

- Tag-driven publishing through `publish.yml`; `npm version` syncs the `VERSION` constants. (CONTRIBUTING.md)
- Check existing tags and published versions before choosing a number; another session may have taken it.
- Publish older versions first, because the workflow always tags `latest`.
