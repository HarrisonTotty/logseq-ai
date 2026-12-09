/**
 * Adding tags to, and removing them from, existing pages and blocks.
 *
 * @remarks
 * A tag on a node is a `:block/tags` value. `addBlockTag` and
 * `removeBlockTag` write it for pages and blocks alike - in a DB graph a page
 * is a node too - and are passed the node's and the tag's uuids. Neither can
 * be taken at its word: per the 2.0.4 source `addBlockTag` does nothing at
 * all when the node does not exist, and the refusals Logseq raises as UI
 * notifications (tagging a built-in page, say) need not reach an HTTP caller.
 * So the node's tags are read back after every write.
 *
 * Tags are only ever resolved, never created: a typo must fail the call, not
 * leave a stray tag behind. `create_tag` is the way to make one.
 *
 * @module
 */

import type { NodeTagsOptions, NodeTagsResult, SchemaEntityRef, TaggedNode } from "../types.js";
import { LogseqNotFoundError, LogseqValidationError } from "../errors.js";
import { INTERNAL_TAG_IDENTS, STRUCTURAL_TAG_IDENTS } from "../db-idents.js";
import { LogseqOperations } from "./base.js";
import { assertUuid, escapeQueryString, isUuid } from "./helpers.js";
import { annotate, loadTagRefs, readBackFailure, resolveTag, type TagRef } from "./schema.js";

/**
 * A live page or block that can be tagged.
 * @internal
 */
interface NodeEntity extends TaggedNode {
  id: number;
}

/** Reads a stored flag: Logseq leaves absent attributes out, so false or null. @internal */
const flag = (value: unknown): boolean => value !== false && value !== null && value !== undefined;

/**
 * Strips the markup a caller may have copied along with a target:
 * `[[Title]]` from page links, `((uuid))` from `get_page` output.
 * @internal
 */
function unwrapTarget(target: string): string {
  const trimmed = target.trim();
  const wrapped = /^\[\[(.*)\]\]$/.exec(trimmed) ?? /^\(\((.*)\)\)$/.exec(trimmed);
  return (wrapped?.[1] ?? trimmed).trim();
}

/**
 * Strips the markup of an inline tag, `#Tag` or `#[[Big Tag]]`, or of a
 * page link, `[[Tag]]`.
 *
 * @remarks
 * Safe because a tag title cannot contain `#` (Logseq refuses it in page
 * names) or `[[`.
 *
 * @internal
 */
function unwrapTag(ref: string): string {
  const trimmed = ref.trim().replace(/^#/, "");
  return (/^\[\[(.*)\]\]$/.exec(trimmed)?.[1] ?? trimmed).trim();
}

/**
 * Refuses a node whose tags Logseq does not let anyone change.
 * @internal
 */
function checkTaggable(
  node: NodeEntity,
  builtIn: boolean,
  recycled: boolean,
  target: string
): void {
  const what = node.kind === "page" ? `Page "${node.title}"` : `Block ${node.uuid}`;
  if (recycled) {
    throw new LogseqValidationError(
      `${what} is in the recycle bin` +
        (node.kind === "page" ? "; restore it with restore_page first." : " or on a page that is."),
      "target",
      target
    );
  }
  if (builtIn) {
    throw new LogseqValidationError(
      `${what} is built into Logseq, which does not allow changing its tags.`,
      "target",
      target
    );
  }
}

/**
 * Finds a page or block by uuid.
 *
 * @remarks
 * Recycled nodes, and blocks on a recycled page, are refused: tagging them
 * would change content nobody can see. Two queries run side by side, the
 * second only to tell whether a block's page is recycled.
 *
 * @internal
 */
async function resolveNodeByUuid(
  ops: LogseqOperations,
  uuid: string,
  target: string
): Promise<NodeEntity> {
  const literal = assertUuid(uuid.toLowerCase());
  const [rows, recycledPage] = await Promise.all([
    ops.query(`
      [:find ?e ?title ?name ?built-in ?deleted
       :where
       [?e :block/uuid #uuid "${literal}"]
       [(get-else $ ?e :block/title "") ?title]
       [(get-else $ ?e :block/name "") ?name]
       [(get-else $ ?e :logseq.property/built-in? false) ?built-in]
       [(get-else $ ?e :logseq.property/deleted-at false) ?deleted]]
    `),
    ops.query(`
      [:find ?pg
       :where
       [?e :block/uuid #uuid "${literal}"]
       [?e :block/page ?pg]
       [?pg :logseq.property/deleted-at _]]
    `),
  ]);
  const [row] = rows;
  if (!row) throw new LogseqNotFoundError("block", literal);

  const node: NodeEntity = {
    id: Number(row[0]),
    uuid: literal,
    title: String(row[1] ?? ""),
    kind: String(row[2] ?? "") !== "" ? "page" : "block",
  };
  checkTaggable(node, flag(row[3]), flag(row[4]) || recycledPage.length > 0, target);
  return node;
}

/**
 * Finds a live page by title, case-insensitively.
 *
 * @remarks
 * Logseq lets two pages share a title when they carry different tags
 * ("Apple #Company" and "Apple #Fruit"), so a title can be ambiguous; that is
 * refused rather than guessed. A recycled page with the title is ignored
 * when a live one has it: the write goes to the live page's uuid.
 *
 * @internal
 */
async function resolvePageByTitle(
  ops: LogseqOperations,
  title: string,
  target: string
): Promise<NodeEntity> {
  const rows = await ops.query(`
    [:find ?p ?uuid ?title ?built-in ?deleted
     :where
     [?p :block/name "${escapeQueryString(title.toLowerCase())}"]
     [?p :block/uuid ?uuid]
     [(get-else $ ?p :block/title "") ?title]
     [(get-else $ ?p :logseq.property/built-in? false) ?built-in]
     [(get-else $ ?p :logseq.property/deleted-at false) ?deleted]]
  `);

  const live = rows.filter((row) => !flag(row[4]));
  const [only] = live;
  if (!only) {
    if (rows.length > 0) {
      throw new LogseqValidationError(
        `Page "${title}" is in the recycle bin; restore it with restore_page first.`,
        "target",
        target
      );
    }
    throw new LogseqNotFoundError("page", title);
  }
  if (live.length > 1) {
    throw new LogseqValidationError(
      `Page title "${title}" is ambiguous: ${live.length} pages have it ` +
        `(${live.map((row) => `uuid ${String(row[1])}`).join(", ")}). Pass the uuid instead.`,
      "target",
      target
    );
  }

  const node: NodeEntity = {
    id: Number(only[0]),
    uuid: String(only[1]),
    title: String(only[2] ?? ""),
    kind: "page",
  };
  checkTaggable(node, flag(only[3]), false, target);
  return node;
}

/**
 * Resolves a target: a uuid names a page or block, anything else a page title.
 * @internal
 */
async function resolveNode(ops: LogseqOperations, target: string): Promise<NodeEntity> {
  const wanted = unwrapTarget(target);
  if (!wanted) {
    throw new LogseqValidationError("A page title or block uuid is required.", "target", target);
  }
  return isUuid(wanted)
    ? resolveNodeByUuid(ops, wanted, target)
    : resolvePageByTitle(ops, wanted, target);
}

/** Reads the ids of a node's tags (`:block/tags`). @internal */
async function readTagIds(ops: LogseqOperations, uuid: string): Promise<Set<number>> {
  const rows = await ops.query(`
    [:find ?t
     :where
     [?n :block/uuid #uuid "${assertUuid(uuid)}"]
     [?n :block/tags ?t]]
  `);
  return new Set(rows.map((row) => Number(row[0])));
}

/**
 * Resolves the requested tags, all of them before anything is written.
 *
 * @remarks
 * Unknown tags are collected and refused together, so one call names every
 * typo. Ambiguous titles and structural tags are refused straight away.
 *
 * @throws {LogseqNotFoundError} If any tag does not exist
 * @throws {LogseqValidationError} If a title is ambiguous, a tag is one of
 *   Logseq's structural tags, or a tag would tag itself
 * @internal
 */
function resolveTags(
  index: { tags: ReadonlyMap<number, TagRef> },
  refs: readonly string[],
  node: NodeEntity
): TagRef[] {
  const resolved = new Map<number, TagRef>();
  const unknown: string[] = [];
  for (const ref of refs) {
    let tag: TagRef;
    try {
      tag = resolveTag(index, unwrapTag(ref), "tags");
    } catch (error) {
      if (!(error instanceof LogseqNotFoundError)) throw error;
      unknown.push(ref.trim());
      continue;
    }
    if (STRUCTURAL_TAG_IDENTS.includes(tag.ident)) {
      throw new LogseqValidationError(
        `"${tag.title}" (${tag.ident}) is one of Logseq's built-in tags that decide what kind ` +
          `of node something is (page, journal, tag, property, asset, ...); the tag tools ` +
          `don't add or remove it.`,
        "tags",
        ref
      );
    }
    if (tag.id === node.id) {
      throw new LogseqValidationError(`Tag "${tag.title}" can't tag itself.`, "tags", ref);
    }
    resolved.set(tag.id, tag);
  }

  if (unknown.length > 0) {
    const error = new LogseqNotFoundError("tag", unknown.map((ref) => `"${ref}"`).join(", "));
    error.message +=
      `. Nothing was changed. Tags are never created here: create them with create_tag ` +
      `first, or check the titles with list_tags.`;
    throw error;
  }
  return [...resolved.values()];
}

const refOf = (tag: TagRef): SchemaEntityRef => ({
  uuid: tag.uuid,
  ident: tag.ident,
  title: tag.title,
});

const byTitle = (a: SchemaEntityRef, b: SchemaEntityRef): number => a.title.localeCompare(b.title);

const titlesOf = (tags: readonly TagRef[]): string =>
  tags.map((tag) => `"${tag.title}"`).join(", ");

/** The node's tags for display: live ones, minus those Logseq hides. @internal */
function visibleTags(
  ids: Set<number>,
  index: { tags: ReadonlyMap<number, TagRef> }
): SchemaEntityRef[] {
  return [...ids]
    .flatMap((id) => {
      const tag = index.tags.get(id);
      return tag && !INTERNAL_TAG_IDENTS.includes(tag.ident) ? [refOf(tag)] : [];
    })
    .sort(byTitle);
}

/** Names a node in messages. @internal */
const describeNode = (node: NodeEntity): string =>
  node.kind === "page" ? `page "${node.title}"` : `block ${node.uuid}`;

/**
 * Notes removed tags that the block's text still carries inline.
 *
 * @remarks
 * Logseq stores an inline tag as `#[[<tag uuid>]]` in the block's text and
 * derives `:block/tags` from the text whenever the block is saved.
 * `removeBlockTag` only retracts the `:block/tags` value, so the tag comes
 * back the next time the text is edited, unless the text changes too.
 *
 * @internal
 */
function inlineTagNotes(node: NodeEntity, removed: readonly TagRef[]): string[] {
  const text = node.title.toLowerCase();
  return removed
    .filter((tag) => text.includes(`#[[${tag.uuid.toLowerCase()}]]`))
    .map(
      (tag) =>
        `The ${node.kind}'s text still contains the inline tag #${tag.title}; Logseq may add ` +
        `the tag back when the text is next saved. Edit the text with update_block to remove it.`
    );
}

/**
 * Added to a page's failed tag read-back.
 *
 * @remarks
 * Per the 2.0.4 source, `addBlockTag` first checks that no other live page
 * with the same title already carries the new tag (pages may share a title
 * only under different tags) and, if one does, skips the write and says so
 * only in Logseq's UI. Whether the check fires for API calls is unverified:
 * the worker looks the node up as `[:block/uuid <db id>]`, which may find
 * nothing.
 *
 * @internal
 */
const TITLE_COLLISION_HINT =
  "Logseq may skip a tag that another page with the same title already has (pages can " +
  "share a title only under different tags); look for such a page with search_logseq.";

/**
 * Adds or removes tags, then reads the node's tags back.
 *
 * @remarks
 * When the read-back fails, `done` lists only the writes that read back,
 * since every write reported success.
 *
 * @internal
 */
async function changeTags(
  ops: LogseqOperations,
  options: NodeTagsOptions,
  mode: "add" | "remove"
): Promise<NodeTagsResult> {
  if (options.tags.length === 0) {
    throw new LogseqValidationError("Pass at least one tag.", "tags", options.tags);
  }
  const [node, index] = await Promise.all([resolveNode(ops, options.target), loadTagRefs(ops)]);
  const tags = resolveTags(index, options.tags, node);
  const before = await readTagIds(ops, node.uuid);

  const adding = mode === "add";
  const pending = tags.filter((tag) => before.has(tag.id) !== adding);
  const unchanged = tags.filter((tag) => before.has(tag.id) === adding);
  const method = adding ? "logseq.Editor.addBlockTag" : "logseq.Editor.removeBlockTag";

  const step = (tag: TagRef): string => `${adding ? "added" : "removed"} "${tag.title}"`;
  let done: string[] = [];
  try {
    for (const tag of pending) {
      if (adding) await ops.addTag(node.uuid, tag.uuid);
      else await ops.removeTag(node.uuid, tag.uuid);
      done.push(step(tag));
    }

    const after = pending.length > 0 ? await readTagIds(ops, node.uuid) : before;
    const wrong = tags.filter((tag) => after.has(tag.id) !== adding);
    if (wrong.length > 0) {
      done = pending.filter((tag) => after.has(tag.id) === adding).map(step);
      const error = readBackFailure(
        `${adding ? "Adding" : "Removing"} tags ${adding ? "to" : "from"} ${describeNode(node)}`,
        [`it is ${adding ? "not" : "still"} tagged ${titlesOf(wrong)}`],
        method
      );
      if (adding && node.kind === "page") error.message += ` ${TITLE_COLLISION_HINT}`;
      throw error;
    }

    return {
      node: { uuid: node.uuid, title: node.title, kind: node.kind },
      changed: pending.map(refOf),
      unchanged: unchanged.map(refOf),
      tags: visibleTags(after, index),
      notes: adding ? [] : inlineTagNotes(node, pending),
    };
  } catch (error) {
    annotate(error, done, `Check the ${node.kind}'s tags before retrying.`);
  }
}

/**
 * Adds existing tags to a page or block.
 *
 * @param options.target - Page title or uuid, or block uuid
 * @param options.tags - Tag titles, idents or uuids; they must exist
 * @returns The tags added, the ones the node already had, and its tags after
 *
 * @throws {LogseqNotFoundError} If the node or any tag does not exist; then
 *   nothing is written
 * @throws {LogseqValidationError} If the target or a tag title is ambiguous,
 *   the node is recycled or built-in, or a tag is one of Logseq's structural
 *   tags (Page, Journal, Tag, Property, ...)
 * @throws {LogseqApiError} If Logseq rejects a write, or the node does not
 *   read back with every tag
 *
 * @remarks
 * Tags the node already has are left alone and reported as `unchanged`.
 * Everything is resolved before the first write, so an unknown tag fails the
 * call without tagging the node with the others.
 */
export async function addTags(
  ops: LogseqOperations,
  options: NodeTagsOptions
): Promise<NodeTagsResult> {
  return changeTags(ops, options, "add");
}

/**
 * Removes tags from a page or block.
 *
 * @param options.target - Page title or uuid, or block uuid
 * @param options.tags - Tag titles, idents or uuids; they must exist
 * @returns The tags removed, the ones the node did not have, and its tags
 *   after
 *
 * @throws {LogseqNotFoundError} If the node or any tag does not exist; then
 *   nothing is written
 * @throws {LogseqValidationError} As for {@link addTags}
 * @throws {LogseqApiError} If Logseq rejects a write, or the node still reads
 *   back with one of the tags
 *
 * @remarks
 * Tags the node does not have are skipped and reported as `unchanged`. Only
 * the tag is removed; a block's text is not touched, so a tag written inline
 * as `#Tag` stays in the text, and `notes` warns that Logseq may restore the
 * tag from it.
 */
export async function removeTags(
  ops: LogseqOperations,
  options: NodeTagsOptions
): Promise<NodeTagsResult> {
  return changeTags(ops, options, "remove");
}
