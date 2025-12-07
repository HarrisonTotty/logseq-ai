/**
 * Logseq block representation
 */
export interface Block {
  id: number;
  uuid: string;
  content: string;
  left: { id: number };
  parent: { id: number };
  page: { id: number };
  children?: Block[];
  properties?: Record<string, unknown>;
}

/**
 * Logseq page representation
 */
export interface Page {
  id: number;
  uuid: string;
  name: string;
  originalName: string;
  file?: { id: number };
  journal?: boolean;
  journalDay?: number;
  properties?: Record<string, unknown>;
}

/**
 * Search result item
 */
export interface SearchResult {
  page: string;
  block?: {
    uuid: string;
    content: string;
  };
}

/**
 * Configuration for LogseqClient
 */
export interface LogseqClientConfig {
  /** API base URL (default: http://localhost:12315) */
  baseUrl?: string;
  /** Authorization token */
  token?: string;
}

/**
 * Options for creating a block
 */
export interface CreateBlockOptions {
  /** Parent block UUID (if creating nested block) */
  parentBlockUuid?: string;
  /** Page name (if creating top-level block) */
  pageName?: string;
  /** Block content */
  content: string;
  /** Block properties */
  properties?: Record<string, unknown>;
  /** Insert before sibling (default: append) */
  before?: boolean;
  /** Sibling block UUID for positioning */
  sibling?: string;
}

/**
 * Options for updating a block
 */
export interface UpdateBlockOptions {
  /** Block UUID */
  uuid: string;
  /** New content */
  content?: string;
  /** Properties to update */
  properties?: Record<string, unknown>;
}

/**
 * Detailed error information for debugging
 */
export interface ApiErrorDetails {
  /** Error type: api, connection, validation, or unknown */
  type: "api" | "connection" | "validation" | "unknown";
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
}

/**
 * Logseq API response wrapper
 */
export interface ApiResponse<T> {
  success: boolean;
  data?: T;
  error?: string;
  /** Detailed error information for debugging */
  errorDetails?: ApiErrorDetails;
}

/**
 * Datalog query result
 */
export type QueryResult = unknown[][];

// =============================================================================
// Task Management Types
// =============================================================================

/**
 * Task marker states in Logseq
 */
export type TaskMarker = "TODO" | "DOING" | "DONE" | "CANCELED";

/**
 * Task priority levels (A is highest, C is lowest)
 */
export type TaskPriority = "A" | "B" | "C";

/**
 * A Logseq task (block with a marker)
 */
export interface Task {
  /** Block UUID */
  uuid: string;
  /** Full block content including marker and priority */
  content: string;
  /** Task marker (TODO, DOING, etc.) */
  marker: TaskMarker;
  /** Task priority if set */
  priority?: TaskPriority;
  /** Task description (content without marker/priority) */
  description: string;
  /** Deadline date in ISO format */
  deadline?: string;
  /** Scheduled date in ISO format */
  scheduled?: string;
  /** Name of the page containing this task */
  pageName: string;
}

/**
 * Options for retrieving tasks
 */
export interface GetTasksOptions {
  /** Filter to a specific page (if omitted, searches all pages) */
  pageName?: string;
  /** Filter by marker types (default: ["TODO", "DOING"]) */
  markers?: TaskMarker[];
}

/**
 * Options for creating a new task
 */
export interface CreateTaskOptions {
  /** Page to create the task on */
  pageName: string;
  /** Task description (without TODO prefix) */
  content: string;
  /** Optional priority */
  priority?: TaskPriority;
  /** Optional deadline in ISO format (YYYY-MM-DD) */
  deadline?: string;
  /** Optional scheduled date in ISO format (YYYY-MM-DD) */
  scheduled?: string;
}

/**
 * Options for setting a task's deadline
 */
export interface SetTaskDeadlineOptions {
  /** Block UUID of the task */
  uuid: string;
  /** Deadline date in ISO format (YYYY-MM-DD), or null to remove */
  date: string | null;
}

/**
 * Options for setting a task's scheduled date
 */
export interface SetTaskScheduledOptions {
  /** Block UUID of the task */
  uuid: string;
  /** Scheduled date in ISO format (YYYY-MM-DD), or null to remove */
  date: string | null;
}

// =============================================================================
// Search & Discovery Types
// =============================================================================

/**
 * Options for searching tasks by keyword
 */
export interface SearchTasksOptions {
  /** Search query string */
  query: string;
  /** Filter by task markers */
  markers?: TaskMarker[];
  /** Filter to a specific page */
  pageName?: string;
}

/**
 * Links to and from a page
 */
export interface PageLinks {
  /** Name of the page */
  pageName: string;
  /** Pages that link TO this page */
  backlinks: string[];
  /** Pages this page links TO */
  forwardLinks: string[];
}

// =============================================================================
// Task Analytics Types
// =============================================================================

/**
 * Aggregated task statistics
 */
export interface TaskStats {
  /** Total number of tasks */
  total: number;
  /** Count by marker (TODO, DOING, DONE, CANCELED) */
  byMarker: Record<TaskMarker, number>;
  /** Count by priority (A, B, C, none) */
  byPriority: Record<TaskPriority | "none", number>;
  /** Number of tasks with a deadline set */
  withDeadline: number;
  /** Number of tasks past their deadline */
  overdue: number;
}

/**
 * Options for getting tasks due soon
 */
export interface GetTasksDueSoonOptions {
  /** Number of days to look ahead (default: 7) */
  days?: number;
  /** Filter by task markers (default: TODO, DOING) */
  markers?: TaskMarker[];
}

/**
 * Result of marking multiple tasks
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
 * A journal page with its date and content
 */
export interface JournalPage {
  /** The page object */
  page: Page;
  /** ISO date string (YYYY-MM-DD) */
  date: string;
  /** Plain text content of the journal */
  content: string;
}

/**
 * Options for getting recent journal entries
 */
export interface GetRecentJournalsOptions {
  /** Number of days to retrieve (default: 7) */
  days?: number;
  /** Include page content (default: false) */
  includeContent?: boolean;
}

/**
 * Backlinks to a specific block
 */
export interface BlockBacklinks {
  /** UUID of the target block */
  uuid: string;
  /** Blocks that reference the target */
  backlinks: Array<{
    /** UUID of the referencing block */
    uuid: string;
    /** Content of the referencing block */
    content: string;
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
 * Each node represents a single block. The `content` should be one logical unit
 * (one heading, one paragraph, one list item) - do NOT include multiple headings
 * or markdown lists within a single block's content.
 *
 * @example
 * ```typescript
 * const blocks: BlockNode[] = [
 *   {
 *     content: "## Section Title",
 *     children: [
 *       { content: "First point" },
 *       { content: "Second point" },
 *     ]
 *   }
 * ];
 * ```
 */
export interface BlockNode {
  /** Content for this block (should be one logical unit) */
  content: string;
  /** Child blocks nested under this block */
  children?: BlockNode[];
}

/**
 * Result of bulk block creation
 */
export interface CreateBlocksResult {
  /** Total number of blocks created */
  created: number;
  /** Information about the top-level blocks created */
  rootBlocks: Array<{
    /** UUID of the created block */
    uuid: string;
    /** Content of the block (truncated if long) */
    content: string;
  }>;
}

/**
 * Result for a single page in batch get operation
 */
export interface GetPagesResultItem {
  /** Name of the page */
  name: string;
  /** Whether the page exists */
  exists: boolean;
  /** Page content as plain text (if exists) */
  content?: string | undefined;
  /** Parsed properties from first block (if exists) */
  properties?: Record<string, unknown> | undefined;
}

/**
 * Result of batch page retrieval
 */
export interface GetPagesResult {
  /** Array of page results */
  pages: GetPagesResultItem[];
  /** Number of pages that exist */
  found: number;
  /** Number of pages that don't exist */
  missing: number;
}

/**
 * A missing page (referenced but doesn't exist)
 */
export interface MissingPage {
  /** Name of the missing page */
  name: string;
  /** Number of times this page is referenced */
  referenceCount: number;
  /** Names of pages that reference this missing page */
  referencedBy: string[];
}

/**
 * Result of find_missing_pages operation
 */
export interface FindMissingPagesResult {
  /** Array of missing pages sorted by reference count */
  missingPages: MissingPage[];
  /** Total count of missing pages */
  total: number;
}

/**
 * Options for finding pages by properties
 */
export interface FindPagesByPropertiesOptions {
  /** Properties to match (key-value pairs) */
  properties?: Record<string, string> | undefined;
  /** Properties that must be missing from the page */
  missingProperties?: string[] | undefined;
  /** Maximum number of results to return */
  limit?: number | undefined;
}

/**
 * A page with its properties
 */
export interface PageWithProperties {
  /** Name of the page */
  name: string;
  /** Properties found on the page */
  properties: Record<string, string>;
}

/**
 * Result of find_pages_by_properties operation
 */
export interface FindPagesByPropertiesResult {
  /** Array of matching pages */
  pages: PageWithProperties[];
  /** Total count of matching pages */
  total: number;
}

/**
 * An orphan page (no incoming links)
 */
export interface OrphanPage {
  /** Name of the orphan page */
  name: string;
  /** Type property if present */
  type?: string | undefined;
  /** Whether this is a journal page */
  isJournal: boolean;
}

/**
 * Options for finding orphan pages
 */
export interface FindOrphanPagesOptions {
  /** Filter by type property */
  type?: string | undefined;
  /** Include journal pages (default: false) */
  includeJournals?: boolean | undefined;
  /** Maximum number of results to return */
  limit?: number | undefined;
}

/**
 * Result of find_orphan_pages operation
 */
export interface FindOrphanPagesResult {
  /** Array of orphan pages */
  orphanPages: OrphanPage[];
  /** Total count of orphan pages */
  total: number;
}

/**
 * Options for updating page properties
 */
export interface UpdatePagePropertiesOptions {
  /** Name of the page to update */
  pageName: string;
  /** Properties to set or update */
  properties: Record<string, string>;
  /** If true, merge with existing properties; if false, replace all (default: true) */
  merge?: boolean | undefined;
}

/**
 * Result of update_page_properties operation
 */
export interface UpdatePagePropertiesResult {
  /** Name of the updated page */
  pageName: string;
  /** Properties after update */
  properties: Record<string, string>;
  /** Number of properties changed */
  changed: number;
}

/**
 * A backlink reference to a page
 */
export interface BacklinkReference {
  /** Name of the page containing the reference */
  pageName: string;
  /** Content of the block containing the reference */
  blockContent: string;
  /** UUID of the referencing block */
  blockUuid: string;
}

/**
 * Result of get_page_with_context operation
 */
export interface PageWithContext {
  /** The page data */
  page: {
    name: string;
    content: string;
    properties: Record<string, string>;
  };
  /** Pages that link TO this page (backlinks) */
  backlinks: BacklinkReference[];
  /** Pages that this page links TO (forward links) */
  forwardLinks: string[];
}

/**
 * Graph statistics result
 */
export interface GraphStats {
  /** Total number of pages in the graph */
  totalPages: number;
  /** Count of pages by type property (e.g., "#person", "#Team") */
  pagesByType: Record<string, number>;
  /** Number of pages with no incoming links */
  orphanPages: number;
  /** Number of referenced pages that don't exist */
  missingPages: number;
  /** Number of journal pages */
  journalPages: number;
}

/**
 * Options for creating a page with optional blocks
 */
export interface CreatePageOptions {
  /** Name of the page to create */
  pageName: string;
  /** Initial content for the first block (typically properties) */
  content?: string | undefined;
  /** Page properties */
  properties?: Record<string, unknown> | undefined;
  /** Optional blocks to add after the initial content */
  blocks?: BlockNode[] | undefined;
}

/**
 * Result of page creation with blocks
 */
export interface CreatePageResult {
  /** The created page */
  page: Page;
  /** Number of blocks created (including initial content block) */
  blocksCreated: number;
  /** Root block UUIDs if blocks were provided */
  rootBlocks?: Array<{
    uuid: string;
    content: string;
  }>;
}

// ============================================================================
// Template Types
// ============================================================================

/**
 * Information about a template in the graph
 */
export interface TemplateInfo {
  /** Template name (from template:: property) */
  name: string;
  /** UUID of the template block */
  uuid: string;
  /** Whether the template contains Full House expressions */
  hasFullHouseFeatures: boolean;
  /** List of properties defined in the template (empty values) */
  properties: string[];
}

/**
 * Result of list_templates operation
 */
export interface ListTemplatesResult {
  /** List of templates found */
  templates: TemplateInfo[];
  /** Total count */
  total: number;
}

/**
 * A block in a template with its children
 */
export interface TemplateBlock {
  /** Block content */
  content: string;
  /** Block UUID */
  uuid: string;
  /** Child blocks */
  children: TemplateBlock[];
}

/**
 * Detailed template information
 */
export interface Template {
  /** Template name */
  name: string;
  /** UUID of the template block */
  uuid: string;
  /** Whether the template contains Full House expressions */
  hasFullHouseFeatures: boolean;
  /** Full House expressions found (e.g., "c.page.name", "date.now") */
  fullHouseExpressions: string[];
  /** Properties that can be filled (empty property values) */
  fillableProperties: string[];
  /** Child blocks of the template */
  blocks: TemplateBlock[];
}

/**
 * Options for creating a page from a template
 */
export interface CreatePageFromTemplateOptions {
  /** Name of the page to create */
  pageName: string;
  /** Name of the template to use */
  template: string;
  /** Optional variable values to fill empty properties */
  variables?: Record<string, string> | undefined;
}

/**
 * Result of create_page_from_template operation
 */
export interface CreatePageFromTemplateResult {
  /** The created page */
  page: Page;
  /** Template that was used */
  templateName: string;
  /** Number of blocks created */
  blocksCreated: number;
  /** Properties that were filled with variables */
  filledProperties: string[];
  /** Whether the template has Full House expressions that need rendering */
  hasUnprocessedExpressions: boolean;
}

/**
 * Options for creating blocks from a template
 */
export interface CreateBlocksFromTemplateOptions {
  /** Name of the page to add blocks to */
  pageName: string;
  /** Name of the template to use */
  template: string;
  /** Where to insert the blocks */
  insertPosition?: "append" | "prepend" | "under-heading" | undefined;
  /** Heading to insert under (required if insertPosition is "under-heading") */
  heading?: string | undefined;
  /** Optional variable values to fill empty properties */
  variables?: Record<string, string> | undefined;
}

/**
 * Result of create_blocks_from_template operation
 */
export interface CreateBlocksFromTemplateResult {
  /** Name of the page blocks were added to */
  pageName: string;
  /** Template that was used */
  templateName: string;
  /** Number of blocks created */
  blocksCreated: number;
  /** Properties that were filled with variables */
  filledProperties: string[];
  /** Whether the template has Full House expressions that need rendering */
  hasUnprocessedExpressions: boolean;
  /** UUIDs of root blocks created */
  rootBlockUuids: string[];
}
