import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { LogseqClient } from "../logseq-client.js";
import { LogseqOperations } from "../operations/index.js";
import {
  mockPage,
  mockBlock,
  mockBlockWithChildren,
  mockSearchResults,
  mockGraph,
  createMockFetch,
  createErrorFetch,
} from "./mocks.js";

describe("LogseqOperations", () => {
  let client: LogseqClient;
  let ops: LogseqOperations;
  let originalFetch: typeof global.fetch;

  beforeEach(() => {
    client = new LogseqClient({ baseUrl: "http://localhost:12315" });
    ops = new LogseqOperations(client);
    originalFetch = global.fetch;
  });

  afterEach(() => {
    global.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  describe("search", () => {
    it("returns search results", async () => {
      const responses = new Map([["logseq.App.search", mockSearchResults]]);
      global.fetch = createMockFetch(responses) as typeof fetch;

      const results = await ops.search("test");

      expect(results).toEqual(mockSearchResults);
    });

    it("throws on API error", async () => {
      global.fetch = createErrorFetch("Network error") as typeof fetch;

      await expect(ops.search("test")).rejects.toThrow("Search failed");
    });
  });

  describe("getPage", () => {
    it("returns page with blocks", async () => {
      const blocks = [mockBlock, mockBlockWithChildren];
      const responses = new Map<string, unknown>([
        ["logseq.Editor.getPage", mockPage],
        ["logseq.Editor.getPageBlocksTree", blocks],
      ]);
      global.fetch = createMockFetch(responses) as typeof fetch;

      const result = await ops.getPage("Test Page");

      expect(result).not.toBeNull();
      expect(result?.page).toEqual(mockPage);
      expect(result?.blocks).toEqual(blocks);
    });

    it("returns null when page does not exist", async () => {
      const responses = new Map([["logseq.Editor.getPage", null]]);
      global.fetch = createMockFetch(responses) as typeof fetch;

      const result = await ops.getPage("Nonexistent");

      expect(result).toBeNull();
    });
  });

  describe("getPageContent", () => {
    it("returns page content as formatted text", async () => {
      const blocks = [
        { ...mockBlock, content: "First block" },
        {
          ...mockBlockWithChildren,
          content: "Parent",
          children: [
            { ...mockBlock, id: 200, content: "Child 1" },
            { ...mockBlock, id: 201, content: "Child 2" },
          ],
        },
      ];
      const responses = new Map<string, unknown>([
        ["logseq.Editor.getPage", mockPage],
        ["logseq.Editor.getPageBlocksTree", blocks],
      ]);
      global.fetch = createMockFetch(responses) as typeof fetch;

      const content = await ops.getPageContent("Test Page");

      expect(content).toContain("- First block");
      expect(content).toContain("- Parent");
      expect(content).toContain("  - Child 1");
      expect(content).toContain("  - Child 2");
    });

    it("returns null for nonexistent page", async () => {
      const responses = new Map([["logseq.Editor.getPage", null]]);
      global.fetch = createMockFetch(responses) as typeof fetch;

      const content = await ops.getPageContent("Nonexistent");

      expect(content).toBeNull();
    });
  });

  describe("listPages", () => {
    it("returns all pages", async () => {
      const pages = [mockPage, { ...mockPage, id: 2, name: "Page 2" }];
      const responses = new Map([["logseq.Editor.getAllPages", pages]]);
      global.fetch = createMockFetch(responses) as typeof fetch;

      const result = await ops.listPages();

      expect(result).toHaveLength(2);
    });
  });

  describe("createPage", () => {
    it("creates page without content", async () => {
      const responses = new Map([["logseq.Editor.createPage", mockPage]]);
      global.fetch = createMockFetch(responses) as typeof fetch;

      const page = await ops.createPage("New Page");

      expect(page).toEqual(mockPage);
    });

    it("creates page with initial content", async () => {
      const responses = new Map<string, unknown>([
        ["logseq.Editor.createPage", mockPage],
        ["logseq.Editor.getPage", mockPage],
        ["logseq.Editor.appendBlockInPage", mockBlock],
      ]);
      global.fetch = createMockFetch(responses) as typeof fetch;

      const page = await ops.createPage("New Page", "Initial content");

      expect(page).toEqual(mockPage);
    });

    it("throws when creation fails", async () => {
      const responses = new Map([["logseq.Editor.createPage", null]]);
      global.fetch = createMockFetch(responses) as typeof fetch;

      await expect(ops.createPage("New Page")).rejects.toThrow("Failed to create page");
    });
  });

  describe("deletePage", () => {
    it("deletes a page", async () => {
      const responses = new Map([["logseq.Editor.deletePage", undefined]]);
      global.fetch = createMockFetch(responses) as typeof fetch;

      await expect(ops.deletePage("Test Page")).resolves.toBeUndefined();
    });
  });

  describe("createBlock", () => {
    it("creates block on page", async () => {
      const responses = new Map<string, unknown>([
        ["logseq.Editor.getPage", mockPage],
        ["logseq.Editor.appendBlockInPage", mockBlock],
      ]);
      global.fetch = createMockFetch(responses) as typeof fetch;

      const block = await ops.createBlock({
        pageName: "Test Page",
        content: "New block content",
      });

      expect(block).toEqual(mockBlock);
    });

    it("creates block as child of another block", async () => {
      const responses = new Map([["logseq.Editor.insertBlock", mockBlock]]);
      global.fetch = createMockFetch(responses) as typeof fetch;

      const block = await ops.createBlock({
        parentBlockUuid: "parent-uuid",
        content: "Child block",
      });

      expect(block).toEqual(mockBlock);
    });

    it("throws when neither pageName nor parentBlockUuid provided", async () => {
      await expect(ops.createBlock({ content: "Orphan block" })).rejects.toThrow(
        "Either pageName or parentBlockUuid must be provided"
      );
    });
  });

  describe("updateBlock", () => {
    it("updates block content", async () => {
      const responses = new Map([["logseq.Editor.updateBlock", undefined]]);
      global.fetch = createMockFetch(responses) as typeof fetch;

      await expect(
        ops.updateBlock({ uuid: "block-uuid", content: "Updated" })
      ).resolves.toBeUndefined();
    });

    it("updates block properties only", async () => {
      const responses = new Map<string, unknown>([
        ["logseq.Editor.getBlock", mockBlock],
        ["logseq.Editor.updateBlock", undefined],
      ]);
      global.fetch = createMockFetch(responses) as typeof fetch;

      await expect(
        ops.updateBlock({ uuid: "block-uuid", properties: { tag: "updated" } })
      ).resolves.toBeUndefined();
    });

    it("throws when neither content nor properties provided", async () => {
      await expect(ops.updateBlock({ uuid: "block-uuid" })).rejects.toThrow(
        "Either content or properties must be provided"
      );
    });
  });

  describe("deleteBlock", () => {
    it("deletes a block", async () => {
      const responses = new Map([["logseq.Editor.removeBlock", undefined]]);
      global.fetch = createMockFetch(responses) as typeof fetch;

      await expect(ops.deleteBlock("block-uuid")).resolves.toBeUndefined();
    });
  });

  describe("getBlock", () => {
    it("returns block when it exists", async () => {
      const responses = new Map([["logseq.Editor.getBlock", mockBlock]]);
      global.fetch = createMockFetch(responses) as typeof fetch;

      const block = await ops.getBlock("block-uuid");

      expect(block).toEqual(mockBlock);
    });

    it("returns null when block does not exist", async () => {
      const responses = new Map([["logseq.Editor.getBlock", null]]);
      global.fetch = createMockFetch(responses) as typeof fetch;

      const block = await ops.getBlock("nonexistent");

      expect(block).toBeNull();
    });
  });

  describe("query", () => {
    it("executes datalog query", async () => {
      const queryResult = [[1], [2], [3]];
      const responses = new Map([["logseq.DB.datascriptQuery", queryResult]]);
      global.fetch = createMockFetch(responses) as typeof fetch;

      const result = await ops.query("[:find ?b :where [?b :block/name]]");

      expect(result).toEqual(queryResult);
    });
  });

  describe("getCurrentGraph", () => {
    it("returns graph info", async () => {
      const responses = new Map([["logseq.App.getCurrentGraph", mockGraph]]);
      global.fetch = createMockFetch(responses) as typeof fetch;

      const graph = await ops.getCurrentGraph();

      expect(graph).toEqual(mockGraph);
    });

    it("returns null when no graph is open", async () => {
      const responses = new Map([["logseq.App.getCurrentGraph", null]]);
      global.fetch = createMockFetch(responses) as typeof fetch;

      const graph = await ops.getCurrentGraph();

      expect(graph).toBeNull();
    });
  });

  describe("createBlocks", () => {
    it("returns empty result for empty blocks array", async () => {
      const responses = new Map([["logseq.Editor.getPage", mockPage]]);
      global.fetch = createMockFetch(responses) as typeof fetch;

      const result = await ops.createBlocks("Test Page", []);

      expect(result).toEqual({ created: 0, rootBlocks: [] });
    });

    it("creates flat blocks without children", async () => {
      const responses = new Map<string, unknown>([
        ["logseq.Editor.getPage", mockPage],
        ["logseq.Editor.appendBlockInPage", mockBlock],
      ]);
      global.fetch = createMockFetch(responses) as typeof fetch;

      const result = await ops.createBlocks("Test Page", [
        { content: "Block 1" },
        { content: "Block 2" },
        { content: "Block 3" },
      ]);

      expect(result.created).toBe(3);
      expect(result.rootBlocks).toHaveLength(3);
    });

    it("creates nested blocks with children", async () => {
      const responses = new Map<string, unknown>([
        ["logseq.Editor.getPage", mockPage],
        ["logseq.Editor.appendBlockInPage", mockBlock],
        ["logseq.Editor.insertBlock", mockBlock],
      ]);
      global.fetch = createMockFetch(responses) as typeof fetch;

      const result = await ops.createBlocks("Test Page", [
        {
          content: "## Section 1",
          children: [{ content: "Item 1" }, { content: "Item 2" }],
        },
        {
          content: "## Section 2",
          children: [{ content: "Item 3" }],
        },
      ]);

      // 2 root blocks + 3 children = 5 total
      expect(result.created).toBe(5);
      expect(result.rootBlocks).toHaveLength(2);
      // Note: content comes from input, not mock response
      expect(result.rootBlocks[0]?.content).toBe("## Section 1");
      expect(result.rootBlocks[1]?.content).toBe("## Section 2");
    });

    it("truncates long content in rootBlocks result", async () => {
      const responses = new Map<string, unknown>([
        ["logseq.Editor.getPage", mockPage],
        ["logseq.Editor.appendBlockInPage", mockBlock],
      ]);
      global.fetch = createMockFetch(responses) as typeof fetch;

      const longContent = "A".repeat(100);
      const result = await ops.createBlocks("Test Page", [{ content: longContent }]);

      expect(result.rootBlocks).toHaveLength(1);
      const content = result.rootBlocks[0]!.content;
      expect(content).toHaveLength(53); // 50 + "..."
      expect(content.endsWith("...")).toBe(true);
    });

    it("throws when page does not exist", async () => {
      const responses = new Map([["logseq.Editor.getPage", null]]);
      global.fetch = createMockFetch(responses) as typeof fetch;

      await expect(ops.createBlocks("Nonexistent", [{ content: "test" }])).rejects.toThrow(
        "page not found"
      );
    });

    it("creates deeply nested blocks", async () => {
      const responses = new Map<string, unknown>([
        ["logseq.Editor.getPage", mockPage],
        ["logseq.Editor.appendBlockInPage", mockBlock],
        ["logseq.Editor.insertBlock", mockBlock],
      ]);
      global.fetch = createMockFetch(responses) as typeof fetch;

      const result = await ops.createBlocks("Test Page", [
        {
          content: "Level 1",
          children: [
            {
              content: "Level 2",
              children: [
                {
                  content: "Level 3",
                  children: [{ content: "Level 4" }],
                },
              ],
            },
          ],
        },
      ]);

      expect(result.created).toBe(4);
      expect(result.rootBlocks).toHaveLength(1);
    });
  });

  describe("getPages (batch)", () => {
    it("returns multiple pages with their content", async () => {
      const page1 = { ...mockPage, name: "Page 1" };
      const page2 = { ...mockPage, id: 2, name: "Page 2" };
      const blocks1 = [{ ...mockBlock, content: "type:: #person\nname:: John" }];
      const blocks2 = [{ ...mockBlock, content: "type:: #Team" }];

      // Mock will be called multiple times for different pages
      let callCount = 0;
      global.fetch = (async (_url: string, options?: RequestInit): Promise<Response> => {
        const body = options?.body ? JSON.parse(options.body as string) : {};
        const method = body.method as string;
        const args = body.args as unknown[];

        if (method === "logseq.Editor.getPage") {
          const pageName = args[0] as string;
          if (pageName === "Page 1") return new Response(JSON.stringify(page1));
          if (pageName === "Page 2") return new Response(JSON.stringify(page2));
          if (pageName === "Missing") return new Response(JSON.stringify(null));
        }
        if (method === "logseq.Editor.getPageBlocksTree") {
          callCount++;
          return new Response(JSON.stringify(callCount === 1 ? blocks1 : blocks2));
        }
        return new Response(JSON.stringify(null));
      }) as typeof fetch;

      const result = await ops.getPages(["Page 1", "Page 2", "Missing"]);

      expect(result.found).toBe(2);
      expect(result.missing).toBe(1);
      expect(result.pages).toHaveLength(3);
      expect(result.pages[0]?.exists).toBe(true);
      expect(result.pages[0]?.properties?.type).toBe("#person");
      expect(result.pages[2]?.exists).toBe(false);
    });

    it("returns empty result for empty input", async () => {
      const result = await ops.getPages([]);

      expect(result.found).toBe(0);
      expect(result.missing).toBe(0);
      expect(result.pages).toHaveLength(0);
    });
  });

  describe("getGraphStats", () => {
    it("returns graph statistics", async () => {
      const pages = [
        { ...mockPage, name: "person1" },
        { ...mockPage, id: 2, name: "person2" },
        { ...mockPage, id: 3, name: "team1" },
      ];

      // Mock query results for different queries
      global.fetch = (async (_url: string, options?: RequestInit): Promise<Response> => {
        const body = options?.body ? JSON.parse(options.body as string) : {};
        const method = body.method as string;

        if (method === "logseq.Editor.getAllPages") {
          return new Response(JSON.stringify(pages));
        }
        if (method === "logseq.DB.datascriptQuery") {
          // Return mock query results (empty for simplicity)
          return new Response(JSON.stringify([]));
        }
        return new Response(JSON.stringify(null));
      }) as typeof fetch;

      const stats = await ops.getGraphStats();

      expect(stats.totalPages).toBe(3);
      expect(stats.pagesByType).toBeDefined();
      expect(stats.orphanPages).toBeDefined();
      expect(stats.missingPages).toBeDefined();
    });
  });

  describe("findMissingPages", () => {
    it("finds pages referenced but not existing", async () => {
      // Mock query that returns missing page references
      const queryResult = [
        ["missing page 1", "referencing page 1"],
        ["missing page 1", "referencing page 2"],
        ["missing page 2", "referencing page 1"],
      ];

      const responses = new Map([["logseq.DB.datascriptQuery", queryResult]]);
      global.fetch = createMockFetch(responses) as typeof fetch;

      const result = await ops.findMissingPages(1);

      expect(result.total).toBe(2);
      expect(result.missingPages[0]?.name).toBe("missing page 1");
      expect(result.missingPages[0]?.referenceCount).toBe(2);
      expect(result.missingPages[1]?.name).toBe("missing page 2");
      expect(result.missingPages[1]?.referenceCount).toBe(1);
    });

    it("filters by minimum references", async () => {
      const queryResult = [
        ["missing page 1", "ref1"],
        ["missing page 1", "ref2"],
        ["missing page 1", "ref3"],
        ["missing page 2", "ref1"],
      ];

      const responses = new Map([["logseq.DB.datascriptQuery", queryResult]]);
      global.fetch = createMockFetch(responses) as typeof fetch;

      const result = await ops.findMissingPages(2);

      expect(result.total).toBe(1);
      expect(result.missingPages[0]?.name).toBe("missing page 1");
    });
  });

  describe("findPagesByProperties", () => {
    it("finds pages with matching properties", async () => {
      const queryResult = [
        ["john doe", { type: "#person", team: "[[MLOps]]" }],
        ["jane smith", { type: "#person", team: "[[MLOps]]" }],
      ];

      const responses = new Map([["logseq.DB.datascriptQuery", queryResult]]);
      global.fetch = createMockFetch(responses) as typeof fetch;

      const result = await ops.findPagesByProperties({
        properties: { type: "#person" },
      });

      expect(result.total).toBe(2);
      expect(result.pages[0]?.properties.type).toBe("#person");
    });

    it("finds pages with missing properties", async () => {
      const queryResult = [
        ["john doe", { type: "#person" }],
        ["jane smith", { type: "#person", email: "jane@example.com" }],
      ];

      const responses = new Map([["logseq.DB.datascriptQuery", queryResult]]);
      global.fetch = createMockFetch(responses) as typeof fetch;

      const result = await ops.findPagesByProperties({
        properties: { type: "#person" },
        missingProperties: ["email"],
      });

      expect(result.total).toBe(1);
      expect(result.pages[0]?.name).toBe("john doe");
    });
  });

  describe("findOrphanPages", () => {
    it("finds pages with no incoming links", async () => {
      const queryResult = [
        ["orphan page 1", false],
        ["orphan page 2", false],
        ["journal page", true],
      ];

      // Mock for orphan query and type query
      global.fetch = (async (_url: string, options?: RequestInit): Promise<Response> => {
        const body = options?.body ? JSON.parse(options.body as string) : {};
        const method = body.method as string;

        if (method === "logseq.DB.datascriptQuery") {
          return new Response(JSON.stringify(queryResult));
        }
        return new Response(JSON.stringify(null));
      }) as typeof fetch;

      const result = await ops.findOrphanPages({ includeJournals: false });

      expect(result.total).toBe(2);
      expect(result.orphanPages.every((p) => !p.isJournal)).toBe(true);
    });

    it("includes journals when requested", async () => {
      const queryResult = [
        ["orphan page", false],
        ["journal page", true],
      ];

      const responses = new Map([["logseq.DB.datascriptQuery", queryResult]]);
      global.fetch = createMockFetch(responses) as typeof fetch;

      const result = await ops.findOrphanPages({ includeJournals: true });

      expect(result.total).toBe(2);
    });
  });

  describe("updatePageProperties", () => {
    it("merges properties by default", async () => {
      const pageWithProps = {
        ...mockPage,
        blocks: [{ ...mockBlock, content: "type:: #person\nteam:: [[OldTeam]]" }],
      };

      global.fetch = (async (_url: string, options?: RequestInit): Promise<Response> => {
        const body = options?.body ? JSON.parse(options.body as string) : {};
        const method = body.method as string;

        if (method === "logseq.Editor.getPage") {
          return new Response(JSON.stringify(mockPage));
        }
        if (method === "logseq.Editor.getPageBlocksTree") {
          return new Response(JSON.stringify(pageWithProps.blocks));
        }
        if (method === "logseq.Editor.updateBlock") {
          return new Response(JSON.stringify(null));
        }
        return new Response(JSON.stringify(null));
      }) as typeof fetch;

      const result = await ops.updatePageProperties({
        pageName: "Test Page",
        properties: { team: "[[NewTeam]]", "job-title": "Engineer" },
      });

      expect(result.pageName).toBe("Test Page");
      expect(result.properties.type).toBe("#person"); // preserved
      expect(result.properties.team).toBe("[[NewTeam]]"); // updated
      expect(result.properties["job-title"]).toBe("Engineer"); // added
    });

    it("replaces all properties when merge is false", async () => {
      const pageWithProps = {
        blocks: [{ ...mockBlock, content: "type:: #person\nteam:: [[OldTeam]]" }],
      };

      global.fetch = (async (_url: string, options?: RequestInit): Promise<Response> => {
        const body = options?.body ? JSON.parse(options.body as string) : {};
        const method = body.method as string;

        if (method === "logseq.Editor.getPage") {
          return new Response(JSON.stringify(mockPage));
        }
        if (method === "logseq.Editor.getPageBlocksTree") {
          return new Response(JSON.stringify(pageWithProps.blocks));
        }
        if (method === "logseq.Editor.updateBlock") {
          return new Response(JSON.stringify(null));
        }
        return new Response(JSON.stringify(null));
      }) as typeof fetch;

      const result = await ops.updatePageProperties({
        pageName: "Test Page",
        properties: { newProp: "value" },
        merge: false,
      });

      expect(result.properties.type).toBeUndefined(); // removed
      expect(result.properties.newProp).toBe("value");
    });

    it("throws when page not found", async () => {
      const responses = new Map([["logseq.Editor.getPage", null]]);
      global.fetch = createMockFetch(responses) as typeof fetch;

      await expect(
        ops.updatePageProperties({
          pageName: "Nonexistent",
          properties: { foo: "bar" },
        })
      ).rejects.toThrow();
    });
  });

  describe("getPageWithContext", () => {
    it("returns page with backlinks and forward links", async () => {
      const blocks = [{ ...mockBlock, content: "type:: #Team\nLinks to [[Other Page]]" }];
      const backlinkResults = [["referencing page", "owner:: [[Test Page]]", "block-uuid-1"]];
      const forwardLinkResults = [["other page"]];

      let queryCount = 0;
      global.fetch = (async (_url: string, options?: RequestInit): Promise<Response> => {
        const body = options?.body ? JSON.parse(options.body as string) : {};
        const method = body.method as string;

        if (method === "logseq.Editor.getPage") {
          return new Response(JSON.stringify(mockPage));
        }
        if (method === "logseq.Editor.getPageBlocksTree") {
          return new Response(JSON.stringify(blocks));
        }
        if (method === "logseq.DB.datascriptQuery") {
          queryCount++;
          // First query is backlinks, second is forward links
          return new Response(
            JSON.stringify(queryCount === 1 ? backlinkResults : forwardLinkResults)
          );
        }
        return new Response(JSON.stringify(null));
      }) as typeof fetch;

      const result = await ops.getPageWithContext("Test Page");

      expect(result).not.toBeNull();
      expect(result?.page.name).toBe("Test Page");
      expect(result?.page.properties.type).toBe("#Team");
      expect(result?.backlinks).toHaveLength(1);
      expect(result?.backlinks[0]?.pageName).toBe("referencing page");
      expect(result?.forwardLinks).toContain("other page");
    });

    it("returns null for nonexistent page", async () => {
      const responses = new Map([["logseq.Editor.getPage", null]]);
      global.fetch = createMockFetch(responses) as typeof fetch;

      const result = await ops.getPageWithContext("Nonexistent");

      expect(result).toBeNull();
    });
  });

  describe("listTemplates", () => {
    it("returns list of templates", async () => {
      const queryResult = [
        ["person", "uuid-1", "template:: person"],
        ["jira", "uuid-2", "template:: jira"],
      ];

      const responses = new Map([["logseq.DB.datascriptQuery", queryResult]]);
      global.fetch = createMockFetch(responses) as typeof fetch;

      const result = await ops.listTemplates();

      expect(result.total).toBe(2);
      expect(result.templates[0]?.name).toBe("jira"); // sorted alphabetically
      expect(result.templates[1]?.name).toBe("person");
    });

    it("detects Full House features", async () => {
      const queryResult = [["person", "uuid-1", "template:: person"]];
      const childResult = [["type:: #Person\nemail:: ``c.page.name``"]];

      let queryCount = 0;
      global.fetch = (async (_url: string, options?: RequestInit): Promise<Response> => {
        const body = options?.body ? JSON.parse(options.body as string) : {};
        const method = body.method as string;

        if (method === "logseq.DB.datascriptQuery") {
          queryCount++;
          return new Response(JSON.stringify(queryCount === 1 ? queryResult : childResult));
        }
        return new Response(JSON.stringify(null));
      }) as typeof fetch;

      const result = await ops.listTemplates();

      expect(result.templates[0]?.hasFullHouseFeatures).toBe(true);
    });

    it("extracts fillable properties", async () => {
      const queryResult = [["person", "uuid-1", "template:: person"]];
      const childResult = [["type:: #Person\njob-title::\nteam::"]];

      let queryCount = 0;
      global.fetch = (async (_url: string, options?: RequestInit): Promise<Response> => {
        const body = options?.body ? JSON.parse(options.body as string) : {};
        const method = body.method as string;

        if (method === "logseq.DB.datascriptQuery") {
          queryCount++;
          return new Response(JSON.stringify(queryCount === 1 ? queryResult : childResult));
        }
        return new Response(JSON.stringify(null));
      }) as typeof fetch;

      const result = await ops.listTemplates();

      expect(result.templates[0]?.properties).toContain("job-title");
      expect(result.templates[0]?.properties).toContain("team");
    });
  });

  describe("getTemplate", () => {
    it("returns template with blocks", async () => {
      const templateQuery = [["uuid-1", "template:: person"]];
      const childQuery = [
        ["child-uuid-1", "type:: #Person\njob-title::"],
        ["child-uuid-2", "## Notes"],
      ];

      let queryCount = 0;
      global.fetch = (async (_url: string, options?: RequestInit): Promise<Response> => {
        const body = options?.body ? JSON.parse(options.body as string) : {};
        const method = body.method as string;

        if (method === "logseq.DB.datascriptQuery") {
          queryCount++;
          if (queryCount === 1) return new Response(JSON.stringify(templateQuery));
          if (queryCount <= 3) return new Response(JSON.stringify(childQuery));
          return new Response(JSON.stringify([])); // No grandchildren
        }
        return new Response(JSON.stringify(null));
      }) as typeof fetch;

      const result = await ops.getTemplate("person");

      expect(result).not.toBeNull();
      expect(result?.name).toBe("person");
      expect(result?.blocks.length).toBeGreaterThan(0);
      expect(result?.fillableProperties).toContain("job-title");
    });

    it("returns null for nonexistent template", async () => {
      const responses = new Map([["logseq.DB.datascriptQuery", []]]);
      global.fetch = createMockFetch(responses) as typeof fetch;

      const result = await ops.getTemplate("nonexistent");

      expect(result).toBeNull();
    });
  });

  describe("createPageFromTemplate", () => {
    it("creates page with template blocks", async () => {
      const templateQuery = [["uuid-1", "template:: person"]];
      const childQuery = [["child-uuid-1", "type:: #Person\njob-title::"]];

      let queryCount = 0;
      global.fetch = (async (_url: string, options?: RequestInit): Promise<Response> => {
        const body = options?.body ? JSON.parse(options.body as string) : {};
        const method = body.method as string;

        if (method === "logseq.DB.datascriptQuery") {
          queryCount++;
          if (queryCount === 1) return new Response(JSON.stringify(templateQuery));
          if (queryCount === 2) return new Response(JSON.stringify(childQuery));
          return new Response(JSON.stringify([]));
        }
        if (method === "logseq.Editor.createPage") {
          return new Response(JSON.stringify(mockPage));
        }
        if (method === "logseq.Editor.getPage") {
          return new Response(JSON.stringify(mockPage));
        }
        if (method === "logseq.Editor.appendBlockInPage") {
          return new Response(JSON.stringify(mockBlock));
        }
        return new Response(JSON.stringify(null));
      }) as typeof fetch;

      const result = await ops.createPageFromTemplate({
        pageName: "John Doe",
        template: "person",
      });

      expect(result.page.name).toBe("Test Page");
      expect(result.templateName).toBe("person");
      expect(result.blocksCreated).toBeGreaterThan(0);
    });

    it("substitutes variables into empty properties", async () => {
      const templateQuery = [["uuid-1", "template:: person"]];
      const childQuery = [["child-uuid-1", "type:: #Person\njob-title::"]];

      let capturedContent = "";
      let queryCount = 0;
      global.fetch = (async (_url: string, options?: RequestInit): Promise<Response> => {
        const body = options?.body ? JSON.parse(options.body as string) : {};
        const method = body.method as string;
        const args = body.args as unknown[];

        if (method === "logseq.DB.datascriptQuery") {
          queryCount++;
          if (queryCount === 1) return new Response(JSON.stringify(templateQuery));
          if (queryCount === 2) return new Response(JSON.stringify(childQuery));
          return new Response(JSON.stringify([]));
        }
        if (method === "logseq.Editor.createPage") {
          return new Response(JSON.stringify(mockPage));
        }
        if (method === "logseq.Editor.getPage") {
          return new Response(JSON.stringify(mockPage));
        }
        if (method === "logseq.Editor.appendBlockInPage") {
          capturedContent = args[1] as string;
          return new Response(JSON.stringify(mockBlock));
        }
        return new Response(JSON.stringify(null));
      }) as typeof fetch;

      const result = await ops.createPageFromTemplate({
        pageName: "John Doe",
        template: "person",
        variables: { "job-title": "Senior Engineer" },
      });

      expect(result.filledProperties).toContain("job-title");
      expect(capturedContent).toContain("job-title:: Senior Engineer");
    });

    it("throws when template not found", async () => {
      const responses = new Map([["logseq.DB.datascriptQuery", []]]);
      global.fetch = createMockFetch(responses) as typeof fetch;

      await expect(
        ops.createPageFromTemplate({
          pageName: "Test",
          template: "nonexistent",
        })
      ).rejects.toThrow("template not found");
    });
  });

  describe("createBlocksFromTemplate", () => {
    it("creates blocks on existing page", async () => {
      const templateQuery = [["uuid-1", "template:: daily"]];
      const childQuery = [["child-uuid-1", "## Morning"]];

      let queryCount = 0;
      global.fetch = (async (_url: string, options?: RequestInit): Promise<Response> => {
        const body = options?.body ? JSON.parse(options.body as string) : {};
        const method = body.method as string;

        if (method === "logseq.DB.datascriptQuery") {
          queryCount++;
          if (queryCount === 1) return new Response(JSON.stringify(templateQuery));
          if (queryCount === 2) return new Response(JSON.stringify(childQuery));
          return new Response(JSON.stringify([])); // No grandchildren
        }
        if (method === "logseq.Editor.getPage") {
          return new Response(JSON.stringify(mockPage));
        }
        if (method === "logseq.Editor.appendBlockInPage") {
          return new Response(JSON.stringify(mockBlock));
        }
        if (method === "logseq.Editor.insertBlock") {
          return new Response(JSON.stringify(mockBlock));
        }
        return new Response(JSON.stringify(null));
      }) as typeof fetch;

      const result = await ops.createBlocksFromTemplate({
        pageName: "Test Page",
        template: "daily",
      });

      expect(result.pageName).toBe("Test Page");
      expect(result.templateName).toBe("daily");
      expect(result.blocksCreated).toBeGreaterThan(0);
      expect(result.rootBlockUuids.length).toBeGreaterThan(0);
    });

    it("inserts under heading when specified", async () => {
      const templateQuery = [["uuid-1", "template:: meeting"]];
      const childQuery = [["child-uuid-1", "## Agenda"]];
      const headingQuery = [["heading-uuid-123"]];

      let queryCount = 0;
      global.fetch = (async (_url: string, options?: RequestInit): Promise<Response> => {
        const body = options?.body ? JSON.parse(options.body as string) : {};
        const method = body.method as string;
        const args = body.args as unknown[];

        if (method === "logseq.DB.datascriptQuery") {
          queryCount++;
          if (queryCount === 1) return new Response(JSON.stringify(templateQuery));
          if (queryCount === 2) return new Response(JSON.stringify(childQuery));
          if (queryCount === 3) return new Response(JSON.stringify([])); // No grandchildren
          if (queryCount === 4) return new Response(JSON.stringify(headingQuery)); // Heading search
          return new Response(JSON.stringify([]));
        }
        if (method === "logseq.Editor.getPage") {
          return new Response(JSON.stringify(mockPage));
        }
        if (method === "logseq.Editor.insertBlock") {
          // Check that we're inserting under the heading
          expect(args[0]).toBe("heading-uuid-123");
          return new Response(JSON.stringify(mockBlock));
        }
        if (method === "logseq.Editor.appendBlockInPage") {
          return new Response(JSON.stringify(mockBlock));
        }
        return new Response(JSON.stringify(null));
      }) as typeof fetch;

      const result = await ops.createBlocksFromTemplate({
        pageName: "Test Page",
        template: "meeting",
        insertPosition: "under-heading",
        heading: "## Notes",
      });

      expect(result.blocksCreated).toBeGreaterThan(0);
    });

    it("throws when page not found", async () => {
      const templateQuery = [["uuid-1", "template:: daily"]];
      const childQuery = [["child-uuid-1", "## Morning"]];

      let queryCount = 0;
      global.fetch = (async (_url: string, options?: RequestInit): Promise<Response> => {
        const body = options?.body ? JSON.parse(options.body as string) : {};
        const method = body.method as string;

        if (method === "logseq.DB.datascriptQuery") {
          queryCount++;
          if (queryCount === 1) return new Response(JSON.stringify(templateQuery));
          if (queryCount === 2) return new Response(JSON.stringify(childQuery));
          return new Response(JSON.stringify([]));
        }
        if (method === "logseq.Editor.getPage") {
          return new Response(JSON.stringify(null));
        }
        return new Response(JSON.stringify(null));
      }) as typeof fetch;

      await expect(
        ops.createBlocksFromTemplate({
          pageName: "Nonexistent",
          template: "daily",
        })
      ).rejects.toThrow("page not found");
    });

    it("throws when heading required but not provided", async () => {
      await expect(
        ops.createBlocksFromTemplate({
          pageName: "Test",
          template: "daily",
          insertPosition: "under-heading",
        })
      ).rejects.toThrow("heading is required");
    });

    it("substitutes variables", async () => {
      const templateQuery = [["uuid-1", "template:: meeting"]];
      const childQuery = [["child-uuid-1", "owner::"]];

      let capturedContent = "";
      let queryCount = 0;
      global.fetch = (async (_url: string, options?: RequestInit): Promise<Response> => {
        const body = options?.body ? JSON.parse(options.body as string) : {};
        const method = body.method as string;
        const args = body.args as unknown[];

        if (method === "logseq.DB.datascriptQuery") {
          queryCount++;
          if (queryCount === 1) return new Response(JSON.stringify(templateQuery));
          if (queryCount === 2) return new Response(JSON.stringify(childQuery));
          return new Response(JSON.stringify([]));
        }
        if (method === "logseq.Editor.getPage") {
          return new Response(JSON.stringify(mockPage));
        }
        if (method === "logseq.Editor.appendBlockInPage") {
          capturedContent = args[1] as string;
          return new Response(JSON.stringify(mockBlock));
        }
        return new Response(JSON.stringify(null));
      }) as typeof fetch;

      const result = await ops.createBlocksFromTemplate({
        pageName: "Test Page",
        template: "meeting",
        variables: { owner: "[[John Doe]]" },
      });

      expect(result.filledProperties).toContain("owner");
      expect(capturedContent).toContain("owner:: [[John Doe]]");
    });
  });
});
