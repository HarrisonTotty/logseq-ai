import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { LogseqClient } from "../logseq-client.js";
import {
  mockPage,
  mockBlock,
  mockSearchResults,
  mockGraph,
  createMockFetch,
  createErrorFetch,
  createHttpErrorFetch,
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
      const defaultClient = new LogseqClient();
      // We can't directly access private fields, but we can test behavior
      expect(defaultClient).toBeDefined();
    });

    it("accepts custom baseUrl", () => {
      const customClient = new LogseqClient({ baseUrl: "http://custom:8080" });
      expect(customClient).toBeDefined();
    });

    it("accepts token for authentication", () => {
      const authClient = new LogseqClient({ token: "test-token" });
      expect(authClient).toBeDefined();
    });
  });

  describe("getPage", () => {
    it("returns page data when page exists", async () => {
      const responses = new Map([["logseq.Editor.getPage", mockPage]]);
      global.fetch = createMockFetch(responses) as typeof fetch;

      const result = await client.getPage("Test Page");

      expect(result.success).toBe(true);
      expect(result.data).toEqual(mockPage);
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
      expect(result.error).toBe("Network error");
    });

    it("returns error on HTTP error", async () => {
      global.fetch = createHttpErrorFetch(500, "Internal Server Error") as typeof fetch;

      const result = await client.getPage("Test Page");

      expect(result.success).toBe(false);
      expect(result.error).toContain("500");
    });
  });

  describe("getAllPages", () => {
    it("returns array of pages", async () => {
      const pages = [mockPage, { ...mockPage, id: 2, name: "Another Page" }];
      const responses = new Map([["logseq.Editor.getAllPages", pages]]);
      global.fetch = createMockFetch(responses) as typeof fetch;

      const result = await client.getAllPages();

      expect(result.success).toBe(true);
      expect(result.data).toHaveLength(2);
    });
  });

  describe("getBlock", () => {
    it("returns block data when block exists", async () => {
      const responses = new Map([["logseq.Editor.getBlock", mockBlock]]);
      global.fetch = createMockFetch(responses) as typeof fetch;

      const result = await client.getBlock("block-uuid-abc");

      expect(result.success).toBe(true);
      expect(result.data).toEqual(mockBlock);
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

      const result = await client.createPage("New Page", { tag: "test" });

      expect(result.success).toBe(true);
      expect(result.data).toEqual(mockPage);
    });
  });

  describe("deletePage", () => {
    it("deletes a page", async () => {
      const responses = new Map([["logseq.Editor.deletePage", undefined]]);
      global.fetch = createMockFetch(responses) as typeof fetch;

      const result = await client.deletePage("Test Page");

      expect(result.success).toBe(true);
    });
  });

  describe("insertBlock", () => {
    it("inserts a new block", async () => {
      const responses = new Map([["logseq.Editor.insertBlock", mockBlock]]);
      global.fetch = createMockFetch(responses) as typeof fetch;

      const result = await client.insertBlock("parent-uuid", "New content");

      expect(result.success).toBe(true);
      expect(result.data).toEqual(mockBlock);
    });

    it("inserts block with options", async () => {
      const responses = new Map([["logseq.Editor.insertBlock", mockBlock]]);
      global.fetch = createMockFetch(responses) as typeof fetch;

      const result = await client.insertBlock("parent-uuid", "New content", {
        before: true,
        sibling: true,
      });

      expect(result.success).toBe(true);
    });
  });

  describe("updateBlock", () => {
    it("updates block content", async () => {
      const responses = new Map([["logseq.Editor.updateBlock", undefined]]);
      global.fetch = createMockFetch(responses) as typeof fetch;

      const result = await client.updateBlock("block-uuid", "Updated content");

      expect(result.success).toBe(true);
    });
  });

  describe("deleteBlock", () => {
    it("deletes a block", async () => {
      const responses = new Map([["logseq.Editor.removeBlock", undefined]]);
      global.fetch = createMockFetch(responses) as typeof fetch;

      const result = await client.deleteBlock("block-uuid");

      expect(result.success).toBe(true);
    });
  });

  describe("search", () => {
    it("returns search results", async () => {
      const responses = new Map([["logseq.App.search", mockSearchResults]]);
      global.fetch = createMockFetch(responses) as typeof fetch;

      const result = await client.search("test query");

      expect(result.success).toBe(true);
      expect(result.data).toEqual(mockSearchResults);
    });
  });

  describe("query", () => {
    it("executes datalog query", async () => {
      const queryResult = [[{ id: 1 }], [{ id: 2 }]];
      const responses = new Map([["logseq.DB.datascriptQuery", queryResult]]);
      global.fetch = createMockFetch(responses) as typeof fetch;

      const result = await client.query('[:find ?b :where [?b :block/marker "TODO"]]');

      expect(result.success).toBe(true);
      expect(result.data).toEqual(queryResult);
    });
  });

  describe("getCurrentGraph", () => {
    it("returns current graph info", async () => {
      const responses = new Map([["logseq.App.getCurrentGraph", mockGraph]]);
      global.fetch = createMockFetch(responses) as typeof fetch;

      const result = await client.getCurrentGraph();

      expect(result.success).toBe(true);
      expect(result.data).toEqual(mockGraph);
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

      expect(capturedHeaders).toBeDefined();
      expect((capturedHeaders as Record<string, string>)["Authorization"]).toBe(
        "Bearer test-token"
      );
    });
  });
});
