/**
 * Input validation utilities for MCP tool handlers.
 * @module
 */

import { z } from "zod";

/**
 * Validates input arguments against a Zod schema.
 *
 * @param schema - Zod schema to validate against
 * @param args - Arguments to validate (may be undefined)
 * @returns Validated and typed arguments
 * @throws {z.ZodError} If validation fails
 */
export function validate<T extends z.ZodType>(
  schema: T,
  args: Record<string, unknown> | undefined
): z.infer<T> {
  return schema.parse(args ?? {});
}

/**
 * Formats a Zod validation error into a user-friendly message.
 *
 * @param error - Zod error to format
 * @returns Formatted error message
 */
export function formatValidationError(error: z.ZodError): string {
  const messages = error.issues.map((issue) => {
    const path = issue.path.length > 0 ? `${issue.path.join(".")}: ` : "";
    return `  • ${path}${issue.message}`;
  });
  return `Validation error:\n${messages.join("\n")}`;
}

/**
 * Type guard to check if an error is a Zod validation error.
 */
export function isValidationError(error: unknown): error is z.ZodError {
  return error instanceof z.ZodError;
}

// Re-export Zod for convenience
export { z };

// Re-export schemas from domain modules
export * from "./block-content.js";
export * from "./page-schemas.js";
export * from "./task-schemas.js";
export * from "./journal-schemas.js";
export * from "./template-schemas.js";
export * from "./schema-schemas.js";
