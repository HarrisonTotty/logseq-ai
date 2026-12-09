/**
 * Tests for the MCP tool handlers.
 *
 * Handlers sit between Zod validation and the core operations. The behaviour
 * worth pinning down here is the mapping: which operation gets called, with
 * what arguments, and how its result is turned into text for the client.
 */

import { describe, it, expect } from "vitest";
import {
  LogseqApiError,
  LogseqClient,
  LogseqIndeterminateWriteError,
  LogseqNotFoundError,
  LogseqOperations,
  LogseqValidationError,
} from "@logseq-ai/core";
import { handleToolCall } from "../handlers/index.js";
import { makeStubOps, PAGE, BLOCK, TASK, TAG, PROPERTY, NODE_TAGS } from "./stub-ops.js";
import type { StubOps } from "./stub-ops.js";

/** Runs a tool and returns its single text payload. */
async function callText(
  ops: StubOps,
  name: string,
  args?: Record<string, unknown>
): Promise<string> {
  const result = await handleToolCall(ops, name, args);
  return result.content[0]?.text ?? "";
}

const UUID = TASK.uuid;

describe("Page handlers", () => {
  it("returns page content verbatim", async () => {
    const ops = makeStubOps();
    expect(await callText(ops, "get_page", { pageName: "Meeting Notes" })).toBe("- a block");
    expect(ops.getPageContent).toHaveBeenCalledWith("Meeting Notes");
  });

  it("flags a missing page as an error", async () => {
    const ops = makeStubOps();
    ops.getPageContent.mockResolvedValue(null);
    const result = await handleToolCall(ops, "get_page", { pageName: "Nope" });
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toBe("Page not found: Nope");
  });

  it("passes includeUuids through to getPageContent", async () => {
    const ops = makeStubOps();
    await callText(ops, "get_page", { pageName: "Meeting Notes", includeUuids: true });
    expect(ops.getPageContent).toHaveBeenCalledWith("Meeting Notes", { includeUuids: true });
  });

  it("renders a block subtree with uuids in get_block", async () => {
    const ops = makeStubOps();
    const text = await callText(ops, "get_block", { uuid: BLOCK.uuid });
    expect(ops.getBlock).toHaveBeenCalledWith(BLOCK.uuid, { includeChildren: true });
    expect(ops.renderBlocks).toHaveBeenCalledWith([BLOCK], { includeUuids: true });
    expect(text).toContain(`((${BLOCK.uuid}))`);
  });

  // find_blocks and search_logseq hand out value blocks' uuids. Rendering
  // runs for real here: the stub's canned text would hide a dropped root.
  it("renders a property value block and the blocks under it in get_block", async () => {
    const VALUE_UUID = "6a679000-0000-4000-8000-000000000006";
    const CHILD_UUID = "6a679000-0000-4000-8000-000000000021";
    const originalFetch = global.fetch;
    global.fetch = (async (_url: string, options?: RequestInit) => {
      const { method } = JSON.parse(options?.body as string) as { method: string };
      const answers: Record<string, unknown> = {
        "logseq.Editor.checkCurrentIsDbGraph": true,
        "logseq.Editor.getBlock": {
          id: 22,
          uuid: VALUE_UUID,
          title: "Room 4",
          parent: 20,
          ":logseq.property/created-from-property": {
            id: 901,
            title: "Location",
            ident: ":user.property/location-L1",
          },
          children: [{ id: 23, uuid: CHILD_UUID, title: "child of value block", parent: 22 }],
        },
      };
      return new Response(JSON.stringify(answers[method] ?? null), { status: 200 });
    }) as typeof fetch;

    try {
      const ops = new LogseqOperations(
        new LogseqClient({
          baseUrl: "http://localhost:12315",
          retryBaseDelayMs: 0,
          minRequestIntervalMs: 0,
        })
      );
      const result = await handleToolCall(ops, "get_block", { uuid: VALUE_UUID });

      expect(result.isError).toBeUndefined();
      expect(result.content[0]?.text).toBe(
        [
          'Value of the "Location" property:',
          `- Room 4 ((${VALUE_UUID}))`,
          `  - child of value block ((${CHILD_UUID}))`,
        ].join("\n")
      );
    } finally {
      global.fetch = originalFetch;
    }
  });

  it("honours includeChildren=false in get_block", async () => {
    const ops = makeStubOps();
    await callText(ops, "get_block", { uuid: BLOCK.uuid, includeChildren: false });
    expect(ops.getBlock).toHaveBeenCalledWith(BLOCK.uuid, { includeChildren: false });
  });

  it("flags a missing block as an error", async () => {
    const ops = makeStubOps();
    ops.getBlock.mockResolvedValue(null);
    const result = await handleToolCall(ops, "get_block", { uuid: BLOCK.uuid });
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toBe(`Block not found: ${BLOCK.uuid}`);
  });

  it("groups find_blocks results by page with uuids attached", async () => {
    const ops = makeStubOps();
    ops.findBlocks.mockResolvedValue({
      blocks: [
        { uuid: "u1", content: "alpha", pageName: "Page A" },
        { uuid: "u2", content: "beta", pageName: "Page A" },
        { uuid: "u3", content: "gamma", pageName: "Page B" },
      ],
      total: 3,
      truncated: false,
    });
    const text = await callText(ops, "find_blocks", { contains: "a" });
    expect(ops.findBlocks).toHaveBeenCalledWith({ contains: "a" });
    expect(text).toContain("Found 3 block(s):");
    expect(text).toContain("[[Page A]]:");
    expect(text).toContain("  • alpha ((u1))");
    expect(text).toContain("[[Page B]]:");
    expect(text).not.toContain("limit");
  });

  it("notes truncation in find_blocks", async () => {
    const ops = makeStubOps();
    ops.findBlocks.mockResolvedValue({
      blocks: [{ uuid: "u1", content: "alpha", pageName: "Page A" }],
      total: 1,
      truncated: true,
    });
    const text = await callText(ops, "find_blocks", { contains: "a", limit: 1 });
    expect(text).toContain("More blocks matched than the limit allowed");
  });

  it("reports an empty find_blocks result plainly", async () => {
    const ops = makeStubOps();
    expect(await callText(ops, "find_blocks", { tag: "Task" })).toBe(
      "No blocks found matching the criteria."
    );
  });

  it("confirms a rename with the new title and uuid", async () => {
    const ops = makeStubOps();
    const text = await callText(ops, "rename_page", { oldName: "Old", newName: "Meeting Notes" });
    expect(ops.renamePage).toHaveBeenCalledWith("Old", "Meeting Notes");
    expect(text).toContain(`Renamed page "Old" to "${PAGE.title}" (uuid ${PAGE.uuid})`);
  });

  it("names the kind and previous title when renaming a tag by uuid", async () => {
    const ops = makeStubOps();
    ops.renamePage.mockResolvedValue({
      ...PAGE,
      title: "Book",
      kind: "tag",
      previousTitle: "Books",
    });
    const text = await callText(ops, "rename_page", { oldName: PAGE.uuid, newName: "Book" });
    expect(ops.renamePage).toHaveBeenCalledWith(PAGE.uuid, "Book");
    expect(text).toContain(`Renamed tag "Books" to "Book" (uuid ${PAGE.uuid})`);
  });

  it("reports an empty recycle bin", async () => {
    const ops = makeStubOps();
    expect(await callText(ops, "list_deleted_pages", {})).toBe("The recycle bin is empty.");
  });

  it("lists recycled pages with uuids and deletion dates", async () => {
    const ops = makeStubOps();
    ops.listDeletedPages.mockResolvedValue([
      { name: "Gone", uuid: PAGE.uuid, deletedAt: "2026-07-01" },
    ]);
    const text = await callText(ops, "list_deleted_pages", {});
    expect(text).toContain("1 page(s) in the recycle bin");
    expect(text).toContain("**Gone** (deleted 2026-07-01)");
    expect(text).toContain(PAGE.uuid);
  });

  it("confirms a restore", async () => {
    const ops = makeStubOps();
    const text = await callText(ops, "restore_page", { pageName: "Meeting Notes" });
    expect(ops.restorePage).toHaveBeenCalledWith("Meeting Notes");
    expect(text).toContain(`Restored page "${PAGE.title}"`);
  });

  it("purges a recycled page once confirmed and says the title is free", async () => {
    const ops = makeStubOps();
    const text = await callText(ops, "purge_page", { pageName: "Meeting Notes", confirm: true });
    expect(ops.purgePage).toHaveBeenCalledWith("Meeting Notes", { includeNestedPages: false });
    expect(text).toContain(`Permanently erased page "${PAGE.title}" (uuid ${PAGE.uuid})`);
    expect(text).toContain("can be reused now");
    expect(text).not.toContain("nested");
  });

  it("passes includeNestedPages through and names every nested page it erased", async () => {
    const ops = makeStubOps();
    const ALPHA = "6a678ba2-0000-4000-8000-0000000000c1";
    const BETA = "6a678ba2-0000-4000-8000-0000000000c2";
    ops.purgePage.mockResolvedValue({
      name: "Projects",
      uuid: PAGE.uuid,
      kind: "page",
      nestedPages: [
        { name: "Alpha", uuid: ALPHA, kind: "page" },
        { name: "Beta", uuid: BETA, kind: "tag" },
      ],
    });

    const text = await callText(ops, "purge_page", {
      pageName: "Projects",
      confirm: true,
      includeNestedPages: true,
    });

    expect(ops.purgePage).toHaveBeenCalledWith("Projects", { includeNestedPages: true });
    expect(text).toContain("Also erased 2 page(s) nested under it");
    expect(text).toContain(`page "Alpha" (uuid ${ALPHA})`);
    expect(text).toContain(`tag "Beta" (uuid ${BETA})`);
  });

  it("surfaces core's refusal to purge a page with nested pages", async () => {
    const ops = makeStubOps();
    ops.purgePage.mockRejectedValue(
      new LogseqValidationError(
        `Cannot purge page "Projects" (uuid ${PAGE.uuid}): 1 page(s) are nested under it, ` +
          `and Logseq would erase them with it - page "Alpha" (uuid ${PAGE.uuid}).`,
        "includeNestedPages"
      )
    );
    const result = await handleToolCall(ops, "purge_page", { pageName: "Projects", confirm: true });
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain(`page "Alpha"`);
  });

  it("refuses to purge without confirm: true and never reaches Logseq", async () => {
    const ops = makeStubOps();
    for (const args of [
      { pageName: "Meeting Notes" },
      { pageName: "Meeting Notes", confirm: false },
    ]) {
      const result = await handleToolCall(ops, "purge_page", args);
      expect(result.isError).toBe(true);
      expect(result.content[0]?.text).toContain("confirm");
    }
    expect(ops.purgePage).not.toHaveBeenCalled();
  });

  it("surfaces core's refusal to purge a page that is not in the recycle bin", async () => {
    const ops = makeStubOps();
    ops.purgePage.mockRejectedValue(
      new LogseqValidationError(
        `Cannot purge page "Meeting Notes" (uuid ${PAGE.uuid}): it is not in the recycle bin.`,
        "pageName"
      )
    );
    const result = await handleToolCall(ops, "purge_page", {
      pageName: "Meeting Notes",
      confirm: true,
    });
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("not in the recycle bin");
  });

  it("reports what delete_page did, as core read it back", async () => {
    const ops = makeStubOps();
    const recycled = await callText(ops, "delete_page", { pageName: "Meeting Notes" });
    expect(recycled).toContain(`Deleted page: ${PAGE.title} (uuid ${PAGE.uuid}), moved to the`);
    expect(recycled).toContain("restore_page");

    ops.deletePage.mockResolvedValue({
      name: "Person",
      uuid: PAGE.uuid,
      kind: "tag",
      outcome: "erased",
    });
    const erased = await callText(ops, "delete_page", { pageName: "Person" });
    expect(erased).toContain("Deleted tag: Person");
    expect(erased).toContain("cannot be restored and its title is free again");
    expect(erased).not.toContain("recycle bin -");
    expect(erased).not.toContain("taken off");
  });

  it("passes force to core and says how many nodes lost a forced tag", async () => {
    const ops = makeStubOps();
    ops.deletePage.mockResolvedValue({
      name: "Person",
      uuid: PAGE.uuid,
      kind: "tag",
      outcome: "erased",
      untaggedNodes: 3,
    });
    const text = await callText(ops, "delete_page", { pageName: "Person", force: true });
    expect(ops.deletePage).toHaveBeenCalledWith("Person", { force: true });
    expect(text).toContain("taken off the 3 node(s) that carried it");
  });

  it("points delete_page and list_deleted_pages at purge_page", async () => {
    const ops = makeStubOps();
    expect(await callText(ops, "delete_page", { pageName: "Meeting Notes" })).toContain(
      "purge_page"
    );
    ops.listDeletedPages.mockResolvedValue([{ name: "Gone", uuid: PAGE.uuid }]);
    expect(await callText(ops, "list_deleted_pages", {})).toContain("purge_page");
  });

  it("summarizes found vs missing in get_pages", async () => {
    const ops = makeStubOps();
    ops.getPages.mockResolvedValue({ found: 1, missing: 1, pages: [] });
    const text = await callText(ops, "get_pages", { pageNames: ["A", "B"] });
    expect(text).toContain("Found 1 of 2 pages (1 missing).");
  });

  it("creates a plain page when no blocks are given", async () => {
    const ops = makeStubOps();
    expect(await callText(ops, "create_page", { pageName: "Meeting Notes" })).toBe(
      "Created page: Meeting Notes"
    );
    expect(ops.createPage).toHaveBeenCalledWith({ pageName: "Meeting Notes", content: undefined });
  });

  it("reports block count when a page is created with blocks", async () => {
    const ops = makeStubOps();
    ops.createPage.mockResolvedValue({
      page: PAGE,
      blocksCreated: 2,
      rootBlocks: [{ uuid: BLOCK.uuid, content: "## Overview" }],
    });
    const text = await callText(ops, "create_page", {
      pageName: "Meeting Notes",
      blocks: [{ content: "## Overview" }],
    });
    expect(text).toContain("Created page: Meeting Notes with 2 blocks.");
  });

  it("passes tags and properties through to createPage", async () => {
    const ops = makeStubOps();
    await callText(ops, "create_page", {
      pageName: "Ada",
      tags: ["Person"],
      properties: { Team: "Platform" },
    });
    expect(ops.createPage).toHaveBeenCalledWith({
      pageName: "Ada",
      content: undefined,
      tags: ["Person"],
      properties: { Team: "Platform" },
    });
  });

  it("omits optional keys it was not given", async () => {
    // The handlers use conditional spreads so that core never sees an explicit
    // `undefined`, which `exactOptionalPropertyTypes` would reject.
    const ops = makeStubOps();
    await callText(ops, "create_block", { content: "hi", pageName: "Meeting Notes" });
    expect(ops.createBlock).toHaveBeenCalledWith({ content: "hi", pageName: "Meeting Notes" });
    expect(Object.keys(ops.createBlock.mock.calls[0]?.[0] as object)).not.toContain(
      "parentBlockUuid"
    );
  });

  it("updates a block with an empty string content", async () => {
    // Empty content is meaningful (clear the block), so it must not be dropped
    // by a truthiness check the way an absent value is.
    const ops = makeStubOps();
    await callText(ops, "update_block", { uuid: UUID, content: "" });
    expect(ops.updateBlock).toHaveBeenCalledWith({ uuid: UUID, content: "" });
  });

  describe("move_block", () => {
    const TARGET = "44444444-4444-4444-8444-444444444444";

    it("moves relative to a target block and reports the read-back position", async () => {
      const ops = makeStubOps();
      const text = await callText(ops, "move_block", {
        uuid: BLOCK.uuid,
        targetBlockUuid: TARGET,
        position: "after",
      });

      expect(ops.moveBlock).toHaveBeenCalledWith({
        uuid: BLOCK.uuid,
        targetBlockUuid: TARGET,
        position: "after",
      });
      expect(text).toBe(
        `Moved block ${BLOCK.uuid} to position 2 of 3 at the top level of "Meeting Notes".`
      );
    });

    it("moves to a page without sending absent keys", async () => {
      const ops = makeStubOps();
      await callText(ops, "move_block", { uuid: BLOCK.uuid, pageName: "Meeting Notes" });
      expect(ops.moveBlock).toHaveBeenCalledWith({ uuid: BLOCK.uuid, pageName: "Meeting Notes" });
    });

    it("names the parent block of a nested position", async () => {
      const ops = makeStubOps();
      ops.moveBlock.mockResolvedValue({
        uuid: BLOCK.uuid,
        parentUuid: TARGET,
        pageUuid: PAGE.uuid,
        pageName: PAGE.title,
        index: 0,
        siblingCount: 1,
        moved: true,
      });
      const text = await callText(ops, "move_block", {
        uuid: BLOCK.uuid,
        targetBlockUuid: TARGET,
        position: "firstChild",
      });
      expect(text).toBe(
        `Moved block ${BLOCK.uuid} to position 1 of 1 under block ${TARGET} on "Meeting Notes".`
      );
    });

    it("says so when the block was already in place", async () => {
      const ops = makeStubOps();
      ops.moveBlock.mockResolvedValue({
        uuid: BLOCK.uuid,
        parentUuid: PAGE.uuid,
        pageUuid: PAGE.uuid,
        pageName: PAGE.title,
        index: 2,
        siblingCount: 3,
        moved: false,
      });
      const text = await callText(ops, "move_block", { uuid: BLOCK.uuid, pageName: "X" });
      expect(text).toContain("is already at position 3 of 3");
      expect(text).toContain("nothing was changed");
    });

    it.each([
      [{ uuid: BLOCK.uuid }, "Either targetBlockUuid or pageName"],
      [{ uuid: BLOCK.uuid, targetBlockUuid: TARGET }, "position is required"],
      [{ uuid: BLOCK.uuid, pageName: "X", position: "lastChild" }, "only applies"],
      [{ uuid: BLOCK.uuid, targetBlockUuid: TARGET, position: "after", pageName: "X" }, "not both"],
      [{ uuid: BLOCK.uuid, targetBlockUuid: TARGET, pageName: "X" }, "not both"],
      [{ uuid: BLOCK.uuid, targetBlockUuid: TARGET, position: "inside" }, "position"],
    ])("rejects %j without calling core", async (args, message) => {
      const ops = makeStubOps();
      const result = await handleToolCall(ops, "move_block", args);
      expect(result.isError).toBe(true);
      expect(result.content[0]?.text).toContain(message);
      expect(ops.moveBlock).not.toHaveBeenCalled();
    });

    it("surfaces a refusal from core", async () => {
      const ops = makeStubOps();
      ops.moveBlock.mockRejectedValue(
        new LogseqValidationError("the target is inside the block's own subtree", "targetBlockUuid")
      );
      const result = await handleToolCall(ops, "move_block", {
        uuid: BLOCK.uuid,
        targetBlockUuid: TARGET,
        position: "lastChild",
      });
      expect(result.isError).toBe(true);
      expect(result.content[0]?.text).toContain("own subtree");
    });
  });

  it("reports no graph as an error", async () => {
    const ops = makeStubOps();
    ops.getCurrentGraph.mockResolvedValue(null);
    const result = await handleToolCall(ops, "get_current_graph", {});
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toBe("No graph currently open");
  });

  it("sorts graph stats tags by descending count", async () => {
    const ops = makeStubOps();
    ops.getGraphStats.mockResolvedValue({
      totalPages: 10,
      pagesByTag: { Rare: 1, Common: 9, Mid: 5 },
      orphanPages: 0,
      missingPages: 0,
      journalPages: 0,
      tasks: 0,
    });
    const text = await callText(ops, "get_graph_stats", {});
    expect(text.indexOf("Common: 9")).toBeLessThan(text.indexOf("Mid: 5"));
    expect(text.indexOf("Mid: 5")).toBeLessThan(text.indexOf("Rare: 1"));
  });

  it("says the orphan count includes property references", async () => {
    const ops = makeStubOps();
    const text = await callText(ops, "get_graph_stats", {});
    expect(text).toContain("Orphan Pages: 2 (no incoming links or property references)");
  });

  it("defaults find_missing_pages to a minimum of one reference", async () => {
    const ops = makeStubOps();
    await callText(ops, "find_missing_pages", {});
    expect(ops.findMissingPages).toHaveBeenCalledWith(1);
  });

  it.each([
    ["find_missing_pages", "No empty referenced pages found"],
    ["find_pages_by_properties", "No pages found matching the criteria."],
    ["find_orphan_pages", "No orphan pages found matching the criteria."],
  ])("gives %s a plain-language empty result", async (tool, expected) => {
    expect(await callText(makeStubOps(), tool, {})).toContain(expected);
  });

  it("lists missing pages with their reference counts", async () => {
    const ops = makeStubOps();
    ops.findMissingPages.mockResolvedValue({
      total: 1,
      missingPages: [{ name: "Stub", referenceCount: 7, referencedBy: ["A", "B"] }],
    });
    const text = await callText(ops, "find_missing_pages", { minReferences: 2 });
    expect(ops.findMissingPages).toHaveBeenCalledWith(2);
    expect(text).toContain("**Stub** (7 refs)");
    expect(text).toContain("Referenced by: A, B");
  });

  it("caps the referenced-by list at five names", async () => {
    const ops = makeStubOps();
    ops.findMissingPages.mockResolvedValue({
      total: 1,
      missingPages: [
        {
          name: "Stub",
          referenceCount: 8,
          referencedBy: Array.from({ length: 8 }, (_, i) => `P${i}`),
        },
      ],
    });
    expect(await callText(ops, "find_missing_pages", {})).toContain("(+3 more)");
  });

  it("lists matched pages with their properties", async () => {
    const ops = makeStubOps();
    ops.findPagesByProperties.mockResolvedValue({
      total: 1,
      pages: [{ name: "Ada", properties: { Team: "Platform", Role: "Eng" } }],
    });
    const text = await callText(ops, "find_pages_by_properties", {
      properties: { Team: "Platform" },
    });
    expect(ops.findPagesByProperties).toHaveBeenCalledWith({ properties: { Team: "Platform" } });
    expect(text).toContain("Found 1 pages:");
    expect(text).toContain("Team: Platform, Role: Eng");
  });

  it("marks orphan pages with their tags and journal status", async () => {
    const ops = makeStubOps();
    ops.findOrphanPages.mockResolvedValue({
      total: 2,
      orphanPages: [
        { name: "Ada", tags: ["Person"], isJournal: false },
        { name: "2026-07-01", tags: [], isJournal: true },
      ],
    });
    const text = await callText(ops, "find_orphan_pages", { includeJournals: true });
    expect(text).toContain("**Ada** (Person)");
    expect(text).toContain("**2026-07-01** [journal]");
    expect(text).toContain("Found 2 orphan pages (no incoming links or property references):");
  });

  it("reports how many properties changed", async () => {
    const ops = makeStubOps();
    ops.updatePageProperties.mockResolvedValue({
      pageName: "Ada",
      changed: 2,
      properties: { Team: "Platform", Role: "Eng" },
      unwritten: [],
    });
    const text = await callText(ops, "update_page_properties", {
      pageName: "Ada",
      properties: { Team: "Platform", Role: "Eng" },
    });
    expect(text).toContain('Updated properties on "Ada" (2 changed)');
    expect(text).toContain("Team: Platform");
  });

  // Logseq returns success for a property write it discarded, so reporting a
  // plain checkmark here would tell the caller something untrue.
  it("flags properties Logseq did not store", async () => {
    const ops = makeStubOps();
    ops.updatePageProperties.mockResolvedValue({
      pageName: "Ada",
      changed: 0,
      properties: { Team: "Old" },
      unwritten: ["Team", "Role"],
    });
    const result = await handleToolCall(ops, "update_page_properties", {
      pageName: "Ada",
      properties: { Team: "Platform", Role: "Eng" },
    });
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("Not stored: Team, Role");
    expect(result.content[0]?.text).not.toContain("✅");
    // Unknown titles are created as user properties now, so pre-creating them
    // in the UI is no longer the fix.
    expect(result.content[0]?.text).toContain("did not read back as sent");
    expect(result.content[0]?.text).not.toMatch(/Logseq UI|own namespace/);
  });

  it("passes typed property values through to core unchanged", async () => {
    // Converting values is core's job: it knows each property's type.
    const ops = makeStubOps();
    const properties = { memberOf: ["MLOps", "SRE"], Level: 3, Active: false, Team: "" };
    await callText(ops, "update_page_properties", { pageName: "Ada", properties });
    expect(ops.updatePageProperties).toHaveBeenCalledWith({ pageName: "Ada", properties });

    await callText(ops, "update_block", { uuid: UUID, properties });
    expect(ops.updateBlock).toHaveBeenCalledWith({ uuid: UUID, properties });

    await callText(ops, "create_block", { content: "hi", pageName: "Ada", properties });
    expect(ops.createBlock).toHaveBeenCalledWith({ content: "hi", pageName: "Ada", properties });
  });

  it("reports unusable property values as an error", async () => {
    const ops = makeStubOps();
    ops.updatePageProperties.mockRejectedValue(
      new LogseqValidationError(
        "Nothing was written - these property values could not be used: memberOf: no page " +
          'titled "Nope" - create it first (values never create pages).',
        "properties"
      )
    );
    const result = await handleToolCall(ops, "update_page_properties", {
      pageName: "Ada",
      properties: { memberOf: "Nope" },
    });
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain('memberOf: no page titled "Nope"');
  });

  it("rejects an object as a property value before calling core", async () => {
    const ops = makeStubOps();
    const result = await handleToolCall(ops, "update_page_properties", {
      pageName: "Ada",
      properties: { memberOf: { title: "MLOps" } },
    });
    expect(result.isError).toBe(true);
    expect(ops.updatePageProperties).not.toHaveBeenCalled();
  });

  it("reports an ambiguous property title instead of writing", async () => {
    const ops = makeStubOps();
    ops.updatePageProperties.mockRejectedValue(
      new LogseqValidationError(
        'Property "Team" is ambiguous: 2 properties share that title ' +
          "(:user.property/team-Ab3k9QpZ, :user.property/team-Cd4m0RsT). Pass the :db/ident instead.",
        "properties",
        "Team"
      )
    );
    const result = await handleToolCall(ops, "update_page_properties", {
      pageName: "Ada",
      properties: { Team: "Platform" },
    });
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain(":user.property/team-Ab3k9QpZ");
    expect(result.content[0]?.text).toContain("Pass the :db/ident instead");
  });

  it("rejects an empty property map", async () => {
    const result = await handleToolCall(makeStubOps(), "update_page_properties", {
      pageName: "Ada",
      properties: {},
    });
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("At least one property is required");
  });

  it("reports the number of blocks created", async () => {
    const ops = makeStubOps();
    const text = await callText(ops, "create_blocks", {
      pageName: "Meeting Notes",
      blocks: [{ content: "## Overview" }],
    });
    expect(ops.createBlocks).toHaveBeenCalledWith({
      pageName: "Meeting Notes",
      blocks: [{ content: "## Overview" }],
    });
    expect(text).toContain('Created 2 blocks under page "Meeting Notes"');
  });

  it("nests a block tree under an existing block", async () => {
    const ops = makeStubOps();
    const text = await callText(ops, "create_blocks", {
      parentBlockUuid: "parent-uuid",
      blocks: [{ content: "First point" }, { content: "Second point" }],
    });
    expect(ops.createBlocks).toHaveBeenCalledWith({
      parentBlockUuid: "parent-uuid",
      blocks: [{ content: "First point" }, { content: "Second point" }],
    });
    expect(text).toContain("under block parent-uuid");
  });

  it("requires exactly one destination for a block tree", async () => {
    const missing = await handleToolCall(makeStubOps(), "create_blocks", {
      blocks: [{ content: "Homeless" }],
    });
    expect(missing.isError).toBe(true);
    expect(missing.content[0]?.text).toContain("Either pageName or parentBlockUuid");

    const both = await handleToolCall(makeStubOps(), "create_blocks", {
      pageName: "Meeting Notes",
      parentBlockUuid: "parent-uuid",
      blocks: [{ content: "Ambiguous" }],
    });
    expect(both.isError).toBe(true);
    expect(both.content[0]?.text).toContain("not both");
  });

  it("requires either a page or a parent block", async () => {
    const result = await handleToolCall(makeStubOps(), "create_block", { content: "orphaned" });
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("Either pageName or parentBlockUuid");
  });

  it("rejects a block addressed to both a page and a parent block", async () => {
    const result = await handleToolCall(makeStubOps(), "create_block", {
      content: "ambiguous",
      pageName: "Meeting Notes",
      parentBlockUuid: "parent-uuid",
    });
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("not both");
  });

  it("truncates long backlink and forward-link lists", async () => {
    const ops = makeStubOps();
    ops.getPageWithContext.mockResolvedValue({
      page: { name: "Hub", content: "", properties: {} },
      backlinks: Array.from({ length: 12 }, (_, i) => ({
        pageName: `P${i}`,
        blockContent: "x",
      })),
      forwardLinks: Array.from({ length: 25 }, (_, i) => `F${i}`),
    });
    const text = await callText(ops, "get_page_with_context", { pageName: "Hub" });
    expect(text).toContain("... and 2 more");
    expect(text).toContain("... and 5 more");
  });

  it("shows (empty) for a page with no content", async () => {
    const ops = makeStubOps();
    ops.getPageWithContext.mockResolvedValue({
      page: { name: "Blank", content: "", properties: {} },
      backlinks: [],
      forwardLinks: [],
    });
    expect(await callText(ops, "get_page_with_context", { pageName: "Blank" })).toContain(
      "(empty)"
    );
  });
});

describe("Task handlers", () => {
  it("creates a task and echoes its status and uuid", async () => {
    const ops = makeStubOps();
    const text = await callText(ops, "create_task", {
      pageName: "Meeting Notes",
      content: "Write the report",
      status: "Doing",
      priority: "High",
      deadline: "2026-08-15",
    });
    expect(text).toContain("Created task: Write the report");
    expect(text).toContain("Status: Doing");
    expect(text).toContain(`UUID: ${TASK.uuid}`);
    expect(ops.createTask).toHaveBeenCalledWith({
      pageName: "Meeting Notes",
      content: "Write the report",
      status: "Doing",
      priority: "High",
      deadline: "2026-08-15",
    });
  });

  it.each([
    ["DONE", "Done"],
    ["LATER", "Todo"],
    ["NOW", "Doing"],
    ["WAITING", "In Review"],
    ["CANCELLED", "Canceled"],
  ])("normalizes the legacy marker %s to %s", async (input, expected) => {
    // Clients written against file graphs still send TODO/LATER/DONE. The Zod
    // transform maps them before core ever sees them.
    const ops = makeStubOps();
    const text = await callText(ops, "mark_task", { uuid: UUID, status: input });
    expect(ops.markTask).toHaveBeenCalledWith(UUID, expected);
    expect(text).toBe(`Set task ${UUID} to ${expected}`);
  });

  it.each([
    ["A", "High"],
    ["B", "Medium"],
    ["C", "Low"],
  ])("normalizes the legacy priority %s to %s", async (input, expected) => {
    const ops = makeStubOps();
    await callText(ops, "set_task_priority", { uuid: UUID, priority: input });
    expect(ops.setTaskPriority).toHaveBeenCalledWith(UUID, expected);
  });

  it("rejects an unknown status with the accepted values", async () => {
    const result = await handleToolCall(makeStubOps(), "mark_task", {
      uuid: UUID,
      status: "Sideways",
    });
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain('Unknown status "Sideways"');
    expect(result.content[0]?.text).toContain("In Review");
  });

  it("rejects an unknown priority with the accepted values", async () => {
    const result = await handleToolCall(makeStubOps(), "set_task_priority", {
      uuid: UUID,
      priority: "Critical",
    });
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain('Unknown priority "Critical"');
    expect(result.content[0]?.text).toContain("Urgent");
  });

  it("clears a priority when passed null", async () => {
    const ops = makeStubOps();
    const text = await callText(ops, "set_task_priority", { uuid: UUID, priority: null });
    expect(ops.setTaskPriority).toHaveBeenCalledWith(UUID, null);
    expect(text).toBe(`Cleared priority of task ${UUID}`);
  });

  it.each([
    ["set_task_deadline", (o: StubOps) => o.setTaskDeadline, "deadline"],
    ["set_task_scheduled", (o: StubOps) => o.setTaskScheduled, "scheduled date"],
  ] as const)("clears a %s when passed null", async (tool, pick, label) => {
    const ops = makeStubOps();
    const text = await callText(ops, tool, { uuid: UUID, date: null });
    expect(pick(ops)).toHaveBeenCalledWith({ uuid: UUID, date: null });
    expect(text).toBe(`Cleared ${label} of task ${UUID}`);
  });

  it("rejects a non-ISO date", async () => {
    const result = await handleToolCall(makeStubOps(), "set_task_deadline", {
      uuid: UUID,
      date: "15/08/2026",
    });
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("YYYY-MM-DD");
  });

  it("reports a partial batch as a success with a failure list", async () => {
    const ops = makeStubOps();
    ops.markTasks.mockResolvedValue({
      success: ["a"],
      failed: [{ uuid: "b", error: "not a task" }],
    });
    const result = await handleToolCall(ops, "mark_tasks", {
      uuids: ["a", "b"],
      status: "Done",
    });
    expect(result.isError).toBeFalsy();
    expect(result.content[0]?.text).toContain("Set 1/2 tasks to Done");
    expect(result.content[0]?.text).toContain("b: not a task");
  });

  it("reports a wholly failed batch as an error", async () => {
    const ops = makeStubOps();
    ops.markTasks.mockResolvedValue({
      success: [],
      failed: [{ uuid: "a", error: "not a task" }],
    });
    const result = await handleToolCall(ops, "mark_tasks", { uuids: ["a"], status: "Done" });
    expect(result.isError).toBe(true);
  });

  it("passes a day count through to getTasksDueSoon", async () => {
    const ops = makeStubOps();
    await callText(ops, "get_tasks_due_soon", { days: 14 });
    expect(ops.getTasksDueSoon).toHaveBeenCalledWith({ days: 14 });
  });

  it("omits days entirely when not supplied, leaving core's default", async () => {
    const ops = makeStubOps();
    await callText(ops, "get_tasks_due_soon", {});
    expect(ops.getTasksDueSoon).toHaveBeenCalledWith({});
  });

  it("returns task stats as JSON", async () => {
    const stats = JSON.parse(await callText(makeStubOps(), "get_task_stats", {})) as {
      byStatus: Record<string, number>;
    };
    expect(stats.byStatus["Doing"]).toBe(1);
  });
});

describe("Journal handlers", () => {
  it("appends to today and returns the new block uuid", async () => {
    const ops = makeStubOps();
    const text = await callText(ops, "append_to_today", { content: "note" });
    expect(ops.appendToToday).toHaveBeenCalledWith("note");
    expect(text).toContain(`Block UUID: ${BLOCK.uuid}`);
  });

  it("rejects empty journal content", async () => {
    const result = await handleToolCall(makeStubOps(), "append_to_today", { content: "" });
    expect(result.isError).toBe(true);
  });
});

describe("Template handlers", () => {
  it("explains the DB-graph template model when there are none", async () => {
    const text = await callText(makeStubOps(), "list_templates", {});
    expect(text).toContain("tagged with the built-in Template class");
  });

  it("lists templates with what they are auto-applied to", async () => {
    const ops = makeStubOps();
    ops.listTemplates.mockResolvedValue({
      total: 1,
      templates: [{ name: "Daily", appliedTo: ["Journal"] }],
    });
    const text = await callText(ops, "list_templates", {});
    expect(text).toContain("**Daily** — auto-applied to: Journal");
  });

  it("flags a missing template as an error", async () => {
    const result = await handleToolCall(makeStubOps(), "get_template", { name: "Nope" });
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toBe("Template not found: Nope");
  });

  it("renders a template body as a nested outline", async () => {
    const ops = makeStubOps();
    ops.getTemplate.mockResolvedValue({
      name: "Daily",
      uuid: BLOCK.uuid,
      appliedTo: [],
      variables: ["name"],
      blocks: [{ content: "## Log", children: [{ content: "{{name}}", children: [] }] }],
    });
    const text = await callText(ops, "get_template", { name: "Daily" });
    expect(text).toContain("Variables: {{name}}");
    expect(text).toContain("- ## Log");
    expect(text).toContain("  - {{name}}");
  });

  it("says variables: none when a template has no placeholders", async () => {
    const ops = makeStubOps();
    ops.getTemplate.mockResolvedValue({
      name: "Flat",
      uuid: BLOCK.uuid,
      appliedTo: [],
      variables: [],
      blocks: [],
    });
    const text = await callText(ops, "get_template", { name: "Flat" });
    expect(text).toContain("Variables: none");
    expect(text).toContain("(empty)");
  });

  it("warns about placeholders left unfilled", async () => {
    const text = await callText(makeStubOps(), "create_blocks_from_template", {
      pageName: "Meeting Notes",
      template: "Daily",
    });
    expect(text).toContain("Left unfilled (no value supplied): name");
  });

  it("reports which placeholders were filled", async () => {
    const text = await callText(makeStubOps(), "create_page_from_template", {
      pageName: "Meeting Notes",
      template: "Daily",
      variables: { name: "Ada" },
    });
    expect(text).toContain("Filled: name");
    expect(text).not.toContain("Left unfilled");
  });

  it("requires a heading when inserting under one", async () => {
    const result = await handleToolCall(makeStubOps(), "create_blocks_from_template", {
      pageName: "Meeting Notes",
      template: "Daily",
      insertPosition: "under-heading",
    });
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("heading is required");
  });
});

describe("Schema handlers", () => {
  it("lists tags with uuid, ident, parents, properties, description and count", async () => {
    const ops = makeStubOps();
    const text = await callText(ops, "list_tags", {});

    expect(ops.listTags).toHaveBeenCalledWith({
      includeBuiltIn: undefined,
      includePlugin: undefined,
    });
    expect(text).toContain("🏷️ 1 tags:");
    expect(text).toContain("**Person** — 3 tagged");
    expect(text).toContain(`uuid: ${TAG.uuid}, ident: ${TAG.ident} (user)`);
    expect(text).toContain("extends: Agent");
    expect(text).toContain("properties: memberOf");
    expect(text).toContain("description: People I work with");
  });

  it("passes the listing filters through", async () => {
    const ops = makeStubOps();
    await callText(ops, "list_tags", { includeBuiltIn: true, includePlugin: true });
    await callText(ops, "list_properties", { includeBuiltIn: true });

    expect(ops.listTags).toHaveBeenCalledWith({ includeBuiltIn: true, includePlugin: true });
    expect(ops.listProperties).toHaveBeenCalledWith({
      includeBuiltIn: true,
      includePlugin: undefined,
    });
  });

  it("says which filters hid things when a listing is empty", async () => {
    const ops = makeStubOps();
    ops.listTags.mockResolvedValue([]);
    ops.listProperties.mockResolvedValue([]);

    expect(await callText(ops, "list_tags", {})).toBe(
      "No tags found. Built-in and plugin ones are hidden; pass includeBuiltIn or includePlugin."
    );
    expect(
      await callText(ops, "list_properties", { includeBuiltIn: true, includePlugin: true })
    ).toBe("No properties found.");
  });

  it("lists properties with type, cardinality, usage and allowed tags", async () => {
    const ops = makeStubOps();
    ops.listProperties.mockResolvedValue([
      { ...PROPERTY, usageCount: 2 },
      { ...PROPERTY, title: "Nickname", type: "default", cardinality: "one", allowedTags: [] },
    ]);
    const text = await callText(ops, "list_properties", {});

    expect(text).toContain("🔧 2 properties:");
    expect(text).toContain("**memberOf** — node, many — used by 2");
    expect(text).toContain("allowed tags: Team");
    // Logseq stores text as "default"; the UI and the tools call it text.
    expect(text).toContain("**Nickname** — text, one");
  });

  it("maps create_tag arguments", async () => {
    const ops = makeStubOps();
    const text = await callText(ops, "create_tag", {
      title: " Person ",
      parents: ["Agent"],
      properties: ["memberOf"],
      description: "People I work with",
    });

    expect(ops.createTag).toHaveBeenCalledWith({
      title: "Person",
      parents: ["Agent"],
      properties: ["memberOf"],
      description: "People I work with",
    });
    expect(text).toContain('✅ Created tag "Person"');
    expect(text).toContain(TAG.uuid);
  });

  it("maps update_tag arguments, passing an empty description through to clear it", async () => {
    const ops = makeStubOps();
    await callText(ops, "update_tag", {
      title: "Person",
      addParents: ["Human"],
      removeParents: ["Agent"],
      removeProperties: ["memberOf"],
      description: "",
    });

    expect(ops.updateTag).toHaveBeenCalledWith({
      title: "Person",
      addParents: ["Human"],
      removeParents: ["Agent"],
      removeProperties: ["memberOf"],
      description: "",
    });
  });

  it("refuses an update_tag with nothing to change", async () => {
    const ops = makeStubOps();
    const result = await handleToolCall(ops, "update_tag", { title: "Person" });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("Nothing to change");
    expect(ops.updateTag).not.toHaveBeenCalled();
  });

  it("maps create_property arguments", async () => {
    const ops = makeStubOps();
    const text = await callText(ops, "create_property", {
      title: "memberOf",
      type: "node",
      cardinality: "many",
      allowedTags: ["Team"],
    });

    expect(ops.createProperty).toHaveBeenCalledWith({
      title: "memberOf",
      type: "node",
      cardinality: "many",
      allowedTags: ["Team"],
    });
    expect(text).toContain('✅ Created property "memberOf"');
    expect(text).toContain("allowed tags: Team");
  });

  it("maps update_property arguments", async () => {
    const ops = makeStubOps();
    await callText(ops, "update_property", {
      title: "memberOf",
      allowedTags: { add: ["Group"], remove: ["Team"] },
      type: "text",
    });

    expect(ops.updateProperty).toHaveBeenCalledWith({
      title: "memberOf",
      allowedTags: { add: ["Group"], remove: ["Team"] },
      type: "text",
    });
  });

  it("reports a replaced property and its notes", async () => {
    const ops = makeStubOps();
    ops.updateProperty.mockResolvedValue({
      property: { ...PROPERTY, cardinality: "one" },
      replaced: {
        uuid: "88888888-8888-4888-8888-888888888888",
        ident: ":user.property/memberof-Old00000",
        title: "memberOf (replaced 2026-12-09 14-49-24-123)",
      },
      notes: ['Dropped the allowed tags "Team": only node properties have them.'],
    });
    const text = await callText(ops, "update_property", { title: "memberOf", cardinality: "one" });

    expect(text).toContain('✅ Updated property "memberOf"');
    expect(text).toContain(
      'was renamed "memberOf (replaced 2026-12-09 14-49-24-123)" and deleted. Use the new uuid'
    );
    expect(text).toContain("⚠️ Dropped the allowed tags");
  });

  it("surfaces core's refusal of a type change", async () => {
    const ops = makeStubOps();
    ops.updateProperty.mockRejectedValue(
      new LogseqValidationError('Property "memberOf" has values on 3 node(s)')
    );
    const result = await handleToolCall(ops, "update_property", { title: "memberOf", type: "url" });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("has values on 3 node(s)");
  });

  it("maps delete_property arguments and says the property is erased", async () => {
    const ops = makeStubOps();
    const text = await callText(ops, "delete_property", { title: " memberOf ", force: true });

    expect(ops.deleteProperty).toHaveBeenCalledWith({ title: "memberOf", force: true });
    expect(text).toContain(
      `🗑️ Deleted property "memberOf" (uuid ${PROPERTY.uuid}, ${PROPERTY.ident})`
    );
    expect(text).toContain("Detached it from tags: Person");
    expect(text).toContain('cannot be restored and the title "memberOf" is free again');
    expect(text).not.toContain("stays reserved");
    expect(text).not.toContain("Removed its values");
  });

  it("leaves force out unless given", async () => {
    const ops = makeStubOps();
    await callText(ops, "delete_property", { title: "memberOf" });

    expect(ops.deleteProperty).toHaveBeenCalledWith({ title: "memberOf" });
  });

  it("reports removed values", async () => {
    const ops = makeStubOps();
    ops.deleteProperty.mockResolvedValue({
      property: PROPERTY,
      removedValues: 4,
      detachedFrom: [],
    });
    const text = await callText(ops, "delete_property", { title: "memberOf", force: true });

    expect(text).toContain("Removed its values from 4 node(s).");
    expect(text).toContain('the title "memberOf" is free again');
    expect(text).not.toContain("Detached it from tags");
  });

  it("surfaces core's refusal while values remain", async () => {
    const ops = makeStubOps();
    ops.deleteProperty.mockRejectedValue(
      new LogseqValidationError('Property "memberOf" still has values on 2 node(s)')
    );
    const result = await handleToolCall(ops, "delete_property", { title: "memberOf" });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("still has values on 2 node(s)");
  });

  it("refuses a delete_property without a title or with a non-boolean force", async () => {
    const ops = makeStubOps();
    const missing = await handleToolCall(ops, "delete_property", {});
    const badForce = await handleToolCall(ops, "delete_property", {
      title: "memberOf",
      force: "yes",
    });

    expect(missing.isError).toBe(true);
    expect(badForce.isError).toBe(true);
    expect(ops.deleteProperty).not.toHaveBeenCalled();
  });

  it("maps add_tags arguments and reports the tags added", async () => {
    const ops = makeStubOps();
    const text = await callText(ops, "add_tags", {
      target: " Meeting Notes ",
      tags: [" Person "],
    });

    expect(ops.addTags).toHaveBeenCalledWith({ target: "Meeting Notes", tags: ["Person"] });
    expect(text).toBe(
      `✅ Added Person to page "Meeting Notes" (uuid ${PAGE.uuid})\nTags now: Person`
    );
  });

  it("names a block by uuid and lists tags it already had", async () => {
    const ops = makeStubOps();
    ops.addTags.mockResolvedValue({
      ...NODE_TAGS,
      node: { uuid: BLOCK.uuid, title: "a block", kind: "block" },
      changed: [],
      unchanged: [{ uuid: TAG.uuid, ident: TAG.ident, title: "Person" }],
    });
    const text = await callText(ops, "add_tags", { target: BLOCK.uuid, tags: ["Person"] });

    expect(text).toBe(
      `ℹ️ Nothing changed on block ${BLOCK.uuid}\nAlready tagged: Person\nTags now: Person`
    );
  });

  it("maps remove_tags and reports removed, missing and inline tags", async () => {
    const ops = makeStubOps();
    ops.removeTags.mockResolvedValue({
      node: { uuid: BLOCK.uuid, title: "a block", kind: "block" },
      changed: [{ uuid: TAG.uuid, ident: TAG.ident, title: "Person" }],
      unchanged: [{ uuid: "u", ident: ":user.class/Team-x", title: "Team" }],
      tags: [],
      notes: ["The block's text still contains the inline tag #Person."],
    });
    const text = await callText(ops, "remove_tags", {
      target: BLOCK.uuid,
      tags: ["Person", "Team"],
    });

    expect(ops.removeTags).toHaveBeenCalledWith({ target: BLOCK.uuid, tags: ["Person", "Team"] });
    expect(text).toContain(`✅ Removed Person from block ${BLOCK.uuid}`);
    expect(text).toContain("Not tagged with: Team");
    expect(text).toContain("Tags now: (none)");
    expect(text).toContain("⚠️ The block's text still contains the inline tag #Person.");
  });

  it.each(["add_tags", "remove_tags"])(
    "refuses %s without a target or with no tags",
    async (name) => {
      const ops = makeStubOps();
      const results = await Promise.all([
        handleToolCall(ops, name, { tags: ["Person"] }),
        handleToolCall(ops, name, { target: "  ", tags: ["Person"] }),
        handleToolCall(ops, name, { target: "Meeting Notes", tags: [] }),
        handleToolCall(ops, name, { target: "Meeting Notes", tags: "Person" }),
        handleToolCall(ops, name, { target: "Meeting Notes", tags: [""] }),
      ]);

      expect(results.every((result) => result.isError)).toBe(true);
      expect(ops.addTags).not.toHaveBeenCalled();
      expect(ops.removeTags).not.toHaveBeenCalled();
    }
  );

  it("surfaces core's refusal of an unknown tag", async () => {
    const ops = makeStubOps();
    ops.addTags.mockRejectedValue(new LogseqNotFoundError("tag", '"Persn"'));
    const result = await handleToolCall(ops, "add_tags", {
      target: "Meeting Notes",
      tags: ["Persn"],
    });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain('tag not found: "Persn"');
  });
});

describe("Error handling", () => {
  it("formats a validation error with the offending field", async () => {
    const result = await handleToolCall(makeStubOps(), "get_page", {});
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("Validation error:");
    expect(result.content[0]?.text).toContain("pageName");
  });

  it("includes context from a Logseq API error", async () => {
    const ops = makeStubOps();
    ops.getPageContent.mockRejectedValue(
      LogseqApiError.fromMethodError("logseq.Editor.getPage", "boom")
    );
    const result = await handleToolCall(ops, "get_page", { pageName: "X" });
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("boom");
    expect(result.content[0]?.text).toContain("logseq.Editor.getPage");
  });

  // "Error:" invites a retry, and retrying a write that quietly landed is what
  // duplicates a block. A write of unknown outcome has to read differently.
  it("labels a write of unknown outcome as uncertain, not failed", async () => {
    const ops = makeStubOps();
    ops.createPage.mockRejectedValue(
      new LogseqIndeterminateWriteError(
        'Create page "X" may or may not have been applied: timed out',
        "logseq.Editor.createPage",
        'A page titled "X" now exists'
      )
    );
    const result = await handleToolCall(ops, "create_page", { pageName: "X" });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toMatch(/^Uncertain:/);
    expect(result.content[0]?.text).toContain("may or may not have been applied");
    expect(result.content[0]?.text).toContain("now exists");
  });

  it("surfaces a not-found error from core", async () => {
    const ops = makeStubOps();
    ops.deletePage.mockRejectedValue(new LogseqNotFoundError("page", "Ghost"));
    const result = await handleToolCall(ops, "delete_page", { pageName: "Ghost" });
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("page not found: Ghost");
  });

  it("surfaces the file-graph rejection from core", async () => {
    // ensureDbGraph throws this when pointed at a 1.x graph. It has to reach
    // the client intact, otherwise the failure looks like an empty graph.
    const ops = makeStubOps();
    ops.listPages.mockRejectedValue(
      new LogseqValidationError("This MCP server requires a Logseq 2.x DB graph.")
    );
    const result = await handleToolCall(ops, "list_pages", {});
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("requires a Logseq 2.x DB graph");
  });

  it("handles a plain Error", async () => {
    const ops = makeStubOps();
    ops.listPages.mockRejectedValue(new Error("network down"));
    const result = await handleToolCall(ops, "list_pages", {});
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toBe("Error: network down");
  });

  it("handles a thrown non-Error", async () => {
    const ops = makeStubOps();
    ops.listPages.mockRejectedValue("just a string");
    const result = await handleToolCall(ops, "list_pages", {});
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toBe("Error: just a string");
  });

  it("treats undefined args as an empty object", async () => {
    const ops = makeStubOps();
    const result = await handleToolCall(ops, "list_pages", undefined);
    expect(result.isError).toBeFalsy();
    expect(ops.listPages).toHaveBeenCalled();
  });
});
