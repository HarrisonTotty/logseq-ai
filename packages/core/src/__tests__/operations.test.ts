import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { LogseqClient } from "../logseq-client.js";
import { LogseqOperations } from "../operations/index.js";
import { LogseqApiError, LogseqIndeterminateWriteError, LogseqValidationError } from "../errors.js";
import {
  mockPage,
  mockBlock,
  mockGraph,
  createErrorFetch,
  logseqResponse,
  refusedQueryResponse,
} from "./mocks.js";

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

    // Logseq refuses some query shapes before running them; so does the stub.
    const refused = refusedQueryResponse(body.method, body.args);
    if (refused) return refused;

    const entry = Object.prototype.hasOwnProperty.call(table, body.method)
      ? table[body.method]
      : null;

    const value = typeof entry === "function" ? entry(body.args) : entry;

    return logseqResponse(value);
  };

  return { fetchImpl, calls };
}

/** Builds the `{entity, blocks}` envelope `getPageData` returns. */
function pageData(page: Record<string, unknown>, blocks: Array<Record<string, unknown>> = []) {
  return { entity: page, blocks };
}

/**
 * A page entity the way the title-holder pull returns it: namespaced
 * attributes keep their colon, and `:block/tags` comes back as `{ident}` maps.
 */
function holderRow(
  uuid: string,
  title: string,
  opts: { deletedAt?: number; builtIn?: boolean; kind?: "Page" | "Tag" | "Property" } = {}
): [Record<string, unknown>] {
  return [
    {
      uuid,
      title,
      ...(opts.deletedAt !== undefined ? { ":logseq.property/deleted-at": opts.deletedAt } : {}),
      ...(opts.builtIn ? { ":logseq.property/built-in?": true } : {}),
      tags: [{ ident: `:logseq.class/${opts.kind ?? "Page"}` }],
    },
  ];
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

/** Pages and a ref-typed property for the property-reference tests. */
const MEMBER_OF = ":user.property/memberOf-Xk3ab9cd";
const TEAM_UUID = "6a678f00-0000-4000-8000-000000000001";
const LONELY_UUID = "6a678f00-0000-4000-8000-000000000002";
const ALICE_UUID = "6a678f00-0000-4000-8000-000000000003";
const STUB_UUID = "6a678f00-0000-4000-8000-000000000004";
const PLANNING_UUID = "6a678f00-0000-4000-8000-000000000005";
const BOB_UUID = "6a678f00-0000-4000-8000-000000000006";

describe("LogseqOperations", () => {
  let ops: LogseqOperations;
  let originalFetch: typeof global.fetch;

  beforeEach(() => {
    ops = new LogseqOperations(
      new LogseqClient({
        baseUrl: "http://localhost:12315",
        retryBaseDelayMs: 0,
        minRequestIntervalMs: 0,
      }),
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

  // DB graphs keep property values as data. Text and url values are value
  // blocks on the page, which getPageBlocksTree returns among the content, and
  // ref values are entity ids. The fixtures below follow the serialization the
  // 2.0.4 source produces: getPage flattens refs to bare ids, the block tree
  // (a `pull [*]`) gives `{id}` maps, and getBlock gives `{id, title, ...}`
  // summaries.
  describe("property rendering", () => {
    const P = {
      page: "6a679000-0000-4000-8000-000000000001",
      sync: "6a679000-0000-4000-8000-000000000002",
      roadmap: "6a679000-0000-4000-8000-000000000003",
      email: "6a679000-0000-4000-8000-000000000004",
      repoValue: "6a679000-0000-4000-8000-000000000005",
      roomValue: "6a679000-0000-4000-8000-000000000006",
      alice: "6a679000-0000-4000-8000-000000000007",
      bob: "6a679000-0000-4000-8000-000000000008",
      projector: "6a679000-0000-4000-8000-000000000009",
    };
    const REPO = ":user.property/codeRepository-AbC12";
    const OWNER = ":user.property/owner-Xy9";
    const ATTENDEE = ":user.property/attendee-Q1";
    const LOCATION = ":user.property/location-L1";
    const FROM = ":logseq.property/created-from-property";

    const appPage = pageData(
      {
        id: 1,
        uuid: P.page,
        name: "acme app",
        title: "Acme App",
        tags: [10, 11],
        alias: [{ id: 601, uuid: "a601", title: "Acme" }],
        [REPO]: 501,
        [OWNER]: 600,
        ":logseq.property/created-by-ref": 700,
        ":block/created-at": 1785176326042,
      },
      [
        {
          id: 20,
          uuid: P.sync,
          title: "Weekly sync",
          [ATTENDEE]: [{ id: 600 }, { id: 603 }],
          [LOCATION]: { id: 22 },
          ":logseq.property/created-by-ref": { id: 700 },
          children: [
            { id: 21, uuid: P.roadmap, title: "Discussed roadmap" },
            { id: 22, uuid: P.roomValue, title: "Room 4", [FROM]: { id: 901 } },
          ],
        },
        {
          id: 30,
          uuid: P.email,
          title: "Email Carol",
          tags: [{ id: 12 }],
          ":logseq.property/status": { id: 80 },
          ":logseq.property/priority": { id: 85 },
          ":logseq.property/deadline": Date.UTC(2026, 6, 1),
        },
        // The page's codeRepository value: before, this printed as the last block.
        { id: 501, uuid: P.repoValue, title: "https://github.com/acme/app", [FROM]: { id: 900 } },
      ]
    );

    const schemaRows = [
      [REPO, "codeRepository", "url"],
      [OWNER, "Owner", "node"],
      [ATTENDEE, "Attendee", "node"],
      [LOCATION, "Location", "default"],
    ];
    const entityRows = [
      [{ id: 10, ident: ":logseq.class/Page", title: "Page", name: "page" }],
      [{ id: 11, uuid: "c11", ident: ":user.class/Project-p1", title: "Project", name: "project" }],
      [{ id: 12, uuid: "c12", ident: ":logseq.class/Task", title: "Task", name: "task" }],
      [{ id: 80, ident: ":logseq.property/status.todo", title: "Todo" }],
      [{ id: 85, ident: ":logseq.property/priority.high", title: "High" }],
      [{ id: 600, uuid: P.alice, title: "Alice", name: "alice" }],
      [{ id: 601, uuid: "a601", title: "Acme", name: "acme" }],
      [{ id: 603, uuid: P.bob, title: "Bob", name: "bob" }],
    ];

    /** Routes the schema, entity and reference-title lookups. */
    function propertyQueries(refRows: unknown[][] = []) {
      return (args: unknown[]) => {
        const query = String(args[0]);
        if (query.includes(":logseq.property/type")) return schemaRows;
        if (query.includes("ground")) return entityRows;
        return refRows;
      };
    }

    const EXPECTED_PAGE = [
      "Properties:",
      "  Tags: [[Project]]",
      "  Alias: [[Acme]]",
      "  codeRepository: https://github.com/acme/app",
      "  Owner: [[Alice]]",
      "",
      "Blocks:",
      "- Weekly sync",
      "  · Attendee: [[Alice]], [[Bob]]",
      "  · Location: Room 4",
      "  - Discussed roadmap",
      "- Email Carol",
      "  · Tags: [[Task]]",
      "  · Status: Todo",
      "  · Priority: High",
      "  · Deadline: 2026-07-01",
    ].join("\n");

    it("renders page properties as a labeled section and value blocks as values", async () => {
      const { fetchImpl, calls } = stubFetch({
        "logseq.Editor.getPageData": appPage,
        "logseq.DB.datascriptQuery": propertyQueries(),
      });
      global.fetch = fetchImpl as typeof fetch;

      expect(await ops.getPageContent("Acme App")).toBe(EXPECTED_PAGE);
      // One schema lookup and one entity lookup for the whole page; nothing
      // left to name by reference.
      expect(calls.filter((c) => c.method === "logseq.DB.datascriptQuery")).toHaveLength(2);
    });

    it("keeps uuids on block lines only, so the output stays editable", async () => {
      const { fetchImpl } = stubFetch({
        "logseq.Editor.getPageData": appPage,
        "logseq.DB.datascriptQuery": propertyQueries(),
      });
      global.fetch = fetchImpl as typeof fetch;

      const text = (await ops.getPageContent("Acme App", { includeUuids: true })) ?? "";

      expect(text).toContain(`- Weekly sync ((${P.sync}))`);
      expect(text).toContain(`  - Discussed roadmap ((${P.roadmap}))`);
      expect(text).toContain("  · Attendee: [[Alice]], [[Bob]]\n");
      // Value blocks are not blocks to edit.
      expect(text).not.toContain(P.repoValue);
      expect(text).not.toContain(P.roomValue);
    });

    it("resolves references inside property values with the rest of the page", async () => {
      const withRef = structuredClone(appPage);
      const sync = withRef.blocks[0] as { children: Array<Record<string, unknown>> };
      (sync.children[1] as Record<string, unknown>)["title"] = `Room 4 with [[${P.projector}]]`;
      const { fetchImpl, calls } = stubFetch({
        "logseq.Editor.getPageData": withRef,
        "logseq.DB.datascriptQuery": propertyQueries([[P.projector, "Projector"]]),
      });
      global.fetch = fetchImpl as typeof fetch;

      expect(await ops.getPageContent("Acme App")).toContain(
        "  · Location: Room 4 with [[Projector]]"
      );
      expect(calls.filter((c) => c.method === "logseq.DB.datascriptQuery")).toHaveLength(3);
    });

    it("renders a block's properties from getBlock's summaries", async () => {
      const block = {
        id: 20,
        uuid: P.sync,
        title: "Weekly sync",
        tags: [{ id: 13, uuid: "c13", ident: ":user.class/Meeting-m1", title: "Meeting" }],
        [ATTENDEE]: [
          { id: 600, uuid: P.alice, title: "Alice", name: "alice" },
          { id: 603, uuid: P.bob, title: "Bob", name: "bob" },
        ],
        children: [{ id: 21, uuid: P.roadmap, title: "Discussed roadmap" }],
      };
      const { fetchImpl } = stubFetch({
        "logseq.Editor.getBlock": block,
        "logseq.DB.datascriptQuery": (args: unknown[]) => {
          const query = String(args[0]);
          if (query.includes(":logseq.property/type")) return schemaRows;
          if (query.includes("ground")) {
            return [
              ...entityRows,
              [{ id: 13, uuid: "c13", ident: ":user.class/Meeting-m1", title: "Meeting" }],
            ];
          }
          return [];
        },
      });
      global.fetch = fetchImpl as typeof fetch;

      const fetched = await ops.getBlock(P.sync, { includeChildren: true });
      expect(await ops.renderBlocks(fetched ? [fetched] : [], { includeUuids: true })).toBe(
        [
          `- Weekly sync ((${P.sync}))`,
          "  · Tags: [[Meeting]]",
          "  · Attendee: [[Alice]], [[Bob]]",
          `  - Discussed roadmap ((${P.roadmap}))`,
        ].join("\n")
      );
    });

    // find_blocks and search_logseq return value blocks' uuids, and get_block
    // on one hands renderBlocks the value block itself as the root. getBlock
    // follows :block/_parent, which keeps the content blocks under a value.
    describe("a value block as the root", () => {
      const R = {
        child: "6a679000-0000-4000-8000-000000000021",
        grandchild: "6a679000-0000-4000-8000-000000000022",
      };
      const LOCATION_SUMMARY = {
        id: 901,
        uuid: "6a679000-0000-4000-8000-000000000901",
        title: "Location",
        ident: LOCATION,
        name: "location",
      };

      /** The Location value of the weekly sync, as getBlock sends it. */
      function roomValue(from: unknown) {
        return {
          id: 22,
          uuid: P.roomValue,
          title: "Room 4",
          parent: 20,
          page: 1,
          [FROM]: from,
          children: [
            {
              id: 23,
              uuid: R.child,
              title: "child of value block",
              parent: 22,
              [ATTENDEE]: [{ id: 600, uuid: P.alice, title: "Alice", name: "alice" }],
              children: [{ id: 25, uuid: R.grandchild, title: "grandchild", parent: 23 }],
            },
          ],
        };
      }

      const EXPECTED_ROOT = [
        'Value of the "Location" property:',
        `- Room 4 ((${P.roomValue}))`,
        `  - child of value block ((${R.child}))`,
        "    · Attendee: [[Alice]]",
        `    - grandchild ((${R.grandchild}))`,
      ].join("\n");

      /** Renders what getBlock returns for the value block, as get_block does. */
      async function renderFetched(): Promise<string> {
        const fetched = await ops.getBlock(P.roomValue, { includeChildren: true });
        return ops.renderBlocks(fetched ? [fetched] : [], { includeUuids: true });
      }

      it("prints it as a block with its uuid and children, naming its property", async () => {
        const { fetchImpl, calls } = stubFetch({
          "logseq.Editor.getBlock": roomValue(LOCATION_SUMMARY),
          "logseq.DB.datascriptQuery": propertyQueries(),
        });
        global.fetch = fetchImpl as typeof fetch;

        expect(await renderFetched()).toBe(EXPECTED_ROOT);
        // getBlock's summary names the property; only the child's attendee
        // needs the usual schema and entity lookups.
        expect(calls.filter((c) => c.method === "logseq.DB.datascriptQuery")).toHaveLength(2);
      });

      it("looks the property up when it arrives as a bare ref", async () => {
        const { fetchImpl } = stubFetch({
          "logseq.Editor.getBlock": roomValue({ id: 901 }),
          "logseq.DB.datascriptQuery": (args: unknown[]) => {
            const query = String(args[0]);
            if (query.includes(":logseq.property/type")) return schemaRows;
            if (query.includes("ground")) return [...entityRows, [LOCATION_SUMMARY]];
            return [];
          },
        });
        global.fetch = fetchImpl as typeof fetch;

        expect(await renderFetched()).toBe(EXPECTED_ROOT);
      });

      it("still prints it when its property cannot be named", async () => {
        const { fetchImpl } = stubFetch({
          "logseq.Editor.getBlock": roomValue({ id: 901 }),
          "logseq.DB.datascriptQuery": propertyQueries(),
        });
        global.fetch = fetchImpl as typeof fetch;

        expect(await renderFetched()).toBe(
          EXPECTED_ROOT.replace('Value of the "Location" property:', "Property value:")
        );
      });

      it("shows a number value's number as its text", async () => {
        const { fetchImpl } = stubFetch({
          "logseq.Editor.getBlock": {
            id: 30,
            uuid: P.email,
            title: "",
            [FROM]: { id: 905, title: "Estimate", ident: ":user.property/estimate-E1" },
            ":logseq.property/value": 3,
          },
        });
        global.fetch = fetchImpl as typeof fetch;

        const fetched = await ops.getBlock(P.email);
        expect(await ops.renderBlocks(fetched ? [fetched] : [], { includeUuids: true })).toBe(
          ['Value of the "Estimate" property:', `- 3 ((${P.email}))`].join("\n")
        );
      });

      it("still splits value blocks below the root", async () => {
        const value = roomValue(LOCATION_SUMMARY);
        const child = value.children[0] as Record<string, unknown>;
        child["children"] = [
          { id: 26, uuid: P.projector, title: "Projector", [FROM]: { id: 901 }, parent: 23 },
        ];
        child[LOCATION] = { id: 26 };
        const { fetchImpl } = stubFetch({
          "logseq.Editor.getBlock": value,
          "logseq.DB.datascriptQuery": propertyQueries(),
        });
        global.fetch = fetchImpl as typeof fetch;

        const text = await renderFetched();

        expect(text).toContain(`  - child of value block ((${R.child}))\n    · Attendee`);
        expect(text).toContain("    · Location: Projector");
        expect(text).not.toContain(P.projector);
      });
    });

    // A property's closed-value choices are value entities on its own page.
    it("lists a property's choices as a property of its page, not as blocks", async () => {
      const { fetchImpl } = stubFetch({
        "logseq.Editor.getPageData": pageData({ id: 1, uuid: "u", title: "Stage" }, [
          { id: 2, uuid: "c1", title: "Draft", [FROM]: { id: 1 }, closedValueProperty: { id: 1 } },
          { id: 3, uuid: "c2", title: "Final", [FROM]: { id: 1 }, closedValueProperty: { id: 1 } },
        ]),
      });
      global.fetch = fetchImpl as typeof fetch;

      expect(await ops.getPageContent("Stage")).toBe(
        ["Properties:", "  Choices: Draft, Final", "", "Blocks:", "(none)"].join("\n")
      );
    });

    it("still renders the page when the lookups fail", async () => {
      const { fetchImpl } = stubFetch({
        "logseq.Editor.getPageData": appPage,
        "logseq.DB.datascriptQuery": () => {
          throw new Error("unreachable");
        },
      });
      // A throwing stub answers 500, as a failed query does.
      global.fetch = (async (url: string, options?: RequestInit) => {
        const body = JSON.parse(options?.body as string) as { method: string };
        if (body.method === "logseq.DB.datascriptQuery") return handlerError("busy");
        return fetchImpl(url, options);
      }) as typeof fetch;

      const text = (await ops.getPageContent("Acme App")) ?? "";

      // Text values need no lookup; the URL stays a property, not a block.
      expect(text).toContain("  codeRepository-AbC12: https://github.com/acme/app");
      expect(text).toContain("  · location-L1: Room 4");
      expect(text).not.toContain("- https://github.com/acme/app");
      // The owner is an entity id nothing could name: no id is shown, but
      // neither is the property silently dropped.
      expect(text).toContain("  owner-Xy9: (could not be loaded)");
    });

    it("gives get_page_with_context title-keyed properties and the same outline", async () => {
      const { fetchImpl } = stubFetch({
        "logseq.Editor.getPageData": appPage,
        "logseq.DB.datascriptQuery": propertyQueries(),
      });
      global.fetch = fetchImpl as typeof fetch;

      const context = await ops.getPageWithContext("Acme App");

      expect(context?.page.properties).toEqual({
        Tags: "[[Project]]",
        Alias: "[[Acme]]",
        codeRepository: "https://github.com/acme/app",
        Owner: "[[Alice]]",
      });
      expect(context?.page.content).toBe(EXPECTED_PAGE.split("Blocks:\n")[1]);
    });

    it("gives get_pages title-keyed properties and value-free content", async () => {
      const { fetchImpl, calls } = stubFetch({
        "logseq.Editor.getPageData": appPage,
        "logseq.DB.datascriptQuery": propertyQueries(),
      });
      global.fetch = fetchImpl as typeof fetch;

      const result = await ops.getPages(["Acme App"]);

      expect(result.pages[0]?.properties).toEqual({
        Tags: "[[Project]]",
        Alias: "[[Acme]]",
        codeRepository: "https://github.com/acme/app",
        Owner: "[[Alice]]",
      });
      expect(result.pages[0]?.content).not.toContain("https://github.com/acme/app");
      // Properties come from the page entity already fetched, not a second call.
      expect(calls.some((c) => c.method === "logseq.Editor.getPageProperties")).toBe(false);
    });

    // A text value block is a full block: Logseq shows child blocks written
    // under it, and getPageBlocksTree nests them under the value block. They
    // carry no created-from-property; they are content.
    describe("child blocks of a text value", () => {
      const V = {
        notesValue: "6a679000-0000-4000-8000-000000000011",
        notesChild: "6a679000-0000-4000-8000-000000000012",
        roomChild: "6a679000-0000-4000-8000-000000000013",
        real: "6a679000-0000-4000-8000-000000000014",
        deep: "6a679000-0000-4000-8000-000000000015",
      };
      const NOTES = ":user.property/notes-N1";

      const withValueChildren = pageData(
        { id: 1, uuid: P.page, name: "acme app", title: "Acme App", [NOTES]: 40 },
        [
          {
            id: 20,
            uuid: P.sync,
            title: "",
            [LOCATION]: { id: 22 },
            children: [
              {
                id: 22,
                uuid: P.roomValue,
                title: "Room 4\n- not a child",
                [FROM]: { id: 901 },
                children: [
                  {
                    id: 23,
                    uuid: V.roomChild,
                    title: "child of value block",
                    [ATTENDEE]: [{ id: 600 }],
                    children: [{ id: 25, uuid: V.deep, title: "grandchild" }],
                  },
                ],
              },
              { id: 24, uuid: V.real, title: "real child" },
            ],
          },
          // The page's own Notes value, with a block under it.
          {
            id: 40,
            uuid: V.notesValue,
            title: "See below",
            [FROM]: { id: 902 },
            children: [{ id: 41, uuid: V.notesChild, title: "page value child" }],
          },
        ]
      );

      function valueChildQueries() {
        return (args: unknown[]) => {
          const query = String(args[0]);
          if (query.includes(":logseq.property/type")) {
            return [...schemaRows, [NOTES, "Notes", "default"]];
          }
          if (query.includes("ground")) return entityRows;
          return [];
        };
      }

      const EXPECTED_OUTLINE = [
        "· Notes: See below",
        `  - page value child ((${V.notesChild}))`,
        `- ((${P.sync}))`,
        "  · Location: Room 4",
        "    | - not a child",
        `    - child of value block ((${V.roomChild}))`,
        "      · Attendee: [[Alice]]",
        `      - grandchild ((${V.deep}))`,
        `  - real child ((${V.real}))`,
      ].join("\n");

      it("prints them under the value's property line, with uuids and properties", async () => {
        const { fetchImpl, calls } = stubFetch({
          "logseq.Editor.getPageData": withValueChildren,
          "logseq.DB.datascriptQuery": valueChildQueries(),
        });
        global.fetch = fetchImpl as typeof fetch;

        const text = await ops.getPageContent("Acme App", { includeUuids: true });

        expect(text).toBe(
          ["Properties:", "  Notes: See below", "", "Blocks:", EXPECTED_OUTLINE].join("\n")
        );
        // Still one schema lookup and one entity lookup for the whole page.
        expect(calls.filter((c) => c.method === "logseq.DB.datascriptQuery")).toHaveLength(2);
      });

      it("keeps them in the content of get_pages and get_page_with_context", async () => {
        const { fetchImpl } = stubFetch({
          "logseq.Editor.getPageData": withValueChildren,
          "logseq.DB.datascriptQuery": valueChildQueries(),
        });
        global.fetch = fetchImpl as typeof fetch;

        const pages = await ops.getPages(["Acme App"]);
        const context = await ops.getPageWithContext("Acme App");

        for (const content of [pages.pages[0]?.content, context?.page.content]) {
          expect(content).toContain("· Notes: See below\n  - page value child");
          expect(content).toContain("  · Location: Room 4\n    | - not a child\n");
          expect(content).toContain("    - child of value block\n      · Attendee: [[Alice]]");
        }
        expect(pages.pages[0]?.properties).toEqual({ Notes: "See below" });
      });

      it("prints them under the block's property line in renderBlocks", async () => {
        const { fetchImpl } = stubFetch({
          "logseq.Editor.getPageData": withValueChildren,
          "logseq.DB.datascriptQuery": valueChildQueries(),
        });
        global.fetch = fetchImpl as typeof fetch;

        const fetched = await ops.getPage("Acme App");

        expect(await ops.renderBlocks(fetched?.blocks.slice(0, 1) ?? [])).toBe(
          [
            "-",
            "  · Location: Room 4",
            "    | - not a child",
            "    - child of value block",
            "      · Attendee: [[Alice]]",
            "      - grandchild",
            "  - real child",
          ].join("\n")
        );
      });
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
    const TWIN_UUID = "6a678ba2-0000-4000-8000-0000000000ff";

    /**
     * Answers the title-holder queries from rows keyed by lowercased name, and
     * the uuid lookup from rows keyed by uuid.
     */
    const holdersQuery =
      (
        byName: Record<string, Array<[Record<string, unknown>]>>,
        byUuid: Record<string, Array<[Record<string, unknown>]>> = {}
      ) =>
      (args: unknown[]) => {
        const q = String(args[0]);
        if (!q.includes("pull ?p")) return json([]);
        const uuid = Object.keys(byUuid).find((u) => q.includes(`#uuid "${u}"`));
        if (uuid) return json(byUuid[uuid]);
        const name = Object.keys(byName).find((n) => q.includes(`:block/name "${n}"`));
        return json(name ? byName[name] : []);
      };

    /** Routes for a rename that Logseq carries out, recording its arguments. */
    const renaming = (
      byName: Record<string, Array<[Record<string, unknown>]>>,
      extra: Record<string, (args: unknown[]) => Response> = {},
      byUuid: Record<string, Array<[Record<string, unknown>]>> = {}
    ) => {
      const renamed: unknown[][] = [];
      const readBack: unknown[] = [];
      const { fetchImpl, calls } = routeFetch({
        "logseq.Editor.checkCurrentIsDbGraph": () => json(true),
        "logseq.DB.datascriptQuery": (args) => holdersQuery(byName, byUuid)(args),
        "logseq.Editor.renamePage": (args) => {
          renamed.push(args);
          return json(null);
        },
        "logseq.Editor.getPage": (args) => {
          readBack.push(args[0]);
          return json({ id: 1, uuid: args[0], name: "new title", title: "New Title" });
        },
        ...extra,
      });
      global.fetch = fetchImpl as typeof fetch;
      return { renamed, readBack, calls };
    };

    it("passes the page uuid, not the title, and verifies by reading it back", async () => {
      const { renamed, readBack } = renaming({
        "old title": [holderRow(mockPage.uuid, "Old Title")],
      });

      const page = await ops.renamePage("Old Title", "New Title");

      // Logseq 2.x rejects a title here with "Invalid page uuid".
      expect(renamed).toEqual([[mockPage.uuid, "New Title"]]);
      expect(readBack).toEqual([mockPage.uuid]);
      expect(page).toMatchObject({
        uuid: mockPage.uuid,
        title: "New Title",
        kind: "page",
        previousTitle: "Old Title",
      });
    });

    it.each([
      ["tag", "Tag"],
      ["property", "Property"],
    ] as const)("renames a %s the same way", async (kind, cls) => {
      const { renamed } = renaming({
        "old title": [holderRow(mockPage.uuid, "Old Title", { kind: cls })],
      });

      const page = await ops.renamePage("Old Title", "New Title");

      expect(renamed).toEqual([[mockPage.uuid, "New Title"]]);
      expect(page.kind).toBe(kind);
    });

    it("accepts a uuid as the old name", async () => {
      const { renamed } = renaming(
        {},
        {},
        { [mockPage.uuid]: [holderRow(mockPage.uuid, "Old Title", { kind: "Tag" })] }
      );

      const page = await ops.renamePage(mockPage.uuid, "New Title");

      expect(renamed).toEqual([[mockPage.uuid, "New Title"]]);
      expect(page).toMatchObject({ kind: "tag", previousTitle: "Old Title" });
    });

    it("refuses a uuid that names a recycled entity", async () => {
      const { renamed } = renaming(
        {},
        {},
        { [mockPage.uuid]: [holderRow(mockPage.uuid, "Old Title", { deletedAt: 1234 })] }
      );

      await expect(ops.renamePage(mockPage.uuid, "New Title")).rejects.toThrow("recycle bin");
      expect(renamed).toEqual([]);
    });

    it("throws not-found for a uuid that names no page entity", async () => {
      renaming({});

      await expect(ops.renamePage(mockPage.uuid, "New Title")).rejects.toThrow("not found");
    });

    it("refuses a title shared by several live entities, naming each", async () => {
      const { renamed } = renaming({
        "old title": [
          holderRow(mockPage.uuid, "Old Title"),
          holderRow(TWIN_UUID, "Old Title", { kind: "Tag" }),
        ],
      });

      const error = await ops.renamePage("Old Title", "New Title").catch((e: Error) => e);

      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toContain("share this title");
      expect((error as Error).message).toContain(`page "Old Title" (uuid ${mockPage.uuid})`);
      expect((error as Error).message).toContain(`tag "Old Title" (uuid ${TWIN_UUID})`);
      expect(renamed).toEqual([]);
    });

    it("refuses to rename a built-in", async () => {
      const { renamed } = renaming({
        status: [holderRow(mockPage.uuid, "Status", { kind: "Property", builtIn: true })],
      });

      await expect(ops.renamePage("Status", "State")).rejects.toThrow("built into Logseq");
      expect(renamed).toEqual([]);
    });

    it("throws not-found when no live page has the old title", async () => {
      renaming({ "old title": [holderRow(mockPage.uuid, "Old Title", { deletedAt: 1234 })] });

      await expect(ops.renamePage("Old Title", "New Title")).rejects.toThrow("not found");
    });

    it("renames the live page when a recycled page shares the old title", async () => {
      // Passing the uuid means Logseq never resolves the title, so the
      // recycled twin can no longer be renamed by mistake.
      const { renamed } = renaming({
        "old title": [
          holderRow(TWIN_UUID, "Old Title", { deletedAt: 1234 }),
          holderRow(mockPage.uuid, "Old Title"),
        ],
      });

      await ops.renamePage("Old Title", "New Title");

      expect(renamed).toEqual([[mockPage.uuid, "New Title"]]);
    });

    it("refuses when the new title is held live, by any kind", async () => {
      const { renamed } = renaming({
        "old title": [holderRow(mockPage.uuid, "Old Title")],
        "new title": [holderRow(TWIN_UUID, "New Title", { kind: "Tag" })],
      });

      await expect(ops.renamePage("Old Title", "New Title")).rejects.toThrow(
        "a tag with that title already exists"
      );
      expect(renamed).toEqual([]);
    });

    it("refuses when the new title is held by a recycled entity", async () => {
      const { renamed } = renaming({
        "old title": [holderRow(mockPage.uuid, "Old Title")],
        "new title": [holderRow(TWIN_UUID, "New Title", { deletedAt: 1234 })],
      });

      await expect(ops.renamePage("Old Title", "New Title")).rejects.toThrow("recycle bin");
      expect(renamed).toEqual([]);
    });

    it("allows a case-only rename without a clash check", async () => {
      const { renamed } = renaming(
        {
          "old title": [holderRow(mockPage.uuid, "Old Title")],
        },
        {
          "logseq.Editor.getPage": (args) =>
            json({ id: 1, uuid: args[0], name: "old title", title: "OLD Title" }),
        }
      );

      const page = await ops.renamePage("Old Title", "OLD Title");

      expect(renamed).toEqual([[mockPage.uuid, "OLD Title"]]);
      expect(page.title).toBe("OLD Title");
    });

    it("reports a rename Logseq quietly dropped", async () => {
      renaming(
        { "old title": [holderRow(mockPage.uuid, "Old Title")] },
        {
          "logseq.Editor.getPage": () =>
            json({ id: 1, uuid: mockPage.uuid, name: "old title", title: "Old Title" }),
        }
      );

      await expect(ops.renamePage("Old Title", "New Title")).rejects.toThrow("did not take");
    });

    it("drops cached property titles so a renamed property resolves by its new title", async () => {
      let propertyTitle = "Old Title";
      renaming(
        { "old title": [holderRow(mockPage.uuid, "Old Title", { kind: "Property" })] },
        {
          "logseq.DB.datascriptQuery": (args) => {
            const q = String(args[0]);
            if (q.includes(":logseq.class/Property]")) {
              return json([[":user.property/old-title-x1", propertyTitle]]);
            }
            return holdersQuery({
              "old title": [holderRow(mockPage.uuid, "Old Title", { kind: "Property" })],
            })(args);
          },
          "logseq.Editor.renamePage": () => {
            propertyTitle = "New Title";
            return json(null);
          },
        }
      );

      expect(await ops.resolvePropertyIdent("Old Title")).toBe(":user.property/old-title-x1");
      await ops.renamePage("Old Title", "New Title");

      expect(await ops.resolvePropertyIdent("New Title")).toBe(":user.property/old-title-x1");
      expect(await ops.resolvePropertyIdent("Old Title")).toBeUndefined();
    });

    it("drops the cached [[Old Title]] lookup so it no longer links to the renamed page", async () => {
      const OLD_PAGE = { id: 1, uuid: mockPage.uuid, name: "old title", title: "Old Title" };
      const titleLookups: unknown[] = [];
      renaming(
        { "old title": [holderRow(mockPage.uuid, "Old Title")] },
        {
          "logseq.Editor.getPage": (args) => {
            if (args[0] === "Old Title") {
              titleLookups.push(args[0]);
              return json(OLD_PAGE);
            }
            return json({ id: 1, uuid: args[0], name: "new title", title: "New Title" });
          },
          "logseq.Editor.appendBlockInPage": (args) =>
            json({ id: 9, uuid: ANCHOR_UUID, title: String(args[1]) }),
        }
      );

      await ops.createBlock({ pageName: "Journal", content: "See [[Old Title]]" });
      await ops.renamePage("Old Title", "New Title");
      await ops.createBlock({ pageName: "Journal", content: "See [[Old Title]]" });

      // Without the invalidation the second write reuses the cached uuid and
      // never looks the title up again.
      expect(titleLookups).toHaveLength(2);
    });

    // The cache is keyed by the ref text written: a namespace page is linked
    // as [[Projects/Alpha]] but titled "Alpha", so clearing by title missed it.
    it("drops a lookup cached under a namespace path, not just the title", async () => {
      const titleLookups: unknown[] = [];
      renaming(
        { alpha: [holderRow(mockPage.uuid, "Alpha")] },
        {
          "logseq.Editor.getPage": (args) => {
            if (args[0] === "Projects/Alpha") {
              titleLookups.push(args[0]);
              return json({ id: 1, uuid: mockPage.uuid, name: "alpha", title: "Alpha" });
            }
            return json({ id: 1, uuid: args[0], name: "new title", title: "New Title" });
          },
          "logseq.Editor.appendBlockInPage": (args) =>
            json({ id: 9, uuid: ANCHOR_UUID, title: String(args[1]) }),
        }
      );

      await ops.createBlock({ pageName: "Journal", content: "See [[Projects/Alpha]]" });
      await ops.renamePage("Alpha", "New Title");
      await ops.createBlock({ pageName: "Journal", content: "See [[Projects/Alpha]]" });

      expect(titleLookups).toHaveLength(2);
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

  /**
   * One page and the graph state restore_page and delete_page care about: its
   * deleted-at stamp, whether it is parented to the hidden Recycle page, and
   * whether it exists at all. The API calls change that state the way Logseq
   * 2.0.4 does.
   */
  function recycleGraph(
    initial: {
      kind?: "Page" | "Tag" | "Property" | "Journal";
      deletedAt?: number;
      underRecycle?: boolean;
      builtIn?: boolean;
      liveTwin?: boolean;
      /** Titles of the nodes carrying the page, when it is a tag */
      tagged?: string[];
      /** What deletePage does: recycle (pages), erase (tags), or nothing */
      onDelete?: "recycle" | "erase" | "nothing";
      /** What restorePage does: Logseq's full restore, or nothing */
      onRestore?: "restore" | "nothing";
    } = {}
  ) {
    const uuid = "6a678ba2-0000-4000-8000-0000000000ee";
    const twin = "6a678ba2-0000-4000-8000-0000000000dd";
    const page = {
      exists: true,
      deletedAt: initial.deletedAt,
      underRecycle: initial.underRecycle ?? initial.deletedAt !== undefined,
    };
    const calls: Array<{ method: string; args: unknown[] }> = [];
    const row = () =>
      holderRow(uuid, "Test Page", {
        ...(page.deletedAt !== undefined ? { deletedAt: page.deletedAt } : {}),
        ...(initial.builtIn ? { builtIn: true } : {}),
        kind: initial.kind === "Journal" || !initial.kind ? "Page" : initial.kind,
      });

    const fetchImpl = async (_url: string, options?: RequestInit): Promise<Response> => {
      const body = JSON.parse(options?.body as string) as { method: string; args: unknown[] };
      calls.push(body);
      const refused = refusedQueryResponse(body.method, body.args);
      if (refused) return refused;

      switch (body.method) {
        case "logseq.Editor.checkCurrentIsDbGraph":
          return json(true);
        case "logseq.DB.datascriptQuery": {
          const q = String(body.args[0]);
          if (!page.exists) return json([]);
          if (q.includes("{:block/parent")) {
            return json([
              [
                {
                  title: "Test Page",
                  ...(page.deletedAt !== undefined
                    ? { ":logseq.property/deleted-at": page.deletedAt }
                    : {}),
                  ...(page.underRecycle
                    ? { parent: { name: "recycle", ":logseq.property/built-in?": true } }
                    : {}),
                },
              ],
            ]);
          }
          if (q.includes("[?n :block/tags ?t]")) {
            return json(
              (initial.tagged ?? []).map((title, i) => [
                500 + i,
                `6a678ba2-0000-4000-8000-0000000005${String(i).padStart(2, "0")}`,
                title,
              ])
            );
          }
          if (q.includes(':block/name "test page"')) {
            return json(initial.liveTwin ? [row(), holderRow(twin, "Test Page")] : [row()]);
          }
          if (q.includes(`#uuid "${uuid}"`)) {
            const holder = row();
            if (initial.kind === "Journal") {
              holder[0]["tags"] = [{ ident: ":logseq.class/Journal" }];
            }
            return json([holder]);
          }
          return json([]);
        }
        case "logseq.Editor.deletePage": {
          const effect = initial.onDelete ?? (page.underRecycle ? "nothing" : "recycle");
          if (effect === "recycle")
            Object.assign(page, { deletedAt: 1765238400000, underRecycle: true });
          if (effect === "erase") page.exists = false;
          return json(null);
        }
        case "logseq.Editor.restorePage": {
          if ((initial.onRestore ?? "restore") === "restore") {
            Object.assign(page, { deletedAt: undefined, underRecycle: false });
          }
          return json(true);
        }
        case "logseq.Editor.removeBlockProperty":
          // What the old restore did: the stamp goes, the Recycle parent stays.
          page.deletedAt = undefined;
          return json(null);
        default:
          return json(null);
      }
    };

    return { fetchImpl, calls, page, uuid };
  }

  const writes = (calls: Array<{ method: string }>) =>
    calls
      .map((c) => c.method)
      .filter(
        (m) => m !== "logseq.DB.datascriptQuery" && m !== "logseq.Editor.checkCurrentIsDbGraph"
      );

  describe("restorePage", () => {
    it("restores through Logseq's restorePage and reads both halves back", async () => {
      const graph = recycleGraph({ deletedAt: 1690000000000 });
      global.fetch = graph.fetchImpl as typeof fetch;

      const result = await ops.restorePage("Test Page");

      expect(result).toEqual({ name: "Test Page", uuid: graph.uuid });
      expect(writes(graph.calls)).toEqual(["logseq.Editor.restorePage"]);
      expect(graph.calls.find((c) => c.method === "logseq.Editor.restorePage")?.args).toEqual([
        graph.uuid,
      ]);
      expect(graph.page).toMatchObject({ deletedAt: undefined, underRecycle: false });
    });

    // The state the old restore (removing deleted-at by hand) left behind.
    it("repairs a page left parented to the Recycle page", async () => {
      const graph = recycleGraph({ underRecycle: true });
      global.fetch = graph.fetchImpl as typeof fetch;

      await ops.restorePage("Test Page");

      expect(writes(graph.calls)).toEqual(["logseq.Editor.restorePage"]);
      expect(graph.page.underRecycle).toBe(false);
    });

    it("refuses a page that is not in the recycle bin", async () => {
      const graph = recycleGraph({});
      global.fetch = graph.fetchImpl as typeof fetch;

      await expect(ops.restorePage(graph.uuid)).rejects.toThrow("not in the recycle bin");
      expect(writes(graph.calls)).toEqual([]);
    });

    it("throws not-found when nothing recycled has the title", async () => {
      const graph = recycleGraph({});
      global.fetch = graph.fetchImpl as typeof fetch;

      await expect(ops.restorePage("Test Page")).rejects.toThrow("not found");
    });

    it("refuses when a live page holds the same title", async () => {
      const graph = recycleGraph({ deletedAt: 1690000000000, liveTwin: true });
      global.fetch = graph.fetchImpl as typeof fetch;

      await expect(ops.restorePage("Test Page")).rejects.toThrow("duplicate");
      expect(writes(graph.calls)).toEqual([]);
    });

    it("reports a restore Logseq quietly discarded", async () => {
      const graph = recycleGraph({ deletedAt: 1690000000000, onRestore: "nothing" });
      global.fetch = graph.fetchImpl as typeof fetch;

      await expect(ops.restorePage("Test Page")).rejects.toThrow("still in the recycle bin");
    });
  });

  describe("deletePage", () => {
    it("deletes by uuid and reports the page recycled", async () => {
      const graph = recycleGraph({});
      global.fetch = graph.fetchImpl as typeof fetch;

      const result = await ops.deletePage("Test Page");

      expect(result).toEqual({
        name: "Test Page",
        uuid: graph.uuid,
        kind: "page",
        outcome: "recycled",
      });
      expect(graph.calls.find((c) => c.method === "logseq.Editor.deletePage")?.args).toEqual([
        graph.uuid,
      ]);
    });

    it("reports a tag Logseq erased instead of recycling", async () => {
      const graph = recycleGraph({ kind: "Tag", onDelete: "erase" });
      global.fetch = graph.fetchImpl as typeof fetch;

      const result = await ops.deletePage("Test Page");
      expect(result).toMatchObject({ kind: "tag", outcome: "erased" });
      expect(result.untaggedNodes).toBeUndefined();
    });

    // deletePage hard-retracts a property with every value, skipping what
    // delete_property checks first.
    it("refuses a property before any write, pointing at delete_property", async () => {
      const graph = recycleGraph({ kind: "Property", onDelete: "erase" });
      global.fetch = graph.fetchImpl as typeof fetch;

      await expect(ops.deletePage("Test Page")).rejects.toThrow(/use delete_property/);
      expect(writes(graph.calls)).toEqual([]);
    });

    // Logseq erases a deleted tag and every tagging with it.
    it("refuses a tag that nodes still carry, naming them, unless forced", async () => {
      const refused = recycleGraph({ kind: "Tag", onDelete: "erase", tagged: ["Alice", "Bob"] });
      global.fetch = refused.fetchImpl as typeof fetch;

      const error = (await ops.deletePage("Test Page").catch((e: unknown) => e)) as Error;
      expect(error).toBeInstanceOf(LogseqValidationError);
      expect(error.message).toContain('2 node(s) still carry it (e.g. "Alice", "Bob")');
      expect(error.message).toMatch(/remove_tags, or pass force: true/);
      expect(writes(refused.calls)).toEqual([]);

      const forced = recycleGraph({ kind: "Tag", onDelete: "erase", tagged: ["Alice", "Bob"] });
      global.fetch = forced.fetchImpl as typeof fetch;

      expect(await ops.deletePage("Test Page", { force: true })).toMatchObject({
        kind: "tag",
        outcome: "erased",
        untaggedNodes: 2,
      });
      expect(writes(forced.calls)).toEqual(["logseq.Editor.deletePage"]);
    });

    it("does not count tagged nodes for an ordinary page", async () => {
      const graph = recycleGraph({});
      global.fetch = graph.fetchImpl as typeof fetch;

      await ops.deletePage("Test Page");
      const queries = graph.calls
        .filter((c) => c.method === "logseq.DB.datascriptQuery")
        .map((c) => String(c.args[0]));
      expect(queries.some((q) => q.includes(":block/tags ?t"))).toBe(false);
    });

    // The live failure: after the old restore, delete_page said "Deleted" and
    // nothing happened.
    it("reports a delete Logseq quietly skipped, naming the Recycle parent", async () => {
      const graph = recycleGraph({ underRecycle: true });
      global.fetch = graph.fetchImpl as typeof fetch;

      const error = (await ops.deletePage("Test Page").catch((e: unknown) => e)) as Error;

      expect(error).toBeInstanceOf(LogseqApiError);
      expect(error.message).toMatch(/still live/);
      expect(error.message).toMatch(/restore_page/);
    });

    it("explains a journal page Logseq would not delete", async () => {
      const graph = recycleGraph({ kind: "Journal", onDelete: "nothing" });
      global.fetch = graph.fetchImpl as typeof fetch;

      await expect(ops.deletePage(graph.uuid)).rejects.toThrow(/today's journal/);
    });

    it("refuses built-in and recycled pages before any write", async () => {
      const builtIn = recycleGraph({ builtIn: true });
      global.fetch = builtIn.fetchImpl as typeof fetch;
      await expect(ops.deletePage("Test Page")).rejects.toThrow(/built into Logseq/);
      expect(writes(builtIn.calls)).toEqual([]);

      const recycled = recycleGraph({ deletedAt: 1690000000000 });
      global.fetch = recycled.fetchImpl as typeof fetch;
      await expect(ops.deletePage(recycled.uuid)).rejects.toThrow(/purge_page/);
      expect(writes(recycled.calls)).toEqual([]);
    });

    it("refuses a title several live entities share", async () => {
      const graph = recycleGraph({ liveTwin: true });
      global.fetch = graph.fetchImpl as typeof fetch;

      await expect(ops.deletePage("Test Page")).rejects.toThrow(/share this title/);
      expect(writes(graph.calls)).toEqual([]);
    });

    it("throws not-found for a page that does not exist", async () => {
      const graph = recycleGraph({});
      graph.page.exists = false;
      global.fetch = graph.fetchImpl as typeof fetch;

      await expect(ops.deletePage("Test Page")).rejects.toThrow("not found");
    });

    it("restores and deletes again round trip", async () => {
      const graph = recycleGraph({});
      global.fetch = graph.fetchImpl as typeof fetch;

      await ops.deletePage("Test Page");
      await ops.restorePage("Test Page");
      expect(await ops.deletePage("Test Page")).toMatchObject({ outcome: "recycled" });
    });
  });

  describe("purgePage", () => {
    const RECYCLED_UUID = "6a678ba2-0000-4000-8000-0000000000ee";
    const LIVE_UUID = "6a678ba2-0000-4000-8000-0000000000dd";
    const DELETED_AT = Date.UTC(2026, 6, 1);

    type HolderRows = Record<string, Array<[Record<string, unknown>]>>;

    /**
     * Routes for a purge: title-holder lookups answered from rows keyed by
     * lowercased name or by uuid, nested-page lookups from rows keyed by
     * parent uuid, parent lookups from rows keyed by child uuid, and the
     * post-purge existence check answered by whether the purge has run
     * (unless the entity is meant to survive it).
     */
    const purging = (
      opts: {
        byName?: HolderRows;
        byUuid?: HolderRows;
        nested?: HolderRows;
        parents?: HolderRows;
        survives?: boolean;
        purgeReply?: () => Response;
        extra?: Record<string, (args: unknown[]) => Response>;
      } = {}
    ) => {
      const purged: unknown[][] = [];
      const queries: string[] = [];
      let erased = false;
      const { fetchImpl, calls } = routeFetch({
        "logseq.Editor.checkCurrentIsDbGraph": () => json(true),
        "logseq.DB.datascriptQuery": (args) => {
          const q = String(args[0]);
          queries.push(q);
          if (q.includes("pull ?c")) {
            const nested = opts.nested ?? {};
            return json(
              Object.keys(nested)
                .filter((u) => q.includes(`#uuid "${u}"`))
                .flatMap((u) => nested[u] ?? [])
            );
          }
          if (q.includes("pull ?p") && q.includes("[?c :block/parent ?p]")) {
            const parents = opts.parents ?? {};
            const child = Object.keys(parents).find((u) => q.includes(`#uuid "${u}"`));
            return json(child ? parents[child] : []);
          }
          if (q.includes("pull ?p")) {
            const byUuid = opts.byUuid ?? {};
            const byName = opts.byName ?? {};
            const uuid = Object.keys(byUuid).find((u) => q.includes(`#uuid "${u}"`));
            if (uuid) return json(byUuid[uuid]);
            const name = Object.keys(byName).find((n) => q.includes(`:block/name "${n}"`));
            return json(name ? byName[name] : []);
          }
          if (q.includes("[?e :block/uuid #uuid")) {
            return json(erased && !opts.survives ? [] : [[42]]);
          }
          return json([]);
        },
        "logseq.Editor.deleteRecycledPagePermanently": (args) => {
          purged.push(args);
          erased = true;
          return opts.purgeReply ? opts.purgeReply() : json(true);
        },
        ...opts.extra,
      });
      global.fetch = fetchImpl as typeof fetch;
      return { purged, calls, queries };
    };

    it("erases the recycled page by uuid and verifies it is gone", async () => {
      const { purged, calls } = purging({
        byName: { "old notes": [holderRow(RECYCLED_UUID, "Old Notes", { deletedAt: DELETED_AT })] },
      });

      const result = await ops.purgePage("Old Notes");

      // The uuid, never the title: a title lookup could land on a live page.
      expect(purged).toEqual([[RECYCLED_UUID]]);
      expect(calls.at(-1)).toBe("logseq.DB.datascriptQuery");
      expect(result).toEqual({
        name: "Old Notes",
        uuid: RECYCLED_UUID,
        kind: "page",
        deletedAt: "2026-07-01",
        nestedPages: [],
      });
    });

    it("targets the recycled entity when a live one shares the title", async () => {
      const { purged } = purging({
        byName: {
          "old notes": [
            holderRow(LIVE_UUID, "Old Notes", { kind: "Tag" }),
            holderRow(RECYCLED_UUID, "Old Notes", { deletedAt: DELETED_AT }),
          ],
        },
      });

      await ops.purgePage("Old Notes");

      expect(purged).toEqual([[RECYCLED_UUID]]);
    });

    it("accepts a uuid, and erases tags and properties too", async () => {
      const { purged } = purging({
        byUuid: {
          [RECYCLED_UUID]: [
            holderRow(RECYCLED_UUID, "Book", { deletedAt: DELETED_AT, kind: "Tag" }),
          ],
        },
      });

      const result = await ops.purgePage(RECYCLED_UUID);

      expect(purged).toEqual([[RECYCLED_UUID]]);
      expect(result).toMatchObject({ name: "Book", kind: "tag" });
    });

    it.each([
      ["title", "Old Notes"],
      ["uuid", LIVE_UUID],
    ])("refuses a live page named by %s without touching it", async (_by, pageName) => {
      const { purged } = purging({
        byName: { "old notes": [holderRow(LIVE_UUID, "Old Notes")] },
        byUuid: { [LIVE_UUID]: [holderRow(LIVE_UUID, "Old Notes")] },
      });

      await expect(ops.purgePage(pageName)).rejects.toThrow(
        "not in the recycle bin. Purging only erases what has already been deleted - " +
          "delete it first"
      );
      expect(purged).toEqual([]);
    });

    it.each([
      ["title", "Old Notes"],
      ["uuid", RECYCLED_UUID],
    ])("throws not-found when no page has the %s", async (_by, pageName) => {
      const { purged } = purging();

      await expect(ops.purgePage(pageName)).rejects.toThrow("not found");
      expect(purged).toEqual([]);
    });

    it("refuses a title shared by several recycled entities, naming each", async () => {
      const { purged } = purging({
        byName: {
          "old notes": [
            holderRow(RECYCLED_UUID, "Old Notes", { deletedAt: DELETED_AT }),
            holderRow(LIVE_UUID, "Old Notes", { deletedAt: DELETED_AT, kind: "Property" }),
          ],
        },
      });

      const error = await ops.purgePage("Old Notes").catch((e: Error) => e);

      expect((error as Error).message).toContain("share this title");
      expect((error as Error).message).toContain(`page "Old Notes" (uuid ${RECYCLED_UUID})`);
      expect((error as Error).message).toContain(`property "Old Notes" (uuid ${LIVE_UUID})`);
      expect(purged).toEqual([]);
    });

    it("reports a purge Logseq acknowledged but did not carry out", async () => {
      purging({
        byName: { "old notes": [holderRow(RECYCLED_UUID, "Old Notes", { deletedAt: DELETED_AT })] },
        survives: true,
      });

      await expect(ops.purgePage("Old Notes")).rejects.toThrow("still in the graph");
    });

    it("reports a purge Logseq declined because it found nothing recycled", async () => {
      purging({
        byName: { "old notes": [holderRow(RECYCLED_UUID, "Old Notes", { deletedAt: DELETED_AT })] },
        survives: true,
        purgeReply: () => json(null),
      });

      await expect(ops.purgePage("Old Notes")).rejects.toThrow(
        "did not find it in the recycle bin"
      );
    });

    describe("pages nested under the recycled page", () => {
      const CHILD_UUID = "6a678ba2-0000-4000-8000-0000000000c1";
      const SIBLING_UUID = "6a678ba2-0000-4000-8000-0000000000c2";
      const GRANDCHILD_UUID = "6a678ba2-0000-4000-8000-0000000000c3";

      // "Projects" is in the bin; "Alpha" and the tag "Beta" sit under it, and
      // "Gamma" under "Alpha". None of them carries a deleted-at stamp.
      const tree = () => ({
        byName: {
          projects: [holderRow(RECYCLED_UUID, "Projects", { deletedAt: DELETED_AT })],
        },
        nested: {
          [RECYCLED_UUID]: [
            holderRow(CHILD_UUID, "Alpha"),
            holderRow(SIBLING_UUID, "Beta", { kind: "Tag" }),
          ],
          [CHILD_UUID]: [holderRow(GRANDCHILD_UUID, "Gamma")],
        },
      });

      it("refuses by default, naming every nested page at any depth", async () => {
        const { purged } = purging(tree());

        const error = (await ops.purgePage("Projects").catch((e: unknown) => e)) as Error;

        expect(error).toBeInstanceOf(LogseqValidationError);
        expect(error.message).toContain("3 page(s) are nested under it");
        expect(error.message).toContain(`page "Alpha" (uuid ${CHILD_UUID})`);
        expect(error.message).toContain(`tag "Beta" (uuid ${SIBLING_UUID})`);
        expect(error.message).toContain(`page "Gamma" (uuid ${GRANDCHILD_UUID})`);
        expect(error.message).toContain("includeNestedPages: true");
        // Nothing is erased before the caller has seen the list.
        expect(purged).toEqual([]);
      });

      it("erases them on opt-in and reports them breadth-first", async () => {
        const { purged, queries } = purging(tree());

        const result = await ops.purgePage("Projects", { includeNestedPages: true });

        expect(purged).toEqual([[RECYCLED_UUID]]);
        expect(result.nestedPages).toEqual([
          { name: "Alpha", uuid: CHILD_UUID, kind: "page" },
          { name: "Beta", uuid: SIBLING_UUID, kind: "tag" },
          { name: "Gamma", uuid: GRANDCHILD_UUID, kind: "page" },
        ]);
        // One lookup per level: the second asks about both children at once,
        // and the third finds nothing under "Gamma".
        const nestedLookups = queries.filter((q) => q.includes("pull ?c"));
        expect(nestedLookups).toHaveLength(3);
        expect(nestedLookups[1]).toContain("(or ");
      });

      it("stops on a parent cycle instead of looping", async () => {
        const { purged } = purging({
          byName: {
            projects: [holderRow(RECYCLED_UUID, "Projects", { deletedAt: DELETED_AT })],
          },
          nested: {
            [RECYCLED_UUID]: [holderRow(CHILD_UUID, "Alpha")],
            [CHILD_UUID]: [holderRow(RECYCLED_UUID, "Projects", { deletedAt: DELETED_AT })],
          },
        });

        const result = await ops.purgePage("Projects", { includeNestedPages: true });

        expect(purged).toEqual([[RECYCLED_UUID]]);
        expect(result.nestedPages.map((p) => p.uuid)).toEqual([CHILD_UUID]);
      });

      it("drops the cached [[Title]] lookups of nested pages it erased", async () => {
        const ALPHA = { id: 2, uuid: CHILD_UUID, name: "alpha", title: "Alpha" };
        const titleLookups: unknown[] = [];
        purging({
          ...tree(),
          extra: {
            "logseq.Editor.getPage": (args) => {
              if (args[0] === "Alpha") titleLookups.push(args[0]);
              return json(ALPHA);
            },
            "logseq.Editor.appendBlockInPage": (args) =>
              json({ id: 9, uuid: ANCHOR_UUID, title: String(args[1]) }),
          },
        });

        await ops.createBlock({ pageName: "Journal", content: "See [[Alpha]]" });
        await ops.purgePage("Projects", { includeNestedPages: true });
        await ops.createBlock({ pageName: "Journal", content: "See [[Alpha]]" });

        expect(titleLookups).toHaveLength(2);
      });

      /**
       * Routes `getPage` for ref resolution: the first lookup of a ref text
       * answers the first page, later ones the second (a page recreated under
       * the freed title). Records every lookup and every appended content.
       */
      const refLookups = (pages: Record<string, Array<Record<string, unknown>>>) => {
        const lookups: string[] = [];
        const appended: string[] = [];
        const extra = {
          "logseq.Editor.getPage": (args: unknown[]) => {
            const ref = String(args[0]);
            lookups.push(ref);
            const answers = pages[ref] ?? [];
            const seenBefore = lookups.filter((l) => l === ref).length - 1;
            return json(answers[Math.min(seenBefore, answers.length - 1)] ?? null);
          },
          "logseq.Editor.appendBlockInPage": (args: unknown[]) => {
            appended.push(String(args[1]));
            return json({ id: 9, uuid: ANCHOR_UUID, title: String(args[1]) });
          },
        };
        return { lookups, appended, extra };
      };

      const RECREATED_UUID = "6a678ba2-0000-4000-8000-0000000000f1";
      const OTHER_UUID = "6a678ba2-0000-4000-8000-0000000000f2";

      it("drops a nested page's lookup cached under its namespace path", async () => {
        // "[[Projects/Alpha]]" resolves to the page titled "Alpha", so the
        // cache key is the path, not the title.
        const { lookups, appended, extra } = refLookups({
          "Projects/Alpha": [
            { id: 2, uuid: CHILD_UUID, name: "alpha", title: "Alpha" },
            { id: 3, uuid: RECREATED_UUID, name: "alpha", title: "Alpha" },
          ],
          Other: [{ id: 4, uuid: OTHER_UUID, name: "other", title: "Other" }],
        });
        purging({ ...tree(), extra });

        const content = "See [[Projects/Alpha]] and [[Other]]";
        await ops.createBlock({ pageName: "Journal", content });
        await ops.purgePage("Projects", { includeNestedPages: true });
        await ops.createBlock({ pageName: "Journal", content });

        // The erased page is looked up afresh; the untouched one stays cached.
        expect(lookups).toEqual(["Projects/Alpha", "Other", "Projects/Alpha"]);
        expect(appended).toEqual([
          `See [[${CHILD_UUID}]] and [[${OTHER_UUID}]]`,
          `See [[${RECREATED_UUID}]] and [[${OTHER_UUID}]]`,
        ]);
      });

      it("drops a purged page's lookup cached under a path, not its title", async () => {
        // "Alpha" itself was deleted and sits in the bin; the caller wrote it
        // as "[[Projects/Alpha]]".
        const { lookups, appended, extra } = refLookups({
          "Projects/Alpha": [
            { id: 2, uuid: RECYCLED_UUID, name: "alpha", title: "Alpha" },
            { id: 3, uuid: RECREATED_UUID, name: "alpha", title: "Alpha" },
          ],
        });
        purging({
          byName: { alpha: [holderRow(RECYCLED_UUID, "Alpha", { deletedAt: DELETED_AT })] },
          extra,
        });

        await ops.createBlock({ pageName: "Journal", content: "See [[Projects/Alpha]]" });
        await ops.purgePage("Alpha");
        await ops.createBlock({ pageName: "Journal", content: "See [[Projects/Alpha]]" });

        expect(lookups).toEqual(["Projects/Alpha", "Projects/Alpha"]);
        expect(appended.at(-1)).toBe(`See [[${RECREATED_UUID}]]`);
      });

      it.each([
        ["title", "Gamma"],
        ["uuid", GRANDCHILD_UUID],
      ])(
        "refuses a page nested under a recycled one, named by %s, pointing at the ancestor",
        async (_by, pageName) => {
          // "Gamma" sits under "Alpha", which sits under the recycled "Projects".
          const gamma = holderRow(GRANDCHILD_UUID, "Gamma");
          const { purged } = purging({
            byName: { gamma: [gamma] },
            byUuid: { [GRANDCHILD_UUID]: [gamma] },
            parents: {
              [GRANDCHILD_UUID]: [holderRow(CHILD_UUID, "Alpha")],
              [CHILD_UUID]: [holderRow(RECYCLED_UUID, "Projects", { deletedAt: DELETED_AT })],
            },
          });

          const error = (await ops.purgePage(pageName).catch((e: unknown) => e)) as Error;

          expect(error).toBeInstanceOf(LogseqValidationError);
          expect(error.message).toContain(
            `nested under page "Projects" (uuid ${RECYCLED_UUID}), which is`
          );
          expect(error.message).toContain("includeNestedPages: true");
          expect(error.message).toContain(`restore "Projects"`);
          expect(error.message).not.toContain("delete it first");
          expect(purged).toEqual([]);
        }
      );

      it("stops on a parent cycle when looking for a recycled ancestor", async () => {
        const alpha = holderRow(CHILD_UUID, "Alpha");
        purging({
          byName: { alpha: [alpha] },
          parents: {
            [CHILD_UUID]: [holderRow(SIBLING_UUID, "Beta")],
            [SIBLING_UUID]: [alpha],
          },
        });

        await expect(ops.purgePage("Alpha")).rejects.toThrow("delete it first");
      });
    });

    it("reads the graph back when the purge times out, and says it landed", async () => {
      const { purged } = purging({
        byName: { "old notes": [holderRow(RECYCLED_UUID, "Old Notes", { deletedAt: DELETED_AT })] },
        purgeReply: emptyBody,
      });

      const error = await ops.purgePage("Old Notes").catch((e: Error) => e);

      expect(error).toBeInstanceOf(LogseqIndeterminateWriteError);
      expect((error as Error).message).toContain("gone from the graph");
      // A destructive write is never replayed after a timeout.
      expect(purged).toHaveLength(1);
    });

    /** Routes for a timed-out purge whose existence checks answer in turn. */
    const timedOutPurge = (present: boolean[]) => {
      let existenceChecks = 0;
      const { fetchImpl } = routeFetch({
        "logseq.Editor.checkCurrentIsDbGraph": () => json(true),
        "logseq.DB.datascriptQuery": (args) => {
          const q = String(args[0]);
          if (q.includes("pull ?p")) {
            return json([holderRow(RECYCLED_UUID, "Old Notes", { deletedAt: DELETED_AT })]);
          }
          if (q.includes("[?e :block/uuid #uuid")) {
            return json(present[existenceChecks++] ? [[42]] : []);
          }
          return json([]);
        },
        "logseq.Editor.deleteRecycledPagePermanently": () => emptyBody(),
      });
      global.fetch = fetchImpl as typeof fetch;
      return { checks: () => existenceChecks };
    };

    it("does not call a timed-out purge failed while the page is still there", async () => {
      const { checks } = timedOutPurge([true, true]);

      const gracedOps = new LogseqOperations(
        new LogseqClient({
          baseUrl: "http://localhost:12315",
          retryBaseDelayMs: 0,
          minRequestIntervalMs: 0,
        }),
        { readBackGraceMs: 1 }
      );
      const error = (await gracedOps.purgePage("Old Notes").catch((e: unknown) => e)) as Error;

      expect(error).toBeInstanceOf(LogseqIndeterminateWriteError);
      expect(error.message).toContain("still in the recycle bin for now");
      expect(error.message).toContain("may still be queued");
      // Looked once straight away and once more after the grace period.
      expect(checks()).toBe(2);
    });

    it("catches a timed-out purge that lands during the grace period", async () => {
      const { checks } = timedOutPurge([true, false]);

      const gracedOps = new LogseqOperations(
        new LogseqClient({
          baseUrl: "http://localhost:12315",
          retryBaseDelayMs: 0,
          minRequestIntervalMs: 0,
        }),
        { readBackGraceMs: 1 }
      );
      const error = (await gracedOps.purgePage("Old Notes").catch((e: unknown) => e)) as Error;

      expect(error).toBeInstanceOf(LogseqIndeterminateWriteError);
      expect(error.message).toContain("the purge did land");
      expect(checks()).toBe(2);
    });

    it("drops the cached [[Title]] lookup so a recreated page is linked afresh", async () => {
      const OLD_PAGE = { id: 1, uuid: RECYCLED_UUID, name: "old notes", title: "Old Notes" };
      const titleLookups: unknown[] = [];
      purging({
        byName: { "old notes": [holderRow(RECYCLED_UUID, "Old Notes", { deletedAt: DELETED_AT })] },
        extra: {
          "logseq.Editor.getPage": (args) => {
            if (args[0] === "Old Notes") titleLookups.push(args[0]);
            return json(OLD_PAGE);
          },
          "logseq.Editor.appendBlockInPage": (args) =>
            json({ id: 9, uuid: ANCHOR_UUID, title: String(args[1]) }),
        },
      });

      await ops.createBlock({ pageName: "Journal", content: "See [[Old Notes]]" });
      await ops.purgePage("Old Notes");
      await ops.createBlock({ pageName: "Journal", content: "See [[Old Notes]]" });

      // Without the invalidation the second write reuses the erased uuid.
      expect(titleLookups).toHaveLength(2);
    });

    it("drops cached property titles so a purged property no longer resolves", async () => {
      let erased = false;
      purging({
        byName: {
          "old prop": [
            holderRow(RECYCLED_UUID, "Old Prop", { deletedAt: DELETED_AT, kind: "Property" }),
          ],
        },
        extra: {
          "logseq.DB.datascriptQuery": (args) => {
            const q = String(args[0]);
            if (q.includes(":logseq.class/Property]")) {
              return json(erased ? [] : [[":user.property/old-prop-x1", "Old Prop"]]);
            }
            if (q.includes("pull ?c")) return json([]);
            if (q.includes("pull ?p")) {
              return json([
                holderRow(RECYCLED_UUID, "Old Prop", { deletedAt: DELETED_AT, kind: "Property" }),
              ]);
            }
            return json(erased ? [] : [[42]]);
          },
          "logseq.Editor.deleteRecycledPagePermanently": () => {
            erased = true;
            return json(true);
          },
        },
      });

      expect(await ops.resolvePropertyIdent("Old Prop")).toBe(":user.property/old-prop-x1");
      await ops.purgePage("Old Prop");

      expect(await ops.resolvePropertyIdent("Old Prop")).toBeUndefined();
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
    // Logseq 2.0.4 rebuilds a block's text refs from [[uuid]] only, so a block
    // reference is written the way Logseq's editor writes one.
    const BLOCK_REF = `See ((${TARGET_UUID}))`;
    const NODE_REF = `See [[${TARGET_UUID}]]`;
    const MATROID = { id: 2, uuid: MATROID_UUID, name: "matroid", title: "Matroid" };

    const methodsUsed = (calls: Array<{ method: string }>) => calls.map((c) => c.method);
    const sentText = (calls: Array<{ method: string; args: unknown[] }>, method: string) =>
      calls.filter((c) => c.method === method).map((c) => c.args[1]);

    it.each([
      ["appended to a page", { pageName: "Page" }, "logseq.Editor.appendBlockInPage"],
      ["nested under a parent", { parentBlockUuid: PARENT_UUID }, "logseq.Editor.insertBlock"],
      [
        "inserted as a first child",
        { parentBlockUuid: PARENT_UUID, before: true },
        "logseq.Editor.insertBlock",
      ],
    ])("writes ((uuid)) as [[uuid]] for a block %s", async (_label, destination, insertMethod) => {
      const { fetchImpl, calls } = stubFetch({
        "logseq.DB.datascriptQuery": [],
        [insertMethod]: { id: 7, uuid: INSERTED_UUID, title: NODE_REF },
      });
      global.fetch = fetchImpl as typeof fetch;

      await ops.createBlock({ ...destination, content: BLOCK_REF });

      expect(sentText(calls, insertMethod)).toEqual([NODE_REF]);
      // The insert records the edge itself; a same-text re-save is a no-op in
      // Logseq (save-block-if-changed!) and would add nothing.
      expect(methodsUsed(calls)).not.toContain("logseq.Editor.updateBlock");
    });

    // The live failure: #[[<tag uuid>]] made Logseq mint a tag titled with the
    // uuid and tag the block with it instead.
    it("resolves page references but leaves tags to Logseq by title", async () => {
      const { fetchImpl, calls } = stubFetch({
        "logseq.Editor.getPage": (args: unknown[]) => (args[0] === "Matroid" ? MATROID : null),
        "logseq.Editor.appendBlockInPage": { id: 7, uuid: INSERTED_UUID, title: "x" },
      });
      global.fetch = fetchImpl as typeof fetch;

      await ops.createBlock({
        pageName: "Page",
        content: `mix [[Matroid]] #[[Matroid]] #[[Big Tag]] ((${TARGET_UUID}))`,
      });

      expect(sentText(calls, "logseq.Editor.appendBlockInPage")).toEqual([
        `mix [[${MATROID_UUID}]] #[[Matroid]] #[[Big Tag]] [[${TARGET_UUID}]]`,
      ]);
      const lookups = calls.filter((c) => c.method === "logseq.Editor.getPage");
      expect(lookups.map((c) => c.args[0])).toEqual(["Matroid"]);
      expect(methodsUsed(calls)).not.toContain("logseq.Editor.createPage");
      expect(methodsUsed(calls)).not.toContain("logseq.Editor.updateBlock");
    });

    it("writes block references in every block of a tree", async () => {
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

      expect(methodsUsed(calls)).not.toContain("logseq.Editor.insertBatchBlock");
      expect(sentText(calls, "logseq.Editor.appendBlockInPage")).toEqual([
        `Intro [[${TARGET_UUID}]]`,
      ]);
      expect(sentText(calls, "logseq.Editor.insertBlock")).toEqual([
        "Plain",
        "Plain child",
        `Child [[${TARGET_UUID}]]`,
        `Last [[${TARGET_UUID}]]`,
      ]);
      expect(methodsUsed(calls)).not.toContain("logseq.Editor.updateBlock");
    });

    it("writes block references in a tree nested under an existing block", async () => {
      const { fetchImpl, calls } = stubFetch({
        "logseq.Editor.getBlock": { id: 7, uuid: PARENT_UUID, title: "## Section" },
        "logseq.DB.datascriptQuery": [],
        "logseq.Editor.insertBlock": { id: 8, uuid: INSERTED_UUID, title: NODE_REF },
      });
      global.fetch = fetchImpl as typeof fetch;

      await ops.createBlocks({ parentBlockUuid: PARENT_UUID, blocks: [{ content: BLOCK_REF }] });

      expect(sentText(calls, "logseq.Editor.insertBlock")).toEqual([NODE_REF]);
    });

    it("writes block references in a page's initial content", async () => {
      const { fetchImpl, calls } = stubFetch({
        "logseq.Editor.createPage": { id: 1, uuid: PAGE_UUID, title: "Notes" },
        "logseq.Editor.appendBlockInPage": { id: 7, uuid: INSERTED_UUID, title: NODE_REF },
      });
      global.fetch = fetchImpl as typeof fetch;

      await ops.createPage({ pageName: "Notes", content: BLOCK_REF });

      expect(sentText(calls, "logseq.Editor.appendBlockInPage")).toEqual([NODE_REF]);
      expect(methodsUsed(calls)).not.toContain("logseq.Editor.updateBlock");
    });

    it("writes block references in a prepended block", async () => {
      const { fetchImpl, calls } = stubFetch({
        "logseq.Editor.prependBlockInPage": { id: 7, uuid: INSERTED_UUID, title: NODE_REF },
      });
      global.fetch = fetchImpl as typeof fetch;

      await ops.prependBlock("Page", BLOCK_REF);

      expect(sentText(calls, "logseq.Editor.prependBlockInPage")).toEqual([NODE_REF]);
      expect(methodsUsed(calls)).not.toContain("logseq.Editor.updateBlock");
    });

    // Saved as ((uuid)), an edge the block already had would be retracted by
    // Logseq's ref rebuild, which only sees [[uuid]].
    it("writes block references in update_block's new text", async () => {
      const { fetchImpl, calls } = stubFetch({});
      global.fetch = fetchImpl as typeof fetch;

      await ops.updateBlock({ uuid: INSERTED_UUID, content: `${BLOCK_REF} again` });

      expect(calls.find((c) => c.method === "logseq.Editor.updateBlock")?.args).toEqual([
        INSERTED_UUID,
        `${NODE_REF} again`,
      ]);
    });

    it("reads a reference to a block back as ((uuid))", async () => {
      const { fetchImpl } = stubFetch({
        "logseq.DB.datascriptQuery": [
          [TARGET_UUID, "the referenced block", ""],
          [MATROID_UUID, "Matroid", "matroid"],
        ],
      });
      global.fetch = fetchImpl as typeof fetch;

      const text = await ops.renderBlocks([
        {
          id: 7,
          uuid: INSERTED_UUID,
          title: `${NODE_REF} on [[${MATROID_UUID}]]`,
          parent: { id: 1 },
          page: { id: 1 },
        },
      ]);

      expect(text).toBe(`- ${BLOCK_REF} on [[Matroid]]`);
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

    it("counts property references when counting orphans and empty pages", async () => {
      const { fetchImpl, calls } = stubFetch({
        "logseq.DB.datascriptQuery": (args: unknown[]) => {
          const query = args[0] as string;
          if (query.includes(":logseq.property/type")) return [[MEMBER_OF]];
          if (query.includes("not-join")) {
            return [
              ["Platform Team", TEAM_UUID],
              ["Lonely", LONELY_UUID],
            ];
          }
          if (query.includes("get-else")) {
            // The orphan lookup sees Platform Team (it has content); the empty-page
            // lookup excludes it and sees the empty Roadmap stub instead.
            return query.includes("(not [?child :block/page ?p])")
              ? [[STUB_UUID, "Roadmap", ALICE_UUID, "Alice"]]
              : [[TEAM_UUID, "Platform Team", ALICE_UUID, "Alice"]];
          }
          return [];
        },
      });
      global.fetch = fetchImpl as typeof fetch;

      const stats = await ops.getGraphStats();

      expect(stats.orphanPages).toBe(1);
      expect(stats.missingPages).toBe(1);
      // The ref-typed property list is loaded once and shared by both counts.
      const identQueries = calls.filter(
        (c) =>
          c.method === "logseq.DB.datascriptQuery" &&
          String(c.args[0]).includes(":logseq.property/type")
      );
      expect(identQueries).toHaveLength(1);
    });
  });

  describe("findMissingPages", () => {
    /** Answers the text-link, property-ident and property-reference queries. */
    function missingPagesFetch(tables: {
      links?: unknown[][];
      idents?: unknown[][];
      propertyRefs?: unknown[][];
    }) {
      return stubFetch({
        "logseq.DB.datascriptQuery": (args: unknown[]) => {
          const query = args[0] as string;
          if (query.includes(":logseq.property/type")) return tables.idents ?? [];
          if (query.includes("get-else")) return tables.propertyRefs ?? [];
          if (query.includes("?ref-page-title")) return tables.links ?? [];
          return [];
        },
      });
    }

    it("groups referencing pages and sorts by reference count", async () => {
      const { fetchImpl } = missingPagesFetch({
        links: [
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
      const { fetchImpl } = missingPagesFetch({
        links: [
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

    it("counts pages referencing the stub through a property value", async () => {
      const { fetchImpl } = missingPagesFetch({
        links: [["Roadmap", "Planning"]],
        idents: [[MEMBER_OF]],
        propertyRefs: [
          [STUB_UUID, "Roadmap", ALICE_UUID, "Alice"],
          // Planning links to it in text too; one referencing page, not two.
          [STUB_UUID, "Roadmap", PLANNING_UUID, "Planning"],
          [TEAM_UUID, "Platform Team", ALICE_UUID, "Alice"],
        ],
      });
      global.fetch = fetchImpl as typeof fetch;

      const result = await ops.findMissingPages();

      expect(result.missingPages).toEqual([
        { name: "Roadmap", referenceCount: 2, referencedBy: ["Alice", "Planning"] },
        { name: "Platform Team", referenceCount: 1, referencedBy: ["Alice"] },
      ]);
    });

    it("does not count a page whose property points back at itself", async () => {
      const { fetchImpl } = missingPagesFetch({
        idents: [[MEMBER_OF]],
        propertyRefs: [[STUB_UUID, "Roadmap", STUB_UUID, "Roadmap"]],
      });
      global.fetch = fetchImpl as typeof fetch;

      expect((await ops.findMissingPages()).total).toBe(0);
    });

    it("follows ref-typed properties to empty pages, but not aliases", async () => {
      const { fetchImpl, calls } = missingPagesFetch({ idents: [[MEMBER_OF]] });
      global.fetch = fetchImpl as typeof fetch;

      await ops.findMissingPages();

      const refQuery = String(
        calls.find((c) => String(c.args[0]).includes("get-else"))?.args[0] ?? ""
      );
      expect(refQuery).toContain(`[?holder ${MEMBER_OF} ?p]`);
      expect(refQuery).toContain("[?holder :logseq.property/assignee ?p]");
      expect(refQuery).toContain("[?holder :logseq.property/page-tags ?p]");
      expect(refQuery).toContain("(not [?child :block/page ?p])");
      // An alias page is empty by design; its content lives on the page it names.
      expect(refQuery).not.toContain(":block/alias");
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

    it("does not report a page referenced only through a property value", async () => {
      const { fetchImpl, calls } = stubFetch({
        "logseq.DB.datascriptQuery": (args: unknown[]) => {
          const query = args[0] as string;
          if (query.includes(":logseq.property/type")) return [[MEMBER_OF]];
          if (query.includes("not-join")) {
            return [
              ["Platform Team", TEAM_UUID],
              ["Lonely", LONELY_UUID],
            ];
          }
          if (query.includes("get-else")) {
            return [[TEAM_UUID, "Platform Team", ALICE_UUID, "Alice"]];
          }
          return [];
        },
      });
      global.fetch = fetchImpl as typeof fetch;

      const result = await ops.findOrphanPages();

      expect(result.orphanPages.map((p) => p.name)).toEqual(["Lonely"]);

      const refQuery = String(
        calls.find((c) => String(c.args[0]).includes("get-else"))?.args[0] ?? ""
      );
      expect(refQuery).toContain(`[?holder ${MEMBER_OF} ?p]`);
      expect(refQuery).toContain("[?holder :block/alias ?p]");
      expect(refQuery).toContain("[?holder :logseq.property/page-tags ?p]");
      expect(refQuery).toContain("[?holder :logseq.property/assignee ?p]");
      expect(refQuery).toContain("[?page-class :db/ident :logseq.class/Page]");
    });

    it("still reports a page whose only property reference is to itself", async () => {
      const { fetchImpl } = stubFetch({
        "logseq.DB.datascriptQuery": (args: unknown[]) => {
          const query = args[0] as string;
          if (query.includes(":logseq.property/type")) return [[MEMBER_OF]];
          if (query.includes("not-join")) return [["Lonely", LONELY_UUID]];
          if (query.includes("get-else")) return [[LONELY_UUID, "Lonely", LONELY_UUID, "Lonely"]];
          return [];
        },
      });
      global.fetch = fetchImpl as typeof fetch;

      const result = await ops.findOrphanPages();

      expect(result.orphanPages.map((p) => p.name)).toEqual(["Lonely"]);
    });

    it("follows built-in page refs even when no user property is ref-typed", async () => {
      const { fetchImpl, calls } = stubFetch({
        "logseq.DB.datascriptQuery": (args: unknown[]) => {
          const query = args[0] as string;
          if (query.includes("not-join")) return [["Bob", BOB_UUID]];
          // Robert's alias is Bob.
          if (query.includes("get-else")) return [[BOB_UUID, "Bob", ALICE_UUID, "Robert"]];
          return [];
        },
      });
      global.fetch = fetchImpl as typeof fetch;

      const result = await ops.findOrphanPages();

      expect(result.total).toBe(0);
      expect(calls.some((c) => String(c.args[0]).includes("[?holder :block/alias ?p]"))).toBe(true);
    });
  });

  describe("updatePageProperties", () => {
    const PAGE_UUID = "6a678ba2-0000-4000-8000-0000000000aa";
    const alice = pageData({ id: 1, uuid: PAGE_UUID, title: "Alice" });

    /**
     * Answers the queries updatePageProperties issues for a text property
     * "Team": the title index, the property's schema, and the read-back of the
     * page's value, which `stored` supplies (undefined: no value).
     */
    const teamQueries = (stored: () => string | undefined) => (args: unknown[]) => {
      const query = args[0] as string;
      if (query.includes("[:find ?ident ?title")) return [[":user.property/team", "Team"]];
      if (query.includes("[:find ?ident ?p ?type ?cardinality ?deleted")) {
        return [[":user.property/team", 10, "default", ":db.cardinality/one", false]];
      }
      if (query.includes("[:find ?a-str ?v ?title ?value")) {
        const value = stored();
        return value === undefined ? [] : [[":user.property/team", 500, value, ""]];
      }
      return [];
    };

    it("writes each property through upsertBlockProperty and reads it back by ident", async () => {
      // The read-back goes by ident, not through getPageProperties, so the
      // stub has to reflect the write: "Old" before, "Platform" after.
      let team: string | undefined = "Old";
      const { fetchImpl, calls } = stubFetch({
        "logseq.Editor.getPageData": alice,
        "logseq.Editor.getPageProperties": () => ({ ":user.property/team": team }),
        "logseq.DB.datascriptQuery": teamQueries(() => team),
        "logseq.Editor.upsertBlockProperty": (args: unknown[]) => {
          team = args[2] as string;
          return null;
        },
      });
      global.fetch = fetchImpl as typeof fetch;

      const result = await ops.updatePageProperties({
        pageName: "Alice",
        properties: { Team: "Platform" },
      });

      const set = calls.find((c) => c.method === "logseq.Editor.upsertBlockProperty");
      expect(set?.args).toEqual([PAGE_UUID, "user.property/team", "Platform"]);
      expect(result.changed).toBe(1);
      expect(result.unwritten).toEqual([]);
    });

    // The reply used to echo getPageProperties as is: ident keys, Logseq's
    // bookkeeping and flattened values (a live-test nit).
    it("replies with the page's properties keyed by title, as get_page shows them", async () => {
      const BOB_PAGE = "6a678ba2-0000-4000-8000-0000000000ab";
      let team: string | undefined = "Old";
      const { fetchImpl, calls } = stubFetch({
        "logseq.Editor.getPageData": () =>
          pageData({
            id: 1,
            uuid: PAGE_UUID,
            title: "Alice",
            tags: [{ id: 30 }],
            ":user.property/team": 500,
            ":user.property/lead": 501,
            ":logseq.property/created-by-ref": 700,
          }),
        "logseq.DB.datascriptQuery": (args: unknown[]) => {
          const query = args[0] as string;
          if (query.includes("[:find ?ident ?title ?type")) {
            return [
              [":user.property/team", "Team", "default"],
              [":user.property/lead", "Lead", "node"],
            ];
          }
          if (query.includes("ground")) {
            return [
              [{ id: 500, uuid: "6a678ba2-0000-4000-8000-0000000005aa", title: team }],
              [{ id: 501, uuid: BOB_PAGE, title: "Bob", name: "bob" }],
              [
                {
                  id: 30,
                  uuid: "6a678ba2-0000-4000-8000-0000000003aa",
                  title: "Person",
                  name: "person",
                },
              ],
            ];
          }
          return teamQueries(() => team)(args);
        },
        "logseq.Editor.upsertBlockProperty": (args: unknown[]) => {
          team = args[2] as string;
          return null;
        },
      });
      global.fetch = fetchImpl as typeof fetch;

      const result = await ops.updatePageProperties({
        pageName: "Alice",
        properties: { Team: "Platform" },
      });

      expect(result.properties).toEqual({ Tags: "[[Person]]", Lead: "[[Bob]]", Team: "Platform" });
      expect(calls.some((c) => c.method === "logseq.Editor.getPageProperties")).toBe(false);
    });

    it("reports a property Logseq accepted but did not store", async () => {
      // upsertBlockProperty returns success even when the value is discarded,
      // and the property exists, so nothing else complains. Only the read-back
      // reveals it.
      const { fetchImpl } = stubFetch({
        "logseq.Editor.getPageData": alice,
        "logseq.Editor.getPageProperties": { Team: "Old" },
        "logseq.DB.datascriptQuery": teamQueries(() => "Old"),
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
      let team: string | undefined = "Old";
      const { fetchImpl, calls } = stubFetch({
        "logseq.Editor.getPageData": alice,
        "logseq.Editor.getPageProperties": {},
        "logseq.DB.datascriptQuery": teamQueries(() => team),
        "logseq.Editor.removeBlockProperty": () => {
          team = undefined;
          return null;
        },
      });
      global.fetch = fetchImpl as typeof fetch;

      const result = await ops.updatePageProperties({
        pageName: "Alice",
        properties: { Team: "" },
      });

      const removed = calls.find((c) => c.method === "logseq.Editor.removeBlockProperty");
      expect(removed?.args).toEqual([PAGE_UUID, "user.property/team"]);
      expect(result.changed).toBe(1);
      expect(result.unwritten).toEqual([]);
    });

    it("creates the property in the user namespace when it does not exist yet", async () => {
      // upsertProperty would put it under :plugin.property._test_plugin/, so
      // creation goes through upsertNodes and the property is found by title.
      let created = false;
      const { fetchImpl, calls } = stubFetch({
        "logseq.Editor.getPageData": alice,
        "logseq.Editor.getPageProperties": {},
        "logseq.DB.datascriptQuery": (args: unknown[]) => {
          const query = args[0] as string;
          if (!created) return [];
          if (query.includes("?lower-title")) {
            return [
              [
                901,
                ":user.property/nickname-Zq8x2LmN",
                "Nickname",
                "prop-uuid",
                // Logseq sends an un-namespaced keyword as its bare name.
                "default",
                ":db.cardinality/one",
              ],
            ];
          }
          if (query.includes("[:find ?ident ?title")) {
            return [[":user.property/nickname-Zq8x2LmN", "Nickname"]];
          }
          return [];
        },
        "logseq.Editor.upsertNodes": () => {
          created = true;
          return "Added: {:property 1}.";
        },
      });
      global.fetch = fetchImpl as typeof fetch;

      await ops.updatePageProperties({
        pageName: "Alice",
        properties: { Nickname: "Al" },
      });

      expect(calls.some((c) => c.method === "logseq.Editor.upsertProperty")).toBe(false);
      expect(calls.some((c) => c.method === "logseq.Editor.upsertNodes")).toBe(true);
      const set = calls.find((c) => c.method === "logseq.Editor.upsertBlockProperty");
      expect(set?.args[1]).toBe("user.property/nickname-Zq8x2LmN");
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
            // A referenced block has no :block/name; a query that does not
            // ask for one also returns the block's text as a "page".
            return query.includes("[?linked :block/name _]")
              ? [["Kubernetes"], ["Docker"], ["Kubernetes"]]
              : [["Kubernetes"], ["Docker"], ["Kubernetes"], ["See the rollout notes"]];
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
        new LogseqClient({
          baseUrl: "http://localhost:12315",
          retryBaseDelayMs: 0,
          minRequestIntervalMs: 0,
        }),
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

// Schema edits (feat/mcp-schema) rename and delete tags and properties through
// renameEntity/deleteEntity rather than renamePage/purgePage. Both have to keep
// the [[Title]] lookup cache honest the same way, or a later reference links to
// a renamed entity or to a hard-retracted uuid.
describe("schema entity writes and the [[Title]] lookup cache", () => {
  const PROPERTY_UUID = "6a678ba2-0000-4000-8000-0000000000e1";
  const NEW_PAGE_UUID = "6a678ba2-0000-4000-8000-0000000000e2";
  let ops: LogseqOperations;
  let originalFetch: typeof global.fetch;
  let lookups: string[];
  let appended: string[];

  beforeEach(() => {
    originalFetch = global.fetch;
    lookups = [];
    appended = [];
    global.fetch = routeFetch({
      // The first lookup finds the property page; once it is gone, the
      // title belongs to a page created for the reference.
      "logseq.Editor.getPage": (args) => {
        lookups.push(String(args[0]));
        return json(
          lookups.length === 1
            ? { id: 1, uuid: PROPERTY_UUID, name: "memberof", title: "memberOf" }
            : { id: 2, uuid: NEW_PAGE_UUID, name: "memberof", title: "memberOf" }
        );
      },
      "logseq.Editor.appendBlockInPage": (args) => {
        appended.push(String(args[1]));
        return json({ id: 9, uuid: ANCHOR_UUID, title: String(args[1]) });
      },
    }).fetchImpl as typeof fetch;
    ops = new LogseqOperations(
      new LogseqClient({
        baseUrl: "http://localhost:12315",
        retryBaseDelayMs: 0,
        minRequestIntervalMs: 0,
      }),
      { readBackGraceMs: 0 }
    );
  });

  afterEach(() => {
    global.fetch = originalFetch;
  });

  it.each([
    ["deleteEntity", (o: LogseqOperations) => o.deleteEntity(PROPERTY_UUID)],
    ["renameEntity", (o: LogseqOperations) => o.renameEntity(PROPERTY_UUID, "memberOf (old)")],
  ])("%s drops cached lookups that resolve to the entity", async (_name, write) => {
    await ops.createBlock({ pageName: "Journal", content: "See [[memberOf]]" });
    await write(ops);
    await ops.createBlock({ pageName: "Journal", content: "See [[memberOf]]" });

    expect(lookups).toEqual(["memberOf", "memberOf"]);
    expect(appended).toEqual([`See [[${PROPERTY_UUID}]]`, `See [[${NEW_PAGE_UUID}]]`]);
  });
});
