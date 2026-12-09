/**
 * Type definitions for Logseq 2.x DB graphs.
 * @module
 */

import type { TASK_STATUSES, TASK_PRIORITIES } from "./db-idents.js";
import type { MOVE_BLOCK_POSITIONS } from "./operations/move.js";

/**
 * Logseq block representation.
 *
 * @remarks
 * In DB graphs a block's text lives in `:block/title`. The HTTP API still emits
 * a `content` mirror for backward compatibility, but `title` is authoritative -
 * `content` is deprecated and may be dropped.
 */
export interface Block {
  /** Numeric entity id. Not stable across sessions - prefer {@link Block.uuid}. */
  id: number;
  /** Stable block identifier. */
  uuid: string;
  /** Block text. */
  title: string;
  /** Nesting depth within the page, 1-based. */
  level?: number;
  /** Fractional index used for sibling ordering. */
  order?: string;
  parent?: { id: number };
  page?: { id: number };
  children?: Block[];
  /** Tags (classes) applied to this block. */
  tags?: Array<{ id: number; ident?: string; title?: string }>;
  /**
   * Raw property values keyed by `:db/ident` (with the leading colon), as the
   * API sent them; entity refs may be `{id}` maps, summaries, or bare ids. A
   * block carrying `:logseq.property/created-from-property` is a property
   * *value*, not content. Render with `LogseqOperations.renderBlocks`.
   */
  properties?: Record<string, unknown>;
}

/**
 * Logseq page representation.
 *
 * @remarks
 * `name` is the lowercased lookup key; `title` is the display name. Logseq 1.x
 * called the latter `originalName`.
 */
export interface Page {
  id: number;
  uuid: string;
  /** Lowercased lookup key, e.g. `"my notes"`. */
  name: string;
  /** Display title, e.g. `"My Notes"`. */
  title: string;
  /** Journal date as a `YYYYMMDD` integer, when this is a journal page. */
  journalDay?: number;
  /** True when this page is a journal. */
  journal?: boolean;
  createdAt?: number;
  updatedAt?: number;
  tags?: Array<{ id: number; ident?: string; title?: string }>;
  /** Raw property values keyed by `:db/ident`; see {@link Block.properties}. */
  properties?: Record<string, unknown>;
}

/**
 * A single search hit.
 *
 * @remarks
 * Logseq returns pages and blocks in one list; {@link SearchResult.isPage}
 * distinguishes them.
 */
export interface SearchResult {
  /** Name of the page containing the hit (or the page itself). */
  page: string;
  /** True when the hit is a page rather than a block within one. */
  isPage: boolean;
  block?: {
    uuid: string;
    /** Matching text, with Logseq's search highlight markers removed. */
    title: string;
  };
}

/**
 * Configuration for LogseqClient.
 */
export interface LogseqClientConfig {
  /** API base URL (default: http://localhost:12315) */
  baseUrl?: string;
  /** Authorization token */
  token?: string;
  /**
   * Per-request timeout in milliseconds (default: 30000).
   *
   * @remarks
   * Requests can queue for a long time while the Logseq window is in the
   * background - see the "background throttling" note in
   * `doc/logseq-api-notes.md`.
   */
  timeoutMs?: number;
  /**
   * How many times to retry a transient failure (default: 2, i.e. 3 attempts).
   *
   * @remarks
   * Only failures that are safe to repeat are retried - see the retry notes on
   * `LogseqClient.call`. Set to 0 to disable retrying entirely.
   */
  maxRetries?: number;
  /** Base delay for exponential backoff in milliseconds (default: 250). */
  retryBaseDelayMs?: number;
  /** Ceiling for a single backoff delay in milliseconds (default: 4000). */
  retryMaxDelayMs?: number;
  /**
   * Minimum time between the starts of two requests, in milliseconds
   * (default: 100). `0` disables pacing.
   *
   * @remarks
   * Logseq's HTTP server forwards every request straight to the app window
   * with no queue of its own, so a burst of calls all lands on the app at once
   * and it slows down. The interval is enforced per client across all
   * concurrent callers, and applies to retry attempts too. Time spent waiting
   * for a turn does not count towards `timeoutMs`. A negative value is
   * treated as `0`; a non-finite one falls back to the default.
   */
  minRequestIntervalMs?: number;
}

/**
 * Options for creating a block.
 */
export interface CreateBlockOptions {
  /** Parent block UUID (if creating a nested block) */
  parentBlockUuid?: string;
  /** Page name (if creating a top-level block) */
  pageName?: string;
  /** Block text */
  content: string;
  /** Tags to apply, by class ident, uuid, or title */
  tags?: string[];
  /** Property values keyed by `:db/ident` */
  properties?: Record<string, unknown>;
  /** Insert before the reference block instead of after */
  before?: boolean;
}

/**
 * Options for updating a block.
 */
export interface UpdateBlockOptions {
  /** Block UUID */
  uuid: string;
  /** New text */
  content?: string;
  /** Property values to set, keyed by `:db/ident` */
  properties?: Record<string, unknown>;
}

/**
 * Where a moved block goes relative to its target block: `before`/`after`
 * make it the target's sibling, `firstChild`/`lastChild` nest it under the
 * target.
 */
export type MoveBlockPosition = (typeof MOVE_BLOCK_POSITIONS)[number];

/**
 * Options for moving a block. Give exactly one of `targetBlockUuid` (with
 * `position`) or `pageName`.
 */
export interface MoveBlockOptions {
  /** Block to move; its children move with it */
  uuid: string;
  /** Block to move relative to */
  targetBlockUuid?: string | undefined;
  /** Where to put the block relative to `targetBlockUuid`; required with it */
  position?: MoveBlockPosition | undefined;
  /** Page, by title or uuid, whose top level the block is appended to */
  pageName?: string | undefined;
}

/**
 * Where a moved block ended up, as read back from the graph.
 */
export interface MoveBlockResult {
  /** The moved block */
  uuid: string;
  /** Block or page the block now sits directly under */
  parentUuid: string;
  /** Page the block is now on */
  pageUuid: string;
  /** Display title of that page */
  pageName: string;
  /** Position among the parent's child blocks, counting from 0 */
  index: number;
  /** Number of child blocks the parent has, this one included */
  siblingCount: number;
  /** False when the block was already in the requested place, so nothing was written */
  moved: boolean;
}

/**
 * Detailed error information for debugging.
 */
export interface ApiErrorDetails {
  /** Error type: api, connection, validation, timeout, or unknown */
  type: "api" | "connection" | "validation" | "timeout" | "unknown";
  /** The API method that was called */
  method?: string;
  /** HTTP status code (for API errors) */
  statusCode?: number;
  /** HTTP status text */
  statusText?: string;
  /** The URL that was called */
  url?: string;
  /** Underlying error message */
  cause?: string;
  /**
   * How many attempts were made before giving up.
   *
   * @remarks
   * Absent when the call succeeded first try or was never retried. A value
   * above 1 means the failure survived the client's backoff budget.
   */
  attempts?: number;
  /**
   * The call may have taken effect despite reporting failure.
   *
   * @remarks
   * Set when a mutation times out. Logseq has no way to cancel a handler that
   * is already running, so a timed-out write can land seconds or minutes later.
   * Callers must verify the graph before retrying; a blind retry is how one
   * append becomes two blocks.
   */
  indeterminate?: boolean;
}

/**
 * Logseq API response wrapper.
 */
export interface ApiResponse<T> {
  success: boolean;
  data?: T;
  error?: string;
  /** Detailed error information for debugging */
  errorDetails?: ApiErrorDetails;
}

/**
 * Datalog query result rows.
 */
export type QueryResult = unknown[][];

/**
 * A page plus its block tree, as returned by `logseq.Editor.getPageData`.
 */
export interface PageData {
  page: Page;
  blocks: Block[];
}

/**
 * A property rendered for display.
 *
 * @remarks
 * Values are display strings: links to pages and other nodes as
 * `[[Title]]` (`date` properties link to their journal page, e.g.
 * `[[Dec 9th, 2026]]`), text as written, deadlines, scheduled dates and other
 * datetimes as `YYYY-MM-DD`, or UTC `YYYY-MM-DDTHH:MMZ` when a time is set.
 */
export interface RenderedProperty {
  /** Property title as Logseq shows it, e.g. `"Member of"` or `"Tags"` */
  title: string;
  /**
   * The property's `:db/ident`, e.g. `":user.property/memberOf-Xk3ab9cd"`; a
   * property page's `Choices` use `":block/_closed-value-property"`
   */
  ident: string;
  /** One entry per value */
  values: string[];
}

/**
 * A page rendered for display: its properties and its block outline.
 */
export interface RenderedPage {
  /** The page's tags and properties, Logseq-internal bookkeeping left out */
  properties: RenderedProperty[];
  /**
   * The blocks as an indented outline. Property values are not blocks and do
   * not appear as such; a block's own properties follow its line, prefixed
   * with `·`, and continuation lines of a multi-line value start with `|`.
   * Blocks written under a text value are listed under that value's `·`
   * line; for a page property, such a line opens the outline.
   */
  content: string;
}

// =============================================================================
// Task Management Types
// =============================================================================

/**
 * Task status in a DB graph.
 *
 * @remarks
 * Replaces the file-graph marker set. `Backlog` and `In Review` are new in 2.x.
 */
export type TaskStatus = (typeof TASK_STATUSES)[number];

/**
 * Task priority in a DB graph.
 *
 * @remarks
 * Replaces the file-graph `[#A]`/`[#B]`/`[#C]` markup with four named levels.
 */
export type TaskPriority = (typeof TASK_PRIORITIES)[number];

/**
 * A Logseq task: a block tagged with the built-in Task class.
 */
export interface Task {
  /** Block UUID */
  uuid: string;
  /** Task text */
  title: string;
  /** Current status, or undefined when the block carries no status yet */
  status?: TaskStatus;
  /** Priority, when set */
  priority?: TaskPriority;
  /** Deadline as an ISO date (YYYY-MM-DD) */
  deadline?: string;
  /** Scheduled date as an ISO date (YYYY-MM-DD) */
  scheduled?: string;
  /** Display title of the page containing this task */
  pageName: string;
}

/**
 * Options for retrieving tasks.
 */
export interface GetTasksOptions {
  /** Filter to a specific page (if omitted, searches all pages) */
  pageName?: string;
  /** Filter by status (default: the open statuses - Backlog, Todo, Doing, In Review) */
  statuses?: TaskStatus[];
}

/**
 * Options for creating a new task.
 */
export interface CreateTaskOptions {
  /** Page to create the task on */
  pageName: string;
  /** Task text */
  content: string;
  /** Initial status (default: Todo) */
  status?: TaskStatus;
  /** Optional priority */
  priority?: TaskPriority;
  /** Optional deadline in ISO format (YYYY-MM-DD) */
  deadline?: string;
  /** Optional scheduled date in ISO format (YYYY-MM-DD) */
  scheduled?: string;
}

/**
 * Options for setting a task's deadline.
 */
export interface SetTaskDeadlineOptions {
  /** Block UUID of the task */
  uuid: string;
  /** Deadline date in ISO format (YYYY-MM-DD), or null to remove */
  date: string | null;
}

/**
 * Options for setting a task's scheduled date.
 */
export interface SetTaskScheduledOptions {
  /** Block UUID of the task */
  uuid: string;
  /** Scheduled date in ISO format (YYYY-MM-DD), or null to remove */
  date: string | null;
}

/**
 * Options for searching tasks by keyword.
 */
export interface SearchTasksOptions {
  /** Search query string */
  query: string;
  /** Filter by status (default: all) */
  statuses?: TaskStatus[];
  /** Filter to a specific page */
  pageName?: string;
}

/**
 * Links to and from a page.
 */
export interface PageLinks {
  /** Display title of the page */
  pageName: string;
  /** Pages that link TO this page */
  backlinks: string[];
  /** Pages this page links TO */
  forwardLinks: string[];
}

/**
 * Aggregated task statistics.
 */
export interface TaskStats {
  /** Total number of tasks */
  total: number;
  /** Count by status */
  byStatus: Record<TaskStatus, number>;
  /** Count by priority, plus tasks with none set */
  byPriority: Record<TaskPriority | "none", number>;
  /** Number of tasks with a deadline set */
  withDeadline: number;
  /** Number of open tasks past their deadline */
  overdue: number;
}

/**
 * Options for getting tasks due soon.
 */
export interface GetTasksDueSoonOptions {
  /** Number of days to look ahead (default: 7) */
  days?: number;
  /** Filter by status (default: the open statuses) */
  statuses?: TaskStatus[];
}

/**
 * Result of updating multiple tasks.
 */
export interface MarkTasksResult {
  /** UUIDs of successfully updated tasks */
  success: string[];
  /** Tasks that failed to update */
  failed: Array<{ uuid: string; error: string }>;
}

// =============================================================================
// Journal Types
// =============================================================================

/**
 * A journal page with its date and content.
 */
export interface JournalPage {
  /** The page object, without its raw `properties` (see `JournalPage.properties`) */
  page: Page;
  /** ISO date string (YYYY-MM-DD) */
  date: string;
  /**
   * The journal's block outline, rendered as in {@link RenderedPage.content};
   * empty when the content was not fetched
   */
  content: string;
  /**
   * Tags and page properties keyed by property title, values joined with
   * `", "`; absent when there are none or the content was not fetched
   */
  properties?: Record<string, string>;
}

/**
 * Options for getting recent journal entries.
 */
export interface GetRecentJournalsOptions {
  /** Number of days to retrieve (default: 7) */
  days?: number;
  /** Include page content (default: false) */
  includeContent?: boolean;
}

/**
 * Backlinks to a specific block.
 */
export interface BlockBacklinks {
  /** UUID of the target block */
  uuid: string;
  /** Blocks that reference the target */
  backlinks: Array<{
    /** UUID of the referencing block */
    uuid: string;
    /** Text of the referencing block */
    title: string;
    /** Page containing the referencing block */
    pageName: string;
  }>;
}

// =============================================================================
// Bulk Block Creation Types
// =============================================================================

/**
 * A node in a block tree for bulk creation.
 *
 * @remarks
 * Each node is a single block. `content` should be one logical unit (one
 * heading, one paragraph, one list item) - do not pack multiple headings or a
 * whole Markdown list into a single block.
 *
 * @example
 * ```typescript
 * const blocks: BlockNode[] = [
 *   {
 *     content: "## Section Title",
 *     children: [{ content: "First point" }, { content: "Second point" }],
 *   },
 * ];
 * ```
 */
export interface BlockNode {
  /** Text for this block (one logical unit) */
  content: string;
  /** Child blocks nested under this block */
  children?: BlockNode[];
}

/**
 * Where a tree of blocks should be written.
 *
 * @remarks
 * Exactly one destination applies: `pageName` adds the tree as top-level
 * blocks on a page, `parentBlockUuid` nests it under an existing block.
 */
export interface CreateBlocksOptions {
  /** Page to add the blocks to, by title or uuid (must already exist) */
  pageName?: string | undefined;
  /** Block to nest the tree under (must already exist) */
  parentBlockUuid?: string | undefined;
  /** Block tree to create, in document order */
  blocks: BlockNode[];
}

/**
 * Result of bulk block creation.
 */
export interface CreateBlocksResult {
  /** Total number of blocks created */
  created: number;
  /** The top-level blocks created */
  rootBlocks: Array<{
    uuid: string;
    /** Block text, truncated if long */
    content: string;
  }>;
}

/**
 * Result for a single page in a batch get operation.
 */
export interface GetPagesResultItem {
  /** Name of the page as requested */
  name: string;
  /** Whether the page exists */
  exists: boolean;
  /** Page content as plain text (if it exists) */
  content?: string | undefined;
  /** Page-level property values keyed by property title (if it exists) */
  properties?: Record<string, unknown> | undefined;
}

/**
 * Result of batch page retrieval.
 */
export interface GetPagesResult {
  pages: GetPagesResultItem[];
  /** Number of pages that exist */
  found: number;
  /** Number of pages that don't exist */
  missing: number;
}

/**
 * A page that is referenced but does not exist.
 */
export interface MissingPage {
  /** Display title of the missing page */
  name: string;
  /** Number of distinct pages referencing it */
  referenceCount: number;
  /** Names of pages that reference it, by text link or property value */
  referencedBy: string[];
}

/**
 * Result of find_missing_pages.
 */
export interface FindMissingPagesResult {
  /** Missing pages, most-referenced first */
  missingPages: MissingPage[];
  total: number;
}

/**
 * Options for finding pages by properties.
 */
export interface FindPagesByPropertiesOptions {
  /** Properties to match, keyed by property title or `:db/ident` */
  properties?: Record<string, string> | undefined;
  /** Properties that must be absent from the page */
  missingProperties?: string[] | undefined;
  /** Maximum number of results to return */
  limit?: number | undefined;
}

/**
 * A page with its property values.
 */
export interface PageWithProperties {
  /** Display title of the page */
  name: string;
  /** Property values keyed by property title */
  properties: Record<string, string>;
}

/**
 * Result of find_pages_by_properties.
 */
export interface FindPagesByPropertiesResult {
  pages: PageWithProperties[];
  total: number;
}

/**
 * A page with no incoming links and no property references from other pages.
 */
export interface OrphanPage {
  /** Display title of the page */
  name: string;
  /** Tags applied to the page, if any */
  tags?: string[] | undefined;
  /** Whether this is a journal page */
  isJournal: boolean;
}

/**
 * Options for finding orphan pages.
 */
export interface FindOrphanPagesOptions {
  /** Only include pages carrying this tag (by title or ident) */
  tag?: string | undefined;
  /** Include journal pages (default: false) */
  includeJournals?: boolean | undefined;
  /** Maximum number of results to return */
  limit?: number | undefined;
}

/**
 * Result of find_orphan_pages.
 */
export interface FindOrphanPagesResult {
  orphanPages: OrphanPage[];
  total: number;
}

/**
 * Options for updating page properties.
 */
export interface UpdatePagePropertiesOptions {
  /** Name of the page to update */
  pageName: string;
  /** Properties to set, keyed by property title or `:db/ident` */
  properties: Record<string, string>;
}

/**
 * Result of update_page_properties.
 */
export interface UpdatePagePropertiesResult {
  pageName: string;
  /** Properties after the update */
  properties: Record<string, string>;
  /** Number of properties whose stored value actually moved */
  changed: number;
  /**
   * Requested keys whose stored value does not match what was asked for.
   *
   * Logseq accepts a property write and reports success even when it stores
   * nothing, so this is read back from the page rather than inferred from the
   * request. A non-empty list means those writes did not take.
   */
  unwritten: string[];
}

/**
 * The kind of page entity a title belongs to.
 *
 * @remarks
 * In DB graphs tags (classes) and properties are page entities too: they carry
 * `:block/name` and `:block/title` like ordinary pages and are told apart by
 * their `:block/tags` (`:logseq.class/Tag`, `:logseq.class/Property`). Titles
 * are only unique within a kind, so a page and a tag can share one.
 */
export type PageKind = "page" | "journal" | "tag" | "property";

/**
 * A page, tag or property after a successful rename.
 */
export interface RenamedPage extends Page {
  /** Which kind of page entity was renamed */
  kind: PageKind;
  /** The title it had before the rename */
  previousTitle: string;
}

/**
 * A page sitting in Logseq's recycle bin.
 */
export interface DeletedPage {
  /** Display title of the page */
  name: string;
  /** Stable page identifier */
  uuid: string;
  /** When the page was deleted, as an ISO date (YYYY-MM-DD) */
  deletedAt?: string | undefined;
}

/**
 * A page that sits under another page through `:block/parent`, such as
 * "Alpha" under "Projects" for the namespace page "Projects/Alpha".
 */
export interface NestedPage {
  /** Display title of the page */
  name: string;
  /** Stable page identifier */
  uuid: string;
  /** Which kind of page entity it is */
  kind: PageKind;
}

/**
 * A page erased from Logseq's recycle bin for good.
 */
export interface PurgedPage extends DeletedPage {
  /** Which kind of page entity was erased */
  kind: PageKind;
  /**
   * Pages that were nested under it, at any depth, and were erased with it
   * (breadth-first). Empty unless the purge opted in to erasing them.
   */
  nestedPages: NestedPage[];
}

/**
 * Filters for finding blocks. At least one must be given.
 */
export interface FindBlocksOptions {
  /** Case-insensitive substring the block text must contain */
  contains?: string | undefined;
  /** Only blocks on this page, by title or uuid */
  pageName?: string | undefined;
  /** Only blocks carrying this tag, by title or `:db/ident` */
  tag?: string | undefined;
  /** Maximum number of results to return (default: 50) */
  limit?: number | undefined;
}

/**
 * A block matched by find_blocks.
 */
export interface FoundBlock {
  /** Stable block identifier, usable with update_block and friends */
  uuid: string;
  /** Block text, with `[[uuid]]` references rendered as page titles */
  content: string;
  /** Display title of the page containing the block */
  pageName: string;
}

/**
 * Result of find_blocks.
 */
export interface FindBlocksResult {
  blocks: FoundBlock[];
  /** Number of blocks returned */
  total: number;
  /** True when more blocks matched than the limit allowed */
  truncated: boolean;
}

/**
 * A backlink reference to a page.
 */
export interface BacklinkReference {
  /** Display title of the page containing the reference */
  pageName: string;
  /** Text of the referencing block */
  blockContent: string;
  /** UUID of the referencing block */
  blockUuid: string;
}

/**
 * Result of get_page_with_context.
 */
export interface PageWithContext {
  page: {
    name: string;
    /** Block outline, rendered as in {@link RenderedPage.content} */
    content: string;
    /** Tags and properties keyed by property title, values joined with `", "` */
    properties: Record<string, string>;
  };
  /** Pages that link TO this page */
  backlinks: BacklinkReference[];
  /** Pages this page links TO */
  forwardLinks: string[];
}

/**
 * Graph statistics.
 */
export interface GraphStats {
  /** Total number of user pages (built-in schema pages excluded) */
  totalPages: number;
  /** Count of pages by tag */
  pagesByTag: Record<string, number>;
  /** Number of pages with no incoming links or property references */
  orphanPages: number;
  /** Number of referenced pages that don't exist */
  missingPages: number;
  /** Number of journal pages */
  journalPages: number;
  /** Number of task blocks */
  tasks: number;
}

/**
 * Options for creating a page.
 */
export interface CreatePageOptions {
  /** Name of the page to create */
  pageName: string;
  /** Text for an initial block */
  content?: string | undefined;
  /** Tags to apply to the page, by title, ident, or uuid */
  tags?: string[] | undefined;
  /** Property values keyed by property title or `:db/ident` */
  properties?: Record<string, unknown> | undefined;
  /** Blocks to add after the initial content */
  blocks?: BlockNode[] | undefined;
}

/**
 * Result of page creation.
 */
export interface CreatePageResult {
  page: Page;
  /** Number of blocks created */
  blocksCreated: number;
  /** Root block UUIDs, when blocks were provided */
  rootBlocks?: Array<{
    uuid: string;
    content: string;
  }>;
}

// ============================================================================
// Template Types
// ============================================================================

/**
 * A template in a DB graph: a node tagged with the built-in Template class.
 *
 * @remarks
 * Logseq 1.x marked templates with a `template::` property on a block. In DB
 * graphs a template is a first-class node tagged `:logseq.class/Template`, and
 * its body is that node's child blocks.
 */
export interface TemplateInfo {
  /** Template name (the node's title) */
  name: string;
  /** UUID of the template node */
  uuid: string;
  /** Tags this template is automatically applied to */
  appliedTo: string[];
}

/**
 * Result of list_templates.
 */
export interface ListTemplatesResult {
  templates: TemplateInfo[];
  total: number;
}

/**
 * A block within a template, with its children.
 */
export interface TemplateBlock {
  /** Block text */
  content: string;
  uuid: string;
  children: TemplateBlock[];
}

/**
 * Detailed template information.
 */
export interface Template {
  name: string;
  uuid: string;
  /** Tags this template is automatically applied to */
  appliedTo: string[];
  /** Body blocks of the template */
  blocks: TemplateBlock[];
  /** Placeholder names found in the body, e.g. `{{name}}` */
  variables: string[];
}

/**
 * Options for creating a page from a template.
 */
export interface CreatePageFromTemplateOptions {
  /** Name of the page to create */
  pageName: string;
  /** Name of the template to use */
  template: string;
  /** Values substituted for `{{placeholder}}` occurrences */
  variables?: Record<string, string> | undefined;
}

/**
 * Result of create_page_from_template.
 */
export interface CreatePageFromTemplateResult {
  page: Page;
  templateName: string;
  blocksCreated: number;
  /** Placeholders that were substituted */
  filledVariables: string[];
  /** Placeholders left in the output because no value was supplied */
  unfilledVariables: string[];
}

/**
 * Options for creating blocks from a template.
 */
export interface CreateBlocksFromTemplateOptions {
  /** Name of the page to add blocks to */
  pageName: string;
  /** Name of the template to use */
  template: string;
  /** Where to insert the blocks (default: append) */
  insertPosition?: "append" | "prepend" | "under-heading" | undefined;
  /** Heading to insert under (required when insertPosition is "under-heading") */
  heading?: string | undefined;
  /** Values substituted for `{{placeholder}}` occurrences */
  variables?: Record<string, string> | undefined;
}

/**
 * Result of create_blocks_from_template.
 */
export interface CreateBlocksFromTemplateResult {
  pageName: string;
  templateName: string;
  blocksCreated: number;
  filledVariables: string[];
  unfilledVariables: string[];
  /** UUIDs of the root blocks created */
  rootBlockUuids: string[];
}
