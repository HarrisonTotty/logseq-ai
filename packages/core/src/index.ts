// Client
export { LogseqClient } from "./logseq-client.js";

// Operations
export {
  LogseqOperations,
  parseTaskContent,
  buildTaskContent,
  formatJournalName,
} from "./operations/index.js";

// Errors
export {
  LogseqError,
  LogseqApiError,
  LogseqConnectionError,
  LogseqNotFoundError,
  LogseqValidationError,
  isLogseqError,
  formatError,
} from "./errors.js";

// Types
export type {
  Block,
  Page,
  SearchResult,
  LogseqClientConfig,
  CreateBlockOptions,
  UpdateBlockOptions,
  ApiResponse,
  ApiErrorDetails,
  QueryResult,
  // Task types
  Task,
  TaskMarker,
  TaskPriority,
  GetTasksOptions,
  CreateTaskOptions,
  SetTaskDeadlineOptions,
  SetTaskScheduledOptions,
  // Search & Discovery types
  SearchTasksOptions,
  PageLinks,
  // Task Analytics types
  TaskStats,
  GetTasksDueSoonOptions,
  MarkTasksResult,
  // Journal types
  JournalPage,
  GetRecentJournalsOptions,
  BlockBacklinks,
  // Bulk block creation types
  BlockNode,
  CreateBlocksResult,
  // Page creation types
  CreatePageOptions,
  CreatePageResult,
  // Batch page retrieval types
  GetPagesResult,
  GetPagesResultItem,
  // Graph stats types
  GraphStats,
  // Missing pages types
  MissingPage,
  FindMissingPagesResult,
  // Find pages by properties types
  FindPagesByPropertiesOptions,
  FindPagesByPropertiesResult,
  PageWithProperties,
  // Orphan pages types
  FindOrphanPagesOptions,
  FindOrphanPagesResult,
  OrphanPage,
  // Update page properties types
  UpdatePagePropertiesOptions,
  UpdatePagePropertiesResult,
  // Page with context types
  PageWithContext,
  BacklinkReference,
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
