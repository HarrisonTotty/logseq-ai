/**
 * Template tool handlers.
 * @module
 */

import type { LogseqOperations, TemplateBlock } from "@logseq-ai/core";
import type { ToolResult } from "../types.js";
import { validate } from "../validation/index.js";
import {
  listTemplatesSchema,
  getTemplateSchema,
  createPageFromTemplateSchema,
  createBlocksFromTemplateSchema,
} from "../validation/template-schemas.js";

/**
 * Renders a template body as an indented outline for display.
 */
function renderBody(blocks: TemplateBlock[], indent = 0): string[] {
  const lines: string[] = [];
  for (const block of blocks) {
    lines.push(`${"  ".repeat(indent)}- ${block.content}`);
    lines.push(...renderBody(block.children, indent + 1));
  }
  return lines;
}

/**
 * Summarizes which placeholders were and weren't filled.
 */
function variableSummary(filled: string[], unfilled: string[]): string[] {
  const lines: string[] = [];
  if (filled.length > 0) {
    lines.push(`Filled: ${filled.join(", ")}`);
  }
  if (unfilled.length > 0) {
    lines.push(`⚠️ Left unfilled (no value supplied): ${unfilled.join(", ")}`);
  }
  return lines;
}

export async function handleTemplateTools(
  ops: LogseqOperations,
  name: string,
  args: Record<string, unknown> | undefined
): Promise<ToolResult | null> {
  switch (name) {
    case "list_templates": {
      validate(listTemplatesSchema, args);
      const result = await ops.listTemplates();

      if (result.total === 0) {
        return {
          content: [
            {
              type: "text",
              text:
                "No templates found. In a DB graph, a template is a node tagged with the " +
                "built-in Template class; its child blocks form the body.",
            },
          ],
        };
      }

      const lines = [
        `📋 Found ${result.total} templates:`,
        ``,
        ...result.templates.map((t) => {
          const appliedTo =
            t.appliedTo.length > 0 ? ` — auto-applied to: ${t.appliedTo.join(", ")}` : "";
          return `  • **${t.name}**${appliedTo}`;
        }),
      ];

      return {
        content: [{ type: "text", text: lines.join("\n") }],
      };
    }

    case "get_template": {
      const { name: templateName } = validate(getTemplateSchema, args);
      const template = await ops.getTemplate(templateName);

      if (!template) {
        return {
          content: [{ type: "text", text: `Template not found: ${templateName}` }],
          isError: true,
        };
      }

      const lines = [
        `📋 **${template.name}**`,
        `UUID: ${template.uuid}`,
        ...(template.appliedTo.length > 0
          ? [`Auto-applied to: ${template.appliedTo.join(", ")}`]
          : []),
        ...(template.variables.length > 0
          ? [`Variables: ${template.variables.map((v) => `{{${v}}}`).join(", ")}`]
          : [`Variables: none`]),
        ``,
        `**Body:**`,
        ...(template.blocks.length > 0 ? renderBody(template.blocks) : ["(empty)"]),
      ];

      return {
        content: [{ type: "text", text: lines.join("\n") }],
      };
    }

    case "create_page_from_template": {
      const { pageName, template, variables } = validate(createPageFromTemplateSchema, args);
      const result = await ops.createPageFromTemplate({
        pageName,
        template,
        ...(variables && { variables }),
      });

      const lines = [
        `✅ Created page "${result.page.title}" from template "${result.templateName}"`,
        `Blocks created: ${result.blocksCreated}`,
        ...variableSummary(result.filledVariables, result.unfilledVariables),
      ];

      return {
        content: [{ type: "text", text: lines.join("\n") }],
      };
    }

    case "create_blocks_from_template": {
      const { pageName, template, insertPosition, heading, variables } = validate(
        createBlocksFromTemplateSchema,
        args
      );
      const result = await ops.createBlocksFromTemplate({
        pageName,
        template,
        ...(insertPosition && { insertPosition }),
        ...(heading && { heading }),
        ...(variables && { variables }),
      });

      const lines = [
        `✅ Added ${result.blocksCreated} blocks from template "${result.templateName}" to "${result.pageName}"`,
        ...variableSummary(result.filledVariables, result.unfilledVariables),
        ``,
        `Root block UUIDs: ${result.rootBlockUuids.join(", ")}`,
      ];

      return {
        content: [{ type: "text", text: lines.join("\n") }],
      };
    }

    default:
      return null;
  }
}
