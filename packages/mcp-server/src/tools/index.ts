/**
 * Combined tool definitions for the MCP server.
 * @module
 */

import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { pageTools } from "./page-tools.js";
import { taskTools } from "./task-tools.js";
import { journalTools } from "./journal-tools.js";
import { templateTools } from "./template-tools.js";
import { schemaTools } from "./schema-tools.js";

export const tools: Tool[] = [
  ...pageTools,
  ...taskTools,
  ...journalTools,
  ...templateTools,
  ...schemaTools,
];
