import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { LogseqClient } from "../logseq-client.js";
import { LogseqOperations } from "../operations/index.js";
import { tagNamespace } from "../operations/schema.js";
import { LogseqApiError, LogseqNotFoundError, LogseqValidationError } from "../errors.js";
import { logseqResponse, refusedQueryResponse } from "./mocks.js";

// =============================================================================
// Fake graph
// =============================================================================

interface FakeTag {
  id: number;
  uuid: string;
  ident: string;
  title: string;
  parentIds: number[];
  propertyIds: number[];
  description?: string;
  deleted?: boolean;
}

interface FakeProperty {
  id: number;
  uuid: string;
  ident: string;
  title: string;
  /** Bare type name, e.g. `default`, `node` */
  type: string;
  cardinality: "one" | "many";
  allowedTagIds: number[];
  description?: string;
  deleted?: boolean;
  /** Number of closed values (choices) */
  choices?: number;
}

interface FakeNode {
  id: number;
  /** Title of the page or text of the block (default: none) */
  title?: string;
  tagIds?: number[];
  /** Property values keyed by ident */
  values?: Record<string, unknown>;
  deleted?: boolean;
  /** Sits on a page in the recycle bin */
  onRecycledPage?: boolean;
}

interface FakePage {
  id: number;
  uuid: string;
  title: string;
  deleted?: boolean;
}

const uuidFor = (id: number): string => `00000000-0000-4000-8000-${String(id).padStart(12, "0")}`;

/** Entity id of Logseq's empty placeholder in the fake graph. */
const PLACEHOLDER = 3;

const ROOT = 1;
const rootTag = (): FakeTag => ({
  id: ROOT,
  uuid: uuidFor(ROOT),
  ident: ":logseq.class/Root",
  title: "Root Tag",
  parentIds: [],
  propertyIds: [],
});
const taskTag = (): FakeTag => ({
  id: 2,
  uuid: uuidFor(2),
  ident: ":logseq.class/Task",
  title: "Task",
  parentIds: [ROOT],
  propertyIds: [],
});

const userTag = (title: string, id: number, extra: Partial<FakeTag> = {}): FakeTag => ({
  id,
  uuid: uuidFor(id),
  ident: `:user.class/${title}-Ab3k9QpZ`,
  title,
  parentIds: [ROOT],
  propertyIds: [],
  ...extra,
});

const pluginTag = (title: string, id: number): FakeTag => ({
  ...userTag(title, id),
  ident: `:plugin.class._test_plugin/${title}`,
});

const userProp = (title: string, id: number, extra: Partial<FakeProperty> = {}): FakeProperty => ({
  id,
  uuid: uuidFor(id),
  ident: `:user.property/${title.toLowerCase()}-Ab3k9QpZ`,
  title,
  type: "default",
  cardinality: "one",
  allowedTagIds: [],
  ...extra,
});

const pluginProp = (title: string, id: number): FakeProperty => ({
  ...userProp(title, id),
  ident: `:plugin.property._test_plugin/${title}`,
});

const builtinProp = (ident: string, title: string, id: number): FakeProperty => ({
  ...userProp(title, id),
  ident,
});

/** Serializes a type keyword the way datascriptQuery does: un-namespaced, so bare. */
const cardinalityKeyword = (cardinality: "one" | "many"): string =>
  `:db.cardinality/${cardinality}`;

/**
 * A fake Logseq holding tags, properties, nodes and pages, answering the
 * queries the schema operations issue and the write calls they make, with the
 * semantics read from the Logseq 2.0.4 source:
 * - `addTagExtends` adds a parent and drops existing parents that are
 *   ancestors of it (so Root goes away);
 * - `removeTagExtends` of the last parent leaves Root;
 * - an array written with `upsertBlockProperty` is added to a many-valued
 *   property unless `{reset: true}` is passed;
 * - `removeBlockProperty` leaves an empty placeholder value in place;
 * - `removeProperty` deletes plugin-namespace properties only.
 *
 * @param options.intercept - Return a Response to answer a call with it, or
 *   `"drop"` to report success without applying the write
 * @param options.deleteMode - What `deletePage` does to a tag or property:
 *   `"recycle"` (default) stamps it deleted, as the live check saw;
 *   `"retract"` erases it, every ref to it and every value of a property,
 *   as the 2.0.4 source says
 */
function fakeSchema(
  initial: {
    tags?: FakeTag[];
    properties?: FakeProperty[];
    nodes?: FakeNode[];
    pages?: FakePage[];
  } = {},
  options: {
    intercept?: (method: string, args: unknown[]) => Response | "drop" | undefined;
    deleteMode?: "recycle" | "retract";
  } = {}
) {
  const tags = [rootTag(), taskTag(), ...(initial.tags ?? [])];
  const properties = [...(initial.properties ?? [])];
  const nodes = [...(initial.nodes ?? [])];
  const pages = [...(initial.pages ?? [])];
  const calls: Array<{ method: string; args: unknown[] }> = [];
  let nextId = 900;

  const answer = (value: unknown) => logseqResponse(value);
  const entityByUuid = (uuid: unknown) =>
    tags.find((t) => t.uuid === uuid) ?? properties.find((p) => p.uuid === uuid);
  const nodeByUuid = (uuid: unknown) => nodes.find((n) => uuidFor(n.id) === uuid);
  const isPlaceholder = (value: unknown) =>
    Array.isArray(value) ? value.every((v) => v === PLACEHOLDER) : value === PLACEHOLDER;
  const tagByUuid = (uuid: unknown) => tags.find((t) => t.uuid === uuid);
  const ancestors = (id: number): Set<number> => {
    const seen = new Set<number>();
    const queue = [...(tags.find((t) => t.id === id)?.parentIds ?? [])];
    for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
      if (seen.has(next)) continue;
      seen.add(next);
      queue.push(...(tags.find((t) => t.id === next)?.parentIds ?? []));
    }
    return seen;
  };
  const liveNodes = () => nodes.filter((n) => !n.deleted && !n.onRecycledPage);

  const runQuery = (query: string): unknown[][] => {
    if (query.includes("[:find ?e ?uuid ?title")) {
      // findValueHolders: nodes holding a value, minus empty placeholders. A
      // recycled-node filter in the query is honoured, so a test with a
      // recycled holder shows whether the real query counts it.
      const ident = /\[\?e (\S+) \?v\]/.exec(query)?.[1] ?? "";
      const skipPlaceholder = query.includes(":logseq.property/empty-placeholder");
      const skipRecycled = query.includes(":logseq.property/deleted-at");
      return (skipRecycled ? liveNodes() : nodes)
        .filter((n) => n.values?.[ident] !== undefined)
        .filter((n) => !(skipPlaceholder && isPlaceholder(n.values?.[ident])))
        .map((n) => [n.id, uuidFor(n.id), n.title ?? ""]);
    }
    if (query.includes("[:find ?deleted")) {
      const uuid = /#uuid "([^"]+)"/.exec(query)?.[1];
      const entity = entityByUuid(uuid) ?? pages.find((p) => p.uuid === uuid);
      if (!entity) return [];
      return [[entity.deleted ? 1765000000000 : false]];
    }
    if (query.includes("[:find ?ident ?title")) {
      // getPropertyIndex
      return properties.filter((p) => !p.deleted).map((p) => [p.ident, p.title]);
    }
    if (query.includes("(or-join [?e ?ident]")) {
      const idents = [...query.matchAll(/\(ground "([^"]+)"\)/g)].map((m) => m[1] ?? "");
      return idents
        .map((ident) => [ident, liveNodes().filter((n) => n.values?.[ident] !== undefined).length])
        .filter((row) => Number(row[1]) > 0);
    }
    if (query.includes("(count-distinct ?n)")) {
      const ids = new Set(
        (/#\{([^}]*)\}/.exec(query)?.[1] ?? "").split(/\s+/).filter(Boolean).map(Number)
      );
      return [...ids]
        .map((id) => [id, liveNodes().filter((n) => n.tagIds?.includes(id)).length])
        .filter((row) => Number(row[1]) > 0);
    }
    if (query.includes(":block/closed-value-property")) {
      const id = Number(/:block\/closed-value-property (\d+)/.exec(query)?.[1]);
      const count = properties.find((p) => p.id === id)?.choices ?? 0;
      return count > 0 ? [[count]] : [];
    }
    if (query.includes("[:find (count-distinct ?e)")) {
      const ident = /\[\?e (\S+) _\]/.exec(query)?.[1] ?? "";
      const count = nodes.filter((n) => n.values?.[ident] !== undefined).length;
      return count > 0 ? [[count]] : [];
    }
    if (query.includes("[:find ?t ?uuid ?ident ?title")) {
      // Recycled tags are left out only if the query asks for that.
      const liveOnly = query.includes("[?t :logseq.property/deleted-at _]");
      return tags
        .filter((t) => !(liveOnly && t.deleted))
        .map((t) => [t.id, t.uuid, t.ident, t.title]);
    }
    if (query.includes("[:find ?p ?uuid ?ident ?title ?type ?cardinality")) {
      return properties
        .filter((p) => !p.deleted)
        .map((p) => [p.id, p.uuid, p.ident, p.title, p.type, cardinalityKeyword(p.cardinality)]);
    }
    const lowerTitle = /\(= \?lower-title "((?:[^"\\]|\\.)*)"\)/.exec(query)?.[1];
    if (lowerTitle !== undefined) {
      // findUserPropertiesByTitle, used by createUserProperty
      return properties
        .filter((p) => !p.deleted && p.title.toLowerCase() === lowerTitle)
        .map((p) => [p.id, p.ident, p.title, p.uuid, p.type, cardinalityKeyword(p.cardinality)]);
    }
    if (query.includes(":logseq.property.class/extends ?parent")) {
      return tags.flatMap((t) => t.parentIds.map((parent) => [t.id, parent]));
    }
    if (query.includes(":logseq.property.class/properties ?p")) {
      return tags.flatMap((t) => t.propertyIds.map((p) => [t.id, p]));
    }
    if (query.includes(":logseq.property/classes ?t")) {
      return properties.flatMap((p) => p.allowedTagIds.map((t) => [p.id, t]));
    }
    if (query.includes(":logseq.property/description ?d")) {
      return [...tags, ...properties]
        .filter((e) => e.description !== undefined)
        .map((e) => [e.id, e.description]);
    }
    const name = /\[\?p :block\/name "((?:[^"\\]|\\.)*)"\]/.exec(query)?.[1];
    if (name !== undefined) {
      return [...tags, ...properties, ...pages]
        .filter((e) => e.title.toLowerCase() === name)
        .map((e) => [e.id, e.uuid, e.deleted ? 1765000000000 : false]);
    }
    const byUuid = /\[\?p :block\/uuid #uuid "([^"]+)"\]/.exec(query)?.[1];
    if (byUuid !== undefined && query.includes("[:find ?title")) {
      const entity = entityByUuid(byUuid);
      return entity ? [[entity.title]] : [];
    }
    return [];
  };

  const setList = (current: number[], value: unknown, reset: boolean): number[] => {
    const list = (Array.isArray(value) ? value : [value]).map(Number);
    return [...new Set(reset ? list : [...current, ...list])];
  };

  /** What `deletePage` (and `removeProperty`) do to a tag or property. */
  const deleteEntity = (entity: FakeTag | FakeProperty): void => {
    if (options.deleteMode !== "retract") {
      entity.deleted = true;
      return;
    }
    // :db/retractEntity also retracts every datom that refers to it, and a
    // property's values go with it.
    const gone = entity.id;
    for (const list of [tags, properties] as Array<Array<{ id: number }>>) {
      const index = list.findIndex((e) => e.id === gone);
      if (index >= 0) list.splice(index, 1);
    }
    for (const tag of tags) {
      tag.propertyIds = tag.propertyIds.filter((id) => id !== gone);
      if (tag.parentIds.includes(gone)) {
        const rest = tag.parentIds.filter((id) => id !== gone);
        tag.parentIds = rest.length > 0 ? rest : [ROOT];
      }
    }
    for (const property of properties) {
      property.allowedTagIds = property.allowedTagIds.filter((id) => id !== gone);
    }
    for (const node of nodes) {
      if (node.values) delete node.values[entity.ident];
    }
  };

  const fetchImpl = async (_url: string, init?: RequestInit): Promise<Response> => {
    const body = JSON.parse(init?.body as string) as { method: string; args: unknown[] };
    const { method, args } = body;
    calls.push({ method, args });
    const refused = refusedQueryResponse(method, args);
    if (refused) return refused;

    const intercepted = options.intercept?.(method, args);
    if (intercepted instanceof Response) return intercepted;
    if (intercepted === "drop") return answer(null);

    switch (method) {
      case "logseq.Editor.checkCurrentIsDbGraph":
        return answer(true);

      case "logseq.DB.datascriptQuery":
        return answer(runQuery(args[0] as string));

      case "logseq.Editor.createPage": {
        const title = String(args[0]);
        const id = nextId++;
        const isClass = (args[2] as { class?: boolean } | undefined)?.class === true;
        if (isClass) {
          tags.push({
            id,
            uuid: uuidFor(id),
            ident: `:user.class/${title}-Tg5x1Abc`,
            title,
            parentIds: [ROOT],
            propertyIds: [],
          });
        } else {
          pages.push({ id, uuid: uuidFor(id), title });
        }
        return answer({ id, uuid: uuidFor(id), name: title.toLowerCase(), title });
      }

      case "logseq.Editor.addTagExtends": {
        const tag = tagByUuid(args[0]);
        const parent = tagByUuid(args[1]);
        if (!tag || !parent) return answer({ error: "Not a valid tag" });
        const redundant = ancestors(parent.id);
        tag.parentIds = [...tag.parentIds.filter((id) => !redundant.has(id)), parent.id];
        tag.parentIds = [...new Set(tag.parentIds)];
        return answer(null);
      }

      case "logseq.Editor.removeTagExtends": {
        const tag = tagByUuid(args[0]);
        const parent = tagByUuid(args[1]);
        if (tag && parent) {
          const rest = tag.parentIds.filter((id) => id !== parent.id);
          tag.parentIds = rest.length > 0 ? rest : [ROOT];
        }
        return answer(null);
      }

      case "logseq.Editor.upsertBlockProperty": {
        const [uuid, key, value, opts] = args as [string, string, unknown, { reset?: boolean }?];
        const entity = entityByUuid(uuid);
        const reset = opts?.reset === true;
        if (entity && key === "logseq.property.class/properties" && "propertyIds" in entity) {
          entity.propertyIds = setList(entity.propertyIds, value, reset);
        } else if (entity && key === "logseq.property/classes" && "allowedTagIds" in entity) {
          entity.allowedTagIds = setList(entity.allowedTagIds, value, reset);
        } else if (entity && key === "logseq.property/description") {
          entity.description = String(value);
        }
        return answer(null);
      }

      case "logseq.Editor.removeBlockProperty": {
        const [uuid, key] = args as [string, string];
        const node = nodeByUuid(uuid);
        if (node?.values && !isPlaceholder(node.values[`:${key}`])) {
          delete node.values[`:${key}`];
        }
        const entity = entityByUuid(uuid);
        if (entity && key === "logseq.property.class/properties" && "propertyIds" in entity) {
          entity.propertyIds = [];
        } else if (entity && key === "logseq.property/classes" && "allowedTagIds" in entity) {
          entity.allowedTagIds = [];
        } else if (entity && key === "logseq.property/description") {
          delete entity.description;
        }
        return answer(null);
      }

      case "logseq.Editor.upsertNodes": {
        const [ops] = args as [Array<{ data: Record<string, string> }>];
        for (const op of ops) {
          const id = nextId++;
          const title = op.data["title"] ?? "";
          properties.push({
            id,
            uuid: uuidFor(id),
            ident: `:user.property/${title.toLowerCase()}-Zq8x2LmN`,
            title,
            type: op.data["property-type"] ?? "default",
            cardinality: op.data["property-cardinality"] === "many" ? "many" : "one",
            allowedTagIds: [],
          });
        }
        return answer(`Added: {:property ${ops.length}}.`);
      }

      case "logseq.Editor.renamePage": {
        const entity = entityByUuid(args[0]);
        if (entity) entity.title = String(args[1]);
        return answer(null);
      }

      case "logseq.Editor.deletePage": {
        const entity = entityByUuid(args[0]);
        if (entity) deleteEntity(entity);
        return answer(null);
      }

      case "logseq.Editor.removeProperty": {
        const property = properties.find((p) => p.ident === `:${String(args[0])}`);
        if (!property) return answer(null);
        if (!property.ident.startsWith(":plugin.property.")) {
          return new Response(
            JSON.stringify({ error: "Plugins can only remove their own properties" }),
            { status: 500 }
          );
        }
        deleteEntity(property);
        return answer(null);
      }

      default:
        return new Response(JSON.stringify({ error: `unexpected ${method}` }), { status: 500 });
    }
  };

  const called = (method: string) => calls.filter((c) => c.method === `logseq.Editor.${method}`);

  return { fetchImpl, calls, called, tags, properties, nodes, pages };
}

// =============================================================================
// Tests
// =============================================================================

describe("tagNamespace", () => {
  it.each([
    [":user.class/Person-Ab3k9QpZ", "user"],
    ["user.class/Person-Ab3k9QpZ", "user"],
    [":plugin.class._test_plugin/Person", "plugin"],
    [":logseq.class/Task", "built-in"],
    [":something/else", "other"],
  ])("classifies %s as %s", (ident, expected) => {
    expect(tagNamespace(ident)).toBe(expected);
  });
});

describe("LogseqOperations schema tools", () => {
  let ops: LogseqOperations;
  let originalFetch: typeof global.fetch;

  const use = (fake: ReturnType<typeof fakeSchema>) => {
    global.fetch = fake.fetchImpl as typeof fetch;
    return fake;
  };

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
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  // ---------------------------------------------------------------------------
  // list_tags
  // ---------------------------------------------------------------------------

  describe("listTags", () => {
    it("lists user tags with parents, properties, description and counts", async () => {
      const team = userProp("Team", 50);
      use(
        fakeSchema({
          tags: [
            userTag("Agent", 10),
            userTag("Person", 11, { parentIds: [10], propertyIds: [50], description: "People" }),
          ],
          properties: [team],
          nodes: [
            { id: 100, tagIds: [11] },
            { id: 101, tagIds: [11] },
            { id: 102, tagIds: [11], deleted: true },
            { id: 103, tagIds: [11], onRecycledPage: true },
          ],
        })
      );

      const tags = await ops.listTags();

      expect(tags.map((t) => t.title)).toEqual(["Agent", "Person"]);
      expect(tags[1]).toEqual({
        id: 11,
        uuid: uuidFor(11),
        ident: ":user.class/Person-Ab3k9QpZ",
        title: "Person",
        namespace: "user",
        parents: [{ uuid: uuidFor(10), ident: ":user.class/Agent-Ab3k9QpZ", title: "Agent" }],
        properties: [{ uuid: team.uuid, ident: team.ident, title: "Team" }],
        description: "People",
        // Recycled nodes, and nodes on recycled pages, are not counted.
        taggedCount: 2,
      });
      expect(tags[0]?.parents.map((p) => p.title)).toEqual(["Root Tag"]);
      expect(tags[0]?.taggedCount).toBe(0);
    });

    it("hides built-in and plugin tags unless asked, and never lists recycled ones", async () => {
      use(
        fakeSchema({
          tags: [
            userTag("Person", 10),
            pluginTag("Stray", 11),
            userTag("Gone", 12, { deleted: true }),
          ],
        })
      );

      expect((await ops.listTags()).map((t) => t.title)).toEqual(["Person"]);
      expect((await ops.listTags({ includeBuiltIn: true })).map((t) => t.title)).toEqual([
        "Person",
        "Root Tag",
        "Task",
      ]);
      expect((await ops.listTags({ includePlugin: true })).map((t) => t.title)).toEqual([
        "Person",
        "Stray",
      ]);
    });

    it("leaves recycled properties out of a tag's attached properties", async () => {
      use(
        fakeSchema({
          tags: [userTag("Person", 10, { propertyIds: [50, 51] })],
          properties: [userProp("Team", 50), userProp("Old", 51, { deleted: true })],
        })
      );

      const [person] = await ops.listTags();
      expect(person?.properties.map((p) => p.title)).toEqual(["Team"]);
    });
  });

  // ---------------------------------------------------------------------------
  // list_properties
  // ---------------------------------------------------------------------------

  describe("listProperties", () => {
    it("lists user properties with schema, allowed tags, description and usage", async () => {
      const memberOf = userProp("memberOf", 50, {
        type: "node",
        cardinality: "many",
        allowedTagIds: [10],
        description: "Teams this person belongs to",
      });
      const fake = use(
        fakeSchema({
          tags: [userTag("Team", 10)],
          properties: [memberOf, userProp("Nickname", 51)],
          nodes: [
            { id: 100, values: { [memberOf.ident]: [10] } },
            { id: 101, values: { [memberOf.ident]: [10] } },
            { id: 102, values: { [memberOf.ident]: [10] }, deleted: true },
          ],
        })
      );

      const properties = await ops.listProperties();

      expect(properties.map((p) => p.title)).toEqual(["memberOf", "Nickname"]);
      expect(properties[0]).toEqual({
        id: 50,
        uuid: memberOf.uuid,
        ident: memberOf.ident,
        title: "memberOf",
        namespace: "user",
        type: "node",
        cardinality: "many",
        allowedTags: [{ uuid: uuidFor(10), ident: ":user.class/Team-Ab3k9QpZ", title: "Team" }],
        description: "Teams this person belongs to",
        usageCount: 2,
      });
      expect(properties[1]?.usageCount).toBe(0);

      // All usage counts come from a single query on the attribute index.
      const usageQueries = fake.calls.filter(
        (c) =>
          c.method === "logseq.DB.datascriptQuery" &&
          String(c.args[0]).includes("(or-join [?e ?ident]")
      );
      expect(usageQueries).toHaveLength(1);
      expect(String(usageQueries[0]?.args[0])).toContain(`[?e ${memberOf.ident} _]`);
    });

    it("hides built-in and plugin properties unless asked", async () => {
      use(
        fakeSchema({
          properties: [
            userProp("Team", 50),
            pluginProp("Team", 51),
            builtinProp(":logseq.property/description", "Description", 52),
            builtinProp(":block/alias", "Alias", 53),
          ],
        })
      );

      expect((await ops.listProperties()).map((p) => p.ident)).toEqual([
        ":user.property/team-Ab3k9QpZ",
      ]);

      const all = await ops.listProperties({ includeBuiltIn: true, includePlugin: true });
      expect(all.map((p) => p.namespace).sort()).toEqual([
        "built-in",
        "built-in",
        "plugin",
        "user",
      ]);
      // :block/* attributes are on nearly every node, so they are not counted.
      expect(all.find((p) => p.ident === ":block/alias")?.usageCount).toBeUndefined();
      expect(all.find((p) => p.ident === ":logseq.property/description")?.usageCount).toBe(0);
    });
  });

  // ---------------------------------------------------------------------------
  // create_tag
  // ---------------------------------------------------------------------------

  describe("createTag", () => {
    it("creates a user tag with parents, properties and a description", async () => {
      const team = userProp("Team", 50);
      const fake = use(fakeSchema({ tags: [userTag("Agent", 10)], properties: [team] }));

      const tag = await ops.createTag({
        title: "Person",
        parents: ["agent"],
        properties: ["team"],
        description: "  People  ",
      });

      expect(fake.called("createPage")[0]?.args).toEqual([
        "Person",
        {},
        { redirect: false, class: true },
      ]);
      expect(fake.called("createTag")).toHaveLength(0);
      expect(fake.called("addTagExtends")[0]?.args).toEqual([tag.uuid, uuidFor(10)]);
      expect(fake.called("upsertBlockProperty").map((c) => c.args)).toEqual([
        [tag.uuid, "logseq.property.class/properties", [50]],
        [tag.uuid, "logseq.property/description", "People"],
      ]);
      expect(tag).toMatchObject({
        ident: ":user.class/Person-Tg5x1Abc",
        namespace: "user",
        parents: [{ title: "Agent" }],
        properties: [{ title: "Team" }],
        description: "People",
      });
    });

    it("writes nothing beyond the page for a bare tag", async () => {
      const fake = use(fakeSchema());

      const tag = await ops.createTag({ title: "Person" });

      expect(fake.called("addTagExtends")).toHaveLength(0);
      expect(fake.called("upsertBlockProperty")).toHaveLength(0);
      expect(tag.parents.map((p) => p.title)).toEqual(["Root Tag"]);
    });

    it("accepts a child tag of an existing tag and a parent by uuid", async () => {
      use(fakeSchema({ tags: [userTag("Agent", 10), userTag("Person", 11, { parentIds: [10] })] }));

      const tag = await ops.createTag({ title: "Employee", parents: [uuidFor(11)] });

      expect(tag.parents.map((p) => p.title)).toEqual(["Person"]);
    });

    it("accepts a parent that Logseq folds into another parent's ancestry", async () => {
      // Adding Person after Agent drops Agent, which Person already extends;
      // the tag still inherits from Agent, so that is a success.
      use(fakeSchema({ tags: [userTag("Agent", 10), userTag("Person", 11, { parentIds: [10] })] }));

      const tag = await ops.createTag({ title: "Employee", parents: ["Agent", "Person"] });

      expect(tag.parents.map((p) => p.title)).toEqual(["Person"]);
    });

    it("prefers a user tag over a plugin one with the same title", async () => {
      const fake = use(fakeSchema({ tags: [pluginTag("Agent", 10), userTag("Agent", 11)] }));

      await ops.createTag({ title: "Person", parents: ["Agent"] });

      expect(fake.called("addTagExtends")[0]?.args[1]).toBe(uuidFor(11));
    });

    it.each([
      ["an existing tag", { tags: [userTag("Person", 10)] }, /tag titled "Person" already exists/],
      [
        "a content page",
        { pages: [{ id: 20, uuid: uuidFor(20), title: "person" }] },
        /a page with that title already exists/,
      ],
      [
        "a property",
        { properties: [userProp("Person", 50)] },
        /a property with that title already exists/,
      ],
      [
        "a recycled page",
        { pages: [{ id: 20, uuid: uuidFor(20), title: "Person", deleted: true }] },
        /recycle bin/,
      ],
    ])("refuses a title held by %s without creating anything", async (_label, graph, message) => {
      const fake = use(fakeSchema(graph));

      const error = await ops.createTag({ title: "Person" }).catch((e: unknown) => e);

      expect(error).toBeInstanceOf(LogseqValidationError);
      expect((error as Error).message).toMatch(message);
      expect(fake.called("createPage")).toHaveLength(0);
    });

    it.each([
      ["a blank title", "  ", /must not be empty/],
      ["a uuid title", uuidFor(5), /uuid/],
      ["a namespace path", "Work/Person", /must not contain "\/"/],
      ["a tag reference", "#Person", /must not contain "#" or "\[\["/],
      ["a tagged title", "Person #agent", /must not contain "#" or "\[\["/],
      ["a page reference", "My [[Person]]", /must not contain "#" or "\[\["/],
    ])("refuses %s", async (_label, title, message) => {
      const fake = use(fakeSchema());

      await expect(ops.createTag({ title })).rejects.toThrow(message);
      expect(fake.called("createPage")).toHaveLength(0);
    });

    it("refuses an unknown parent or property before creating the tag", async () => {
      const fake = use(fakeSchema());

      await expect(ops.createTag({ title: "Person", parents: ["Nope"] })).rejects.toBeInstanceOf(
        LogseqNotFoundError
      );
      await expect(ops.createTag({ title: "Person", properties: ["Nope"] })).rejects.toBeInstanceOf(
        LogseqNotFoundError
      );
      expect(fake.called("createPage")).toHaveLength(0);
    });

    it("refuses an ambiguous parent title", async () => {
      const fake = use(
        fakeSchema({
          tags: [userTag("Agent", 10), { ...userTag("Agent", 11), ident: ":user.class/Agent-Zz" }],
        })
      );

      await expect(ops.createTag({ title: "Person", parents: ["Agent"] })).rejects.toThrow(
        /ambiguous.*Pass the uuid/
      );
      expect(fake.called("createPage")).toHaveLength(0);
    });

    it("reports a dropped write and says the tag already exists", async () => {
      const fake = use(
        fakeSchema(
          { properties: [userProp("Team", 50)] },
          {
            intercept: (method, args) =>
              method === "logseq.Editor.upsertBlockProperty" &&
              args[1] === "logseq.property.class/properties"
                ? "drop"
                : undefined,
          }
        )
      );

      const error = await ops
        .createTag({ title: "Person", properties: ["Team"] })
        .catch((e: unknown) => e);

      expect(error).toBeInstanceOf(LogseqApiError);
      const message = (error as Error).message;
      expect(message).toMatch(/properties "Team" are not attached/);
      expect(message).toContain(`created the tag "Person" (uuid ${uuidFor(900)})`);
      expect(message).toMatch(/update_tag rather than creating it again/);
      expect(fake.tags.filter((t) => t.title === "Person")).toHaveLength(1);
    });

    it("reports a tag that reads back under another title", async () => {
      const fake: ReturnType<typeof fakeSchema> = use(
        fakeSchema(
          {},
          {
            intercept: (method) => {
              if (method !== "logseq.Editor.createPage") return undefined;
              fake.tags.push(userTag("Persona", 950));
              return new Response(
                JSON.stringify({ id: 950, uuid: uuidFor(950), title: "Persona" }),
                { status: 200 }
              );
            },
          }
        )
      );

      await expect(ops.createTag({ title: "Person" })).rejects.toThrow(/it is titled "Persona"/);
    });

    it("reports a create that returned an existing page instead of a tag", async () => {
      // createPage hands back whatever already holds the title.
      use(
        fakeSchema(
          {},
          {
            intercept: (method) =>
              method === "logseq.Editor.createPage"
                ? new Response(JSON.stringify({ id: 20, uuid: uuidFor(20), title: "Person" }), {
                    status: 200,
                  })
                : undefined,
          }
        )
      );

      await expect(ops.createTag({ title: "Person" })).rejects.toThrow(/no live tag has uuid/);
    });
  });

  // ---------------------------------------------------------------------------
  // update_tag
  // ---------------------------------------------------------------------------

  describe("updateTag", () => {
    it("removes parents before adding new ones", async () => {
      const fake = use(
        fakeSchema({
          tags: [
            userTag("Agent", 10),
            userTag("Human", 11),
            userTag("Person", 12, { parentIds: [10] }),
          ],
        })
      );

      const tag = await ops.updateTag({
        title: "person",
        removeParents: ["Agent"],
        addParents: ["Human"],
      });

      const order = fake.calls.map((c) => c.method).filter((m) => m.endsWith("TagExtends"));
      expect(order).toEqual(["logseq.Editor.removeTagExtends", "logseq.Editor.addTagExtends"]);
      expect(tag.parents.map((p) => p.title)).toEqual(["Human"]);
    });

    it("adds properties without reset and keeps the existing ones", async () => {
      const fake = use(
        fakeSchema({
          tags: [userTag("Person", 10, { propertyIds: [50, 52] })],
          properties: [
            userProp("Team", 50),
            userProp("Role", 51),
            // Recycled, but still stored: a rewrite must not drop it.
            userProp("Old", 52, { deleted: true }),
          ],
        })
      );

      const tag = await ops.updateTag({ title: "Person", addProperties: ["Role", "Team"] });

      expect(fake.called("upsertBlockProperty")[0]?.args).toEqual([
        uuidFor(10),
        "logseq.property.class/properties",
        [50, 52, 51],
      ]);
      expect(tag.properties.map((p) => p.title)).toEqual(["Role", "Team"]);
    });

    it("rewrites the list with reset when a property is removed", async () => {
      const fake = use(
        fakeSchema({
          tags: [userTag("Person", 10, { propertyIds: [50, 51] })],
          properties: [userProp("Team", 50), userProp("Role", 51)],
        })
      );

      const tag = await ops.updateTag({ title: "Person", removeProperties: ["Team"] });

      expect(fake.called("upsertBlockProperty")[0]?.args).toEqual([
        uuidFor(10),
        "logseq.property.class/properties",
        [51],
        { reset: true },
      ]);
      expect(tag.properties.map((p) => p.title)).toEqual(["Role"]);
    });

    it("removes the property list outright when the last one goes", async () => {
      const fake = use(
        fakeSchema({
          tags: [userTag("Person", 10, { propertyIds: [50] })],
          properties: [userProp("Team", 50)],
        })
      );

      const tag = await ops.updateTag({ title: "Person", removeProperties: ["Team"] });

      expect(fake.called("removeBlockProperty")[0]?.args).toEqual([
        uuidFor(10),
        "logseq.property.class/properties",
      ]);
      expect(fake.called("upsertBlockProperty")).toHaveLength(0);
      expect(tag.properties).toEqual([]);
    });

    it("sets and clears the description", async () => {
      const fake = use(fakeSchema({ tags: [userTag("Person", 10, { description: "Old" })] }));

      expect((await ops.updateTag({ title: "Person", description: "New" })).description).toBe(
        "New"
      );
      const cleared = await ops.updateTag({ title: "Person", description: "" });

      expect(cleared.description).toBeUndefined();
      expect(fake.called("removeBlockProperty")[0]?.args).toEqual([
        uuidFor(10),
        "logseq.property/description",
      ]);
    });

    it.each([
      ["nothing to change", { title: "Person" }, /Nothing to change/],
      ["a built-in tag", { title: "Task", description: "x" }, /built-in tag/],
      ["a parent that is not one", { title: "Person", removeParents: ["Human"] }, /not a parent/],
      ["removing Root", { title: "Person", removeParents: ["Root Tag"] }, /Root can't be removed/],
      ["extending itself", { title: "Person", addParents: ["Person"] }, /cannot extend itself/],
      ["a cycle", { title: "Agent", addParents: ["Person"] }, /would make a cycle/],
      [
        "detaching a property that is not attached",
        { title: "Person", removeProperties: ["Team"] },
        /not attached/,
      ],
      [
        "the same parent added and removed",
        { title: "Person", addParents: ["Agent"], removeParents: ["Agent"] },
        /both to add and to remove/,
      ],
    ])("refuses %s without writing", async (_label, options, message) => {
      const fake = use(
        fakeSchema({
          tags: [
            userTag("Agent", 10),
            userTag("Human", 11),
            userTag("Person", 12, { parentIds: [10] }),
          ],
          properties: [userProp("Team", 50)],
        })
      );

      const error = await ops.updateTag(options).catch((e: unknown) => e);

      expect(error).toBeInstanceOf(LogseqValidationError);
      expect((error as Error).message).toMatch(message);
      expect(
        fake.calls.filter(
          (c) =>
            !["logseq.DB.datascriptQuery", "logseq.Editor.checkCurrentIsDbGraph"].includes(c.method)
        )
      ).toEqual([]);
    });

    it("refuses an unknown tag", async () => {
      use(fakeSchema());
      await expect(ops.updateTag({ title: "Nope", description: "x" })).rejects.toBeInstanceOf(
        LogseqNotFoundError
      );
    });

    it("reports a parent change Logseq dropped", async () => {
      use(
        fakeSchema(
          { tags: [userTag("Agent", 10), userTag("Person", 11)] },
          { intercept: (method) => (method === "logseq.Editor.addTagExtends" ? "drop" : undefined) }
        )
      );

      const error = await ops
        .updateTag({ title: "Person", addParents: ["Agent"] })
        .catch((e: unknown) => e);

      expect(error).toBeInstanceOf(LogseqApiError);
      expect((error as Error).message).toMatch(/does not extend "Agent"/);
      expect((error as Error).message).toMatch(/Already done before this failed: added parent/);
    });
  });

  // ---------------------------------------------------------------------------
  // create_property
  // ---------------------------------------------------------------------------

  describe("createProperty", () => {
    it("creates a node property with allowed tags and a description", async () => {
      const fake = use(fakeSchema({ tags: [userTag("Team", 10)] }));

      const property = await ops.createProperty({
        title: "memberOf",
        type: "node",
        cardinality: "many",
        allowedTags: ["team"],
        description: "Teams",
      });

      expect(fake.called("upsertNodes")[0]?.args[0]).toEqual([
        {
          operation: "add",
          entityType: "property",
          data: { title: "memberOf", "property-type": "node", "property-cardinality": "many" },
        },
      ]);
      expect(fake.called("upsertProperty")).toHaveLength(0);
      expect(fake.called("upsertBlockProperty").map((c) => c.args)).toEqual([
        [property.uuid, "logseq.property/classes", [10]],
        [property.uuid, "logseq.property/description", "Teams"],
      ]);
      expect(property).toMatchObject({
        ident: ":user.property/memberof-Zq8x2LmN",
        namespace: "user",
        type: "node",
        cardinality: "many",
        allowedTags: [{ title: "Team" }],
        description: "Teams",
      });
    });

    it("accepts text as the name of the default type", async () => {
      const fake = use(fakeSchema());

      const property = await ops.createProperty({ title: "Nickname", type: "text" });

      const data = (fake.called("upsertNodes")[0]?.args[0] as Array<{ data: unknown }>)[0]?.data;
      expect(data).toMatchObject({ "property-type": "default" });
      expect(property.type).toBe("default");
    });

    it.each([
      [
        "allowed tags on a text property",
        { title: "Nickname", type: "default" as const, allowedTags: ["Team"] },
        /only apply to node properties/,
      ],
      [
        "many checkbox values",
        { title: "Done", type: "checkbox" as const, cardinality: "many" as const },
        /only hold one value/,
      ],
      [
        "an unknown allowed tag",
        { title: "memberOf", type: "node" as const, allowedTags: ["Nope"] },
        /tag not found: Nope/,
      ],
    ])("refuses %s before creating anything", async (_label, options, message) => {
      const fake = use(fakeSchema({ tags: [userTag("Team", 10)] }));

      await expect(ops.createProperty(options)).rejects.toThrow(message);
      expect(fake.called("upsertNodes")).toHaveLength(0);
    });

    it("reports a dropped allowed-tags write and says the property exists", async () => {
      use(
        fakeSchema(
          { tags: [userTag("Team", 10)] },
          {
            intercept: (method, args) =>
              method === "logseq.Editor.upsertBlockProperty" &&
              args[1] === "logseq.property/classes"
                ? "drop"
                : undefined,
          }
        )
      );

      const error = await ops
        .createProperty({ title: "memberOf", type: "node", allowedTags: ["Team"] })
        .catch((e: unknown) => e);

      expect(error).toBeInstanceOf(LogseqApiError);
      expect((error as Error).message).toMatch(/allowed tags are \[\] instead of \["Team"\]/);
      expect((error as Error).message).toMatch(/update_property rather than creating it again/);
    });
  });

  // ---------------------------------------------------------------------------
  // update_property
  // ---------------------------------------------------------------------------

  describe("updateProperty", () => {
    const graph = () => ({
      tags: [
        userTag("Team", 10),
        userTag("Group", 11),
        userTag("Person", 12, { propertyIds: [50] }),
      ],
      properties: [
        userProp("memberOf", 50, { type: "node", allowedTagIds: [10], description: "Teams" }),
      ],
    });

    it("changes the description in place", async () => {
      const fake = use(fakeSchema(graph()));

      const result = await ops.updateProperty({ title: "memberOf", description: "Groups" });

      expect(fake.called("upsertBlockProperty")[0]?.args).toEqual([
        uuidFor(50),
        "logseq.property/description",
        "Groups",
      ]);
      expect(result.property.description).toBe("Groups");
      expect(result.replaced).toBeUndefined();
    });

    it("adds allowed tags without reset", async () => {
      const fake = use(fakeSchema(graph()));

      const result = await ops.updateProperty({
        title: "memberOf",
        allowedTags: { add: ["Group"] },
      });

      expect(fake.called("upsertBlockProperty")[0]?.args).toEqual([
        uuidFor(50),
        "logseq.property/classes",
        [10, 11],
      ]);
      expect(result.property.allowedTags.map((t) => t.title)).toEqual(["Group", "Team"]);
    });

    it("replaces the allowed tags with set, using reset", async () => {
      const fake = use(fakeSchema(graph()));

      const result = await ops.updateProperty({
        title: "memberOf",
        allowedTags: { set: ["Group"] },
      });

      expect(fake.called("upsertBlockProperty")[0]?.args).toEqual([
        uuidFor(50),
        "logseq.property/classes",
        [11],
        { reset: true },
      ]);
      expect(result.property.allowedTags.map((t) => t.title)).toEqual(["Group"]);
    });

    it("clears the allowed tags when the last one is removed", async () => {
      const fake = use(fakeSchema(graph()));

      const result = await ops.updateProperty({
        title: "memberOf",
        allowedTags: { remove: ["Team"] },
      });

      expect(fake.called("removeBlockProperty")[0]?.args).toEqual([
        uuidFor(50),
        "logseq.property/classes",
      ]);
      expect(result.property.allowedTags).toEqual([]);
    });

    it("says so when nothing needed to change", async () => {
      const fake = use(fakeSchema(graph()));

      const result = await ops.updateProperty({ title: "memberOf", description: "Teams" });

      expect(fake.called("upsertBlockProperty")).toHaveLength(0);
      expect(result.notes).toEqual(["Nothing needed to change."]);
    });

    it.each([
      [
        "removing a tag that is not allowed",
        { title: "memberOf", allowedTags: { remove: ["Group"] } },
        /not an allowed tag/,
      ],
      [
        "set together with add",
        { title: "memberOf", allowedTags: { set: ["Team"], add: ["Group"] } },
        /either set, or add/,
      ],
      ["an empty change", { title: "memberOf" }, /Nothing to change/],
      [
        "allowed tags on a text property",
        { title: "Nickname", allowedTags: { add: ["Team"] } },
        /only apply to node properties/,
      ],
      ["a built-in property", { title: "Description", description: "x" }, /built-in property/],
    ])("refuses %s without writing", async (_label, options, message) => {
      const base = graph();
      const fake = use(
        fakeSchema({
          ...base,
          properties: [
            ...base.properties,
            userProp("Nickname", 51),
            builtinProp(":logseq.property/description", "Description", 52),
          ],
        })
      );

      const error = await ops.updateProperty(options).catch((e: unknown) => e);

      expect(error).toBeInstanceOf(LogseqValidationError);
      expect((error as Error).message).toMatch(message);
      expect(fake.called("upsertBlockProperty")).toHaveLength(0);
      expect(fake.called("removeBlockProperty")).toHaveLength(0);
    });

    describe("type and cardinality changes", () => {
      beforeEach(() => {
        vi.useFakeTimers({ toFake: ["Date"] });
        vi.setSystemTime(new Date("2026-12-09T14:49:24.123Z"));
      });

      it("replaces a property without values, carrying its schema over", async () => {
        const fake = use(fakeSchema(graph()));

        const result = await ops.updateProperty({ title: "memberOf", cardinality: "many" });

        const tombstone = "memberOf (replaced 2026-12-09 14-49-24-123)";
        expect(fake.called("renamePage")[0]?.args).toEqual([uuidFor(50), tombstone]);
        expect(fake.called("upsertNodes")[0]?.args[0]).toEqual([
          {
            operation: "add",
            entityType: "property",
            data: { title: "memberOf", "property-type": "node", "property-cardinality": "many" },
          },
        ]);
        const created = fake.properties.find((p) => p.id === 900);
        expect(fake.called("upsertBlockProperty").map((c) => c.args)).toEqual([
          [created?.uuid, "logseq.property/description", "Teams"],
          [created?.uuid, "logseq.property/classes", [10]],
          // Person listed the old property; the new one is added, without reset.
          [uuidFor(12), "logseq.property.class/properties", [900]],
        ]);
        expect(fake.called("deletePage")[0]?.args).toEqual([uuidFor(50)]);

        expect(result.property).toMatchObject({
          id: 900,
          title: "memberOf",
          type: "node",
          cardinality: "many",
          allowedTags: [{ title: "Team" }],
          description: "Teams",
        });
        expect(result.replaced).toEqual({
          uuid: uuidFor(50),
          ident: ":user.property/memberof-Ab3k9QpZ",
          title: tombstone,
        });
        expect(result.notes.join(" ")).toMatch(/new ident \(:user\.property\/memberof-Zq8x2LmN\)/);
        expect(fake.tags.find((t) => t.id === 12)?.propertyIds).toEqual([50, 900]);
      });

      it("keeps a tag's other properties when the delete erases the old one", async () => {
        const base = graph();
        const fake = use(
          fakeSchema(
            {
              ...base,
              tags: [userTag("Person", 12, { propertyIds: [50, 51] })],
              properties: [...base.properties, userProp("Role", 51)],
            },
            { deleteMode: "retract" }
          )
        );

        const result = await ops.updateProperty({ title: "memberOf", cardinality: "many" });

        expect(result.property.id).toBe(900);
        const ids = fake.tags.find((t) => t.id === 12)?.propertyIds ?? [];
        expect([...ids].sort((a, b) => a - b)).toEqual([51, 900]);
      });

      it("rejects, naming the tag, when the re-attach is dropped and the delete erases the old one", async () => {
        // Hard retraction takes the old id off every list, so a tag that got
        // neither property must still be caught.
        const base = graph();
        const fake = use(
          fakeSchema(
            {
              ...base,
              tags: [userTag("Person", 12, { propertyIds: [50, 51] })],
              properties: [...base.properties, userProp("Role", 51)],
            },
            {
              deleteMode: "retract",
              intercept: (method, args) =>
                method === "logseq.Editor.upsertBlockProperty" &&
                args[1] === "logseq.property.class/properties"
                  ? "drop"
                  : undefined,
            }
          )
        );

        const error = await ops
          .updateProperty({ title: "memberOf", cardinality: "many" })
          .catch((e: unknown) => e);

        expect(error).toBeInstanceOf(LogseqApiError);
        expect((error as Error).message).toMatch(
          /on tag "Person", the properties "memberOf" are not attached/
        );
        expect(fake.tags.find((t) => t.id === 12)?.propertyIds).toEqual([51]);
      });

      it("rejects, naming the tag, when the re-attach loses the tag's other properties", async () => {
        const base = graph();
        use(
          fakeSchema(
            {
              ...base,
              tags: [userTag("Person", 12, { propertyIds: [50, 51] })],
              properties: [...base.properties, userProp("Role", 51)],
            },
            {
              // A write that replaced the list instead of adding to it.
              intercept: (method, args) => {
                if (
                  method === "logseq.Editor.upsertBlockProperty" &&
                  args[1] === "logseq.property.class/properties"
                ) {
                  args.push({ reset: true });
                }
                return undefined;
              },
            }
          )
        );

        await expect(
          ops.updateProperty({ title: "memberOf", cardinality: "many" })
        ).rejects.toThrow(/on tag "Person", the properties "Role" are not attached/);
      });

      it("only adds to a built-in tag's property list", async () => {
        const base = graph();
        const fake = use(
          fakeSchema({
            ...base,
            properties: [...base.properties, builtinProp(":logseq.property/status", "Status", 60)],
          })
        );
        const task = fake.tags.find((t) => t.ident === ":logseq.class/Task");
        if (!task) throw new Error("fake has no Task tag");
        task.propertyIds = [60, 50];

        await ops.updateProperty({ title: "memberOf", cardinality: "many" });

        const write = fake.called("upsertBlockProperty").find((c) => c.args[0] === task.uuid);
        expect(write?.args).toEqual([task.uuid, "logseq.property.class/properties", [900]]);
        expect(task.propertyIds).toEqual([60, 50, 900]);
      });

      it("refuses before renaming when another user property differs only in case", async () => {
        const base = graph();
        const fake = use(
          fakeSchema({
            ...base,
            properties: [
              ...base.properties,
              { ...userProp("MemberOf", 51), ident: ":user.property/memberof-Yy7w3KpQ" },
            ],
          })
        );

        const error = await ops
          .updateProperty({ title: "memberOf", cardinality: "many" })
          .catch((e: unknown) => e);

        expect(error).toBeInstanceOf(LogseqValidationError);
        expect((error as Error).message).toMatch(
          /the user property "MemberOf" \(:user\.property\/memberof-Yy7w3KpQ.*same title apart from case/
        );
        expect(fake.called("renamePage")).toHaveLength(0);
        expect(fake.called("upsertNodes")).toHaveLength(0);
      });

      it("drops allowed tags when a node property becomes text, and says so", async () => {
        const fake = use(fakeSchema(graph()));

        const result = await ops.updateProperty({ title: "memberOf", type: "text" });

        expect(result.property).toMatchObject({ type: "default", allowedTags: [] });
        expect(
          fake.called("upsertBlockProperty").some((c) => c.args[1] === "logseq.property/classes")
        ).toBe(false);
        expect(result.notes[0]).toMatch(/Dropped the allowed tags "Team"/);
      });

      it("applies an allowed-tags change to the replacement", async () => {
        use(fakeSchema(graph()));

        const result = await ops.updateProperty({
          title: "memberOf",
          cardinality: "many",
          allowedTags: { add: ["Group"] },
        });

        expect(result.property.allowedTags.map((t) => t.title)).toEqual(["Group", "Team"]);
      });

      it("refuses while any node, even a recycled one, holds a value", async () => {
        const base = graph();
        const fake = use(
          fakeSchema({
            ...base,
            nodes: [
              { id: 100, values: { ":user.property/memberof-Ab3k9QpZ": [10] }, deleted: true },
            ],
          })
        );

        await expect(ops.updateProperty({ title: "memberOf", type: "default" })).rejects.toThrow(
          /has values on 1 node\(s\).*Change it in the Logseq UI/
        );
        expect(fake.called("renamePage")).toHaveLength(0);
        expect(fake.called("upsertNodes")).toHaveLength(0);
      });

      it("refuses a property with choices", async () => {
        const base = graph();
        const fake = use(
          fakeSchema({ ...base, properties: [userProp("Size", 50, { choices: 3 })] })
        );

        await expect(ops.updateProperty({ title: "Size", type: "number" })).rejects.toThrow(
          /3 predefined choice/
        );
        expect(fake.called("renamePage")).toHaveLength(0);
      });

      it("refuses a plugin-namespace property", async () => {
        const fake = use(fakeSchema({ properties: [pluginProp("Team", 50)] }));

        await expect(ops.updateProperty({ title: "Team", type: "number" })).rejects.toThrow(
          /Only user properties/
        );
        expect(fake.called("renamePage")).toHaveLength(0);
      });

      it("refuses an unsupported schema before touching the property", async () => {
        const fake = use(fakeSchema({ properties: [userProp("Done", 50)] }));

        await expect(
          ops.updateProperty({ title: "Done", type: "checkbox", cardinality: "many" })
        ).rejects.toThrow(/only hold one value/);
        expect(fake.called("renamePage")).toHaveLength(0);
      });

      it("says how far it got when the replacement cannot be created", async () => {
        use(
          fakeSchema(graph(), {
            intercept: (method) =>
              method === "logseq.Editor.upsertNodes"
                ? new Response(JSON.stringify({ error: "boom" }), { status: 500 })
                : undefined,
          })
        );

        const error = await ops
          .updateProperty({ title: "memberOf", cardinality: "many" })
          .catch((e: unknown) => e);

        expect(error).toBeInstanceOf(LogseqApiError);
        expect((error as Error).message).toContain(
          `renamed the old property to "memberOf (replaced 2026-12-09 14-49-24-123)" ` +
            `(uuid ${uuidFor(50)})`
        );
        expect((error as Error).message).toMatch(/Finish or undo these steps by hand/);
      });

      it("refuses to go on when the rename did not take", async () => {
        const fake = use(
          fakeSchema(graph(), {
            intercept: (method) => (method === "logseq.Editor.renamePage" ? "drop" : undefined),
          })
        );

        await expect(
          ops.updateProperty({ title: "memberOf", cardinality: "many" })
        ).rejects.toThrow(/still reads "memberOf"/);
        expect(fake.called("upsertNodes")).toHaveLength(0);
      });

      it("reports an old property that is still live after the delete", async () => {
        use(
          fakeSchema(graph(), {
            intercept: (method) => (method === "logseq.Editor.deletePage" ? "drop" : undefined),
          })
        );

        await expect(
          ops.updateProperty({ title: "memberOf", cardinality: "many" })
        ).rejects.toThrow(/old property :user\.property\/memberof-Ab3k9QpZ is still live/);
      });
    });
  });

  // ---------------------------------------------------------------------------
  // delete_property
  // ---------------------------------------------------------------------------

  describe("deleteProperty", () => {
    const MEMBER_OF = ":user.property/memberof-Ab3k9QpZ";
    const graph = (nodes: FakeNode[] = []) => ({
      tags: [
        userTag("Team", 10, { propertyIds: [50] }),
        userTag("Person", 12, { propertyIds: [50, 51] }),
        userTag("Tool", 13, { propertyIds: [51] }),
      ],
      properties: [userProp("memberOf", 50, { type: "node" }), userProp("Role", 51)],
      nodes,
    });

    it("detaches a property without values from its tags, then deletes it", async () => {
      const fake = use(fakeSchema(graph()));

      const result = await ops.deleteProperty({ title: "memberof" });

      // Person keeps Role (rewritten with reset); Team's list goes entirely.
      expect(fake.called("upsertBlockProperty").map((c) => c.args)).toEqual([
        [uuidFor(12), "logseq.property.class/properties", [51], { reset: true }],
      ]);
      expect(fake.called("removeBlockProperty").map((c) => c.args)).toEqual([
        [uuidFor(10), "logseq.property.class/properties"],
      ]);
      expect(fake.called("deletePage").map((c) => c.args)).toEqual([[uuidFor(50)]]);
      expect(fake.called("removeProperty")).toHaveLength(0);
      // The tags are rewritten before the property goes.
      const methods = fake.calls.map((c) => c.method);
      expect(methods.lastIndexOf("logseq.Editor.upsertBlockProperty")).toBeLessThan(
        methods.indexOf("logseq.Editor.deletePage")
      );

      expect(result).toMatchObject({
        property: { id: 50, title: "memberOf", ident: MEMBER_OF, type: "node" },
        outcome: "recycled",
        removedValues: 0,
        detachedFrom: [{ title: "Person" }, { title: "Team" }],
        notes: [],
      });
      expect(fake.properties.find((p) => p.id === 50)?.deleted).toBe(true);
      expect(fake.tags.find((t) => t.id === 12)?.propertyIds).toEqual([51]);
      expect(fake.tags.find((t) => t.id === 10)?.propertyIds).toEqual([]);
      expect(fake.tags.find((t) => t.id === 13)?.propertyIds).toEqual([51]);
    });

    it("reports an erased property when Logseq retracts it", async () => {
      use(fakeSchema(graph(), { deleteMode: "retract" }));

      const result = await ops.deleteProperty({ title: "memberOf" });

      expect(result.outcome).toBe("erased");
      expect(result.detachedFrom.map((tag) => tag.title)).toEqual(["Person", "Team"]);
    });

    it("refuses while nodes hold values, recycled ones included, and writes nothing", async () => {
      const fake = use(
        fakeSchema(
          graph([
            { id: 70, title: "Alice", values: { [MEMBER_OF]: 10 } },
            { id: 71, title: "Bob", values: { [MEMBER_OF]: [10, 11] }, deleted: true },
            { id: 72, title: "Carol", values: { ":user.property/role-Ab3k9QpZ": 5 } },
          ])
        )
      );

      const error = await ops.deleteProperty({ title: "memberOf" }).catch((e: unknown) => e);

      expect(error).toBeInstanceOf(LogseqValidationError);
      expect((error as Error).message).toMatch(/still has values on 2 node\(s\)/);
      expect((error as Error).message).toMatch(/e\.g\. "Alice", "Bob"/);
      expect((error as Error).message).toMatch(/force: true/);
      expect(fake.called("upsertBlockProperty")).toHaveLength(0);
      expect(fake.called("removeBlockProperty")).toHaveLength(0);
      expect(fake.called("deletePage")).toHaveLength(0);
    });

    it("with force, removes every value first and says how many", async () => {
      const fake = use(
        fakeSchema(
          graph([
            { id: 70, title: "Alice", values: { [MEMBER_OF]: 10 } },
            { id: 71, title: "Bob", values: { [MEMBER_OF]: [10, 11] }, onRecycledPage: true },
          ])
        )
      );

      const result = await ops.deleteProperty({ title: "memberOf", force: true });

      const valueRemovals = fake
        .called("removeBlockProperty")
        .filter((c) => c.args[1] === MEMBER_OF.slice(1));
      expect(valueRemovals.map((c) => c.args[0])).toEqual([uuidFor(70), uuidFor(71)]);
      const methods = fake.calls.map((c) => c.method);
      expect(methods.indexOf("logseq.Editor.removeBlockProperty")).toBeLessThan(
        methods.indexOf("logseq.Editor.upsertBlockProperty")
      );
      expect(fake.nodes.every((n) => n.values?.[MEMBER_OF] === undefined)).toBe(true);
      expect(result.removedValues).toBe(2);
      expect(result.outcome).toBe("recycled");
    });

    it("does not count an empty placeholder as a value", async () => {
      const fake = use(
        fakeSchema(graph([{ id: 70, title: "Alice", values: { [MEMBER_OF]: PLACEHOLDER } }]))
      );

      const result = await ops.deleteProperty({ title: "memberOf" });

      const holderQuery = fake.calls
        .filter((c) => c.method === "logseq.DB.datascriptQuery")
        .map((c) => String(c.args[0]))
        .find((q) => q.includes("[:find ?e ?uuid ?title"));
      expect(holderQuery).toMatch(/\(not-join \[\?v\]/);
      expect(holderQuery).toContain("[(not= ?v :logseq.property/empty-placeholder)]");
      expect(holderQuery).toContain(":logseq.property/empty-placeholder");
      expect(result.removedValues).toBe(0);
      expect(fake.called("deletePage")).toHaveLength(1);
    });

    it("stops before detaching or deleting when a value does not come off", async () => {
      const fake = use(
        fakeSchema(graph([{ id: 70, title: "Alice", values: { [MEMBER_OF]: 10 } }]), {
          intercept: (method, args) =>
            method === "logseq.Editor.removeBlockProperty" && args[0] === uuidFor(70)
              ? "drop"
              : undefined,
        })
      );

      const error = await ops
        .deleteProperty({ title: "memberOf", force: true })
        .catch((e: unknown) => e);

      expect(error).toBeInstanceOf(LogseqApiError);
      expect((error as Error).message).toMatch(/1 node\(s\) still hold one \(e\.g\. "Alice"\)/);
      expect((error as Error).message).toMatch(/Already done before this failed/);
      expect(fake.called("upsertBlockProperty")).toHaveLength(0);
      expect(fake.called("deletePage")).toHaveLength(0);
    });

    it("refuses a built-in property", async () => {
      const fake = use(
        fakeSchema({ properties: [builtinProp(":logseq.property/status", "Status", 60)] })
      );

      await expect(ops.deleteProperty({ title: "Status" })).rejects.toThrow(
        /built-in property \(:logseq\.property\/status\); built-in properties can't be deleted/
      );
      expect(fake.called("deletePage")).toHaveLength(0);
      expect(fake.called("removeProperty")).toHaveLength(0);
    });

    it("refuses a property outside the user and plugin namespaces", async () => {
      const fake = use(fakeSchema({ properties: [builtinProp(":custom.ns/thing", "Thing", 61)] }));

      await expect(ops.deleteProperty({ title: "Thing" })).rejects.toThrow(
        /neither a user nor a plugin-namespace property/
      );
      expect(fake.called("deletePage")).toHaveLength(0);
    });

    it("refuses an unknown property", async () => {
      use(fakeSchema(graph()));

      await expect(ops.deleteProperty({ title: "nope" })).rejects.toBeInstanceOf(
        LogseqNotFoundError
      );
    });

    it("deletes a plugin-namespace property with removeProperty and its full ident", async () => {
      const fake = use(
        fakeSchema({
          tags: [userTag("Tool", 13, { propertyIds: [55] })],
          properties: [pluginProp("Rating", 55)],
        })
      );

      const result = await ops.deleteProperty({ title: "Rating" });

      expect(fake.called("removeProperty").map((c) => c.args)).toEqual([
        ["plugin.property._test_plugin/Rating"],
      ]);
      expect(fake.called("deletePage")).toHaveLength(0);
      expect(result.detachedFrom.map((tag) => tag.title)).toEqual(["Tool"]);
      expect(fake.properties.find((p) => p.id === 55)?.deleted).toBe(true);
    });

    it("leaves a built-in tag's list to Logseq and notes an entry the delete kept", async () => {
      const base = graph();
      const fake = use(
        fakeSchema({
          ...base,
          properties: [...base.properties, builtinProp(":logseq.property/status", "Status", 60)],
        })
      );
      const task = fake.tags.find((t) => t.ident === ":logseq.class/Task");
      if (!task) throw new Error("fake has no Task tag");
      task.propertyIds = [60, 50];

      const result = await ops.deleteProperty({ title: "memberOf" });

      expect(fake.calls.some((c) => c.args[0] === task.uuid)).toBe(false);
      expect(task.propertyIds).toEqual([60, 50]);
      expect(result.detachedFrom.map((tag) => tag.title)).toEqual(["Person", "Team"]);
      expect(result.notes.join(" ")).toMatch(
        /built-in tag "Task" still lists the deleted property/
      );
    });

    it("counts a built-in tag as detached when the delete took its entry", async () => {
      const base = graph();
      const fake = use(
        fakeSchema(
          {
            ...base,
            properties: [...base.properties, builtinProp(":logseq.property/status", "Status", 60)],
          },
          { deleteMode: "retract" }
        )
      );
      const task = fake.tags.find((t) => t.ident === ":logseq.class/Task");
      if (!task) throw new Error("fake has no Task tag");
      task.propertyIds = [60, 50];

      const result = await ops.deleteProperty({ title: "memberOf" });

      expect(task.propertyIds).toEqual([60]);
      expect(result.detachedFrom.map((tag) => tag.title)).toEqual(["Person", "Task", "Team"]);
      expect(result.notes).toEqual([]);
    });

    it("reports a delete that Logseq dropped, with the detaches already done", async () => {
      use(
        fakeSchema(graph(), {
          intercept: (method) => (method === "logseq.Editor.deletePage" ? "drop" : undefined),
        })
      );

      const error = await ops.deleteProperty({ title: "memberOf" }).catch((e: unknown) => e);

      expect(error).toBeInstanceOf(LogseqApiError);
      expect((error as LogseqApiError).method).toBe("logseq.Editor.deletePage");
      expect((error as Error).message).toMatch(
        /the property :user\.property\/memberof-Ab3k9QpZ still exists and is not in the recycle bin/
      );
      expect((error as Error).message).toMatch(/detached it from tag "Person"/);
      expect((error as Error).message).toMatch(/detached it from tag "Team"/);
      expect((error as Error).message).not.toMatch(/on tag/);
    });

    it("stops before the delete when a tag's detach is dropped", async () => {
      // Recycling, as the live check saw: found after the delete, the tag
      // would list a recycled property that no tool can resolve any more.
      const fake = use(
        fakeSchema(graph(), {
          intercept: (method) =>
            method === "logseq.Editor.upsertBlockProperty" ? "drop" : undefined,
        })
      );

      const error = await ops.deleteProperty({ title: "memberOf" }).catch((e: unknown) => e);

      expect(error).toBeInstanceOf(LogseqApiError);
      expect((error as LogseqApiError).method).toBe("logseq.Editor.upsertBlockProperty");
      const message = (error as Error).message;
      expect(message).toMatch(
        /^Detaching "memberOf" from its tags reported success, but reading it back shows on tag "Person", the properties "memberOf" are still attached\./
      );
      expect(message).toMatch(/The property was not deleted/);
      // Team's detach did read back; Person's did not.
      expect(message).toMatch(/Already done before this failed: detached it from tag "Team"\./);
      expect(message).not.toMatch(/detached it from tag "Person"/);
      expect(fake.called("deletePage")).toHaveLength(0);
      expect(fake.properties.find((p) => p.id === 50)?.deleted).toBeUndefined();
    });

    it("names removeBlockProperty when a tag's emptying detach is dropped", async () => {
      const fake = use(
        fakeSchema(graph(), {
          intercept: (method, args) =>
            method === "logseq.Editor.removeBlockProperty" && args[0] === uuidFor(10)
              ? "drop"
              : undefined,
        })
      );

      const error = await ops.deleteProperty({ title: "memberOf" }).catch((e: unknown) => e);

      expect(error).toBeInstanceOf(LogseqApiError);
      expect((error as LogseqApiError).method).toBe("logseq.Editor.removeBlockProperty");
      expect((error as Error).message).toMatch(
        /on tag "Team", the properties "memberOf" are still attached/
      );
      expect(fake.called("deletePage")).toHaveLength(0);
    });

    it("reports a detach that lost the tag's other properties", async () => {
      // The reset lands but the list written after it does not.
      const fake = use(
        fakeSchema(graph(), {
          intercept: (method, args) => {
            if (method === "logseq.Editor.upsertBlockProperty" && args[0] === uuidFor(12)) {
              const person = fake.tags.find((t) => t.id === 12);
              if (person) person.propertyIds = [];
              return "drop";
            }
            return undefined;
          },
        })
      );

      await expect(ops.deleteProperty({ title: "memberOf" })).rejects.toThrow(
        /on tag "Person", the properties "Role" are not attached/
      );
      expect(fake.called("deletePage")).toHaveLength(0);
    });

    it("stops resolving the deleted property's title", async () => {
      use(fakeSchema(graph()));
      expect(await ops.resolvePropertyIdent("memberOf")).toBe(MEMBER_OF);

      await ops.deleteProperty({ title: "memberOf" });

      expect(await ops.resolvePropertyIdent("memberOf")).toBeUndefined();
    });
  });
});

describe("LogseqClient schema calls", () => {
  let originalFetch: typeof global.fetch;
  const bodies: Array<{ method: string; args: unknown[] }> = [];

  beforeEach(() => {
    originalFetch = global.fetch;
    bodies.length = 0;
    global.fetch = (async (_url: string, init?: RequestInit) => {
      bodies.push(JSON.parse(init?.body as string));
      return new Response("null", { status: 200 });
    }) as typeof fetch;
  });

  afterEach(() => {
    global.fetch = originalFetch;
  });

  it("passes the reset option to upsertBlockProperty only when given", async () => {
    const client = new LogseqClient({ minRequestIntervalMs: 0 });
    await client.upsertBlockProperty("u", "k", [1]);
    await client.upsertBlockProperty("u", "k", [1], { reset: true });

    expect(bodies.map((b) => b.args)).toEqual([
      ["u", "k", [1]],
      ["u", "k", [1], { reset: true }],
    ]);
  });

  it("calls removeProperty with the name it is given", async () => {
    const client = new LogseqClient({ minRequestIntervalMs: 0 });
    await client.removeProperty("plugin.property._test_plugin/rating");

    expect(bodies).toEqual([
      { method: "logseq.Editor.removeProperty", args: ["plugin.property._test_plugin/rating"] },
    ]);
  });

  it("refuses to remove a property outside a plugin namespace without calling Logseq", async () => {
    const ops = new LogseqOperations(new LogseqClient({ minRequestIntervalMs: 0 }));

    await expect(ops.removePluginProperty(":user.property/team-Ab3k9QpZ")).rejects.toBeInstanceOf(
      LogseqValidationError
    );
    expect(bodies).toEqual([]);
  });

  it("calls addTagExtends and removeTagExtends", async () => {
    const client = new LogseqClient({ minRequestIntervalMs: 0 });
    await client.addTagExtends("tag", "parent");
    await client.removeTagExtends("tag", "parent");

    expect(bodies).toEqual([
      { method: "logseq.Editor.addTagExtends", args: ["tag", "parent"] },
      { method: "logseq.Editor.removeTagExtends", args: ["tag", "parent"] },
    ]);
  });
});
