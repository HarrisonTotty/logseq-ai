// Client
export { LogseqClient, stripSearchHighlights } from "./logseq-client.js";

// Operations
export {
  LogseqOperations,
  formatJournalTitle,
  isoToEpochMs,
  epochMsToIso,
  journalDayToIso,
  isoToJournalDay,
  escapeQueryString,
} from "./operations/index.js";
export { propertyNamespace } from "./operations/properties.js";
export type { PropertyNamespace } from "./operations/properties.js";
export { tagNamespace } from "./operations/schema.js";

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
  PROPERTY_CLASS_IDENT,
  TAG_CLASS_IDENT,
  ROOT_TAG_IDENT,
  INTERNAL_TAG_IDENTS,
  STRUCTURAL_TAG_IDENTS,
  TAG_EXTENDS_PROPERTY_IDENT,
  TAG_PROPERTIES_PROPERTY_IDENT,
  PROPERTY_CLASSES_PROPERTY_IDENT,
  DESCRIPTION_PROPERTY_IDENT,
  EMPTY_PLACEHOLDER_IDENT,
  USER_PROPERTY_TYPES,
  MANY_CARDINALITY_PROPERTY_TYPES,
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
  PropertyValueInput,
  // Property schema
  PropertyType,
  PropertyCardinality,
  CreatePropertyOptions,
  PropertyRef,
  // Tag and property schema tools
  SchemaNamespace,
  SchemaEntityRef,
  TagInfo,
  PropertyInfo,
  ListSchemaOptions,
  CreateTagOptions,
  UpdateTagOptions,
  CreateSchemaPropertyOptions,
  AllowedTagsChange,
  UpdateSchemaPropertyOptions,
  UpdateSchemaPropertyResult,
  DeleteSchemaPropertyOptions,
  DeleteSchemaPropertyResult,
  NodeTagsOptions,
  NodeTagsResult,
  TaggedNode,
  PageWithContext,
  BacklinkReference,
  DeletedPage,
  FindBlocksOptions,
  FindBlocksResult,
  FoundBlock,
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
