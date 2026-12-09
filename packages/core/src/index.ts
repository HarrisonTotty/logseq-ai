// Client
export { LogseqClient, stripSearchHighlights } from "./logseq-client.js";
export { DEFAULT_MIN_REQUEST_INTERVAL_MS } from "./request-gate.js";

// Operations
export {
  LogseqOperations,
  formatJournalTitle,
  isoToEpochMs,
  epochMsToIso,
  journalDayToIso,
  isoToJournalDay,
  escapeQueryString,
  MOVE_BLOCK_POSITIONS,
} from "./operations/index.js";

// DB graph vocabulary
export {
  TASK_STATUSES,
  TASK_PRIORITIES,
  OPEN_TASK_STATUSES,
  CLOSED_TASK_STATUSES,
  STATUS_IDENTS,
  PRIORITY_IDENTS,
  IDENT_TO_STATUS,
  IDENT_TO_PRIORITY,
  TASK_CLASS_IDENT,
  TASK_CLASS_UUID,
  TEMPLATE_CLASS_IDENT,
  STATUS_PROPERTY_IDENT,
  PRIORITY_PROPERTY_IDENT,
  DEADLINE_PROPERTY_IDENT,
  SCHEDULED_PROPERTY_IDENT,
  normalizeStatus,
  normalizePriority,
  IdentResolver,
} from "./db-idents.js";

// Errors
export {
  LogseqError,
  LogseqApiError,
  LogseqConnectionError,
  LogseqIndeterminateWriteError,
  LogseqNotFoundError,
  LogseqValidationError,
  isLogseqError,
  isIndeterminateWriteError,
  formatError,
} from "./errors.js";

// Types
export type {
  Block,
  Page,
  PageData,
  RenderedProperty,
  RenderedPage,
  SearchResult,
  LogseqClientConfig,
  CreateBlockOptions,
  UpdateBlockOptions,
  ApiResponse,
  ApiErrorDetails,
  QueryResult,
  // Task types
  Task,
  TaskStatus,
  TaskPriority,
  GetTasksOptions,
  CreateTaskOptions,
  SetTaskDeadlineOptions,
  SetTaskScheduledOptions,
  SearchTasksOptions,
  TaskStats,
  GetTasksDueSoonOptions,
  MarkTasksResult,
  // Journal types
  JournalPage,
  GetRecentJournalsOptions,
  BlockBacklinks,
  PageLinks,
  // Bulk block creation
  BlockNode,
  CreateBlocksOptions,
  CreateBlocksResult,
  // Page creation
  CreatePageOptions,
  CreatePageResult,
  // Batch page retrieval
  GetPagesResult,
  GetPagesResultItem,
  // Graph analysis
  GraphStats,
  MissingPage,
  FindMissingPagesResult,
  FindPagesByPropertiesOptions,
  FindPagesByPropertiesResult,
  PageWithProperties,
  FindOrphanPagesOptions,
  FindOrphanPagesResult,
  OrphanPage,
  UpdatePagePropertiesOptions,
  UpdatePagePropertiesResult,
  PageWithContext,
  BacklinkReference,
  DeletedPage,
  NestedPage,
  PurgedPage,
  PageKind,
  RenamedPage,
  FindBlocksOptions,
  FindBlocksResult,
  FoundBlock,
  // Moving blocks
  MoveBlockPosition,
  MoveBlockOptions,
  MoveBlockResult,
  // Template types
  TemplateInfo,
  ListTemplatesResult,
  TemplateBlock,
  Template,
  CreatePageFromTemplateOptions,
  CreatePageFromTemplateResult,
  CreateBlocksFromTemplateOptions,
  CreateBlocksFromTemplateResult,
} from "./types.js";
