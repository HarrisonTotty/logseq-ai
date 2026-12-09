import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { LogseqClient, stripSearchHighlights, isReadOnlyMethod } from "../logseq-client.js";
import {
  mockPage,
  mockBlock,
  mockGraph,
  createMockFetch,
  createErrorFetch,
  createHttpErrorFetch,
  createEmptyBodyFetch,
  createFlakyFetch,
  createTimeoutFetch,
  logseqResponse,
} from "./mocks.js";

describe("LogseqClient", () => {
  let client: LogseqClient;
  let originalFetch: typeof global.fetch;

  beforeEach(() => {
    // Zero base delay keeps the retry path exercised without real backoff waits.
    client = new LogseqClient({
      baseUrl: "http://localhost:12315",
      retryBaseDelayMs: 0,
      minRequestIntervalMs: 0,
    });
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

    // Property values travel as attributes on the entity, keyed by ident with
    // the leading colon; block-namespaced attributes lose their namespace, and
    // :block/alias is the one of those that is a user-facing property.
    it("keeps property attributes on the page and its blocks, keyed by ident", async () => {
      const responses = new Map<string, unknown>([
        [
          "logseq.Editor.getPage",
          {
            id: 1,
            uuid: mockPage.uuid,
            name: "test page",
            title: "Test Page",
            tags: [10],
            alias: [{ id: 601, uuid: "a1", title: "TP" }],
            ":user.property/owner-Xy9": 600,
            ":logseq.property/created-by-ref": 700,
          },
        ],
        [
          "logseq.Editor.getPageBlocksTree",
          [
            {
              id: 5,
              uuid: "b1",
              title: "https://github.com/acme/app",
              ":logseq.property/created-from-property": { id: 900 },
            },
            {
              id: 6,
              uuid: "b2",
              title: "Weekly sync",
              ":user.property/attendee-Q1": [{ id: 600 }],
              ":logseq.property/heading": null,
            },
          ],
        ],
      ]);
      global.fetch = createMockFetch(responses) as typeof fetch;

      const result = await client.getPageData("Test Page");

      expect(result.data?.page.properties).toEqual({
        ":block/alias": [{ id: 601, uuid: "a1", title: "TP" }],
        ":user.property/owner-Xy9": 600,
        ":logseq.property/created-by-ref": 700,
      });
      expect(result.data?.blocks[0]?.properties).toEqual({
        ":logseq.property/created-from-property": { id: 900 },
      });
      // Null attributes carry nothing worth keeping.
      expect(result.data?.blocks[1]?.properties).toEqual({
        ":user.property/attendee-Q1": [{ id: 600 }],
      });
    });

    // A closed-value choice says so with :block/closed-value-property, which
    // loses its namespace on the way out like every :block/* attribute.
    it("files a choice's closed-value-property marker under its ident", async () => {
      const responses = new Map<string, unknown>([
        ["logseq.Editor.getPage", { id: 1, uuid: "u", name: "stage", title: "Stage" }],
        [
          "logseq.Editor.getPageBlocksTree",
          [
            {
              id: 2,
              uuid: "c1",
              title: "Draft",
              closedValueProperty: { id: 1 },
              ":logseq.property/created-from-property": { id: 1 },
            },
          ],
        ],
      ]);
      global.fetch = createMockFetch(responses) as typeof fetch;

      const result = await client.getPageData("Stage");

      expect(result.data?.blocks[0]?.properties).toEqual({
        ":block/closed-value-property": { id: 1 },
        ":logseq.property/created-from-property": { id: 1 },
      });
    });

    it("leaves properties unset on an entity without any", async () => {
      const responses = new Map<string, unknown>([
        ["logseq.Editor.getPage", { id: 1, uuid: "u", name: "plain", title: "Plain" }],
        ["logseq.Editor.getPageBlocksTree", [{ id: 5, uuid: "b1", title: "text" }]],
      ]);
      global.fetch = createMockFetch(responses) as typeof fetch;

      const result = await client.getPageData("Plain");

      expect(result.data?.page.properties).toBeUndefined();
      expect(result.data?.blocks[0]?.properties).toBeUndefined();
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

  describe("restorePage", () => {
    it("calls Logseq's own restore with the uuid", async () => {
      let sent: { method?: string; args?: unknown[] } = {};
      global.fetch = (async (_url: string, options?: RequestInit) => {
        sent = JSON.parse(options?.body as string);
        return logseqResponse(true);
      }) as typeof fetch;

      const result = await client.restorePage(mockPage.uuid);

      expect(sent).toEqual({ method: "logseq.Editor.restorePage", args: [mockPage.uuid] });
      expect(result).toEqual({ success: true, data: true });
    });

    it("reports false when Logseq found no page", async () => {
      global.fetch = (async () => logseqResponse(null)) as typeof fetch;

      expect(await client.restorePage(mockPage.uuid)).toEqual({ success: true, data: false });
    });
  });

  describe("deleteRecycledPagePermanently", () => {
    it("sends the uuid and reports that Logseq ran the deletion", async () => {
      let sent: { method?: string; args?: unknown[] } = {};
      global.fetch = (async (_url: string, options?: RequestInit) => {
        sent = JSON.parse(options?.body as string);
        return new Response(JSON.stringify(true), { status: 200 });
      }) as typeof fetch;

      const result = await client.deleteRecycledPagePermanently(mockPage.uuid);

      expect(sent).toEqual({
        method: "logseq.Editor.deleteRecycledPagePermanently",
        args: [mockPage.uuid],
      });
      expect(result).toEqual({ success: true, data: true });
    });

    it("reports false when Logseq found nothing recycled and answered null", async () => {
      const responses = new Map([["logseq.Editor.deleteRecycledPagePermanently", null]]);
      global.fetch = createMockFetch(responses) as typeof fetch;

      expect(await client.deleteRecycledPagePermanently(mockPage.uuid)).toEqual({
        success: true,
        data: false,
      });
    });

    it("never replays a timed-out purge", async () => {
      let attempts = 0;
      global.fetch = (async () => {
        attempts++;
        return new Response("", { status: 200 });
      }) as typeof fetch;

      const result = await client.deleteRecycledPagePermanently(mockPage.uuid);

      expect(result.success).toBe(false);
      expect(result.errorDetails?.indeterminate).toBe(true);
      expect(attempts).toBe(1);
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

    it("moves a block, passing the placement flags through", async () => {
      const sent: unknown[][] = [];
      global.fetch = (async (_url: string, options?: RequestInit) => {
        const body = JSON.parse(options?.body as string) as { method: string; args: unknown[] };
        expect(body.method).toBe("logseq.Editor.moveBlock");
        sent.push(body.args);
        return new Response("null", { status: 200 });
      }) as typeof fetch;

      expect((await client.moveBlock("src", "target", { children: true })).success).toBe(true);
      await client.moveBlock("src", "target");

      // No flags means "next sibling"; it is sent as an empty options object,
      // the same way insertBlock sends its options.
      expect(sent).toEqual([
        ["src", "target", { children: true }],
        ["src", "target", {}],
      ]);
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
        return logseqResponse("Dry run: Added: {:page 1}.");
      }) as typeof fetch;

      await client.upsertNodes([{ operation: "add", entityType: "page", data: { title: "X" } }], {
        dryRun: true,
      });

      expect(capturedArgs[1]).toEqual({ "dry-run": true });
    });

    // The live body, byte for byte: Fastify sends a string result unquoted.
    it("reads the plain-text summary Logseq sends", async () => {
      global.fetch = (async () =>
        new Response("Added: {:property 1}.", {
          status: 200,
          headers: { "Content-Type": "text/plain; charset=utf-8" },
        })) as typeof fetch;

      const result = await client.upsertNodes([
        { operation: "add", entityType: "property", data: { title: "Team" } },
      ]);

      expect(result).toEqual({ success: true, data: "Added: {:property 1}." });
    });
  });

  describe("response bodies", () => {
    it("still fails a body labelled as JSON that does not parse", async () => {
      global.fetch = (async () =>
        new Response("{not json", {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })) as typeof fetch;

      const result = await client.getPage("Test Page");

      expect(result.success).toBe(false);
    });

    it("decodes JSON bodies whatever their label", async () => {
      global.fetch = (async () =>
        new Response(JSON.stringify(mockGraph), { status: 200 })) as typeof fetch;

      expect((await client.getCurrentGraph()).data).toEqual(mockGraph);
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

describe("retry", () => {
  let originalFetch: typeof global.fetch;

  const makeClient = (maxRetries = 2) =>
    new LogseqClient({
      baseUrl: "http://localhost:12315",
      retryBaseDelayMs: 0,
      maxRetries,
      minRequestIntervalMs: 0,
    });

  beforeEach(() => {
    originalFetch = global.fetch;
  });

  afterEach(() => {
    global.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it("recovers from a transient connection failure", async () => {
    const flaky = createFlakyFetch(2, "connection", new Map([["logseq.Editor.getPage", mockPage]]));
    global.fetch = flaky as unknown as typeof fetch;

    const result = await makeClient().getPage("Test Page");

    expect(result.success).toBe(true);
    expect(result.data?.title).toBe("Test Page");
    expect(flaky.calls).toBe(3);
  });

  it("recovers from a transient empty body on a read", async () => {
    const flaky = createFlakyFetch(1, "empty-body", new Map([["logseq.Editor.getPage", mockPage]]));
    global.fetch = flaky as unknown as typeof fetch;

    const result = await makeClient().getPage("Test Page");

    expect(result.success).toBe(true);
    expect(flaky.calls).toBe(2);
  });

  it("gives up after exhausting the retry budget and reports the attempt count", async () => {
    const flaky = createFlakyFetch(Infinity, "connection");
    global.fetch = flaky as unknown as typeof fetch;

    const result = await makeClient().getPage("Test Page");

    expect(result.success).toBe(false);
    expect(flaky.calls).toBe(3);
    expect(result.errorDetails?.attempts).toBe(3);
  });

  it("does not retry when maxRetries is 0", async () => {
    const flaky = createFlakyFetch(Infinity, "connection");
    global.fetch = flaky as unknown as typeof fetch;

    const result = await makeClient(0).getPage("Test Page");

    expect(result.success).toBe(false);
    expect(flaky.calls).toBe(1);
    expect(result.errorDetails?.attempts).toBeUndefined();
  });

  it("does not retry a handler error", async () => {
    const fetchMock = vi.fn(async () => new Response(null, { status: 500, statusText: "Boom" }));
    global.fetch = fetchMock as unknown as typeof fetch;

    const result = await makeClient().getPage("Test Page");

    expect(result.success).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("retries a mutation that never reached Logseq", async () => {
    const flaky = createFlakyFetch(
      1,
      "connection",
      new Map([["logseq.Editor.createPage", mockPage]])
    );
    global.fetch = flaky as unknown as typeof fetch;

    const result = await makeClient().createPage("New Page");

    expect(result.success).toBe(true);
    expect(flaky.calls).toBe(2);
  });

  it("does not replay a mutation that may have already applied", async () => {
    // An empty body means Logseq may have run the handler and lost the
    // response - replaying it would risk a duplicate page.
    const flaky = createFlakyFetch(
      1,
      "empty-body",
      new Map([["logseq.Editor.createPage", mockPage]])
    );
    global.fetch = flaky as unknown as typeof fetch;

    const result = await makeClient().createPage("New Page");

    expect(result.success).toBe(false);
    expect(result.errorDetails?.type).toBe("timeout");
    expect(flaky.calls).toBe(1);
  });

  it("backs off between attempts", async () => {
    const flaky = createFlakyFetch(2, "connection", new Map([["logseq.Editor.getPage", mockPage]]));
    global.fetch = flaky as unknown as typeof fetch;
    // Full jitter draws from [0, cap); pin it to the cap to assert the ceiling.
    vi.spyOn(Math, "random").mockReturnValue(1);

    const client = new LogseqClient({
      baseUrl: "http://localhost:12315",
      retryBaseDelayMs: 10,
      retryMaxDelayMs: 15,
      // Pacing would add its own wait between attempts; measure backoff alone.
      minRequestIntervalMs: 0,
    });

    const start = Date.now();
    const result = await client.getPage("Test Page");
    const elapsed = Date.now() - start;

    expect(result.success).toBe(true);
    // 10ms then 20ms capped to 15ms, minus timer slack.
    expect(elapsed).toBeGreaterThanOrEqual(20);
  });
});

// Logseq has no request cancellation, so a write that times out on the client
// may still commit. Everything downstream keys off these two signals.
describe("timeouts", () => {
  let originalFetch: typeof global.fetch;
  const client = new LogseqClient({
    baseUrl: "http://localhost:12315",
    retryBaseDelayMs: 0,
    minRequestIntervalMs: 0,
  });

  beforeEach(() => {
    originalFetch = global.fetch;
  });

  afterEach(() => {
    global.fetch = originalFetch;
  });

  it("flags a timed-out mutation as indeterminate", async () => {
    global.fetch = createEmptyBodyFetch() as typeof fetch;

    const result = await client.createPage("Notes");

    expect(result.errorDetails?.type).toBe("timeout");
    expect(result.errorDetails?.indeterminate).toBe(true);
    expect(result.error).toMatch(/may still be applied/);
    expect(result.error).toMatch(/one write becomes two/);
  });

  it("leaves a timed-out read unflagged", async () => {
    global.fetch = createEmptyBodyFetch() as typeof fetch;

    const result = await client.getPage("Notes");

    expect(result.errorDetails?.type).toBe("timeout");
    expect(result.errorDetails?.indeterminate).toBeUndefined();
    expect(result.error).not.toMatch(/may still be applied/);
  });

  // An empty 200 is the throttling signature; a connection held open for the
  // full timeout is not. Giving both the same "raise the window" advice sends
  // callers chasing window focus while Logseq is busy or wedged.
  it("blames throttling only for an empty body", async () => {
    global.fetch = createEmptyBodyFetch() as typeof fetch;
    const empty = await client.getPage("Notes");

    global.fetch = createTimeoutFetch() as typeof fetch;
    const aborted = await client.getPage("Notes");

    expect(empty.error).toMatch(/foreground/);
    expect(aborted.error).not.toMatch(/foreground/);
    expect(aborted.error).toMatch(/busy or wedged/);
    expect(aborted.errorDetails?.type).toBe("timeout");
  });

  it("flags an aborted mutation as indeterminate too", async () => {
    global.fetch = createTimeoutFetch() as typeof fetch;

    const result = await client.appendBlockInPage("Notes", "text");

    expect(result.errorDetails?.indeterminate).toBe(true);
  });
});

describe("isReadOnlyMethod", () => {
  it.each([
    "logseq.Editor.getPage",
    "logseq.Editor.getPageBlocksTree",
    "logseq.Editor.listPages",
    "logseq.Editor.checkCurrentIsDbGraph",
    "logseq.App.getCurrentGraph",
    "logseq.App.search",
    "logseq.DB.datascriptQuery",
  ])("treats %s as read-only", (method) => {
    expect(isReadOnlyMethod(method)).toBe(true);
  });

  it.each([
    "logseq.Editor.createPage",
    "logseq.Editor.insertBlock",
    "logseq.Editor.updateBlock",
    "logseq.Editor.deletePage",
    "logseq.Editor.upsertNodes",
    "logseq.Editor.removeBlock",
    "logseq.Editor.moveBlock",
    "logseq.UI.showMsg",
  ])("treats %s as a mutation", (method) => {
    expect(isReadOnlyMethod(method)).toBe(false);
  });

  it("fails closed on an unrecognized method", () => {
    expect(isReadOnlyMethod("logseq.Editor.somethingNew")).toBe(false);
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
