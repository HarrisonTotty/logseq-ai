/**
 * Validation schemas for page and block tools.
 * @module
 */

import { z } from "zod";

/**
 * Rejects Roam-style piped links.
 *
 * Logseq has no `[[Page|label]]` syntax. It stores the whole string as the
 * page title, so the reference silently dangles instead of failing. Caught here
 * because a dangling ref is invisible until someone looks for the backlink.
 */
const PIPED_LINK = /\[\[[^\][]*\|[^\][]*\]\]/;

const noPipedLink = <T extends z.ZodType<string>>(schema: T) =>
  schema.refine((text) => !PIPED_LINK.test(text), {
    message:
      "Logseq does not support [[Page|label]]. Write [[Page]], " +
      "or [label]([[Page]]) to show different link text.",
  });

/** Text of a single block. */
const blockContent = noPipedLink(z.string().min(1, "Block content is required"));

// Block node schema - children validation is shallow (Zod recursive types are complex)
// The actual recursive structure is validated by the core library
const blockNode = z.object({
  content: blockContent,
  children: z.array(z.unknown()).optional(),
});

/** Tags to apply, by title, :db/ident, or uuid. */
const tags = z.array(z.string().min(1)).optional();

/** Property values, keyed by property title or :db/ident. */
const properties = z.record(z.string(), z.string()).optional();

// search_logseq - query required
export const searchLogseqSchema = z.object({
  query: z.string().min(1, "Search query is required"),
});

// get_page - pageName required
export const getPageSchema = z.object({
  pageName: z.string().min(1, "Page name is required"),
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
  content: noPipedLink(z.string()).optional(),
  tags,
  properties,
  blocks: z.array(blockNode).optional(),
});

// delete_page - pageName required
export const deletePageSchema = z.object({
  pageName: z.string().min(1, "Page name is required"),
});

// create_block - content required, one of pageName or parentBlockUuid
export const createBlockSchema = z
  .object({
    content: blockContent,
    pageName: z.string().optional(),
    parentBlockUuid: z.string().optional(),
    tags,
    properties,
  })
  .refine((data) => data.pageName || data.parentBlockUuid, {
    message: "Either pageName or parentBlockUuid must be provided",
  });

// update_block - uuid required, plus content and/or properties
export const updateBlockSchema = z
  .object({
    uuid: z.string().min(1, "UUID is required"),
    content: noPipedLink(z.string()).optional(),
    properties,
  })
  .refine((data) => data.content !== undefined || data.properties !== undefined, {
    message: "Either content or properties must be provided",
  });

// delete_block - uuid required
export const deleteBlockSchema = z.object({
  uuid: z.string().min(1, "UUID is required"),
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
  properties: z.record(z.string(), z.string()).refine((obj) => Object.keys(obj).length > 0, {
    message: "At least one property is required",
  }),
});

// create_blocks - pageName and blocks required
export const createBlocksSchema = z.object({
  pageName: z.string().min(1, "Page name is required"),
  blocks: z.array(blockNode).min(1, "At least one block is required"),
});
