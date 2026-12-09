/**
 * Tests for validation schemas and utilities.
 */

import { describe, it, expect } from "vitest";
import { z } from "zod";
import { validate, formatValidationError, isValidationError } from "../validation/index.js";
import {
  getTasksSchema,
  createTaskSchema,
  markTaskSchema,
  markTasksSchema,
  setTaskPrioritySchema,
  setTaskDeadlineSchema,
  searchTasksSchema,
} from "../validation/task-schemas.js";
import {
  searchLogseqSchema,
  getPageSchema,
  getBlockSchema,
  findBlocksSchema,
  getPagesSchema,
  createBlockSchema,
  createBlocksSchema,
  updateBlockSchema,
  moveBlockSchema,
  createPageSchema,
  renamePageSchema,
  restorePageSchema,
  purgePageSchema,
  findMissingPagesSchema,
  updatePagePropertiesSchema,
} from "../validation/page-schemas.js";
import {
  appendToTodaySchema,
  getRecentJournalsSchema,
  findRelatedPagesSchema,
} from "../validation/journal-schemas.js";
import { createPageFromTemplateSchema } from "../validation/template-schemas.js";
import { checkBlockContent } from "../validation/block-content.js";
import {
  listTagsSchema,
  createTagSchema,
  updateTagSchema,
  createPropertySchema,
  updatePropertySchema,
  deletePropertySchema,
  nodeTagsSchema,
} from "../validation/schema-schemas.js";

describe("Validation Utilities", () => {
  describe("validate", () => {
    it("returns validated data for valid input", () => {
      const schema = z.object({ name: z.string() });
      const result = validate(schema, { name: "test" });
      expect(result).toEqual({ name: "test" });
    });

    it("handles undefined args as empty object", () => {
      const schema = z.object({ name: z.string().optional() });
      const result = validate(schema, undefined);
      expect(result).toEqual({});
    });

    it("throws ZodError for invalid input", () => {
      const schema = z.object({ name: z.string() });
      expect(() => validate(schema, { name: 123 })).toThrow(z.ZodError);
    });

    it("throws ZodError for missing required fields", () => {
      const schema = z.object({ name: z.string() });
      expect(() => validate(schema, {})).toThrow(z.ZodError);
    });
  });

  describe("formatValidationError", () => {
    it("formats single error", () => {
      const schema = z.object({ name: z.string() });
      try {
        schema.parse({});
      } catch (error) {
        const message = formatValidationError(error as z.ZodError);
        expect(message).toContain("Validation error:");
        expect(message).toContain("name");
      }
    });

    it("formats multiple errors", () => {
      const schema = z.object({
        name: z.string(),
        age: z.number(),
      });
      try {
        schema.parse({});
      } catch (error) {
        const message = formatValidationError(error as z.ZodError);
        expect(message).toContain("name");
        expect(message).toContain("age");
      }
    });

    it("includes custom error messages", () => {
      const schema = z.object({
        uuid: z.string().min(1, "UUID is required"),
      });
      try {
        schema.parse({ uuid: "" });
      } catch (error) {
        const message = formatValidationError(error as z.ZodError);
        expect(message).toContain("UUID is required");
      }
    });
  });

  describe("isValidationError", () => {
    it("returns true for ZodError", () => {
      const schema = z.object({ name: z.string() });
      try {
        schema.parse({});
      } catch (error) {
        expect(isValidationError(error)).toBe(true);
      }
    });

    it("returns false for regular Error", () => {
      expect(isValidationError(new Error("test"))).toBe(false);
    });

    it("returns false for non-errors", () => {
      expect(isValidationError("string")).toBe(false);
      expect(isValidationError(null)).toBe(false);
      expect(isValidationError(undefined)).toBe(false);
    });
  });
});

describe("Task Schemas", () => {
  describe("getTasksSchema", () => {
    it("accepts empty object", () => {
      expect(() => getTasksSchema.parse({})).not.toThrow();
    });

    it("accepts native 2.x statuses", () => {
      const result = getTasksSchema.parse({ statuses: ["Todo", "In Review"] });
      expect(result.statuses).toEqual(["Todo", "In Review"]);
    });

    it("normalizes legacy file-graph markers", () => {
      const result = getTasksSchema.parse({ statuses: ["TODO", "DOING"] });
      expect(result.statuses).toEqual(["Todo", "Doing"]);
    });

    it("rejects unknown statuses", () => {
      expect(() => getTasksSchema.parse({ statuses: ["INVALID"] })).toThrow();
    });
  });

  describe("createTaskSchema", () => {
    it("requires pageName and content", () => {
      expect(() => createTaskSchema.parse({})).toThrow();
      expect(() => createTaskSchema.parse({ pageName: "Test" })).toThrow();
      expect(() => createTaskSchema.parse({ content: "Task" })).toThrow();
    });

    it("accepts valid task", () => {
      const result = createTaskSchema.parse({
        pageName: "Test",
        content: "My task",
        priority: "A",
      });
      expect(result.pageName).toBe("Test");
      expect(result.content).toBe("My task");
      // Legacy [#A] folds onto the DB graph's named priority.
      expect(result.priority).toBe("High");
    });

    it("validates date format", () => {
      expect(() =>
        createTaskSchema.parse({
          pageName: "Test",
          content: "Task",
          deadline: "invalid-date",
        })
      ).toThrow();

      const result = createTaskSchema.parse({
        pageName: "Test",
        content: "Task",
        deadline: "2024-12-25",
      });
      expect(result.deadline).toBe("2024-12-25");
    });

    it("rejects empty strings", () => {
      expect(() => createTaskSchema.parse({ pageName: "", content: "Task" })).toThrow();
      expect(() => createTaskSchema.parse({ pageName: "Test", content: "" })).toThrow();
    });
  });

  describe("markTaskSchema", () => {
    it("requires uuid and status", () => {
      expect(() => markTaskSchema.parse({})).toThrow();
      expect(() => markTaskSchema.parse({ uuid: "123" })).toThrow();
    });

    it("validates the status vocabulary", () => {
      expect(() => markTaskSchema.parse({ uuid: "123", status: "INVALID" })).toThrow();

      expect(markTaskSchema.parse({ uuid: "123", status: "Done" }).status).toBe("Done");
      // Legacy marker spellings still resolve.
      expect(markTaskSchema.parse({ uuid: "123", status: "DONE" }).status).toBe("Done");
      expect(markTaskSchema.parse({ uuid: "123", status: "in-review" }).status).toBe("In Review");
    });
  });

  describe("markTasksSchema", () => {
    it("requires non-empty uuids array", () => {
      expect(() => markTasksSchema.parse({ uuids: [], status: "Done" })).toThrow();
    });

    it("accepts valid batch", () => {
      const result = markTasksSchema.parse({
        uuids: ["uuid1", "uuid2"],
        status: "Done",
      });
      expect(result.uuids).toHaveLength(2);
    });
  });

  describe("setTaskPrioritySchema", () => {
    it("accepts null priority (to remove)", () => {
      const result = setTaskPrioritySchema.parse({ uuid: "123", priority: null });
      expect(result.priority).toBeNull();
    });

    it("accepts valid priority", () => {
      const result = setTaskPrioritySchema.parse({ uuid: "123", priority: "B" });
      expect(result.priority).toBe("Medium");
    });
  });

  describe("setTaskDeadlineSchema", () => {
    it("validates date format", () => {
      expect(() => setTaskDeadlineSchema.parse({ uuid: "123", date: "12/25/2024" })).toThrow();

      const result = setTaskDeadlineSchema.parse({
        uuid: "123",
        date: "2024-12-25",
      });
      expect(result.date).toBe("2024-12-25");
    });

    it("accepts null date (to remove)", () => {
      const result = setTaskDeadlineSchema.parse({ uuid: "123", date: null });
      expect(result.date).toBeNull();
    });
  });

  describe("searchTasksSchema", () => {
    it("requires query", () => {
      expect(() => searchTasksSchema.parse({})).toThrow();
      expect(() => searchTasksSchema.parse({ query: "" })).toThrow();
    });

    it("accepts optional filters", () => {
      const result = searchTasksSchema.parse({
        query: "test",
        statuses: ["Todo"],
        pageName: "MyPage",
      });
      expect(result.query).toBe("test");
      expect(result.statuses).toEqual(["Todo"]);
    });
  });
});

describe("Page Schemas", () => {
  describe("searchLogseqSchema", () => {
    it("requires non-empty query", () => {
      expect(() => searchLogseqSchema.parse({})).toThrow();
      expect(() => searchLogseqSchema.parse({ query: "" })).toThrow();
    });
  });

  describe("getPageSchema", () => {
    it("requires pageName", () => {
      expect(() => getPageSchema.parse({})).toThrow();
    });

    it("accepts valid pageName", () => {
      const result = getPageSchema.parse({ pageName: "My Page" });
      expect(result.pageName).toBe("My Page");
    });
  });

  describe("getBlockSchema", () => {
    it("requires uuid", () => {
      expect(() => getBlockSchema.parse({})).toThrow();
    });

    it("accepts an optional includeChildren flag", () => {
      const result = getBlockSchema.parse({ uuid: "abc", includeChildren: false });
      expect(result.includeChildren).toBe(false);
    });
  });

  describe("findBlocksSchema", () => {
    it("requires at least one filter", () => {
      expect(() => findBlocksSchema.parse({})).toThrow(
        /at least one of contains, pageName, or tag/i
      );
      expect(() => findBlocksSchema.parse({ limit: 10 })).toThrow();
    });

    it("accepts any single filter", () => {
      expect(findBlocksSchema.parse({ contains: "x" }).contains).toBe("x");
      expect(findBlocksSchema.parse({ pageName: "P" }).pageName).toBe("P");
      expect(findBlocksSchema.parse({ tag: "Task" }).tag).toBe("Task");
    });

    it("rejects a non-positive limit", () => {
      expect(() => findBlocksSchema.parse({ contains: "x", limit: 0 })).toThrow();
    });
  });

  describe("renamePageSchema", () => {
    it("requires both titles", () => {
      expect(() => renamePageSchema.parse({ oldName: "A" })).toThrow();
      expect(() => renamePageSchema.parse({ newName: "B" })).toThrow();
      expect(() => renamePageSchema.parse({ oldName: "", newName: "B" })).toThrow();
    });
  });

  describe("restorePageSchema", () => {
    it("requires pageName", () => {
      expect(() => restorePageSchema.parse({})).toThrow();
    });
  });

  describe("purgePageSchema", () => {
    it("accepts a page name with confirm: true", () => {
      expect(purgePageSchema.parse({ pageName: "Old Notes", confirm: true })).toEqual({
        pageName: "Old Notes",
        confirm: true,
      });
    });

    it("requires pageName", () => {
      expect(() => purgePageSchema.parse({ confirm: true })).toThrow();
      expect(() => purgePageSchema.parse({ pageName: "", confirm: true })).toThrow();
    });

    it("takes includeNestedPages as a strict boolean", () => {
      expect(
        purgePageSchema.parse({ pageName: "Projects", confirm: true, includeNestedPages: true })
      ).toEqual({ pageName: "Projects", confirm: true, includeNestedPages: true });
      expect(() =>
        purgePageSchema.parse({ pageName: "Projects", confirm: true, includeNestedPages: "true" })
      ).toThrow();
    });

    // Anything short of a literal true - missing, false, or a truthy string -
    // must stop an irreversible erase before it reaches Logseq.
    it.each([[{}], [{ confirm: false }], [{ confirm: "true" }], [{ confirm: 1 }]])(
      "refuses %j without an explicit confirm: true",
      (extra) => {
        expect(() => purgePageSchema.parse({ pageName: "Old Notes", ...extra })).toThrow(
          "cannot be undone"
        );
      }
    );
  });

  describe("getPagesSchema", () => {
    it("requires non-empty pageNames array", () => {
      expect(() => getPagesSchema.parse({ pageNames: [] })).toThrow();
    });

    it("accepts valid array", () => {
      const result = getPagesSchema.parse({ pageNames: ["Page1", "Page2"] });
      expect(result.pageNames).toHaveLength(2);
    });
  });

  // Logseq has no [[Page|label]] syntax. It stores the whole string as the page
  // title, so the reference dangles silently rather than failing - which is why
  // it is worth rejecting up front.
  describe("piped page references", () => {
    it("rejects a piped link in a single block", () => {
      expect(() =>
        createBlockSchema.parse({ content: "See [[Matroid|matroids]]", pageName: "P" })
      ).toThrow(/does not support/i);
    });

    it("rejects a piped link nested in a block tree", () => {
      expect(() =>
        createBlocksSchema.parse({
          pageName: "P",
          blocks: [{ content: "See [[Matroid|matroids]]" }],
        })
      ).toThrow(/does not support/i);
    });

    it("rejects a piped link in a block update", () => {
      expect(() =>
        updateBlockSchema.parse({ uuid: "u", content: "See [[Matroid|matroids]]" })
      ).toThrow(/does not support/i);
    });

    it("names the supported alternatives", () => {
      expect(() => createBlockSchema.parse({ content: "[[A|b]]", pageName: "P" })).toThrow(
        /\[label\]\(\[\[Page\]\]\)/
      );
    });

    it("accepts a plain reference", () => {
      const result = createBlockSchema.parse({ content: "See [[Matroid]]", pageName: "P" });
      expect(result.content).toBe("See [[Matroid]]");
    });

    it("accepts markdown link syntax with a reference target", () => {
      const content = "See [matroids]([[Matroid]])";
      expect(createBlockSchema.parse({ content, pageName: "P" }).content).toBe(content);
    });

    it("accepts a pipe outside a reference", () => {
      const content = "| a | b |";
      expect(createBlockSchema.parse({ content, pageName: "P" }).content).toBe(content);
    });
  });

  describe("createBlockSchema", () => {
    it("requires content", () => {
      expect(() => createBlockSchema.parse({})).toThrow();
    });

    it("requires pageName OR parentBlockUuid", () => {
      expect(() => createBlockSchema.parse({ content: "Test" })).toThrow();
    });

    it("accepts pageName", () => {
      const result = createBlockSchema.parse({
        content: "Test",
        pageName: "MyPage",
      });
      expect(result.pageName).toBe("MyPage");
    });

    it("accepts parentBlockUuid", () => {
      const result = createBlockSchema.parse({
        content: "Test",
        parentBlockUuid: "uuid-123",
      });
      expect(result.parentBlockUuid).toBe("uuid-123");
    });

    // Accepting both would mean silently dropping one destination.
    it("rejects both pageName and parentBlockUuid", () => {
      expect(() =>
        createBlockSchema.parse({
          content: "Test",
          pageName: "MyPage",
          parentBlockUuid: "uuid-123",
        })
      ).toThrow(/not both/);
    });
  });

  describe("updateBlockSchema", () => {
    it("requires uuid and content", () => {
      expect(() => updateBlockSchema.parse({})).toThrow();
      expect(() => updateBlockSchema.parse({ uuid: "123" })).toThrow();
      expect(() => updateBlockSchema.parse({ content: "Test" })).toThrow();
    });
  });

  describe("moveBlockSchema", () => {
    const uuid = "22222222-2222-4222-8222-222222222222";
    const target = "44444444-4444-4444-8444-444444444444";

    it("accepts a target block with each position", () => {
      for (const position of ["before", "after", "firstChild", "lastChild"]) {
        expect(moveBlockSchema.parse({ uuid, targetBlockUuid: target, position })).toEqual({
          uuid,
          targetBlockUuid: target,
          position,
        });
      }
    });

    it("accepts a page on its own", () => {
      expect(moveBlockSchema.parse({ uuid, pageName: "Archive" })).toEqual({
        uuid,
        pageName: "Archive",
      });
    });

    it("requires uuid and exactly one destination", () => {
      expect(() => moveBlockSchema.parse({ pageName: "Archive" })).toThrow();
      expect(() => moveBlockSchema.parse({ uuid })).toThrow(/Either targetBlockUuid or pageName/);
      expect(() =>
        moveBlockSchema.parse({ uuid, targetBlockUuid: target, position: "after", pageName: "A" })
      ).toThrow(/not both/);
    });

    // A live-test nit: both destinations and no position also said "position
    // is required with targetBlockUuid", pointing the caller the wrong way.
    it.each([
      ["no position", {}],
      ["a position", { position: "after" }],
    ])("gives one error for both destinations with %s", (_label, extra) => {
      const result = moveBlockSchema.safeParse({
        uuid,
        targetBlockUuid: target,
        pageName: "A",
        ...extra,
      });
      expect(result.success).toBe(false);
      expect(result.error?.issues.map((issue) => issue.message)).toEqual([
        "Provide either targetBlockUuid or pageName, not both",
      ]);
    });

    it("requires a position with a target block, and refuses one with a page", () => {
      expect(() => moveBlockSchema.parse({ uuid, targetBlockUuid: target })).toThrow(
        /position is required/
      );
      expect(() => moveBlockSchema.parse({ uuid, pageName: "A", position: "lastChild" })).toThrow(
        /only applies/
      );
    });

    it("rejects an unknown position", () => {
      expect(() =>
        moveBlockSchema.parse({ uuid, targetBlockUuid: target, position: "inside" })
      ).toThrow();
    });
  });

  describe("createPageSchema", () => {
    it("requires pageName", () => {
      expect(() => createPageSchema.parse({})).toThrow();
    });

    it("accepts optional content and blocks", () => {
      const result = createPageSchema.parse({
        pageName: "Test",
        content: "Initial content",
        blocks: [{ content: "Block 1" }],
      });
      expect(result.pageName).toBe("Test");
      expect(result.content).toBe("Initial content");
      expect(result.blocks).toHaveLength(1);
    });
  });

  describe("findMissingPagesSchema", () => {
    it("accepts empty object", () => {
      expect(() => findMissingPagesSchema.parse({})).not.toThrow();
    });

    it("validates minReferences is positive", () => {
      expect(() => findMissingPagesSchema.parse({ minReferences: 0 })).toThrow();
      expect(() => findMissingPagesSchema.parse({ minReferences: -1 })).toThrow();

      const result = findMissingPagesSchema.parse({ minReferences: 5 });
      expect(result.minReferences).toBe(5);
    });
  });

  describe("updatePagePropertiesSchema", () => {
    it("requires pageName and non-empty properties", () => {
      expect(() => updatePagePropertiesSchema.parse({})).toThrow();
      expect(() =>
        updatePagePropertiesSchema.parse({ pageName: "Test", properties: {} })
      ).toThrow();
    });

    it("accepts valid properties", () => {
      const result = updatePagePropertiesSchema.parse({
        pageName: "Test",
        properties: { type: "#person", team: "[[Engineering]]" },
      });
      expect(result.properties.type).toBe("#person");
    });

    it("accepts numbers, booleans and lists of strings, unchanged", () => {
      // Core reads each value by its property's type; a list is the values of
      // a many-valued property, so a string is never split on commas.
      const properties = {
        memberOf: ["MLOps", "Smith, John"],
        Level: 3,
        Active: false,
        Started: "2026-12-09",
        Clear: [],
      };
      const result = updatePagePropertiesSchema.parse({ pageName: "Test", properties });
      expect(result.properties).toEqual(properties);
    });

    it.each([
      ["an object", { title: "MLOps" }],
      ["a nested list", [["MLOps"]]],
      ["a list of numbers", [1, 2]],
      ["null", null],
    ])("rejects %s as a value", (_label, value) => {
      expect(() =>
        updatePagePropertiesSchema.parse({ pageName: "Test", properties: { memberOf: value } })
      ).toThrow();
    });
  });

  describe("property values on block and page writes", () => {
    const properties = { memberOf: ["MLOps", "SRE"], Level: 3, Active: true, Team: "Platform" };

    it("accepts typed values in create_page, create_block and update_block", () => {
      expect(createPageSchema.parse({ pageName: "P", properties }).properties).toEqual(properties);
      expect(
        createBlockSchema.parse({ content: "c", pageName: "P", properties }).properties
      ).toEqual(properties);
      expect(updateBlockSchema.parse({ uuid: "u", properties }).properties).toEqual(properties);
    });

    it("rejects an object value", () => {
      expect(() =>
        createBlockSchema.parse({ content: "c", pageName: "P", properties: { a: { b: 1 } } })
      ).toThrow();
    });
  });
});

// Logseq stores unsupported markup verbatim rather than rejecting it, so every
// rule here covers something that fails silently in the graph.
describe("Block Content Format", () => {
  describe("checkBlockContent", () => {
    it("accepts ordinary block text", () => {
      expect(checkBlockContent("A single thought about [[Matroid]]")).toEqual([]);
    });

    it("accepts a lone heading", () => {
      expect(checkBlockContent("## Overview")).toEqual([]);
    });

    it("accepts multi-line prose", () => {
      expect(
        checkBlockContent("First line of the note.\nSecond line of the same thought.")
      ).toEqual([]);
    });

    it("accepts a markdown table row", () => {
      expect(checkBlockContent("| a | b |")).toEqual([]);
    });

    it("exempts fenced code from the prose rules", () => {
      const content = [
        "```bash",
        "# a comment",
        "- not a list",
        "type:: not a property",
        "```",
      ].join("\n");
      expect(checkBlockContent(content)).toEqual([]);
    });

    it("rejects empty or whitespace-only text", () => {
      expect(checkBlockContent("")).toHaveLength(1);
      expect(checkBlockContent("   \n  ")[0]).toMatch(/cannot be empty/i);
    });

    it("allows empty text when clearing a block", () => {
      expect(checkBlockContent("", { allowEmpty: true })).toEqual([]);
    });

    it("rejects a legacy task marker prefix", () => {
      const problems = checkBlockContent("TODO Buy milk");
      expect(problems[0]).toMatch(/does not create a task/i);
      expect(problems[0]).toContain("create_task");
    });

    it("ignores a task marker that is not a prefix", () => {
      expect(checkBlockContent("Decide what to do about the TODO list")).toEqual([]);
    });

    it("rejects legacy priority markup", () => {
      const problems = checkBlockContent("Ship the release [#A]");
      // [#A] parses as a tag literally named "A]", which adds a junk class.
      expect(problems[0]).toContain('named "A]"');
      expect(problems[0]).toContain("set_task_priority");
    });

    it("rejects markdown list markers", () => {
      expect(checkBlockContent("- First\n- Second")[0]).toMatch(/outliner/i);
      expect(checkBlockContent("1. First\n2. Second")[0]).toMatch(/outliner/i);
      expect(checkBlockContent("- A single mistaken bullet")[0]).toMatch(/outliner/i);
    });

    it("does not mistake a horizontal rule or a dash for a list", () => {
      expect(checkBlockContent("---")).toEqual([]);
      expect(checkBlockContent("Cost - benefit analysis")).toEqual([]);
    });

    it("rejects several headings in one block", () => {
      expect(checkBlockContent("## One\n## Two")[0]).toMatch(/2 headings/);
    });

    it("rejects a heading mixed with other content", () => {
      expect(checkBlockContent("## Overview\nThe details go here.")[0]).toMatch(/mixes a heading/i);
    });

    it("rejects file-graph property syntax", () => {
      expect(checkBlockContent("type:: person")[0]).toMatch(/file-graph/i);
      expect(checkBlockContent("Job title:: Engineer")[0]).toMatch(/'properties' argument/);
    });

    it("does not mistake a namespaced identifier for a property", () => {
      expect(checkBlockContent("std::vector is the one to use")).toEqual([]);
    });

    it("rejects an unclosed page reference", () => {
      expect(checkBlockContent("See [[Matroid for details")[0]).toMatch(/unbalanced/i);
    });

    it("reports every problem at once", () => {
      // One call should tell the caller everything that needs fixing.
      expect(checkBlockContent("TODO Ship it [#A]\n- and this")).toHaveLength(3);
    });

    it("skips block-level rules for a substituted fragment", () => {
      expect(checkBlockContent("TODO", { fragment: true })).toEqual([]);
      expect(checkBlockContent("[[A|b]]", { fragment: true })).toHaveLength(1);
    });
  });

  describe("schema wiring", () => {
    it("trims surrounding whitespace", () => {
      expect(createBlockSchema.parse({ content: "  Padded  ", pageName: "P" }).content).toBe(
        "Padded"
      );
    });

    it("checks create_block content", () => {
      expect(() => createBlockSchema.parse({ content: "TODO Buy milk", pageName: "P" })).toThrow(
        /does not create a task/i
      );
    });

    it("checks update_block content", () => {
      expect(() => updateBlockSchema.parse({ uuid: "u", content: "- a\n- b" })).toThrow(
        /outliner/i
      );
    });

    it("still allows clearing a block", () => {
      expect(updateBlockSchema.parse({ uuid: "u", content: "" }).content).toBe("");
    });

    it("checks create_page content and blocks", () => {
      expect(() => createPageSchema.parse({ pageName: "P", content: "x:: y" })).toThrow(
        /file-graph/i
      );
      expect(() =>
        createPageSchema.parse({ pageName: "P", blocks: [{ content: "## A\n## B" }] })
      ).toThrow(/headings/);
    });

    it("checks nested children to any depth", () => {
      expect(() =>
        createBlocksSchema.parse({
          pageName: "P",
          blocks: [
            {
              content: "## Section",
              children: [{ content: "Point", children: [{ content: "TODO nested" }] }],
            },
          ],
        })
      ).toThrow(/does not create a task/i);
    });

    it("checks task content", () => {
      expect(() =>
        createTaskSchema.parse({ pageName: "P", content: "Ship the release [#A]" })
      ).toThrow(/priority markup/i);
    });

    it("checks journal content", () => {
      expect(() => appendToTodaySchema.parse({ content: "- a\n- b" })).toThrow(/outliner/i);
    });

    it("checks template variable values", () => {
      expect(() =>
        createPageFromTemplateSchema.parse({
          pageName: "P",
          template: "Daily",
          variables: { who: "[[Ada|Ada L]]" },
        })
      ).toThrow(/does not support/i);

      expect(
        createPageFromTemplateSchema.parse({
          pageName: "P",
          template: "Daily",
          variables: { who: "[[Ada]]" },
        }).variables
      ).toEqual({ who: "[[Ada]]" });
    });
  });
});

describe("Journal Schemas", () => {
  describe("appendToTodaySchema", () => {
    it("requires non-empty content", () => {
      expect(() => appendToTodaySchema.parse({})).toThrow();
      expect(() => appendToTodaySchema.parse({ content: "" })).toThrow();
    });
  });

  describe("getRecentJournalsSchema", () => {
    it("accepts empty object", () => {
      expect(() => getRecentJournalsSchema.parse({})).not.toThrow();
    });

    it("validates days is positive", () => {
      expect(() => getRecentJournalsSchema.parse({ days: 0 })).toThrow();

      const result = getRecentJournalsSchema.parse({ days: 14 });
      expect(result.days).toBe(14);
    });
  });

  describe("findRelatedPagesSchema", () => {
    it("requires pageName", () => {
      expect(() => findRelatedPagesSchema.parse({})).toThrow();
    });
  });
});

describe("Schema Schemas", () => {
  it("accepts empty listing filters", () => {
    expect(listTagsSchema.parse({})).toEqual({});
  });

  it("requires a tag title and trims it", () => {
    expect(() => createTagSchema.parse({})).toThrow();
    expect(() => createTagSchema.parse({ title: "  " })).toThrow();
    expect(createTagSchema.parse({ title: " Person " }).title).toBe("Person");
  });

  it("refuses empty entries in tag and property lists", () => {
    expect(() => createTagSchema.parse({ title: "Person", parents: [""] })).toThrow();
  });

  it("requires update_tag to change something", () => {
    expect(() => updateTagSchema.parse({ title: "Person" })).toThrow(/Nothing to change/);
    expect(() => updateTagSchema.parse({ title: "Person", addParents: [] })).toThrow(
      /Nothing to change/
    );
    expect(updateTagSchema.parse({ title: "Person", description: "" }).description).toBe("");
  });

  it("requires a known type for create_property and accepts text", () => {
    expect(() => createPropertySchema.parse({ title: "Rating" })).toThrow();
    expect(() => createPropertySchema.parse({ title: "Rating", type: "stars" })).toThrow();
    expect(createPropertySchema.parse({ title: "Nickname", type: "text" }).type).toBe("text");
  });

  it("refuses allowed tags for a non-node property", () => {
    expect(() =>
      createPropertySchema.parse({ title: "Nickname", type: "default", allowedTags: ["Team"] })
    ).toThrow(/only apply to node properties/);
    expect(
      createPropertySchema.parse({ title: "memberOf", type: "node", allowedTags: ["Team"] })
        .allowedTags
    ).toEqual(["Team"]);
  });

  it("requires update_property to change something", () => {
    expect(() => updatePropertySchema.parse({ title: "memberOf" })).toThrow(/Nothing to change/);
    expect(updatePropertySchema.parse({ title: "memberOf", cardinality: "many" }).cardinality).toBe(
      "many"
    );
  });

  it("takes either set or add/remove for allowed tags", () => {
    expect(() =>
      updatePropertySchema.parse({ title: "memberOf", allowedTags: { set: ["A"], add: ["B"] } })
    ).toThrow(/either set, or add/);
    expect(() => updatePropertySchema.parse({ title: "memberOf", allowedTags: {} })).toThrow(
      /Pass set, add or remove/
    );
    expect(
      updatePropertySchema.parse({ title: "memberOf", allowedTags: { set: [] } }).allowedTags
    ).toEqual({ set: [] });
  });

  it("requires a title for delete_property and takes a boolean force", () => {
    expect(() => deletePropertySchema.parse({})).toThrow();
    expect(() => deletePropertySchema.parse({ title: " " })).toThrow();
    expect(() => deletePropertySchema.parse({ title: "memberOf", force: "true" })).toThrow();
    expect(deletePropertySchema.parse({ title: " memberOf " })).toEqual({ title: "memberOf" });
    expect(deletePropertySchema.parse({ title: "memberOf", force: true }).force).toBe(true);
  });

  it("requires a target and at least one non-empty tag for add/remove tags", () => {
    expect(() => nodeTagsSchema.parse({ tags: ["Person"] })).toThrow();
    expect(() => nodeTagsSchema.parse({ target: " ", tags: ["Person"] })).toThrow();
    expect(() => nodeTagsSchema.parse({ target: "John Doe", tags: [] })).toThrow(
      /at least one tag/
    );
    expect(() => nodeTagsSchema.parse({ target: "John Doe", tags: [" "] })).toThrow();
    expect(() => nodeTagsSchema.parse({ target: "John Doe", tags: "Person" })).toThrow();
    expect(nodeTagsSchema.parse({ target: " John Doe ", tags: [" #Person "] })).toEqual({
      target: "John Doe",
      tags: ["#Person"],
    });
  });
});

describe("Error Message Quality", () => {
  it("provides clear message for missing required field", () => {
    try {
      markTaskSchema.parse({});
    } catch (error) {
      const message = formatValidationError(error as z.ZodError);
      expect(message).toMatch(/uuid|status/i);
    }
  });

  it("provides clear message for invalid enum value", () => {
    try {
      markTaskSchema.parse({ uuid: "123", status: "INVALID" });
    } catch (error) {
      const message = formatValidationError(error as z.ZodError);
      // The message names the offending value and lists the valid vocabulary.
      expect(message).toContain("INVALID");
      expect(message).toContain("In Review");
    }
  });

  it("provides clear message for invalid date format", () => {
    try {
      setTaskDeadlineSchema.parse({ uuid: "123", date: "bad-date" });
    } catch (error) {
      const message = formatValidationError(error as z.ZodError);
      expect(message).toContain("YYYY-MM-DD");
    }
  });

  it("provides clear message for empty required string", () => {
    try {
      createTaskSchema.parse({ pageName: "", content: "Task" });
    } catch (error) {
      const message = formatValidationError(error as z.ZodError);
      expect(message).toContain("pageName");
    }
  });

  it("provides clear message for refinement failure", () => {
    try {
      createBlockSchema.parse({ content: "Test" });
    } catch (error) {
      const message = formatValidationError(error as z.ZodError);
      expect(message).toMatch(/pageName|parentBlockUuid/i);
    }
  });
});
