#!/usr/bin/env node
/** The `mcp-kit-config` bin. The work is in src/config/cli.ts. */
import { runConfigCli } from "../config/cli.js";

process.exitCode = await runConfigCli(process.argv.slice(2));
