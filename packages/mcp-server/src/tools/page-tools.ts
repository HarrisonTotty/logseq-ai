/**
 * Page and block tool definitions.
 * @module
 */

import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { MOVE_BLOCK_POSITIONS } from "@logseq-ai/core";
import { CONTENT_RULES } from "./content-rules.js";

/** Shared schema for a node in a block tree. */
const blockNodeSchema = {
  type: "object" as const,
  properties: {
    content: {
      type: "string",
      description: `Text for this block (one logical unit - one heading, paragraph, or list item). ${CONTENT_RULES}`,
    },
    children: {
      type: "array",
      description: "Child blocks nested under this block",
    },
  },
  required: ["content"],
};

/** Shared schema for a tag list. */
const tagsSchema = {
  type: "array" as const,
  items: { type: "string" as const },
  description:
    "Tags to apply, by title (e.g. 'Person'), :db/ident, or uuid. " +
    "Tags are how DB graphs classify nodes - they replace the file-graph 'type:: #person' convention.",
};

/**
 * JSON schema of one property value. Core reads it by the property's type
 * (`PropertyValueInput`); an array holds the values of a many-valued property.
 */
const propertyValueSchema = {
  anyOf: [
    { type: "string" as const },
    { type: "number" as const },
    { type: "boolean" as const },
    { type: "array" as const, items: { type: "string" as const } },
  ],
};

/** How property values are read, shared by every tool that writes them. */
const PROPERTY_VALUE_RULES =
  "Each value follows its property's type: a node property takes page titles, " +
  "'[[Title]]' or uuids of EXISTING pages or blocks (pages are never created; if the " +
  "property has allowed tags, each page must carry one of them or a tag that extends " +
  "one; a block is shown in reads as 'text ((uuid))' - pass the uuid); a date property " +
  "takes 'YYYY-MM-DD' (linked to that day's journal page) or an existing journal page's " +
  "title, '[[Dec 9th, 2026]]' as reads show it; a checkbox takes true/false; a number " +
  "takes a number; a datetime takes 'YYYY-MM-DD' (UTC midnight), an ISO 8601 date and " +
  "time with Z or an offset ('2026-12-09T15:30Z', as reads show it) or epoch " +
  "milliseconds. Give several values of a many-valued property as an " +
  "array - a string is never split on commas. Each property given is set to exactly the " +
  "value(s) given, except built-ins such as Alias and Tags, whose values are added to the " +
  "existing ones; an empty string clears it. A value that cannot be used fails the whole " +
  "call before anything is written.";

/** Shared schema for a property map. */
const propertiesSchema = {
  type: "object" as const,
  description:
    "Property values keyed by property title or :db/ident. Example: { Team: 'Platform', " +
    "memberOf: ['MLOps', 'SRE'], Started: '2026-01-05', Active: true, Level: 3 }. " +
    "In DB graphs properties are structured fields, not 'key:: value' text. " +
    `${PROPERTY_VALUE_RULES} ` +
    "An unknown title creates a new text property in the user namespace, so check spelling.",
  additionalProperties: propertyValueSchema,
};

/**
 * How reads lay out a block's properties.
 *
 * @remarks
 * Shared so every tool that returns an outline says the same thing. The
 * marker matters: without it a block's properties read as its children.
 */
const PROPERTY_LINES_NOTE =
  "A block's own properties (e.g. a meeting's attendees, a task's status and deadline) " +
  "appear on the lines right under it, indented and prefixed with '·' - they belong to that " +
  "block and are not child blocks; further lines of a multi-line value start with '|'.";

/** Leaves Logseq's bookkeeping out of every outline. */
const INTERNAL_PROPERTIES_NOTE = "Logseq's internal bookkeeping properties are left out.";

/** {@link PROPERTY_LINES_NOTE} for the page reads, which see blocks under a value. */
const BLOCK_PROPERTIES_NOTE =
  `${PROPERTY_LINES_NOTE} ` +
  "Blocks written under a text value are listed under its '·' line (for a page property, " +
  `that line opens the outline). ${INTERNAL_PROPERTIES_NOTE}`;

/**
 * {@link PROPERTY_LINES_NOTE} for `get_block`.
 *
 * @remarks
 * Logseq's `getBlock` leaves value blocks, and whatever sits under them, out
 * of a block's children, so get_block cannot list blocks written under a
 * value the way the page reads do.
 */
const GET_BLOCK_PROPERTIES_NOTE =
  `${PROPERTY_LINES_NOTE} ` +
  "Blocks written under one of the block's text values are not returned by get_block; " +
  "read them with get_page. Given the uuid of a property value itself (find_blocks and " +
  "search_logseq can return one), get_block shows the value as a block with the blocks " +
  "under it, after a line naming its property, e.g. 'Value of the \"Location\" property:'. " +
  INTERNAL_PROPERTIES_NOTE;

export const pageTools: Tool[] = [
  {
    name: "search_logseq",
    description: "Search for pages and blocks in Logseq matching a query string",
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "Search query to find pages and blocks",
        },
      },
      required: ["query"],
    },
  },
  {
    name: "get_page",
    description:
      "Get a Logseq page by name or uuid as plain text. A page with tags or properties " +
      "starts with a 'Properties:' section - one 'Title: value' line per property, links to " +
      "pages as [[Title]] and to blocks as 'text ((uuid))' - followed by 'Blocks:' and the " +
      "block outline. " +
      `${BLOCK_PROPERTIES_NOTE} ` +
      "Set includeUuids when you intend to edit: each block line then ends with its " +
      "uuid, ready for update_block, delete_block, or create_blocks (parentBlockUuid). " +
      "Property lines carry no uuid: change properties with update_page_properties or " +
      "update_block's 'properties', not by editing block text.",
    inputSchema: {
      type: "object",
      properties: {
        pageName: {
          type: "string",
          description: "Name or uuid of the page to retrieve",
        },
        includeUuids: {
          type: "boolean",
          description:
            "Append each block's uuid to its line as ((uuid)) so blocks can be targeted " +
            "in follow-up edit calls (default: false)",
        },
      },
      required: ["pageName"],
    },
  },
  {
    name: "get_block",
    description:
      "Get a single block by uuid, rendered as an indented outline with its children. " +
      "Each block line ends with that block's uuid as ((uuid)), for follow-up update_block, " +
      "delete_block, or create_blocks (parentBlockUuid) calls. " +
      `${GET_BLOCK_PROPERTIES_NOTE} ` +
      "Cheaper than re-reading the whole page to inspect one subtree.",
    inputSchema: {
      type: "object",
      properties: {
        uuid: {
          type: "string",
          description: "UUID of the block to retrieve",
        },
        includeChildren: {
          type: "boolean",
          description: "Include the block's nested children (default: true)",
        },
      },
      required: ["uuid"],
    },
  },
  {
    name: "find_blocks",
    description:
      "Find blocks by content text, page, and/or tag - a structured alternative to " +
      "query_logseq with value escaping and recycle-bin filtering handled automatically. " +
      "Returns each block's uuid, text, and page. At least one filter is required. " +
      "Note: text matching runs on stored text, where page links are stored as uuids - " +
      "to find references TO a page, use find_related_pages or get_block_backlinks.",
    inputSchema: {
      type: "object",
      properties: {
        contains: {
          type: "string",
          description: "Case-insensitive substring the block text must contain",
        },
        pageName: {
          type: "string",
          description: "Only blocks on this page, by title or uuid",
        },
        tag: {
          type: "string",
          description:
            "Only blocks carrying this tag, by title or :db/ident " +
            "(e.g. 'Task' or ':logseq.class/Task')",
        },
        limit: {
          type: "number",
          description: "Maximum number of results (default: 50)",
        },
      },
    },
  },
  {
    name: "get_pages",
    description:
      "Get multiple pages in a single batch. More efficient than repeated get_page calls. " +
      "Returns existence, content (the block outline) and properties (tags and properties " +
      "keyed by property title) for each. " +
      "Missing pages come back with exists=false rather than erroring.",
    inputSchema: {
      type: "object",
      properties: {
        pageNames: {
          type: "array",
          items: { type: "string" },
          description: "Page names to retrieve",
        },
      },
      required: ["pageNames"],
    },
  },
  {
    name: "get_page_with_context",
    description:
      "Get a page along with its backlinks (pages linking TO it) and forward links " +
      "(pages it links TO), plus its content and properties, in a single call. " +
      "Properties (tags included) are listed by title; the content is the block outline. " +
      `${BLOCK_PROPERTIES_NOTE} ` +
      "Useful for understanding a page's role in the graph.",
    inputSchema: {
      type: "object",
      properties: {
        pageName: {
          type: "string",
          description: "Name of the page to retrieve with context",
        },
      },
      required: ["pageName"],
    },
  },
  {
    name: "list_pages",
    description:
      "List the graph's content pages. Excludes journals, tags, properties, " +
      "Logseq's built-in schema pages, and anything in the recycle bin.",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
  {
    name: "create_page",
    description:
      "Create a page, optionally with tags, properties and structured blocks in one call. " +
      "Logseq is an outliner: every bullet is a block. 'content' creates a first block; " +
      "'blocks' adds a hierarchy after it. " +
      "Use 'tags' and 'properties' for metadata - DB graphs store those as structured fields, " +
      "not as 'key:: value' text in the first block.",
    inputSchema: {
      type: "object",
      properties: {
        pageName: {
          type: "string",
          description: "Name of the page to create",
        },
        content: {
          type: "string",
          description: `Text for an initial block on the page. One logical unit. ${CONTENT_RULES}`,
        },
        tags: tagsSchema,
        properties: propertiesSchema,
        blocks: {
          type: "array",
          description:
            "Blocks to add after the initial content, each optionally with nested children. " +
            "Example: [{content: '## Overview', children: [{content: 'Description'}]}]",
          items: blockNodeSchema,
        },
      },
      required: ["pageName"],
    },
  },
  {
    name: "delete_page",
    description:
      "Delete a page. Logseq moves it to the recycle bin rather than erasing it, " +
      "so it can be restored with restore_page. While it sits in the bin, its title " +
      "cannot be reused by create_page; purge_page erases it for good and frees the title. " +
      "A tag is not recycled: Logseq erases it for good and takes it off every page and " +
      "block that carries it, so deleting a tag is refused while any node (recycled ones " +
      "included) still carries it, unless force is true. Properties are refused here: use " +
      "delete_property. The page is read back afterwards and the reply says whether it was " +
      "recycled or erased; built-in pages are refused, and a title several entities share " +
      "needs the uuid.",
    inputSchema: {
      type: "object",
      properties: {
        pageName: {
          type: "string",
          description: "Title or uuid of the page or tag to delete",
        },
        force: {
          type: "boolean",
          description:
            "Only for a tag: delete it even though pages or blocks still carry it, which " +
            "takes it off all of them for good (default: false)",
        },
      },
      required: ["pageName"],
    },
  },
  {
    name: "rename_page",
    description:
      "Rename a page, tag or property, keeping its uuid, blocks, values and incoming " +
      "references intact (DB graphs store references by uuid, so links follow the " +
      "rename). Tags and properties are pages in DB graphs, so this is also how to " +
      "rename a tag or a property; a property keeps its ident and every value. " +
      "If several entities share the title (e.g. a page and a tag), pass the uuid of " +
      "the one to rename. Built-in pages, tags and properties cannot be renamed. " +
      "Fails if the new title is already held by a live or recycled page, tag or property.",
    inputSchema: {
      type: "object",
      properties: {
        oldName: {
          type: "string",
          description:
            "Current title of the page, tag or property - or its uuid, to pick one " +
            "when several share the title",
        },
        newName: {
          type: "string",
          description: "New title",
        },
      },
      required: ["oldName", "newName"],
    },
  },
  {
    name: "list_deleted_pages",
    description:
      "List pages in Logseq's recycle bin, most recently deleted first. " +
      "A recycled page blocks its title from reuse until it is restored (restore_page) " +
      "or erased for good (purge_page).",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
  {
    name: "restore_page",
    description:
      "Restore a page from Logseq's recycle bin, by title or uuid. The page and its " +
      "blocks become visible again and its title becomes reusable. " +
      "Also repairs a page an earlier restore left parented to the hidden Recycle page. " +
      "Fails if a live page now holds the same title.",
    inputSchema: {
      type: "object",
      properties: {
        pageName: {
          type: "string",
          description: "Title or uuid of the recycled page to restore",
        },
      },
      required: ["pageName"],
    },
  },
  {
    name: "purge_page",
    description:
      "Permanently erase a page or journal that is already in Logseq's recycle " +
      "bin, so its title can be reused at once (otherwise Logseq keeps it reserved " +
      "until it erases the bin's contents itself after 30 days). Removes the page and its " +
      "blocks. This CANNOT be undone - restore_page will no longer find it. Only pages " +
      "already in the bin are accepted: delete a live page with delete_page first. " +
      "Requires confirm: true. If several recycled entities share the title, pass the uuid " +
      "shown by list_deleted_pages. Tags and properties never get there: Logseq erases them " +
      "when they are deleted. Pages nested under it (namespace pages such as " +
      '"Projects/Alpha" under "Projects", pages outlined under it in the Library) are ' +
      "erased with it even though they are not in the bin and still show up as live; the " +
      "call refuses and names them unless includeNestedPages is true.",
    inputSchema: {
      type: "object",
      properties: {
        pageName: {
          type: "string",
          description: "Title or uuid of the recycled page to erase",
        },
        confirm: {
          type: "boolean",
          enum: [true],
          description:
            "Must be true: confirms the page is to be erased permanently, with no way back",
        },
        includeNestedPages: {
          type: "boolean",
          description:
            "Also erase the pages nested under it, which are not in the recycle bin " +
            "themselves (default false: refuse and name them)",
        },
      },
      required: ["pageName", "confirm"],
    },
  },
  {
    name: "create_block",
    description:
      "Create a SINGLE block. For several blocks use create_blocks - it is more efficient. " +
      "Each block is one bullet in an outliner and should hold ONE logical unit. " +
      "Do NOT put multiple headings or a markdown list in one block; " +
      "create a heading block then add children under it via parentBlockUuid.",
    inputSchema: {
      type: "object",
      properties: {
        content: {
          type: "string",
          description: `Text for the block - one heading, one paragraph, or one list item. ${CONTENT_RULES}`,
        },
        pageName: {
          type: "string",
          description:
            "Page to append the block to as a top-level block " +
            "(exactly one of pageName or parentBlockUuid)",
        },
        parentBlockUuid: {
          type: "string",
          description:
            "Parent block to nest under as a child (exactly one of pageName or " +
            "parentBlockUuid). Use for hierarchy - e.g. list items under a heading block.",
        },
        tags: tagsSchema,
        properties: propertiesSchema,
      },
      required: ["content"],
    },
  },
  {
    name: "update_block",
    description:
      "Update a block's text and/or properties. At least one of 'content' or 'properties' " +
      "must be given. Same content rules as create_block: one logical unit per block.",
    inputSchema: {
      type: "object",
      properties: {
        uuid: {
          type: "string",
          description: "UUID of the block to update",
        },
        content: {
          type: "string",
          description: `New text for the block - one logical unit. ${CONTENT_RULES}`,
        },
        properties: propertiesSchema,
      },
      required: ["uuid"],
    },
  },
  {
    name: "delete_block",
    description: "Delete a block and its children",
    inputSchema: {
      type: "object",
      properties: {
        uuid: {
          type: "string",
          description: "UUID of the block to delete",
        },
      },
      required: ["uuid"],
    },
  },
  {
    name: "move_block",
    description:
      "Move a block, together with its children, to a new place: before or after another " +
      "block, nested under it as its first or last child, or to the end of a page's top level. " +
      "Give exactly one of targetBlockUuid (with position) or pageName. The block keeps its " +
      "uuid, text, properties and references, and can move between pages. Refuses to move a " +
      "block into its own subtree. The new position is read back from the graph and reported.",
    inputSchema: {
      type: "object",
      properties: {
        uuid: {
          type: "string",
          description: "UUID of the block to move; its children move with it",
        },
        targetBlockUuid: {
          type: "string",
          description:
            "UUID of the block to move relative to (exactly one of targetBlockUuid or " +
            "pageName). Requires position.",
        },
        position: {
          type: "string",
          enum: [...MOVE_BLOCK_POSITIONS],
          description:
            "Where to put the block relative to targetBlockUuid: 'before' or 'after' make it " +
            "the target's sibling; 'firstChild' or 'lastChild' nest it under the target. " +
            "Only valid with targetBlockUuid.",
        },
        pageName: {
          type: "string",
          description:
            "Title or uuid of a page: moves the block to the end of the page's top level " +
            "(exactly one of targetBlockUuid or pageName). To put it at the top of a page, " +
            "use position 'before' with the page's first block instead.",
        },
      },
      required: ["uuid"],
    },
  },
  {
    name: "query_logseq",
    description:
      "Run a Datalog query against the Logseq database, for anything the other tools don't cover. " +
      "DB graphs (Logseq 2.x) store block text in :block/title - :block/content and :block/marker " +
      "no longer exist. Tasks are blocks tagged :logseq.class/Task with a " +
      ":logseq.property/status reference. Query parameters (:in) are not supported over the " +
      "HTTP bridge, so inline any values into the query text.",
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description:
            "Datalog query. Example: '[:find (pull ?b [:block/uuid :block/title]) " +
            ":where [?b :block/tags ?t] [?t :db/ident :logseq.class/Task]]'",
        },
      },
      required: ["query"],
    },
  },
  {
    name: "get_current_graph",
    description: "Get information about the currently open Logseq graph",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
  {
    name: "get_graph_stats",
    description:
      "Summarize the graph: total content pages, page counts per tag, journal count, " +
      "task count, orphan pages (nothing links to them or points at them through a property) " +
      "and empty referenced pages. Useful for a health overview.",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
  {
    name: "find_missing_pages",
    description:
      "Find pages that are referenced but still empty - stubs someone meant to fill in. " +
      "Note that DB graphs create a real page as soon as you write [[Something]], so there are " +
      "no dangling references; an empty referenced page is the equivalent signal. " +
      "A reference is a text link or a property value pointing at the page (node or date " +
      "properties, page tags, assignees); aliases do not count, since an alias page is " +
      "meant to stay empty. Sorted by reference count.",
    inputSchema: {
      type: "object",
      properties: {
        minReferences: {
          type: "number",
          description: "Minimum number of referencing pages to include one (default: 1)",
        },
      },
    },
  },
  {
    name: "find_pages_by_properties",
    description:
      "Find pages by property values, and/or find pages missing certain properties. " +
      "Useful for spotting incomplete pages (e.g. Person pages with no Job title).",
    inputSchema: {
      type: "object",
      properties: {
        properties: {
          type: "object",
          description:
            "Properties to match, keyed by property title. Example: { Team: 'Platform' }",
          additionalProperties: { type: "string" },
        },
        missingProperties: {
          type: "array",
          items: { type: "string" },
          description: "Properties that must be ABSENT. Example: ['Job title', 'Email']",
        },
        limit: {
          type: "number",
          description: "Maximum number of results (default: 100)",
        },
      },
    },
  },
  {
    name: "find_orphan_pages",
    description:
      "Find pages nothing references - often forgotten or disconnected content worth " +
      "linking or cleaning up. A page is referenced when another page links to it in text, " +
      "or when another page or block holds it as a property value: a node or date property " +
      "(e.g. a team page that people's memberOf property points at), an alias, page tags " +
      "or an assignee. A page referencing itself does not count.",
    inputSchema: {
      type: "object",
      properties: {
        tag: {
          type: "string",
          description: "Only include pages carrying this tag (e.g. 'Person', 'Tool')",
        },
        includeJournals: {
          type: "boolean",
          description: "Include journal pages (default: false)",
        },
        limit: {
          type: "number",
          description: "Maximum number of results (default: 100)",
        },
      },
    },
  },
  {
    name: "update_page_properties",
    description:
      "Set property values on an existing page. Properties in DB graphs are structured " +
      "fields on the page entity, not 'key:: value' text in the first block; properties " +
      "not named keep their values. Pass an empty string to clear one. " +
      "A property that doesn't exist yet is created as a text property in the user " +
      "namespace; when a user property and a plugin one share a title, the user one is used. " +
      "Every value is read back afterwards, and any that did not store as sent is reported; " +
      "the reply lists the page's properties by title, as get_page shows them.",
    inputSchema: {
      type: "object",
      properties: {
        pageName: {
          type: "string",
          description: "Name of the page to update",
        },
        properties: {
          type: "object",
          description:
            "Properties to set, keyed by property title or :db/ident. Example: " +
            "{ 'Job title': 'Senior Engineer', memberOf: ['MLOps', 'SRE'], Started: '2026-01-05' }. " +
            PROPERTY_VALUE_RULES,
          additionalProperties: propertyValueSchema,
        },
      },
      required: ["pageName", "properties"],
    },
  },
  {
    name: "create_blocks",
    description:
      "Create multiple blocks at once with parent/child hierarchy, either at the top level " +
      "of a page (pageName) or nested under an existing block (parentBlockUuid). " +
      "MORE EFFICIENT than repeated create_block calls - prefer it for structured content. " +
      "Each array entry becomes one block at the destination and may have nested children. " +
      "Each block's content should still be one logical unit. " +
      "Example: [{content: '## Section', children: [{content: 'Point 1'}, {content: 'Point 2'}]}]",
    inputSchema: {
      type: "object",
      properties: {
        pageName: {
          type: "string",
          description:
            "Page to add the blocks to as top-level blocks, by name or uuid (must already " +
            "exist; exactly one of pageName or parentBlockUuid)",
        },
        parentBlockUuid: {
          type: "string",
          description:
            "Existing block to nest the whole tree under (exactly one of pageName or " +
            "parentBlockUuid). Use for adding a subtree beneath a heading block you " +
            "already created.",
        },
        blocks: {
          type: "array",
          description: "Blocks to create, each optionally with nested children",
          items: blockNodeSchema,
        },
      },
      required: ["blocks"],
    },
  },
];
