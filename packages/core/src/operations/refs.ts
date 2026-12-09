/**
 * Reference handling for DB graphs.
 *
 * @remarks
 * A DB graph stores references by uuid, not by title: the block's
 * `:block/title` holds `[[6a678ba2-...]]` and a `:block/refs` edge points at the
 * target. That one form covers pages *and* blocks - Logseq's own editor writes
 * a block reference picked from `((` search as `[[<block uuid>]]`
 * (`frontend.util.ref/->block-ref` in 2.0.4). Titles only exist in what a
 * human types and in what gets rendered back out, so this module handles both
 * directions - resolving titles to uuids before a write, and uuids back to
 * titles (or `((uuid))` for blocks) when reading.
 * @module
 */

import type { BlockNode } from "../types.js";

/** Matches `[[anything]]`, capturing the inner text. */
const PAGE_REF_PATTERN = /\[\[([^\][]+)\]\]/g;

/**
 * Matches `[[anything]]` with the `#` of a tag in front of it, if any:
 * group 1 is `"#"` or empty, group 2 the inner text.
 */
const REF_OR_TAG_PATTERN = /(#?)\[\[([^\][]+)\]\]/g;

const UUID_PATTERN =
  /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

/** Whether a string is a well-formed uuid. */
export function isUuid(value: string): boolean {
  return UUID_PATTERN.test(value);
}

/**
 * Collects the distinct page titles referenced by a block tree.
 *
 * @param nodes - Tree to scan
 * @returns One entry per distinct title, in first-seen order
 *
 * @remarks
 * Refs that already hold a uuid are skipped - they are resolved by definition.
 * Titles are deduplicated case-insensitively, since Logseq treats page titles
 * that way; the first spelling encountered is the one returned.
 *
 * Tags (`#[[Big Tag]]`) are skipped too: Logseq has to see a tag by its
 * title. Its parser looks a tag up by title only, so `#[[<uuid>]]` made it
 * mint a new tag *titled* with that uuid (`:user.class/NUM-<uuid>-...`) and
 * tag the block with that instead (seen on Logseq 2.0.4). Given the title, it
 * finds the existing tag, or creates a tag rather than a plain page, and
 * stores the reference as `#[[<uuid>]]` itself - per the source; the title
 * form is not yet confirmed live.
 */
export function collectPageRefTitles(nodes: BlockNode[]): string[] {
  const seen = new Map<string, string>();

  const visit = (list: BlockNode[]): void => {
    for (const node of list) {
      for (const match of node.content.matchAll(REF_OR_TAG_PATTERN)) {
        if (match[1] === "#") continue;
        const trimmed = (match[2] ?? "").trim();
        if (!trimmed || isUuid(trimmed)) continue;
        const key = trimmed.toLowerCase();
        if (!seen.has(key)) seen.set(key, trimmed);
      }
      visit(node.children ?? []);
    }
  };

  visit(nodes);
  return [...seen.values()];
}

/**
 * Rewrites `[[Title]]` refs to `[[uuid]]` using a resolved title map.
 *
 * @param nodes - Tree to rewrite
 * @param uuidsByTitle - Target uuids keyed by lowercased title
 * @returns A new tree; the input is not modified
 *
 * @remarks
 * A title with no entry in the map is left as written, so a partially resolved
 * tree stays readable rather than losing the reference. Tags (`#[[Title]]`)
 * are never rewritten; see {@link collectPageRefTitles}.
 */
export function rewritePageRefs(
  nodes: BlockNode[],
  uuidsByTitle: Map<string, string>
): BlockNode[] {
  return nodes.map((node) => {
    const content = node.content.replace(
      REF_OR_TAG_PATTERN,
      (match, hash: string, title: string) => {
        if (hash === "#") return match;
        const uuid = uuidsByTitle.get(title.trim().toLowerCase());
        return uuid ? `[[${uuid}]]` : match;
      }
    );

    return node.children
      ? { content, children: rewritePageRefs(node.children, uuidsByTitle) }
      : { content };
  });
}

/**
 * Matches markup Logseq turns into a reference: `[[page]]` (title or uuid),
 * `((block))`, and `#tag` / `#[[tag]]`.
 *
 * @remarks
 * Deliberately broad. A false positive only sends a tree down the slower
 * one-block-at-a-time path; a false negative sends a reference through
 * `insertBatchBlock`, which corrupts or rejects it. The `#` branch skips `##`
 * so Markdown headings still batch.
 */
const REF_MARKUP_PATTERN = /\[\[|\(\(|#[^\s#]/;

/**
 * Whether any node carries reference markup.
 *
 * @see {@link LogseqOperations.insertNodes} for why this decides the write path.
 */
export function hasRefMarkup(nodes: BlockNode[]): boolean {
  return nodes.some(
    (node) => REF_MARKUP_PATTERN.test(node.content) || hasRefMarkup(node.children ?? [])
  );
}

/**
 * Matches a `((uuid))` block reference, capturing the uuid.
 *
 * @remarks
 * Mirrors Logseq's own `block-ref-re` (`logseq.common.util.block-ref`): hex
 * digits of either case, nothing else between the parentheses.
 */
const BLOCK_REF_PATTERN =
  /\(\(([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})\)\)/g;

/**
 * Rewrites `((uuid))` block references to `[[uuid]]`, the form a DB graph
 * stores and links.
 *
 * @param content - Block text about to be written
 * @returns The text with every block reference in node-reference form; the
 *   uuid is lower-cased, as Logseq stores uuids
 *
 * @remarks
 * Logseq 2.0.4 derives a block's text references from `[[uuid]]` alone: after
 * every write its pipeline rebuilds `:block/refs` from the `[[uuid]]`s in the
 * title (`block-content-refs`), whatever entity each names. `((uuid))` is the
 * file-graph syntax. Inserted as is, it got no `:block/refs` edge at all; a
 * save of changed text could add one, which the next save took away again,
 * and `updateBlock` skips a save whose text is unchanged (all seen live on
 * 2.0.4). Written as `[[uuid]]`, as Logseq's editor writes a reference picked
 * from `((` search, the reference gets its edge from the insert and keeps it
 * through edits - per the source; that is not yet confirmed live.
 */
export function toNodeRefs(content: string): string {
  return content.replace(BLOCK_REF_PATTERN, (_match, uuid: string) => `[[${uuid.toLowerCase()}]]`);
}

/**
 * Applies {@link toNodeRefs} to every block of a tree.
 *
 * @returns A new tree; the input is not modified
 */
export function rewriteBlockRefs(nodes: BlockNode[]): BlockNode[] {
  return nodes.map((node) => {
    const content = toNodeRefs(node.content);
    return node.children ? { content, children: rewriteBlockRefs(node.children) } : { content };
  });
}

/**
 * Collects the distinct uuids referenced by rendered block text.
 */
export function collectRefUuids(text: string): string[] {
  const seen = new Set<string>();
  for (const match of text.matchAll(PAGE_REF_PATTERN)) {
    const trimmed = (match[1] ?? "").trim();
    if (isUuid(trimmed)) seen.add(trimmed);
  }
  return [...seen];
}

/**
 * Rewrites `[[uuid]]` refs back to `[[Title]]` for display.
 *
 * @param text - Rendered block text
 * @param titlesByUuid - Page titles keyed by uuid
 * @param blockUuids - Uuids that name blocks rather than pages; their
 *   references are shown as `((uuid))`
 *
 * @remarks
 * A uuid with no known title is left alone. That happens when the reference
 * points at something the lookup did not return - a deleted page, most often -
 * and showing the raw uuid beats silently dropping the link.
 *
 * A block is shown by uuid, not by its text: `[[Some block text]]` would read
 * as a link to a page of that title, and writing it back would create one.
 * `((uuid))` is the form the write tools accept for a block reference.
 */
export function replaceRefUuids(
  text: string,
  titlesByUuid: Map<string, string>,
  blockUuids: ReadonlySet<string> = new Set()
): string {
  return text.replace(REF_OR_TAG_PATTERN, (match, hash: string, inner: string) => {
    const uuid = inner.trim();
    if (!hash && blockUuids.has(uuid)) return `((${uuid}))`;
    const title = titlesByUuid.get(uuid);
    return title ? `${hash}[[${title}]]` : match;
  });
}
