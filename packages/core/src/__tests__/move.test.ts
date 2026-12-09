import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { LogseqClient } from "../logseq-client.js";
import { LogseqOperations } from "../operations/index.js";
import {
  LogseqApiError,
  LogseqIndeterminateWriteError,
  LogseqNotFoundError,
  LogseqValidationError,
} from "../errors.js";
import type { MoveBlockOptions } from "../types.js";
import { refusedQueryResponse } from "./mocks.js";

/** Builds a well-formed uuid from a small number, so fixtures stay readable. */
const u = (n: number): string => `00000000-0000-4000-8000-${n.toString().padStart(12, "0")}`;

interface FakePage {
  uuid: string;
  title: string;
  deleted?: boolean;
  builtIn?: boolean;
}

interface FakeBlock {
  uuid: string;
  parent: string;
  page: string;
  order: string;
  deleted?: boolean;
  propertyValue?: boolean;
}

/** Answers with a JSON body. */
function json(value: unknown): Response {
  return new Response(JSON.stringify(value ?? null), { status: 200 });
}

/**
 * A page outline held in memory, answering the queries the move module sends
 * and applying `moveBlock` the way Logseq 2.0.4's source does: no flags makes
 * the block the target's next sibling, `children` makes it the target's first
 * child, `before` makes it the first child of the target's parent. Moves into
 * the block's own subtree, or with an unknown end, are skipped silently.
 */
class FakeGraph {
  pages = new Map<string, FakePage>();
  blocks = new Map<string, FakeBlock>();
  calls: Array<{ method: string; args: unknown[] }> = [];
  dbGraph = true;
  /** When set, moveBlock reports success without moving anything. */
  ignoreMoves = false;
  /** Replaces the moveBlock response; `apply` performs the move. */
  moveResponse: ((apply: () => void) => Response) | null = null;

  page(uuid: string, title: string, extra: Partial<FakePage> = {}): string {
    this.pages.set(uuid, { uuid, title, ...extra });
    return uuid;
  }

  /** Appends a block as the last child of a page or block. */
  block(uuid: string, parent: string, extra: Partial<FakeBlock> = {}): string {
    const count = [...this.blocks.values()].filter((b) => b.parent === parent).length;
    this.blocks.set(uuid, {
      uuid,
      parent,
      page: this.pageOf(parent),
      order: (0.1 * (count + 1)).toFixed(6),
      ...extra,
    });
    return uuid;
  }

  /** The page a block sits on, or the page itself. */
  pageOf(uuid: string): string {
    if (this.pages.has(uuid)) return uuid;
    const block = this.blocks.get(uuid);
    if (!block) throw new Error(`FakeGraph has no page or block ${uuid}`);
    return block.page;
  }

  /** A parent's content children in document order. */
  childrenOf(parent: string): string[] {
    return [...this.blocks.values()]
      .filter((b) => b.parent === parent && !b.propertyValue && !b.deleted)
      .sort((a, b) => (a.order < b.order ? -1 : 1))
      .map((b) => b.uuid);
  }

  moveCalls(): unknown[][] {
    return this.calls.filter((c) => c.method === "logseq.Editor.moveBlock").map((c) => c.args);
  }

  fetchImpl = async (_url: string, options?: RequestInit): Promise<Response> => {
    const body = JSON.parse(options?.body as string) as { method: string; args: unknown[] };
    this.calls.push(body);
    const refused = refusedQueryResponse(body.method, body.args);
    if (refused) return refused;

    switch (body.method) {
      case "logseq.Editor.checkCurrentIsDbGraph":
        return json(this.dbGraph);
      case "logseq.DB.datascriptQuery":
        return json(this.answer(body.args[0] as string));
      case "logseq.Editor.moveBlock": {
        const [src, target, opts] = body.args as [string, string, Record<string, boolean>];
        const apply = () => this.move(src, target, opts);
        if (this.moveResponse) return this.moveResponse(apply);
        if (!this.ignoreMoves) apply();
        return json(null);
      }
      default:
        return json(null);
    }
  };

  private answer(query: string): unknown[][] {
    const uuid = /#uuid "([^"]+)"/.exec(query)?.[1];

    if (query.includes("[:find ?parent-uuid ?page-uuid ?page-title")) {
      const block = uuid ? this.blocks.get(uuid) : undefined;
      const page = block && this.pages.get(block.page);
      if (!block || !page) return [];
      return [
        [
          block.parent,
          page.uuid,
          page.title,
          page.title.toLowerCase(),
          block.deleted ? 1_765_000_000_000 : false,
          page.deleted ? 1_765_000_000_000 : false,
          page.builtIn ?? false,
          block.propertyValue ? 140 : false,
          false,
        ],
      ];
    }

    if (query.includes("[:find ?name\n")) {
      const page = uuid ? this.pages.get(uuid) : undefined;
      if (page) return [[page.title.toLowerCase()]];
      if (uuid && this.blocks.has(uuid)) return [[""]];
      return [];
    }

    if (query.includes("[:find ?uuid ?title ?name ?built-in")) {
      const name = /:block\/name "([^"]+)"\]/.exec(query)?.[1];
      return [...this.pages.values()]
        .filter((p) => !p.deleted && (uuid ? p.uuid === uuid : p.title.toLowerCase() === name))
        .map((p) => [p.uuid, p.title, p.title.toLowerCase(), p.builtIn ?? false]);
    }

    if (query.includes("[:find ?uuid ?parent-uuid ?order")) {
      return [...this.blocks.values()]
        .filter((b) => b.page === uuid && !b.deleted)
        .map((b) => [b.uuid, b.parent, b.order, b.propertyValue ? 140 : false, false]);
    }

    throw new Error(`FakeGraph cannot answer: ${query}`);
  }

  private move(src: string, target: string, opts: Record<string, boolean>): void {
    const block = this.blocks.get(src);
    const targetBlock = this.blocks.get(target);
    if (!block || (!targetBlock && !this.pages.has(target))) return;

    let parent: string;
    let lower: string | undefined;
    let upper: string | undefined;

    if (opts["before"] && targetBlock) {
      parent = targetBlock.parent;
      upper = this.order(this.childrenOf(parent)[0]);
    } else if (opts["children"]) {
      parent = target;
      upper = this.order(this.childrenOf(parent)[0]);
    } else if (targetBlock) {
      parent = targetBlock.parent;
      const siblings = this.childrenOf(parent).filter((s) => s !== src);
      lower = targetBlock.order;
      upper = this.order(siblings[siblings.indexOf(target) + 1]);
    } else {
      return;
    }

    if (parent === src || this.isWithin(parent, src)) return;

    const lo = lower ? Number(lower) : 0;
    const hi = upper ? Number(upper) : 1;
    block.parent = parent;
    block.order = ((lo + hi) / 2).toFixed(6);

    const page = this.pageOf(parent);
    for (const b of [block, ...this.descendants(src)]) b.page = page;
  }

  private order(uuid: string | undefined): string | undefined {
    return uuid ? this.blocks.get(uuid)?.order : undefined;
  }

  private isWithin(uuid: string, ancestor: string): boolean {
    for (let cur = this.blocks.get(uuid)?.parent; cur; cur = this.blocks.get(cur)?.parent) {
      if (cur === ancestor) return true;
    }
    return false;
  }

  private descendants(uuid: string): FakeBlock[] {
    return [...this.blocks.values()].filter((b) => this.isWithin(b.uuid, uuid));
  }
}

// Page "Notes":        Page "Archive":    Page "Empty":
// - A                  - X                (no blocks)
//   - A1
//   - A2
//     - A2a
// - B
// - C
const NOTES = u(1);
const ARCHIVE = u(2);
const EMPTY = u(3);
const A = u(10);
const A1 = u(11);
const A2 = u(12);
const A2A = u(13);
const B = u(20);
const C = u(30);
const X = u(40);
const MISSING = u(99);

describe("moveBlock", () => {
  let graph: FakeGraph;
  let ops: LogseqOperations;
  let originalFetch: typeof global.fetch;

  beforeEach(() => {
    graph = new FakeGraph();
    graph.page(NOTES, "Notes");
    graph.page(ARCHIVE, "Archive");
    graph.page(EMPTY, "Empty");
    graph.block(A, NOTES);
    graph.block(A1, A);
    graph.block(A2, A);
    graph.block(A2A, A2);
    graph.block(B, NOTES);
    graph.block(C, NOTES);
    graph.block(X, ARCHIVE);

    originalFetch = global.fetch;
    global.fetch = graph.fetchImpl as typeof fetch;
    ops = new LogseqOperations(new LogseqClient({ retryBaseDelayMs: 0, minRequestIntervalMs: 0 }), {
      readBackGraceMs: 0,
    });
  });

  afterEach(() => {
    global.fetch = originalFetch;
  });

  describe("relative to a target block", () => {
    it("after: makes the block the target's next sibling", async () => {
      const result = await ops.moveBlock({ uuid: C, targetBlockUuid: A, position: "after" });

      expect(graph.moveCalls()).toEqual([[C, A, {}]]);
      expect(graph.childrenOf(NOTES)).toEqual([A, C, B]);
      expect(result).toEqual({
        uuid: C,
        parentUuid: NOTES,
        pageUuid: NOTES,
        pageName: "Notes",
        index: 1,
        siblingCount: 3,
        moved: true,
      });
    });

    it("before: anchors on the target's previous sibling, not Logseq's before flag", async () => {
      // Logseq's `before: true` would send C to the top of the page, above A.
      const result = await ops.moveBlock({ uuid: C, targetBlockUuid: B, position: "before" });

      expect(graph.moveCalls()).toEqual([[C, A, {}]]);
      expect(graph.childrenOf(NOTES)).toEqual([A, C, B]);
      expect(result.index).toBe(1);
    });

    it("before a first child: moves in as the parent's first child", async () => {
      await ops.moveBlock({ uuid: C, targetBlockUuid: A1, position: "before" });

      expect(graph.moveCalls()).toEqual([[C, A, { children: true }]]);
      expect(graph.childrenOf(A)).toEqual([C, A1, A2]);
    });

    it("before the first top-level block: moves in as the page's first block", async () => {
      const result = await ops.moveBlock({ uuid: C, targetBlockUuid: A, position: "before" });

      expect(graph.moveCalls()).toEqual([[C, NOTES, { children: true }]]);
      expect(graph.childrenOf(NOTES)).toEqual([C, A, B]);
      expect(result).toMatchObject({ parentUuid: NOTES, index: 0, siblingCount: 3 });
    });

    it("firstChild: nests the block above the target's existing children", async () => {
      const result = await ops.moveBlock({ uuid: B, targetBlockUuid: A2, position: "firstChild" });

      expect(graph.moveCalls()).toEqual([[B, A2, { children: true }]]);
      expect(graph.childrenOf(A2)).toEqual([B, A2A]);
      expect(result).toMatchObject({ parentUuid: A2, index: 0, siblingCount: 2 });
    });

    it("lastChild: anchors after the target's current last child", async () => {
      const result = await ops.moveBlock({ uuid: B, targetBlockUuid: A, position: "lastChild" });

      expect(graph.moveCalls()).toEqual([[B, A2, {}]]);
      expect(graph.childrenOf(A)).toEqual([A1, A2, B]);
      expect(result).toMatchObject({ parentUuid: A, index: 2, siblingCount: 3 });
    });

    it("lastChild of a block without children: moves in as its only child", async () => {
      await ops.moveBlock({ uuid: B, targetBlockUuid: C, position: "lastChild" });

      expect(graph.moveCalls()).toEqual([[B, C, { children: true }]]);
      expect(graph.childrenOf(C)).toEqual([B]);
    });

    it("moves a nested block out past its own ancestor", async () => {
      await ops.moveBlock({ uuid: A2A, targetBlockUuid: A, position: "after" });

      expect(graph.childrenOf(NOTES)).toEqual([A, A2A, B, C]);
      expect(graph.childrenOf(A2)).toEqual([]);
    });

    it("moves to a block on another page and reports that page", async () => {
      const result = await ops.moveBlock({ uuid: A, targetBlockUuid: X, position: "before" });

      expect(graph.moveCalls()).toEqual([[A, ARCHIVE, { children: true }]]);
      expect(result).toMatchObject({ pageUuid: ARCHIVE, pageName: "Archive", index: 0 });
      expect(graph.blocks.get(A2A)?.page).toBe(ARCHIVE);
    });

    it("never anchors on a property value stored among the children", async () => {
      // A text property value on A is a block after A2 in raw order. Moving
      // after it would turn B into a property value rather than a child.
      graph.block(u(14), A, { propertyValue: true });

      await ops.moveBlock({ uuid: B, targetBlockUuid: A, position: "lastChild" });

      expect(graph.moveCalls()).toEqual([[B, A2, {}]]);
    });

    it("accepts uppercase uuids", async () => {
      await ops.moveBlock({
        uuid: C.toUpperCase(),
        targetBlockUuid: A.toUpperCase(),
        position: "after",
      });

      expect(graph.moveCalls()).toEqual([[C, A, {}]]);
    });
  });

  describe("to a page", () => {
    it("appends the block to the end of the page's top level, children and all", async () => {
      const result = await ops.moveBlock({ uuid: A, pageName: "archive" });

      expect(graph.moveCalls()).toEqual([[A, X, {}]]);
      expect(graph.childrenOf(ARCHIVE)).toEqual([X, A]);
      expect(graph.childrenOf(A)).toEqual([A1, A2]);
      expect(result).toEqual({
        uuid: A,
        parentUuid: ARCHIVE,
        pageUuid: ARCHIVE,
        pageName: "Archive",
        index: 1,
        siblingCount: 2,
        moved: true,
      });
    });

    it("accepts a page uuid", async () => {
      await ops.moveBlock({ uuid: B, pageName: ARCHIVE });
      expect(graph.childrenOf(ARCHIVE)).toEqual([X, B]);
    });

    it("moves into an empty page as its first block", async () => {
      const result = await ops.moveBlock({ uuid: B, pageName: "Empty" });

      expect(graph.moveCalls()).toEqual([[B, EMPTY, { children: true }]]);
      expect(result).toMatchObject({ parentUuid: EMPTY, index: 0, siblingCount: 1 });
    });

    it("lifts a nested block to the end of its own page", async () => {
      await ops.moveBlock({ uuid: A1, pageName: "Notes" });

      expect(graph.moveCalls()).toEqual([[A1, C, {}]]);
      expect(graph.childrenOf(NOTES)).toEqual([A, B, C, A1]);
    });

    it("skips recycled pages sharing the title", async () => {
      graph.page(u(4), "Archive", { deleted: true });
      const result = await ops.moveBlock({ uuid: B, pageName: "Archive" });
      expect(result.pageUuid).toBe(ARCHIVE);
    });

    it("refuses a title held by more than one live page", async () => {
      graph.page(u(4), "Archive");

      const error = await ops.moveBlock({ uuid: B, pageName: "Archive" }).catch((e) => e);

      expect(error).toBeInstanceOf(LogseqValidationError);
      expect(error.message).toContain(ARCHIVE);
      expect(error.message).toContain(u(4));
      expect(graph.moveCalls()).toEqual([]);
    });

    it("does not treat Logseq's hidden Recycle page as a destination", async () => {
      graph.page(u(5), "Recycle", { builtIn: true });

      await expect(ops.moveBlock({ uuid: B, pageName: "Recycle" })).rejects.toBeInstanceOf(
        LogseqNotFoundError
      );
      expect(graph.moveCalls()).toEqual([]);
    });

    it("reports a missing page", async () => {
      await expect(ops.moveBlock({ uuid: B, pageName: "Nowhere" })).rejects.toBeInstanceOf(
        LogseqNotFoundError
      );
    });
  });

  describe("a block already in place", () => {
    it.each<[string, MoveBlockOptions, number]>([
      ["after its previous sibling", { uuid: B, targetBlockUuid: A, position: "after" }, 1],
      ["before its next sibling", { uuid: B, targetBlockUuid: C, position: "before" }, 1],
      ["as its parent's first child", { uuid: A1, targetBlockUuid: A, position: "firstChild" }, 0],
      ["as its parent's last child", { uuid: A2, targetBlockUuid: A, position: "lastChild" }, 1],
      ["at the end of its page", { uuid: C, pageName: "Notes" }, 2],
    ])("is left alone when asked to go %s", async (_label, options, index) => {
      const result = await ops.moveBlock(options);

      expect(graph.moveCalls()).toEqual([]);
      expect(result).toMatchObject({ moved: false, index });
    });
  });

  describe("refusals", () => {
    it.each<[string, Partial<MoveBlockOptions>, string]>([
      [
        "both a target block and a page",
        { targetBlockUuid: A, position: "after", pageName: "Notes" },
        "not both",
      ],
      ["neither a target block nor a page", {}, "Either targetBlockUuid or pageName"],
      ["a target block without a position", { targetBlockUuid: A }, "position must be one of"],
      [
        "an unknown position",
        { targetBlockUuid: A, position: "inside" as never },
        "position must be one of",
      ],
      ["a position with a page", { pageName: "Notes", position: "firstChild" }, "only applies"],
      [
        "a malformed target uuid",
        { targetBlockUuid: "not-a-uuid", position: "after" },
        "targetBlockUuid must be a block uuid",
      ],
      [
        "the block as its own target",
        { targetBlockUuid: B, position: "after" },
        "relative to itself",
      ],
    ])("refuses %s before touching the graph", async (_label, options, message) => {
      const error = await ops.moveBlock({ uuid: B, ...options }).catch((e) => e);

      expect(error).toBeInstanceOf(LogseqValidationError);
      expect(error.message).toContain(message);
      expect(graph.calls).toEqual([]);
    });

    it("refuses a malformed block uuid", async () => {
      await expect(
        ops.moveBlock({ uuid: "nope", targetBlockUuid: A, position: "after" })
      ).rejects.toThrow("uuid must be a block uuid");
      expect(graph.calls).toEqual([]);
    });

    it.each<[string, string, MoveBlockOptions["position"]]>([
      ["a direct child", A1, "after"],
      ["a grandchild", A2A, "lastChild"],
      ["a child, as the anchor for before", A1, "before"],
    ])("refuses to move a block relative to %s of its own", async (_label, target, position) => {
      const error = await ops
        .moveBlock({ uuid: A, targetBlockUuid: target, position })
        .catch((e) => e);

      expect(error).toBeInstanceOf(LogseqValidationError);
      expect(error.message).toContain("own subtree");
      expect(graph.moveCalls()).toEqual([]);
    });

    it("reports a missing block and a missing target", async () => {
      await expect(
        ops.moveBlock({ uuid: MISSING, targetBlockUuid: A, position: "after" })
      ).rejects.toBeInstanceOf(LogseqNotFoundError);
      await expect(
        ops.moveBlock({ uuid: B, targetBlockUuid: MISSING, position: "after" })
      ).rejects.toBeInstanceOf(LogseqNotFoundError);
      expect(graph.moveCalls()).toEqual([]);
    });

    it("refuses a page passed as the block, or as the target block", async () => {
      await expect(
        ops.moveBlock({ uuid: NOTES, targetBlockUuid: A, position: "after" })
      ).rejects.toThrow("is a page, not a block");

      const error = await ops
        .moveBlock({ uuid: B, targetBlockUuid: ARCHIVE, position: "lastChild" })
        .catch((e) => e);
      expect(error).toBeInstanceOf(LogseqValidationError);
      expect(error.message).toContain("pageName");
      expect(graph.moveCalls()).toEqual([]);
    });

    it("refuses recycled blocks and targets on recycled pages", async () => {
      graph.block(u(50), NOTES, { deleted: true });
      const gone = graph.page(u(6), "Gone", { deleted: true });
      graph.block(u(60), gone);
      const bin = graph.page(u(7), "Recycle", { builtIn: true });
      graph.block(u(70), bin);

      for (const options of [
        { uuid: u(50), targetBlockUuid: A, position: "after" as const },
        { uuid: B, targetBlockUuid: u(60), position: "after" as const },
        { uuid: B, targetBlockUuid: u(70), position: "after" as const },
        { uuid: u(70), pageName: "Notes" },
      ]) {
        const error = await ops.moveBlock(options).catch((e) => e);
        expect(error).toBeInstanceOf(LogseqValidationError);
        expect(error.message).toContain("recycle bin");
      }
      expect(graph.moveCalls()).toEqual([]);
    });

    it("refuses property values as the block or the target", async () => {
      const value = graph.block(u(14), A, { propertyValue: true });

      for (const options of [
        { uuid: value, pageName: "Notes" },
        { uuid: B, targetBlockUuid: value, position: "after" as const },
      ]) {
        await expect(ops.moveBlock(options)).rejects.toThrow("is a property value");
      }
      expect(graph.moveCalls()).toEqual([]);
    });

    it("refuses to write to a file graph", async () => {
      graph.dbGraph = false;
      await expect(
        ops.moveBlock({ uuid: C, targetBlockUuid: A, position: "after" })
      ).rejects.toThrow("DB graph");
      expect(graph.moveCalls()).toEqual([]);
    });
  });

  describe("verification", () => {
    it("fails when Logseq reports success but the block did not move", async () => {
      graph.ignoreMoves = true;

      const error = await ops
        .moveBlock({ uuid: C, targetBlockUuid: A, position: "after" })
        .catch((e) => e);

      expect(error).toBeInstanceOf(LogseqApiError);
      expect(error.message).toContain("not in the requested place");
      expect(error.message).toContain('position 3 of 3 at the top level of "Notes"');
    });

    it("says where the block still is when it never reached the destination page", async () => {
      graph.ignoreMoves = true;

      const error = await ops.moveBlock({ uuid: C, pageName: "Archive" }).catch((e) => e);

      expect(error).toBeInstanceOf(LogseqApiError);
      expect(error.message).toContain('still on "Notes"');
    });

    it("passes on a handler error", async () => {
      graph.moveResponse = () =>
        new Response(JSON.stringify({ error: "Built-in nodes can't be modified" }), {
          status: 500,
        });

      const error = await ops
        .moveBlock({ uuid: C, targetBlockUuid: A, position: "after" })
        .catch((e) => e);

      expect(error).toBeInstanceOf(LogseqApiError);
      expect(error.message).toContain("Built-in nodes can't be modified");
    });

    it("reads back a timed-out move that did land", async () => {
      graph.moveResponse = (apply) => {
        apply();
        return new Response("", { status: 200 });
      };

      const error = await ops
        .moveBlock({ uuid: C, targetBlockUuid: A, position: "after" })
        .catch((e) => e);

      expect(error).toBeInstanceOf(LogseqIndeterminateWriteError);
      expect(error.outcome).toContain("did land");
      expect(graph.moveCalls()).toHaveLength(1);
    });

    it("reads back a timed-out move that has not landed yet", async () => {
      graph.moveResponse = () => new Response("", { status: 200 });

      const error = await ops
        .moveBlock({ uuid: C, targetBlockUuid: A, position: "after" })
        .catch((e) => e);

      expect(error).toBeInstanceOf(LogseqIndeterminateWriteError);
      expect(error.outcome).toContain("not in the requested place yet");
    });
  });
});
