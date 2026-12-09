/**
 * Logseq DB-graph vocabulary (Logseq 2.x).
 *
 * In DB graphs, entities are identified by stable `:db/ident` keywords rather
 * than by inline Markdown markup. This module holds the idents this library
 * depends on, plus the mapping between Logseq's native vocabulary and the
 * strings exposed through the public API.
 *
 * @remarks
 * Ident strings are stable across graphs and Logseq versions - they are part of
 * Logseq's built-in schema. Numeric `:db/id`s are **not** stable and must be
 * resolved at runtime (see {@link IdentResolver}).
 *
 * @module
 */

import type { TaskStatus, TaskPriority } from "./types.js";

// =============================================================================
// Classes (tags)
// =============================================================================

/** `:db/ident` of the built-in Task class. A block is a task iff it carries this tag. */
export const TASK_CLASS_IDENT = ":logseq.class/Task";

/** `:db/ident` of the built-in Template class. */
export const TEMPLATE_CLASS_IDENT = ":logseq.class/Template";

/** `:block/uuid` of the built-in Task class. Stable across DB graphs. */
export const TASK_CLASS_UUID = "00000002-1282-1814-5700-000000000000";

// =============================================================================
// Properties
// =============================================================================

/** Task status. Ref-valued: points at one of the {@link STATUS_IDENTS} entities. */
export const STATUS_PROPERTY_IDENT = ":logseq.property/status";

/** Task priority. Ref-valued: points at one of the {@link PRIORITY_IDENTS} entities. */
export const PRIORITY_PROPERTY_IDENT = ":logseq.property/priority";

/** Task deadline. Datetime-valued: epoch milliseconds. */
export const DEADLINE_PROPERTY_IDENT = ":logseq.property/deadline";

/** Task scheduled date. Datetime-valued: epoch milliseconds. */
export const SCHEDULED_PROPERTY_IDENT = ":logseq.property/scheduled";

/** Records which template a node was created from. */
export const USED_TEMPLATE_PROPERTY_IDENT = ":logseq.property/used-template";

/** Tags a template is automatically applied to. */
export const TEMPLATE_APPLIED_TO_PROPERTY_IDENT = ":logseq.property/template-applied-to";

// =============================================================================
// Property schema
// =============================================================================

/** `:db/ident` of the built-in Property class. Every property entity carries it. */
export const PROPERTY_CLASS_IDENT = ":logseq.class/Property";

/** `:db/ident` of the built-in Tag class. Every tag (class) entity carries it. */
export const TAG_CLASS_IDENT = ":logseq.class/Tag";

/** `:db/ident` of the Root tag, which a tag extends until it is given a parent. */
export const ROOT_TAG_IDENT = ":logseq.class/Root";

/**
 * Built-in tags Logseq hides when it shows a node's tags (its
 * `internal-tags`): the ones that only say what kind of entity a node is.
 */
export const INTERNAL_TAG_IDENTS: readonly string[] = [
  ":logseq.class/Page",
  ":logseq.class/Property",
  ":logseq.class/Tag",
  ":logseq.class/Root",
  ":logseq.class/Asset",
];

/**
 * Built-in tags that decide what kind of node something is, and that the
 * tag tools therefore never add or remove.
 *
 * @remarks
 * Logseq's `internal-tags` plus its `private-tags` (Journal, Whiteboard,
 * Pdf-annotation). Per the 2.0.4 source, Logseq refuses most of them as a
 * node's tag ("Can't set tag with built-in #Journal"), and treats adding or
 * removing #Page as turning a block into a page or a page into a block.
 */
export const STRUCTURAL_TAG_IDENTS: readonly string[] = [
  ...INTERNAL_TAG_IDENTS,
  ":logseq.class/Journal",
  ":logseq.class/Whiteboard",
  ":logseq.class/Pdf-annotation",
];

/** A tag's parent tags (many-valued). */
export const TAG_EXTENDS_PROPERTY_IDENT = ":logseq.property.class/extends";

/** The properties attached to a tag (many-valued, numeric property ids). */
export const TAG_PROPERTIES_PROPERTY_IDENT = ":logseq.property.class/properties";

/** The tags a node property's values must carry (many-valued, numeric tag ids). */
export const PROPERTY_CLASSES_PROPERTY_IDENT = ":logseq.property/classes";

/** Description of a node, tag or property; a text value. */
export const DESCRIPTION_PROPERTY_IDENT = ":logseq.property/description";

/**
 * What a ref-valued property holds when a node shows it without a value
 * (added in the UI and left empty). It stands for "no value".
 */
export const EMPTY_PLACEHOLDER_IDENT = ":logseq.property/empty-placeholder";

/**
 * Value types a user property can be created with, as Logseq names them.
 *
 * @remarks
 * Mirrors Logseq's `user-built-in-property-types` minus `asset`, which the
 * HTTP API has no way to fill. `default` is plain text.
 */
export const USER_PROPERTY_TYPES = [
  "default",
  "number",
  "date",
  "datetime",
  "checkbox",
  "url",
  "node",
] as const;

/**
 * Property types that may hold many values.
 *
 * @remarks
 * Mirrors Logseq's `cardinality-property-types`. `checkbox` and `datetime`
 * are single-valued only.
 */
export const MANY_CARDINALITY_PROPERTY_TYPES: readonly string[] = [
  "default",
  "number",
  "url",
  "date",
  "node",
];

// =============================================================================
// Task status
// =============================================================================

/**
 * The six task statuses of a DB graph, in workflow order.
 *
 * @remarks
 * This replaces the file-graph marker set (`TODO`/`DOING`/`DONE`/`CANCELED`).
 * `Backlog` and `In Review` have no file-graph equivalent.
 */
export const TASK_STATUSES = ["Backlog", "Todo", "Doing", "In Review", "Done", "Canceled"] as const;

/** Statuses treated as "still open" when no explicit filter is given. */
export const OPEN_TASK_STATUSES: readonly TaskStatus[] = ["Backlog", "Todo", "Doing", "In Review"];

/** Statuses treated as "closed" - excluded from overdue/due-soon results. */
export const CLOSED_TASK_STATUSES: readonly TaskStatus[] = ["Done", "Canceled"];

/** Maps each status to its `:db/ident`. */
export const STATUS_IDENTS: Record<TaskStatus, string> = {
  Backlog: ":logseq.property/status.backlog",
  Todo: ":logseq.property/status.todo",
  Doing: ":logseq.property/status.doing",
  "In Review": ":logseq.property/status.in-review",
  Done: ":logseq.property/status.done",
  Canceled: ":logseq.property/status.canceled",
};

/** Reverse of {@link STATUS_IDENTS}. */
export const IDENT_TO_STATUS: Record<string, TaskStatus> = Object.fromEntries(
  Object.entries(STATUS_IDENTS).map(([status, ident]) => [ident, status as TaskStatus])
) as Record<string, TaskStatus>;

// =============================================================================
// Task priority
// =============================================================================

/** The four task priorities of a DB graph, lowest to highest. */
export const TASK_PRIORITIES = ["Low", "Medium", "High", "Urgent"] as const;

/** Maps each priority to its `:db/ident`. */
export const PRIORITY_IDENTS: Record<TaskPriority, string> = {
  Low: ":logseq.property/priority.low",
  Medium: ":logseq.property/priority.medium",
  High: ":logseq.property/priority.high",
  Urgent: ":logseq.property/priority.urgent",
};

/** Reverse of {@link PRIORITY_IDENTS}. */
export const IDENT_TO_PRIORITY: Record<string, TaskPriority> = Object.fromEntries(
  Object.entries(PRIORITY_IDENTS).map(([priority, ident]) => [ident, priority as TaskPriority])
) as Record<string, TaskPriority>;

// =============================================================================
// Legacy vocabulary
// =============================================================================

/**
 * File-graph markers mapped onto DB statuses.
 *
 * @remarks
 * Kept so callers still sending Logseq 1.x vocabulary get a sensible result
 * instead of a validation error. `LATER`/`NOW`/`WAITING` are the org-mode
 * workflow variants.
 */
export const LEGACY_MARKER_TO_STATUS: Record<string, TaskStatus> = {
  TODO: "Todo",
  LATER: "Todo",
  DOING: "Doing",
  NOW: "Doing",
  WAITING: "In Review",
  IN_REVIEW: "In Review",
  DONE: "Done",
  CANCELED: "Canceled",
  CANCELLED: "Canceled",
};

/**
 * File-graph priorities (`[#A]`/`[#B]`/`[#C]`) mapped onto DB priorities.
 *
 * @remarks
 * DB graphs have four levels where file graphs had three, so `A` maps to `High`
 * and `Urgent` is only reachable through the native vocabulary.
 */
export const LEGACY_PRIORITY_TO_PRIORITY: Record<string, TaskPriority> = {
  A: "High",
  B: "Medium",
  C: "Low",
};

/**
 * Normalizes a caller-supplied status into the native vocabulary.
 *
 * Accepts native names case-insensitively (`"doing"`, `"In Review"`,
 * `"in-review"`) as well as file-graph markers (`"TODO"`).
 *
 * @param value - Status name or legacy marker
 * @returns The matching {@link TaskStatus}, or undefined if unrecognized
 */
export function normalizeStatus(value: string): TaskStatus | undefined {
  const trimmed = value.trim();

  const native = TASK_STATUSES.find((s) => s.toLowerCase() === trimmed.toLowerCase());
  if (native) return native;

  // Accept the ident-style spelling ("in-review") and underscore variants.
  const dashed = trimmed.toLowerCase().replace(/[_-]+/g, " ");
  const fromDashed = TASK_STATUSES.find((s) => s.toLowerCase() === dashed);
  if (fromDashed) return fromDashed;

  return LEGACY_MARKER_TO_STATUS[trimmed.toUpperCase().replace(/[\s-]+/g, "_")];
}

/**
 * Normalizes a caller-supplied priority into the native vocabulary.
 *
 * Accepts native names case-insensitively (`"high"`) as well as file-graph
 * letters (`"A"`).
 *
 * @param value - Priority name or legacy letter
 * @returns The matching {@link TaskPriority}, or undefined if unrecognized
 */
export function normalizePriority(value: string): TaskPriority | undefined {
  const trimmed = value.trim();

  const native = TASK_PRIORITIES.find((p) => p.toLowerCase() === trimmed.toLowerCase());
  if (native) return native;

  return LEGACY_PRIORITY_TO_PRIORITY[trimmed.toUpperCase()];
}

// =============================================================================
// Runtime ident -> :db/id resolution
// =============================================================================

/**
 * Resolves `:db/ident` keywords to numeric `:db/id`s for the current graph.
 *
 * Ref-valued properties (status, priority) must be written with the numeric
 * entity id of the target closed value - passing the ident string or the uuid
 * silently does nothing. Those ids differ per graph, so they are looked up once
 * and cached.
 *
 * @remarks
 * The cache is per-instance and per-graph. Call {@link IdentResolver.reset} if
 * the open graph changes.
 */
export class IdentResolver {
  private cache = new Map<string, number>();
  private pending: Promise<void> | null = null;

  /**
   * @param runQuery - Executes a Datalog query and returns the raw result rows
   */
  constructor(private runQuery: (query: string) => Promise<unknown[][]>) {}

  /**
   * Resolves an ident to its numeric entity id.
   *
   * @param ident - A `:db/ident` keyword, e.g. `":logseq.property/status.todo"`
   * @returns The entity id, or undefined if no such entity exists in this graph
   */
  async resolve(ident: string): Promise<number | undefined> {
    if (this.cache.has(ident)) {
      return this.cache.get(ident);
    }
    await this.load();
    return this.cache.get(ident);
  }

  /**
   * Resolves the entity id for a task status.
   *
   * @throws {Error} If the status is not present in the current graph
   */
  async resolveStatus(status: TaskStatus): Promise<number> {
    const id = await this.resolve(STATUS_IDENTS[status]);
    if (id === undefined) {
      throw new Error(
        `Status "${status}" is not defined in this graph. ` +
          `This usually means the graph is not a Logseq 2.x DB graph.`
      );
    }
    return id;
  }

  /**
   * Resolves the entity id for a task priority.
   *
   * @throws {Error} If the priority is not present in the current graph
   */
  async resolvePriority(priority: TaskPriority): Promise<number> {
    const id = await this.resolve(PRIORITY_IDENTS[priority]);
    if (id === undefined) {
      throw new Error(
        `Priority "${priority}" is not defined in this graph. ` +
          `This usually means the graph is not a Logseq 2.x DB graph.`
      );
    }
    return id;
  }

  /** Clears cached ids. Call when the open graph changes. */
  reset(): void {
    this.cache.clear();
    this.pending = null;
  }

  /**
   * Loads every status and priority closed value in one query.
   * Concurrent callers share a single in-flight load.
   */
  private async load(): Promise<void> {
    if (!this.pending) {
      this.pending = this.doLoad().catch((error: unknown) => {
        // Let the next caller retry rather than caching the failure.
        this.pending = null;
        throw error;
      });
    }
    return this.pending;
  }

  private async doLoad(): Promise<void> {
    const idents = [...Object.values(STATUS_IDENTS), ...Object.values(PRIORITY_IDENTS)];
    const identSet = idents.join(" ");

    const rows = await this.runQuery(`
      [:find (pull ?e [:db/id :db/ident])
       :where
       [?e :db/ident ?ident]
       [(contains? #{${identSet}} ?ident)]]
    `);

    for (const row of rows) {
      const entity = row[0] as { id?: number; ident?: string } | undefined;
      if (entity?.ident && typeof entity.id === "number") {
        this.cache.set(entity.ident, entity.id);
      }
    }
  }
}
