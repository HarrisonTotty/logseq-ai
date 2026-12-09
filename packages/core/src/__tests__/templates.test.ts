import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { LogseqClient } from "../logseq-client.js";
import { LogseqOperations } from "../operations/index.js";
import { refusedQueryResponse } from "./mocks.js";

/**
 * Answers datascript queries by matching on distinctive fragments of the query
 * text, so each template operation can be driven independently.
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
 * A template named "Meeting" with two body blocks, one of which nests a child
 * and uses a {{placeholder}}.
 */
function templateQueryResponder(args: unknown[]) {
  const query = args[0] as string;

  // getTemplate: find the template node by title
  if (query.includes(":logseq.class/Template") && query.includes('"Meeting"')) {
    return [["11111111-1111-4111-8111-111111111111"]];
  }
  // listTemplates: all template nodes
  if (query.includes(":logseq.class/Template")) {
    return [["Meeting", "11111111-1111-4111-8111-111111111111"]];
  }
  // template-applied-to
  if (query.includes("template-applied-to")) {
    return [["Meeting Note"]];
  }
  // body: children of the template node
  if (query.includes('#uuid "11111111-1111-4111-8111-111111111111"')) {
    return [
      ["22222222-2222-4222-8222-222222222222", "## Agenda for {{project}}", "a0"],
      ["44444444-4444-4444-8444-444444444444", "## Notes", "a1"],
    ];
  }
  // children of b1
  if (query.includes('#uuid "22222222-2222-4222-8222-222222222222"')) {
    return [["33333333-3333-4333-8333-333333333333", "Owner: {{owner}}", "a0"]];
  }
  return [];
}

describe("template operations", () => {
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

  describe("listTemplates", () => {
    it("lists template nodes with the tags they auto-apply to", async () => {
      const { fetchImpl } = stubFetch({ "logseq.DB.datascriptQuery": templateQueryResponder });
      global.fetch = fetchImpl as typeof fetch;

      const result = await ops.listTemplates();

      expect(result.total).toBe(1);
      expect(result.templates[0]).toMatchObject({
        name: "Meeting",
        uuid: "11111111-1111-4111-8111-111111111111",
        appliedTo: ["Meeting Note"],
      });
    });

    it("finds templates by the Template class, not a template:: property", async () => {
      const { fetchImpl, calls } = stubFetch({ "logseq.DB.datascriptQuery": [] });
      global.fetch = fetchImpl as typeof fetch;

      await ops.listTemplates();

      const query = calls[0]?.args[0] as string;
      expect(query).toContain(":logseq.class/Template");
      expect(query).not.toContain(":template");
    });
  });

  describe("getTemplate", () => {
    it("returns the body tree and the placeholders it uses", async () => {
      const { fetchImpl } = stubFetch({ "logseq.DB.datascriptQuery": templateQueryResponder });
      global.fetch = fetchImpl as typeof fetch;

      const template = await ops.getTemplate("Meeting");

      expect(template?.blocks).toHaveLength(2);
      expect(template?.blocks[0]?.content).toBe("## Agenda for {{project}}");
      expect(template?.blocks[0]?.children[0]?.content).toBe("Owner: {{owner}}");
      expect(template?.variables).toEqual(["owner", "project"]);
    });

    it("returns null when no template has that name", async () => {
      const { fetchImpl } = stubFetch({ "logseq.DB.datascriptQuery": [] });
      global.fetch = fetchImpl as typeof fetch;

      expect(await ops.getTemplate("Nope")).toBeNull();
    });

    it("orders body blocks by their fractional index", async () => {
      const { fetchImpl } = stubFetch({
        "logseq.DB.datascriptQuery": (args: unknown[]) => {
          const query = args[0] as string;
          if (query.includes(":logseq.class/Template"))
            return [["11111111-1111-4111-8111-111111111111"]];
          if (query.includes('#uuid "11111111-1111-4111-8111-111111111111"')) {
            return [
              ["44444444-4444-4444-8444-444444444444", "Second", "a1"],
              ["22222222-2222-4222-8222-222222222222", "First", "a0"],
            ];
          }
          return [];
        },
      });
      global.fetch = fetchImpl as typeof fetch;

      const template = await ops.getTemplate("Meeting");

      expect(template?.blocks.map((b) => b.content)).toEqual(["First", "Second"]);
    });
  });

  describe("createPageFromTemplate", () => {
    it("substitutes supplied variables and reports unfilled ones", async () => {
      const { fetchImpl, calls } = stubFetch({
        "logseq.DB.datascriptQuery": templateQueryResponder,
        "logseq.Editor.createPage": {
          id: 1,
          uuid: "77777777-7777-4777-8777-777777777777",
          title: "Kickoff",
        },
        "logseq.Editor.getPageData": pageData({
          id: 1,
          uuid: "77777777-7777-4777-8777-777777777777",
          title: "Kickoff",
        }),
        "logseq.Editor.appendBlockInPage": {
          id: 2,
          uuid: "88888888-8888-4888-8888-888888888888",
          title: "88888888-8888-4888-8888-888888888888",
        },
        "logseq.Editor.insertBatchBlock": [],
      });
      global.fetch = fetchImpl as typeof fetch;

      const result = await ops.createPageFromTemplate({
        pageName: "Kickoff",
        template: "Meeting",
        variables: { project: "Apollo" },
      });

      expect(result.filledVariables).toEqual(["project"]);
      expect(result.unfilledVariables).toEqual(["owner"]);

      // The rendered text reaches Logseq with the placeholder replaced.
      const append = calls.find((c) => c.method === "logseq.Editor.appendBlockInPage");
      expect(append?.args[1]).toBe("## Agenda for Apollo");
    });

    it("throws when the template does not exist", async () => {
      const { fetchImpl } = stubFetch({ "logseq.DB.datascriptQuery": [] });
      global.fetch = fetchImpl as typeof fetch;

      await expect(
        ops.createPageFromTemplate({ pageName: "X", template: "Missing" })
      ).rejects.toThrow(/template not found/i);
    });
  });

  describe("createBlocksFromTemplate", () => {
    it("appends rendered blocks to an existing page", async () => {
      const { fetchImpl } = stubFetch({
        "logseq.DB.datascriptQuery": templateQueryResponder,
        "logseq.Editor.getPageData": pageData({
          id: 1,
          uuid: "66666666-6666-4666-8666-666666666666",
          title: "Project",
        }),
        "logseq.Editor.appendBlockInPage": {
          id: 2,
          uuid: "88888888-8888-4888-8888-888888888888",
          title: "88888888-8888-4888-8888-888888888888",
        },
        "logseq.Editor.insertBatchBlock": [{ id: 3, uuid: "s2", title: "## Notes" }],
      });
      global.fetch = fetchImpl as typeof fetch;

      const result = await ops.createBlocksFromTemplate({
        pageName: "Project",
        template: "Meeting",
        variables: { project: "Apollo", owner: "Ada" },
      });

      expect(result.blocksCreated).toBe(3);
      expect(result.filledVariables).toEqual(["owner", "project"]);
      expect(result.unfilledVariables).toEqual([]);
    });

    it("nests under a heading when asked", async () => {
      const { fetchImpl, calls } = stubFetch({
        "logseq.DB.datascriptQuery": templateQueryResponder,
        "logseq.Editor.getPageData": pageData(
          { id: 1, uuid: "66666666-6666-4666-8666-666666666666", title: "Project" },
          [{ id: 5, uuid: "55555555-5555-4555-8555-555555555555", title: "## Log" }]
        ),
        "logseq.Editor.insertBlock": { id: 6, uuid: "child", title: "x" },
        "logseq.Editor.insertBatchBlock": [],
      });
      global.fetch = fetchImpl as typeof fetch;

      await ops.createBlocksFromTemplate({
        pageName: "Project",
        template: "Meeting",
        insertPosition: "under-heading",
        heading: "## Log",
      });

      const insert = calls.find((c) => c.method === "logseq.Editor.insertBlock");
      expect(insert?.args[0]).toBe("55555555-5555-4555-8555-555555555555");
    });

    // Each insert position writes block by block somewhere; a variable value
    // carrying a ((block)) reference must come out with a backlink on all of them.
    it.each([
      ["append", {}],
      ["prepend", { insertPosition: "prepend" as const }],
      ["under-heading", { insertPosition: "under-heading" as const, heading: "## Log" }],
    ])("writes variables' block refs as [[uuid]] (%s)", async (_label, position) => {
      const ref = "((99999999-9999-4999-8999-999999999999))";
      const written = (args: unknown[]) => ({
        id: 9,
        uuid: `uuid-of ${String(args[1])}`,
        title: String(args[1]),
      });
      const { fetchImpl, calls } = stubFetch({
        "logseq.DB.datascriptQuery": templateQueryResponder,
        "logseq.Editor.getPageData": pageData(
          { id: 1, uuid: "66666666-6666-4666-8666-666666666666", title: "Project" },
          [{ id: 5, uuid: "55555555-5555-4555-8555-555555555555", title: "## Log" }]
        ),
        "logseq.Editor.appendBlockInPage": written,
        "logseq.Editor.prependBlockInPage": written,
        "logseq.Editor.insertBlock": written,
        "logseq.Editor.insertBatchBlock": [],
      });
      global.fetch = fetchImpl as typeof fetch;

      await ops.createBlocksFromTemplate({
        pageName: "Project",
        template: "Meeting",
        variables: { project: ref, owner: ref },
        ...position,
      });

      const inserts = new Set([
        "logseq.Editor.appendBlockInPage",
        "logseq.Editor.prependBlockInPage",
        "logseq.Editor.insertBlock",
      ]);
      const sent = calls.filter((c) => inserts.has(c.method)).map((c) => String(c.args[1]));
      const nodeRef = "[[99999999-9999-4999-8999-999999999999]]";
      expect(sent.filter((text) => text.includes("99999999")).sort()).toEqual([
        `## Agenda for ${nodeRef}`,
        `Owner: ${nodeRef}`,
      ]);
      expect(sent.some((text) => text.includes(ref))).toBe(false);
      expect(calls.some((c) => c.method === "logseq.Editor.updateBlock")).toBe(false);
    });

    it("throws when the requested heading is absent", async () => {
      const { fetchImpl } = stubFetch({
        "logseq.DB.datascriptQuery": templateQueryResponder,
        "logseq.Editor.getPageData": pageData(
          { id: 1, uuid: "66666666-6666-4666-8666-666666666666", title: "Project" },
          []
        ),
      });
      global.fetch = fetchImpl as typeof fetch;

      await expect(
        ops.createBlocksFromTemplate({
          pageName: "Project",
          template: "Meeting",
          insertPosition: "under-heading",
          heading: "## Nowhere",
        })
      ).rejects.toThrow(/heading/i);
    });

    it("throws when under-heading is requested without a heading", async () => {
      await expect(
        ops.createBlocksFromTemplate({
          pageName: "Project",
          template: "Meeting",
          insertPosition: "under-heading",
        })
      ).rejects.toThrow(/heading is required/i);
    });

    it("throws when the page does not exist", async () => {
      const { fetchImpl } = stubFetch({
        "logseq.DB.datascriptQuery": templateQueryResponder,
        "logseq.Editor.getPageData": null,
      });
      global.fetch = fetchImpl as typeof fetch;

      await expect(
        ops.createBlocksFromTemplate({ pageName: "Missing", template: "Meeting" })
      ).rejects.toThrow(/page not found/i);
    });
  });
});
