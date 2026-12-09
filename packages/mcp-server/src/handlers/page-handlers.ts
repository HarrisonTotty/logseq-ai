/**
 * Page and block tool handlers.
 * @module
 */

import type {
  LogseqOperations,
  BlockNode,
  CreatePageResult,
  Page,
  FindBlocksOptions,
  FindPagesByPropertiesOptions,
  FindOrphanPagesOptions,
  MoveBlockResult,
  UpdatePagePropertiesOptions,
} from "@logseq-ai/core";
import type { ToolResult } from "../types.js";
import { validate } from "../validation/index.js";
import {
  searchLogseqSchema,
  getPageSchema,
  getBlockSchema,
  findBlocksSchema,
  getPagesSchema,
  getPageWithContextSchema,
  listPagesSchema,
  createPageSchema,
  deletePageSchema,
  renamePageSchema,
  listDeletedPagesSchema,
  restorePageSchema,
  purgePageSchema,
  createBlockSchema,
  updateBlockSchema,
  deleteBlockSchema,
  moveBlockSchema,
  queryLogseqSchema,
  getCurrentGraphSchema,
  getGraphStatsSchema,
  findMissingPagesSchema,
  findPagesByPropertiesSchema,
  findOrphanPagesSchema,
  updatePagePropertiesSchema,
  createBlocksSchema,
} from "../validation/page-schemas.js";

export async function handlePageTools(
  ops: LogseqOperations,
  name: string,
  args: Record<string, unknown> | undefined
): Promise<ToolResult | null> {
  switch (name) {
    case "search_logseq": {
      const { query } = validate(searchLogseqSchema, args);
      const results = await ops.search(query);
      return {
        content: [{ type: "text", text: JSON.stringify(results, null, 2) }],
      };
    }

    case "get_page": {
      const { pageName, includeUuids } = validate(getPageSchema, args);
      const content = includeUuids
        ? await ops.getPageContent(pageName, { includeUuids: true })
        : await ops.getPageContent(pageName);
      if (content === null) {
        return {
          content: [{ type: "text", text: `Page not found: ${pageName}` }],
          isError: true,
        };
      }
      return {
        content: [{ type: "text", text: content }],
      };
    }

    case "get_block": {
      const { uuid, includeChildren } = validate(getBlockSchema, args);
      const block = await ops.getBlock(uuid, { includeChildren: includeChildren ?? true });
      if (!block) {
        return {
          content: [{ type: "text", text: `Block not found: ${uuid}` }],
          isError: true,
        };
      }
      const text = await ops.renderBlocks([block], { includeUuids: true });
      return {
        content: [{ type: "text", text }],
      };
    }

    case "find_blocks": {
      const validated = validate(findBlocksSchema, args);
      const result = await ops.findBlocks(validated as FindBlocksOptions);

      if (result.total === 0) {
        return {
          content: [{ type: "text", text: "No blocks found matching the criteria." }],
        };
      }

      const byPage = new Map<string, typeof result.blocks>();
      for (const block of result.blocks) {
        if (!byPage.has(block.pageName)) byPage.set(block.pageName, []);
        byPage.get(block.pageName)!.push(block);
      }

      const lines = [`🔍 Found ${result.total} block(s):`];
      for (const [pageName, blocks] of byPage) {
        lines.push(``, `[[${pageName}]]:`);
        for (const block of blocks) {
          lines.push(`  • ${block.content} ((${block.uuid}))`);
        }
      }
      if (result.truncated) {
        lines.push(
          ``,
          `More blocks matched than the limit allowed - narrow the filters or raise 'limit'.`
        );
      }

      return {
        content: [{ type: "text", text: lines.join("\n") }],
      };
    }

    case "get_pages": {
      const { pageNames } = validate(getPagesSchema, args);
      const result = await ops.getPages(pageNames);
      return {
        content: [
          {
            type: "text",
            text: `Found ${result.found} of ${pageNames.length} pages (${result.missing} missing).\n\n${JSON.stringify(result.pages, null, 2)}`,
          },
        ],
      };
    }

    case "get_page_with_context": {
      const { pageName } = validate(getPageWithContextSchema, args);
      const context = await ops.getPageWithContext(pageName);

      if (!context) {
        return {
          content: [{ type: "text", text: `Page not found: ${pageName}` }],
          isError: true,
        };
      }

      const lines = [
        `📄 **${context.page.name}**`,
        ``,
        `**Properties:**`,
        ...Object.entries(context.page.properties).map(([k, v]) => `  ${k}: ${v}`),
        ``,
        `**Content:**`,
        context.page.content || "(empty)",
        ``,
        `**Backlinks (${context.backlinks.length} pages link here):**`,
        ...context.backlinks
          .slice(0, 10)
          .map(
            (b) =>
              `  • [[${b.pageName}]]: "${b.blockContent.slice(0, 80)}${b.blockContent.length > 80 ? "..." : ""}"`
          ),
        ...(context.backlinks.length > 10
          ? [`  ... and ${context.backlinks.length - 10} more`]
          : []),
        ``,
        `**Forward Links (${context.forwardLinks.length} pages referenced):**`,
        `  ${context.forwardLinks
          .slice(0, 20)
          .map((l) => `[[${l}]]`)
          .join(
            ", "
          )}${context.forwardLinks.length > 20 ? ` ... and ${context.forwardLinks.length - 20} more` : ""}`,
      ];

      return {
        content: [{ type: "text", text: lines.join("\n") }],
      };
    }

    case "list_pages": {
      validate(listPagesSchema, args);
      const pages = await ops.listPages();
      return {
        content: [{ type: "text", text: JSON.stringify(pages, null, 2) }],
      };
    }

    case "create_page": {
      const { pageName, content, tags, properties, blocks } = validate(createPageSchema, args);

      if (blocks && blocks.length > 0) {
        const result = (await ops.createPage({
          pageName,
          content,
          ...(tags && { tags }),
          ...(properties && { properties }),
          blocks: blocks as BlockNode[],
        })) as CreatePageResult;

        return {
          content: [
            {
              type: "text",
              text: `Created page: ${result.page.title} with ${result.blocksCreated} blocks.\nRoot blocks:\n${JSON.stringify(result.rootBlocks, null, 2)}`,
            },
          ],
        };
      }

      const page = (await ops.createPage({
        pageName,
        content,
        ...(tags && { tags }),
        ...(properties && { properties }),
      })) as Page;
      return {
        content: [{ type: "text", text: `Created page: ${page.title}` }],
      };
    }

    case "delete_page": {
      const { pageName, force } = validate(deletePageSchema, args);
      const deleted = await ops.deletePage(pageName, { force });
      const untagged = deleted.untaggedNodes
        ? `. It was taken off the ${deleted.untaggedNodes} node(s) that carried it`
        : "";
      const text =
        deleted.outcome === "recycled"
          ? `Deleted ${deleted.kind}: ${deleted.name} (uuid ${deleted.uuid}), moved to the ` +
            `recycle bin - its title cannot be reused until it is restored with ` +
            `restore_page, or erased for good with purge_page`
          : `Deleted ${deleted.kind}: ${deleted.name} (uuid ${deleted.uuid}). Logseq erased ` +
            `it rather than moving it to the recycle bin, so it cannot be restored and its ` +
            `title is free again${untagged}`;
      return {
        content: [{ type: "text", text }],
      };
    }

    case "rename_page": {
      const { oldName, newName } = validate(renamePageSchema, args);
      const page = await ops.renamePage(oldName, newName);
      return {
        content: [
          {
            type: "text",
            text:
              `Renamed ${page.kind} "${page.previousTitle}" to "${page.title}" ` +
              `(uuid ${page.uuid}). Incoming references follow the rename automatically.`,
          },
        ],
      };
    }

    case "list_deleted_pages": {
      validate(listDeletedPagesSchema, args);
      const pages = await ops.listDeletedPages();

      if (pages.length === 0) {
        return {
          content: [{ type: "text", text: "The recycle bin is empty." }],
        };
      }

      const lines = [
        `🗑️ ${pages.length} page(s) in the recycle bin (newest first):`,
        ``,
        ...pages.map(
          (p) => `• **${p.name}**${p.deletedAt ? ` (deleted ${p.deletedAt})` : ""} - uuid ${p.uuid}`
        ),
        ``,
        `A recycled page blocks its title from reuse; restore_page brings one back, ` +
          `purge_page erases one for good.`,
      ];

      return {
        content: [{ type: "text", text: lines.join("\n") }],
      };
    }

    case "restore_page": {
      const { pageName } = validate(restorePageSchema, args);
      const restored = await ops.restorePage(pageName);
      return {
        content: [
          {
            type: "text",
            text: `Restored page "${restored.name}" (uuid ${restored.uuid}) from the recycle bin.`,
          },
        ],
      };
    }

    case "purge_page": {
      const { pageName, includeNestedPages } = validate(purgePageSchema, args);
      const purged = await ops.purgePage(pageName, {
        includeNestedPages: includeNestedPages ?? false,
      });
      const lines = [
        `Permanently erased ${purged.kind} "${purged.name}" (uuid ${purged.uuid}) ` +
          `from the recycle bin, with its blocks. The title "${purged.name}" can be ` +
          `reused now.`,
      ];
      if (purged.nestedPages.length > 0) {
        lines.push(
          ``,
          `Also erased ${purged.nestedPages.length} page(s) nested under it, with their blocks:`,
          ...purged.nestedPages.map((p) => `• ${p.kind} "${p.name}" (uuid ${p.uuid})`)
        );
      }
      return {
        content: [{ type: "text", text: lines.join("\n") }],
      };
    }

    case "create_block": {
      const { content, pageName, parentBlockUuid, tags, properties } = validate(
        createBlockSchema,
        args
      );
      const block = await ops.createBlock({
        content,
        ...(pageName && { pageName }),
        ...(parentBlockUuid && { parentBlockUuid }),
        ...(tags && { tags }),
        ...(properties && { properties }),
      });
      return {
        content: [{ type: "text", text: `Created block with UUID: ${block.uuid}` }],
      };
    }

    case "update_block": {
      const { uuid, content, properties } = validate(updateBlockSchema, args);
      await ops.updateBlock({
        uuid,
        ...(content !== undefined && { content }),
        ...(properties && { properties }),
      });
      return {
        content: [{ type: "text", text: `Updated block: ${uuid}` }],
      };
    }

    case "delete_block": {
      const { uuid } = validate(deleteBlockSchema, args);
      await ops.deleteBlock(uuid);
      return {
        content: [{ type: "text", text: `Deleted block: ${uuid}` }],
      };
    }

    case "move_block": {
      const { uuid, targetBlockUuid, position, pageName } = validate(moveBlockSchema, args);
      const result = await ops.moveBlock({
        uuid,
        ...(targetBlockUuid && { targetBlockUuid }),
        ...(position && { position }),
        ...(pageName && { pageName }),
      });
      return {
        content: [{ type: "text", text: describeMove(result) }],
      };
    }

    case "query_logseq": {
      const { query } = validate(queryLogseqSchema, args);
      const results = await ops.query(query);
      return {
        content: [{ type: "text", text: JSON.stringify(results, null, 2) }],
      };
    }

    case "get_current_graph": {
      validate(getCurrentGraphSchema, args);
      const graph = await ops.getCurrentGraph();
      if (!graph) {
        return {
          content: [{ type: "text", text: "No graph currently open" }],
          isError: true,
        };
      }
      return {
        content: [{ type: "text", text: JSON.stringify(graph, null, 2) }],
      };
    }

    case "get_graph_stats": {
      validate(getGraphStatsSchema, args);
      const stats = await ops.getGraphStats();
      const tagEntries = Object.entries(stats.pagesByTag) as [string, number][];
      const summary = [
        `📊 Graph Statistics`,
        ``,
        `Total Pages: ${stats.totalPages}`,
        `Journal Pages: ${stats.journalPages}`,
        `Tasks: ${stats.tasks}`,
        `Orphan Pages: ${stats.orphanPages} (no incoming links or property references)`,
        `Empty Referenced Pages: ${stats.missingPages}`,
        ``,
        `Pages by Tag:`,
        ...tagEntries.sort((a, b) => b[1] - a[1]).map(([tag, count]) => `  ${tag}: ${count}`),
      ].join("\n");

      return {
        content: [{ type: "text", text: summary }],
      };
    }

    case "find_missing_pages": {
      const { minReferences } = validate(findMissingPagesSchema, args);
      const minRefs = minReferences ?? 1;
      const result = await ops.findMissingPages(minRefs);

      if (result.total === 0) {
        return {
          content: [
            { type: "text", text: `No empty referenced pages found with ${minRefs}+ references.` },
          ],
        };
      }

      const lines = [
        `🔍 Found ${result.total} empty referenced pages (min ${minRefs} references):`,
        ``,
        ...result.missingPages.map(
          (p) =>
            `• **${p.name}** (${p.referenceCount} refs)\n  Referenced by: ${p.referencedBy.slice(0, 5).join(", ")}${p.referencedBy.length > 5 ? ` (+${p.referencedBy.length - 5} more)` : ""}`
        ),
      ];

      return {
        content: [{ type: "text", text: lines.join("\n") }],
      };
    }

    case "find_pages_by_properties": {
      const validated = validate(findPagesByPropertiesSchema, args);
      const result = await ops.findPagesByProperties(validated as FindPagesByPropertiesOptions);

      if (result.total === 0) {
        return {
          content: [{ type: "text", text: "No pages found matching the criteria." }],
        };
      }

      const lines = [
        `📋 Found ${result.total} pages:`,
        ``,
        ...result.pages.map((p) => {
          const propStr = Object.entries(p.properties)
            .slice(0, 5)
            .map(([k, v]) => `${k}: ${v}`)
            .join(", ");
          return `• **${p.name}**\n  ${propStr}${Object.keys(p.properties).length > 5 ? " ..." : ""}`;
        }),
      ];

      return {
        content: [{ type: "text", text: lines.join("\n") }],
      };
    }

    case "find_orphan_pages": {
      const validated = validate(findOrphanPagesSchema, args);
      const result = await ops.findOrphanPages(validated as FindOrphanPagesOptions);

      if (result.total === 0) {
        return {
          content: [{ type: "text", text: "No orphan pages found matching the criteria." }],
        };
      }

      const lines = [
        `🏝️ Found ${result.total} orphan pages (no incoming links or property references):`,
        ``,
        ...result.orphanPages.map((p) => {
          const tagStr = p.tags && p.tags.length > 0 ? ` (${p.tags.join(", ")})` : "";
          const journalStr = p.isJournal ? " [journal]" : "";
          return `• **${p.name}**${tagStr}${journalStr}`;
        }),
      ];

      return {
        content: [{ type: "text", text: lines.join("\n") }],
      };
    }

    case "update_page_properties": {
      const validated = validate(updatePagePropertiesSchema, args);
      const result = await ops.updatePageProperties(validated as UpdatePagePropertiesOptions);

      const propEntries = Object.entries(result.properties);
      const ok = result.unwritten.length === 0;
      const lines = [
        `${ok ? "✅" : "⚠️"} Updated properties on "${result.pageName}" (${result.changed} changed):`,
        ``,
        ...propEntries.map(([k, v]) => `  ${k}: ${v}`),
      ];

      // Logseq reports success for a property write it silently discarded, so a
      // caller that only saw the checkmark would believe a lie.
      if (!ok) {
        lines.push(
          ``,
          `Not stored: ${result.unwritten.join(", ")}`,
          `Logseq accepted the write, but these values did not read back as sent.`,
          `Check that each value suits its property's type.`
        );
      }

      return {
        content: [{ type: "text", text: lines.join("\n") }],
        ...(ok ? {} : { isError: true }),
      };
    }

    case "create_blocks": {
      const { pageName, parentBlockUuid, blocks } = validate(createBlocksSchema, args);
      const result = await ops.createBlocks({
        ...(pageName && { pageName }),
        ...(parentBlockUuid && { parentBlockUuid }),
        blocks: blocks as BlockNode[],
      });
      const destination = pageName ? `page "${pageName}"` : `block ${parentBlockUuid}`;
      return {
        content: [
          {
            type: "text",
            text: `Created ${result.created} blocks under ${destination}. Root blocks:\n${JSON.stringify(result.rootBlocks, null, 2)}`,
          },
        ],
      };
    }

    default:
      return null;
  }
}

/**
 * Describes where move_block left a block.
 *
 * @remarks
 * The position is the one read back from the graph, so the text can be
 * trusted as the block's actual place rather than an echo of the request.
 */
function describeMove(result: MoveBlockResult): string {
  const position = `position ${result.index + 1} of ${result.siblingCount}`;
  const place =
    result.parentUuid === result.pageUuid
      ? `${position} at the top level of "${result.pageName}"`
      : `${position} under block ${result.parentUuid} on "${result.pageName}"`;
  return result.moved
    ? `Moved block ${result.uuid} to ${place}.`
    : `Block ${result.uuid} is already at ${place}; nothing was changed.`;
}
