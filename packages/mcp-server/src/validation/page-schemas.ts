/**
 * Validation schemas for page and block tools.
 * @module
 */

import { z } from "zod";
import { MOVE_BLOCK_POSITIONS } from "@logseq-ai/core";
import { blockContent, blockContentOrEmpty } from "./block-content.js";

/** A node in a block tree, validated to any depth. */
export interface BlockNodeInput {
  content: string;
  children?: BlockNodeInput[] | undefined;
}

/**
 * A block and its children.
 *
 * @remarks
 * Recursive so that nested content is held to the same formatting rules as the
 * top level - a malformed grandchild is exactly as broken as a malformed root,
 * and just as quiet about it.
 */
const blockNode: z.ZodType<BlockNodeInput, BlockNodeInput> = z.lazy(() =>
  z.object({
    content: blockContent,
    children: z.array(blockNode).optional(),
  })
);

/** Tags to apply, by title, :db/ident, or uuid. */
const tags = z.array(z.string().min(1)).optional();

/**
 * One property value. Core reads it by the property's type (page titles for
 * node properties, `YYYY-MM-DD` for dates, ...); an array holds the values of
 * a many-valued property, so strings are never split.
 */
const propertyValue = z.union([z.string(), z.number(), z.boolean(), z.array(z.string())]);

/** Property values, keyed by property title or :db/ident. */
const propertyMap = z.record(z.string(), propertyValue);

/** Optional property values, for tools where they come with other content. */
const properties = propertyMap.optional();

// search_logseq - query required
export const searchLogseqSchema = z.object({
  query: z.string().min(1, "Search query is required"),
});

// get_page - pageName required
export const getPageSchema = z.object({
  pageName: z.string().min(1, "Page name is required"),
  includeUuids: z.boolean().optional(),
});

// get_block - uuid required
export const getBlockSchema = z.object({
  uuid: z.string().min(1, "UUID is required"),
  includeChildren: z.boolean().optional(),
});

// find_blocks - at least one filter required
export const findBlocksSchema = z
  .object({
    contains: z.string().min(1).optional(),
    pageName: z.string().min(1).optional(),
    tag: z.string().min(1).optional(),
    limit: z.number().int().positive().optional(),
  })
  .refine((data) => data.contains || data.pageName || data.tag, {
    message: "At least one of contains, pageName, or tag is required",
  });

// get_pages - pageNames required
export const getPagesSchema = z.object({
  pageNames: z.array(z.string().min(1)).min(1, "At least one page name is required"),
});

// get_page_with_context - pageName required
export const getPageWithContextSchema = z.object({
  pageName: z.string().min(1, "Page name is required"),
});

// list_pages - no params
export const listPagesSchema = z.object({});

// create_page - pageName required
export const createPageSchema = z.object({
  pageName: z.string().min(1, "Page name is required"),
  content: blockContentOrEmpty.optional(),
  tags,
  properties,
  blocks: z.array(blockNode).optional(),
});

// delete_page - pageName required; force only matters for a tag
export const deletePageSchema = z.object({
  pageName: z.string().min(1, "Page name is required"),
  force: z.boolean().optional(),
});

// rename_page - both titles required
export const renamePageSchema = z.object({
  oldName: z.string().min(1, "Old page name is required"),
  newName: z.string().min(1, "New page name is required"),
});

// list_deleted_pages - no params
export const listDeletedPagesSchema = z.object({});

// restore_page - pageName required
export const restorePageSchema = z.object({
  pageName: z.string().min(1, "Page name is required"),
});

/**
 * purge_page - pageName plus an explicit `confirm: true`, and an opt-in for
 * erasing the pages nested under it.
 *
 * @remarks
 * Purging cannot be undone, so the confirmation is a literal `true` rather
 * than a boolean defaulting to false: a client that leaves it out, or sends
 * "yes", is refused before anything reaches Logseq. `includeNestedPages` is a
 * strict boolean for the same reason: "false" must not read as consent.
 */
export const purgePageSchema = z.object({
  pageName: z.string().min(1, "Page name is required"),
  confirm: z.literal(true, {
    message: "confirm must be true - purging erases the page permanently and cannot be undone",
  }),
  includeNestedPages: z.boolean().optional(),
});

/**
 * A block goes on a page or under a parent block, never both.
 *
 * @remarks
 * Accepting both would mean quietly dropping one destination - the same class
 * of silent misfire the content rules exist to catch.
 */
const oneDestination = <
  T extends z.ZodType<{ pageName?: string | undefined; parentBlockUuid?: string | undefined }>,
>(
  schema: T
) =>
  schema
    .refine((data) => data.pageName || data.parentBlockUuid, {
      message: "Either pageName or parentBlockUuid must be provided",
    })
    .refine((data) => !(data.pageName && data.parentBlockUuid), {
      message: "Provide either pageName or parentBlockUuid, not both",
    });

// create_block - content required, exactly one of pageName or parentBlockUuid
export const createBlockSchema = oneDestination(
  z.object({
    content: blockContent,
    pageName: z.string().min(1).optional(),
    parentBlockUuid: z.string().min(1).optional(),
    tags,
    properties,
  })
);

// update_block - uuid required, plus content and/or properties
export const updateBlockSchema = z
  .object({
    uuid: z.string().min(1, "UUID is required"),
    content: blockContentOrEmpty.optional(),
    properties,
  })
  .refine((data) => data.content !== undefined || data.properties !== undefined, {
    message: "Either content or properties must be provided",
  });

// delete_block - uuid required
export const deleteBlockSchema = z.object({
  uuid: z.string().min(1, "UUID is required"),
});

/**
 * move_block - uuid required, plus a target block with a position, or a page.
 *
 * @remarks
 * A position given with a page is refused rather than ignored: dropping it
 * would put the block somewhere other than where the caller asked.
 *
 * The position checks only apply once exactly one destination is given.
 * With both, "not both" is the one error: a second one about `position`
 * would point the caller at the destination they are about to drop.
 */
export const moveBlockSchema = z
  .object({
    uuid: z.string().min(1, "UUID is required"),
    targetBlockUuid: z.string().min(1).optional(),
    position: z.enum(MOVE_BLOCK_POSITIONS).optional(),
    pageName: z.string().min(1).optional(),
  })
  .refine((data) => data.targetBlockUuid || data.pageName, {
    message: "Either targetBlockUuid or pageName must be provided",
  })
  .refine((data) => !(data.targetBlockUuid && data.pageName), {
    message: "Provide either targetBlockUuid or pageName, not both",
  })
  .refine((data) => !data.targetBlockUuid || data.pageName || data.position, {
    message: `position is required with targetBlockUuid (one of ${MOVE_BLOCK_POSITIONS.join(", ")})`,
    path: ["position"],
  })
  .refine((data) => !(data.pageName && data.position && !data.targetBlockUuid), {
    message:
      "position only applies with targetBlockUuid: a move to pageName always goes to the end " +
      "of the page's top level",
    path: ["position"],
  });

// query_logseq - query required
export const queryLogseqSchema = z.object({
  query: z.string().min(1, "Query is required"),
});

// get_current_graph - no params
export const getCurrentGraphSchema = z.object({});

// get_graph_stats - no params
export const getGraphStatsSchema = z.object({});

// find_missing_pages - all optional
export const findMissingPagesSchema = z.object({
  minReferences: z.number().int().positive().optional(),
});

// find_pages_by_properties - all optional but at least one filter recommended
export const findPagesByPropertiesSchema = z.object({
  properties: z.record(z.string(), z.string()).optional(),
  missingProperties: z.array(z.string()).optional(),
  limit: z.number().int().positive().optional(),
});

// find_orphan_pages - all optional
export const findOrphanPagesSchema = z.object({
  tag: z.string().optional(),
  includeJournals: z.boolean().optional(),
  limit: z.number().int().positive().optional(),
});

// update_page_properties - pageName and properties required
export const updatePagePropertiesSchema = z.object({
  pageName: z.string().min(1, "Page name is required"),
  properties: propertyMap.refine((obj) => Object.keys(obj).length > 0, {
    message: "At least one property is required",
  }),
});

// create_blocks - blocks required, plus exactly one of pageName or parentBlockUuid
export const createBlocksSchema = oneDestination(
  z.object({
    pageName: z.string().min(1).optional(),
    parentBlockUuid: z.string().min(1).optional(),
    blocks: z.array(blockNode).min(1, "At least one block is required"),
  })
);
