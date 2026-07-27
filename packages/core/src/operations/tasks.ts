/**
 * Task operations for Logseq DB graphs.
 *
 * @remarks
 * A task in a DB graph is a block tagged with the built-in Task class. Its
 * state lives in properties rather than in the block text:
 *
 * | Aspect    | File graph (1.x)        | DB graph (2.x)                        |
 * |-----------|-------------------------|---------------------------------------|
 * | Is a task | `TODO ` text prefix     | `:logseq.class/Task` tag              |
 * | Status    | `:block/marker`         | `:logseq.property/status` (ref)       |
 * | Priority  | `[#A]` text markup      | `:logseq.property/priority` (ref)     |
 * | Deadline  | `DEADLINE: <date>` text | `:logseq.property/deadline` (epoch ms)|
 *
 * Writing `"TODO buy milk"` into a DB graph does not create a task - it creates
 * an ordinary block whose text happens to start with "TODO".
 *
 * @module
 */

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
} from "../types.js";
import { LogseqNotFoundError } from "../errors.js";
import { LogseqOperations } from "./base.js";
import {
  TASK_CLASS_IDENT,
  TASK_CLASS_UUID,
  TASK_STATUSES,
  TASK_PRIORITIES,
  OPEN_TASK_STATUSES,
  CLOSED_TASK_STATUSES,
  STATUS_PROPERTY_IDENT,
  PRIORITY_PROPERTY_IDENT,
  DEADLINE_PROPERTY_IDENT,
  SCHEDULED_PROPERTY_IDENT,
  IDENT_TO_STATUS,
  IDENT_TO_PRIORITY,
} from "../db-idents.js";
import {
  escapeQueryString,
  isoToEpochMs,
  epochMsToIso,
  getTodayIso,
  addDaysIso,
  liveBlockOnLivePage,
} from "./helpers.js";

/**
 * Pull pattern covering everything a {@link Task} needs.
 * @internal
 */
const TASK_PULL = `[:block/uuid :block/title
                    {${STATUS_PROPERTY_IDENT} [:db/ident]}
                    {${PRIORITY_PROPERTY_IDENT} [:db/ident]}
                    ${DEADLINE_PROPERTY_IDENT}
                    ${SCHEDULED_PROPERTY_IDENT}]`;

/**
 * Converts a pulled block into a {@link Task}.
 * @internal
 */
function toTask(raw: Record<string, unknown>, pageName: string): Task {
  const statusIdent = (raw[STATUS_PROPERTY_IDENT] as { ident?: string } | undefined)?.ident;
  const priorityIdent = (raw[PRIORITY_PROPERTY_IDENT] as { ident?: string } | undefined)?.ident;

  const task: Task = {
    uuid: String(raw["uuid"] ?? ""),
    title: String(raw["title"] ?? ""),
    pageName,
  };

  const status = statusIdent ? IDENT_TO_STATUS[statusIdent] : undefined;
  if (status) task.status = status;

  const priority = priorityIdent ? IDENT_TO_PRIORITY[priorityIdent] : undefined;
  if (priority) task.priority = priority;

  const deadline = epochMsToIso(raw[DEADLINE_PROPERTY_IDENT] as number | undefined);
  if (deadline) task.deadline = deadline;

  const scheduled = epochMsToIso(raw[SCHEDULED_PROPERTY_IDENT] as number | undefined);
  if (scheduled) task.scheduled = scheduled;

  return task;
}

/**
 * Fetches tasks, optionally limited to one page.
 * @internal
 */
async function queryTasks(ops: LogseqOperations, pageName?: string): Promise<Task[]> {
  const pageClause = pageName ? `[(= ?page-title "${escapeQueryString(pageName)}")]` : "";

  const rows = await ops.query(`
    [:find (pull ?b ${TASK_PULL}) ?page-title
     :where
     [?b :block/tags ?task-class]
     [?task-class :db/ident ${TASK_CLASS_IDENT}]
     [?b :block/page ?p]
     [?p :block/title ?page-title]
     ${liveBlockOnLivePage("?b", "?p")}
     ${pageClause}]
  `);

  return rows.map((row) => toTask(row[0] as Record<string, unknown>, String(row[1])));
}

/**
 * Retrieves tasks from the graph.
 *
 * @param options.pageName - Limit to one page
 * @param options.statuses - Statuses to include (default: the open statuses)
 *
 * @remarks
 * Status filtering happens client-side so that tasks carrying no status yet are
 * still reported when the default open filter is used.
 */
export async function getTasks(
  ops: LogseqOperations,
  options: GetTasksOptions = {}
): Promise<Task[]> {
  const statuses = options.statuses ?? OPEN_TASK_STATUSES;
  const wanted = new Set<TaskStatus>(statuses);

  const tasks = await queryTasks(ops, options.pageName);

  return tasks.filter((task) => {
    // A Task-tagged block with no status set is treated as open.
    if (!task.status) return statuses === OPEN_TASK_STATUSES;
    return wanted.has(task.status);
  });
}

/**
 * Creates a task.
 *
 * @remarks
 * Creates a block, tags it with the Task class, then sets status, priority and
 * dates as properties. The text is stored verbatim - do not prefix it with
 * "TODO".
 *
 * @example
 * ```typescript
 * await ops.createTask({
 *   pageName: "Project X",
 *   content: "Write the migration guide",
 *   status: "Doing",
 *   priority: "High",
 *   deadline: "2026-08-15",
 * });
 * ```
 */
export async function createTask(ops: LogseqOperations, options: CreateTaskOptions): Promise<Task> {
  const status = options.status ?? "Todo";

  const block = await ops.createBlock({
    pageName: options.pageName,
    content: options.content,
    tags: [TASK_CLASS_UUID],
  });

  await setStatus(ops, block.uuid, status);

  if (options.priority) {
    await setTaskPriority(ops, block.uuid, options.priority);
  }
  if (options.deadline) {
    await setTaskDeadline(ops, { uuid: block.uuid, date: options.deadline });
  }
  if (options.scheduled) {
    await setTaskScheduled(ops, { uuid: block.uuid, date: options.scheduled });
  }

  const task: Task = {
    uuid: block.uuid,
    title: options.content,
    status,
    pageName: options.pageName,
  };

  if (options.priority) task.priority = options.priority;
  if (options.deadline) task.deadline = options.deadline;
  if (options.scheduled) task.scheduled = options.scheduled;

  return task;
}

/**
 * Writes a task's status property.
 * @internal
 */
async function setStatus(ops: LogseqOperations, uuid: string, status: TaskStatus): Promise<void> {
  // Status is a ref-valued closed-value property: it must be written with the
  // numeric entity id of the target value. An ident or uuid silently no-ops.
  const statusId = await ops.resolveStatusId(status);
  await ops.setBlockProperty(uuid, STATUS_PROPERTY_IDENT, statusId);
}

/**
 * Changes a task's status.
 *
 * @throws {LogseqNotFoundError} If the block doesn't exist
 */
export async function markTask(
  ops: LogseqOperations,
  uuid: string,
  status: TaskStatus
): Promise<void> {
  const block = await ops.getBlock(uuid);
  if (!block) {
    throw new LogseqNotFoundError("task", uuid);
  }

  // Tolerate a plain block: tagging it makes it a task, which is what the
  // caller clearly wants when setting a status.
  await ops.addTag(uuid, TASK_CLASS_UUID);
  await setStatus(ops, uuid, status);
}

/**
 * Changes the status of several tasks.
 *
 * @returns Which uuids succeeded and which failed
 *
 * @remarks
 * Processed sequentially; a failure is recorded and the rest continue.
 */
export async function markTasks(
  ops: LogseqOperations,
  uuids: string[],
  status: TaskStatus
): Promise<MarkTasksResult> {
  const result: MarkTasksResult = { success: [], failed: [] };

  for (const uuid of uuids) {
    try {
      await markTask(ops, uuid, status);
      result.success.push(uuid);
    } catch (error) {
      result.failed.push({
        uuid,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  return result;
}

/**
 * Sets or clears a task's priority.
 *
 * @param priority - New priority, or null to remove it
 * @throws {LogseqNotFoundError} If the block doesn't exist
 */
export async function setTaskPriority(
  ops: LogseqOperations,
  uuid: string,
  priority: TaskPriority | null
): Promise<void> {
  const block = await ops.getBlock(uuid);
  if (!block) {
    throw new LogseqNotFoundError("task", uuid);
  }

  if (priority === null) {
    await ops.removeBlockProperty(uuid, PRIORITY_PROPERTY_IDENT);
    return;
  }

  const priorityId = await ops.resolvePriorityId(priority);
  await ops.setBlockProperty(uuid, PRIORITY_PROPERTY_IDENT, priorityId);
}

/**
 * Sets or clears a task's deadline.
 *
 * @throws {LogseqNotFoundError} If the block doesn't exist
 */
export async function setTaskDeadline(
  ops: LogseqOperations,
  options: SetTaskDeadlineOptions
): Promise<void> {
  await setDateProperty(ops, options.uuid, DEADLINE_PROPERTY_IDENT, options.date);
}

/**
 * Sets or clears a task's scheduled date.
 *
 * @throws {LogseqNotFoundError} If the block doesn't exist
 */
export async function setTaskScheduled(
  ops: LogseqOperations,
  options: SetTaskScheduledOptions
): Promise<void> {
  await setDateProperty(ops, options.uuid, SCHEDULED_PROPERTY_IDENT, options.date);
}

/**
 * Writes a datetime property from an ISO date, or removes it.
 * @internal
 */
async function setDateProperty(
  ops: LogseqOperations,
  uuid: string,
  ident: string,
  date: string | null
): Promise<void> {
  const block = await ops.getBlock(uuid);
  if (!block) {
    throw new LogseqNotFoundError("task", uuid);
  }

  if (date === null) {
    await ops.removeBlockProperty(uuid, ident);
    return;
  }

  await ops.setBlockProperty(uuid, ident, isoToEpochMs(date));
}

/**
 * Searches tasks by substring.
 *
 * @param options.query - Text to look for in the task title
 * @param options.statuses - Statuses to include (default: all)
 * @param options.pageName - Limit to one page
 */
export async function searchTasks(
  ops: LogseqOperations,
  options: SearchTasksOptions
): Promise<Task[]> {
  const statuses = options.statuses ?? [...TASK_STATUSES];
  const wanted = new Set<TaskStatus>(statuses);
  const needle = options.query.toLowerCase();

  const tasks = await queryTasks(ops, options.pageName);

  return tasks.filter((task) => {
    if (!task.title.toLowerCase().includes(needle)) return false;
    if (!task.status) return true;
    return wanted.has(task.status);
  });
}

/**
 * Gets open tasks whose deadline has passed.
 *
 * @remarks
 * Done and Canceled tasks are never overdue.
 */
export async function getOverdueTasks(ops: LogseqOperations): Promise<Task[]> {
  const today = getTodayIso();
  const tasks = await getTasks(ops, { statuses: [...OPEN_TASK_STATUSES] });

  return tasks
    .filter((task) => task.deadline && task.deadline < today)
    .sort((a, b) => (a.deadline ?? "").localeCompare(b.deadline ?? ""));
}

/**
 * Gets tasks whose deadline falls within the next N days.
 *
 * @param options.days - Days to look ahead (default: 7)
 * @param options.statuses - Statuses to include (default: the open statuses)
 */
export async function getTasksDueSoon(
  ops: LogseqOperations,
  options?: GetTasksDueSoonOptions
): Promise<Task[]> {
  const days = options?.days ?? 7;
  const statuses = options?.statuses ?? [...OPEN_TASK_STATUSES];

  const today = getTodayIso();
  const endDate = addDaysIso(today, days);

  const tasks = await getTasks(ops, { statuses });

  return tasks
    .filter((task) => task.deadline && task.deadline >= today && task.deadline <= endDate)
    .sort((a, b) => (a.deadline ?? "").localeCompare(b.deadline ?? ""));
}

/**
 * Aggregates task counts by status and priority.
 *
 * @param pageName - Limit stats to one page
 */
export async function getTaskStats(ops: LogseqOperations, pageName?: string): Promise<TaskStats> {
  const tasks = await queryTasks(ops, pageName);
  const today = getTodayIso();

  const byStatus = Object.fromEntries(TASK_STATUSES.map((s) => [s, 0])) as Record<
    TaskStatus,
    number
  >;
  const byPriority = Object.fromEntries([...TASK_PRIORITIES, "none"].map((p) => [p, 0])) as Record<
    TaskPriority | "none",
    number
  >;

  const stats: TaskStats = {
    total: tasks.length,
    byStatus,
    byPriority,
    withDeadline: 0,
    overdue: 0,
  };

  const closed = new Set<TaskStatus>(CLOSED_TASK_STATUSES);

  for (const task of tasks) {
    if (task.status) stats.byStatus[task.status]++;
    stats.byPriority[task.priority ?? "none"]++;

    if (task.deadline) {
      stats.withDeadline++;
      if (task.deadline < today && !(task.status && closed.has(task.status))) {
        stats.overdue++;
      }
    }
  }

  return stats;
}
