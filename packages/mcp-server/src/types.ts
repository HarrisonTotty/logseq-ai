/**
 * Shared types for the MCP server.
 * @module
 */

/**
 * Standard result type for MCP tool handlers.
 */
export type ToolResult = {
  /** Content to return to the client */
  content: Array<{ type: "text"; text: string }>;
  /** Whether this result represents an error */
  isError?: boolean;
};
