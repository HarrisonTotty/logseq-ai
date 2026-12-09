import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { LogseqClient } from "../logseq-client.js";
import { LogseqOperations } from "../operations/index.js";
import { LogseqIndeterminateWriteError } from "../errors.js";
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

/** Answers with an empty 200 body, which is how a stalled Logseq replies. */
function emptyBody(): Response {
  return new Response("", { status: 200 });
}

/** Answers with a JSON body. */
function json(value: unknown): Response {
  return new Response(JSON.stringify(value ?? null), { status: 200 });
}

/** Answers the way Logseq reports a handler that threw. */
function handlerError(message: string): Response {
  return new Response(JSON.stringify({ error: message }), { status: 500 });
}

/**
 * Routes each method to its own handler, so a single call can fail while the
 * rest succeed. Anything unlisted answers null.
 */
function routeFetch(routes: Record<string, (args: unknown[]) => Response>) {
  const calls: string[] = [];

  const fetchImpl = async (_url: string, options?: RequestInit): Promise<Response> => {
    const body = JSON.parse(options?.body as string) as { method: string; args: unknown[] };
    calls.push(body.method);
    const route = routes[body.method];
    return route ? route(body.args) : json(null);
  };

  return { fetchImpl, calls };
}

/**
 * Uuids for reference tests. They have to be well-formed: the write path only
 * treats a reference as resolved once it holds a real uuid, and the ref
 * verification query inlines them as `#uuid` literals.
 */
const PAGE_UUID = "6a678ba2-0000-4000-8000-000000000001";
const MATROID_UUID = "6a678ba2-0000-4000-8000-000000000002";
const ANCHOR_UUID = "6a678e27-0000-4000-8000-000000000010";
const BATCHED_UUID = "6a678e27-0000-4000-8000-000000000011";
const INSERTED_UUID = "6a678e27-0000-4000-8000-000000000012";
const PARENT_UUID = "6a678e27-0000-4000-8000-000000000020";
const LAST_CHILD_UUID = "6a678e27-0000-4000-8000-000000000021";
/** The block a `((uuid))` reference in test content points at. */
const TARGET_UUID = "6a678e27-0000-4000-8000-000000000030";

describe("LogseqOperations", () => {
  let ops: LogseqOperations;
  let originalFetch: typeof global.fetch;

  beforeEach(() => {
    ops = new LogseqOperations(
      new LogseqClient({ baseUrl: "http://localhost:12315", retryBaseDelayMs: 0 }),
      { readBackGraceMs: 0 }
    );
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

    // A DB graph stores references as [[uuid]]. Rendering that verbatim gives
    // output nobody can check against the Logseq UI.
    it("renders page references by title", async () => {
      const { fetchImpl, calls } = stubFetch({
        "logseq.Editor.getPageData": pageData({ id: 1, uuid: "u", title: "Test Page" }, [
          { id: 1, uuid: "a", title: `See [[${MATROID_UUID}]] and [[${PAGE_UUID}]]` },
        ]),
        "logseq.DB.datascriptQuery": [
          [MATROID_UUID, "Matroid"],
          [PAGE_UUID, "Page"],
        ],
      });
      global.fetch = fetchImpl as typeof fetch;

      expect(await ops.getPageContent("Test Page")).toBe("- See [[Matroid]] and [[Page]]");
      // Both uuids resolve in a single query, not one lookup each.
      expect(calls.filter((c) => c.method === "logseq.DB.datascriptQuery")).toHaveLength(1);
    });

    it("leaves a reference alone when its target cannot be named", async () => {
      const { fetchImpl } = stubFetch({
        "logseq.Editor.getPageData": pageData({ id: 1, uuid: "u", title: "Test Page" }, [
          { id: 1, uuid: "a", title: `Gone: [[${MATROID_UUID}]]` },
        ]),
        "logseq.DB.datascriptQuery": [],
      });
      global.fetch = fetchImpl as typeof fetch;

      // Showing the raw uuid beats silently dropping the link.
      expect(await ops.getPageContent("Test Page")).toBe(`- Gone: [[${MATROID_UUID}]]`);
    });

    it("skips the lookup when there is nothing to resolve", async () => {
      const { fetchImpl, calls } = stubFetch({
        "logseq.Editor.getPageData": pageData({ id: 1, uuid: "u", title: "Test Page" }, [
          { id: 1, uuid: "a", title: "Plain text" },
        ]),
      });
      global.fetch = fetchImpl as typeof fetch;

      await ops.getPageContent("Test Page");
      expect(calls.filter((c) => c.method === "logseq.DB.datascriptQuery")).toHaveLength(0);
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

    it("nests under a childless parent block", async () => {
      const { fetchImpl, calls } = stubFetch({
        "logseq.DB.datascriptQuery": [],
        "logseq.Editor.insertBlock": { id: 1, uuid: "b", title: "Child" },
      });
      global.fetch = fetchImpl as typeof fetch;

      await ops.createBlock({ parentBlockUuid: PARENT_UUID, content: "Child" });

      const insert = calls.find((c) => c.method === "logseq.Editor.insertBlock");
      expect(insert?.args[0]).toBe(PARENT_UUID);
      expect((insert?.args[2] as { sibling: boolean }).sibling).toBe(false);
    });

    // insertBlock with sibling:false lands *before* existing children, so a
    // parent that already has children needs its last child as the anchor.
    it("appends after the parent's last child", async () => {
      const { fetchImpl, calls } = stubFetch({
        "logseq.DB.datascriptQuery": [
          [LAST_CHILD_UUID, "a2"],
          ["6a678e27-0000-4000-8000-000000000022", "a0"],
          ["6a678e27-0000-4000-8000-000000000023", "a1"],
        ],
        "logseq.Editor.insertBlock": { id: 1, uuid: "b", title: "Child" },
      });
      global.fetch = fetchImpl as typeof fetch;

      await ops.createBlock({ parentBlockUuid: PARENT_UUID, content: "Child" });

      const insert = calls.find((c) => c.method === "logseq.Editor.insertBlock");
      expect(insert?.args[0]).toBe(LAST_CHILD_UUID);
      expect((insert?.args[2] as { sibling: boolean }).sibling).toBe(true);
    });

    it("inserts as first child when before is requested", async () => {
      const { fetchImpl, calls } = stubFetch({
        "logseq.Editor.insertBlock": { id: 1, uuid: "b", title: "Child" },
      });
      global.fetch = fetchImpl as typeof fetch;

      await ops.createBlock({ parentBlockUuid: PARENT_UUID, content: "Child", before: true });

      // No child lookup: `before` pins the position without an anchor.
      expect(calls.some((c) => c.method === "logseq.DB.datascriptQuery")).toBe(false);
      const insert = calls.find((c) => c.method === "logseq.Editor.insertBlock");
      expect(insert?.args[0]).toBe(PARENT_UUID);
      expect(insert?.args[2]).toEqual({ sibling: false, before: true });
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

    it("asks for children only when includeChildren is set", async () => {
      const { fetchImpl, calls } = stubFetch({ "logseq.Editor.getBlock": mockBlock });
      global.fetch = fetchImpl as typeof fetch;

      await ops.getBlock(mockBlock.uuid);
      await ops.getBlock(mockBlock.uuid, { includeChildren: true });

      expect(calls[0]?.args).toEqual([mockBlock.uuid]);
      expect(calls[1]?.args).toEqual([mockBlock.uuid, { includeChildren: true }]);
    });
  });

  describe("rendering with uuids", () => {
    it("appends each block's uuid as ((uuid)) when asked", async () => {
      const { fetchImpl } = stubFetch({
        "logseq.Editor.getPageData": pageData({ id: 1, uuid: "u", title: "Test Page" }, [
          {
            id: 1,
            uuid: "a1",
            title: "First",
            children: [{ id: 2, uuid: "a2", title: "Nested" }],
          },
        ]),
      });
      global.fetch = fetchImpl as typeof fetch;

      expect(await ops.getPageContent("Test Page", { includeUuids: true })).toBe(
        "- First ((a1))\n  - Nested ((a2))"
      );
    });

    it("renders without uuids by default", async () => {
      const { fetchImpl } = stubFetch({
        "logseq.Editor.getPageData": pageData({ id: 1, uuid: "u", title: "Test Page" }, [
          { id: 1, uuid: "a1", title: "First" },
        ]),
      });
      global.fetch = fetchImpl as typeof fetch;

      expect(await ops.getPageContent("Test Page")).toBe("- First");
    });
  });

  describe("findBlocks", () => {
    it("requires at least one filter", async () => {
      await expect(ops.findBlocks({})).rejects.toThrow(
        "At least one of contains, pageName, or tag"
      );
    });

    it("finds blocks by text, escaping and lowercasing the needle", async () => {
      let queryText = "";
      const { fetchImpl } = stubFetch({
        "logseq.DB.datascriptQuery": (args: unknown[]) => {
          queryText = String(args[0]);
          if (!queryText.includes("clojure.string/includes?")) return [];
          return [
            ["b1", "Zebra note", "Page B"],
            ["a1", 'He said "Hi"', "Page A"],
          ];
        },
      });
      global.fetch = fetchImpl as typeof fetch;

      const result = await ops.findBlocks({ contains: 'said "hi"' });

      expect(queryText).toContain('\\"hi\\"');
      expect(queryText).toContain("deleted-at");
      // Sorted by page, then content; refs resolved (none here).
      expect(result.blocks).toEqual([
        { uuid: "a1", content: 'He said "Hi"', pageName: "Page A" },
        { uuid: "b1", content: "Zebra note", pageName: "Page B" },
      ]);
      expect(result.truncated).toBe(false);
    });

    it("scopes to a page by lowercased name and truncates at the limit", async () => {
      let queryText = "";
      const { fetchImpl } = stubFetch({
        "logseq.DB.datascriptQuery": (args: unknown[]) => {
          queryText = String(args[0]);
          if (!queryText.includes(":block/page")) return [];
          return [
            ["b1", "one", "My Page"],
            ["b2", "two", "My Page"],
            ["b3", "three", "My Page"],
          ];
        },
      });
      global.fetch = fetchImpl as typeof fetch;

      const result = await ops.findBlocks({ pageName: "My Page", limit: 2 });

      expect(queryText).toContain('[?p :block/name "my page"]');
      expect(result.blocks).toHaveLength(2);
      expect(result.truncated).toBe(true);
    });

    it("matches a well-formed ident tag directly and quotes anything else", async () => {
      const queries: string[] = [];
      const { fetchImpl } = stubFetch({
        "logseq.DB.datascriptQuery": (args: unknown[]) => {
          queries.push(String(args[0]));
          return [];
        },
      });
      global.fetch = fetchImpl as typeof fetch;

      await ops.findBlocks({ tag: ":logseq.class/Task" });
      await ops.findBlocks({ tag: 'Weird "tag] name' });

      expect(queries[0]).toContain("[?tag :db/ident :logseq.class/Task]");
      // A title that is not a clean ident is escaped into a string literal,
      // never inlined as query syntax.
      expect(queries[1]).toContain('[(= ?tag-lower "weird \\"tag] name")]');
    });

    it("renders [[uuid]] references in matched text as titles", async () => {
      const REF = "6a678ba2-0000-4000-8000-0000000000aa";
      const { fetchImpl } = stubFetch({
        "logseq.DB.datascriptQuery": (args: unknown[]) => {
          const q = String(args[0]);
          if (q.includes("contains? #{")) return [[REF, "Linked Page"]];
          return [["b1", `see [[${REF}]]`, "Page A"]];
        },
      });
      global.fetch = fetchImpl as typeof fetch;

      const result = await ops.findBlocks({ contains: "see" });
      expect(result.blocks[0]?.content).toBe("see [[Linked Page]]");
    });
  });

  describe("renamePage", () => {
    /** Rows for the live/recycled holders query, keyed by lowercased name. */
    const holdersQuery =
      (holders: Record<string, Array<[string, number | false]>>) => (args: unknown[]) => {
        const q = String(args[0]);
        if (!q.includes("get-else")) return json([]);
        const name = Object.keys(holders).find((n) => q.includes(`:block/name "${n}"`));
        return json(name ? holders[name] : []);
      };

    it("renames and verifies by reading the page back", async () => {
      const methods: string[] = [];
      const { fetchImpl } = routeFetch({
        "logseq.Editor.checkCurrentIsDbGraph": () => json(true),
        "logseq.DB.datascriptQuery": (args) =>
          holdersQuery({ "old title": [[mockPage.uuid, false]] })(args),
        "logseq.Editor.renamePage": () => {
          methods.push("rename");
          return json(null);
        },
        "logseq.Editor.getPage": () =>
          json({ id: 1, uuid: mockPage.uuid, name: "new title", title: "New Title" }),
      });
      global.fetch = fetchImpl as typeof fetch;

      const page = await ops.renamePage("Old Title", "New Title");
      expect(methods).toEqual(["rename"]);
      expect(page.title).toBe("New Title");
    });

    it("throws not-found when no live page has the old title", async () => {
      const { fetchImpl } = routeFetch({
        "logseq.Editor.checkCurrentIsDbGraph": () => json(true),
        "logseq.DB.datascriptQuery": (args) =>
          holdersQuery({ "old title": [[mockPage.uuid, 1234]] })(args),
      });
      global.fetch = fetchImpl as typeof fetch;

      await expect(ops.renamePage("Old Title", "New Title")).rejects.toThrow("not found");
    });

    it("refuses when a recycled page shadows the old title", async () => {
      const { fetchImpl } = routeFetch({
        "logseq.Editor.checkCurrentIsDbGraph": () => json(true),
        "logseq.DB.datascriptQuery": (args) =>
          holdersQuery({
            "old title": [
              [mockPage.uuid, false],
              ["6a678ba2-0000-4000-8000-0000000000ff", 1234],
            ],
          })(args),
      });
      global.fetch = fetchImpl as typeof fetch;

      await expect(ops.renamePage("Old Title", "New Title")).rejects.toThrow("recycle bin");
    });

    it("refuses when the new title is taken, live or recycled", async () => {
      const { fetchImpl } = routeFetch({
        "logseq.Editor.checkCurrentIsDbGraph": () => json(true),
        "logseq.DB.datascriptQuery": (args) =>
          holdersQuery({
            "old title": [[mockPage.uuid, false]],
            "new title": [["6a678ba2-0000-4000-8000-0000000000ff", false]],
          })(args),
      });
      global.fetch = fetchImpl as typeof fetch;

      await expect(ops.renamePage("Old Title", "New Title")).rejects.toThrow("already exists");
    });

    it("reports a rename Logseq quietly dropped", async () => {
      const { fetchImpl } = routeFetch({
        "logseq.Editor.checkCurrentIsDbGraph": () => json(true),
        "logseq.DB.datascriptQuery": (args) =>
          holdersQuery({ "old title": [[mockPage.uuid, false]] })(args),
        "logseq.Editor.renamePage": () => json(null),
        "logseq.Editor.getPage": () =>
          json({ id: 1, uuid: mockPage.uuid, name: "old title", title: "Old Title" }),
      });
      global.fetch = fetchImpl as typeof fetch;

      await expect(ops.renamePage("Old Title", "New Title")).rejects.toThrow("did not take");
    });
  });

  describe("listDeletedPages", () => {
    it("lists recycled pages newest first with ISO dates", async () => {
      const { fetchImpl } = stubFetch({
        "logseq.DB.datascriptQuery": [
          ["Older", "6a678ba2-0000-4000-8000-000000000001", 1690000000000],
          ["Newer", "6a678ba2-0000-4000-8000-000000000002", 1750000000000],
        ],
      });
      global.fetch = fetchImpl as typeof fetch;

      const pages = await ops.listDeletedPages();
      expect(pages.map((p) => p.name)).toEqual(["Newer", "Older"]);
      expect(pages[0]?.deletedAt).toBe("2025-06-15");
    });
  });

  describe("restorePage", () => {
    const RECYCLED_UUID = "6a678ba2-0000-4000-8000-0000000000ee";

    /** Dispatches the three restore queries: holders, entity, and re-check. */
    const restoreQueries =
      (opts: { stillDeleted?: boolean; liveTwin?: boolean }) => (args: unknown[]) => {
        const q = String(args[0]);
        if (q.includes(":block/name")) {
          const rows: Array<[string, number | false]> = [[RECYCLED_UUID, 1690000000000]];
          if (opts.liveTwin) rows.push(["6a678ba2-0000-4000-8000-0000000000dd", false]);
          return json(rows);
        }
        if (q.includes("get-else")) return json([["Test Page", 1690000000000]]);
        // The post-removal re-check.
        return json(opts.stillDeleted ? [[1690000000000]] : []);
      };

    it("removes the deleted-at stamp and verifies it is gone", async () => {
      const removed: unknown[] = [];
      const { fetchImpl } = routeFetch({
        "logseq.Editor.checkCurrentIsDbGraph": () => json(true),
        "logseq.DB.datascriptQuery": restoreQueries({}),
        "logseq.Editor.removeBlockProperty": (args) => {
          removed.push(args);
          return json(null);
        },
      });
      global.fetch = fetchImpl as typeof fetch;

      const result = await ops.restorePage("Test Page");
      expect(result).toEqual({ name: "Test Page", uuid: RECYCLED_UUID });
      expect(removed).toEqual([[RECYCLED_UUID, "logseq.property/deleted-at"]]);
    });

    it("throws not-found when nothing recycled has the title", async () => {
      const { fetchImpl } = routeFetch({
        "logseq.Editor.checkCurrentIsDbGraph": () => json(true),
        "logseq.DB.datascriptQuery": (args) => {
          const q = String(args[0]);
          return json(q.includes(":block/name") ? [] : []);
        },
      });
      global.fetch = fetchImpl as typeof fetch;

      await expect(ops.restorePage("Test Page")).rejects.toThrow("not found");
    });

    it("refuses when a live page holds the same title", async () => {
      const { fetchImpl } = routeFetch({
        "logseq.Editor.checkCurrentIsDbGraph": () => json(true),
        "logseq.DB.datascriptQuery": restoreQueries({ liveTwin: true }),
      });
      global.fetch = fetchImpl as typeof fetch;

      await expect(ops.restorePage("Test Page")).rejects.toThrow("duplicate");
    });

    it("reports a restore Logseq quietly discarded", async () => {
      const { fetchImpl } = routeFetch({
        "logseq.Editor.checkCurrentIsDbGraph": () => json(true),
        "logseq.DB.datascriptQuery": restoreQueries({ stillDeleted: true }),
        "logseq.Editor.removeBlockProperty": () => json(null),
      });
      global.fetch = fetchImpl as typeof fetch;

      await expect(ops.restorePage("Test Page")).rejects.toThrow("still in the recycle bin");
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
          "logseq.Editor.getBlock": { id: 7, uuid: PARENT_UUID, title: "## Section" },
          "logseq.DB.datascriptQuery": [],
          "logseq.Editor.insertBatchBlock": [
            { id: 8, uuid: "c1", title: "One" },
            { id: 9, uuid: "c2", title: "Two" },
          ],
        });
        global.fetch = fetchImpl as typeof fetch;

        const result = await ops.createBlocks({
          parentBlockUuid: PARENT_UUID,
          blocks: [{ content: "One" }, { content: "Two", children: [{ content: "Deep" }] }],
        });

        expect(result.created).toBe(3);
        expect(result.rootBlocks.map((b) => b.uuid)).toEqual(["c1", "c2"]);

        // sibling:false is what makes the tree land *inside* the parent rather
        // than after it.
        const batch = calls.find((c) => c.method === "logseq.Editor.insertBatchBlock");
        expect(batch?.args[0]).toBe(PARENT_UUID);
        expect((batch?.args[2] as { sibling: boolean }).sibling).toBe(false);

        // No page lookup is involved: the parent block names the destination.
        expect(calls.some((c) => c.method === "logseq.Editor.appendBlockInPage")).toBe(false);
      });

      // insertBatchBlock with sibling:false prepends when the parent already
      // has children; anchoring after the last child keeps appends appending.
      it("appends the tree after the parent's existing children", async () => {
        const { fetchImpl, calls } = stubFetch({
          "logseq.Editor.getBlock": { id: 7, uuid: PARENT_UUID, title: "## Section" },
          "logseq.DB.datascriptQuery": [
            ["6a678e27-0000-4000-8000-000000000022", "a0"],
            [LAST_CHILD_UUID, "a1"],
          ],
          "logseq.Editor.insertBatchBlock": [
            { id: 8, uuid: "c1", title: "One" },
            { id: 9, uuid: "c2", title: "Two" },
          ],
        });
        global.fetch = fetchImpl as typeof fetch;

        const result = await ops.createBlocks({
          parentBlockUuid: PARENT_UUID,
          blocks: [{ content: "One" }, { content: "Two" }],
        });

        expect(result.rootBlocks.map((b) => b.uuid)).toEqual(["c1", "c2"]);

        const batch = calls.find((c) => c.method === "logseq.Editor.insertBatchBlock");
        expect(batch?.args[0]).toBe(LAST_CHILD_UUID);
        expect((batch?.args[2] as { sibling: boolean }).sibling).toBe(true);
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

    // A DB graph stores references by uuid. Resolving `[[Title]]` before the
    // write is what stops each write path from minting its own page for the
    // same title. Reference-bearing trees then go in one editor call per block:
    // insertBatchBlock re-parses content as pasted Markdown and corrupts every
    // reference, uuid or title, so it only ever sees plain text.
    describe("page references", () => {
      const PAGE = { id: 1, uuid: PAGE_UUID, name: "page", title: "Page" };
      const MATROID = { id: 2, uuid: MATROID_UUID, name: "matroid", title: "Matroid" };

      /** Stubs where `[[Matroid]]` resolves to a page that already exists. */
      const resolvable = (extra: Record<string, unknown> = {}) =>
        stubFetch({
          "logseq.Editor.getPage": (args: unknown[]) => (args[0] === "Matroid" ? MATROID : PAGE),
          "logseq.Editor.getPageBlocksTree": [],
          "logseq.Editor.appendBlockInPage": { id: 5, uuid: ANCHOR_UUID, title: "First" },
          "logseq.Editor.insertBatchBlock": [{ id: 6, uuid: BATCHED_UUID, title: "Second" }],
          "logseq.Editor.insertBlock": { id: 7, uuid: INSERTED_UUID, title: "Ref" },
          ...extra,
        });

      /** Stubs where the reference target can be neither found nor created. */
      const unresolvable = () =>
        stubFetch({
          "logseq.Editor.getPage": (args: unknown[]) => (args[0] === "Matroid" ? null : PAGE),
          "logseq.Editor.getPageBlocksTree": [],
          "logseq.Editor.createPage": null,
          "logseq.Editor.appendBlockInPage": { id: 5, uuid: ANCHOR_UUID, title: "First" },
          "logseq.Editor.insertBlock": { id: 7, uuid: INSERTED_UUID, title: "Ref" },
          "logseq.Editor.insertBatchBlock": [{ id: 6, uuid: BATCHED_UUID, title: "Second" }],
        });

      const methodsUsed = (calls: Array<{ method: string }>) => calls.map((c) => c.method);

      it("rewrites a title reference to the target's uuid", async () => {
        const { fetchImpl, calls } = resolvable();
        global.fetch = fetchImpl as typeof fetch;

        await ops.createBlocks("Page", [{ content: "First" }, { content: "See [[Matroid]]" }]);

        const insert = calls.find((c) => c.method === "logseq.Editor.insertBlock");
        expect(insert?.args[1]).toBe(`See [[${MATROID_UUID}]]`);
      });

      it("writes a reference-carrying tree one block at a time, never batched", async () => {
        const { fetchImpl, calls } = resolvable();
        global.fetch = fetchImpl as typeof fetch;

        await ops.createBlocks("Page", [
          { content: "First" },
          { content: "See [[Matroid]]", children: [{ content: "Also [[Matroid]]" }] },
        ]);

        // Batch insert would rewrite both references to dangling uuids.
        expect(methodsUsed(calls)).not.toContain("logseq.Editor.insertBatchBlock");
        expect(calls.filter((c) => c.method === "logseq.Editor.insertBlock")).toHaveLength(2);
      });

      it.each([
        ["a tag", "Tagged #Matroid"],
        ["a block reference", `See ((${MATROID_UUID}))`],
      ])("never batches %s either", async (_label, content) => {
        const { fetchImpl, calls } = resolvable();
        global.fetch = fetchImpl as typeof fetch;

        await ops.createBlocks("Page", [{ content: "First" }, { content }]);

        // Batch insert rejects tags outright and drops block-reference edges.
        expect(methodsUsed(calls)).not.toContain("logseq.Editor.insertBatchBlock");
        expect(methodsUsed(calls)).toContain("logseq.Editor.insertBlock");
      });

      it("creates a missing target once and reuses it across calls", async () => {
        let exists = false;
        const { fetchImpl, calls } = stubFetch({
          "logseq.Editor.getPage": (args: unknown[]) =>
            args[0] === "Matroid" ? (exists ? MATROID : null) : PAGE,
          "logseq.Editor.getPageBlocksTree": [],
          "logseq.Editor.createPage": () => {
            exists = true;
            return MATROID;
          },
          "logseq.Editor.appendBlockInPage": { id: 5, uuid: ANCHOR_UUID, title: "First" },
          "logseq.Editor.insertBlock": { id: 7, uuid: INSERTED_UUID, title: "Ref" },
        });
        global.fetch = fetchImpl as typeof fetch;

        const tree = [
          { content: "First" },
          { content: "See [[Matroid]]" },
          { content: "Also [[Matroid]]" },
        ];
        await ops.createBlocks("Page", tree);
        await ops.createBlocks("Page", tree);

        // Two writes, four references, one page. Letting Logseq auto-create the
        // target per insert is what produced duplicate pages.
        expect(calls.filter((c) => c.method === "logseq.Editor.createPage")).toHaveLength(1);
      });

      it("falls back to one insert per block when a target cannot be resolved", async () => {
        const { fetchImpl, calls } = unresolvable();
        global.fetch = fetchImpl as typeof fetch;

        await ops.createBlocks("Page", [{ content: "First" }, { content: "See [[Matroid]]" }]);

        expect(methodsUsed(calls)).toContain("logseq.Editor.insertBlock");
        expect(methodsUsed(calls)).not.toContain("logseq.Editor.insertBatchBlock");
      });

      it.each([
        ["plain text", "Second"],
        ["a Markdown heading", "## Notes"],
      ])("still batches %s", async (_label, content) => {
        const { fetchImpl, calls } = resolvable();
        global.fetch = fetchImpl as typeof fetch;

        await ops.createBlocks("Page", [{ content: "First" }, { content }]);

        expect(methodsUsed(calls)).toContain("logseq.Editor.insertBatchBlock");
        expect(methodsUsed(calls)).not.toContain("logseq.Editor.insertBlock");
        // Nothing to resolve means no page lookups beyond the destination.
        expect(calls.filter((c) => c.method === "logseq.Editor.createPage")).toHaveLength(0);
      });

      it("keeps document order by chaining each sibling after the last", async () => {
        const { fetchImpl, calls } = unresolvable();
        global.fetch = fetchImpl as typeof fetch;

        await ops.createBlocks("Page", [
          { content: "First" },
          { content: "A [[Matroid]]" },
          { content: "B [[Matroid]]" },
        ]);

        const inserts = calls.filter((c) => c.method === "logseq.Editor.insertBlock");
        expect(inserts.map((c) => c.args[0])).toEqual([ANCHOR_UUID, INSERTED_UUID]);
        expect(inserts.every((c) => (c.args[2] as { sibling: boolean }).sibling)).toBe(true);
      });

      it("nests children under their parent rather than after it", async () => {
        const { fetchImpl, calls } = unresolvable();
        global.fetch = fetchImpl as typeof fetch;

        await ops.createBlocks("Page", [
          { content: "First", children: [{ content: "Child [[Matroid]]" }] },
        ]);

        const inserts = calls.filter((c) => c.method === "logseq.Editor.insertBlock");
        expect(inserts).toHaveLength(1);
        expect(inserts[0]?.args[0]).toBe(ANCHOR_UUID);
        expect((inserts[0]?.args[2] as { sibling: boolean }).sibling).toBe(false);
      });
    });
  });

  // On Logseq 2.0.4 the single-block inserts store `((uuid))` text without a
  // :block/refs edge, so the referenced block shows no backlink. Re-saving the
  // block with updateBlock and the same text adds the edge.
  describe("block references", () => {
    const BLOCK_REF = `See ((${TARGET_UUID}))`;
    const MATROID = { id: 2, uuid: MATROID_UUID, name: "matroid", title: "Matroid" };

    const methodsUsed = (calls: Array<{ method: string }>) => calls.map((c) => c.method);
    const resaves = (calls: Array<{ method: string; args: unknown[] }>) =>
      calls.filter((c) => c.method === "logseq.Editor.updateBlock").map((c) => c.args);

    it.each([
      ["appended to a page", { pageName: "Page" }, "logseq.Editor.appendBlockInPage"],
      ["nested under a parent", { parentBlockUuid: PARENT_UUID }, "logseq.Editor.insertBlock"],
      [
        "inserted as a first child",
        { parentBlockUuid: PARENT_UUID, before: true },
        "logseq.Editor.insertBlock",
      ],
    ])("re-saves a block %s", async (_label, destination, insertMethod) => {
      const { fetchImpl, calls } = stubFetch({
        "logseq.DB.datascriptQuery": [],
        [insertMethod]: { id: 7, uuid: INSERTED_UUID, title: BLOCK_REF },
      });
      global.fetch = fetchImpl as typeof fetch;

      await ops.createBlock({ ...destination, content: BLOCK_REF });

      expect(resaves(calls)).toEqual([[INSERTED_UUID, BLOCK_REF]]);
      const methods = methodsUsed(calls);
      expect(methods.indexOf("logseq.Editor.updateBlock")).toBeGreaterThan(
        methods.indexOf(insertMethod)
      );
    });

    it("re-saves the text exactly as inserted, page references resolved", async () => {
      const { fetchImpl, calls } = stubFetch({
        "logseq.Editor.getPage": (args: unknown[]) => (args[0] === "Matroid" ? MATROID : null),
        "logseq.Editor.appendBlockInPage": { id: 7, uuid: INSERTED_UUID, title: "x" },
      });
      global.fetch = fetchImpl as typeof fetch;

      await ops.createBlock({ pageName: "Page", content: `[[Matroid]] per ((${TARGET_UUID}))` });

      const written = `[[${MATROID_UUID}]] per ((${TARGET_UUID}))`;
      const append = calls.find((c) => c.method === "logseq.Editor.appendBlockInPage");
      expect(append?.args[1]).toBe(written);
      expect(resaves(calls)).toEqual([[INSERTED_UUID, written]]);
    });

    // Replays the verified insert-then-save sequence before anything else
    // touches the block.
    it("re-saves before tagging the block", async () => {
      const { fetchImpl, calls } = stubFetch({
        "logseq.Editor.appendBlockInPage": { id: 7, uuid: INSERTED_UUID, title: BLOCK_REF },
      });
      global.fetch = fetchImpl as typeof fetch;

      await ops.createBlock({ pageName: "Page", content: BLOCK_REF, tags: ["Tool"] });

      expect(resaves(calls)).toEqual([[INSERTED_UUID, BLOCK_REF]]);
      const methods = methodsUsed(calls);
      expect(methods).toContain("logseq.Editor.addBlockTag");
      expect(methods.indexOf("logseq.Editor.updateBlock")).toBeLessThan(
        methods.indexOf("logseq.Editor.addBlockTag")
      );
    });

    // Page references and tags get their edges from the insert itself; only a
    // block reference needs the second request.
    it.each([
      ["plain text", "Nothing to link"],
      ["a page reference", `See [[${MATROID_UUID}]]`],
      ["a tag", "Tagged #Tool"],
      ["parentheses around a non-uuid", "((not a uuid))"],
    ])("does not re-save %s", async (_label, content) => {
      const { fetchImpl, calls } = stubFetch({
        "logseq.Editor.appendBlockInPage": { id: 7, uuid: INSERTED_UUID, title: content },
      });
      global.fetch = fetchImpl as typeof fetch;

      await ops.createBlock({ pageName: "Page", content });

      expect(methodsUsed(calls)).not.toContain("logseq.Editor.updateBlock");
    });

    it("re-saves each block of a tree that holds one, and only those", async () => {
      let inserted = 0;
      const insertedUuid = (n: number) => `6a678e27-0000-4000-8000-00000000010${n}`;
      const { fetchImpl, calls } = stubFetch({
        "logseq.Editor.getPageData": pageData({ id: 1, uuid: PAGE_UUID, title: "Page" }),
        "logseq.Editor.appendBlockInPage": { id: 5, uuid: ANCHOR_UUID, title: "x" },
        "logseq.Editor.insertBlock": () => {
          inserted += 1;
          return { id: 10 + inserted, uuid: insertedUuid(inserted), title: "x" };
        },
      });
      global.fetch = fetchImpl as typeof fetch;

      await ops.createBlocks("Page", [
        { content: `Intro ((${TARGET_UUID}))` },
        {
          content: "Plain",
          children: [{ content: "Plain child" }, { content: `Child ((${TARGET_UUID}))` }],
        },
        { content: `Last ((${TARGET_UUID}))` },
      ]);

      // Insert order: Plain (1), Plain child (2), Child (3), Last (4). The
      // first root is the anchor, written through createBlock.
      expect(methodsUsed(calls)).not.toContain("logseq.Editor.insertBatchBlock");
      expect(resaves(calls)).toEqual([
        [ANCHOR_UUID, `Intro ((${TARGET_UUID}))`],
        [insertedUuid(3), `Child ((${TARGET_UUID}))`],
        [insertedUuid(4), `Last ((${TARGET_UUID}))`],
      ]);
    });

    it("re-saves a tree nested under an existing block", async () => {
      const { fetchImpl, calls } = stubFetch({
        "logseq.Editor.getBlock": { id: 7, uuid: PARENT_UUID, title: "## Section" },
        "logseq.DB.datascriptQuery": [],
        "logseq.Editor.insertBlock": { id: 8, uuid: INSERTED_UUID, title: BLOCK_REF },
      });
      global.fetch = fetchImpl as typeof fetch;

      await ops.createBlocks({ parentBlockUuid: PARENT_UUID, blocks: [{ content: BLOCK_REF }] });

      expect(resaves(calls)).toEqual([[INSERTED_UUID, BLOCK_REF]]);
    });

    it("re-saves a page's initial content", async () => {
      const { fetchImpl, calls } = stubFetch({
        "logseq.Editor.createPage": { id: 1, uuid: PAGE_UUID, title: "Notes" },
        "logseq.Editor.appendBlockInPage": { id: 7, uuid: INSERTED_UUID, title: BLOCK_REF },
      });
      global.fetch = fetchImpl as typeof fetch;

      await ops.createPage({ pageName: "Notes", content: BLOCK_REF });

      expect(resaves(calls)).toEqual([[INSERTED_UUID, BLOCK_REF]]);
    });

    it("re-saves a prepended block", async () => {
      const { fetchImpl, calls } = stubFetch({
        "logseq.Editor.prependBlockInPage": { id: 7, uuid: INSERTED_UUID, title: BLOCK_REF },
      });
      global.fetch = fetchImpl as typeof fetch;

      await ops.prependBlock("Page", BLOCK_REF);

      expect(resaves(calls)).toEqual([[INSERTED_UUID, BLOCK_REF]]);
    });

    it("names the written block when the re-save fails", async () => {
      const { fetchImpl } = routeFetch({
        "logseq.Editor.appendBlockInPage": () =>
          json({ id: 7, uuid: INSERTED_UUID, title: BLOCK_REF }),
        "logseq.Editor.updateBlock": () => handlerError("boom"),
      });
      global.fetch = fetchImpl as typeof fetch;

      const error = (await ops
        .createBlock({ pageName: "Page", content: BLOCK_REF })
        .catch((e: unknown) => e)) as Error;

      expect(error.message).toMatch(/boom/);
      expect(error.message).toContain(INSERTED_UUID);
      expect(error.message).toMatch(/no backlink/);
      expect(error.message).toMatch(/update_block/);
      expect(error.message).toMatch(/rather than writing it again/);
      expect(error.message).not.toMatch(/other block/);
    });

    it("also names the blocks a tree already wrote when a re-save fails", async () => {
      let inserted = 0;
      const insertedUuid = (n: number) => `6a678e27-0000-4000-8000-00000000010${n}`;
      const { fetchImpl } = routeFetch({
        "logseq.Editor.checkCurrentIsDbGraph": () => json(true),
        "logseq.Editor.getPage": () => json({ id: 1, uuid: PAGE_UUID, title: "Page" }),
        "logseq.Editor.getPageBlocksTree": () => json([]),
        "logseq.Editor.appendBlockInPage": () => json({ id: 5, uuid: ANCHOR_UUID, title: "First" }),
        "logseq.Editor.insertBlock": () => {
          inserted += 1;
          return json({ id: 10 + inserted, uuid: insertedUuid(inserted), title: "x" });
        },
        "logseq.Editor.updateBlock": () => handlerError("boom"),
      });
      global.fetch = fetchImpl as typeof fetch;

      const error = (await ops
        .createBlocks("Page", [{ content: "First" }, { content: "Plain" }, { content: BLOCK_REF }])
        .catch((e: unknown) => e)) as Error;

      expect(error.message).toContain(insertedUuid(2));
      expect(error.message).toMatch(/1 other block\(s\) from this write are also already there/);
      expect(error.message).toContain(insertedUuid(1));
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

  // Logseq cannot cancel a handler that is already running, so a timed-out
  // write may still land - minutes later, in the worst case. These errors exist
  // to stop a caller from "retrying a failure" into a duplicate.
  describe("writes whose outcome is unknown", () => {
    const NOTES = { id: 1, uuid: PAGE_UUID, name: "notes", title: "Notes" };

    it("reports that a timed-out page create actually landed", async () => {
      const { fetchImpl } = routeFetch({
        "logseq.Editor.checkCurrentIsDbGraph": () => json(true),
        "logseq.Editor.createPage": () => emptyBody(),
        "logseq.Editor.getPage": () => json(NOTES),
      });
      global.fetch = fetchImpl as typeof fetch;

      const error = (await ops.createPage("Notes").catch((e: unknown) => e)) as Error;

      expect(error).toBeInstanceOf(LogseqIndeterminateWriteError);
      expect(error.message).toMatch(/may or may not have been applied/);
      expect(error.message).toContain(PAGE_UUID);
      expect(error.message).toMatch(/instead of creating it again/);
    });

    it("reports an absent page as not-yet-landed, never as failed", async () => {
      const { fetchImpl } = routeFetch({
        "logseq.Editor.checkCurrentIsDbGraph": () => json(true),
        "logseq.Editor.createPage": () => emptyBody(),
        "logseq.Editor.getPage": () => json(null),
      });
      global.fetch = fetchImpl as typeof fetch;

      const error = (await ops.createPage("Notes").catch((e: unknown) => e)) as Error;

      expect(error).toBeInstanceOf(LogseqIndeterminateWriteError);
      expect(error.message).toMatch(/does not exist yet|exists yet/);
      expect(error.message).toMatch(/can commit minutes later/);
    });

    it("catches a late-landing create on the read-back's second look", async () => {
      let pageReads = 0;
      const { fetchImpl } = routeFetch({
        "logseq.Editor.checkCurrentIsDbGraph": () => json(true),
        "logseq.Editor.createPage": () => emptyBody(),
        "logseq.Editor.getPage": () => (++pageReads === 1 ? json(null) : json(NOTES)),
      });
      global.fetch = fetchImpl as typeof fetch;

      const gracedOps = new LogseqOperations(
        new LogseqClient({ baseUrl: "http://localhost:12315", retryBaseDelayMs: 0 }),
        { readBackGraceMs: 1 }
      );
      const error = (await gracedOps.createPage("Notes").catch((e: unknown) => e)) as Error;

      expect(error).toBeInstanceOf(LogseqIndeterminateWriteError);
      expect(error.message).toMatch(/did land despite the error/);
      expect(pageReads).toBe(2);
    });

    it("counts the blocks a timed-out append left behind", async () => {
      const { fetchImpl } = routeFetch({
        "logseq.Editor.appendBlockInPage": () => emptyBody(),
        "logseq.Editor.getPage": () => json(NOTES),
        "logseq.Editor.getPageBlocksTree": () =>
          json([{ id: 2, uuid: BATCHED_UUID, title: "Type — Theorem" }]),
      });
      global.fetch = fetchImpl as typeof fetch;

      const error = (await ops
        .createBlock({ pageName: "Notes", content: "Type — Theorem" })
        .catch((e: unknown) => e)) as Error;

      expect(error).toBeInstanceOf(LogseqIndeterminateWriteError);
      expect(error.message).toMatch(/1 block\(s\) with this exact text/);
      expect(error.message).toMatch(/do not repeat it/);
    });

    it("does not claim an append landed when the text is absent", async () => {
      const { fetchImpl } = routeFetch({
        "logseq.Editor.appendBlockInPage": () => emptyBody(),
        "logseq.Editor.getPage": () => json(NOTES),
        "logseq.Editor.getPageBlocksTree": () => json([]),
      });
      global.fetch = fetchImpl as typeof fetch;

      const error = (await ops
        .createBlock({ pageName: "Notes", content: "Type — Theorem" })
        .catch((e: unknown) => e)) as Error;

      expect(error.message).toMatch(/yet/);
      expect(error.message).toMatch(/creates duplicates/);
    });

    it("names the page and block count when content fails after creation", async () => {
      const { fetchImpl } = routeFetch({
        "logseq.Editor.checkCurrentIsDbGraph": () => json(true),
        "logseq.Editor.createPage": () => json(NOTES),
        "logseq.Editor.appendBlockInPage": () => handlerError("boom"),
      });
      global.fetch = fetchImpl as typeof fetch;

      const error = (await ops
        .createPage({ pageName: "Notes", content: "Intro" })
        .catch((e: unknown) => e)) as Error;

      expect(error.message).toContain(PAGE_UUID);
      expect(error.message).toMatch(/0 block\(s\) before this failed/);
      expect(error.message).toMatch(/rather than calling create again/);
    });

    it("names the blocks a half-written tree left on the page", async () => {
      let inserts = 0;
      const { fetchImpl } = routeFetch({
        "logseq.Editor.checkCurrentIsDbGraph": () => json(true),
        // The reference cannot be resolved, so the tree goes in block by block -
        // which is exactly when a failure can land mid-tree.
        "logseq.Editor.getPage": (args) =>
          json(args[0] === "Matroid" ? null : { id: 1, uuid: PAGE_UUID, title: "Page" }),
        "logseq.Editor.getPageBlocksTree": () => json([]),
        "logseq.Editor.createPage": () => json(null),
        "logseq.Editor.appendBlockInPage": () => json({ id: 5, uuid: ANCHOR_UUID, title: "First" }),
        "logseq.Editor.insertBlock": () => {
          inserts += 1;
          return inserts === 1
            ? json({ id: 7, uuid: INSERTED_UUID, title: "A" })
            : handlerError("boom");
        },
      });
      global.fetch = fetchImpl as typeof fetch;

      const error = (await ops
        .createBlocks("Page", [
          { content: "First" },
          { content: "A [[Matroid]]" },
          { content: "B [[Matroid]]" },
        ])
        .catch((e: unknown) => e)) as Error;

      expect(error.message).toMatch(/1 block\(s\) were already written/);
      expect(error.message).toContain(INSERTED_UUID);
      expect(error.message).toMatch(/repair the page in place/);
    });
  });
});
