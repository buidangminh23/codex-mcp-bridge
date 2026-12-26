#!/usr/bin/env node
import { runInstalledSupervisor } from "./mcp-supervisor.mjs";
import { handleTelemetryCommand } from "./telemetry.mjs";
if (!await handleTelemetryCommand(process.argv.slice(2))) await runInstalledSupervisor("claude-bridge.mjs");
