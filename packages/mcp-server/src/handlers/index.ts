/**
 * Combined handler dispatcher for the MCP server.
 * @module
 */

import type { LogseqOperations } from "@logseq-ai/core";
import { isLogseqError, isIndeterminateWriteError, formatError } from "@logseq-ai/core";
import type { ToolResult } from "../types.js";
import { isValidationError, formatValidationError } from "../validation/index.js";
import { handlePageTools } from "./page-handlers.js";
import { handleTaskTools } from "./task-handlers.js";
import { handleJournalTools } from "./journal-handlers.js";
import { handleTemplateTools } from "./template-handlers.js";
import { handleSchemaTools } from "./schema-handlers.js";

/**
 * Handles a tool call by dispatching to the appropriate handler.
 */
export async function handleToolCall(
  ops: LogseqOperations,
  name: string,
  args: Record<string, unknown> | undefined
): Promise<ToolResult> {
  try {
    // Try each handler in order
    let result = await handlePageTools(ops, name, args);
    if (result) return result;

    result = await handleTaskTools(ops, name, args);
    if (result) return result;

    result = await handleJournalTools(ops, name, args);
    if (result) return result;

    result = await handleTemplateTools(ops, name, args);
    if (result) return result;

    result = await handleSchemaTools(ops, name, args);
    if (result) return result;

    // Unknown tool
    return {
      content: [{ type: "text", text: `Unknown tool: ${name}` }],
      isError: true,
    };
  } catch (error) {
    // Handle validation errors with user-friendly formatting
    if (isValidationError(error)) {
      return {
        content: [{ type: "text", text: formatValidationError(error) }],
        isError: true,
      };
    }

    // Use formatError for detailed error messages from Logseq errors
    const message = isLogseqError(error)
      ? formatError(error)
      : error instanceof Error
        ? error.message
        : String(error);

    // A write whose outcome is unknown must not read as a plain failure: the
    // obvious response to "Error:" is to try again, and trying again is what
    // duplicates a block that quietly landed after the timeout.
    if (isIndeterminateWriteError(error)) {
      return {
        content: [{ type: "text", text: `Uncertain: ${message}` }],
        isError: true,
      };
    }

    return {
      content: [{ type: "text", text: `Error: ${message}` }],
      isError: true,
    };
  }
}
