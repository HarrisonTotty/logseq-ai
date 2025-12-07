import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { LogseqClient } from "../logseq-client.js";
import { LogseqOperations, formatJournalName } from "../operations/index.js";
import { mockPage, mockBlock, mockTaskQueryResult, createMockFetch } from "./mocks.js";

// =============================================================================
// Unit Tests for Journal Helper Functions
// =============================================================================

describe("formatJournalName", () => {
  it("formats date with 'st' suffix", () => {
    const date = new Date(2025, 11, 1); // Dec 1st, 2025
    expect(formatJournalName(date)).toBe("Dec 1st, 2025");
  });

  it("formats date with 'nd' suffix", () => {
    const date = new Date(2025, 11, 2); // Dec 2nd, 2025
    expect(formatJournalName(date)).toBe("Dec 2nd, 2025");
  });

  it("formats date with 'rd' suffix", () => {
    const date = new Date(2025, 11, 3); // Dec 3rd, 2025
    expect(formatJournalName(date)).toBe("Dec 3rd, 2025");
  });

  it("formats date with 'th' suffix", () => {
    const date = new Date(2025, 11, 4); // Dec 4th, 2025
    expect(formatJournalName(date)).toBe("Dec 4th, 2025");
  });

  it("handles 11th, 12th, 13th correctly", () => {
    expect(formatJournalName(new Date(2025, 11, 11))).toBe("Dec 11th, 2025");
    expect(formatJournalName(new Date(2025, 11, 12))).toBe("Dec 12th, 2025");
    expect(formatJournalName(new Date(2025, 11, 13))).toBe("Dec 13th, 2025");
  });

  it("handles 21st, 22nd, 23rd correctly", () => {
    expect(formatJournalName(new Date(2025, 11, 21))).toBe("Dec 21st, 2025");
    expect(formatJournalName(new Date(2025, 11, 22))).toBe("Dec 22nd, 2025");
    expect(formatJournalName(new Date(2025, 11, 23))).toBe("Dec 23rd, 2025");
  });
});

// =============================================================================
// Integration Tests for New Operations
// =============================================================================

describe("LogseqOperations - Additional Endpoints", () => {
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

  // ===========================================================================
  // Search & Discovery Tests
  // ===========================================================================

  describe("searchTasks", () => {
    it("searches tasks by query", async () => {
      const searchResults = [
        [{ uuid: "task-1", content: "TODO Review the document", marker: "TODO" }, "project"],
        [{ uuid: "task-2", content: "DONE Review completed", marker: "DONE" }, "archive"],
      ];
      const responses = new Map([["logseq.DB.datascriptQuery", searchResults]]);
      global.fetch = createMockFetch(responses) as typeof fetch;

      const tasks = await ops.searchTasks({ query: "review" });

      expect(tasks).toHaveLength(2);
      expect(tasks[0]!.description).toContain("Review");
    });

    it("filters by markers", async () => {
      const searchResults = [
        [{ uuid: "task-1", content: "TODO Active task", marker: "TODO" }, "project"],
      ];
      const responses = new Map([["logseq.DB.datascriptQuery", searchResults]]);
      global.fetch = createMockFetch(responses) as typeof fetch;

      const tasks = await ops.searchTasks({ query: "task", markers: ["TODO"] });

      expect(tasks).toHaveLength(1);
      expect(tasks[0]!.marker).toBe("TODO");
    });
  });

  describe("findRelatedPages", () => {
    it("returns backlinks and forward links", async () => {
      // Mock two separate queries - backlinks and forward links
      let callCount = 0;
      global.fetch = (async () => {
        callCount++;
        const data =
          callCount === 1
            ? [["page-a"], ["page-b"]] // backlinks
            : [["page-c"], ["page-d"]]; // forward links
        return new Response(JSON.stringify(data), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }) as typeof fetch;

      const links = await ops.findRelatedPages("test-page");

      expect(links.pageName).toBe("test-page");
      expect(links.backlinks).toContain("page-a");
      expect(links.forwardLinks).toContain("page-c");
    });
  });

  // ===========================================================================
  // Task Analytics Tests
  // ===========================================================================

  describe("getOverdueTasks", () => {
    it("returns tasks past deadline", async () => {
      const pastDate = "2020-01-01"; // Definitely in the past
      const overdueTask = [
        { uuid: "overdue-1", content: "TODO Overdue task", marker: "TODO", deadline: 20200101 },
        "old-page",
      ];
      const responses = new Map([["logseq.DB.datascriptQuery", [overdueTask]]]);
      global.fetch = createMockFetch(responses) as typeof fetch;

      const tasks = await ops.getOverdueTasks();

      expect(tasks).toHaveLength(1);
      expect(tasks[0]!.deadline).toBe(pastDate);
    });

    it("returns empty when no overdue tasks", async () => {
      const responses = new Map([["logseq.DB.datascriptQuery", []]]);
      global.fetch = createMockFetch(responses) as typeof fetch;

      const tasks = await ops.getOverdueTasks();

      expect(tasks).toHaveLength(0);
    });
  });

  describe("getTasksDueSoon", () => {
    it("returns tasks within date range", async () => {
      // Create a task due tomorrow
      const tomorrow = new Date();
      tomorrow.setDate(tomorrow.getDate() + 1);
      const tomorrowNum = parseInt(
        `${tomorrow.getFullYear()}${String(tomorrow.getMonth() + 1).padStart(2, "0")}${String(tomorrow.getDate()).padStart(2, "0")}`,
        10
      );

      const dueSoonTask = [
        { uuid: "soon-1", content: "TODO Due soon", marker: "TODO", deadline: tomorrowNum },
        "project",
      ];
      const responses = new Map([["logseq.DB.datascriptQuery", [dueSoonTask]]]);
      global.fetch = createMockFetch(responses) as typeof fetch;

      const tasks = await ops.getTasksDueSoon({ days: 7 });

      expect(tasks).toHaveLength(1);
    });

    it("respects custom days parameter", async () => {
      const responses = new Map([["logseq.DB.datascriptQuery", []]]);
      global.fetch = createMockFetch(responses) as typeof fetch;

      const tasks = await ops.getTasksDueSoon({ days: 3 });

      expect(tasks).toHaveLength(0);
    });
  });

  describe("getTaskStats", () => {
    it("returns aggregated statistics", async () => {
      const responses = new Map([["logseq.DB.datascriptQuery", mockTaskQueryResult]]);
      global.fetch = createMockFetch(responses) as typeof fetch;

      const stats = await ops.getTaskStats();

      expect(stats.total).toBe(2);
      expect(stats.byMarker.TODO).toBe(1);
      expect(stats.byMarker.DOING).toBe(1);
    });
  });

  // ===========================================================================
  // Journal Tests
  // ===========================================================================

  describe("getToday", () => {
    it("returns existing journal page", async () => {
      const journalPage = { ...mockPage, name: "dec 4th, 2025", journal: true };
      const responses = new Map<string, unknown>([
        ["logseq.Editor.getPage", journalPage],
        ["logseq.Editor.getPageBlocksTree", [mockBlock]],
      ]);
      global.fetch = createMockFetch(responses) as typeof fetch;

      const today = await ops.getToday();

      expect(today.page.name).toContain("dec");
      expect(today.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    });

    it("creates journal if not exists", async () => {
      const journalPage = { ...mockPage, name: "dec 4th, 2025", journal: true };
      let getPageCalls = 0;
      global.fetch = (async (_url: string, options?: RequestInit) => {
        const body = options?.body ? JSON.parse(options.body as string) : {};
        const method = body.method as string;

        if (method === "logseq.Editor.getPage") {
          getPageCalls++;
          // First call returns null, second returns the page
          const data = getPageCalls === 1 ? null : journalPage;
          return new Response(JSON.stringify(data), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (method === "logseq.Editor.createPage") {
          return new Response(JSON.stringify(journalPage), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (method === "logseq.Editor.getPageBlocksTree") {
          return new Response(JSON.stringify([]), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response(JSON.stringify(null), { status: 200 });
      }) as typeof fetch;

      const today = await ops.getToday();

      expect(today.page).toBeDefined();
      expect(getPageCalls).toBe(2); // Called twice - once to check, once after create
    });
  });

  describe("appendToToday", () => {
    it("appends block to journal", async () => {
      const journalPage = { ...mockPage, name: "dec 4th, 2025", journal: true };
      const newBlock = { ...mockBlock, content: "New note" };
      const responses = new Map<string, unknown>([
        ["logseq.Editor.getPage", journalPage],
        ["logseq.Editor.getPageBlocksTree", []],
        ["logseq.Editor.appendBlockInPage", newBlock],
      ]);
      global.fetch = createMockFetch(responses) as typeof fetch;

      const block = await ops.appendToToday("New note");

      expect(block.content).toBe("New note");
    });
  });

  describe("getRecentJournals", () => {
    it("returns journals within date range", async () => {
      const journalData = [
        [{ id: 1, uuid: "j1", name: "dec 4th, 2025", "journal-day": 20251204 }],
        [{ id: 2, uuid: "j2", name: "dec 3rd, 2025", "journal-day": 20251203 }],
      ];
      const responses = new Map([["logseq.DB.datascriptQuery", journalData]]);
      global.fetch = createMockFetch(responses) as typeof fetch;

      const journals = await ops.getRecentJournals({ days: 7 });

      expect(journals).toHaveLength(2);
      expect(journals[0]!.date).toBe("2025-12-04");
    });

    it("includes content when requested", async () => {
      const journalData = [
        [
          {
            id: 1,
            uuid: "j1",
            name: "dec 4th, 2025",
            originalName: "Dec 4th, 2025",
            "journal-day": 20251204,
          },
        ],
      ];
      const journalPage = { ...mockPage, name: "dec 4th, 2025" };

      global.fetch = (async (_url: string, options?: RequestInit) => {
        const body = options?.body ? JSON.parse(options.body as string) : {};
        const method = body.method as string;

        if (method === "logseq.DB.datascriptQuery") {
          return new Response(JSON.stringify(journalData), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (method === "logseq.Editor.getPage") {
          return new Response(JSON.stringify(journalPage), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (method === "logseq.Editor.getPageBlocksTree") {
          return new Response(JSON.stringify([{ ...mockBlock, content: "Journal content" }]), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response(JSON.stringify(null), { status: 200 });
      }) as typeof fetch;

      const journals = await ops.getRecentJournals({ days: 7, includeContent: true });

      expect(journals).toHaveLength(1);
      expect(journals[0]!.content).toContain("Journal content");
    });
  });

  describe("getBlockBacklinks", () => {
    it("returns blocks referencing target", async () => {
      const backlinksData = [
        [{ uuid: "ref-1", content: "References the block" }, "page-a"],
        [{ uuid: "ref-2", content: "Also references" }, "page-b"],
      ];
      const responses = new Map([["logseq.DB.datascriptQuery", backlinksData]]);
      global.fetch = createMockFetch(responses) as typeof fetch;

      const result = await ops.getBlockBacklinks("target-uuid");

      expect(result.uuid).toBe("target-uuid");
      expect(result.backlinks).toHaveLength(2);
      expect(result.backlinks[0]!.pageName).toBe("page-a");
    });

    it("returns empty backlinks when none exist", async () => {
      const responses = new Map([["logseq.DB.datascriptQuery", []]]);
      global.fetch = createMockFetch(responses) as typeof fetch;

      const result = await ops.getBlockBacklinks("isolated-uuid");

      expect(result.backlinks).toHaveLength(0);
    });
  });
});
