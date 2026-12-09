/**
 * Logseq operations for DB graphs (Logseq 2.x).
 *
 * Grouped into:
 * - Base operations (pages, blocks, search, query, graph analysis)
 * - Task management (getTasks, createTask, markTask, ...)
 * - Journals (getToday, appendToToday, getRecentJournals)
 * - Link discovery (findRelatedPages, getBlockBacklinks)
 * - Templates (listTemplates, createPageFromTemplate, ...)
 * - Moving blocks (moveBlock)
 * - Schema (listTags, createTag, listProperties, createProperty, deleteProperty, ...)
 * - Tagging pages and blocks (addTags, removeTags)
 *
 * @module
 */

import { LogseqClient } from "../logseq-client.js";
import type {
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
  JournalPage,
  GetRecentJournalsOptions,
  BlockBacklinks,
  PageLinks,
  Block,
  ListTemplatesResult,
  Template,
  CreatePageFromTemplateOptions,
  CreatePageFromTemplateResult,
  CreateBlocksFromTemplateOptions,
  CreateBlocksFromTemplateResult,
  MoveBlockOptions,
  MoveBlockResult,
  TagInfo,
  PropertyInfo,
  ListSchemaOptions,
  CreateTagOptions,
  UpdateTagOptions,
  CreateSchemaPropertyOptions,
  UpdateSchemaPropertyOptions,
  UpdateSchemaPropertyResult,
  DeleteSchemaPropertyOptions,
  DeleteSchemaPropertyResult,
  NodeTagsOptions,
  NodeTagsResult,
} from "../types.js";

import { LogseqOperations as BaseOperations } from "./base.js";

import {
  getTasks as _getTasks,
  createTask as _createTask,
  markTask as _markTask,
  markTasks as _markTasks,
  setTaskPriority as _setTaskPriority,
  setTaskDeadline as _setTaskDeadline,
  setTaskScheduled as _setTaskScheduled,
  searchTasks as _searchTasks,
  getOverdueTasks as _getOverdueTasks,
  getTasksDueSoon as _getTasksDueSoon,
  getTaskStats as _getTaskStats,
} from "./tasks.js";

import {
  getToday as _getToday,
  getJournalByDate as _getJournalByDate,
  appendToToday as _appendToToday,
  getRecentJournals as _getRecentJournals,
  findRelatedPages as _findRelatedPages,
  getBlockBacklinks as _getBlockBacklinks,
} from "./journals.js";

import {
  listTemplates as _listTemplates,
  getTemplate as _getTemplate,
  createPageFromTemplate as _createPageFromTemplate,
  createBlocksFromTemplate as _createBlocksFromTemplate,
} from "./templates.js";

import { moveBlock as _moveBlock } from "./move.js";

export { MOVE_BLOCK_POSITIONS } from "./move.js";

import {
  listTags as _listTags,
  listProperties as _listProperties,
  createTag as _createTag,
  updateTag as _updateTag,
  createProperty as _createProperty,
  updateProperty as _updateProperty,
  deleteProperty as _deleteProperty,
} from "./schema.js";

import { addTags as _addTags, removeTags as _removeTags } from "./node-tags.js";

export {
  formatJournalTitle,
  isoToEpochMs,
  epochMsToIso,
  journalDayToIso,
  isoToJournalDay,
  escapeQueryString,
} from "./helpers.js";

/**
 * High-level operations against a Logseq 2.x DB graph.
 *
 * @example
 * ```typescript
 * import { LogseqClient, LogseqOperations } from "@logseq-ai/core";
 *
 * const client = new LogseqClient();
 * const ops = new LogseqOperations(client);
 *
 * const results = await ops.search("meeting");
 * const tasks = await ops.getTasks({ statuses: ["Doing"] });
 * await ops.appendToToday("Meeting notes");
 * ```
 */
export class LogseqOperations extends BaseOperations {
  constructor(client: LogseqClient, options?: { readBackGraceMs?: number }) {
    super(client, options);
  }

  // ===========================================================================
  // Moving blocks
  // ===========================================================================

  /**
   * Moves a block, with its children, before or after another block, under
   * it as its first or last child, or to the end of a page's top level.
   *
   * @returns Where the block ended up, read back from the graph
   */
  async moveBlock(options: MoveBlockOptions): Promise<MoveBlockResult> {
    return _moveBlock(this, options);
  }

  // ===========================================================================
  // Tasks
  // ===========================================================================

  /**
   * Retrieves tasks.
   *
   * @param options.statuses - Statuses to include (default: Backlog, Todo, Doing, In Review)
   */
  async getTasks(options: GetTasksOptions = {}): Promise<Task[]> {
    return _getTasks(this, options);
  }

  /**
   * Creates a task: a block tagged with the Task class.
   */
  async createTask(options: CreateTaskOptions): Promise<Task> {
    return _createTask(this, options);
  }

  /**
   * Changes a task's status.
   *
   * @param status - One of Backlog, Todo, Doing, In Review, Done, Canceled
   */
  async markTask(uuid: string, status: TaskStatus): Promise<void> {
    return _markTask(this, uuid, status);
  }

  /**
   * Changes the status of several tasks.
   */
  async markTasks(uuids: string[], status: TaskStatus): Promise<MarkTasksResult> {
    return _markTasks(this, uuids, status);
  }

  /**
   * Sets or clears a task's priority.
   *
   * @param priority - Low, Medium, High, Urgent, or null to clear
   */
  async setTaskPriority(uuid: string, priority: TaskPriority | null): Promise<void> {
    return _setTaskPriority(this, uuid, priority);
  }

  /**
   * Sets or clears a task's deadline.
   */
  async setTaskDeadline(options: SetTaskDeadlineOptions): Promise<void> {
    return _setTaskDeadline(this, options);
  }

  /**
   * Sets or clears a task's scheduled date.
   */
  async setTaskScheduled(options: SetTaskScheduledOptions): Promise<void> {
    return _setTaskScheduled(this, options);
  }

  /**
   * Searches tasks by substring.
   */
  async searchTasks(options: SearchTasksOptions): Promise<Task[]> {
    return _searchTasks(this, options);
  }

  /**
   * Gets open tasks past their deadline.
   */
  async getOverdueTasks(): Promise<Task[]> {
    return _getOverdueTasks(this);
  }

  /**
   * Gets tasks due within the next N days.
   */
  async getTasksDueSoon(options?: GetTasksDueSoonOptions): Promise<Task[]> {
    return _getTasksDueSoon(this, options);
  }

  /**
   * Aggregates task counts by status and priority.
   */
  async getTaskStats(pageName?: string): Promise<TaskStats> {
    return _getTaskStats(this, pageName);
  }

  // ===========================================================================
  // Journals
  // ===========================================================================

  /**
   * Gets today's journal page, creating it if needed.
   */
  async getToday(): Promise<JournalPage> {
    return _getToday(this);
  }

  /**
   * Gets a journal page by ISO date.
   *
   * @returns The journal, or null if Logseq hasn't created it
   */
  async getJournalByDate(isoDate: string): Promise<JournalPage | null> {
    return _getJournalByDate(this, isoDate);
  }

  /**
   * Appends a block to today's journal.
   */
  async appendToToday(content: string): Promise<Block> {
    return _appendToToday(this, content);
  }

  /**
   * Gets journals from the last N days, newest first.
   */
  async getRecentJournals(options?: GetRecentJournalsOptions): Promise<JournalPage[]> {
    return _getRecentJournals(this, options);
  }

  // ===========================================================================
  // Link discovery
  // ===========================================================================

  /**
   * Finds pages linking to and from a page.
   */
  async findRelatedPages(pageName: string): Promise<PageLinks> {
    return _findRelatedPages(this, pageName);
  }

  /**
   * Finds every block referencing a given block.
   */
  async getBlockBacklinks(uuid: string): Promise<BlockBacklinks> {
    return _getBlockBacklinks(this, uuid);
  }

  // ===========================================================================
  // Templates
  // ===========================================================================

  /**
   * Lists the graph's templates.
   */
  async listTemplates(): Promise<ListTemplatesResult> {
    return _listTemplates(this);
  }

  /**
   * Gets one template with its body and placeholders.
   */
  async getTemplate(templateName: string): Promise<Template | null> {
    return _getTemplate(this, templateName);
  }

  /**
   * Creates a page from a template.
   */
  async createPageFromTemplate(
    options: CreatePageFromTemplateOptions
  ): Promise<CreatePageFromTemplateResult> {
    return _createPageFromTemplate(this, options);
  }

  /**
   * Adds a template's blocks to an existing page.
   */
  async createBlocksFromTemplate(
    options: CreateBlocksFromTemplateOptions
  ): Promise<CreateBlocksFromTemplateResult> {
    return _createBlocksFromTemplate(this, options);
  }

  // ===========================================================================
  // Schema: tags and properties
  // ===========================================================================

  /**
   * Lists tags with their parents, attached properties, description and
   * tagged-node count. Built-in and plugin-namespace tags only on request.
   */
  async listTags(options?: ListSchemaOptions): Promise<TagInfo[]> {
    return _listTags(this, options);
  }

  /**
   * Lists properties with their type, cardinality, allowed tags, description
   * and usage count. Built-in and plugin-namespace ones only on request.
   */
  async listProperties(options?: ListSchemaOptions): Promise<PropertyInfo[]> {
    return _listProperties(this, options);
  }

  /**
   * Creates a user tag with optional parents, attached properties and
   * description.
   */
  async createTag(options: CreateTagOptions): Promise<TagInfo> {
    return _createTag(this, options);
  }

  /**
   * Adds or removes a tag's parents and attached properties, or changes its
   * description.
   */
  async updateTag(options: UpdateTagOptions): Promise<TagInfo> {
    return _updateTag(this, options);
  }

  /**
   * Creates a user property with its type, cardinality, allowed tags and
   * description.
   */
  async createProperty(options: CreateSchemaPropertyOptions): Promise<PropertyInfo> {
    return _createProperty(this, options);
  }

  /**
   * Changes a property's description or allowed tags, or - while it has no
   * values - its type or cardinality.
   */
  async updateProperty(options: UpdateSchemaPropertyOptions): Promise<UpdateSchemaPropertyResult> {
    return _updateProperty(this, options);
  }

  /**
   * Deletes a user or plugin-namespace property after detaching it from its
   * tags. Refused while nodes hold values for it, unless `force` removes them
   * first.
   */
  async deleteProperty(options: DeleteSchemaPropertyOptions): Promise<DeleteSchemaPropertyResult> {
    return _deleteProperty(this, options);
  }

  // ===========================================================================
  // Tagging pages and blocks
  // ===========================================================================

  /**
   * Adds existing tags to a page (by title or uuid) or block (by uuid).
   * Unknown tags are refused, never created; the node's tags are read back.
   */
  async addTags(options: NodeTagsOptions): Promise<NodeTagsResult> {
    return _addTags(this, options);
  }

  /**
   * Removes tags from a page (by title or uuid) or block (by uuid). Tags the
   * node does not have are skipped; the node's tags are read back.
   */
  async removeTags(options: NodeTagsOptions): Promise<NodeTagsResult> {
    return _removeTags(this, options);
  }
}
