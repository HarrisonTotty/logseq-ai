import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { LogseqClient, stripSearchHighlights } from "../logseq-client.js";
import {
  mockPage,
  mockBlock,
  mockGraph,
  createMockFetch,
  createErrorFetch,
  createHttpErrorFetch,
  createEmptyBodyFetch,
} from "./mocks.js";

describe("LogseqClient", () => {
  let client: LogseqClient;
  let originalFetch: typeof global.fetch;

  beforeEach(() => {
    client = new LogseqClient({ baseUrl: "http://localhost:12315" });
    originalFetch = global.fetch;
  });

  afterEach(() => {
    global.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  describe("constructor", () => {
    it("uses default baseUrl when not provided", () => {
      expect(new LogseqClient()).toBeDefined();
    });

    it("accepts custom baseUrl", () => {
      expect(new LogseqClient({ baseUrl: "http://custom:8080" })).toBeDefined();
    });

    it("accepts token for authentication", () => {
      expect(new LogseqClient({ token: "test-token" })).toBeDefined();
    });
  });

  describe("getPage", () => {
    it("returns page data when page exists", async () => {
      const responses = new Map([["logseq.Editor.getPage", mockPage]]);
      global.fetch = createMockFetch(responses) as typeof fetch;

      const result = await client.getPage("Test Page");

      expect(result.success).toBe(true);
      expect(result.data?.title).toBe("Test Page");
      expect(result.data?.uuid).toBe(mockPage.uuid);
    });

    it("maps the 2.x fullTitle field onto title", async () => {
      const raw = { id: 9, uuid: "u", name: "raw page", fullTitle: "Raw Page" };
      const responses = new Map([["logseq.Editor.getPage", raw]]);
      global.fetch = createMockFetch(responses) as typeof fetch;

      const result = await client.getPage("Raw Page");

      expect(result.data?.title).toBe("Raw Page");
    });

    it("returns null when page does not exist", async () => {
      const responses = new Map([["logseq.Editor.getPage", null]]);
      global.fetch = createMockFetch(responses) as typeof fetch;

      const result = await client.getPage("Nonexistent");

      expect(result.success).toBe(true);
      expect(result.data).toBeNull();
    });

    it("returns error on network failure", async () => {
      global.fetch = createErrorFetch("Network error") as typeof fetch;

      const result = await client.getPage("Test Page");

      expect(result.success).toBe(false);
      expect(result.errorDetails?.type).toBe("connection");
    });

    it("returns error on HTTP error", async () => {
      global.fetch = createHttpErrorFetch(500, "Internal Server Error") as typeof fetch;

      const result = await client.getPage("Test Page");

      expect(result.success).toBe(false);
      expect(result.error).toContain("500");
    });

    it("reports an empty body as a throttling timeout", async () => {
      global.fetch = createEmptyBodyFetch() as typeof fetch;

      const result = await client.getPage("Test Page");

      expect(result.success).toBe(false);
      expect(result.errorDetails?.type).toBe("timeout");
      expect(result.error).toContain("foreground");
    });
  });

  describe("getPageData", () => {
    it("combines the page with its nested block tree", async () => {
      const responses = new Map<string, unknown>([
        [
          "logseq.Editor.getPage",
          { id: 1, uuid: mockPage.uuid, name: "test page", title: "Test Page" },
        ],
        [
          "logseq.Editor.getPageBlocksTree",
          [
            {
              id: 5,
              uuid: "b1",
              title: "Section",
              parent: 1,
              page: 1,
              children: [{ id: 6, uuid: "b2", title: "nested" }],
            },
          ],
        ],
      ]);
      global.fetch = createMockFetch(responses) as typeof fetch;

      const result = await client.getPageData("Test Page");

      expect(result.data?.page.title).toBe("Test Page");
      expect(result.data?.blocks[0]?.title).toBe("Section");
      // Nested blocks survive: Logseq's own getPageData endpoint drops them.
      expect(result.data?.blocks[0]?.children?.[0]?.title).toBe("nested");
      // Bare numeric parent/page refs get normalized to {id} maps.
      expect(result.data?.blocks[0]?.parent).toEqual({ id: 1 });
    });

    it("returns null when the page does not exist", async () => {
      const responses = new Map<string, unknown>([["logseq.Editor.getPage", null]]);
      global.fetch = createMockFetch(responses) as typeof fetch;

      const result = await client.getPageData("Nope");

      expect(result.success).toBe(true);
      expect(result.data).toBeNull();
    });

    it("treats a recycled page as missing", async () => {
      const responses = new Map<string, unknown>([
        [
          "logseq.Editor.getPage",
          {
            id: 1,
            uuid: "u",
            name: "deleted page",
            title: "Deleted Page",
            ":logseq.property/deleted-at": 1785176326042,
          },
        ],
      ]);
      global.fetch = createMockFetch(responses) as typeof fetch;

      expect((await client.getPageData("Deleted Page")).data).toBeNull();
      expect((await client.getPage("Deleted Page")).data).toBeNull();
    });
  });

  describe("getBlock", () => {
    it("returns block data when block exists", async () => {
      const responses = new Map([["logseq.Editor.getBlock", mockBlock]]);
      global.fetch = createMockFetch(responses) as typeof fetch;

      const result = await client.getBlock(mockBlock.uuid);

      expect(result.success).toBe(true);
      expect(result.data?.title).toBe("This is a test block");
    });

    it("falls back to the deprecated content field when title is absent", async () => {
      const responses = new Map([
        ["logseq.Editor.getBlock", { id: 1, uuid: "u", content: "legacy text" }],
      ]);
      global.fetch = createMockFetch(responses) as typeof fetch;

      const result = await client.getBlock("u");

      expect(result.data?.title).toBe("legacy text");
    });

    it("returns null when block does not exist", async () => {
      const responses = new Map([["logseq.Editor.getBlock", null]]);
      global.fetch = createMockFetch(responses) as typeof fetch;

      const result = await client.getBlock("nonexistent-uuid");

      expect(result.success).toBe(true);
      expect(result.data).toBeNull();
    });
  });

  describe("createPage", () => {
    it("creates a new page", async () => {
      const responses = new Map([["logseq.Editor.createPage", mockPage]]);
      global.fetch = createMockFetch(responses) as typeof fetch;

      const result = await client.createPage("New Page");

      expect(result.success).toBe(true);
      expect(result.data?.title).toBe("Test Page");
    });

    it("defaults redirect to false so the UI does not navigate", async () => {
      let capturedArgs: unknown[] = [];
      global.fetch = (async (_url: string, options?: RequestInit) => {
        capturedArgs = JSON.parse(options?.body as string).args;
        return new Response(JSON.stringify(mockPage), { status: 200 });
      }) as typeof fetch;

      await client.createPage("New Page");

      expect((capturedArgs[2] as { redirect: boolean }).redirect).toBe(false);
    });
  });

  describe("deletePage", () => {
    it("deletes a page", async () => {
      const responses = new Map([["logseq.Editor.deletePage", undefined]]);
      global.fetch = createMockFetch(responses) as typeof fetch;

      expect((await client.deletePage("Test Page")).success).toBe(true);
    });
  });

  describe("blocks", () => {
    it("inserts a new block", async () => {
      const responses = new Map([["logseq.Editor.insertBlock", mockBlock]]);
      global.fetch = createMockFetch(responses) as typeof fetch;

      const result = await client.insertBlock("parent-uuid", "New content");

      expect(result.success).toBe(true);
      expect(result.data?.title).toBe("This is a test block");
    });

    it("inserts a batch of blocks", async () => {
      const responses = new Map([
        ["logseq.Editor.insertBatchBlock", [{ id: 1, uuid: "a", title: "one" }]],
      ]);
      global.fetch = createMockFetch(responses) as typeof fetch;

      const result = await client.insertBatchBlock("anchor", [{ content: "one" }]);

      expect(result.data).toHaveLength(1);
      expect(result.data?.[0]?.title).toBe("one");
    });

    it("updates block content", async () => {
      const responses = new Map([["logseq.Editor.updateBlock", undefined]]);
      global.fetch = createMockFetch(responses) as typeof fetch;

      expect((await client.updateBlock("block-uuid", "Updated")).success).toBe(true);
    });

    it("removes a block", async () => {
      const responses = new Map([["logseq.Editor.removeBlock", undefined]]);
      global.fetch = createMockFetch(responses) as typeof fetch;

      expect((await client.removeBlock("block-uuid")).success).toBe(true);
    });
  });

  describe("search", () => {
    it("flattens Logseq's blocks envelope and strips highlight markers", async () => {
      const responses = new Map([
        [
          "logseq.App.search",
          {
            blocks: [
              {
                uuid: "p1",
                title: "$pfts_2lqh>$Matroid$<pfts_2lqh$",
                "page?": true,
              },
              {
                uuid: "b1",
                title: "a $pfts_2lqh>$match$<pfts_2lqh$ here",
                page: "Some Page",
              },
            ],
            "hasMore?": false,
          },
        ],
      ]);
      global.fetch = createMockFetch(responses) as typeof fetch;

      const result = await client.search("matroid");

      expect(result.data).toEqual([
        { page: "Matroid", isPage: true },
        {
          page: "Some Page",
          isPage: false,
          block: { uuid: "b1", title: "a match here" },
        },
      ]);
    });
  });

  describe("query", () => {
    it("executes a datalog query", async () => {
      const queryResult = [[{ id: 1 }], [{ id: 2 }]];
      const responses = new Map([["logseq.DB.datascriptQuery", queryResult]]);
      global.fetch = createMockFetch(responses) as typeof fetch;

      const result = await client.query(
        "[:find ?b :where [?b :block/tags ?t] [?t :db/ident :logseq.class/Task]]"
      );

      expect(result.success).toBe(true);
      expect(result.data).toEqual(queryResult);
    });
  });

  describe("getCurrentGraph", () => {
    it("returns current graph info", async () => {
      const responses = new Map([["logseq.App.getCurrentGraph", mockGraph]]);
      global.fetch = createMockFetch(responses) as typeof fetch;

      const result = await client.getCurrentGraph();

      expect(result.data).toEqual(mockGraph);
    });
  });

  describe("upsertNodes", () => {
    it("passes the dry-run flag through in Logseq's kebab-case form", async () => {
      let capturedArgs: unknown[] = [];
      global.fetch = (async (_url: string, options?: RequestInit) => {
        capturedArgs = JSON.parse(options?.body as string).args;
        return new Response(JSON.stringify("Dry run: Added: {:page 1}."), { status: 200 });
      }) as typeof fetch;

      await client.upsertNodes([{ operation: "add", entityType: "page", data: { title: "X" } }], {
        dryRun: true,
      });

      expect(capturedArgs[1]).toEqual({ "dry-run": true });
    });
  });

  describe("authentication", () => {
    it("includes Authorization header when token is provided", async () => {
      const authClient = new LogseqClient({
        baseUrl: "http://localhost:12315",
        token: "test-token",
      });

      let capturedHeaders: HeadersInit | undefined;
      global.fetch = vi.fn(async (_url: string, options?: RequestInit) => {
        capturedHeaders = options?.headers;
        return new Response(JSON.stringify(null), { status: 200 });
      }) as typeof fetch;

      await authClient.getPage("Test");

      expect((capturedHeaders as Record<string, string>)["Authorization"]).toBe(
        "Bearer test-token"
      );
    });
  });
});

describe("stripSearchHighlights", () => {
  it("removes Logseq's match markers", () => {
    expect(stripSearchHighlights("a $pfts_2lqh>$hit$<pfts_2lqh$ here")).toBe("a hit here");
  });

  it("leaves plain text untouched", () => {
    expect(stripSearchHighlights("nothing to strip")).toBe("nothing to strip");
  });
});
