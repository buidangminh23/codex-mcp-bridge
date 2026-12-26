#!/usr/bin/env node
import { runInstalledSupervisor } from "./mcp-supervisor.mjs";
await runInstalledSupervisor("native-relay-companion.mjs");
