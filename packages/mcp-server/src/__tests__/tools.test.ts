/**
 * Tests for the tool registry.
 *
 * These are wiring invariants rather than behaviour: a tool that is advertised
 * over MCP but has no handler case is invisible until a client calls it and
 * gets "Unknown tool". These tests catch that at build time instead.
 */

import { describe, it, expect } from "vitest";
import {
  TASK_STATUSES,
  TASK_PRIORITIES,
  MOVE_BLOCK_POSITIONS,
  USER_PROPERTY_TYPES,
} from "@logseq-ai/core";
import { tools } from "../tools/index.js";
import { pageTools } from "../tools/page-tools.js";
import { taskTools } from "../tools/task-tools.js";
import { journalTools } from "../tools/journal-tools.js";
import { templateTools } from "../tools/template-tools.js";
import { schemaTools } from "../tools/schema-tools.js";
import { handleToolCall } from "../handlers/index.js";
import { makeStubOps } from "./stub-ops.js";

/** Shape of a JSON Schema object as used in tool definitions. */
type InputSchema = {
  type: string;
  properties?: Record<string, { type?: unknown; enum?: unknown[]; description?: string }>;
  required?: string[];
};

const schemaOf = (name: string): InputSchema => {
  const tool = tools.find((t) => t.name === name);
  if (!tool) throw new Error(`no such tool: ${name}`);
  return tool.inputSchema as InputSchema;
};

describe("Tool registry", () => {
  it("aggregates every domain's tools", () => {
    expect(tools).toHaveLength(
      pageTools.length +
        taskTools.length +
        journalTools.length +
        templateTools.length +
        schemaTools.length
    );
  });

  it("has no duplicate tool names", () => {
    const names = tools.map((t) => t.name);
    expect(new Set(names).size).toBe(names.length);
  });

  it("names every tool in snake_case", () => {
    for (const tool of tools) {
      expect(tool.name).toMatch(/^[a-z][a-z0-9_]*$/);
    }
  });

  it("gives every tool a description", () => {
    for (const tool of tools) {
      expect(tool.description, `${tool.name} has no description`).toBeTruthy();
    }
  });

  it("declares an object input schema for every tool", () => {
    for (const tool of tools) {
      const schema = tool.inputSchema as InputSchema;
      expect(schema.type, `${tool.name} schema is not an object`).toBe("object");
      expect(schema.properties, `${tool.name} has no properties`).toBeDefined();
    }
  });

  it("only marks properties required if they are declared", () => {
    for (const tool of tools) {
      const schema = tool.inputSchema as InputSchema;
      for (const key of schema.required ?? []) {
        expect(
          schema.properties?.[key],
          `${tool.name} requires "${key}" but never declares it`
        ).toBeDefined();
      }
    }
  });

  it("documents every property", () => {
    for (const tool of tools) {
      const schema = tool.inputSchema as InputSchema;
      for (const [key, prop] of Object.entries(schema.properties ?? {})) {
        expect(prop.description, `${tool.name}.${key} has no description`).toBeTruthy();
      }
    }
  });
});

describe("Tool routing", () => {
  // The dispatcher walks four handlers in order and falls through to an
  // "Unknown tool" error. Every advertised tool must be claimed by one of them.
  it.each(tools.map((t) => t.name))("routes %s to a handler", async (name) => {
    const result = await handleToolCall(makeStubOps(), name, {});
    expect(result.content[0]?.text).not.toContain(`Unknown tool: ${name}`);
  });

  it("reports an unadvertised tool as unknown", async () => {
    const result = await handleToolCall(makeStubOps(), "no_such_tool", {});
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toBe("Unknown tool: no_such_tool");
  });
});

describe("Property creation in descriptions", () => {
  // Unknown property titles create a property, so a typo leaves a stray one
  // behind. Clients need to know that, and where the new property lands.
  it.each(["create_page", "create_block", "update_block"])(
    "says %s creates unknown properties in the user namespace",
    (name) => {
      const description = schemaOf(name).properties?.properties?.description;
      expect(description).toMatch(/unknown title creates a new text property/i);
      expect(description).toContain("user namespace");
    }
  );

  it.each(["create_page", "create_block", "update_block", "update_page_properties"])(
    "lets %s take typed values and explains how they are read",
    (name) => {
      const schema = schemaOf(name).properties?.properties as {
        description?: string;
        additionalProperties?: { anyOf?: Array<{ type?: string; items?: { type?: string } }> };
      };
      expect(schema.additionalProperties?.anyOf).toEqual([
        { type: "string" },
        { type: "number" },
        { type: "boolean" },
        { type: "array", items: { type: "string" } },
      ]);
      expect(schema.description).toMatch(/page titles, '\[\[Title\]\]' or uuids of EXISTING/);
      expect(schema.description).toContain("never created");
      expect(schema.description).toContain("allowed tags");
      expect(schema.description).toContain("YYYY-MM-DD");
      // Values read with get_page can be written back as they read.
      expect(schema.description).toMatch(/existing journal page's title, '\[\[Dec 9th, 2026\]\]'/);
      expect(schema.description).toMatch(
        /datetime takes 'YYYY-MM-DD' \(UTC midnight\), an ISO 8601/
      );
      expect(schema.description).toMatch(/never split on commas/);
      // Built-ins with their own schema types are added to, not replaced.
      expect(schema.description).toMatch(/except built-ins such as Alias and Tags/);
    }
  );

  it("says update_page_properties creates user properties and prefers them", () => {
    const description = tools.find((t) => t.name === "update_page_properties")?.description;
    expect(description).toContain("user namespace");
    expect(description).toMatch(/user one is used/);
  });
});

describe("Task vocabulary in schemas", () => {
  // The enums MCP clients see must track core's vocabulary. If core gains a
  // status and the tool schema doesn't, clients can never send the new value.
  it.each(["create_task", "mark_task", "mark_tasks"])("exposes core statuses in %s", (name) => {
    expect(schemaOf(name).properties?.status?.enum).toEqual([...TASK_STATUSES]);
  });

  it.each(["get_tasks", "search_tasks", "get_tasks_due_soon"])(
    "exposes core statuses in %s's status filter",
    (name) => {
      const items = schemaOf(name).properties?.statuses as { items?: { enum?: unknown[] } };
      expect(items.items?.enum).toEqual([...TASK_STATUSES]);
    }
  );

  it("exposes core priorities in create_task", () => {
    expect(schemaOf("create_task").properties?.priority?.enum).toEqual([...TASK_PRIORITIES]);
  });

  it("allows null alongside priorities in set_task_priority", () => {
    expect(schemaOf("set_task_priority").properties?.priority?.enum).toEqual([
      ...TASK_PRIORITIES,
      null,
    ]);
  });

  it("steers callers away from the file-graph TODO prefix", () => {
    // A 1.x-trained client would write "TODO buy milk"; in a DB graph that
    // prefix is literal text, so the description has to say so.
    expect(tools.find((t) => t.name === "create_task")?.description).toContain("TODO");
  });

  it.each(["find_orphan_pages", "find_missing_pages", "get_graph_stats"])(
    "says %s counts property references, not just text links",
    (name) => {
      // A client reading "no incoming links" would expect a page that is only
      // a property value somewhere (a team page behind memberOf) to be listed.
      expect(tools.find((t) => t.name === name)?.description).toMatch(/propert/i);
    }
  );

  it("tells callers that aliases keep a page out of the orphan list but not the stub list", () => {
    expect(tools.find((t) => t.name === "find_orphan_pages")?.description).toContain("alias");
    expect(tools.find((t) => t.name === "find_missing_pages")?.description).toMatch(
      /aliases do not count/
    );
  });
});

describe("Read tool descriptions", () => {
  it.each(["get_page", "get_block", "get_page_with_context"])(
    "tells callers how %s lays out a block's properties",
    (name) => {
      // Property lines sit where child blocks would; without the marker and a
      // word about it, a client reads a meeting's attendees as its children.
      const description = tools.find((t) => t.name === name)?.description ?? "";
      expect(description).toContain("'·'");
      expect(description).toMatch(/not child blocks/);
    }
  );

  it.each(["get_page", "get_block", "get_page_with_context"])(
    "tells callers how %s lays out multi-line values",
    (name) => {
      const description = tools.find((t) => t.name === name)?.description ?? "";
      expect(description).toContain("start with '|'");
    }
  );

  it.each(["get_page", "get_page_with_context"])(
    "tells callers that %s lists blocks under a value",
    (name) => {
      const description = tools.find((t) => t.name === name)?.description ?? "";
      expect(description).toMatch(
        /Blocks written under a text value are listed under its '·' line/
      );
    }
  );

  // Logseq's getBlock leaves value blocks and their subtrees out of a block's
  // children, so get_block must not promise what it never receives.
  it("tells get_block callers that blocks under a value need get_page", () => {
    const description = tools.find((t) => t.name === "get_block")?.description ?? "";
    expect(description).not.toMatch(/listed under its '·' line/);
    expect(description).toMatch(
      /Blocks written under one of the block's text values are not returned by get_block; read them with get_page/
    );
    expect(description).toContain("uuid of a property value");
    expect(description).toContain("naming its property");
  });

  // Journals return JSON; their page properties sit beside the outline.
  it.each(["get_today", "get_recent_journals"])(
    "tells %s callers that page properties come keyed by title",
    (name) => {
      const tool = tools.find((t) => t.name === name);
      expect(JSON.stringify(tool)).toMatch(/'properties',? keyed by (property )?title/);
    }
  );

  it("tells get_page callers where page properties go and how to change them", () => {
    const description = tools.find((t) => t.name === "get_page")?.description ?? "";
    expect(description).toContain("'Properties:'");
    expect(description).toContain("'Blocks:'");
    expect(description).toContain("[[Title]]");
    expect(description).toContain("update_page_properties");
  });
});

describe("rename_page schema", () => {
  // Tags and properties are pages in DB graphs, but nothing in the tool name
  // says so; without the description a client would look for a rename_tag.
  it("says it renames tags and properties too", () => {
    const description = tools.find((t) => t.name === "rename_page")?.description ?? "";
    expect(description).toMatch(/\btags?\b/);
    expect(description).toMatch(/\bpropert(y|ies)\b/);
  });

  it("offers a uuid to disambiguate a shared title", () => {
    expect(schemaOf("rename_page").properties?.oldName?.description).toContain("uuid");
  });
});

describe("delete_page schema", () => {
  // Logseq 2.0.4 hard-retracts tags and properties instead of recycling them
  // (api-facts, 2026-12-09), so restore_page cannot bring one back.
  it("warns that a tag is erased, not recycled, and sends properties to delete_property", () => {
    const description = tools.find((t) => t.name === "delete_page")?.description ?? "";
    expect(description).toMatch(/A tag is not recycled: Logseq erases it for good/);
    expect(description).toMatch(/Properties are refused here: use delete_property/);
  });

  it("takes an optional force flag for tags", () => {
    expect(schemaOf("delete_page").properties?.force?.type).toBe("boolean");
    expect(schemaOf("delete_page").required).toEqual(["pageName"]);
  });
});

describe("purge_page schema", () => {
  // The erase is irreversible, so the schema itself has to demand the
  // confirmation rather than leave it to the client's judgement.
  it("requires confirm, and only accepts true", () => {
    const schema = schemaOf("purge_page");
    expect(schema.required).toEqual(expect.arrayContaining(["pageName", "confirm"]));
    expect(schema.properties?.confirm?.enum).toEqual([true]);
  });

  it("warns that it cannot be undone and only takes pages already in the bin", () => {
    const description = tools.find((t) => t.name === "purge_page")?.description ?? "";
    expect(description).toContain("CANNOT be undone");
    expect(description).toContain("delete_page first");
  });

  // Nested pages are erased too although nothing marks them deleted, so the
  // agent has to be told, and erasing them has to be an explicit choice.
  it("offers an optional includeNestedPages opt-in and explains it", () => {
    const schema = schemaOf("purge_page");
    expect(schema.properties?.includeNestedPages?.type).toBe("boolean");
    expect(schema.required).not.toContain("includeNestedPages");
    const description = tools.find((t) => t.name === "purge_page")?.description ?? "";
    expect(description).toContain("includeNestedPages");
    expect(description).toContain("nested under it");
  });
});

describe("move_block schema", () => {
  it("exposes core's move positions", () => {
    expect(schemaOf("move_block").properties?.position?.enum).toEqual([...MOVE_BLOCK_POSITIONS]);
  });

  it("requires only the block, since the destination is one of two keys", () => {
    expect(schemaOf("move_block").required).toEqual(["uuid"]);
  });
});

describe("Schema tools", () => {
  it("offers the tag and property tools", () => {
    expect(schemaTools.map((t) => t.name)).toEqual([
      "list_tags",
      "list_properties",
      "create_tag",
      "update_tag",
      "create_property",
      "update_property",
      "delete_property",
      "add_tags",
      "remove_tags",
    ]);
  });

  it.each(["add_tags", "remove_tags"])(
    "requires a target and tags for %s and says tags are never created",
    (name) => {
      const schema = schemaOf(name);
      expect(schema.required).toEqual(["target", "tags"]);
      expect(schema.properties?.tags?.type).toBe("array");
      expect(schema.properties?.tags?.description).toMatch(/never created \(use create_tag\)/);
      expect(schema.properties?.target?.description).toMatch(/by uuid/);
    }
  );

  it("warns in remove_tags that an inline tag can come back", () => {
    const description = tools.find((t) => t.name === "remove_tags")?.description;
    expect(description).toMatch(/may add the tag back/);
  });

  it.each(["create_property", "update_property"])(
    "exposes core's property types, plus text, in %s",
    (name) => {
      expect(schemaOf(name).properties?.type?.enum).toEqual([...USER_PROPERTY_TYPES, "text"]);
    }
  );

  it("requires a type to create a property", () => {
    expect(schemaOf("create_property").required).toEqual(["title", "type"]);
  });

  it("says create_tag does not create parents or properties", () => {
    expect(tools.find((t) => t.name === "create_tag")?.description).toMatch(/must already exist/);
  });

  it("explains delete_property's force option and that the property is erased", () => {
    const schema = schemaOf("delete_property");
    expect(schema.required).toEqual(["title"]);
    expect(schema.properties?.force?.type).toBe("boolean");
    const description = tools.find((t) => t.name === "delete_property")?.description;
    expect(description).toMatch(/unless force is true/);
    expect(description).toMatch(/erases a deleted property outright/);
    expect(description).toMatch(/title is free at once/);
    // Hard retraction is verified, so no hypothetical recycle-bin branch.
    expect(description).not.toMatch(/stays reserved|if it ever/);
    expect(description).toMatch(/detached from every tag/);
  });

  it("warns that a type change replaces the property and needs it to be unused", () => {
    const description = tools.find((t) => t.name === "update_property")?.description;
    expect(description).toMatch(/replaces the property/);
    expect(description).toMatch(/refused while any node holds a value/);
  });
});
