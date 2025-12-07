/**
 * Combined tool definitions for the MCP server.
 * @module
 */

import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { pageTools } from "./page-tools.js";
import { taskTools } from "./task-tools.js";
import { journalTools } from "./journal-tools.js";
// Template tools disabled - Full House expressions aren't evaluated when
// creating blocks via API (Full House only hooks into Logseq's UI template flow).
// TODO: Re-enable after implementing server-side expression evaluation.
// import { templateTools } from "./template-tools.js";

export const tools: Tool[] = [
  ...pageTools,
  ...taskTools,
  ...journalTools,
  // ...templateTools,
];
