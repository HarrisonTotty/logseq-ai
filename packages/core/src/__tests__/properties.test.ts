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
import { logseqResponse, refusedQueryResponse } from "./mocks.js";
import type { PropertyValueInput } from "../types.js";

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
  /** Tags a node value must carry (`:logseq.property/classes`) */
  allowedTagIds?: number[];
  /** Value block of `:logseq.property/default-value` */
  defaultValueId?: number;
}

/**
 * A page, block or tag in the fake graph, for node and date values to point
 * at. A tag is a page with an ident.
 */
interface FakeNode {
  id: number;
  uuid: string;
  title: string;
  /** Has a `:block/name`; blocks do not */
  page?: boolean;
  /** `:db/ident`, for tags */
  ident?: string;
  tagIds?: number[];
  /** Parent tags (`:logseq.property.class/extends`), for tags */
  extendsIds?: number[];
  journalDay?: number;
  deleted?: boolean;
  /** For a block: the page it sits on */
  pageId?: number;
}

/** A stored property value: a ref to an entity, or a scalar. */
type FakeValue = { ref: number } | { scalar: unknown };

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

const nodeUuid = (id: number): string => `aaaaaaaa-bbbb-4ccc-8ddd-${String(id).padStart(12, "0")}`;

/** A content page in the fake graph. */
const page = (title: string, id: number, extra: Partial<FakeNode> = {}): FakeNode => ({
  id,
  uuid: nodeUuid(id),
  title,
  page: true,
  ...extra,
});

/** A tag in the fake graph. */
const tag = (title: string, id: number, extendsIds: number[] = []): FakeNode => ({
  id,
  uuid: nodeUuid(id),
  title,
  page: true,
  ident: `:user.class/${title}-Tg7w2XyZ`,
  extendsIds,
});

/**
 * Reads the first set literal of a query: strings, `#uuid` literals (as their
 * string) and numbers.
 */
function setLiteral(query: string): Array<string | number> {
  const body = /#\{([^}]*)\}/.exec(query)?.[1] ?? "";
  const items: Array<string | number> = [];
  for (const match of body.matchAll(/#uuid "([^"]+)"|"((?:[^"\\]|\\.)*)"|(-?\d+(?:\.\d+)?)/g)) {
    if (match[1] !== undefined) items.push(match[1]);
    else if (match[2] !== undefined) items.push(match[2].replace(/\\(.)/g, "$1"));
    else items.push(Number(match[3]));
  }
  return items;
}

/** Tells whether any set literal of a query repeats an element. */
function repeatsInSet(query: string): boolean {
  return [...query.matchAll(/#\{[^}]*\}/g)].some((match) => {
    const items = setLiteral(match[0]);
    return new Set(items).size !== items.length;
  });
}

/** `:db/id` of `:logseq.property/empty-placeholder` in the fake graph. */
const PLACEHOLDER_ID = 4999;

/** Pulls the lowercased title out of the user-property lookup query. */
function titleFilter(query: string): string | undefined {
  const match = /\(= \?lower-title "((?:[^"\\]|\\.)*)"\)/.exec(query);
  return match?.[1]?.replace(/\\(.)/g, "$1");
}

/**
 * A fake Logseq that holds a list of properties and answers the property
 * queries the operations layer issues, plus `upsertNodes`, the way Logseq 2.0.4
 * does: a new property gets a suffixed `:user.property/` ident and the call
 * answers with a summary string only.
 *
 * It also holds pages, blocks and tags (`nodes`) and the property values
 * stored on them, so typed values can be resolved, written and read back.
 * `upsertBlockProperty` stores a value roughly the way Logseq's
 * `convert-ref-property-value` does: a whole number for a ref-typed property
 * is a link to that entity, other text and numbers become value blocks, and a
 * checkbox or datetime is stored as is. A single-valued property refuses an
 * array, as Logseq does.
 *
 * @param options.onUpsertNodes - Override the `upsertNodes` behaviour; return
 *   a Response to answer with it instead of creating the property
 * @param options.dropWrites - Answer `upsertBlockProperty` with success but
 *   store nothing, the way Logseq discards a value it cannot use
 * @param options.ignoreReset - Add a many-valued property's values to the
 *   stored ones even when the write asks for `reset`
 *
 * Like Logseq, which reads a query with `cljs.reader/read-string`, the fake
 * refuses a query whose set literal repeats an element. And like
 * `remove-block-property!`, removing a value that is the property's default
 * leaves the empty placeholder in its place.
 */
function fakeGraph(
  initial: FakeProperty[],
  options: {
    onUpsertNodes?: (args: unknown[]) => Response | undefined;
    responses?: Record<string, unknown>;
    nodes?: FakeNode[];
    /** Values already stored, keyed by node uuid, then ident */
    values?: Record<string, Record<string, FakeValue[]>>;
    dropWrites?: boolean;
    ignoreReset?: boolean;
  } = {}
) {
  const properties = [...initial];
  const nodes: FakeNode[] = [
    ...(options.nodes ?? []),
    {
      id: PLACEHOLDER_ID,
      uuid: nodeUuid(PLACEHOLDER_ID),
      title: "",
      ident: ":logseq.property/empty-placeholder",
    },
  ];
  const calls: Array<{ method: string; args: unknown[] }> = [];
  let nextId = 900;
  let nextValueId = 5000;

  /** Value blocks, by id */
  const valueBlocks = new Map<number, { title?: string; value?: unknown }>();
  /** Stored values, by lowercased node uuid, then ident */
  const stored = new Map<string, Map<string, FakeValue[]>>();
  for (const [uuid, byIdent] of Object.entries(options.values ?? {})) {
    stored.set(uuid.toLowerCase(), new Map(Object.entries(byIdent)));
  }
  const storedOn = (uuid: string): Map<string, FakeValue[]> => {
    const key = uuid.toLowerCase();
    let map = stored.get(key);
    if (!map) stored.set(key, (map = new Map()));
    return map;
  };

  const answer = (value: unknown) => logseqResponse(value);
  const failure = (message: string) =>
    new Response(JSON.stringify({ error: message }), { status: 500 });
  const deletedAt = (deleted: boolean | undefined) => (deleted ? 1765238400000 : false);
  const bareType = (property: FakeProperty | undefined) =>
    (property?.type ?? ":default").replace(/^:/, "");

  /** Answers the queries the typed-value code issues, or undefined. */
  const valueQuery = (query: string): unknown[][] | undefined => {
    const set = setLiteral(query);
    const has = (item: string | number) => set.includes(item);

    if (query.includes("[:find ?ident ?p ?type ?cardinality ?deleted")) {
      return properties
        .filter((p) => has(p.ident))
        .map((p) => [
          p.ident,
          p.id,
          serializeKeyword(p.type ?? ":default"),
          serializeKeyword(p.cardinality ?? ":db.cardinality/one"),
          deletedAt(p.deleted),
        ]);
    }
    if (query.includes("[:find ?p ?t ?title") && query.includes(":logseq.property/classes")) {
      const live = query.includes("(not [?t :logseq.property/deleted-at _])");
      return properties
        .filter((p) => has(p.id))
        .flatMap((p) =>
          (p.allowedTagIds ?? []).flatMap((tagId) => {
            const t = nodes.find((n) => n.id === tagId);
            return t && !(live && t.deleted) ? [[p.id, t.id, t.title]] : [];
          })
        );
    }
    if (query.includes("[:find ?name ?p ?uuid ?title ?deleted ?ident")) {
      return nodes
        .filter((n) => n.page && has(n.title.toLowerCase()))
        .map((n) => [
          n.title.toLowerCase(),
          n.id,
          n.uuid,
          n.title,
          deletedAt(n.deleted),
          n.ident ?? "",
        ]);
    }
    if (query.includes("[:find ?uuid ?e ?title ?deleted")) {
      return nodes
        .filter((n) => has(n.uuid))
        .map((n) => [n.uuid, n.id, n.title, deletedAt(n.deleted)]);
    }
    if (query.includes("[:find ?uuid\n") && query.includes("[?pg :logseq.property/deleted-at _]")) {
      return nodes
        .filter((n) => has(n.uuid) && nodes.find((pg) => pg.id === n.pageId)?.deleted)
        .map((n) => [n.uuid]);
    }
    if (query.includes("[:find ?n ?t")) {
      return nodes.filter((n) => has(n.id)).flatMap((n) => (n.tagIds ?? []).map((t) => [n.id, t]));
    }
    if (query.includes("[:find ?t ?parent")) {
      return nodes.flatMap((n) => (n.extendsIds ?? []).map((parent) => [n.id, parent]));
    }
    if (query.includes("[:find ?name ?p ?uuid ?title ?day ?deleted")) {
      return nodes
        .filter((n) => n.journalDay !== undefined && has(n.title.toLowerCase()))
        .map((n) => [
          n.title.toLowerCase(),
          n.id,
          n.uuid,
          n.title,
          n.journalDay,
          deletedAt(n.deleted),
        ]);
    }
    if (query.includes("[:find ?day ?p ?uuid ?title ?deleted")) {
      return nodes
        .filter((n) => n.journalDay !== undefined && has(n.journalDay))
        .map((n) => [n.journalDay, n.id, n.uuid, n.title, deletedAt(n.deleted)]);
    }
    if (query.includes("[:find ?a-str ?v")) {
      const uuid = /\[\?e :block\/uuid #uuid "([^"]+)"\]/.exec(query)?.[1] ?? "";
      const byIdent = stored.get(uuid.toLowerCase()) ?? new Map<string, FakeValue[]>();
      const refs = query.includes("?title ?value");
      const skipPlaceholder = query.includes(
        "(not [?v :db/ident :logseq.property/empty-placeholder])"
      );
      return [...byIdent.entries()]
        .filter(([ident]) => has(ident))
        .flatMap(([ident, list]) =>
          list.flatMap((value): unknown[][] => {
            if ("scalar" in value) return refs ? [] : [[ident, value.scalar]];
            if (!refs) return [];
            if (skipPlaceholder && value.ref === PLACEHOLDER_ID) return [];
            const node = nodes.find((n) => n.id === value.ref);
            const block = valueBlocks.get(value.ref);
            return [[ident, value.ref, node?.title ?? block?.title ?? "", block?.value ?? ""]];
          })
        );
    }
    return undefined;
  };

  const fetchImpl = async (_url: string, init?: RequestInit): Promise<Response> => {
    const body = JSON.parse(init?.body as string) as { method: string; args: unknown[] };
    calls.push({ method: body.method, args: body.args });
    const refused = refusedQueryResponse(body.method, body.args);
    if (refused) return refused;

    switch (body.method) {
      case "logseq.Editor.checkCurrentIsDbGraph":
        return answer(true);

      case "logseq.DB.datascriptQuery": {
        const query = body.args[0] as string;
        if (repeatsInSet(query)) return failure("Set literal contains duplicate key");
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
        return answer(valueQuery(query) ?? []);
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

      case "logseq.Editor.upsertBlockProperty": {
        const [uuid, key, value, opts] = body.args as [
          string,
          string,
          unknown,
          { reset?: boolean } | undefined,
        ];
        if (options.dropWrites) return answer(null);
        const ident = `:${key}`;
        const property = properties.find((p) => p.ident === ident);
        const many = property?.cardinality === ":db.cardinality/many";
        if (!many && Array.isArray(value)) {
          return failure(`Property ${key} has cardinality \`one\` but passed multiple values`);
        }
        const map = storedOn(uuid);
        const reset = opts?.reset && !options.ignoreReset;
        const list = !many || reset ? [] : [...(map.get(ident) ?? [])];
        const type = bareType(property);
        for (const element of Array.isArray(value) ? value : [value]) {
          if (type === "checkbox" || type === "datetime") {
            list.push({ scalar: element });
          } else if (Number.isInteger(element) && type !== "number") {
            // Logseq reads a whole number for a ref-typed property as an entity id.
            if (!list.some((v) => "ref" in v && v.ref === element))
              list.push({ ref: element as number });
          } else {
            const id = nextValueId++;
            valueBlocks.set(
              id,
              type === "number" ? { value: element } : { title: String(element) }
            );
            list.push({ ref: id });
          }
        }
        map.set(ident, list);
        return answer(null);
      }

      case "logseq.Editor.removeBlockProperty": {
        const [uuid, key] = body.args as [string, string];
        const ident = `:${key}`;
        const map = storedOn(uuid);
        const fallback = properties.find((p) => p.ident === ident)?.defaultValueId;
        const current = map.get(ident) ?? [];
        const [only] = current;
        const isDefault =
          fallback !== undefined &&
          current.length === 1 &&
          only !== undefined &&
          "ref" in only &&
          only.ref === fallback;
        if (isDefault) map.set(ident, [{ ref: PLACEHOLDER_ID }]);
        else map.delete(ident);
        return answer(null);
      }

      case "logseq.Editor.createJournalPage": {
        const [iso] = body.args as [string];
        const id = nextId++;
        const journal = page(`Journal ${iso}`, id, {
          journalDay: Number(iso.replace(/-/g, "")),
        });
        nodes.push(journal);
        return answer({
          id,
          uuid: journal.uuid,
          name: journal.title.toLowerCase(),
          title: journal.title,
        });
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

  /** Stored values on a node, as `[ident, ref-or-scalar]` pairs, for assertions. */
  const valuesOn = (uuid: string) => storedOn(uuid);

  return { fetchImpl, calls, properties, nodes, valuesOn, valueBlocks };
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
        onUpsertNodes: () => logseqResponse("Added: {:property 1}."),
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
          return logseqResponse("Added: {:property 1}.");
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

    it("reads back two keys for one new property without repeating its ident", async () => {
      // Logseq parses a query as EDN, and the EDN set reader refuses a repeated
      // element; the fake refuses it the same way.
      const { fetchImpl, calls } = fakeGraph([], { responses: pageResponses(() => ({})) });
      global.fetch = fetchImpl as typeof fetch;

      const result = await ops.updatePageProperties({
        pageName: "Alice",
        properties: { Nickname: "Al", nickname: "Al" },
      });

      expect(calls.filter((c) => c.method === "logseq.Editor.upsertNodes")).toHaveLength(1);
      expect(result.unwritten).toEqual([]);
      const queries = calls
        .filter((c) => c.method === "logseq.DB.datascriptQuery")
        .map((c) => c.args[0] as string);
      expect(queries.some((q) => q.includes("[:find ?a-str ?v"))).toBe(true);
      expect(queries.filter(repeatsInSet)).toEqual([]);
    });

    it("reads an existing property named by two keys without repeating its ident", async () => {
      const { fetchImpl, calls } = fakeGraph([user("Team", 10)], {
        responses: pageResponses(() => ({})),
      });
      global.fetch = fetchImpl as typeof fetch;

      const result = await ops.updatePageProperties({
        pageName: "Alice",
        properties: { Team: "A", team: "B" },
      });

      const sets = calls.filter((c) => c.method === "logseq.Editor.upsertBlockProperty");
      expect(sets.map((c) => c.args.slice(1))).toEqual([
        ["user.property/team-Ab3k9QpZ", "A"],
        ["user.property/team-Ab3k9QpZ", "B"],
      ]);
      // Both land on one single-valued property, so the first value is gone.
      expect(result.unwritten).toEqual(["Team"]);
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

  describe("typed values", () => {
    const MEMBER_OF = "user.property/memberof-Ab3k9QpZ";
    const nodeProperty = (title: string, id: number, extra: Partial<FakeProperty> = {}) => ({
      ...user(title, id),
      type: ":node",
      ...extra,
    });
    const MANY = { cardinality: ":db.cardinality/many" };
    const writes = (calls: Array<{ method: string; args: unknown[] }>) =>
      calls.filter((c) => c.method === "logseq.Editor.upsertBlockProperty").map((c) => c.args);
    const called = (calls: Array<{ method: string }>, method: string) =>
      calls.some((c) => c.method === `logseq.Editor.${method}`);
    const setOn = (pageName: string, properties: Record<string, PropertyValueInput>) =>
      ops.updatePageProperties({ pageName, properties });

    describe("node properties", () => {
      it("writes a page title as the page's entity id and reads it back by entity", async () => {
        // Logseq would store the title as a text value block, not a link.
        const { fetchImpl, calls } = fakeGraph([nodeProperty("memberOf", 10)], {
          nodes: [page("MLOps", 50)],
          responses: pageResponses(() => ({})),
        });
        global.fetch = fetchImpl as typeof fetch;

        const result = await setOn("Alice", { memberOf: "MLOps" });

        expect(writes(calls)).toEqual([[PAGE_UUID, MEMBER_OF, 50]]);
        expect(result.unwritten).toEqual([]);
        expect(result.changed).toBe(1);
      });

      it.each([
        ["a lower-case title", "mlops"],
        ["a [[link]]", "[[MLOps]]"],
        ["a uuid", nodeUuid(50)],
        ["an upper-case uuid", nodeUuid(50).toUpperCase()],
        ["a [[uuid]] link", `[[${nodeUuid(50)}]]`],
        ["a ((uuid)) from get_page", `((${nodeUuid(50)}))`],
      ])("accepts %s and counts it as stored", async (_label, value) => {
        const { fetchImpl, calls } = fakeGraph([nodeProperty("memberOf", 10)], {
          nodes: [page("MLOps", 50)],
          responses: pageResponses(() => ({})),
        });
        global.fetch = fetchImpl as typeof fetch;

        const result = await setOn("Alice", { memberOf: value });

        expect(writes(calls)).toEqual([[PAGE_UUID, MEMBER_OF, 50]]);
        // Comparing the stored title with the text sent would fail here.
        expect(result.unwritten).toEqual([]);
      });

      it("accepts a block uuid", async () => {
        const { fetchImpl, calls } = fakeGraph([nodeProperty("memberOf", 10)], {
          nodes: [page("Notes", 40), { id: 41, uuid: nodeUuid(41), title: "a task", pageId: 40 }],
          responses: pageResponses(() => ({})),
        });
        global.fetch = fetchImpl as typeof fetch;

        await setOn("Alice", { memberOf: nodeUuid(41) });

        expect(writes(calls)).toEqual([[PAGE_UUID, MEMBER_OF, 41]]);
      });

      it("writes every value of a many-valued property and replaces the old ones", async () => {
        const { fetchImpl, calls, valuesOn } = fakeGraph([nodeProperty("memberOf", 10, MANY)], {
          nodes: [page("MLOps", 50), page("SRE", 51), page("Data", 52)],
          values: { [PAGE_UUID]: { [`:${MEMBER_OF}`]: [{ ref: 52 }] } },
          responses: pageResponses(() => ({})),
        });
        global.fetch = fetchImpl as typeof fetch;

        const result = await setOn("Alice", { memberOf: ["MLOps", "[[SRE]]", "mlops"] });

        // Repeats of one page are written once.
        expect(writes(calls)).toEqual([[PAGE_UUID, MEMBER_OF, [50, 51], { reset: true }]]);
        expect(valuesOn(PAGE_UUID).get(`:${MEMBER_OF}`)).toEqual([{ ref: 50 }, { ref: 51 }]);
        expect(result.unwritten).toEqual([]);
      });

      it("writes a one-element array to a single-valued property as a scalar", async () => {
        // Logseq refuses any array for a single-valued property, even [x].
        const { fetchImpl, calls } = fakeGraph([nodeProperty("memberOf", 10)], {
          nodes: [page("MLOps", 50)],
          responses: pageResponses(() => ({})),
        });
        global.fetch = fetchImpl as typeof fetch;

        const result = await setOn("Alice", { memberOf: ["MLOps"] });

        expect(writes(calls)).toEqual([[PAGE_UUID, MEMBER_OF, 50]]);
        expect(result.unwritten).toEqual([]);
      });

      it("does not split a title on commas", async () => {
        const { fetchImpl, calls } = fakeGraph([nodeProperty("memberOf", 10, MANY)], {
          nodes: [page("Smith, John", 50), page("Smith", 51), page("John", 52)],
          responses: pageResponses(() => ({})),
        });
        global.fetch = fetchImpl as typeof fetch;

        await setOn("Alice", { memberOf: "Smith, John" });

        expect(writes(calls)).toEqual([[PAGE_UUID, MEMBER_OF, [50], { reset: true }]]);
      });

      it("refuses several values for a single-valued property", async () => {
        const { fetchImpl, calls } = fakeGraph([nodeProperty("memberOf", 10)], {
          nodes: [page("MLOps", 50), page("SRE", 51)],
          responses: pageResponses(() => ({})),
        });
        global.fetch = fetchImpl as typeof fetch;

        const error = await setOn("Alice", { memberOf: ["MLOps", "SRE"] }).catch((e: unknown) => e);

        expect(error).toBeInstanceOf(LogseqValidationError);
        expect((error as Error).message).toMatch(
          /memberOf: takes a single value, but 2 were given/
        );
        expect(called(calls, "upsertBlockProperty")).toBe(false);
      });

      it("names every unresolved value in one error and writes or creates nothing", async () => {
        const { fetchImpl, calls } = fakeGraph(
          [nodeProperty("memberOf", 10, MANY), nodeProperty("Manager", 11)],
          {
            nodes: [page("MLOps", 50), page("Old Team", 51, { deleted: true })],
            responses: pageResponses(() => ({})),
          }
        );
        global.fetch = fetchImpl as typeof fetch;

        const error = await setOn("Alice", {
          Nickname: "Al",
          memberOf: ["MLOps", "Nope", "Old Team"],
          Manager: nodeUuid(77),
        }).catch((e: unknown) => e);

        expect(error).toBeInstanceOf(LogseqValidationError);
        const message = (error as Error).message;
        expect(message).toMatch(/^Nothing was written/);
        expect(message).toContain('memberOf: no page titled "Nope"');
        expect(message).toContain('memberOf: page "Old Team" is in the recycle bin');
        expect(message).toContain(`Manager: no page or block has uuid ${nodeUuid(77)}`);
        // No implicit pages, no new "Nickname" property, no values.
        expect(called(calls, "createPage")).toBe(false);
        expect(called(calls, "upsertNodes")).toBe(false);
        expect(called(calls, "upsertBlockProperty")).toBe(false);
      });

      it.each([
        ["a uuid", nodeUuid(51)],
        ["a [[uuid]] link", `[[${nodeUuid(51)}]]`],
        ["a ((uuid)) reference", `((${nodeUuid(51)}))`],
      ])("refuses a recycled page given as %s", async (_label, value) => {
        const { fetchImpl, calls } = fakeGraph([nodeProperty("memberOf", 10)], {
          nodes: [page("Old Team", 51, { deleted: true })],
          responses: pageResponses(() => ({})),
        });
        global.fetch = fetchImpl as typeof fetch;

        await expect(setOn("Alice", { memberOf: value })).rejects.toThrow(
          /memberOf: "Old Team" \(uuid .*\) is in the recycle bin/
        );
        expect(called(calls, "upsertBlockProperty")).toBe(false);
      });

      it("refuses a block on a recycled page", async () => {
        const { fetchImpl, calls } = fakeGraph([nodeProperty("memberOf", 10)], {
          nodes: [
            page("Gone", 40, { deleted: true }),
            { id: 41, uuid: nodeUuid(41), title: "a task", pageId: 40 },
          ],
          responses: pageResponses(() => ({})),
        });
        global.fetch = fetchImpl as typeof fetch;

        await expect(setOn("Alice", { memberOf: nodeUuid(41) })).rejects.toThrow(
          /"a task" \(uuid .*\) is in the recycle bin/
        );
        expect(called(calls, "upsertBlockProperty")).toBe(false);
      });

      describe("allowed tags", () => {
        const TEAM = 70;
        const SQUAD = 71; // extends Team
        const PERSON = 72;
        const graph = (nodes: FakeNode[]) =>
          fakeGraph([nodeProperty("memberOf", 10, { ...MANY, allowedTagIds: [TEAM] })], {
            nodes: [
              tag("Team", TEAM),
              tag("Squad", SQUAD, [TEAM]),
              tag("Person", PERSON),
              ...nodes,
            ],
            responses: pageResponses(() => ({})),
          });

        it("accepts a page carrying the tag, or a tag that extends it at any depth", async () => {
          const { fetchImpl, calls, nodes } = graph([
            page("MLOps", 50, { tagIds: [TEAM] }),
            page("Platform", 51, { tagIds: [SQUAD] }),
            page("Infra", 52, { tagIds: [73] }),
          ]);
          nodes.push(tag("Chapter", 73, [SQUAD]));
          global.fetch = fetchImpl as typeof fetch;

          const result = await setOn("Alice", { memberOf: ["MLOps", "Platform", "Infra"] });

          expect(writes(calls)).toEqual([[PAGE_UUID, MEMBER_OF, [50, 51, 52], { reset: true }]]);
          expect(result.unwritten).toEqual([]);
        });

        it("refuses a page without the tag, naming the tag", async () => {
          const { fetchImpl, calls } = graph([page("Bob", 50, { tagIds: [PERSON] })]);
          global.fetch = fetchImpl as typeof fetch;

          await expect(setOn("Alice", { memberOf: "Bob" })).rejects.toThrow(
            /memberOf: page "Bob" is not tagged #Team \(or a tag that extends one\)/
          );
          expect(called(calls, "upsertBlockProperty")).toBe(false);
        });

        it("refuses a block uuid without the tag", async () => {
          const { fetchImpl } = graph([
            page("Notes", 40),
            { id: 41, uuid: nodeUuid(41), title: "a task", pageId: 40, tagIds: [PERSON] },
          ]);
          global.fetch = fetchImpl as typeof fetch;

          await expect(setOn("Alice", { memberOf: nodeUuid(41) })).rejects.toThrow(
            /"a task" \(uuid .*\) is not tagged #Team/
          );
        });

        it("does not count a recycled allowed tag", async () => {
          const GUILD = 74;
          const { fetchImpl, calls } = fakeGraph(
            [nodeProperty("memberOf", 10, { ...MANY, allowedTagIds: [TEAM, GUILD] })],
            {
              nodes: [
                tag("Team", TEAM),
                { ...tag("Guild", GUILD), deleted: true },
                page("Legacy", 50, { tagIds: [GUILD] }),
              ],
              responses: pageResponses(() => ({})),
            }
          );
          global.fetch = fetchImpl as typeof fetch;

          const error = await setOn("Alice", { memberOf: "Legacy" }).catch((e: unknown) => e);

          expect((error as Error).message).toMatch(
            /memberOf: page "Legacy" is not tagged #Team \(or a tag that extends one\)/
          );
          expect((error as Error).message).not.toContain("#Guild");
          expect(called(calls, "upsertBlockProperty")).toBe(false);
        });

        it("picks the one page with the tag when several share a title", async () => {
          const { fetchImpl, calls } = graph([
            page("Apple", 50, { tagIds: [PERSON] }),
            page("Apple", 51, { tagIds: [SQUAD] }),
          ]);
          global.fetch = fetchImpl as typeof fetch;

          await setOn("Alice", { memberOf: "Apple" });

          expect(writes(calls)).toEqual([[PAGE_UUID, MEMBER_OF, [51], { reset: true }]]);
        });
      });

      it("refuses a title that names several pages, listing their uuids", async () => {
        const { fetchImpl, calls } = fakeGraph([nodeProperty("memberOf", 10)], {
          nodes: [page("Apple", 50), page("Apple", 51)],
          responses: pageResponses(() => ({})),
        });
        global.fetch = fetchImpl as typeof fetch;

        const error = await setOn("Alice", { memberOf: "Apple" }).catch((e: unknown) => e);

        expect((error as Error).message).toMatch(/"Apple" is ambiguous: 2 pages/);
        expect((error as Error).message).toContain(nodeUuid(50));
        expect((error as Error).message).toContain(nodeUuid(51));
        expect(called(calls, "upsertBlockProperty")).toBe(false);
      });

      it("prefers a content page over a tag with the same title", async () => {
        const { fetchImpl, calls } = fakeGraph([nodeProperty("memberOf", 10)], {
          nodes: [tag("Platform", 70), page("Platform", 50)],
          responses: pageResponses(() => ({})),
        });
        global.fetch = fetchImpl as typeof fetch;

        await setOn("Alice", { memberOf: "Platform" });

        expect(writes(calls)).toEqual([[PAGE_UUID, MEMBER_OF, 50]]);
      });

      it("refuses a page as its own property value", async () => {
        // Logseq refuses it too, but as a UI notification.
        const { fetchImpl, calls } = fakeGraph([nodeProperty("memberOf", 10)], {
          nodes: [page("Alice", 1, { uuid: PAGE_UUID })],
          responses: pageResponses(() => ({})),
        });
        global.fetch = fetchImpl as typeof fetch;

        await expect(setOn("Alice", { memberOf: "alice" })).rejects.toThrow(
          /memberOf: a page or block cannot be a property value of itself/
        );
        expect(called(calls, "upsertBlockProperty")).toBe(false);
      });

      it("reports a node value that did not land on the page it was resolved to", async () => {
        const { fetchImpl } = fakeGraph([nodeProperty("memberOf", 10)], {
          nodes: [page("MLOps", 50)],
          responses: pageResponses(() => ({})),
          dropWrites: true,
        });
        global.fetch = fetchImpl as typeof fetch;

        const result = await setOn("Alice", { memberOf: "MLOps" });

        expect(result.unwritten).toEqual(["memberOf"]);
        expect(result.changed).toBe(0);
      });

      it("reports a many-valued property that kept a value it should have dropped", async () => {
        // If Logseq ignored `reset`, the old value would stay next to the new one.
        const { fetchImpl, valuesOn } = fakeGraph([nodeProperty("memberOf", 10, MANY)], {
          nodes: [page("MLOps", 50), page("Data", 52)],
          values: { [PAGE_UUID]: { [`:${MEMBER_OF}`]: [{ ref: 52 }] } },
          responses: pageResponses(() => ({})),
          ignoreReset: true,
        });
        global.fetch = fetchImpl as typeof fetch;

        const result = await setOn("Alice", { memberOf: "MLOps" });

        expect(valuesOn(PAGE_UUID).get(`:${MEMBER_OF}`)).toEqual([{ ref: 52 }, { ref: 50 }]);
        expect(result.unwritten).toEqual(["memberOf"]);
      });

      it("counts a link moved to another page with the same title as a change", async () => {
        const { fetchImpl, valuesOn } = fakeGraph([nodeProperty("memberOf", 10)], {
          nodes: [page("Apple", 50, { tagIds: [70] }), page("Apple", 51), tag("Company", 70)],
          values: { [PAGE_UUID]: { [`:${MEMBER_OF}`]: [{ ref: 51 }] } },
          responses: pageResponses(() => ({})),
        });
        global.fetch = fetchImpl as typeof fetch;

        const result = await setOn("Alice", { memberOf: nodeUuid(50) });

        expect(valuesOn(PAGE_UUID).get(`:${MEMBER_OF}`)).toEqual([{ ref: 50 }]);
        expect(result.changed).toBe(1);
        expect(result.unwritten).toEqual([]);
      });

      it("reports a node value stored as a different page with the same title", async () => {
        // A title comparison would call this stored.
        const { fetchImpl, valuesOn } = fakeGraph([nodeProperty("memberOf", 10)], {
          nodes: [page("Apple", 50, { tagIds: [70] }), page("Apple", 51), tag("Company", 70)],
          responses: pageResponses(() => ({})),
          dropWrites: true,
        });
        valuesOn(PAGE_UUID).set(`:${MEMBER_OF}`, [{ ref: 51 }]);
        global.fetch = fetchImpl as typeof fetch;

        const result = await setOn("Alice", { memberOf: nodeUuid(50) });

        expect(result.unwritten).toEqual(["memberOf"]);
      });
    });

    describe("date properties", () => {
      const dateProperty = (extra: Partial<FakeProperty> = {}) => ({
        ...user("Started", 12),
        type: ":date",
        ...extra,
      });
      const STARTED = "user.property/started-Ab3k9QpZ";

      it("links an existing journal page", async () => {
        const { fetchImpl, calls } = fakeGraph([dateProperty()], {
          nodes: [page("Dec 9th, 2026", 60, { journalDay: 20261209 })],
          responses: pageResponses(() => ({})),
        });
        global.fetch = fetchImpl as typeof fetch;

        const result = await setOn("Alice", { Started: "2026-12-09" });

        expect(writes(calls)).toEqual([[PAGE_UUID, STARTED, 60]]);
        expect(called(calls, "createJournalPage")).toBe(false);
        expect(result.unwritten).toEqual([]);
      });

      it("creates a missing journal page first, then links it", async () => {
        const { fetchImpl, calls, nodes } = fakeGraph([dateProperty(MANY)], {
          nodes: [page("Dec 9th, 2026", 60, { journalDay: 20261209 })],
          responses: pageResponses(() => ({})),
        });
        global.fetch = fetchImpl as typeof fetch;

        const result = await setOn("Alice", { Started: ["2026-12-09", "2026-12-10"] });

        const created = calls.filter((c) => c.method === "logseq.Editor.createJournalPage");
        expect(created.map((c) => c.args)).toEqual([["2026-12-10"]]);
        const journal = nodes.find((n) => n.journalDay === 20261210);
        expect(writes(calls)).toEqual([[PAGE_UUID, STARTED, [60, journal?.id], { reset: true }]]);
        expect(result.unwritten).toEqual([]);
      });

      it.each(["12/09/2026", "2026-02-30", "2026-13-01", "tomorrow"])(
        "refuses %s without creating a journal",
        async (value) => {
          const { fetchImpl, calls } = fakeGraph([dateProperty()], {
            responses: pageResponses(() => ({})),
          });
          global.fetch = fetchImpl as typeof fetch;

          await expect(setOn("Alice", { Started: value })).rejects.toThrow(
            /Started: .* is not a date - use YYYY-MM-DD/
          );
          expect(called(calls, "createJournalPage")).toBe(false);
          expect(called(calls, "upsertBlockProperty")).toBe(false);
        }
      );

      // get_page renders a date value as its journal's title, `[[Dec 9th, 2026]]`.
      it.each(["Dec 9th, 2026", "[[Dec 9th, 2026]]", " [[dec 9th, 2026]] ", "[[2026-12-09]]"])(
        "links the existing journal page given as %j, as reads render it",
        async (value) => {
          const { fetchImpl, calls } = fakeGraph([dateProperty()], {
            nodes: [page("Dec 9th, 2026", 60, { journalDay: 20261209 })],
            responses: pageResponses(() => ({})),
          });
          global.fetch = fetchImpl as typeof fetch;

          const result = await setOn("Alice", { Started: value });

          expect(writes(calls)).toEqual([[PAGE_UUID, STARTED, 60]]);
          expect(called(calls, "createJournalPage")).toBe(false);
          expect(result.unwritten).toEqual([]);
        }
      );

      it.each([
        ["a title no journal has", "Dec 10th, 2026", /is not a date - use YYYY-MM-DD or the title/],
        ["a page that is no journal", "[[Alice]]", /is not a date - use YYYY-MM-DD or the title/],
        ["a recycled journal", "Dec 8th, 2026", /"Dec 8th, 2026" is in the recycle bin/],
      ])("refuses %s, creating nothing", async (_label, value, message) => {
        const { fetchImpl, calls } = fakeGraph([dateProperty()], {
          nodes: [
            page("Alice", 61),
            page("Dec 8th, 2026", 62, { journalDay: 20261208, deleted: true }),
          ],
          responses: pageResponses(() => ({})),
        });
        global.fetch = fetchImpl as typeof fetch;

        await expect(setOn("Alice", { Started: value })).rejects.toThrow(message);
        expect(called(calls, "createJournalPage")).toBe(false);
        expect(called(calls, "upsertBlockProperty")).toBe(false);
      });

      it("refuses a journal page given its own date", async () => {
        // Logseq's self-value check covers every ref type, date included, and
        // reports it as a UI notification.
        const { fetchImpl, calls } = fakeGraph([dateProperty()], {
          nodes: [page("Dec 9th, 2026", 60, { uuid: PAGE_UUID, journalDay: 20261209 })],
          responses: pageResponses(() => ({})),
        });
        global.fetch = fetchImpl as typeof fetch;

        await expect(setOn("Dec 9th, 2026", { Started: "2026-12-09" })).rejects.toThrow(
          /Started: a page or block cannot be a property value of itself/
        );
        expect(called(calls, "upsertBlockProperty")).toBe(false);
      });

      it("refuses a date whose journal page is in the recycle bin", async () => {
        const { fetchImpl, calls } = fakeGraph([dateProperty()], {
          nodes: [page("Dec 9th, 2026", 60, { journalDay: 20261209, deleted: true })],
          responses: pageResponses(() => ({})),
        });
        global.fetch = fetchImpl as typeof fetch;

        await expect(setOn("Alice", { Started: "2026-12-09" })).rejects.toThrow(
          /the journal page for 2026-12-09 is in the recycle bin/
        );
        expect(called(calls, "createJournalPage")).toBe(false);
      });
    });

    describe("checkbox, number and text properties", () => {
      const checkbox = { ...user("Active", 13), type: ":checkbox" };
      const number = { ...user("Level", 14), type: ":number" };
      const text = user("Nickname", 15);
      const datetime = { ...user("Due", 16), type: ":datetime" };

      it.each([
        [true, true],
        ["true", true],
        [" FALSE ", false],
        [false, false],
      ])("writes the checkbox value %j as %j", async (value, expected) => {
        const { fetchImpl, calls } = fakeGraph([checkbox], {
          responses: pageResponses(() => ({})),
        });
        global.fetch = fetchImpl as typeof fetch;

        const result = await setOn("Alice", { Active: value });

        expect(writes(calls)).toEqual([[PAGE_UUID, "user.property/active-Ab3k9QpZ", expected]]);
        expect(result.unwritten).toEqual([]);
      });

      it("counts an unchecked checkbox that reads back as no value as stored", async () => {
        const { fetchImpl } = fakeGraph([checkbox], {
          responses: pageResponses(() => ({})),
          dropWrites: true,
        });
        global.fetch = fetchImpl as typeof fetch;

        expect((await setOn("Alice", { Active: false })).unwritten).toEqual([]);
        expect((await setOn("Alice", { Active: true })).unwritten).toEqual(["Active"]);
      });

      it.each([
        [3, 3],
        ["3", 3],
        [" -1.5e2 ", -150],
      ])("writes the number %j as %j", async (value, expected) => {
        const { fetchImpl, calls } = fakeGraph([number], {
          responses: pageResponses(() => ({})),
        });
        global.fetch = fetchImpl as typeof fetch;

        const result = await setOn("Alice", { Level: value });

        expect(writes(calls)).toEqual([[PAGE_UUID, "user.property/level-Ab3k9QpZ", expected]]);
        expect(result.unwritten).toEqual([]);
      });

      it.each([
        [1765238400000, 1765238400000],
        ["1765238400000", 1765238400000],
        // The forms reads render: UTC midnight as a date, anything else in UTC.
        ["2026-12-09", Date.UTC(2026, 11, 9)],
        ["2026-12-09T15:30Z", Date.UTC(2026, 11, 9, 15, 30)],
        // Other ISO 8601 spellings of an instant.
        ["2026-12-09T16:30+01:00", Date.UTC(2026, 11, 9, 15, 30)],
        ["2026-12-09T10:30-0500", Date.UTC(2026, 11, 9, 15, 30)],
        ["2026-12-09 15:30:45.5z", Date.UTC(2026, 11, 9, 15, 30, 45, 500)],
      ])("writes the datetime %j as epoch milliseconds", async (value, expected) => {
        const { fetchImpl, calls } = fakeGraph([datetime], {
          responses: pageResponses(() => ({})),
        });
        global.fetch = fetchImpl as typeof fetch;

        const result = await setOn("Alice", { Due: value });

        expect(writes(calls)).toEqual([[PAGE_UUID, "user.property/due-Ab3k9QpZ", expected]]);
        expect(result.unwritten).toEqual([]);
      });

      it.each([
        ["Level", "high", /Level: "high" is not a number/],
        ["Level", "0x10", /Level: "0x10" is not a number/],
        ["Level", true, /Level: true is not a number/],
        // Infinity would go over JSON as null, which removes the property.
        ["Level", "1e400", /Level: "1e400" is not a number/],
        ["Level", "-1e400", /Level: "-1e400" is not a number/],
        ["Active", "yes", /Active: "yes" is not true or false/],
        ["Active", 1, /Active: 1 is not true or false/],
        ["Due", "next friday", /Due: "next friday" is not a datetime - use YYYY-MM-DD/],
        ["Due", "2026-12-09T15:30", /Due: "2026-12-09T15:30" has no time zone - add Z/],
        ["Due", "2026-12-09T24:00Z", /Due: "2026-12-09T24:00Z" is not a valid date and time/],
        ["Due", "2026-02-30T10:00Z", /Due: "2026-02-30T10:00Z" is not a valid date and time/],
        ["Due", "1e400", /Due: "1e400" is not a datetime/],
        ["Due", true, /Due: true is not a datetime/],
      ])("refuses %s = %j", async (key, value, message) => {
        const { fetchImpl, calls } = fakeGraph([checkbox, number, datetime], {
          responses: pageResponses(() => ({})),
        });
        global.fetch = fetchImpl as typeof fetch;

        await expect(setOn("Alice", { [key]: value })).rejects.toThrow(message);
        expect(called(calls, "upsertBlockProperty")).toBe(false);
      });

      it("sends a number or boolean to a text property as text", async () => {
        // A whole number would otherwise be read as the :db/id of an entity to link.
        const { fetchImpl, calls } = fakeGraph([text], { responses: pageResponses(() => ({})) });
        global.fetch = fetchImpl as typeof fetch;

        const result = await setOn("Alice", { Nickname: 42 });

        expect(writes(calls)).toEqual([[PAGE_UUID, "user.property/nickname-Ab3k9QpZ", "42"]]);
        expect(result.unwritten).toEqual([]);
      });

      it("clears a property with an empty string by removing it", async () => {
        const { fetchImpl, calls, valuesOn, valueBlocks } = fakeGraph([text], {
          responses: pageResponses(() => ({})),
        });
        valueBlocks.set(4000, { title: "Al" });
        valuesOn(PAGE_UUID).set(":user.property/nickname-Ab3k9QpZ", [{ ref: 4000 }]);
        global.fetch = fetchImpl as typeof fetch;

        const result = await setOn("Alice", { Nickname: "" });

        const removes = calls.filter((c) => c.method === "logseq.Editor.removeBlockProperty");
        expect(removes.map((c) => c.args)).toEqual([
          [PAGE_UUID, "user.property/nickname-Ab3k9QpZ"],
        ]);
        expect(called(calls, "upsertBlockProperty")).toBe(false);
        expect(result.changed).toBe(1);
        expect(result.unwritten).toEqual([]);
      });

      it("counts a clear that leaves the empty placeholder as a clear", async () => {
        // remove-block-property! puts the placeholder in place of a value that
        // is the property's default instead of removing it.
        const mood = { ...user("Mood", 17), defaultValueId: 4100 };
        const { fetchImpl, valuesOn, valueBlocks } = fakeGraph([mood], {
          responses: pageResponses(() => ({})),
        });
        valueBlocks.set(4100, { title: "fine" });
        valuesOn(PAGE_UUID).set(":user.property/mood-Ab3k9QpZ", [{ ref: 4100 }]);
        global.fetch = fetchImpl as typeof fetch;

        const result = await setOn("Alice", { Mood: "" });

        expect(valuesOn(PAGE_UUID).get(":user.property/mood-Ab3k9QpZ")).toEqual([
          { ref: PLACEHOLDER_ID },
        ]);
        expect(result.unwritten).toEqual([]);
        expect(result.changed).toBe(1);
      });

      it("does not count rewriting the stored text as a change", async () => {
        // Logseq stores every text write in a new value block, so ids differ.
        const { fetchImpl, valuesOn, valueBlocks } = fakeGraph([text], {
          responses: pageResponses(() => ({})),
        });
        valueBlocks.set(4000, { title: "Al" });
        valuesOn(PAGE_UUID).set(":user.property/nickname-Ab3k9QpZ", [{ ref: 4000 }]);
        global.fetch = fetchImpl as typeof fetch;

        const result = await setOn("Alice", { Nickname: "Al" });

        expect(valuesOn(PAGE_UUID).get(":user.property/nickname-Ab3k9QpZ")).not.toEqual([
          { ref: 4000 },
        ]);
        expect(result.changed).toBe(0);
        expect(result.unwritten).toEqual([]);
      });

      it.each([
        ["ignored the reset", { ignoreReset: true }],
        ["dropped the write", { dropWrites: true }],
      ])(
        "reports a many-valued text property holding an extra value when Logseq %s",
        async (_label, behaviour) => {
          const { fetchImpl, valuesOn, valueBlocks } = fakeGraph([{ ...text, ...MANY }], {
            responses: pageResponses(() => ({})),
            ...behaviour,
          });
          valueBlocks.set(4000, { title: "Al" });
          valueBlocks.set(4001, { title: "Old" });
          valuesOn(PAGE_UUID).set(":user.property/nickname-Ab3k9QpZ", [
            { ref: 4000 },
            { ref: 4001 },
          ]);
          global.fetch = fetchImpl as typeof fetch;

          const result = await setOn("Alice", { Nickname: ["Al"] });

          expect(result.unwritten).toEqual(["Nickname"]);
        }
      );

      it("does not create a property just to clear it", async () => {
        const { fetchImpl, calls } = fakeGraph([], { responses: pageResponses(() => ({})) });
        global.fetch = fetchImpl as typeof fetch;

        const result = await setOn("Alice", { Nickname: "" });

        expect(called(calls, "upsertNodes")).toBe(false);
        expect(called(calls, "removeBlockProperty")).toBe(false);
        expect(result.unwritten).toEqual([]);
      });

      it("refuses several values for a property it would create", async () => {
        // A new property is single-valued text.
        const { fetchImpl, calls } = fakeGraph([], { responses: pageResponses(() => ({})) });
        global.fetch = fetchImpl as typeof fetch;

        await expect(setOn("Alice", { Nickname: ["Al", "Ali"] })).rejects.toThrow(
          /Nickname: takes a single value/
        );
        expect(called(calls, "upsertNodes")).toBe(false);
      });

      it("writes several text values to a many-valued text property", async () => {
        const { fetchImpl, calls } = fakeGraph([{ ...text, ...MANY }], {
          responses: pageResponses(() => ({})),
        });
        global.fetch = fetchImpl as typeof fetch;

        const result = await setOn("Alice", { Nickname: ["Al", "Ali, the Great"] });

        expect(writes(calls)).toEqual([
          [PAGE_UUID, "user.property/nickname-Ab3k9QpZ", ["Al", "Ali, the Great"], { reset: true }],
        ]);
        expect(result.unwritten).toEqual([]);
      });
    });

    it("writes a built-in schema type exactly as given", async () => {
      // :block/alias is a :page property; its values were never converted.
      const alias = {
        id: 5,
        uuid: "00000000-0000-4000-8000-000000000005",
        ident: ":block/alias",
        title: "Alias",
        type: ":page",
        cardinality: ":db.cardinality/many",
      };
      const { fetchImpl, calls } = fakeGraph([alias], { responses: pageResponses(() => ({})) });
      global.fetch = fetchImpl as typeof fetch;

      const result = await setOn("Alice", { Alias: ["Al", "Ally"] });

      expect(writes(calls)).toEqual([[PAGE_UUID, "block/alias", ["Al", "Ally"]]]);
      expect(result.unwritten).toEqual([]);
    });

    it("re-reads the property index when a cached property has since been recycled", async () => {
      const { fetchImpl, calls, properties } = fakeGraph([user("Team", 10)], {
        responses: pageResponses(() => ({})),
      });
      global.fetch = fetchImpl as typeof fetch;

      expect(await ops.resolvePropertyIdent("Team")).toBe(":user.property/team-Ab3k9QpZ");
      // Someone deletes "Team" in the Logseq UI.
      properties[0] = { ...user("Team", 10), deleted: true };

      await setOn("Alice", { Team: "Platform" });

      expect(writes(calls)).toEqual([[PAGE_UUID, "user.property/team-Zq8x2LmN", "Platform"]]);
    });

    describe("on pages and blocks being created or updated", () => {
      const graph = () =>
        fakeGraph([nodeProperty("memberOf", 10)], {
          nodes: [page("MLOps", 50)],
          responses: {
            "logseq.Editor.getPage": null,
            "logseq.Editor.createPage": { id: 2, uuid: nodeUuid(2), name: "bob", title: "Bob" },
            "logseq.Editor.appendBlockInPage": { id: 3, uuid: nodeUuid(3), title: "hi" },
          },
        });

      it("checks values before creating the page", async () => {
        const { fetchImpl, calls } = graph();
        global.fetch = fetchImpl as typeof fetch;

        await expect(
          ops.createPage({ pageName: "Bob", properties: { memberOf: "Nope" } })
        ).rejects.toThrow(/no page titled "Nope"/);
        expect(called(calls, "createPage")).toBe(false);
      });

      it("writes node values onto a new page", async () => {
        const { fetchImpl, calls } = graph();
        global.fetch = fetchImpl as typeof fetch;

        await ops.createPage({ pageName: "Bob", properties: { memberOf: "[[MLOps]]" } });

        expect(writes(calls)).toEqual([[nodeUuid(2), MEMBER_OF, 50]]);
      });

      it("checks values before creating the block, then writes them onto it", async () => {
        const { fetchImpl, calls } = graph();
        global.fetch = fetchImpl as typeof fetch;

        await expect(
          ops.createBlock({ pageName: "Notes", content: "hi", properties: { memberOf: "Nope" } })
        ).rejects.toThrow(/no page titled "Nope"/);
        expect(called(calls, "appendBlockInPage")).toBe(false);

        await ops.createBlock({
          pageName: "Notes",
          content: "hi",
          properties: { memberOf: "MLOps" },
        });
        expect(writes(calls)).toEqual([[nodeUuid(3), MEMBER_OF, 50]]);
      });

      it("checks values before changing a block's text", async () => {
        const { fetchImpl, calls } = graph();
        global.fetch = fetchImpl as typeof fetch;

        await expect(
          ops.updateBlock({ uuid: BLOCK_UUID, content: "new", properties: { memberOf: "Nope" } })
        ).rejects.toThrow(/no page titled "Nope"/);
        expect(called(calls, "updateBlock")).toBe(false);

        await ops.updateBlock({ uuid: BLOCK_UUID, properties: { memberOf: "mlops" } });
        expect(writes(calls)).toEqual([[BLOCK_UUID, MEMBER_OF, 50]]);
      });
    });
  });
});
