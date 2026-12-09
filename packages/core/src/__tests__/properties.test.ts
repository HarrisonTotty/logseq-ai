import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { LogseqClient } from "../logseq-client.js";
import { LogseqOperations } from "../operations/index.js";
import {
  PropertyIndex,
  keywordName,
  looksLikeIdent,
  propertyNamespace,
} from "../operations/properties.js";
import { LogseqApiError, LogseqIndeterminateWriteError, LogseqValidationError } from "../errors.js";

/**
 * A property entity in the fake graph. `ident`, `type` and `cardinality` are
 * keywords as stored, e.g. `":default"`; the fake serializes them the way
 * `datascriptQuery` does (see {@link serializeKeyword}).
 */
interface FakeProperty {
  id: number;
  uuid: string;
  ident: string;
  title: string;
  type?: string;
  cardinality?: string;
  /** In the recycle bin (`:logseq.property/deleted-at` set) */
  deleted?: boolean;
}

const PAGE_UUID = "6a678ba2-0000-4000-8000-000000000001";
const BLOCK_UUID = "6a678e27-0000-4000-8000-000000000010";

const user = (title: string, id: number, suffix = "Ab3k9QpZ"): FakeProperty => ({
  id,
  uuid: `00000000-0000-4000-8000-${String(id).padStart(12, "0")}`,
  ident: `:user.property/${title.toLowerCase()}-${suffix}`,
  title,
  type: ":default",
  cardinality: ":db.cardinality/one",
});

const plugin = (title: string, id: number): FakeProperty => ({
  id,
  uuid: `00000000-0000-4000-8000-${String(id).padStart(12, "0")}`,
  ident: `:plugin.property._test_plugin/${title}`,
  title,
  type: ":default",
  cardinality: ":db.cardinality/one",
});

/**
 * Serializes a keyword the way `datascriptQuery` sends it over HTTP
 * (`normalize-keyword-for-json`): a namespaced keyword outside `block`, `db`
 * and `file` keeps its colon and namespace; any other keyword becomes its bare
 * name. So `:default` arrives as `"default"` and `:block/alias` as `"alias"`,
 * while `:db.cardinality/one` keeps its colon.
 */
function serializeKeyword(keyword: string): string {
  const bare = keyword.replace(/^:/, "");
  const slash = bare.indexOf("/");
  if (slash < 0) return bare;
  return ["block", "db", "file"].includes(bare.slice(0, slash))
    ? bare.slice(slash + 1)
    : `:${bare}`;
}

/**
 * The ident column of a property query: a string, untouched, when the query
 * converts it with `str`; otherwise the serialized keyword.
 */
const identColumn = (query: string, property: FakeProperty): string =>
  query.includes("[(str ?ident-kw) ?ident]") ? property.ident : serializeKeyword(property.ident);

/** Pulls the lowercased title out of the user-property lookup query. */
function titleFilter(query: string): string | undefined {
  const match = /\(= \?lower-title "((?:[^"\\]|\\.)*)"\)/.exec(query);
  return match?.[1]?.replace(/\\(.)/g, "$1");
}

/**
 * A fake Logseq that holds a list of properties and answers the two property
 * queries the operations layer issues, plus `upsertNodes`, the way Logseq 2.0.4
 * does: a new property gets a suffixed `:user.property/` ident and the call
 * answers with a summary string only.
 *
 * @param options.onUpsertNodes - Override the `upsertNodes` behaviour; return
 *   a Response to answer with it instead of creating the property
 */
function fakeGraph(
  initial: FakeProperty[],
  options: {
    onUpsertNodes?: (args: unknown[]) => Response | undefined;
    responses?: Record<string, unknown>;
  } = {}
) {
  const properties = [...initial];
  const calls: Array<{ method: string; args: unknown[] }> = [];
  let nextId = 900;

  const answer = (value: unknown) => new Response(JSON.stringify(value ?? null), { status: 200 });

  const fetchImpl = async (_url: string, init?: RequestInit): Promise<Response> => {
    const body = JSON.parse(init?.body as string) as { method: string; args: unknown[] };
    calls.push({ method: body.method, args: body.args });

    switch (body.method) {
      case "logseq.Editor.checkCurrentIsDbGraph":
        return answer(true);

      case "logseq.DB.datascriptQuery": {
        const query = body.args[0] as string;
        // Recycled properties only drop out when the query asks for that.
        const visible = query.includes("(not [?p :logseq.property/deleted-at _])")
          ? properties.filter((p) => !p.deleted)
          : properties;
        const title = titleFilter(query);
        if (title !== undefined) {
          return answer(
            visible
              .filter((p) => p.title.toLowerCase() === title)
              .map((p) => [
                p.id,
                identColumn(query, p),
                p.title,
                p.uuid,
                serializeKeyword(p.type ?? ":default"),
                serializeKeyword(p.cardinality ?? ":db.cardinality/one"),
              ])
          );
        }
        if (query.includes("[:find ?ident ?title")) {
          return answer(visible.map((p) => [identColumn(query, p), p.title]));
        }
        return answer([]);
      }

      case "logseq.Editor.upsertNodes": {
        const override = options.onUpsertNodes?.(body.args);
        if (override) return override;
        const [ops] = body.args as [Array<{ data: Record<string, string> }>];
        for (const op of ops) {
          const id = nextId++;
          properties.push({
            id,
            uuid: `00000000-0000-4000-8000-${String(id).padStart(12, "0")}`,
            ident: `:user.property/${op.data["title"]?.toLowerCase()}-Zq8x2LmN`,
            title: op.data["title"] ?? "",
            type: `:${op.data["property-type"] ?? "default"}`,
            cardinality: `:db.cardinality/${op.data["property-cardinality"] ?? "one"}`,
          });
        }
        return answer(`Added: {:property ${ops.length}}.`);
      }

      default: {
        const table = options.responses ?? {};
        const entry = Object.prototype.hasOwnProperty.call(table, body.method)
          ? table[body.method]
          : null;
        return answer(typeof entry === "function" ? entry(body.args) : entry);
      }
    }
  };

  return { fetchImpl, calls, properties };
}

const pageResponses = (reads: () => Record<string, string>) => ({
  "logseq.Editor.getPage": { id: 1, uuid: PAGE_UUID, title: "Alice" },
  "logseq.Editor.getPageBlocksTree": [],
  "logseq.Editor.getPageProperties": reads,
});

// =============================================================================
// Pure helpers
// =============================================================================

describe("propertyNamespace", () => {
  it.each([
    [":user.property/team-Ab3k9QpZ", "user"],
    ["user.property/team-Ab3k9QpZ", "user"],
    [":plugin.property._test_plugin/Team", "plugin"],
    [":logseq.property/status", "built-in"],
    [":logseq.property.class/extends", "built-in"],
    [":block/alias", "built-in"],
    [":something/else", "other"],
  ])("classifies %s as %s", (ident, expected) => {
    expect(propertyNamespace(ident)).toBe(expected);
  });
});

describe("keywordName", () => {
  it("strips the colon and the namespace", () => {
    expect(keywordName(":db.cardinality/many")).toBe("many");
    expect(keywordName(":default")).toBe("default");
  });

  it("passes a bare name through, the way Logseq sends an un-namespaced keyword", () => {
    expect(keywordName("default")).toBe("default");
    expect(keywordName("node")).toBe("node");
  });
});

describe("looksLikeIdent", () => {
  it.each([
    [":user.property/team-Ab3k9QpZ", true],
    ["user.property/team-Ab3k9QpZ", true],
    [" :status ", true],
    ["Team", false],
    ["Job title", false],
  ])("%s -> %s", (key, expected) => {
    expect(looksLikeIdent(key)).toBe(expected);
  });
});

describe("PropertyIndex", () => {
  it("resolves titles case-insensitively and idents with or without the colon", () => {
    const index = new PropertyIndex([{ ident: ":user.property/team-Ab3k9QpZ", title: "Team" }]);

    expect(index.resolve("team")).toBe(":user.property/team-Ab3k9QpZ");
    expect(index.resolve(" Team ")).toBe(":user.property/team-Ab3k9QpZ");
    expect(index.resolve(":user.property/team-Ab3k9QpZ")).toBe(":user.property/team-Ab3k9QpZ");
    expect(index.resolve("user.property/team-ab3k9qpz")).toBe(":user.property/team-Ab3k9QpZ");
    expect(index.resolve("Nope")).toBeUndefined();
  });

  it("prefers a user property over a plugin one with the same title", () => {
    // Plugin-namespace duplicates are what upsertProperty used to leave behind.
    for (const order of [0, 1]) {
      const entries = [
        { ident: ":plugin.property._test_plugin/Team", title: "Team" },
        { ident: ":user.property/team-Ab3k9QpZ", title: "Team" },
      ];
      if (order) entries.reverse();
      expect(new PropertyIndex(entries).resolve("Team")).toBe(":user.property/team-Ab3k9QpZ");
    }
  });

  it("prefers a user property over a built-in one with the same title", () => {
    const index = new PropertyIndex([
      { ident: ":logseq.property/description", title: "Description" },
      { ident: ":user.property/description-Ab3k9QpZ", title: "Description" },
    ]);
    expect(index.resolve("description")).toBe(":user.property/description-Ab3k9QpZ");
  });

  it("still resolves a plugin property when it is the only match", () => {
    const index = new PropertyIndex([
      { ident: ":plugin.property._test_plugin/Team", title: "Team" },
    ]);
    expect(index.resolve("team")).toBe(":plugin.property._test_plugin/Team");
  });

  it("breaks a same-namespace tie by exact case", () => {
    const index = new PropertyIndex([
      { ident: ":user.property/team-Ab3k9QpZ", title: "Team" },
      { ident: ":user.property/team-Cd4m0RsT", title: "team" },
    ]);
    expect(index.resolve("team")).toBe(":user.property/team-Cd4m0RsT");
    expect(index.resolve("Team")).toBe(":user.property/team-Ab3k9QpZ");
  });

  it("refuses a title shared by several properties of the same kind", () => {
    const index = new PropertyIndex([
      { ident: ":user.property/team-Ab3k9QpZ", title: "Team" },
      { ident: ":user.property/team-Cd4m0RsT", title: "Team" },
    ]);
    expect(() => index.resolve("Team")).toThrow(LogseqValidationError);
    expect(() => index.resolve("Team")).toThrow(/ambiguous.*team-Ab3k9QpZ.*team-Cd4m0RsT/);
    // The ident still picks one unambiguously.
    expect(index.resolve(":user.property/team-Cd4m0RsT")).toBe(":user.property/team-Cd4m0RsT");
  });
});

// =============================================================================
// Operations
// =============================================================================

describe("LogseqOperations property creation", () => {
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

  describe("createUserProperty", () => {
    it("creates the property in the user namespace through upsertNodes", async () => {
      const { fetchImpl, calls } = fakeGraph([]);
      global.fetch = fetchImpl as typeof fetch;

      const property = await ops.createUserProperty("Nickname");

      const create = calls.find((c) => c.method === "logseq.Editor.upsertNodes");
      expect(create?.args).toEqual([
        [
          {
            operation: "add",
            entityType: "property",
            data: { title: "Nickname", "property-type": "default" },
          },
        ],
        {},
      ]);
      expect(calls.some((c) => c.method === "logseq.Editor.upsertProperty")).toBe(false);
      expect(property).toEqual({
        id: 900,
        uuid: "00000000-0000-4000-8000-000000000900",
        ident: ":user.property/nickname-Zq8x2LmN",
        title: "Nickname",
        type: "default",
        cardinality: "one",
      });
    });

    it("passes the type and cardinality and checks them on read-back", async () => {
      const { fetchImpl, calls } = fakeGraph([]);
      global.fetch = fetchImpl as typeof fetch;

      const property = await ops.createUserProperty("Members", {
        type: "node",
        cardinality: "many",
      });

      const create = calls.find((c) => c.method === "logseq.Editor.upsertNodes");
      expect((create?.args[0] as Array<{ data: unknown }>)[0]?.data).toEqual({
        title: "Members",
        "property-type": "node",
        "property-cardinality": "many",
      });
      expect(property.type).toBe("node");
      expect(property.cardinality).toBe("many");
    });

    it("trims the title", async () => {
      const { fetchImpl, calls } = fakeGraph([]);
      global.fetch = fetchImpl as typeof fetch;

      const property = await ops.createUserProperty("  Nickname ");

      const create = calls.find((c) => c.method === "logseq.Editor.upsertNodes");
      expect((create?.args[0] as Array<{ data: { title: string } }>)[0]?.data.title).toBe(
        "Nickname"
      );
      expect(property.title).toBe("Nickname");
    });

    it.each([
      ["a blank title", "   ", {}, /must not be empty/],
      ["a uuid title", "6a678ba2-0000-4000-8000-000000000001", {}, /uuid/],
      ["an unknown type", "Rating", { type: "stars" }, /Unsupported property type "stars"/],
      ["many checkbox values", "Done", { type: "checkbox", cardinality: "many" }, /one value/],
      ["an unknown cardinality", "Tags", { cardinality: "several" }, /Unsupported cardinality/],
    ])("refuses %s without writing", async (_label, title, options, message) => {
      // Logseq ignores an unknown property-type and makes a text property, so
      // this has to be caught before the call.
      const { fetchImpl, calls } = fakeGraph([]);
      global.fetch = fetchImpl as typeof fetch;

      const error = await ops
        .createUserProperty(title, options as Parameters<typeof ops.createUserProperty>[1])
        .catch((e: unknown) => e);

      expect(error).toBeInstanceOf(LogseqValidationError);
      expect((error as Error).message).toMatch(message);
      expect(calls.some((c) => c.method === "logseq.Editor.upsertNodes")).toBe(false);
    });

    it("refuses a title a live user property already has", async () => {
      // upsertNodes would mint a second property with the same title under a
      // new random suffix.
      const { fetchImpl, calls } = fakeGraph([user("Team", 10)]);
      global.fetch = fetchImpl as typeof fetch;

      await expect(ops.createUserProperty("team")).rejects.toThrow(/already exists/);
      expect(calls.some((c) => c.method === "logseq.Editor.upsertNodes")).toBe(false);
    });

    it("creates a user property even when a plugin one has the title", async () => {
      const { fetchImpl } = fakeGraph([plugin("Team", 10)]);
      global.fetch = fetchImpl as typeof fetch;

      const property = await ops.createUserProperty("Team");

      expect(property.ident).toBe(":user.property/team-Zq8x2LmN");
    });

    it("reports a creation Logseq acknowledged but did not store", async () => {
      const { fetchImpl } = fakeGraph([], {
        onUpsertNodes: () => new Response(JSON.stringify("Added: {:property 1}."), { status: 200 }),
      });
      global.fetch = fetchImpl as typeof fetch;

      const error = await ops.createUserProperty("Nickname").catch((e: unknown) => e);

      expect(error).toBeInstanceOf(LogseqApiError);
      expect((error as Error).message).toMatch(/no user property with that title exists/);
    });

    it("reports a property stored with a different type", async () => {
      const { fetchImpl, properties } = fakeGraph([], {
        onUpsertNodes: () => {
          properties.push({ ...user("Score", 20), type: ":default" });
          return new Response(JSON.stringify("Added: {:property 1}."), { status: 200 });
        },
      });
      global.fetch = fetchImpl as typeof fetch;

      await expect(ops.createUserProperty("Score", { type: "number" })).rejects.toThrow(
        /created \(:user\.property\/score-Ab3k9QpZ\) as default\/one instead of number\/one/
      );
    });

    it("surfaces Logseq's rejection without falling back to upsertProperty", async () => {
      const { fetchImpl, calls } = fakeGraph([], {
        onUpsertNodes: () =>
          new Response(
            JSON.stringify({
              error: `Property "a/b" is invalid: Page name can't include "/".`,
            }),
            { status: 500 }
          ),
      });
      global.fetch = fetchImpl as typeof fetch;

      await expect(ops.createUserProperty("a/b")).rejects.toThrow(/can't include/);
      expect(calls.some((c) => c.method === "logseq.Editor.upsertProperty")).toBe(false);
    });

    it("reports a timed-out creation that landed", async () => {
      const { fetchImpl, properties } = fakeGraph([], {
        onUpsertNodes: () => {
          properties.push(user("Nickname", 30));
          return new Response("", { status: 200 });
        },
      });
      global.fetch = fetchImpl as typeof fetch;

      const error = await ops.createUserProperty("Nickname").catch((e: unknown) => e);

      expect(error).toBeInstanceOf(LogseqIndeterminateWriteError);
      expect((error as Error).message).toContain(":user.property/nickname-Ab3k9QpZ");
      expect((error as Error).message).toMatch(/instead of creating it again/);
    });

    it("reports a timed-out creation that has not landed yet", async () => {
      const { fetchImpl } = fakeGraph([], {
        onUpsertNodes: () => new Response("", { status: 200 }),
      });
      global.fetch = fetchImpl as typeof fetch;

      const error = await ops.createUserProperty("Nickname").catch((e: unknown) => e);

      expect(error).toBeInstanceOf(LogseqIndeterminateWriteError);
      expect((error as Error).message).toMatch(/can commit minutes later/);
    });

    it("makes the new property resolvable straight away", async () => {
      const { fetchImpl } = fakeGraph([]);
      global.fetch = fetchImpl as typeof fetch;

      // Warm the cache while the property does not exist yet.
      expect(await ops.resolvePropertyIdent("Nickname")).toBeUndefined();
      await ops.createUserProperty("Nickname");

      expect(await ops.resolvePropertyIdent("Nickname")).toBe(":user.property/nickname-Zq8x2LmN");
    });
  });

  describe("applyProperties", () => {
    it("creates an unknown property as a user property and writes to it", async () => {
      let reads = 0;
      const { fetchImpl, calls } = fakeGraph([], {
        responses: pageResponses(() => (reads++ === 0 ? {} : { Nickname: "Al" })),
      });
      global.fetch = fetchImpl as typeof fetch;

      const result = await ops.updatePageProperties({
        pageName: "Alice",
        properties: { Nickname: "Al" },
      });

      expect(calls.some((c) => c.method === "logseq.Editor.upsertProperty")).toBe(false);
      expect(calls.filter((c) => c.method === "logseq.Editor.upsertNodes")).toHaveLength(1);
      const set = calls.find((c) => c.method === "logseq.Editor.upsertBlockProperty");
      expect(set?.args).toEqual([PAGE_UUID, "user.property/nickname-Zq8x2LmN", "Al"]);
      expect(result.unwritten).toEqual([]);
    });

    it("writes to the user property when a plugin one shares its title", async () => {
      // Listed plugin-last: a "last title wins" index would pick the plugin one.
      const { fetchImpl, calls } = fakeGraph([user("Team", 11), plugin("Team", 10)], {
        responses: pageResponses(() => ({})),
      });
      global.fetch = fetchImpl as typeof fetch;

      await ops.updatePageProperties({ pageName: "Alice", properties: { team: "Platform" } });

      const set = calls.find((c) => c.method === "logseq.Editor.upsertBlockProperty");
      expect(set?.args[1]).toBe("user.property/team-Ab3k9QpZ");
      expect(calls.some((c) => c.method === "logseq.Editor.upsertNodes")).toBe(false);
    });

    it("reuses an existing plugin property instead of duplicating it", async () => {
      const { fetchImpl, calls } = fakeGraph([plugin("Team", 10)], {
        responses: pageResponses(() => ({})),
      });
      global.fetch = fetchImpl as typeof fetch;

      await ops.updatePageProperties({ pageName: "Alice", properties: { Team: "Platform" } });

      const set = calls.find((c) => c.method === "logseq.Editor.upsertBlockProperty");
      expect(set?.args[1]).toBe("plugin.property._test_plugin/Team");
      expect(calls.some((c) => c.method === "logseq.Editor.upsertNodes")).toBe(false);
    });

    it("finds a property added since the index was cached instead of creating a twin", async () => {
      const { fetchImpl, calls, properties } = fakeGraph([], {
        responses: pageResponses(() => ({})),
      });
      global.fetch = fetchImpl as typeof fetch;

      expect(await ops.resolvePropertyIdent("Team")).toBeUndefined();
      // Someone adds "Team" in the Logseq UI.
      properties.push(user("Team", 12));

      await ops.updatePageProperties({ pageName: "Alice", properties: { Team: "Platform" } });

      const set = calls.find((c) => c.method === "logseq.Editor.upsertBlockProperty");
      expect(set?.args[1]).toBe("user.property/team-Ab3k9QpZ");
      expect(calls.some((c) => c.method === "logseq.Editor.upsertNodes")).toBe(false);
    });

    it("never writes to a recycled property with the same title", async () => {
      // A recycled property keeps its entity; the user deleted it, so a value
      // must go to a fresh property instead.
      const { fetchImpl, calls } = fakeGraph([{ ...user("Team", 10), deleted: true }], {
        responses: pageResponses(() => ({})),
      });
      global.fetch = fetchImpl as typeof fetch;

      await ops.updatePageProperties({ pageName: "Alice", properties: { Team: "Platform" } });

      const set = calls.find((c) => c.method === "logseq.Editor.upsertBlockProperty");
      expect(set?.args[1]).toBe("user.property/team-Zq8x2LmN");
    });

    it("refuses an ambiguous property title instead of writing to either", async () => {
      const { fetchImpl, calls } = fakeGraph(
        [user("Team", 10, "Ab3k9QpZ"), user("Team", 11, "Cd4m0RsT")],
        {
          responses: pageResponses(() => ({})),
        }
      );
      global.fetch = fetchImpl as typeof fetch;

      await expect(
        ops.updatePageProperties({ pageName: "Alice", properties: { Team: "Platform" } })
      ).rejects.toThrow(/ambiguous/);
      expect(calls.some((c) => c.method === "logseq.Editor.upsertBlockProperty")).toBe(false);
    });

    it("resolves every key before writing anything", async () => {
      // "Nickname" is new and would be created; the ambiguous "Team" must stop
      // the call before that happens.
      const { fetchImpl, calls } = fakeGraph(
        [user("Team", 10, "Ab3k9QpZ"), user("Team", 11, "Cd4m0RsT")],
        { responses: pageResponses(() => ({})) }
      );
      global.fetch = fetchImpl as typeof fetch;

      await expect(
        ops.updatePageProperties({
          pageName: "Alice",
          properties: { Nickname: "Al", Team: "Platform" },
        })
      ).rejects.toThrow(/ambiguous/);
      expect(calls.some((c) => c.method === "logseq.Editor.upsertNodes")).toBe(false);
      expect(calls.some((c) => c.method === "logseq.Editor.upsertBlockProperty")).toBe(false);
    });

    it("creates one property for keys that differ only in case", async () => {
      const { fetchImpl, calls } = fakeGraph([]);
      global.fetch = fetchImpl as typeof fetch;

      await ops.updateBlock({ uuid: BLOCK_UUID, properties: { Nickname: "Al", nickname: "Al" } });

      expect(calls.filter((c) => c.method === "logseq.Editor.upsertNodes")).toHaveLength(1);
      const sets = calls.filter((c) => c.method === "logseq.Editor.upsertBlockProperty");
      expect(sets.map((c) => c.args[1])).toEqual([
        "user.property/nickname-Zq8x2LmN",
        "user.property/nickname-Zq8x2LmN",
      ]);
    });

    it("creates user properties for block writes too", async () => {
      const { fetchImpl, calls } = fakeGraph([]);
      global.fetch = fetchImpl as typeof fetch;

      await ops.updateBlock({ uuid: BLOCK_UUID, properties: { Attendee: "Bob" } });

      expect(calls.some((c) => c.method === "logseq.Editor.upsertProperty")).toBe(false);
      const set = calls.find((c) => c.method === "logseq.Editor.upsertBlockProperty");
      expect(set?.args).toEqual([BLOCK_UUID, "user.property/attendee-Zq8x2LmN", "Bob"]);
    });

    it("writes a :block/ built-in under its qualified ident", async () => {
      // Returned as a keyword, :block/alias would arrive as the bare "alias",
      // and upsertBlockProperty puts an unqualified key in the plugin namespace.
      const { fetchImpl, calls } = fakeGraph(
        [
          {
            id: 5,
            uuid: "00000000-0000-4000-8000-000000000005",
            ident: ":block/alias",
            title: "Alias",
            type: ":page",
            cardinality: ":db.cardinality/many",
          },
        ],
        { responses: pageResponses(() => ({})) }
      );
      global.fetch = fetchImpl as typeof fetch;

      await ops.updatePageProperties({ pageName: "Alice", properties: { alias: "Al" } });

      const set = calls.find((c) => c.method === "logseq.Editor.upsertBlockProperty");
      expect(set?.args[1]).toBe("block/alias");
      expect(calls.some((c) => c.method === "logseq.Editor.upsertNodes")).toBe(false);
    });

    it.each([":user.property/team-Ab3k9QpZ", "user.property/team-Ab3k9QpZ"])(
      "refuses the unknown ident %s instead of creating it as a title",
      async (key) => {
        // "Nickname" is new and would be created; the unknown ident must stop
        // the call before that happens.
        const { fetchImpl, calls } = fakeGraph([]);
        global.fetch = fetchImpl as typeof fetch;

        const error = await ops
          .updateBlock({ uuid: BLOCK_UUID, properties: { Nickname: "Al", [key]: "x" } })
          .catch((e: unknown) => e);

        expect(error).toBeInstanceOf(LogseqValidationError);
        expect((error as Error).message).toContain(`No property with ident "${key}"`);
        expect(calls.some((c) => c.method === "logseq.Editor.upsertNodes")).toBe(false);
        expect(calls.some((c) => c.method === "logseq.Editor.upsertBlockProperty")).toBe(false);
      }
    );

    it("finds an ident added since the index was cached", async () => {
      const { fetchImpl, calls, properties } = fakeGraph([]);
      global.fetch = fetchImpl as typeof fetch;

      expect(await ops.resolvePropertyIdent("Team")).toBeUndefined();
      properties.push(user("Team", 12));

      await ops.updateBlock({
        uuid: BLOCK_UUID,
        properties: { ":user.property/team-Ab3k9QpZ": "Platform" },
      });

      const set = calls.find((c) => c.method === "logseq.Editor.upsertBlockProperty");
      expect(set?.args[1]).toBe("user.property/team-Ab3k9QpZ");
    });

    it("does not write a value when the property could not be created", async () => {
      const { fetchImpl, calls } = fakeGraph([], {
        onUpsertNodes: () =>
          new Response(JSON.stringify({ error: "Property name is invalid" }), { status: 500 }),
      });
      global.fetch = fetchImpl as typeof fetch;

      await expect(
        ops.updateBlock({ uuid: BLOCK_UUID, properties: { "[[Bad": "x" } })
      ).rejects.toThrow(/Create property "\[\[Bad" failed/);
      expect(calls.some((c) => c.method === "logseq.Editor.upsertBlockProperty")).toBe(false);
      expect(calls.some((c) => c.method === "logseq.Editor.upsertProperty")).toBe(false);
    });
  });
});
