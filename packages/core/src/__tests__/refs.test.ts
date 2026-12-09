import { describe, it, expect } from "vitest";
import {
  collectPageRefTitles,
  collectRefUuids,
  hasBlockRef,
  hasRefMarkup,
  isUuid,
  replaceRefUuids,
  rewritePageRefs,
} from "../operations/refs.js";

const MATROID = "6a678ba2-0000-4000-8000-000000000002";
const POLYTOPE = "6a678ba2-0000-4000-8000-000000000003";

describe("isUuid", () => {
  it("accepts a well-formed uuid", () => {
    expect(isUuid(MATROID)).toBe(true);
  });

  it.each(["Matroid", "", "6a678ba2", `${MATROID}x`])("rejects %j", (value) => {
    expect(isUuid(value)).toBe(false);
  });
});

describe("collectPageRefTitles", () => {
  it("finds references in nested children", () => {
    expect(
      collectPageRefTitles([
        { content: "See [[Matroid]]", children: [{ content: "and [[Polytope]]" }] },
      ])
    ).toEqual(["Matroid", "Polytope"]);
  });

  it("finds several references in one block", () => {
    expect(collectPageRefTitles([{ content: "[[Matroid]] meets [[Polytope]]" }])).toEqual([
      "Matroid",
      "Polytope",
    ]);
  });

  it("deduplicates case-insensitively, keeping the first spelling", () => {
    // Logseq treats page titles case-insensitively, so resolving both spellings
    // separately is how one title ends up with two pages.
    expect(
      collectPageRefTitles([{ content: "[[Matroid]]" }, { content: "[[matroid]] again" }])
    ).toEqual(["Matroid"]);
  });

  it("skips references that already hold a uuid", () => {
    expect(collectPageRefTitles([{ content: `See [[${MATROID}]]` }])).toEqual([]);
  });

  it("ignores empty and unclosed brackets", () => {
    expect(collectPageRefTitles([{ content: "[[]] and [[unclosed" }])).toEqual([]);
  });

  it("trims surrounding whitespace", () => {
    expect(collectPageRefTitles([{ content: "[[ Matroid ]]" }])).toEqual(["Matroid"]);
  });
});

describe("rewritePageRefs", () => {
  const resolved = new Map([
    ["matroid", MATROID],
    ["polytope", POLYTOPE],
  ]);

  it("rewrites titles to uuids throughout the tree", () => {
    expect(
      rewritePageRefs(
        [{ content: "See [[Matroid]]", children: [{ content: "and [[Polytope]]" }] }],
        resolved
      )
    ).toEqual([{ content: `See [[${MATROID}]]`, children: [{ content: `and [[${POLYTOPE}]]` }] }]);
  });

  it("matches titles case-insensitively", () => {
    expect(rewritePageRefs([{ content: "[[MATROID]]" }], resolved)).toEqual([
      { content: `[[${MATROID}]]` },
    ]);
  });

  it("leaves an unresolved title as written", () => {
    // Dropping it would lose the reference; leaving it sends the tree down the
    // sequential path, which resolves references itself.
    expect(rewritePageRefs([{ content: "[[Unknown]]" }], resolved)).toEqual([
      { content: "[[Unknown]]" },
    ]);
  });

  it("does not modify the input tree", () => {
    const nodes = [{ content: "[[Matroid]]" }];
    rewritePageRefs(nodes, resolved);
    expect(nodes[0]?.content).toBe("[[Matroid]]");
  });
});

describe("hasRefMarkup", () => {
  // Batch insert corrupts, rejects or drops the edge for each of these, so each
  // must route a tree to the one-block-at-a-time path.
  it.each([
    ["a title reference", "See [[Matroid]]"],
    ["a resolved uuid reference", `See [[${MATROID}]]`],
    ["a block reference", `See ((${MATROID}))`],
    ["a tag", "Tagged #Matroid"],
    ["a multi-word tag", "Tagged #[[Matroid Theory]]"],
  ])("is true for %s", (_label, content) => {
    expect(hasRefMarkup([{ content }])).toBe(true);
  });

  it("finds markup in a nested child", () => {
    expect(
      hasRefMarkup([
        {
          content: "Plain",
          children: [{ content: "Also plain", children: [{ content: "#Deep" }] }],
        },
      ])
    ).toBe(true);
  });

  it.each([
    ["plain text", "Nothing to link here"],
    ["a Markdown heading", "## Notes"],
    ["a lone hash", "Issue # 42"],
  ])("is false for %s", (_label, content) => {
    expect(hasRefMarkup([{ content }])).toBe(false);
  });
});

describe("hasBlockRef", () => {
  // Only this form gets a :block/refs edge from a re-save, so only this form
  // is worth the extra request.
  it.each([
    ["a block reference", `See ((${MATROID}))`],
    ["an upper-case uuid", `See ((${MATROID.toUpperCase()}))`],
    ["a reference mid-sentence", `Per ((${MATROID})), and [[${POLYTOPE}]] too`],
  ])("is true for %s", (_label, content) => {
    expect(hasBlockRef(content)).toBe(true);
  });

  it.each([
    ["plain text", "Nothing to link here"],
    ["a page reference by uuid", `See [[${MATROID}]]`],
    ["a tag", "Tagged #Matroid"],
    ["double parentheses around a non-uuid", "((not a uuid))"],
    ["padding inside the parentheses", `(( ${MATROID} ))`],
    ["single parentheses", `(${MATROID})`],
  ])("is false for %s", (_label, content) => {
    expect(hasBlockRef(content)).toBe(false);
  });
});

describe("collectRefUuids", () => {
  it("returns each distinct uuid once", () => {
    expect(collectRefUuids(`[[${MATROID}]] then [[${MATROID}]] then [[${POLYTOPE}]]`)).toEqual([
      MATROID,
      POLYTOPE,
    ]);
  });

  it("ignores references that are titles", () => {
    expect(collectRefUuids("[[Matroid]]")).toEqual([]);
  });
});

describe("replaceRefUuids", () => {
  it("substitutes titles for uuids", () => {
    expect(replaceRefUuids(`See [[${MATROID}]]`, new Map([[MATROID, "Matroid"]]))).toBe(
      "See [[Matroid]]"
    );
  });

  it("leaves a uuid alone when no title is known", () => {
    expect(replaceRefUuids(`See [[${MATROID}]]`, new Map())).toBe(`See [[${MATROID}]]`);
  });
});
