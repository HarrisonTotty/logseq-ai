/**
 * Template tool definitions.
 *
 * @remarks
 * In a DB graph a template is a node tagged with Logseq's built-in Template
 * class; its child blocks are the body. Placeholders use `{{name}}` syntax and
 * are substituted textually when the template is applied.
 *
 * @module
 */

import type { Tool } from "@modelcontextprotocol/sdk/types.js";

const variablesSchema = {
  type: "object" as const,
  description:
    "Values substituted for {{placeholder}} occurrences in the template body. " +
    "Example: { project: 'Apollo' } replaces {{project}}.",
  additionalProperties: { type: "string" as const },
};

export const templateTools: Tool[] = [
  {
    name: "list_templates",
    description:
      "List the graph's templates. A template is a node tagged with Logseq's Template class; " +
      "its child blocks are the body that gets copied.",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
  {
    name: "get_template",
    description:
      "Get one template's body and the {{placeholders}} it uses. " +
      "Call this before applying a template to see which variables it expects.",
    inputSchema: {
      type: "object",
      properties: {
        name: {
          type: "string",
          description: "Name of the template (the template node's title)",
        },
      },
      required: ["name"],
    },
  },
  {
    name: "create_page_from_template",
    description:
      "Create a page and populate it with a template's blocks, substituting {{placeholders}}. " +
      "Placeholders with no supplied value are left in the text and reported back.",
    inputSchema: {
      type: "object",
      properties: {
        pageName: {
          type: "string",
          description: "Name of the page to create",
        },
        template: {
          type: "string",
          description: "Name of the template to apply",
        },
        variables: variablesSchema,
      },
      required: ["pageName", "template"],
    },
  },
  {
    name: "create_blocks_from_template",
    description:
      "Add a template's blocks to an existing page, substituting {{placeholders}}. " +
      "Insert at the end (append), the top (prepend), or nested under an existing heading block.",
    inputSchema: {
      type: "object",
      properties: {
        pageName: {
          type: "string",
          description: "Page to add the blocks to (must already exist)",
        },
        template: {
          type: "string",
          description: "Name of the template to apply",
        },
        insertPosition: {
          type: "string",
          enum: ["append", "prepend", "under-heading"],
          description: "Where to insert the blocks (default: append)",
        },
        heading: {
          type: "string",
          description:
            "Heading block to nest the blocks under. Required when insertPosition is 'under-heading'.",
        },
        variables: variablesSchema,
      },
      required: ["pageName", "template"],
    },
  },
];
