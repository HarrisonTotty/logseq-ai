/**
 * Validation schemas for task tools.
 *
 * @remarks
 * Logseq 2.x DB graphs use named statuses and priorities rather than the
 * `TODO`/`[#A]` markup of file graphs. Legacy spellings are still accepted on
 * input and normalized, so callers written against the old vocabulary keep
 * working.
 *
 * @module
 */

import { z } from "zod";
import {
  TASK_STATUSES,
  TASK_PRIORITIES,
  normalizeStatus,
  normalizePriority,
} from "@logseq-ai/core";
import type { TaskStatus, TaskPriority } from "@logseq-ai/core";
import { blockContent } from "./block-content.js";

/**
 * Accepts a task status by native name, ident spelling, or legacy marker.
 */
const taskStatus = z
  .string()
  .transform((value, ctx) => {
    const status = normalizeStatus(value);
    if (!status) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Unknown status "${value}". Expected one of: ${TASK_STATUSES.join(", ")}`,
      });
      return z.NEVER;
    }
    return status;
  })
  .pipe(z.custom<TaskStatus>());

/**
 * Accepts a task priority by native name or legacy letter (A/B/C).
 */
const taskPriority = z
  .string()
  .transform((value, ctx) => {
    const priority = normalizePriority(value);
    if (!priority) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Unknown priority "${value}". Expected one of: ${TASK_PRIORITIES.join(", ")}`,
      });
      return z.NEVER;
    }
    return priority;
  })
  .pipe(z.custom<TaskPriority>());

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Date must be in YYYY-MM-DD format");

const uuid = z.string().min(1, "UUID is required");

/** get_tasks - all optional */
export const getTasksSchema = z.object({
  pageName: z.string().optional(),
  statuses: z.array(taskStatus).optional(),
});

/** create_task - pageName and content required */
export const createTaskSchema = z.object({
  pageName: z.string().min(1, "Page name is required"),
  // A task's text is block text: the status lives in a property, not in a
  // "TODO " prefix, and the priority in another, not in "[#A]".
  content: blockContent,
  status: taskStatus.optional(),
  priority: taskPriority.optional(),
  deadline: isoDate.optional(),
  scheduled: isoDate.optional(),
});

/** mark_task - uuid and status required */
export const markTaskSchema = z.object({
  uuid,
  status: taskStatus,
});

/** mark_tasks - uuids and status required */
export const markTasksSchema = z.object({
  uuids: z.array(z.string().min(1)).min(1, "At least one UUID is required"),
  status: taskStatus,
});

/** set_task_priority - uuid required, priority may be null to clear */
export const setTaskPrioritySchema = z.object({
  uuid,
  priority: taskPriority.nullable(),
});

/** set_task_deadline - uuid required, date may be null to clear */
export const setTaskDeadlineSchema = z.object({
  uuid,
  date: isoDate.nullable(),
});

/** set_task_scheduled - uuid required, date may be null to clear */
export const setTaskScheduledSchema = z.object({
  uuid,
  date: isoDate.nullable(),
});

/** search_tasks - query required */
export const searchTasksSchema = z.object({
  query: z.string().min(1, "Search query is required"),
  statuses: z.array(taskStatus).optional(),
  pageName: z.string().optional(),
});

/** get_overdue_tasks - no params */
export const getOverdueTasksSchema = z.object({});

/** get_tasks_due_soon - all optional */
export const getTasksDueSoonSchema = z.object({
  days: z.number().int().positive().optional(),
  statuses: z.array(taskStatus).optional(),
});

/** get_task_stats - all optional */
export const getTaskStatsSchema = z.object({
  pageName: z.string().optional(),
});
