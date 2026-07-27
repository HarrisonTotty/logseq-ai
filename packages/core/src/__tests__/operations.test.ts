import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { LogseqClient } from "../logseq-client.js";
import { LogseqOperations } from "../operations/index.js";
import { mockPage, mockBlock, mockGraph, createErrorFetch } from "./mocks.js";

/**
 * Answers API calls from a per-method map. Values may be static or a function
 * of the call arguments, and every call is recorded for assertions.
 *
 * `checkCurrentIsDbGraph` defaults to true because most operations guard on it.
 */
function stubFetch(responses: Record<string, unknown>) {
  const calls: Array<{ method: string; args: unknown[] }> = [];

  const table: Record<string, unknown> = {
    "logseq.Editor.checkCurrentIsDbGraph": true,
    ...responses,
  };

  const fetchImpl = async (_url: string, options?: RequestInit): Promise<Response> => {
    const body = JSON.parse(options?.body as string) as { method: string; args: unknown[] };
    calls.push({ method: body.method, args: body.args });

    // The operations layer composes getPage + getPageBlocksTree, but fixtures
    // stay written as a single {entity, blocks} page shape.
    if (
      body.method === "logseq.Editor.getPage" ||
      body.method === "logseq.Editor.getPageBlocksTree"
    ) {
      const pageEntry = table["logseq.Editor.getPageData"];
      if (pageEntry !== undefined) {
        const resolved = (typeof pageEntry === "function" ? pageEntry(body.args) : pageEntry) as {
          entity?: unknown;
          blocks?: unknown;
        } | null;
        const value =
          resolved === null || resolved === undefined
            ? null
            : body.method === "logseq.Editor.getPage"
              ? resolved.entity
              : resolved.blocks;
        return new Response(JSON.stringify(value ?? null), { status: 200 });
      }
    }

    const entry = Object.prototype.hasOwnProperty.call(table, body.method)
      ? table[body.method]
      : null;

    const value = typeof entry === "function" ? entry(body.args) : entry;

    return new Response(JSON.stringify(value ?? null), { status: 200 });
  };

  return { fetchImpl, calls };
}

/** Builds the `{entity, blocks}` envelope `getPageData` returns. */
function pageData(page: Record<string, unknown>, blocks: Array<Record<string, unknown>> = []) {
  return { entity: page, blocks };
}

describe("LogseqOperations", () => {
  let ops: LogseqOperations;
  let originalFetch: typeof global.fetch;

  beforeEach(() => {
    ops = new LogseqOperations(new LogseqClient({ baseUrl: "http://localhost:12315" }));
    originalFetch = global.fetch;
  });

  afterEach(() => {
    global.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  describe("search", () => {
    it("returns normalized search results", async () => {
      const { fetchImpl } = stubFetch({
        "logseq.App.search": { blocks: [{ uuid: "p", title: "Test Page", "page?": true }] },
      });
      global.fetch = fetchImpl as typeof fetch;

      expect(await ops.search("test")).toEqual([{ page: "Test Page", isPage: true }]);
    });

    it("throws on API error", async () => {
      global.fetch = createErrorFetch("Network error") as typeof fetch;
      await expect(ops.search("test")).rejects.toThrow("Search failed");
    });
  });

  describe("getPage", () => {
    it("returns the page with its blocks in one call", async () => {
      const { fetchImpl, calls } = stubFetch({
        "logseq.Editor.getPageData": pageData(
          { id: 1, uuid: mockPage.uuid, name: "test page", title: "Test Page" },
          [{ id: 5, uuid: "b1", title: "hello" }]
        ),
      });
      global.fetch = fetchImpl as typeof fetch;

      const result = await ops.getPage("Test Page");

      expect(result?.page.title).toBe("Test Page");
      expect(result?.blocks[0]?.title).toBe("hello");
      // Composed from getPage + getPageBlocksTree so nested blocks survive.
      expect(calls.filter((c) => c.method === "logseq.Editor.getPageBlocksTree")).toHaveLength(1);
    });

    it("returns null when the page does not exist", async () => {
      const { fetchImpl } = stubFetch({ "logseq.Editor.getPageData": null });
      global.fetch = fetchImpl as typeof fetch;

      expect(await ops.getPage("Nonexistent")).toBeNull();
    });
  });

  describe("getPageContent", () => {
    it("renders the block tree as an indented outline", async () => {
      const { fetchImpl } = stubFetch({
        "logseq.Editor.getPageData": pageData({ id: 1, uuid: "u", title: "Test Page" }, [
          { id: 1, uuid: "a", title: "First" },
          {
            id: 2,
            uuid: "b",
            title: "Parent",
            children: [
              { id: 3, uuid: "c", title: "Child 1" },
              { id: 4, uuid: "d", title: "Child 2" },
            ],
          },
        ]),
      });
      global.fetch = fetchImpl as typeof fetch;

      expect(await ops.getPageContent("Test Page")).toBe(
        "- First\n- Parent\n  - Child 1\n  - Child 2"
      );
    });

    it("returns null for a nonexistent page", async () => {
      const { fetchImpl } = stubFetch({ "logseq.Editor.getPageData": null });
      global.fetch = fetchImpl as typeof fetch;

      expect(await ops.getPageContent("Nope")).toBeNull();
    });
  });

  describe("ensureDbGraph", () => {
    it("refuses to run against a file graph", async () => {
      const { fetchImpl } = stubFetch({ "logseq.Editor.checkCurrentIsDbGraph": false });
      global.fetch = fetchImpl as typeof fetch;

      await expect(ops.listPages()).rejects.toThrow(/DB graph/);
    });

    it("checks only once per instance", async () => {
      const { fetchImpl, calls } = stubFetch({ "logseq.DB.datascriptQuery": [] });
      global.fetch = fetchImpl as typeof fetch;

      await ops.listPages();
      await ops.listPages();

      expect(calls.filter((c) => c.method === "logseq.Editor.checkCurrentIsDbGraph")).toHaveLength(
        1
      );
    });
  });

  describe("listPages", () => {
    it("returns content pages sorted by title", async () => {
      const { fetchImpl, calls } = stubFetch({
        "logseq.DB.datascriptQuery": [
          ["Zebra", "u1"],
          ["Apple", "u2"],
        ],
      });
      global.fetch = fetchImpl as typeof fetch;

      const pages = await ops.listPages();

      expect(pages.map((p) => p.name)).toEqual(["Apple", "Zebra"]);

      // Excludes recycled and built-in pages, and non-content page types.
      const query = calls.find((c) => c.method === "logseq.DB.datascriptQuery")?.args[0] as string;
      expect(query).toContain(":logseq.class/Page");
      expect(query).toContain("deleted-at");
      expect(query).toContain("built-in?");
    });
  });

  describe("createPage", () => {
    it("creates a page without navigating the UI", async () => {
      const { fetchImpl, calls } = stubFetch({
        "logseq.Editor.createPage": { id: 1, uuid: "u", name: "new page", title: "New Page" },
      });
      global.fetch = fetchImpl as typeof fetch;

      const page = await ops.createPage("New Page");

      expect((page as { title: string }).title).toBe("New Page");
      const createCall = calls.find((c) => c.method === "logseq.Editor.createPage");
      expect((createCall?.args[2] as { redirect: boolean }).redirect).toBe(false);
    });

    it("applies tags after creating the page", async () => {
      const { fetchImpl, calls } = stubFetch({
        "logseq.Editor.createPage": { id: 1, uuid: "page-uuid", title: "Tool X" },
      });
      global.fetch = fetchImpl as typeof fetch;

      await ops.createPage({ pageName: "Tool X", tags: ["Tool"] });

      const tagCall = calls.find((c) => c.method === "logseq.Editor.addBlockTag");
      expect(tagCall?.args).toEqual(["page-uuid", "Tool"]);
    });

    it("adds initial content as a block", async () => {
      const { fetchImpl, calls } = stubFetch({
        "logseq.Editor.createPage": { id: 1, uuid: "u", title: "New Page" },
        "logseq.Editor.appendBlockInPage": { id: 2, uuid: "b", title: "Initial" },
      });
      global.fetch = fetchImpl as typeof fetch;

      await ops.createPage("New Page", "Initial");

      const append = calls.find((c) => c.method === "logseq.Editor.appendBlockInPage");
      expect(append?.args[1]).toBe("Initial");
    });

    it("throws when Logseq returns no page", async () => {
      const { fetchImpl } = stubFetch({ "logseq.Editor.createPage": null });
      global.fetch = fetchImpl as typeof fetch;

      await expect(ops.createPage("New Page")).rejects.toThrow(/no page/);
    });
  });

  describe("createBlock", () => {
    it("appends to a page", async () => {
      const { fetchImpl, calls } = stubFetch({
        "logseq.Editor.appendBlockInPage": { id: 1, uuid: "b", title: "New" },
      });
      global.fetch = fetchImpl as typeof fetch;

      const block = await ops.createBlock({ pageName: "Page", content: "New" });

      expect(block.uuid).toBe("b");
      expect(calls.some((c) => c.method === "logseq.Editor.appendBlockInPage")).toBe(true);
    });

    it("nests under a parent block", async () => {
      const { fetchImpl, calls } = stubFetch({
        "logseq.Editor.insertBlock": { id: 1, uuid: "b", title: "Child" },
      });
      global.fetch = fetchImpl as typeof fetch;

      await ops.createBlock({ parentBlockUuid: "parent", content: "Child" });

      const insert = calls.find((c) => c.method === "logseq.Editor.insertBlock");
      expect(insert?.args[0]).toBe("parent");
      expect((insert?.args[2] as { sibling: boolean }).sibling).toBe(false);
    });

    it("throws when neither pageName nor parentBlockUuid is given", async () => {
      await expect(ops.createBlock({ content: "x" })).rejects.toThrow(
        /pageName or parentBlockUuid/
      );
    });

    // Honouring one and dropping the other is the silent-misfire shape this
    // layer exists to catch.
    it("throws when both pageName and parentBlockUuid are given", async () => {
      await expect(
        ops.createBlock({ content: "x", pageName: "Page", parentBlockUuid: "parent" })
      ).rejects.toThrow(/not both/);
    });
  });

  describe("updateBlock", () => {
    it("updates text", async () => {
      const { fetchImpl, calls } = stubFetch({});
      global.fetch = fetchImpl as typeof fetch;

      await ops.updateBlock({ uuid: "b", content: "Updated" });

      const call = calls.find((c) => c.method === "logseq.Editor.updateBlock");
      expect(call?.args).toEqual(["b", "Updated"]);
    });

    it("throws when neither content nor properties is given", async () => {
      await expect(ops.updateBlock({ uuid: "b" })).rejects.toThrow(/content or properties/);
    });
  });

  describe("deleteBlock", () => {
    it("removes the block", async () => {
      const { fetchImpl, calls } = stubFetch({});
      global.fetch = fetchImpl as typeof fetch;

      await ops.deleteBlock("b");

      expect(calls.some((c) => c.method === "logseq.Editor.removeBlock")).toBe(true);
    });
  });

  describe("getBlock", () => {
    it("returns the block when it exists", async () => {
      const { fetchImpl } = stubFetch({ "logseq.Editor.getBlock": mockBlock });
      global.fetch = fetchImpl as typeof fetch;

      expect((await ops.getBlock(mockBlock.uuid))?.title).toBe("This is a test block");
    });

    it("returns null when it does not", async () => {
      const { fetchImpl } = stubFetch({ "logseq.Editor.getBlock": null });
      global.fetch = fetchImpl as typeof fetch;

      expect(await ops.getBlock("missing")).toBeNull();
    });
  });

  describe("getCurrentGraph", () => {
    it("returns graph info", async () => {
      const { fetchImpl } = stubFetch({ "logseq.App.getCurrentGraph": mockGraph });
      global.fetch = fetchImpl as typeof fetch;

      expect(await ops.getCurrentGraph()).toEqual(mockGraph);
    });

    it("returns null when no graph is open", async () => {
      const { fetchImpl } = stubFetch({ "logseq.App.getCurrentGraph": null });
      global.fetch = fetchImpl as typeof fetch;

      expect(await ops.getCurrentGraph()).toBeNull();
    });
  });

  describe("createBlocks", () => {
    it("returns an empty result for an empty array", async () => {
      expect(await ops.createBlocks("Page", [])).toEqual({ created: 0, rootBlocks: [] });
    });

    it("anchors the first block then batches the rest", async () => {
      const { fetchImpl, calls } = stubFetch({
        "logseq.Editor.getPageData": pageData({ id: 1, uuid: "p", title: "Page" }),
        "logseq.Editor.appendBlockInPage": { id: 1, uuid: "anchor", title: "First" },
        "logseq.Editor.insertBatchBlock": [
          { id: 2, uuid: "s2", title: "Second" },
          { id: 3, uuid: "s3", title: "Third" },
        ],
      });
      global.fetch = fetchImpl as typeof fetch;

      const result = await ops.createBlocks("Page", [
        { content: "First" },
        { content: "Second" },
        { content: "Third" },
      ]);

      expect(result.created).toBe(3);
      expect(result.rootBlocks.map((b) => b.content)).toEqual(["First", "Second", "Third"]);

      const batch = calls.find((c) => c.method === "logseq.Editor.insertBatchBlock");
      expect((batch?.args[2] as { sibling: boolean }).sibling).toBe(true);
    });

    it("counts nested children", async () => {
      const { fetchImpl } = stubFetch({
        "logseq.Editor.getPageData": pageData({ id: 1, uuid: "p", title: "Page" }),
        "logseq.Editor.appendBlockInPage": { id: 1, uuid: "anchor", title: "Section" },
        "logseq.Editor.insertBatchBlock": [],
      });
      global.fetch = fetchImpl as typeof fetch;

      const result = await ops.createBlocks("Page", [
        {
          content: "Section",
          children: [{ content: "One" }, { content: "Two", children: [{ content: "Deep" }] }],
        },
      ]);

      expect(result.created).toBe(4);
    });

    it("truncates long content in the result summary", async () => {
      const long = "x".repeat(80);
      const { fetchImpl } = stubFetch({
        "logseq.Editor.getPageData": pageData({ id: 1, uuid: "p", title: "Page" }),
        "logseq.Editor.appendBlockInPage": { id: 1, uuid: "anchor", title: long },
      });
      global.fetch = fetchImpl as typeof fetch;

      const result = await ops.createBlocks("Page", [{ content: long }]);

      expect(result.rootBlocks[0]?.content).toHaveLength(53);
      expect(result.rootBlocks[0]?.content.endsWith("...")).toBe(true);
    });

    it("throws when the page does not exist", async () => {
      const { fetchImpl } = stubFetch({ "logseq.Editor.getPageData": null });
      global.fetch = fetchImpl as typeof fetch;

      await expect(ops.createBlocks("Missing", [{ content: "x" }])).rejects.toThrow(
        /page not found/i
      );
    });

    describe("under an existing block", () => {
      it("nests the whole tree beneath the parent", async () => {
        const { fetchImpl, calls } = stubFetch({
          "logseq.Editor.getBlock": { id: 7, uuid: "parent", title: "## Section" },
          "logseq.Editor.insertBatchBlock": [
            { id: 8, uuid: "c1", title: "One" },
            { id: 9, uuid: "c2", title: "Two" },
          ],
        });
        global.fetch = fetchImpl as typeof fetch;

        const result = await ops.createBlocks({
          parentBlockUuid: "parent",
          blocks: [{ content: "One" }, { content: "Two", children: [{ content: "Deep" }] }],
        });

        expect(result.created).toBe(3);
        expect(result.rootBlocks.map((b) => b.uuid)).toEqual(["c1", "c2"]);

        // sibling:false is what makes the tree land *inside* the parent rather
        // than after it.
        const batch = calls.find((c) => c.method === "logseq.Editor.insertBatchBlock");
        expect(batch?.args[0]).toBe("parent");
        expect((batch?.args[2] as { sibling: boolean }).sibling).toBe(false);

        // No page lookup is involved: the parent block names the destination.
        expect(calls.some((c) => c.method === "logseq.Editor.appendBlockInPage")).toBe(false);
      });

      it("throws when the parent block does not exist", async () => {
        const { fetchImpl } = stubFetch({ "logseq.Editor.getBlock": null });
        global.fetch = fetchImpl as typeof fetch;

        await expect(
          ops.createBlocks({ parentBlockUuid: "gone", blocks: [{ content: "x" }] })
        ).rejects.toThrow(/block not found/i);
      });

      it("throws when neither or both destinations are given", async () => {
        await expect(ops.createBlocks({ blocks: [{ content: "x" }] })).rejects.toThrow(
          /pageName or parentBlockUuid/
        );

        await expect(
          ops.createBlocks({
            pageName: "Page",
            parentBlockUuid: "parent",
            blocks: [{ content: "x" }],
          })
        ).rejects.toThrow(/pageName or parentBlockUuid/);
      });
    });

    // insertBatchBlock writes [[Page]] as text without creating the target
    // entity, so the block ends up with no :block/refs and the link is dead.
    // Content carrying a reference has to go through the single-block path.
    describe("page references", () => {
      const refStubs = {
        "logseq.Editor.getPageData": pageData({ id: 1, uuid: "p", title: "Page" }),
        "logseq.Editor.appendBlockInPage": { id: 1, uuid: "anchor", title: "First" },
        "logseq.Editor.insertBlock": { id: 9, uuid: "inserted", title: "Ref" },
        "logseq.Editor.insertBatchBlock": [{ id: 2, uuid: "s2", title: "Second" }],
      };

      const methodsUsed = (calls: Array<{ method: string }>) => calls.map((c) => c.method);

      it("avoids insertBatchBlock when a sibling carries a reference", async () => {
        const { fetchImpl, calls } = stubFetch(refStubs);
        global.fetch = fetchImpl as typeof fetch;

        await ops.createBlocks("Page", [{ content: "First" }, { content: "See [[Matroid]]" }]);

        expect(methodsUsed(calls)).toContain("logseq.Editor.insertBlock");
        expect(methodsUsed(calls)).not.toContain("logseq.Editor.insertBatchBlock");
      });

      it("avoids insertBatchBlock when a nested child carries a reference", async () => {
        const { fetchImpl, calls } = stubFetch(refStubs);
        global.fetch = fetchImpl as typeof fetch;

        await ops.createBlocks("Page", [
          {
            content: "First",
            children: [{ content: "Plain", children: [{ content: "Deep [[Matroid]]" }] }],
          },
        ]);

        expect(methodsUsed(calls)).not.toContain("logseq.Editor.insertBatchBlock");
      });

      it("still batches when nothing references a page", async () => {
        const { fetchImpl, calls } = stubFetch(refStubs);
        global.fetch = fetchImpl as typeof fetch;

        await ops.createBlocks("Page", [{ content: "First" }, { content: "Second" }]);

        expect(methodsUsed(calls)).toContain("logseq.Editor.insertBatchBlock");
        expect(methodsUsed(calls)).not.toContain("logseq.Editor.insertBlock");
      });

      it("keeps document order by chaining each sibling after the last", async () => {
        const { fetchImpl, calls } = stubFetch(refStubs);
        global.fetch = fetchImpl as typeof fetch;

        await ops.createBlocks("Page", [
          { content: "First" },
          { content: "A [[Matroid]]" },
          { content: "B [[Matroid]]" },
        ]);

        const inserts = calls.filter((c) => c.method === "logseq.Editor.insertBlock");
        expect(inserts.map((c) => c.args[0])).toEqual(["anchor", "inserted"]);
        expect(inserts.every((c) => (c.args[2] as { sibling: boolean }).sibling)).toBe(true);
      });

      it("nests children under their parent rather than after it", async () => {
        const { fetchImpl, calls } = stubFetch(refStubs);
        global.fetch = fetchImpl as typeof fetch;

        await ops.createBlocks("Page", [
          { content: "First", children: [{ content: "Child [[Matroid]]" }] },
        ]);

        const inserts = calls.filter((c) => c.method === "logseq.Editor.insertBlock");
        expect(inserts).toHaveLength(1);
        expect(inserts[0]?.args[0]).toBe("anchor");
        expect((inserts[0]?.args[2] as { sibling: boolean }).sibling).toBe(false);
      });
    });
  });

  describe("getPages (batch)", () => {
    it("reports found and missing pages", async () => {
      const { fetchImpl } = stubFetch({
        "logseq.Editor.getPageData": (args: unknown[]) =>
          args[0] === "Exists" ? pageData({ id: 1, uuid: "u", title: "Exists" }, []) : null,
        "logseq.Editor.getPageProperties": {},
      });
      global.fetch = fetchImpl as typeof fetch;

      const result = await ops.getPages(["Exists", "Missing"]);

      expect(result.found).toBe(1);
      expect(result.missing).toBe(1);
      expect(result.pages.find((p) => p.name === "Exists")?.exists).toBe(true);
    });

    it("returns an empty result for empty input", async () => {
      expect(await ops.getPages([])).toEqual({ pages: [], found: 0, missing: 0 });
    });
  });

  describe("getGraphStats", () => {
    it("aggregates counts by tag", async () => {
      const { fetchImpl } = stubFetch({
        "logseq.DB.datascriptQuery": (args: unknown[]) => {
          const query = args[0] as string;
          if (query.includes(":logseq.class/Journal") && query.includes("count")) return [[3]];
          if (query.includes(":logseq.class/Task")) return [[7]];
          if (query.includes("?tag-title (count ?p)")) {
            return [
              ["Person", 4],
              ["Tool", 2],
            ];
          }
          if (query.includes("(count ?p)")) return [[12]];
          return [];
        },
      });
      global.fetch = fetchImpl as typeof fetch;

      const stats = await ops.getGraphStats();

      expect(stats.totalPages).toBe(12);
      expect(stats.journalPages).toBe(3);
      expect(stats.tasks).toBe(7);
      expect(stats.pagesByTag).toEqual({ Person: 4, Tool: 2 });
    });
  });

  describe("findMissingPages", () => {
    it("groups referencing pages and sorts by reference count", async () => {
      const { fetchImpl } = stubFetch({
        "logseq.DB.datascriptQuery": [
          ["Stub A", "Page 1"],
          ["Stub A", "Page 2"],
          ["Stub B", "Page 1"],
        ],
      });
      global.fetch = fetchImpl as typeof fetch;

      const result = await ops.findMissingPages();

      expect(result.total).toBe(2);
      expect(result.missingPages[0]?.name).toBe("Stub A");
      expect(result.missingPages[0]?.referenceCount).toBe(2);
      expect(result.missingPages[0]?.referencedBy).toEqual(["Page 1", "Page 2"]);
    });

    it("filters by minimum references", async () => {
      const { fetchImpl } = stubFetch({
        "logseq.DB.datascriptQuery": [
          ["Stub A", "Page 1"],
          ["Stub A", "Page 2"],
          ["Stub B", "Page 1"],
        ],
      });
      global.fetch = fetchImpl as typeof fetch;

      const result = await ops.findMissingPages(2);

      expect(result.total).toBe(1);
      expect(result.missingPages[0]?.name).toBe("Stub A");
    });
  });

  describe("findPagesByProperties", () => {
    it("matches on property values case-insensitively", async () => {
      const { fetchImpl } = stubFetch({
        "logseq.DB.datascriptQuery": [
          ["Alice", "u1"],
          ["Bob", "u2"],
        ],
        "logseq.Editor.getPageProperties": (args: unknown[]) =>
          args[0] === "u1" ? { Team: "Platform" } : { Team: "Research" },
      });
      global.fetch = fetchImpl as typeof fetch;

      const result = await ops.findPagesByProperties({ properties: { Team: "platform" } });

      expect(result.pages.map((p) => p.name)).toEqual(["Alice"]);
    });

    it("finds pages missing a property", async () => {
      const { fetchImpl } = stubFetch({
        "logseq.DB.datascriptQuery": [
          ["Alice", "u1"],
          ["Bob", "u2"],
        ],
        "logseq.Editor.getPageProperties": (args: unknown[]) =>
          args[0] === "u1" ? { Team: "Platform", Email: "a@x" } : { Team: "Platform" },
      });
      global.fetch = fetchImpl as typeof fetch;

      const result = await ops.findPagesByProperties({ missingProperties: ["Email"] });

      expect(result.pages.map((p) => p.name)).toEqual(["Bob"]);
    });

    it("ignores Logseq's :block/tags entry", async () => {
      const { fetchImpl } = stubFetch({
        "logseq.DB.datascriptQuery": [["Alice", "u1"]],
        "logseq.Editor.getPageProperties": { ":block/tags": ["Page"], Team: "Platform" },
      });
      global.fetch = fetchImpl as typeof fetch;

      const result = await ops.findPagesByProperties({});

      expect(result.pages[0]?.properties).toEqual({ Team: "Platform" });
    });
  });

  describe("findOrphanPages", () => {
    it("excludes journals by default", async () => {
      const { fetchImpl } = stubFetch({
        "logseq.DB.datascriptQuery": (args: unknown[]) => {
          const query = args[0] as string;
          if (query.includes("not-join")) {
            return [
              ["Lonely", "u1"],
              ["Jul 27th, 2026", "u2"],
            ];
          }
          if (query.includes(":logseq.class/Journal")) return [["Jul 27th, 2026"]];
          return [];
        },
      });
      global.fetch = fetchImpl as typeof fetch;

      const result = await ops.findOrphanPages();

      expect(result.orphanPages.map((p) => p.name)).toEqual(["Lonely"]);
    });

    it("filters by tag", async () => {
      const { fetchImpl } = stubFetch({
        "logseq.DB.datascriptQuery": (args: unknown[]) => {
          const query = args[0] as string;
          if (query.includes("not-join")) {
            return [
              ["Alice", "u1"],
              ["Widget", "u2"],
            ];
          }
          if (query.includes(":logseq.class/Journal")) return [];
          if (query.includes("?page-title ?tag-title")) {
            return [
              ["Alice", "Person"],
              ["Widget", "Tool"],
            ];
          }
          return [];
        },
      });
      global.fetch = fetchImpl as typeof fetch;

      const result = await ops.findOrphanPages({ tag: "person" });

      expect(result.orphanPages.map((p) => p.name)).toEqual(["Alice"]);
      expect(result.orphanPages[0]?.tags).toEqual(["Person"]);
    });
  });

  describe("updatePageProperties", () => {
    it("writes each property through upsertBlockProperty", async () => {
      // The operation reads properties back after writing, so the stub has to
      // reflect the write: "Old" before, "Platform" after.
      let reads = 0;
      const { fetchImpl, calls } = stubFetch({
        "logseq.Editor.getPageData": pageData({ id: 1, uuid: "page-uuid", title: "Alice" }),
        "logseq.Editor.getPageProperties": () => ({ Team: reads++ === 0 ? "Old" : "Platform" }),
        "logseq.DB.datascriptQuery": [[":user.property/team", "Team"]],
      });
      global.fetch = fetchImpl as typeof fetch;

      const result = await ops.updatePageProperties({
        pageName: "Alice",
        properties: { Team: "Platform" },
      });

      const set = calls.find((c) => c.method === "logseq.Editor.upsertBlockProperty");
      expect(set?.args).toEqual(["page-uuid", "user.property/team", "Platform"]);
      expect(result.changed).toBe(1);
      expect(result.unwritten).toEqual([]);
    });

    it("reports a property Logseq accepted but did not store", async () => {
      // upsertBlockProperty returns success even when the value is discarded,
      // which is what happens when the property cannot be created in the
      // caller's namespace. Only the read-back reveals it.
      const { fetchImpl } = stubFetch({
        "logseq.Editor.getPageData": pageData({ id: 1, uuid: "page-uuid", title: "Alice" }),
        "logseq.Editor.getPageProperties": { Team: "Old" },
        "logseq.DB.datascriptQuery": [[":user.property/team", "Team"]],
      });
      global.fetch = fetchImpl as typeof fetch;

      const result = await ops.updatePageProperties({
        pageName: "Alice",
        properties: { Team: "Platform" },
      });

      expect(result.changed).toBe(0);
      expect(result.unwritten).toEqual(["Team"]);
    });

    it("treats an empty value as a successful clear", async () => {
      let reads = 0;
      const { fetchImpl } = stubFetch({
        "logseq.Editor.getPageData": pageData({ id: 1, uuid: "page-uuid", title: "Alice" }),
        "logseq.Editor.getPageProperties": () => (reads++ === 0 ? { Team: "Old" } : {}),
        "logseq.DB.datascriptQuery": [[":user.property/team", "Team"]],
      });
      global.fetch = fetchImpl as typeof fetch;

      const result = await ops.updatePageProperties({
        pageName: "Alice",
        properties: { Team: "" },
      });

      expect(result.changed).toBe(1);
      expect(result.unwritten).toEqual([]);
    });

    it("creates the property when it does not exist yet", async () => {
      const { fetchImpl, calls } = stubFetch({
        "logseq.Editor.getPageData": pageData({ id: 1, uuid: "page-uuid", title: "Alice" }),
        "logseq.Editor.getPageProperties": {},
        "logseq.DB.datascriptQuery": [],
        "logseq.Editor.upsertProperty": { ident: ":plugin.property._test_plugin/Nickname" },
      });
      global.fetch = fetchImpl as typeof fetch;

      await ops.updatePageProperties({
        pageName: "Alice",
        properties: { Nickname: "Al" },
      });

      expect(calls.some((c) => c.method === "logseq.Editor.upsertProperty")).toBe(true);
      const set = calls.find((c) => c.method === "logseq.Editor.upsertBlockProperty");
      expect(set?.args[1]).toBe("plugin.property._test_plugin/Nickname");
    });

    it("throws when the page does not exist", async () => {
      const { fetchImpl } = stubFetch({ "logseq.Editor.getPageData": null });
      global.fetch = fetchImpl as typeof fetch;

      await expect(
        ops.updatePageProperties({ pageName: "Nope", properties: { A: "b" } })
      ).rejects.toThrow(/page not found/i);
    });
  });

  describe("getPageWithContext", () => {
    it("returns backlinks and forward links", async () => {
      const { fetchImpl } = stubFetch({
        "logseq.Editor.getPageData": pageData(
          { id: 1, uuid: "6a678ba2-956d-463d-9e9e-b1a923532be3", title: "MLOps" },
          [{ id: 2, uuid: "b", title: "Body text" }]
        ),
        "logseq.Editor.getPageProperties": {},
        "logseq.DB.datascriptQuery": (args: unknown[]) => {
          const query = args[0] as string;
          if (query.includes("?ref-page-title")) {
            return [["Team Page", "see [[MLOps]]", "blk1"]];
          }
          if (query.includes("?linked-title")) {
            return [["Kubernetes"], ["Docker"], ["Kubernetes"]];
          }
          return [];
        },
      });
      global.fetch = fetchImpl as typeof fetch;

      const context = await ops.getPageWithContext("MLOps");

      expect(context?.page.content).toBe("- Body text");
      expect(context?.backlinks).toEqual([
        { pageName: "Team Page", blockContent: "see [[MLOps]]", blockUuid: "blk1" },
      ]);
      expect(context?.forwardLinks).toEqual(["Docker", "Kubernetes"]);
    });

    it("returns null for a nonexistent page", async () => {
      const { fetchImpl } = stubFetch({ "logseq.Editor.getPageData": null });
      global.fetch = fetchImpl as typeof fetch;

      expect(await ops.getPageWithContext("Nope")).toBeNull();
    });
  });
});
