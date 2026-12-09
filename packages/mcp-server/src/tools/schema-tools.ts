/**
 * Tag and property schema tool definitions.
 *
 * @remarks
 * In a DB graph tags (classes) and properties are entities with a schema of
 * their own: a tag has parent tags and attached properties, a property has a
 * type, a cardinality and - for node properties - the tags its values must
 * carry. These tools read and edit that schema, and put tags on pages and
 * blocks or take them off; they never create tags or properties implicitly.
 *
 * @module
 */

import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { PROPERTY_TYPE_NAMES } from "../validation/schema-schemas.js";

const includeBuiltIn = {
  type: "boolean" as const,
  description: "Also list Logseq's built-in ones (default: false)",
};

const includePlugin = {
  type: "boolean" as const,
  description:
    "Also list plugin-namespace ones (:plugin.*._test_plugin/...), which API calls such as " +
    "createTag/upsertProperty create (default: false)",
};

const tagList = (what: string) => ({
  type: "array" as const,
  items: { type: "string" as const },
  description: `${what}, by title (case-insensitive) or uuid. They must already exist.`,
});

const propertyList = (what: string) => ({
  type: "array" as const,
  items: { type: "string" as const },
  description: `${what}, by title (case-insensitive), :db/ident or uuid. They must already exist.`,
});

const description = {
  type: "string" as const,
  description: "Description shown on the tag or property page. An empty string clears it.",
};

const propertyType = {
  type: "string" as const,
  enum: [...PROPERTY_TYPE_NAMES],
  description:
    "Value type: default (text; 'text' is accepted too), number, date (a journal page), " +
    "datetime, checkbox, url, or node (a reference to a page or block)",
};

const cardinality = {
  type: "string" as const,
  enum: ["one", "many"],
  description: "Whether a node holds one value or many. checkbox and datetime can only be 'one'.",
};

const nodeTarget = {
  type: "string" as const,
  description:
    "The page, by title (case-insensitive) or uuid, or the block, by uuid. '[[Title]]' and " +
    "'((uuid))' are accepted too. An ambiguous page title is refused; pass the uuid then.",
};

const nodeTags = (what: string) => ({
  type: "array" as const,
  items: { type: "string" as const },
  description:
    `${what}, by title (case-insensitive), ident or uuid; a leading '#' is ignored. They ` +
    `must already exist - unknown tags are refused, never created (use create_tag).`,
});

export const schemaTools: Tool[] = [
  {
    name: "list_tags",
    description:
      "List the graph's tags (classes) with their uuid and ident, parent tags, attached " +
      "properties, description, and how many nodes carry each tag directly. User tags only " +
      "by default.",
    inputSchema: {
      type: "object",
      properties: { includeBuiltIn, includePlugin },
    },
  },
  {
    name: "list_properties",
    description:
      "List the graph's properties with their ident and namespace, type, cardinality, " +
      "allowed tags (node properties), description, and how many nodes hold a value. User " +
      "properties only by default.",
    inputSchema: {
      type: "object",
      properties: { includeBuiltIn, includePlugin },
    },
  },
  {
    name: "create_tag",
    description:
      "Create a tag (class) in the user namespace, optionally extending parent tags, with " +
      "properties attached and a description. Parents and properties must already exist - " +
      "create properties first with create_property. Refuses a title any page, tag or " +
      "property already has.",
    inputSchema: {
      type: "object",
      properties: {
        title: {
          type: "string",
          description: "Title of the new tag, e.g. 'Person'. Must not contain '/', '#' or '[['.",
        },
        parents: tagList("Tags the new tag extends (inherits properties from)"),
        properties: propertyList("Properties to attach to the tag"),
        description,
      },
      required: ["title"],
    },
  },
  {
    name: "update_tag",
    description:
      "Change an existing tag: add or remove parent tags, attach or detach properties, or " +
      "set its description. Removals are applied before additions. Built-in tags can't be " +
      "changed. Every change is read back and verified.",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string", description: "The tag to change, by title or uuid" },
        addParents: tagList("Parent tags to add"),
        removeParents: tagList("Parent tags to remove (must be current parents)"),
        addProperties: propertyList("Properties to attach"),
        removeProperties: propertyList("Properties to detach (must be attached now)"),
        description,
      },
      required: ["title"],
    },
  },
  {
    name: "create_property",
    description:
      "Create a property in the user namespace with its type, cardinality, allowed tags " +
      "(node properties: values must carry one of these tags or a child tag) and description. " +
      "Refuses a title a user property already has. Choose the type carefully: it can only " +
      "be changed later while no node has a value.",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string", description: "Title of the new property, e.g. 'memberOf'" },
        type: propertyType,
        cardinality: { ...cardinality, description: `${cardinality.description} Default: one.` },
        allowedTags: tagList("For node properties: tags a value must carry"),
        description,
      },
      required: ["title", "type"],
    },
  },
  {
    name: "update_property",
    description:
      "Change an existing property's description or allowed tags, or its type or " +
      "cardinality. Logseq's API can't change a user property's type or cardinality, so " +
      "that replaces the property (new ident and uuid, same title, same description, " +
      "allowed tags and tag attachments) and is refused while any node holds a value for it. " +
      "Built-in properties can't be changed.",
    inputSchema: {
      type: "object",
      properties: {
        title: {
          type: "string",
          description: "The property to change, by title, :db/ident or uuid",
        },
        description,
        allowedTags: {
          type: "object",
          description:
            "For node properties: { set: [...] } replaces the allowed tags (an empty list " +
            "clears them); { add: [...], remove: [...] } edits them. Tags by title or uuid.",
          properties: {
            set: tagList("The complete list of allowed tags"),
            add: tagList("Allowed tags to add"),
            remove: tagList("Allowed tags to remove (must be allowed now)"),
          },
        },
        cardinality,
        type: propertyType,
      },
      required: ["title"],
    },
  },
  {
    name: "delete_property",
    description:
      "Delete a user or plugin-namespace property. It is detached from every tag that lists " +
      "it first (built-in tags such as Task are left to Logseq's delete; the result says if " +
      "one still lists it). Refused for built-in properties, and while any node (recycled " +
      "ones included) holds a value for it unless force is true, which removes those values " +
      "first. Every step is read back. Logseq erases a deleted property outright (there is " +
      "no restoring it), so its title is free at once; if it ever moves one to the recycle " +
      "bin instead, the title stays reserved until it is restored or permanently deleted. " +
      "The result says which happened.",
    inputSchema: {
      type: "object",
      properties: {
        title: {
          type: "string",
          description: "The property to delete, by title, :db/ident or uuid",
        },
        force: {
          type: "boolean",
          description:
            "Remove the values nodes hold for the property, then delete it (default: false). " +
            "The removed values are lost.",
        },
      },
      required: ["title"],
    },
  },
  {
    name: "add_tags",
    description:
      "Add existing tags (classes) to a page or block, e.g. tag a page #Person. Tags must " +
      "already exist: an unknown tag fails the whole call and nothing is created - create it " +
      "first with create_tag. Tags the node already has are left alone. Logseq's built-in " +
      "structural tags (Page, Journal, Tag, Property, ...) can't be added. The node's tags " +
      "are read back and verified.",
    inputSchema: {
      type: "object",
      properties: { target: nodeTarget, tags: nodeTags("Tags to add") },
      required: ["target", "tags"],
    },
  },
  {
    name: "remove_tags",
    description:
      "Remove tags from a page or block. Tags the node doesn't have are skipped and reported; " +
      "unknown tags are refused. Logseq's built-in structural tags (Page, Journal, Tag, " +
      "Property, ...) can't be removed. Only the tag goes: if a block's text still contains " +
      "it inline (#Tag), the result says so, because Logseq may add the tag back when that " +
      "text is next saved. The node's tags are read back and verified.",
    inputSchema: {
      type: "object",
      properties: { target: nodeTarget, tags: nodeTags("Tags to remove") },
      required: ["target", "tags"],
    },
  },
];
