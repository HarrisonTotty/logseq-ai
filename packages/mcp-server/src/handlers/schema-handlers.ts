/**
 * Tag and property schema tool handlers.
 * @module
 */

import type {
  LogseqOperations,
  NodeTagsResult,
  PropertyInfo,
  SchemaEntityRef,
  TagInfo,
} from "@logseq-ai/core";
import type { ToolResult } from "../types.js";
import { validate } from "../validation/index.js";
import {
  listTagsSchema,
  listPropertiesSchema,
  createTagSchema,
  updateTagSchema,
  createPropertySchema,
  updatePropertySchema,
  deletePropertySchema,
  nodeTagsSchema,
} from "../validation/schema-schemas.js";

/** Joins entity titles for display. */
function titles(refs: SchemaEntityRef[]): string {
  return refs.map((ref) => ref.title).join(", ");
}

/** `default` is what Logseq stores; the UI calls it Text. */
function typeLabel(type: string): string {
  return type === "default" ? "text" : type;
}

/** Renders a tag as a heading line plus indented details. */
export function renderTag(tag: TagInfo): string[] {
  const count = tag.taggedCount === undefined ? "" : ` — ${tag.taggedCount} tagged`;
  const lines = [
    `**${tag.title}**${count}`,
    `  uuid: ${tag.uuid}, ident: ${tag.ident} (${tag.namespace})`,
  ];
  if (tag.parents.length > 0) lines.push(`  extends: ${titles(tag.parents)}`);
  if (tag.properties.length > 0) lines.push(`  properties: ${titles(tag.properties)}`);
  if (tag.description) lines.push(`  description: ${tag.description}`);
  return lines;
}

/** Renders a property as a heading line plus indented details. */
export function renderProperty(property: PropertyInfo): string[] {
  const usage = property.usageCount === undefined ? "" : ` — used by ${property.usageCount}`;
  const lines = [
    `**${property.title}** — ${typeLabel(property.type)}, ${property.cardinality}${usage}`,
    `  uuid: ${property.uuid}, ident: ${property.ident} (${property.namespace})`,
  ];
  if (property.allowedTags.length > 0) {
    lines.push(`  allowed tags: ${titles(property.allowedTags)}`);
  }
  if (property.description) lines.push(`  description: ${property.description}`);
  return lines;
}

/** Hint for an empty listing, naming the filters that hid things. */
function emptyHint(
  kind: "tags" | "properties",
  includeBuiltIn?: boolean,
  plugin?: boolean
): string {
  const hidden = [!includeBuiltIn && "includeBuiltIn", !plugin && "includePlugin"].filter(Boolean);
  return (
    `No ${kind} found.` +
    (hidden.length > 0 ? ` Built-in and plugin ones are hidden; pass ${hidden.join(" or ")}.` : "")
  );
}

const text = (lines: string[]): ToolResult => ({
  content: [{ type: "text", text: lines.join("\n") }],
});

/** Renders the outcome of add_tags or remove_tags. */
export function renderNodeTags(result: NodeTagsResult, mode: "add" | "remove"): string[] {
  const { node } = result;
  const label =
    node.kind === "page" ? `page "${node.title}" (uuid ${node.uuid})` : `block ${node.uuid}`;
  const adding = mode === "add";
  return [
    result.changed.length > 0
      ? `✅ ${adding ? "Added" : "Removed"} ${titles(result.changed)} ` +
        `${adding ? "to" : "from"} ${label}`
      : `ℹ️ Nothing changed on ${label}`,
    ...(result.unchanged.length > 0
      ? [`${adding ? "Already tagged" : "Not tagged with"}: ${titles(result.unchanged)}`]
      : []),
    `Tags now: ${result.tags.length > 0 ? titles(result.tags) : "(none)"}`,
    ...result.notes.map((note) => `⚠️ ${note}`),
  ];
}

export async function handleSchemaTools(
  ops: LogseqOperations,
  name: string,
  args: Record<string, unknown> | undefined
): Promise<ToolResult | null> {
  switch (name) {
    case "list_tags": {
      const { includeBuiltIn, includePlugin } = validate(listTagsSchema, args);
      const tags = await ops.listTags({ includeBuiltIn, includePlugin });
      if (tags.length === 0) return text([emptyHint("tags", includeBuiltIn, includePlugin)]);
      return text([`🏷️ ${tags.length} tags:`, ``, ...tags.flatMap(renderTag)]);
    }

    case "list_properties": {
      const { includeBuiltIn, includePlugin } = validate(listPropertiesSchema, args);
      const properties = await ops.listProperties({ includeBuiltIn, includePlugin });
      if (properties.length === 0) {
        return text([emptyHint("properties", includeBuiltIn, includePlugin)]);
      }
      return text([
        `🔧 ${properties.length} properties:`,
        ``,
        ...properties.flatMap(renderProperty),
      ]);
    }

    case "create_tag": {
      const { title, parents, properties, description } = validate(createTagSchema, args);
      const tag = await ops.createTag({
        title,
        ...(parents && { parents }),
        ...(properties && { properties }),
        ...(description !== undefined && { description }),
      });
      return text([`✅ Created tag "${tag.title}"`, ...renderTag(tag)]);
    }

    case "update_tag": {
      const input = validate(updateTagSchema, args);
      const tag = await ops.updateTag({
        title: input.title,
        ...(input.addParents && { addParents: input.addParents }),
        ...(input.removeParents && { removeParents: input.removeParents }),
        ...(input.addProperties && { addProperties: input.addProperties }),
        ...(input.removeProperties && { removeProperties: input.removeProperties }),
        ...(input.description !== undefined && { description: input.description }),
      });
      return text([`✅ Updated tag "${tag.title}"`, ...renderTag(tag)]);
    }

    case "create_property": {
      const { title, type, cardinality, allowedTags, description } = validate(
        createPropertySchema,
        args
      );
      const property = await ops.createProperty({
        title,
        type,
        ...(cardinality && { cardinality }),
        ...(allowedTags && { allowedTags }),
        ...(description !== undefined && { description }),
      });
      return text([`✅ Created property "${property.title}"`, ...renderProperty(property)]);
    }

    case "update_property": {
      const input = validate(updatePropertySchema, args);
      const allowedTags = input.allowedTags && {
        ...(input.allowedTags.set && { set: input.allowedTags.set }),
        ...(input.allowedTags.add && { add: input.allowedTags.add }),
        ...(input.allowedTags.remove && { remove: input.allowedTags.remove }),
      };
      const result = await ops.updateProperty({
        title: input.title,
        ...(input.description !== undefined && { description: input.description }),
        ...(allowedTags && { allowedTags }),
        ...(input.cardinality && { cardinality: input.cardinality }),
        ...(input.type && { type: input.type }),
      });
      return text([
        `✅ Updated property "${result.property.title}"`,
        ...renderProperty(result.property),
        ...(result.replaced
          ? [
              ``,
              `Replaced: the old property (uuid ${result.replaced.uuid}, ${result.replaced.ident}) ` +
                `was renamed "${result.replaced.title}" and deleted. Use the new uuid from now on.`,
            ]
          : []),
        ...result.notes.map((note) => `⚠️ ${note}`),
      ]);
    }

    case "delete_property": {
      const { title, force } = validate(deletePropertySchema, args);
      const result = await ops.deleteProperty({ title, ...(force !== undefined && { force }) });
      const { property } = result;
      return text([
        `🗑️ Deleted property "${property.title}" (uuid ${property.uuid}, ${property.ident})`,
        ...(result.removedValues > 0
          ? [`Removed its values from ${result.removedValues} node(s).`]
          : []),
        ...(result.detachedFrom.length > 0
          ? [`Detached it from tags: ${titles(result.detachedFrom)}`]
          : []),
        result.outcome === "recycled"
          ? `It is in the recycle bin, so the title "${property.title}" stays reserved until ` +
            `it is restored or permanently deleted.`
          : `Logseq erased it rather than moving it to the recycle bin, so the title ` +
            `"${property.title}" is free again.`,
        ...result.notes.map((note) => `⚠️ ${note}`),
      ]);
    }

    case "add_tags": {
      const { target, tags } = validate(nodeTagsSchema, args);
      return text(renderNodeTags(await ops.addTags({ target, tags }), "add"));
    }

    case "remove_tags": {
      const { target, tags } = validate(nodeTagsSchema, args);
      return text(renderNodeTags(await ops.removeTags({ target, tags }), "remove"));
    }

    default:
      return null;
  }
}
