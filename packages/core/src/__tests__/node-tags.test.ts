import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { LogseqClient } from "../logseq-client.js";
import { LogseqOperations } from "../operations/index.js";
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
  deleted?: boolean;
}

interface FakeNode {
  id: number;
  uuid: string;
  /** Page title or block text */
  title: string;
  /** Set for pages: the lower-cased title */
  name?: string;
  tagIds: number[];
  builtIn?: boolean;
  deleted?: boolean;
  /** Entity id of the block's page */
  pageId?: number;
}

// Hex letters in every uuid, so that a test passing one upper-cased checks
// that it is lower-cased before use.
const uuidFor = (id: number): string => `aaaaaaaa-bbbb-4ccc-8ddd-${String(id).padStart(12, "0")}`;

const PAGE_CLASS = 1;
const TAG_CLASS = 2;
const JOURNAL_CLASS = 3;
const TASK_CLASS = 4;

const builtinTag = (id: number, name: string): FakeTag => ({
  id,
  uuid: uuidFor(id),
  ident: `:logseq.class/${name}`,
  title: name,
});

const userTag = (title: string, id: number, extra: Partial<FakeTag> = {}): FakeTag => ({
  id,
  uuid: uuidFor(id),
  ident: `:user.class/${title.replace(/ /g, "-")}-Ab3k9QpZ`,
  title,
  ...extra,
});

const page = (title: string, id: number, extra: Partial<FakeNode> = {}): FakeNode => ({
  id,
  uuid: uuidFor(id),
  title,
  name: title.toLowerCase(),
  tagIds: [PAGE_CLASS],
  ...extra,
});

const block = (title: string, id: number, pageId: number, extra: Partial<FakeNode> = {}) => ({
  id,
  uuid: uuidFor(id),
  title,
  tagIds: [],
  pageId,
  ...extra,
});

/**
 * A fake Logseq answering the queries add/remove tags issue and applying
 * `addBlockTag` / `removeBlockTag` to the node's `:block/tags`.
 *
 * @param options.intercept - Return a Response to answer a call with it, or
 *   `"drop"` to report success without applying the write
 */
function fakeGraph(
  initial: { tags?: FakeTag[]; nodes?: FakeNode[] },
  options: { intercept?: (method: string, args: unknown[]) => Response | "drop" | undefined } = {}
) {
  const tags: FakeTag[] = [
    builtinTag(PAGE_CLASS, "Page"),
    builtinTag(TAG_CLASS, "Tag"),
    builtinTag(JOURNAL_CLASS, "Journal"),
    builtinTag(TASK_CLASS, "Task"),
    ...(initial.tags ?? []),
  ];
  const nodes: FakeNode[] = [...(initial.nodes ?? [])];
  const calls: Array<{ method: string; args: unknown[] }> = [];

  const answer = (value: unknown) => logseqResponse(value);
  // Datascript compares uuids by their string, so the query must use the
  // stored (lower-case) form.
  const nodeByUuid = (uuid: unknown) => nodes.find((n) => n.uuid === uuid);
  const tagByUuid = (uuid: unknown) => tags.find((t) => t.uuid === uuid);
  const uuidIn = (query: string) => /#uuid "([^"]+)"/.exec(query)?.[1];

  // The answers below depend on the clauses the query really has, so a test
  // fails when a recycle-bin or built-in clause goes missing.
  const binds = (query: string, attribute: string, variable: string) =>
    query
      .split("\n")
      .some(
        (line) =>
          line.includes("(get-else $ ") && line.includes(` ${attribute} false) ?${variable}]`)
      );
  /** The built-in and deleted columns, each set only if the query binds it. */
  const flags = (query: string, entity: { builtIn?: boolean; deleted?: boolean }) => [
    binds(query, ":logseq.property/built-in?", "built-in") ? (entity.builtIn ?? false) : false,
    binds(query, ":logseq.property/deleted-at", "deleted") && entity.deleted
      ? 1765000000000
      : false,
  ];
  const tagEntity = (t: FakeTag) => ({
    builtIn: t.ident.startsWith(":logseq."),
    deleted: t.deleted ?? false,
  });

  const runQuery = (query: string): unknown[][] => {
    if (query.includes("[:find ?t ?uuid ?ident ?title")) {
      const liveOnly = query.includes("[?t :logseq.property/deleted-at _]");
      return tags
        .filter((t) => !(liveOnly && t.deleted))
        .map((t) => [t.id, t.uuid, t.ident, t.title]);
    }
    if (query.includes("[:find ?e ?title ?name ?built-in ?deleted")) {
      const node = nodeByUuid(uuidIn(query));
      const tag = tagByUuid(uuidIn(query));
      if (tag)
        return [[tag.id, tag.title, tag.title.toLowerCase(), ...flags(query, tagEntity(tag))]];
      if (!node) return [];
      return [[node.id, node.title, node.name ?? "", ...flags(query, node)]];
    }
    if (query.includes("[:find ?pg")) {
      // The block's page; if the query keeps only recycled pages, only when
      // it is recycled.
      const node = nodeByUuid(uuidIn(query));
      const onPage = nodes.find((n) => n.id === node?.pageId);
      if (!onPage) return [];
      const recycledOnly = query.includes("[?pg :logseq.property/deleted-at _]");
      return !recycledOnly || onPage.deleted ? [[onPage.id]] : [];
    }
    if (query.includes("[:find ?p ?uuid ?title ?built-in ?deleted")) {
      const name = /\[\?p :block\/name "((?:[^"\\]|\\.)*)"\]/.exec(query)?.[1];
      return [
        ...nodes
          .filter((n) => n.name !== undefined && n.name === name)
          .map((n) => [n.id, n.uuid, n.title, ...flags(query, n)]),
        ...tags
          .filter((t) => t.title.toLowerCase() === name)
          .map((t) => [t.id, t.uuid, t.title, ...flags(query, tagEntity(t))]),
      ];
    }
    if (query.includes("[?n :block/tags ?t]")) {
      const uuid = uuidIn(query);
      const node = nodeByUuid(uuid);
      if (node) return node.tagIds.map((id) => [id]);
      return tagByUuid(uuid) ? [[TAG_CLASS]] : [];
    }
    return [];
  };

  const fetchImpl = async (_url: string, init?: RequestInit): Promise<Response> => {
    const { method, args } = JSON.parse(init?.body as string) as {
      method: string;
      args: unknown[];
    };
    calls.push({ method, args });
    const refused = refusedQueryResponse(method, args);
    if (refused) return refused;

    const intercepted = options.intercept?.(method, args);
    if (intercepted instanceof Response) return intercepted;
    if (intercepted === "drop") return answer(null);

    switch (method) {
      case "logseq.DB.datascriptQuery":
        return answer(runQuery(args[0] as string));

      case "logseq.Editor.addBlockTag": {
        const node = nodeByUuid(args[0]);
        const tag = tagByUuid(args[1]);
        if (!tag) return new Response(JSON.stringify({ error: "Not a tag" }), { status: 500 });
        // Logseq does nothing, and says nothing, for a node that isn't there.
        if (node && !node.tagIds.includes(tag.id)) node.tagIds.push(tag.id);
        return answer(null);
      }

      case "logseq.Editor.removeBlockTag": {
        const node = nodeByUuid(args[0]);
        const tag = tagByUuid(args[1]);
        if (!tag) return new Response(JSON.stringify({ error: "Not a tag" }), { status: 500 });
        if (node) node.tagIds = node.tagIds.filter((id) => id !== tag.id);
        return answer(null);
      }

      default:
        return new Response(JSON.stringify({ error: `unexpected ${method}` }), { status: 500 });
    }
  };

  const called = (method: string) => calls.filter((c) => c.method === `logseq.Editor.${method}`);
  const writes = () =>
    calls.filter((c) => c.method !== "logseq.DB.datascriptQuery").map((c) => c.method);

  return { fetchImpl, calls, called, writes, tags, nodes };
}

// =============================================================================
// Tests
// =============================================================================

describe("LogseqOperations add/remove tags", () => {
  let ops: LogseqOperations;
  let originalFetch: typeof global.fetch;

  const use = (fake: ReturnType<typeof fakeGraph>) => {
    global.fetch = fake.fetchImpl as typeof fetch;
    return fake;
  };

  const person = userTag("Person", 10);
  const engineer = userTag("Engineer", 11);
  const bigProject = userTag("Big Project", 12);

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
  });

  // ---------------------------------------------------------------------------
  // add_tags
  // ---------------------------------------------------------------------------

  describe("addTags", () => {
    it("tags a page found by title with tag uuids, and reads its tags back", async () => {
      const fake = use(fakeGraph({ tags: [person, engineer], nodes: [page("John Doe", 100)] }));

      const result = await ops.addTags({ target: "john doe", tags: ["Person", "engineer"] });

      expect(fake.called("addBlockTag").map((c) => c.args)).toEqual([
        [uuidFor(100), person.uuid],
        [uuidFor(100), engineer.uuid],
      ]);
      expect(result).toEqual({
        node: { uuid: uuidFor(100), title: "John Doe", kind: "page" },
        changed: [
          { uuid: person.uuid, ident: person.ident, title: "Person" },
          { uuid: engineer.uuid, ident: engineer.ident, title: "Engineer" },
        ],
        unchanged: [],
        // The Page tag every page carries is not shown.
        tags: [
          { uuid: engineer.uuid, ident: engineer.ident, title: "Engineer" },
          { uuid: person.uuid, ident: person.ident, title: "Person" },
        ],
        notes: [],
      });
      expect(fake.nodes[0]?.tagIds).toEqual([PAGE_CLASS, 10, 11]);
    });

    it("accepts tags as #Tag, #[[Tag]], [[Tag]], uuid or ident, and drops repeats", async () => {
      const fake = use(
        fakeGraph({ tags: [person, engineer, bigProject], nodes: [page("John Doe", 100)] })
      );

      const result = await ops.addTags({
        target: "[[John Doe]]",
        tags: ["#Person", "#[[Big Project]]", engineer.uuid, person.ident, "[[person]]"],
      });

      expect(fake.called("addBlockTag").map((c) => c.args[1])).toEqual([
        person.uuid,
        bigProject.uuid,
        engineer.uuid,
      ]);
      expect(result.changed.map((t) => t.title)).toEqual(["Person", "Big Project", "Engineer"]);
    });

    it("tags a block by uuid, given in any case or as ((uuid))", async () => {
      const text = `met [[${uuidFor(100)}]]`;
      const fake = use(
        fakeGraph({ tags: [person], nodes: [page("Notes", 100), block(text, 101, 100)] })
      );
      const upper = uuidFor(101).toUpperCase();
      expect(upper).not.toBe(uuidFor(101));

      const result = await ops.addTags({ target: `((${upper}))`, tags: ["Person"] });

      // Logseq stores uuids lower-cased and compares them as strings, so the
      // write and both reads of the node's tags must use the stored form.
      expect(fake.called("addBlockTag")[0]?.args).toEqual([uuidFor(101), person.uuid]);
      const tagReads = fake.calls
        .filter((c) => c.method === "logseq.DB.datascriptQuery")
        .map((c) => String(c.args[0]))
        .filter((query) => query.includes("[?n :block/tags ?t]"));
      expect(tagReads).toHaveLength(2);
      for (const query of tagReads) expect(query).toContain(`#uuid "${uuidFor(101)}"`);
      expect(result.node).toEqual({ uuid: uuidFor(101), title: text, kind: "block" });
      expect(result.tags.map((t) => t.title)).toEqual(["Person"]);
    });

    it("tags a page given by uuid as a page", async () => {
      use(fakeGraph({ tags: [person], nodes: [page("John Doe", 100)] }));

      const result = await ops.addTags({ target: uuidFor(100), tags: ["Person"] });

      expect(result.node.kind).toBe("page");
    });

    it("leaves tags the node already has alone", async () => {
      const fake = use(
        fakeGraph({
          tags: [person, engineer],
          nodes: [page("John Doe", 100, { tagIds: [PAGE_CLASS, 10] })],
        })
      );

      const result = await ops.addTags({ target: "John Doe", tags: ["Person", "Engineer"] });

      expect(fake.called("addBlockTag").map((c) => c.args[1])).toEqual([engineer.uuid]);
      expect(result.changed.map((t) => t.title)).toEqual(["Engineer"]);
      expect(result.unchanged.map((t) => t.title)).toEqual(["Person"]);
      expect(result.notes).toEqual([]);
    });

    it("writes nothing when every tag is already there", async () => {
      const fake = use(
        fakeGraph({
          tags: [person],
          nodes: [page("John Doe", 100, { tagIds: [PAGE_CLASS, 10] })],
        })
      );

      const result = await ops.addTags({ target: "John Doe", tags: ["Person"] });

      expect(fake.writes()).toEqual([]);
      expect(result.changed).toEqual([]);
      expect(result.unchanged.map((t) => t.title)).toEqual(["Person"]);
      // An empty `changed` already says it; a note would only repeat it.
      expect(result.notes).toEqual([]);
    });

    it("refuses unknown tags, naming every one, before writing anything", async () => {
      const fake = use(fakeGraph({ tags: [person], nodes: [page("John Doe", 100)] }));

      const error = await ops
        .addTags({ target: "John Doe", tags: ["Person", "Persn", "#Enginer"] })
        .catch((e: unknown) => e);

      expect(error).toBeInstanceOf(LogseqNotFoundError);
      expect((error as Error).message).toContain('"Persn", "#Enginer"');
      expect((error as Error).message).toContain("create them with create_tag");
      expect(fake.writes()).toEqual([]);
      expect(fake.tags.map((t) => t.title)).not.toContain("Persn");
    });

    it("does not resolve a recycled tag", async () => {
      const fake = use(
        fakeGraph({
          tags: [userTag("Old", 13, { deleted: true })],
          nodes: [page("John Doe", 100)],
        })
      );

      await expect(ops.addTags({ target: "John Doe", tags: ["Old"] })).rejects.toBeInstanceOf(
        LogseqNotFoundError
      );
      expect(fake.writes()).toEqual([]);
    });

    it("prefers a user tag over a plugin one with the same title", async () => {
      const plugin = { ...userTag("Person", 20), ident: ":plugin.class._test_plugin/Person" };
      const fake = use(fakeGraph({ tags: [plugin, person], nodes: [page("John Doe", 100)] }));

      await ops.addTags({ target: "John Doe", tags: ["Person"] });

      expect(fake.called("addBlockTag")[0]?.args[1]).toBe(person.uuid);
    });

    it("refuses an ambiguous tag title", async () => {
      const twin = { ...userTag("Person", 21), ident: ":user.class/Person-Zz9x8YwV" };
      const fake = use(fakeGraph({ tags: [person, twin], nodes: [page("John Doe", 100)] }));

      await expect(ops.addTags({ target: "John Doe", tags: ["person"] })).rejects.toThrow(
        /ambiguous/
      );
      expect(fake.writes()).toEqual([]);
    });

    it.each(["Page", "Journal", "#Tag"])("refuses the structural tag %s", async (tag) => {
      const fake = use(fakeGraph({ nodes: [page("John Doe", 100)] }));

      await expect(ops.addTags({ target: "John Doe", tags: [tag] })).rejects.toThrow(
        /decide what kind of node/
      );
      expect(fake.writes()).toEqual([]);
    });

    it("allows built-in tags that are not structural, such as Task", async () => {
      const fake = use(fakeGraph({ nodes: [page("Notes", 100), block("ship it", 101, 100)] }));

      await ops.addTags({ target: uuidFor(101), tags: ["Task"] });

      expect(fake.called("addBlockTag")[0]?.args[1]).toBe(uuidFor(TASK_CLASS));
    });

    it("refuses to make a tag tag itself", async () => {
      const fake = use(fakeGraph({ tags: [person] }));

      await expect(ops.addTags({ target: "Person", tags: ["Person"] })).rejects.toThrow(
        /can't tag itself/
      );
      expect(fake.writes()).toEqual([]);
    });

    it("refuses an unknown page or uuid", async () => {
      use(fakeGraph({ tags: [person] }));

      await expect(ops.addTags({ target: "Nobody", tags: ["Person"] })).rejects.toThrow(
        "page not found: Nobody"
      );
      await expect(ops.addTags({ target: uuidFor(404), tags: ["Person"] })).rejects.toThrow(
        `block not found: ${uuidFor(404)}`
      );
    });

    it("refuses a page in the recycle bin", async () => {
      const fake = use(
        fakeGraph({ tags: [person], nodes: [page("John Doe", 100, { deleted: true })] })
      );

      await expect(ops.addTags({ target: "John Doe", tags: ["Person"] })).rejects.toThrow(
        /recycle bin; restore it with restore_page/
      );
      await expect(ops.addTags({ target: uuidFor(100), tags: ["Person"] })).rejects.toThrow(
        /recycle bin/
      );
      expect(fake.writes()).toEqual([]);
    });

    it("refuses a block on a recycled page", async () => {
      const fake = use(
        fakeGraph({
          tags: [person],
          nodes: [page("Gone", 100, { deleted: true }), block("text", 101, 100)],
        })
      );

      await expect(ops.addTags({ target: uuidFor(101), tags: ["Person"] })).rejects.toThrow(
        /or on a page that is/
      );
      expect(fake.writes()).toEqual([]);
    });

    it("picks the live page when a recycled one shares its title", async () => {
      const fake = use(
        fakeGraph({
          tags: [person],
          nodes: [page("John Doe", 100, { deleted: true }), page("John Doe", 101)],
        })
      );

      await ops.addTags({ target: "John Doe", tags: ["Person"] });

      expect(fake.called("addBlockTag")[0]?.args[0]).toBe(uuidFor(101));
    });

    it("refuses an ambiguous page title, listing the uuids", async () => {
      const fake = use(
        fakeGraph({
          tags: [person],
          nodes: [
            page("Apple", 100, { tagIds: [PAGE_CLASS, 10] }),
            page("Apple", 101, { tagIds: [PAGE_CLASS, 11] }),
          ],
        })
      );

      const error = await ops.addTags({ target: "apple", tags: ["Person"] }).catch((e) => e);

      expect(error).toBeInstanceOf(LogseqValidationError);
      expect((error as Error).message).toContain(uuidFor(100));
      expect((error as Error).message).toContain(uuidFor(101));
      expect((error as Error).message).toContain("Pass the uuid instead");
      expect(fake.writes()).toEqual([]);
    });

    it("refuses a built-in page", async () => {
      const fake = use(
        fakeGraph({ tags: [person], nodes: [page("Contents", 100, { builtIn: true })] })
      );

      await expect(ops.addTags({ target: "Contents", tags: ["Person"] })).rejects.toThrow(
        /built into Logseq/
      );
      expect(fake.writes()).toEqual([]);
    });

    it("refuses an empty target or tag list", async () => {
      use(fakeGraph({ tags: [person] }));

      await expect(ops.addTags({ target: " [[ ]] ", tags: ["Person"] })).rejects.toBeInstanceOf(
        LogseqValidationError
      );
      await expect(ops.addTags({ target: "John Doe", tags: [] })).rejects.toBeInstanceOf(
        LogseqValidationError
      );
    });

    it("reports a tag write Logseq dropped, naming what was already done", async () => {
      const fake = use(
        fakeGraph(
          { tags: [person, engineer], nodes: [page("John Doe", 100)] },
          {
            intercept: (method, args) =>
              method === "logseq.Editor.addBlockTag" && args[1] === engineer.uuid
                ? "drop"
                : undefined,
          }
        )
      );

      const error = await ops
        .addTags({ target: "John Doe", tags: ["Person", "Engineer"] })
        .catch((e: unknown) => e);

      const message = (error as Error).message;
      expect(error).toBeInstanceOf(LogseqApiError);
      expect(message).toContain('it is not tagged "Engineer"');
      expect(message).toContain("another page with the same title already has");
      // Only the write that read back counts as done.
      expect(message).toContain('Already done before this failed: added "Person".');
      expect(message).not.toContain('added "Engineer"');
      expect(fake.nodes[0]?.tagIds).toEqual([PAGE_CLASS, 10]);
    });

    it("stops at a tag write Logseq rejects, naming what was already done", async () => {
      const fake = use(
        fakeGraph(
          { tags: [person, engineer], nodes: [page("John Doe", 100)] },
          {
            intercept: (method, args) =>
              method === "logseq.Editor.addBlockTag" && args[1] === engineer.uuid
                ? new Response(JSON.stringify({ error: "DB write failed" }), { status: 500 })
                : undefined,
          }
        )
      );

      const error = await ops
        .addTags({ target: "John Doe", tags: ["Person", "Engineer", "Person"] })
        .catch((e: unknown) => e);

      expect(error).toBeInstanceOf(LogseqApiError);
      expect((error as Error).message).toContain("DB write failed");
      expect((error as Error).message).toContain('added "Person"');
      expect(fake.called("addBlockTag")).toHaveLength(2);
    });
  });

  // ---------------------------------------------------------------------------
  // remove_tags
  // ---------------------------------------------------------------------------

  describe("removeTags", () => {
    it("removes tags, skips ones the node lacks, and reads its tags back", async () => {
      const fake = use(
        fakeGraph({
          tags: [person, engineer, bigProject],
          nodes: [page("John Doe", 100, { tagIds: [PAGE_CLASS, 10, 11] })],
        })
      );

      const result = await ops.removeTags({
        target: "John Doe",
        tags: ["Person", "Big Project"],
      });

      expect(fake.called("removeBlockTag").map((c) => c.args)).toEqual([
        [uuidFor(100), person.uuid],
      ]);
      expect(result.changed.map((t) => t.title)).toEqual(["Person"]);
      expect(result.unchanged.map((t) => t.title)).toEqual(["Big Project"]);
      expect(result.tags.map((t) => t.title)).toEqual(["Engineer"]);
      expect(result.notes).toEqual([]);
      // The page keeps its Page tag.
      expect(fake.nodes[0]?.tagIds).toEqual([PAGE_CLASS, 11]);
    });

    it("writes nothing when the node has none of the tags", async () => {
      const fake = use(fakeGraph({ tags: [person], nodes: [page("John Doe", 100)] }));

      const result = await ops.removeTags({ target: "John Doe", tags: ["Person"] });

      expect(fake.writes()).toEqual([]);
      expect(result.changed).toEqual([]);
      expect(result.unchanged.map((t) => t.title)).toEqual(["Person"]);
      expect(result.notes).toEqual([]);
    });

    it("refuses to remove a structural tag such as Page", async () => {
      const fake = use(fakeGraph({ nodes: [page("John Doe", 100)] }));

      await expect(ops.removeTags({ target: "John Doe", tags: ["Page"] })).rejects.toThrow(
        /decide what kind of node/
      );
      expect(fake.writes()).toEqual([]);
    });

    it("refuses unknown tags before removing any", async () => {
      const fake = use(
        fakeGraph({
          tags: [person],
          nodes: [page("John Doe", 100, { tagIds: [PAGE_CLASS, 10] })],
        })
      );

      await expect(
        ops.removeTags({ target: "John Doe", tags: ["Person", "Ghost"] })
      ).rejects.toBeInstanceOf(LogseqNotFoundError);
      expect(fake.writes()).toEqual([]);
    });

    it("warns when a block's text still carries a removed tag inline", async () => {
      const text = `review the plan #[[${person.uuid.toUpperCase()}]] with [[${uuidFor(100)}]]`;
      expect(text).not.toContain(person.uuid);
      use(
        fakeGraph({
          tags: [person, engineer],
          nodes: [page("Notes", 100), block(text, 101, 100, { tagIds: [10, 11] })],
        })
      );

      const result = await ops.removeTags({ target: uuidFor(101), tags: ["Person", "Engineer"] });

      expect(result.notes).toEqual([
        "The block's text still contains the inline tag #Person; Logseq may add the tag back " +
          "when the text is next saved. Edit the text with update_block to remove it.",
      ]);
    });

    it("does not warn about a plain reference to the tag's page", async () => {
      use(
        fakeGraph({
          tags: [person],
          nodes: [page("Notes", 100), block(`see [[${person.uuid}]]`, 101, 100, { tagIds: [10] })],
        })
      );

      const result = await ops.removeTags({ target: uuidFor(101), tags: ["Person"] });

      expect(result.notes).toEqual([]);
    });

    it("reports a removal Logseq dropped", async () => {
      use(
        fakeGraph(
          {
            tags: [person],
            nodes: [page("John Doe", 100, { tagIds: [PAGE_CLASS, 10] })],
          },
          {
            intercept: (method) => (method === "logseq.Editor.removeBlockTag" ? "drop" : undefined),
          }
        )
      );

      const error = await ops
        .removeTags({ target: "John Doe", tags: ["Person"] })
        .catch((e: unknown) => e);

      expect(error).toBeInstanceOf(LogseqApiError);
      expect((error as Error).message).toContain('it is still tagged "Person"');
      expect((error as Error).message).not.toContain("Already done");
      expect((error as Error).message).not.toContain("same title");
      expect((error as LogseqApiError).method).toBe("logseq.Editor.removeBlockTag");
    });
  });
});
