import { describe, it, expect } from "vitest";
import {
  BUILT_IN_PAGE_REF_PROPERTIES,
  REF_PROPERTY_IDENTS_QUERY,
  parsePropertyReferences,
  parseRefPropertyIdents,
  propertyReferencesQuery,
} from "../operations/property-refs.js";

const TEAM = "6a678ba2-0000-4000-8000-0000000000a1";
const ALICE = "6a678ba2-0000-4000-8000-0000000000a2";
const BOB = "6a678ba2-0000-4000-8000-0000000000a3";

describe("REF_PROPERTY_IDENTS_QUERY", () => {
  it("selects non-built-in, live properties typed node or date", () => {
    expect(REF_PROPERTY_IDENTS_QUERY).toContain("[?prop :logseq.property/type ?type]");
    expect(REF_PROPERTY_IDENTS_QUERY).toContain("[(contains? #{:node :date} ?type)]");
    expect(REF_PROPERTY_IDENTS_QUERY).toContain("(not [?prop :logseq.property/built-in? true])");
    expect(REF_PROPERTY_IDENTS_QUERY).toContain("(not [?prop :logseq.property/deleted-at _])");
  });
});

describe("BUILT_IN_PAGE_REF_PROPERTIES", () => {
  it("covers aliases, page tags and assignees", () => {
    expect([...BUILT_IN_PAGE_REF_PROPERTIES]).toEqual([
      ":block/alias",
      ":logseq.property/page-tags",
      ":logseq.property/assignee",
    ]);
  });
});

describe("parseRefPropertyIdents", () => {
  it("keeps user and plugin idents", () => {
    expect(
      parseRefPropertyIdents([
        [":user.property/memberOf-Xk3_9a-b"],
        [":plugin.property._test_plugin/owner"],
      ])
    ).toEqual([":user.property/memberOf-Xk3_9a-b", ":plugin.property._test_plugin/owner"]);
  });

  it("adds a missing leading colon and deduplicates", () => {
    expect(
      parseRefPropertyIdents([["user.property/team-abc"], [":user.property/team-abc"]])
    ).toEqual([":user.property/team-abc"]);
  });

  it("accepts every character Logseq keeps in an ident name", () => {
    expect(parseRefPropertyIdents([[":user.property/a*b+c!d_e'f?g<h>i=j-k"]])).toEqual([
      ":user.property/a*b+c!d_e'f?g<h>i=j-k",
    ]);
  });

  it.each([
    [':user.property/x ?p] [(ground "boom")'],
    [":user.property/has space"],
    [":user.property/1starts-with-digit"],
    [":no-namespace"],
    [""],
  ])("drops %j, which cannot be inlined as a keyword", (ident) => {
    expect(parseRefPropertyIdents([[ident]])).toEqual([]);
  });

  it("ignores non-string cells", () => {
    expect(parseRefPropertyIdents([[42], [null], []])).toEqual([]);
  });
});

describe("propertyReferencesQuery", () => {
  it("follows each property through its own attribute-index lookup", () => {
    const query = propertyReferencesQuery(
      [":user.property/memberof-abc", ":block/alias"],
      "[?p :block/name]"
    );

    expect(query).toContain("[?holder :user.property/memberof-abc ?p]");
    expect(query).toContain("[?holder :block/alias ?p]");
    // A variable attribute would make Datascript scan the whole graph.
    expect(query).not.toMatch(/\[\?holder \?\w+ \?p\]/);
  });

  it("includes the target constraints", () => {
    expect(propertyReferencesQuery([":block/alias"], "[?p :block/name]")).toContain(
      "[?p :block/name]"
    );
  });

  it("attributes a block's property to the block's page", () => {
    expect(propertyReferencesQuery([":block/alias"], "")).toContain(
      "[(get-else $ ?holder :block/page ?holder) ?source]"
    );
  });

  it("ignores references held by recycled blocks or pages", () => {
    const query = propertyReferencesQuery([":block/alias"], "");
    expect(query).toContain("(not [?holder :logseq.property/deleted-at _])");
    expect(query).toContain("(not [?source :logseq.property/deleted-at _])");
  });

  it("refuses an empty property list, which would be an empty or clause", () => {
    expect(() => propertyReferencesQuery([], "")).toThrow(/at least one/);
  });
});

describe("parsePropertyReferences", () => {
  it("maps rows to references", () => {
    expect(parsePropertyReferences([[TEAM, "Team", ALICE, "Alice"]])).toEqual([
      { targetUuid: TEAM, targetTitle: "Team", sourceUuid: ALICE, sourceTitle: "Alice" },
    ]);
  });

  it("drops a page that references itself", () => {
    expect(
      parsePropertyReferences([
        [TEAM, "Team", TEAM, "Team"],
        [TEAM, "Team", BOB, "Bob"],
      ])
    ).toEqual([{ targetUuid: TEAM, targetTitle: "Team", sourceUuid: BOB, sourceTitle: "Bob" }]);
  });

  it("deduplicates repeated pairs", () => {
    expect(
      parsePropertyReferences([
        [TEAM, "Team", ALICE, "Alice"],
        [TEAM, "Team", ALICE, "Alice"],
      ])
    ).toHaveLength(1);
  });

  it("skips malformed rows", () => {
    expect(parsePropertyReferences([[TEAM, "Team"], [null, "x", ALICE, "Alice"], []])).toEqual([]);
  });
});
