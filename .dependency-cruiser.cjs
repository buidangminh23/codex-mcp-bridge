const serverEntries = [
  "antigravity-bridge",
  "antigravity-outbound-bridge",
  "background-relay-mcp",
  "claude-bridge",
  "claude-bridge-launcher",
  "codex-bridge-launcher",
  "index",
  "native-relay-companion",
  "native-relay-launcher",
  "sites-connector",
  "vscode-bridge",
];

module.exports = {
  forbidden: [
    {
      name: "no-circular",
      comment: "Modules must not depend on themselves, directly or through other modules.",
      severity: "error",
      from: {},
      to: { circular: true },
    },
    {
      name: "server-entries-are-leaves",
      comment: "Server entry files start a process. Move shared code to its own module instead of importing an entry.",
      severity: "error",
      from: { path: "^src/" },
      to: { path: `^src/(${serverEntries.join("|")})[.]mjs$` },
    },
    {
      name: "fleet-ui-not-to-server",
      comment: "The browser UI must not import server modules.",
      severity: "error",
      from: { path: "^src/fleet-ui/" },
      to: { path: "^src/", pathNot: "^src/fleet-ui/" },
    },
    {
      name: "server-not-to-fleet-ui",
      comment: "Server modules must not import the browser UI.",
      severity: "error",
      from: { path: "^src/", pathNot: "^src/fleet-ui/" },
      to: { path: "^src/fleet-ui/" },
    },
  ],
  options: {
    exclude: { path: "(^|/)node_modules/|^(test|native|supervisor|sites|scripts|libexec|src/native)/|[.]test[.]" },
    moduleSystems: ["es6", "cjs"],
  },
};
