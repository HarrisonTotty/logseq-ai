/**
 * Moving blocks within and between pages.
 *
 * @remarks
 * Logseq's `moveBlock(src, target, opts)` (in the bundled source,
 * `logseq.api.editor/move_block` hands off to `frontend.handler.dnd/move-blocks`
 * and then `logseq.outliner.core/move-blocks`) places a block in one of three
 * ways:
 * - no flags: `src` becomes `target`'s next sibling;
 * - `children: true`: `src` becomes `target`'s **first** child (a page works
 *   as the target here);
 * - `before: true`: `src` becomes the first child of `target`'s *parent* - the
 *   top of the sibling list, not the slot directly before `target`.
 *
 * The first two were verified live on Logseq 2.0.4, a page target included,
 * and the call returns only once the move is applied, so the read-back sees
 * it; `before` is read from the source and never sent.
 *
 * It skips a move without an error when either end does not exist, when the
 * target is inside the moved block's subtree, or when the block is already in
 * place. So {@link moveBlock} resolves both ends first, turns each requested
 * position into one of the first two placements, anchored on a neighbouring
 * block, and reads the outcome back.
 *
 * @module
 */

import type { MoveBlockOptions, MoveBlockPosition, MoveBlockResult } from "../types.js";
import type { LogseqError } from "../errors.js";
import { LogseqApiError, LogseqNotFoundError, LogseqValidationError } from "../errors.js";
import type { LogseqOperations } from "./base.js";
import { assertUuid, escapeQueryString, isUuid } from "./helpers.js";

/** Every position {@link moveBlock} accepts relative to a target block. */
export const MOVE_BLOCK_POSITIONS = ["before", "after", "firstChild", "lastChild"] as const;

/** Where a block sits: its parent and its page. @internal */
interface Placement {
  uuid: string;
  /** Block or page the block sits directly under */
  parentUuid: string;
  pageUuid: string;
  pageTitle: string;
}

/** A page a block is being moved to. @internal */
interface Destination {
  pageUuid: string;
  pageTitle: string;
}

/** One block in a page's outline. @internal */
interface OutlineEntry {
  parentUuid: string;
  order: string;
  /**
   * Property values are stored as blocks among the owner's children, but they
   * are not part of the outline: they are never anchors and never count as
   * siblings.
   */
  propertyValue: boolean;
}

/** Every live block on one page, keyed by uuid. @internal */
type Outline = Map<string, OutlineEntry>;

/** Where a block sits among its parent's child blocks. @internal */
interface Spot {
  parentUuid: string;
  index: number;
  /** The parent's child blocks in document order, this one included */
  siblings: string[];
}

/** Where the block has to end up for the move to count as done. @internal */
type Expectation =
  | { parentUuid: string; slot: "first" | "last" }
  | { parentUuid: string; slot: "before" | "after"; siblingUuid: string };

/** The arguments of one `moveBlock` call. @internal */
interface MoveCall {
  targetUuid: string;
  children: boolean;
}

/** Validated options: a block target with a position, or a page target. @internal */
type CheckedOptions =
  | { uuid: string; targetBlockUuid: string; position: MoveBlockPosition }
  | { uuid: string; pageName: string };

/**
 * Moves a block, with its children, before or after another block, under it
 * as its first or last child, or to the end of a page's top level.
 *
 * @returns Where the block ended up, read back from the graph
 * @throws {LogseqValidationError} For malformed options, a target inside the
 *   block's own subtree, a page given as a block, or a block that is recycled
 *   or a property value
 * @throws {LogseqNotFoundError} If the block, the target block or the page
 *   does not exist
 * @throws {LogseqApiError} If Logseq reports success but the block is not in
 *   the requested place
 *
 * @remarks
 * Both ends are resolved before anything is written, because Logseq skips a
 * move it cannot or will not make and still reports success. The block's
 * place is then read back from the destination page's outline rather than
 * trusting that success.
 *
 * A block already in the requested place is left alone and reported with
 * `moved: false`.
 *
 * @example
 * ```typescript
 * await moveBlock(ops, { uuid: item.uuid, targetBlockUuid: heading.uuid, position: "lastChild" });
 * await moveBlock(ops, { uuid: item.uuid, pageName: "Archive" });
 * ```
 */
export async function moveBlock(
  ops: LogseqOperations,
  options: MoveBlockOptions
): Promise<MoveBlockResult> {
  const checked = checkOptions(options);
  const { uuid } = checked;

  const source = await readPlacement(ops, uuid, "uuid");

  let destination: Destination;
  let outline: Outline;
  let expect: Expectation;

  if ("targetBlockUuid" in checked) {
    const target = await readPlacement(ops, checked.targetBlockUuid, "targetBlockUuid");
    destination = target;
    outline = await readOutline(ops, target.pageUuid);

    // A subtree never spans pages, so only a same-page target can be inside it.
    if (target.pageUuid === source.pageUuid && isWithin(outline, target.uuid, uuid)) {
      throw new LogseqValidationError(
        `Cannot move block ${uuid} relative to ${target.uuid}: the target is inside the ` +
          `block's own subtree, so the block would have to become its own descendant.`,
        "targetBlockUuid",
        target.uuid
      );
    }

    expect = expectationFor(target, checked.position);
  } else {
    destination = await resolvePage(ops, checked.pageName);
    outline = await readOutline(ops, destination.pageUuid);
    expect = { parentUuid: destination.pageUuid, slot: "last" };
  }

  const current = locate(outline, uuid);
  if (current && satisfies(current, expect)) {
    return toResult(uuid, destination, current, false);
  }

  const call = planCall(outline, expect);
  await ops.moveBlockUnchecked(uuid, call.targetUuid, call.children ? { children: true } : {}, () =>
    describeOutcome(ops, uuid, destination, expect)
  );

  const landed = locate(await readOutline(ops, destination.pageUuid), uuid);
  if (!landed || !satisfies(landed, expect)) {
    const where = landed
      ? describeSpot(landed, destination)
      : await describeElsewhere(ops, uuid, destination);
    throw new LogseqApiError(
      `Moving block ${uuid} reported success, but the block is not in the requested place: ` +
        `${where}. Logseq skips moves it does not allow without reporting an error.`,
      "logseq.Editor.moveBlock"
    );
  }

  return toResult(uuid, destination, landed, true);
}

/**
 * Validates the options before anything is read or written.
 * @internal
 */
function checkOptions(options: MoveBlockOptions): CheckedOptions {
  const uuid = checkUuid(options.uuid, "uuid");
  const { targetBlockUuid, position, pageName } = options;

  if (targetBlockUuid && pageName) {
    throw new LogseqValidationError(
      "Provide either targetBlockUuid or pageName, not both",
      "targetBlockUuid | pageName"
    );
  }

  if (pageName) {
    // Ignoring the position would put the block somewhere the caller did not
    // ask for, so it is refused rather than dropped.
    if (position !== undefined) {
      throw new LogseqValidationError(
        "position only applies with targetBlockUuid: a move to pageName always goes to the " +
          "end of the page's top level. To put the block at the top of a page, move it " +
          "before the page's first block.",
        "position",
        position
      );
    }
    return { uuid, pageName };
  }

  if (!targetBlockUuid) {
    throw new LogseqValidationError(
      "Either targetBlockUuid or pageName must be provided",
      "targetBlockUuid | pageName"
    );
  }

  if (position === undefined || !MOVE_BLOCK_POSITIONS.includes(position)) {
    throw new LogseqValidationError(
      `position must be one of ${MOVE_BLOCK_POSITIONS.join(", ")} when targetBlockUuid is given`,
      "position",
      position
    );
  }

  const target = checkUuid(targetBlockUuid, "targetBlockUuid");
  if (target === uuid) {
    throw new LogseqValidationError(
      "A block cannot be moved relative to itself",
      "targetBlockUuid",
      targetBlockUuid
    );
  }

  return { uuid, targetBlockUuid: target, position };
}

/**
 * Checks that a value is a uuid, lowercased the way Logseq stores them.
 * @internal
 */
function checkUuid(value: string, field: string): string {
  if (!isUuid(value)) {
    throw new LogseqValidationError(
      `${field} must be a block uuid, got ${JSON.stringify(value)}`,
      field,
      value
    );
  }
  return value.toLowerCase();
}

/**
 * Reads where a block sits, refusing anything that is not a live block in a
 * page outline.
 *
 * @remarks
 * A recycled block sits on Logseq's hidden Recycle page (or carries
 * `:logseq.property/deleted-at`), and moving it - or a block into it - would
 * half-restore or half-delete content. A property value is stored as a block
 * among its owner's children; moving one, or anchoring beside one, would
 * detach or attach a property value rather than move content.
 *
 * @internal
 */
async function readPlacement(
  ops: LogseqOperations,
  uuid: string,
  field: "uuid" | "targetBlockUuid"
): Promise<Placement> {
  const rows = await ops.query(`
    [:find ?parent-uuid ?page-uuid ?page-title ?page-name ?deleted ?page-deleted ?page-built-in ?from-property ?closed-value
     :where
     [?b :block/uuid #uuid "${assertUuid(uuid)}"]
     [?b :block/parent ?parent]
     [?parent :block/uuid ?parent-uuid]
     [?b :block/page ?page]
     [?page :block/uuid ?page-uuid]
     [(get-else $ ?page :block/title "") ?page-title]
     [(get-else $ ?page :block/name "") ?page-name]
     [(get-else $ ?b :logseq.property/deleted-at false) ?deleted]
     [(get-else $ ?page :logseq.property/deleted-at false) ?page-deleted]
     [(get-else $ ?page :logseq.property/built-in? false) ?page-built-in]
     [(get-else $ ?b :logseq.property/created-from-property false) ?from-property]
     [(get-else $ ?b :block/closed-value-property false) ?closed-value]]
  `);

  const row = rows[0];
  if (!row) throw await notABlock(ops, uuid, field);

  const role = field === "uuid" ? "Block" : "Target block";
  if (isSet(row[4]) || isSet(row[5]) || isRecyclePage(row[3], row[6])) {
    throw new LogseqValidationError(
      `${role} ${uuid} is in the recycle bin. Restore it before moving it or moving ` +
        `anything next to it.`,
      field,
      uuid
    );
  }
  if (isSet(row[7]) || isSet(row[8])) {
    throw new LogseqValidationError(
      `${role} ${uuid} is a property value, not a block in the page outline. Edit it ` +
        `through its owner's properties instead.`,
      field,
      uuid
    );
  }

  return {
    uuid,
    parentUuid: String(row[0]),
    pageUuid: String(row[1]),
    pageTitle: String(row[2]),
  };
}

/**
 * Builds the error for a uuid that is not a block with a place in a page.
 * @internal
 */
async function notABlock(
  ops: LogseqOperations,
  uuid: string,
  field: "uuid" | "targetBlockUuid"
): Promise<LogseqError> {
  const rows = await ops.query(`
    [:find ?name
     :where
     [?e :block/uuid #uuid "${assertUuid(uuid)}"]
     [(get-else $ ?e :block/name "") ?name]]
  `);

  const row = rows[0];
  if (!row) return new LogseqNotFoundError("block", uuid);

  if (String(row[0]) !== "") {
    return new LogseqValidationError(
      field === "uuid"
        ? `${uuid} is a page, not a block. Only blocks can be moved.`
        : `${uuid} is a page, not a block. To move a block to a page, pass the page as ` +
            `pageName instead of targetBlockUuid.`,
      field,
      uuid
    );
  }

  return new LogseqValidationError(
    `${uuid} is not a block on a page, so it has no place in an outline.`,
    field,
    uuid
  );
}

/**
 * Finds the one live page with this title or uuid.
 *
 * @throws {LogseqNotFoundError} If no live page matches
 * @throws {LogseqValidationError} If several live pages share the title
 *
 * @remarks
 * Recycled pages are skipped, and so is Logseq's hidden Recycle page, which
 * holds deleted blocks.
 *
 * @internal
 */
async function resolvePage(ops: LogseqOperations, pageName: string): Promise<Destination> {
  const match = isUuid(pageName)
    ? `[?p :block/uuid #uuid "${pageName.toLowerCase()}"]`
    : `[?p :block/name "${escapeQueryString(pageName.toLowerCase())}"]`;

  const rows = await ops.query(`
    [:find ?uuid ?title ?name ?built-in
     :where
     ${match}
     [?p :block/name ?name]
     [?p :block/uuid ?uuid]
     [(get-else $ ?p :block/title "") ?title]
     [(get-else $ ?p :logseq.property/built-in? false) ?built-in]
     (not [?p :logseq.property/deleted-at _])]
  `);

  const pages = rows
    .filter((row) => !isRecyclePage(row[2], row[3]))
    .map((row) => ({ pageUuid: String(row[0]), pageTitle: String(row[1] || row[2]) }));

  const [page] = pages;
  if (!page) throw new LogseqNotFoundError("page", pageName);
  if (pages.length > 1) {
    throw new LogseqValidationError(
      `${pages.length} pages are titled "${pageName}" ` +
        `(${pages.map((p) => p.pageUuid).join(", ")}). Pass the uuid of the one to move ` +
        `the block to as pageName.`,
      "pageName",
      pageName
    );
  }
  return page;
}

/**
 * Reads every live block on a page with its parent and order.
 *
 * @remarks
 * One query for the whole page, which answers every question a move asks:
 * the target's siblings and children, whether the target is inside the moved
 * block's subtree, and afterwards where the block landed.
 *
 * @internal
 */
async function readOutline(ops: LogseqOperations, pageUuid: string): Promise<Outline> {
  const rows = await ops.query(`
    [:find ?uuid ?parent-uuid ?order ?from-property ?closed-value
     :where
     [?page :block/uuid #uuid "${assertUuid(pageUuid)}"]
     [?b :block/page ?page]
     [?b :block/parent ?parent]
     [?parent :block/uuid ?parent-uuid]
     [?b :block/uuid ?uuid]
     [(get-else $ ?b :block/order "") ?order]
     [(get-else $ ?b :logseq.property/created-from-property false) ?from-property]
     [(get-else $ ?b :block/closed-value-property false) ?closed-value]
     (not [?b :logseq.property/deleted-at _])]
  `);

  return new Map(
    rows.map((row) => [
      String(row[0]),
      {
        parentUuid: String(row[1]),
        order: String(row[2]),
        propertyValue: isSet(row[3]) || isSet(row[4]),
      },
    ])
  );
}

/**
 * Lists a parent's child blocks in document order, property values excluded.
 *
 * @remarks
 * `:block/order` is a fractional index, so plain string comparison gives
 * document order - the same comparison Logseq sorts with.
 *
 * @internal
 */
function childrenOf(outline: Outline, parentUuid: string): string[] {
  return [...outline]
    .filter(([, entry]) => entry.parentUuid === parentUuid && !entry.propertyValue)
    .sort(([, a], [, b]) => (a.order < b.order ? -1 : a.order > b.order ? 1 : 0))
    .map(([uuid]) => uuid);
}

/**
 * Reports whether a block sits anywhere inside another block's subtree.
 * @internal
 */
function isWithin(outline: Outline, uuid: string, ancestorUuid: string): boolean {
  const seen = new Set<string>();
  let current = outline.get(uuid)?.parentUuid;
  while (current !== undefined && !seen.has(current)) {
    if (current === ancestorUuid) return true;
    seen.add(current);
    current = outline.get(current)?.parentUuid;
  }
  return false;
}

/**
 * Finds a block among its parent's children.
 *
 * @returns The block's spot, or null if it is not a live content block on
 *   this page
 * @internal
 */
function locate(outline: Outline, uuid: string): Spot | null {
  const entry = outline.get(uuid);
  if (!entry || entry.propertyValue) return null;
  const siblings = childrenOf(outline, entry.parentUuid);
  return { parentUuid: entry.parentUuid, index: siblings.indexOf(uuid), siblings };
}

/**
 * Translates a position relative to a target block into where the moved
 * block has to end up.
 * @internal
 */
function expectationFor(target: Placement, position: MoveBlockPosition): Expectation {
  switch (position) {
    case "before":
      return { parentUuid: target.parentUuid, slot: "before", siblingUuid: target.uuid };
    case "after":
      return { parentUuid: target.parentUuid, slot: "after", siblingUuid: target.uuid };
    case "firstChild":
      return { parentUuid: target.uuid, slot: "first" };
    case "lastChild":
      return { parentUuid: target.uuid, slot: "last" };
  }
}

/**
 * Reports whether a block's spot meets the expectation.
 * @internal
 */
function satisfies(spot: Spot, expect: Expectation): boolean {
  if (spot.parentUuid !== expect.parentUuid) return false;
  switch (expect.slot) {
    case "first":
      return spot.index === 0;
    case "last":
      return spot.index === spot.siblings.length - 1;
    case "before":
      return spot.siblings[spot.index + 1] === expect.siblingUuid;
    case "after":
      return spot.siblings[spot.index - 1] === expect.siblingUuid;
  }
}

/**
 * Chooses the `moveBlock` call that puts a block where the expectation says.
 *
 * @remarks
 * Only the next-sibling and first-child placements are used. To land
 * directly before a block, the moved block goes after that block's previous
 * sibling, or in as its parent's first child when there is none. To land last
 * among a parent's children, it goes after the current last child, or in as
 * the only child. Logseq's `before` flag is never needed, which matters
 * because it sends the block to the top of the sibling list rather than next
 * to the target.
 *
 * Only called when the block is not already in place, so no anchor chosen
 * here is the moved block itself.
 *
 * @internal
 */
function planCall(outline: Outline, expect: Expectation): MoveCall {
  switch (expect.slot) {
    case "first":
      return { targetUuid: expect.parentUuid, children: true };
    case "after":
      return { targetUuid: expect.siblingUuid, children: false };
    case "before": {
      const siblings = childrenOf(outline, expect.parentUuid);
      const left = siblings[siblings.indexOf(expect.siblingUuid) - 1];
      return left
        ? { targetUuid: left, children: false }
        : { targetUuid: expect.parentUuid, children: true };
    }
    case "last": {
      const last = childrenOf(outline, expect.parentUuid).at(-1);
      return last
        ? { targetUuid: last, children: false }
        : { targetUuid: expect.parentUuid, children: true };
    }
  }
}

/**
 * Describes a spot on the destination page for error messages.
 * @internal
 */
function describeSpot(spot: Spot, destination: Destination): string {
  const position = `position ${spot.index + 1} of ${spot.siblings.length}`;
  return spot.parentUuid === destination.pageUuid
    ? `it is at ${position} at the top level of "${destination.pageTitle}"`
    : `it is at ${position} under block ${spot.parentUuid} on "${destination.pageTitle}"`;
}

/**
 * Describes where a block is when it is not on the destination page.
 * @internal
 */
async function describeElsewhere(
  ops: LogseqOperations,
  uuid: string,
  destination: Destination
): Promise<string> {
  try {
    const now = await readPlacement(ops, uuid, "uuid");
    const parent =
      now.parentUuid === now.pageUuid ? "at the top level" : `under block ${now.parentUuid}`;
    return `it is still on "${now.pageTitle}" ${parent}, not on "${destination.pageTitle}"`;
  } catch {
    return `it could not be found on "${destination.pageTitle}" or read back elsewhere`;
  }
}

/**
 * Says whether a move whose call timed out has landed, for the error.
 *
 * @remarks
 * A timed-out write may still be queued inside Logseq. Repeating a move is
 * not as harmful as repeating an insert, but it is wasted work against a
 * Logseq that is already struggling, so the message says what the graph
 * shows.
 *
 * @internal
 */
async function describeOutcome(
  ops: LogseqOperations,
  uuid: string,
  destination: Destination,
  expect: Expectation
): Promise<string> {
  const spot = locate(await readOutline(ops, destination.pageUuid), uuid);
  if (spot && satisfies(spot, expect)) {
    return "The block is already in the requested place, so the move did land - do not repeat it.";
  }
  const where = spot ? describeSpot(spot, destination) : "it is not on that page yet";
  return (
    `The block is not in the requested place yet (${where}), but the timed-out move may ` +
    `still be applied inside Logseq. Re-read the page before moving it again.`
  );
}

/**
 * Builds the result from a block's spot on the destination page.
 * @internal
 */
function toResult(
  uuid: string,
  destination: Destination,
  spot: Spot,
  moved: boolean
): MoveBlockResult {
  return {
    uuid,
    parentUuid: spot.parentUuid,
    pageUuid: destination.pageUuid,
    pageName: destination.pageTitle,
    index: spot.index,
    siblingCount: spot.siblings.length,
    moved,
  };
}

/**
 * Reports whether a `get-else` column holds a value rather than its default.
 * @internal
 */
function isSet(value: unknown): boolean {
  return value !== false && value !== null && value !== undefined && value !== "";
}

/**
 * Reports whether a page is Logseq's hidden Recycle page, where deleted
 * blocks are kept.
 *
 * @remarks
 * The built-in flag tells it apart from a user page that happens to be
 * called "Recycle".
 *
 * @internal
 */
function isRecyclePage(name: unknown, builtIn: unknown): boolean {
  return String(name) === "recycle" && isSet(builtIn);
}
