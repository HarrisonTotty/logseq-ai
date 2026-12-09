import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { LogseqClient } from "../logseq-client.js";
import { LogseqOperations, formatJournalTitle } from "../operations/index.js";
import { journalDayToIso, isoToJournalDay, addDaysIso } from "../operations/helpers.js";
import { mockTaskQueryResult, refusedQueryResponse } from "./mocks.js";

// =============================================================================
// Journal helpers
// =============================================================================

describe("formatJournalTitle", () => {
  it("formats ordinal suffixes", () => {
    expect(formatJournalTitle(new Date(2026, 6, 1))).toBe("Jul 1st, 2026");
    expect(formatJournalTitle(new Date(2026, 6, 2))).toBe("Jul 2nd, 2026");
    expect(formatJournalTitle(new Date(2026, 6, 3))).toBe("Jul 3rd, 2026");
    expect(formatJournalTitle(new Date(2026, 6, 4))).toBe("Jul 4th, 2026");
  });

  it("handles the 11th-13th exception", () => {
    expect(formatJournalTitle(new Date(2026, 6, 11))).toBe("Jul 11th, 2026");
    expect(formatJournalTitle(new Date(2026, 6, 12))).toBe("Jul 12th, 2026");
    expect(formatJournalTitle(new Date(2026, 6, 13))).toBe("Jul 13th, 2026");
  });

  it("handles 21st, 22nd, 23rd", () => {
    expect(formatJournalTitle(new Date(2026, 6, 21))).toBe("Jul 21st, 2026");
    expect(formatJournalTitle(new Date(2026, 6, 22))).toBe("Jul 22nd, 2026");
    expect(formatJournalTitle(new Date(2026, 6, 23))).toBe("Jul 23rd, 2026");
  });
});

describe("journal-day conversion", () => {
  it("converts between journal-day integers and ISO dates", () => {
    expect(journalDayToIso(20260727)).toBe("2026-07-27");
    expect(isoToJournalDay("2026-07-27")).toBe(20260727);
  });

  it("returns undefined for a malformed journal-day", () => {
    expect(journalDayToIso(2026)).toBeUndefined();
    expect(journalDayToIso(undefined)).toBeUndefined();
  });

  it("adds days across month boundaries", () => {
    expect(addDaysIso("2026-07-30", 3)).toBe("2026-08-02");
    expect(addDaysIso("2026-01-01", -1)).toBe("2025-12-31");
  });
});

// =============================================================================
// Journal and discovery operations
// =============================================================================

function stubFetch(responses: Record<string, unknown>) {
  const calls: Array<{ method: string; args: unknown[] }> = [];

  const table: Record<string, unknown> = {
    "logseq.Editor.checkCurrentIsDbGraph": true,
    ...responses,
  };

  const fetchImpl = async (_url: string, options?: RequestInit): Promise<Response> => {
    const body = JSON.parse(options?.body as string) as { method: string; args: unknown[] };
    calls.push({ method: body.method, args: body.args });
    const refused = refusedQueryResponse(body.method, body.args);
    if (refused) return refused;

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

function pageData(page: Record<string, unknown>, blocks: Array<Record<string, unknown>> = []) {
  return { entity: page, blocks };
}

/**
 * A journal with a page-level text property, as the API returns it: getPage
 * holds the value as a bare value-block id beside Logseq's bookkeeping, and
 * the block tree holds the value block among the content.
 */
const MOOD = ":user.property/mood-x1";
const journalWithMood = pageData(
  {
    id: 1,
    uuid: "journal-uuid",
    title: "Jul 27th, 2026",
    tags: [5],
    ":logseq.property/created-by-ref": 77,
    [MOOD]: 501,
  },
  [
    {
      id: 501,
      uuid: "v501",
      title: "Happy",
      ":logseq.property/created-from-property": { id: 900 },
    },
    { id: 2, uuid: "b", title: "Morning" },
  ]
);

/** Answers the journal lookup, then the property schema and entity lookups. */
function journalQueries(journalRows: unknown[][]) {
  return (args: unknown[]) => {
    const query = String(args[0]);
    if (query.includes(":block/journal-day")) return journalRows;
    if (query.includes(":logseq.property/type")) return [[MOOD, "Mood", "default"]];
    if (query.includes("ground")) {
      return [[{ id: 5, uuid: "t5", ident: ":logseq.class/Journal", title: "Journal" }]];
    }
    return [];
  };
}

describe("LogseqOperations - journals and discovery", () => {
  let ops: LogseqOperations;
  let originalFetch: typeof global.fetch;

  beforeEach(() => {
    ops = new LogseqOperations(
      new LogseqClient({
        baseUrl: "http://localhost:12315",
        retryBaseDelayMs: 0,
        minRequestIntervalMs: 0,
      })
    );
    originalFetch = global.fetch;
  });

  afterEach(() => {
    global.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  describe("getToday", () => {
    it("returns the existing journal without creating one", async () => {
      const { fetchImpl, calls } = stubFetch({
        "logseq.DB.datascriptQuery": [["Jul 27th, 2026", "journal-uuid"]],
        "logseq.Editor.getPageData": pageData(
          { id: 1, uuid: "journal-uuid", title: "Jul 27th, 2026" },
          [{ id: 2, uuid: "b", title: "Morning notes" }]
        ),
      });
      global.fetch = fetchImpl as typeof fetch;

      const today = await ops.getToday();

      expect(today.content).toBe("- Morning notes");
      expect(today.page.journal).toBe(true);
      expect(calls.some((c) => c.method === "logseq.Editor.createJournalPage")).toBe(false);
    });

    it("creates the journal when Logseq has not yet", async () => {
      let created = false;
      const { fetchImpl, calls } = stubFetch({
        "logseq.DB.datascriptQuery": () => (created ? [["Jul 27th, 2026", "journal-uuid"]] : []),
        "logseq.Editor.createJournalPage": () => {
          created = true;
          return { id: 1, uuid: "journal-uuid", title: "Jul 27th, 2026" };
        },
        "logseq.Editor.getPageData": pageData({
          id: 1,
          uuid: "journal-uuid",
          title: "Jul 27th, 2026",
        }),
      });
      global.fetch = fetchImpl as typeof fetch;

      const today = await ops.getToday();

      expect(calls.some((c) => c.method === "logseq.Editor.createJournalPage")).toBe(true);
      expect(today.page.uuid).toBe("journal-uuid");
    });

    it("shows page properties by title and keeps their values out of the outline", async () => {
      const { fetchImpl } = stubFetch({
        "logseq.DB.datascriptQuery": journalQueries([["Jul 27th, 2026", "journal-uuid"]]),
        "logseq.Editor.getPageData": journalWithMood,
      });
      global.fetch = fetchImpl as typeof fetch;

      const today = await ops.getToday();

      expect(today.content).toBe("- Morning");
      // The kind tag (Journal) and Logseq's bookkeeping are left out.
      expect(today.properties).toEqual({ Mood: "Happy" });
      // Raw ident-keyed attributes (bare value-block ids, created-by) stay out
      // of the page object the tools serialize.
      expect(today.page.properties).toBeUndefined();
      expect(JSON.stringify(today)).not.toContain("created-by-ref");
    });

    it("keeps blocks written under a page property's text value in the outline", async () => {
      const withChild = structuredClone(journalWithMood);
      (withChild.blocks[0] as Record<string, unknown>)["children"] = [
        { id: 3, uuid: "c3", title: "Slept well" },
      ];
      const { fetchImpl } = stubFetch({
        "logseq.DB.datascriptQuery": journalQueries([["Jul 27th, 2026", "journal-uuid"]]),
        "logseq.Editor.getPageData": withChild,
      });
      global.fetch = fetchImpl as typeof fetch;

      const today = await ops.getToday();

      expect(today.content).toBe("· Mood: Happy\n  - Slept well\n- Morning");
      expect(today.properties).toEqual({ Mood: "Happy" });
    });

    it("looks journals up by journal-day, not by title", async () => {
      const { fetchImpl, calls } = stubFetch({
        "logseq.DB.datascriptQuery": [["Jul 27th, 2026", "journal-uuid"]],
        "logseq.Editor.getPageData": pageData({ id: 1, uuid: "journal-uuid", title: "x" }),
      });
      global.fetch = fetchImpl as typeof fetch;

      await ops.getToday();

      const query = calls.find((c) => c.method === "logseq.DB.datascriptQuery")?.args[0] as string;
      expect(query).toContain(":block/journal-day");
    });
  });

  describe("appendToToday", () => {
    it("appends a block to today's journal", async () => {
      const { fetchImpl, calls } = stubFetch({
        "logseq.DB.datascriptQuery": [["Jul 27th, 2026", "journal-uuid"]],
        "logseq.Editor.getPageData": pageData({ id: 1, uuid: "journal-uuid", title: "j" }),
        "logseq.Editor.appendBlockInPage": { id: 9, uuid: "new-block", title: "Note" },
      });
      global.fetch = fetchImpl as typeof fetch;

      const block = await ops.appendToToday("Note");

      expect(block.uuid).toBe("new-block");
      const append = calls.find((c) => c.method === "logseq.Editor.appendBlockInPage");
      expect(append?.args).toEqual(["journal-uuid", "Note"]);
    });

    // Logseq links a block's text references only from [[uuid]].
    it("writes a note's block reference as [[uuid]] so it gets a backlink", async () => {
      const content = "Re ((6a678e27-0000-4000-8000-000000000030))";
      const stored = "Re [[6a678e27-0000-4000-8000-000000000030]]";
      const { fetchImpl, calls } = stubFetch({
        "logseq.DB.datascriptQuery": [["Jul 27th, 2026", "journal-uuid"]],
        "logseq.Editor.getPageData": pageData({ id: 1, uuid: "journal-uuid", title: "j" }),
        "logseq.Editor.appendBlockInPage": { id: 9, uuid: "new-block", title: stored },
      });
      global.fetch = fetchImpl as typeof fetch;

      await ops.appendToToday(content);

      const append = calls.find((c) => c.method === "logseq.Editor.appendBlockInPage");
      expect(append?.args[1]).toBe(stored);
      expect(calls.some((c) => c.method === "logseq.Editor.updateBlock")).toBe(false);
    });
  });

  describe("getRecentJournals", () => {
    it("returns journals newest first", async () => {
      const { fetchImpl } = stubFetch({
        "logseq.DB.datascriptQuery": [
          [20260725, "Jul 25th, 2026", "u1"],
          [20260727, "Jul 27th, 2026", "u2"],
          [20260726, "Jul 26th, 2026", "u3"],
        ],
      });
      global.fetch = fetchImpl as typeof fetch;

      const journals = await ops.getRecentJournals();

      expect(journals.map((j) => j.date)).toEqual(["2026-07-27", "2026-07-26", "2026-07-25"]);
      expect(journals[0]?.content).toBe("");
    });

    it("fetches content only when asked", async () => {
      const { fetchImpl, calls } = stubFetch({
        "logseq.DB.datascriptQuery": [[20260727, "Jul 27th, 2026", "u1"]],
        "logseq.Editor.getPageData": pageData({ id: 1, uuid: "u1", title: "Jul 27th, 2026" }, [
          { id: 2, uuid: "b", title: "Daily note" },
        ]),
      });
      global.fetch = fetchImpl as typeof fetch;

      const journals = await ops.getRecentJournals({ includeContent: true });

      expect(journals[0]?.content).toBe("- Daily note");
      expect(calls.some((c) => c.method === "logseq.Editor.getPageBlocksTree")).toBe(true);
    });

    it("shows each journal's page properties by title when fetching content", async () => {
      const { fetchImpl } = stubFetch({
        "logseq.DB.datascriptQuery": journalQueries([[20260727, "Jul 27th, 2026", "journal-uuid"]]),
        "logseq.Editor.getPageData": journalWithMood,
      });
      global.fetch = fetchImpl as typeof fetch;

      const [journal] = await ops.getRecentJournals({ includeContent: true });

      expect(journal?.content).toBe("- Morning");
      expect(journal?.properties).toEqual({ Mood: "Happy" });
      expect(journal?.page.properties).toBeUndefined();
      expect(journal?.page.journalDay).toBe(20260727);
    });

    it("bounds the query by the requested window", async () => {
      const { fetchImpl, calls } = stubFetch({ "logseq.DB.datascriptQuery": [] });
      global.fetch = fetchImpl as typeof fetch;

      await ops.getRecentJournals({ days: 3 });

      const query = calls.find((c) => c.method === "logseq.DB.datascriptQuery")?.args[0] as string;
      expect(query).toContain(">=");
      expect(query).toContain("<=");
    });
  });

  describe("findRelatedPages", () => {
    it("returns deduplicated backlinks and forward links", async () => {
      const { fetchImpl } = stubFetch({
        "logseq.Editor.getPageData": pageData({
          id: 1,
          uuid: "6a678ba2-956d-463d-9e9e-b1a923532be3",
          title: "MLOps",
        }),
        "logseq.DB.datascriptQuery": (args: unknown[]) => {
          const query = args[0] as string;
          if (query.includes("?b :block/refs ?p")) {
            return [["Team"], ["Roadmap"], ["Team"]];
          }
          // A referenced block has no :block/name; a query that does not
          // ask for one also returns the block's text.
          return query.includes("[?r :block/name _]")
            ? [["Kubernetes"], ["Docker"]]
            : [["Kubernetes"], ["Docker"], ["See the rollout notes"]];
        },
      });
      global.fetch = fetchImpl as typeof fetch;

      const links = await ops.findRelatedPages("MLOps");

      expect(links.pageName).toBe("MLOps");
      expect(links.backlinks).toEqual(["Roadmap", "Team"]);
      expect(links.forwardLinks).toEqual(["Docker", "Kubernetes"]);
    });

    it("throws when the page does not exist", async () => {
      const { fetchImpl } = stubFetch({ "logseq.Editor.getPageData": null });
      global.fetch = fetchImpl as typeof fetch;

      await expect(ops.findRelatedPages("Nope")).rejects.toThrow(/page not found/i);
    });
  });

  describe("getBlockBacklinks", () => {
    it("returns referencing blocks", async () => {
      const { fetchImpl } = stubFetch({
        "logseq.DB.datascriptQuery": [["blk1", "refers to it", "Some Page"]],
      });
      global.fetch = fetchImpl as typeof fetch;

      const result = await ops.getBlockBacklinks("6a678e27-49ae-4c90-8a06-c151e931f8e7");

      expect(result.backlinks).toEqual([
        { uuid: "blk1", title: "refers to it", pageName: "Some Page" },
      ]);
    });

    it("returns an empty list when nothing references the block", async () => {
      const { fetchImpl } = stubFetch({ "logseq.DB.datascriptQuery": [] });
      global.fetch = fetchImpl as typeof fetch;

      const result = await ops.getBlockBacklinks("6a678e27-49ae-4c90-8a06-c151e931f8e7");

      expect(result.backlinks).toEqual([]);
    });

    it("rejects a malformed uuid rather than building a broken query", async () => {
      await expect(ops.getBlockBacklinks("not-a-uuid")).rejects.toThrow(/valid UUID/);
    });
  });

  describe("getOverdueTasks", () => {
    it("returns open tasks past their deadline and skips closed ones", async () => {
      const past = Date.UTC(2020, 0, 1);
      const { fetchImpl } = stubFetch({
        "logseq.DB.datascriptQuery": [
          [
            {
              uuid: "t1",
              title: "Late task",
              ":logseq.property/status": { ident: ":logseq.property/status.todo" },
              ":logseq.property/deadline": past,
            },
            "Project",
          ],
          [
            {
              uuid: "t2",
              title: "Finished late task",
              ":logseq.property/status": { ident: ":logseq.property/status.done" },
              ":logseq.property/deadline": past,
            },
            "Project",
          ],
        ],
      });
      global.fetch = fetchImpl as typeof fetch;

      const tasks = await ops.getOverdueTasks();

      expect(tasks.map((t) => t.title)).toEqual(["Late task"]);
    });

    it("returns an empty list when nothing is overdue", async () => {
      const { fetchImpl } = stubFetch({ "logseq.DB.datascriptQuery": mockTaskQueryResult });
      global.fetch = fetchImpl as typeof fetch;

      expect(await ops.getOverdueTasks()).toEqual([]);
    });
  });

  describe("getTasksDueSoon", () => {
    it("returns tasks inside the window and excludes later ones", async () => {
      const isoSoon = new Date(Date.now() + 2 * 86_400_000).toISOString().slice(0, 10);
      const farOff = Date.now() + 60 * 86_400_000;

      const { fetchImpl } = stubFetch({
        "logseq.DB.datascriptQuery": [
          [
            {
              uuid: "t1",
              title: "Due soon",
              ":logseq.property/status": { ident: ":logseq.property/status.todo" },
              ":logseq.property/deadline": Date.parse(`${isoSoon}T00:00:00Z`),
            },
            "Project",
          ],
          [
            {
              uuid: "t2",
              title: "Way out",
              ":logseq.property/status": { ident: ":logseq.property/status.todo" },
              ":logseq.property/deadline": farOff,
            },
            "Project",
          ],
        ],
      });
      global.fetch = fetchImpl as typeof fetch;

      const tasks = await ops.getTasksDueSoon({ days: 7 });

      expect(tasks.map((t) => t.title)).toEqual(["Due soon"]);
    });
  });
});
