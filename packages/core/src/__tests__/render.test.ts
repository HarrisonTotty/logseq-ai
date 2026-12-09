import { describe, it, expect } from "vitest";
import type { Block, QueryResult } from "../types.js";
import {
  BLOCK_PROPERTY_MARKER,
  VALUE_CONTINUATION_MARKER,
  contentBlocks,
  describeChoices,
  describeProperties,
  describeValueRoots,
  flattenBlocks,
  formatProperty,
  formatRenderedPage,
  isDisplayedProperty,
  isPropertyValueBlock,
  propertiesByTitle,
  propertyLines,
  splitPropertyValueBlocks,
  valueBlockAsRoot,
  UNLOADED_VALUE,
  type PropertyHolder,
} from "../operations/render.js";
import { rejectedQueryError } from "./mocks.js";

const FROM = ":logseq.property/created-from-property";

/**
 * A query runner answering the two lookups `describeProperties` makes: the
 * property schema query (it reads `:logseq.property/type`) and the entity pull
 * (it binds ids with `ground`). Every query is recorded.
 */
function fakeQueries(schemaRows: QueryResult, entityRows: QueryResult) {
  const queries: string[] = [];
  const run = async (query: string): Promise<QueryResult> => {
    queries.push(query);
    // Logseq refuses a query with no data pattern before running it.
    const refused = rejectedQueryError(query);
    if (refused) throw new Error(refused);
    if (query.includes(":logseq.property/type")) return schemaRows;
    if (query.includes("ground")) return entityRows;
    return [];
  };
  return { run, queries };
}

describe("isDisplayedProperty", () => {
  it("shows user and plugin properties", () => {
    expect(isDisplayedProperty(":user.property/team-x1")).toBe(true);
    expect(isDisplayedProperty(":plugin.property._test_plugin/Nickname")).toBe(true);
  });

  it("shows the built-ins a user edits", () => {
    for (const ident of [
      ":block/tags",
      ":block/alias",
      ":logseq.property/status",
      ":logseq.property/priority",
      ":logseq.property/deadline",
      ":logseq.property/scheduled",
      ":logseq.property/description",
      ":logseq.property/query",
    ]) {
      expect(isDisplayedProperty(ident), ident).toBe(true);
    }
  });

  it("hides Logseq's bookkeeping", () => {
    for (const ident of [
      ":logseq.property/created-by-ref",
      ":logseq.property/created-from-property",
      ":logseq.property/heading",
      ":logseq.property/order-list-type",
      ":logseq.property.embedding/hnsw-label-updated-at",
      ":logseq.property.view/type",
      ":block/order",
      ":db/ident",
      "title",
    ]) {
      expect(isDisplayedProperty(ident), ident).toBe(false);
    }
  });

  // The API keeps these keys whole and strips them only from maps that have
  // both a uuid and a title, so they can reach a read.
  it("hides sub-namespaces of Logseq's own namespaces", () => {
    for (const ident of [
      ":block.temp/has-children?",
      ":block.temp/property-keys",
      ":db.fn/retractEntity",
      ":file.meta/x",
    ]) {
      expect(isDisplayedProperty(ident), ident).toBe(false);
    }
    // A namespace that merely starts with the same letters is somebody's data.
    expect(isDisplayedProperty(":blocker/x")).toBe(true);
  });
});

describe("splitPropertyValueBlocks", () => {
  it("takes value blocks out of the tree at every depth, without touching the input", () => {
    const valueOnPage: Block = {
      id: 9,
      uuid: "v1",
      title: "https://x",
      properties: { [FROM]: { id: 1 } },
    };
    const valueOnBlock: Block = {
      id: 8,
      uuid: "v2",
      title: "Room 4",
      properties: { [FROM]: { id: 2 } },
    };
    const child: Block = { id: 3, uuid: "c", title: "Child" };
    const parent: Block = { id: 2, uuid: "p", title: "Parent", children: [valueOnBlock, child] };
    const blocks = [parent, valueOnPage];

    const { content, values } = splitPropertyValueBlocks(blocks);

    expect(content.map((b) => b.title)).toEqual(["Parent"]);
    expect(content[0]?.children?.map((b) => b.title)).toEqual(["Child"]);
    expect([...values.keys()].sort()).toEqual([8, 9]);
    // The caller's tree is left alone.
    expect(parent.children).toHaveLength(2);
    expect(isPropertyValueBlock(valueOnPage)).toBe(true);
    expect(isPropertyValueBlock(child)).toBe(false);
  });

  // Logseq 2.0.4 shows child blocks under a text value (only url values and
  // a property's default value are leaves), and getPageBlocksTree nests them
  // under the value block. They are content.
  it("keeps the child blocks of a value block, keyed by the value block", () => {
    const deep: Block = { id: 6, uuid: "d", title: "Grandchild" };
    const nestedValue: Block = {
      id: 7,
      uuid: "v3",
      title: "Low",
      properties: { [FROM]: { id: 3 } },
      children: [{ id: 5, uuid: "n", title: "Under a nested value" }],
    };
    const underValue: Block = {
      id: 4,
      uuid: "u",
      title: "Child of value",
      children: [nestedValue, deep],
    };
    const value: Block = {
      id: 8,
      uuid: "v2",
      title: "Room 4",
      properties: { [FROM]: { id: 2 } },
      children: [underValue],
    };
    const parent: Block = { id: 2, uuid: "p", title: "Parent", children: [value] };

    const split = splitPropertyValueBlocks([parent]);

    expect(split.content).toEqual([{ ...parent, children: [] }]);
    expect([...split.values.keys()].sort()).toEqual([7, 8]);
    expect(split.valueChildren.get(8)?.map((b) => b.title)).toEqual(["Child of value"]);
    expect(split.valueChildren.get(8)?.[0]?.children?.map((b) => b.title)).toEqual(["Grandchild"]);
    expect(split.valueChildren.get(7)?.map((b) => b.title)).toEqual(["Under a nested value"]);
    // Every content block once, wherever it sits.
    expect(
      contentBlocks(split)
        .map((b) => b.title)
        .sort()
    ).toEqual(["Child of value", "Grandchild", "Parent", "Under a nested value"]);
  });

  it("flattens a tree parents-first", () => {
    const tree: Block[] = [
      { id: 1, uuid: "a", title: "A", children: [{ id: 2, uuid: "b", title: "B" }] },
      { id: 3, uuid: "c", title: "C" },
    ];
    expect(flattenBlocks(tree).map((b) => b.title)).toEqual(["A", "B", "C"]);
  });
});

describe("describeProperties", () => {
  it("names values by property type, in one schema lookup and one entity lookup", async () => {
    const page: PropertyHolder = {
      title: "Acme App",
      tags: [{ id: 10 }, { id: 11 }],
      properties: {
        ":user.property/repo-r1": 501,
        ":user.property/owner-o1": 600,
        ":user.property/score-s1": 502,
        ":user.property/done-d1": false,
        ":user.property/due-t1": Date.UTC(2026, 11, 9, 14, 30),
        ":logseq.property/created-by-ref": 700,
      },
    };
    const values = new Map<number, Block>([
      [
        501,
        {
          id: 501,
          uuid: "v1",
          title: "https://github.com/acme/app",
          properties: { [FROM]: { id: 1 } },
        },
      ],
      [
        502,
        {
          id: 502,
          uuid: "v2",
          title: "",
          properties: { [FROM]: { id: 2 }, ":logseq.property/value": 42 },
        },
      ],
    ]);
    const { run, queries } = fakeQueries(
      [
        [":user.property/repo-r1", "Repository", "url"],
        [":user.property/owner-o1", "Owner", "node"],
        [":user.property/score-s1", "Score", "number"],
        [":user.property/done-d1", "Done", "checkbox"],
        [":user.property/due-t1", "Due", "datetime"],
      ],
      [
        [{ id: 10, ident: ":logseq.class/Page", title: "Page", name: "page" }],
        [{ id: 11, ident: ":user.class/Project-p1", title: "Project", name: "project" }],
        [{ id: 600, uuid: "u600", title: "Alice", name: "alice" }],
      ]
    );

    const described = await describeProperties(run, [page], values);

    expect(described.get(page)).toEqual([
      // Built-ins first; the Page kind tag says nothing and is left out.
      { title: "Tags", ident: ":block/tags", values: ["[[Project]]"], valueIds: [[11]] },
      { title: "Done", ident: ":user.property/done-d1", values: ["false"], valueIds: [[]] },
      {
        title: "Due",
        ident: ":user.property/due-t1",
        values: ["2026-12-09T14:30Z"],
        valueIds: [[]],
      },
      {
        title: "Owner",
        ident: ":user.property/owner-o1",
        values: ["[[Alice]]"],
        valueIds: [[600]],
      },
      {
        title: "Repository",
        ident: ":user.property/repo-r1",
        values: ["https://github.com/acme/app"],
        valueIds: [[501]],
      },
      { title: "Score", ident: ":user.property/score-s1", values: ["42"], valueIds: [[502]] },
    ]);
    expect(queries).toHaveLength(2);
    // Values already in the tree are not looked up again; bookkeeping is not
    // looked up at all.
    const pull = queries.find((q) => q.includes("ground")) ?? "";
    expect(pull).toContain("[(ground [10 11 600]) [?e ...]]");
  });

  it("skips both lookups when nothing has properties", async () => {
    const { run, queries } = fakeQueries([], []);
    const described = await describeProperties(run, [{ title: "plain" }], new Map());
    expect(described.size).toBe(0);
    expect(queries).toHaveLength(0);
  });

  it("needs no schema lookup for built-ins", async () => {
    const task: PropertyHolder = {
      title: "Email Carol",
      tags: [{ id: 12 }],
      properties: {
        ":logseq.property/status": { id: 80 },
        ":logseq.property/priority": { id: 85 },
        ":logseq.property/deadline": Date.UTC(2026, 6, 1),
      },
    };
    const { run, queries } = fakeQueries(
      [],
      [
        [{ id: 12, ident: ":logseq.class/Task", title: "Task", name: "task" }],
        [{ id: 80, ident: ":logseq.property/status.todo", title: "Todo" }],
        [{ id: 85, ident: ":logseq.property/priority.high", title: "High" }],
      ]
    );

    const described = await describeProperties(run, [task], new Map());

    expect(described.get(task)?.map((p) => `${p.title}: ${p.values.join(", ")}`)).toEqual([
      "Tags: [[Task]]",
      "Status: Todo",
      "Priority: High",
      "Deadline: 2026-07-01",
    ]);
    expect(queries).toHaveLength(1);
  });

  it("leaves out tags Logseq hides, tags already in the text, and recycled values", async () => {
    const block: PropertyHolder = {
      title: "Planning #[[6a678f00-0000-4000-8000-0000000000aa]]",
      tags: [{ id: 20 }, { id: 21 }, { id: 22 }],
      properties: { ":user.property/owner-o1": [{ id: 30 }, { id: 31 }] },
    };
    const { run } = fakeQueries(
      [[":user.property/owner-o1", "Owner", "node"]],
      [
        [
          {
            id: 20,
            ident: ":logseq.class/Code-block",
            title: "Code",
            ":logseq.property.class/hide-from-node": true,
          },
        ],
        [{ id: 21, uuid: "6a678f00-0000-4000-8000-0000000000aa", title: "Meeting" }],
        [{ id: 22, title: "Project" }],
        [{ id: 30, title: "Alice", name: "alice" }],
        [{ id: 31, title: "Gone", name: "gone", ":logseq.property/deleted-at": 1785176326042 }],
      ]
    );

    const described = await describeProperties(run, [block], new Map());

    expect(described.get(block)).toEqual([
      { title: "Tags", ident: ":block/tags", values: ["[[Project]]"], valueIds: [[22]] },
      { title: "Owner", ident: ":user.property/owner-o1", values: ["[[Alice]]"], valueIds: [[30]] },
    ]);
  });

  // Logseq can store a node value as a hidden value block whose title is the
  // target's uuid; the reference pass turns `[[uuid]]` into the title.
  it("renders a node value held by a hidden value block as a reference to its target", async () => {
    const holder: PropertyHolder = {
      title: "Bob",
      properties: { ":user.property/manager-m1": { id: 40 } },
    };
    const values = new Map<number, Block>([
      [
        40,
        {
          id: 40,
          uuid: "v40",
          title: "6a678f00-0000-4000-8000-000000000003",
          properties: { [FROM]: { id: 3 } },
        },
      ],
    ]);
    const { run } = fakeQueries([[":user.property/manager-m1", "Manager", "node"]], []);

    const described = await describeProperties(run, [holder], values);

    expect(described.get(holder)?.[0]?.values).toEqual([
      "[[6a678f00-0000-4000-8000-000000000003]]",
    ]);
  });

  // Writes accept block uuids for node properties; `[[block text]]` would
  // read as a page link, and written back it would name a page.
  it("renders a node value that points at a block as its text and ((uuid))", async () => {
    const BLOCK = "6a678f00-0000-4000-8000-0000000000b1";
    const EMPTY = "6a678f00-0000-4000-8000-0000000000b2";
    const holder: PropertyHolder = {
      title: "Bob",
      properties: { ":user.property/lead-l1": [{ id: 50 }, { id: 51 }, { id: 52 }, { id: 53 }] },
    };
    const { run, queries } = fakeQueries(
      [[":user.property/lead-l1", "Lead", "node"]],
      [
        [{ id: 50, uuid: BLOCK, title: "Ship the beta\nsecond line" }],
        [{ id: 51, uuid: EMPTY, title: "" }],
        [{ id: 52, uuid: "u52", title: "Alice", name: "alice" }],
        // A choice or value block has no name either, but is no block of content.
        [{ id: 53, uuid: "u53", title: "Kept as text", [FROM]: { id: 9 } }],
      ]
    );

    const described = await describeProperties(run, [holder], new Map());

    expect(described.get(holder)?.[0]?.values).toEqual([
      `((${EMPTY}))`,
      "[[Alice]]",
      "[[Kept as text]]",
      `Ship the beta … ((${BLOCK}))`,
    ]);
    const pull = queries.find((q) => q.includes("ground")) ?? "";
    expect(pull).toContain(":logseq.property/created-from-property");
  });

  it("falls back to the ident's name and the raw value when the lookups fail", async () => {
    const holder: PropertyHolder = {
      title: "x",
      properties: { ":user.property/team-t1": "Platform", ":user.property/lead-l1": { id: 5 } },
    };
    const failing = async (): Promise<QueryResult> => {
      throw new Error("Logseq is busy");
    };

    const described = await describeProperties(failing, [holder], new Map());

    // The text value survives; the ref cannot be named, and says so rather
    // than vanishing or showing as an id.
    expect(described.get(holder)).toEqual([
      {
        title: "lead-l1",
        ident: ":user.property/lead-l1",
        values: [UNLOADED_VALUE],
        valueIds: [[]],
      },
      { title: "team-t1", ident: ":user.property/team-t1", values: ["Platform"], valueIds: [[]] },
    ]);
  });

  // Logseq 2.0.4 refuses a query made only of `ground` (no data pattern), so
  // the entity lookup has to carry one or every node value goes missing.
  it("names node values with a lookup Logseq accepts", async () => {
    const holder: PropertyHolder = {
      title: "x",
      tags: [{ id: 30 }],
      properties: { ":user.property/member-of-m1": [{ id: 7 }] },
    };
    const { run, queries } = fakeQueries(
      [[":user.property/member-of-m1", "memberOf", "node"]],
      [
        [{ id: 7, uuid: "u7", title: "Team", name: "team" }],
        [{ id: 30, uuid: "u30", title: "Person", name: "person" }],
      ]
    );

    const described = await describeProperties(run, [holder], new Map());

    expect(described.get(holder)?.map((p) => [p.title, p.values])).toEqual([
      ["Tags", ["[[Person]]"]],
      ["memberOf", ["[[Team]]"]],
    ]);
    const pull = queries.find((q) => q.includes("ground"));
    expect(pull).toContain("[?e :block/uuid _]");
  });

  it("shows a number of unknown meaning as a number once no entity has that id", async () => {
    const holder: PropertyHolder = {
      title: "x",
      properties: { ":user.property/count-c1": 7, ":user.property/when-w1": Date.UTC(2026, 0, 2) },
    };
    // The schema lookup knows neither property. Datascript's pull always
    // fills in :db/id, so the id nothing has comes back as a bare {id}.
    const { run, queries } = fakeQueries([], [[{ id: 7 }]]);

    const described = await describeProperties(run, [holder], new Map());

    expect(described.get(holder)?.map((p) => p.values[0])).toEqual(["7", "1767312000000"]);
    // Only the number in entity-id range is tried as an id.
    expect(queries.find((q) => q.includes("ground"))).toContain("[(ground [7]) [?e ...]]");
  });

  it("keeps a value with child blocks even when its text is empty", async () => {
    const holder: PropertyHolder = {
      title: "x",
      properties: { ":user.property/notes-n1": [{ id: 50 }, { id: 51 }, { id: 52 }] },
    };
    const value = (id: number, title: string): Block => ({
      id,
      uuid: `v${id}`,
      title,
      properties: { [FROM]: { id: 1 } },
    });
    const values = new Map([50, 51, 52].map((id) => [id, value(id, id === 52 ? "Text" : "")]));
    const child: Block = { id: 60, uuid: "c", title: "Written under the empty value" };
    const { run } = fakeQueries([[":user.property/notes-n1", "Notes", "default"]], []);

    const described = await describeProperties(run, [holder], values, new Map([[50, [child]]]));

    // The empty value with no children is no value at all.
    expect(described.get(holder)).toEqual([
      {
        title: "Notes",
        ident: ":user.property/notes-n1",
        values: ["", "Text"],
        valueIds: [[50], [52]],
      },
    ]);
  });

  it("never inlines an ident that could break out of the query", async () => {
    const holder: PropertyHolder = {
      title: "x",
      properties: { ":user.property/ok-1": "a", ":user.property/bad] [?x": "b" },
    };
    const { run, queries } = fakeQueries([], []);

    await describeProperties(run, [holder], new Map());

    expect(queries[0]).toContain(":user.property/ok-1");
    expect(queries[0]).not.toContain("bad]");
  });
});

describe("describeChoices", () => {
  it("lists a property page's choices in page order, ignoring other values", () => {
    const CLOSED = ":block/closed-value-property";
    const values = new Map<number, Block>([
      [
        2,
        {
          id: 2,
          uuid: "c2",
          title: "Todo",
          properties: { [FROM]: { id: 1 }, [CLOSED]: { id: 1 } },
        },
      ],
      [
        3,
        {
          id: 3,
          uuid: "c3",
          title: "Backlog",
          properties: { [FROM]: { id: 1 }, [CLOSED]: { id: 1 } },
        },
      ],
      // A number property's choice keeps its number in :logseq.property/value.
      [
        4,
        {
          id: 4,
          uuid: "c4",
          title: "",
          properties: { [FROM]: { id: 1 }, [CLOSED]: { id: 1 }, ":logseq.property/value": 3 },
        },
      ],
      [5, { id: 5, uuid: "v5", title: "a plain value", properties: { [FROM]: { id: 9 } } }],
    ]);

    expect(describeChoices(values)).toEqual({
      title: "Choices",
      ident: ":block/_closed-value-property",
      values: ["Todo", "Backlog", "3"],
    });
  });

  it("returns nothing when there are no choices", () => {
    expect(describeChoices(new Map())).toBeUndefined();
  });
});

// get_block on a value's uuid makes the value block the root of a render.
describe("valueBlockAsRoot", () => {
  it("drops the value markers and keeps the rest, without touching the input", () => {
    const child: Block = { id: 3, uuid: "c", title: "Under the value" };
    const value: Block = {
      id: 2,
      uuid: "v",
      title: "Room 4",
      properties: { [FROM]: { id: 9 }, ":user.property/note-N1": "kept" },
      children: [child],
    };

    const root = valueBlockAsRoot(value);

    expect(root).toEqual({
      id: 2,
      uuid: "v",
      title: "Room 4",
      properties: { ":user.property/note-N1": "kept" },
      children: [child],
    });
    expect(isPropertyValueBlock(root)).toBe(false);
    expect(isPropertyValueBlock(value)).toBe(true);
  });

  it("gives a number value its number as text and a choice no markers", () => {
    const root = valueBlockAsRoot({
      id: 4,
      uuid: "c4",
      title: "",
      properties: {
        [FROM]: { id: 1 },
        ":block/closed-value-property": { id: 1 },
        ":logseq.property/value": 3,
      },
    });

    expect(root.title).toBe("3");
    expect(root.properties).toEqual({ ":logseq.property/value": 3 });
    expect(isPropertyValueBlock(root)).toBe(false);
  });
});

describe("describeValueRoots", () => {
  const plain: Block = { id: 1, uuid: "p", title: "Not a value" };

  it("names the property from getBlock's summary without a query", async () => {
    const { run, queries } = fakeQueries([], []);
    const value: Block = {
      id: 2,
      uuid: "v",
      title: "Room 4",
      properties: { [FROM]: { id: 9, title: "Location", ident: ":user.property/location-L1" } },
    };

    const intros = await describeValueRoots(run, [plain, value]);

    expect([...intros]).toEqual([[2, 'Value of the "Location" property:']]);
    expect(queries).toHaveLength(0);
  });

  it("looks up properties that arrive as refs, in one query", async () => {
    const { run, queries } = fakeQueries(
      [],
      [
        [{ id: 9, ident: ":user.property/location-L1", title: "Location" }],
        // No title: the ident's name part stands in.
        [{ id: 7, ident: ":logseq.property/status" }],
      ]
    );
    const blocks: Block[] = [
      { id: 2, uuid: "v", title: "Room 4", properties: { [FROM]: { id: 9 } } },
      {
        id: 3,
        uuid: "c",
        title: "Todo",
        properties: { [FROM]: 7, ":block/closed-value-property": { id: 7 } },
      },
      { id: 4, uuid: "u", title: "Orphan", properties: { [FROM]: { id: 8 } } },
    ];

    const intros = await describeValueRoots(run, blocks);

    expect(intros.get(2)).toBe('Value of the "Location" property:');
    expect(intros.get(3)).toBe('Choice of the "status" property:');
    expect(intros.get(4)).toBe("Property value:");
    expect(queries).toHaveLength(1);
  });

  it("costs nothing when no root is a value", async () => {
    const { run, queries } = fakeQueries([], []);
    expect(await describeValueRoots(run, [plain])).toEqual(new Map());
    expect(queries).toHaveLength(0);
  });
});

describe("formatRenderedPage", () => {
  it("puts the properties in a labeled section ahead of the blocks", () => {
    const text = formatRenderedPage({
      properties: [
        { title: "Tags", ident: ":block/tags", values: ["[[Person]]"] },
        {
          title: "Notes",
          ident: ":user.property/notes-n1",
          values: ["line one\nline two\n- not a child\n\nlast"],
        },
      ],
      content: "- First",
    });

    // Continuation lines are marked, so a value line reading "- ..." cannot
    // pass for a block.
    expect(text).toBe(
      [
        "Properties:",
        "  Tags: [[Person]]",
        "  Notes: line one",
        "    | line two",
        "    | - not a child",
        "    |",
        "    | last",
        "",
        "Blocks:",
        "- First",
      ].join("\n")
    );
  });

  it("says so when a page with properties has no blocks", () => {
    expect(
      formatRenderedPage({
        properties: [{ title: "Tags", ident: ":block/tags", values: ["[[Person]]"] }],
        content: "",
      })
    ).toBe("Properties:\n  Tags: [[Person]]\n\nBlocks:\n(none)");
  });

  it("renders a page without properties as its outline alone", () => {
    expect(formatRenderedPage({ properties: [], content: "- First" })).toBe("- First");
  });

  it("uses a block property marker that is not a list bullet", () => {
    expect(BLOCK_PROPERTY_MARKER).not.toMatch(/^[-*+]$/);
  });
});

describe("formatProperty", () => {
  const notes = { title: "Notes", ident: ":user.property/notes-n1" };

  it("marks continuation lines only when given an indent", () => {
    const property = { ...notes, values: ["one\n- two"] };
    expect(formatProperty(property)).toBe("Notes: one\n- two");
    expect(formatProperty(property, "    ")).toBe(
      `Notes: one\n    ${VALUE_CONTINUATION_MARKER} - two`
    );
  });

  it("prints a value without text as a bare title", () => {
    expect(formatProperty({ ...notes, values: [""] })).toBe("Notes:");
    expect(formatProperty({ ...notes, values: ["", "Text"] })).toBe("Notes: Text");
  });

  it("uses a continuation marker that is not a list bullet", () => {
    expect(VALUE_CONTINUATION_MARKER).not.toMatch(/^[-*+]$/);
    expect(VALUE_CONTINUATION_MARKER).not.toBe(BLOCK_PROPERTY_MARKER);
  });
});

describe("propertyLines", () => {
  const child = (id: number): Block => ({ id, uuid: `c${id}`, title: `Child ${id}` });
  const notes = { title: "Notes", ident: ":user.property/notes-n1" };

  it("keeps a property on one line, its value's child blocks under it", () => {
    const lines = propertyLines(
      { ...notes, values: ["Only"], valueIds: [[50]] },
      new Map([[50, [child(1), child(2)]]])
    );
    expect(lines).toEqual([
      { property: { ...notes, values: ["Only"] }, children: [child(1), child(2)] },
    ]);
  });

  it("gives each value its own line when several values and some have child blocks", () => {
    const lines = propertyLines(
      { ...notes, values: ["A", "B", "C"], valueIds: [[50], [51], [52]] },
      new Map([
        [50, [child(1)]],
        [52, [child(2)]],
      ])
    );
    expect(lines).toEqual([
      { property: { ...notes, values: ["A"] }, children: [child(1)] },
      { property: { ...notes, values: ["B"] }, children: [] },
      { property: { ...notes, values: ["C"] }, children: [child(2)] },
    ]);
  });

  it("keeps several values on one line when none has child blocks", () => {
    expect(
      propertyLines({ ...notes, values: ["A", "B"], valueIds: [[50], [51]] }, new Map())
    ).toEqual([{ property: { ...notes, values: ["A", "B"] }, children: [] }]);
    // A property without value ids (a Choices line, say) takes one line too.
    expect(propertyLines({ ...notes, values: ["A"] }, new Map([[50, [child(1)]]]))).toEqual([
      { property: { ...notes, values: ["A"] }, children: [] },
    ]);
  });
});

describe("propertiesByTitle", () => {
  it("keys values by title, qualifying a repeated title with its ident", () => {
    expect(
      propertiesByTitle([
        { title: "Status", ident: ":logseq.property/status", values: ["Todo"] },
        { title: "Status", ident: ":user.property/status-s1", values: ["Draft"] },
        {
          title: "Attendee",
          ident: ":user.property/attendee-a1",
          values: ["[[Alice]]", "[[Bob]]"],
        },
      ])
    ).toEqual({
      Status: "Todo",
      "Status (:user.property/status-s1)": "Draft",
      Attendee: "[[Alice]], [[Bob]]",
    });
  });
});
