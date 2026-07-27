/**
 * Task management tool definitions.
 *
 * @remarks
 * Logseq 2.x DB graphs model a task as a block tagged with the built-in Task
 * class, with status and priority held in properties. The `TODO` text prefix
 * and `[#A]` markup of file graphs do nothing in a DB graph.
 *
 * @module
 */

import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { TASK_STATUSES, TASK_PRIORITIES } from "@logseq-ai/core";

const STATUS_LIST = TASK_STATUSES.join(", ");
const PRIORITY_LIST = TASK_PRIORITIES.join(", ");

const statusEnum = {
  type: "string" as const,
  enum: [...TASK_STATUSES],
};

const priorityEnum = {
  type: "string" as const,
  enum: [...TASK_PRIORITIES],
};

export const taskTools: Tool[] = [
  {
    name: "get_tasks",
    description:
      `Get tasks from Logseq. By default returns open tasks (Backlog, Todo, Doing, In Review). ` +
      `Statuses: ${STATUS_LIST}. Can filter by page.`,
    inputSchema: {
      type: "object",
      properties: {
        pageName: {
          type: "string",
          description: "Optional: filter tasks to a specific page",
        },
        statuses: {
          type: "array",
          items: statusEnum,
          description: "Optional: statuses to include (default: Backlog, Todo, Doing, In Review)",
        },
      },
    },
  },
  {
    name: "create_task",
    description:
      "Create a task on a page. The task is created as a block tagged with Logseq's Task class - " +
      "do not prefix the content with TODO, that would just be literal text.",
    inputSchema: {
      type: "object",
      properties: {
        pageName: {
          type: "string",
          description: "Name of the page to create the task on",
        },
        content: {
          type: "string",
          description:
            "Task text only - no 'TODO ' prefix and no [#A] markup; status and priority are " +
            "separate arguments",
        },
        status: {
          ...statusEnum,
          description: `Optional: initial status (default: Todo). One of: ${STATUS_LIST}`,
        },
        priority: {
          ...priorityEnum,
          description: `Optional: priority. One of: ${PRIORITY_LIST}`,
        },
        deadline: {
          type: "string",
          description: "Optional: deadline date in ISO format (YYYY-MM-DD)",
        },
        scheduled: {
          type: "string",
          description: "Optional: scheduled date in ISO format (YYYY-MM-DD)",
        },
      },
      required: ["pageName", "content"],
    },
  },
  {
    name: "mark_task",
    description: `Change a task's status. One of: ${STATUS_LIST}`,
    inputSchema: {
      type: "object",
      properties: {
        uuid: {
          type: "string",
          description: "UUID of the task block",
        },
        status: {
          ...statusEnum,
          description: `New status. One of: ${STATUS_LIST}`,
        },
      },
      required: ["uuid", "status"],
    },
  },
  {
    name: "mark_tasks",
    description:
      "Change the status of multiple tasks in one operation. " +
      "More efficient than repeated mark_task calls. " +
      "Returns a summary of successes and failures.",
    inputSchema: {
      type: "object",
      properties: {
        uuids: {
          type: "array",
          items: { type: "string" },
          description: "Task block UUIDs to update",
        },
        status: {
          ...statusEnum,
          description: `New status for all tasks. One of: ${STATUS_LIST}`,
        },
      },
      required: ["uuids", "status"],
    },
  },
  {
    name: "set_task_priority",
    description: `Set or clear a task's priority. One of: ${PRIORITY_LIST}, or null to clear.`,
    inputSchema: {
      type: "object",
      properties: {
        uuid: {
          type: "string",
          description: "UUID of the task block",
        },
        priority: {
          type: ["string", "null"],
          enum: [...TASK_PRIORITIES, null],
          description: `Priority (${PRIORITY_LIST}) or null to clear`,
        },
      },
      required: ["uuid", "priority"],
    },
  },
  {
    name: "set_task_deadline",
    description: "Set or clear a task's deadline date",
    inputSchema: {
      type: "object",
      properties: {
        uuid: {
          type: "string",
          description: "UUID of the task block",
        },
        date: {
          type: ["string", "null"],
          description: "Deadline in ISO format (YYYY-MM-DD) or null to clear",
        },
      },
      required: ["uuid", "date"],
    },
  },
  {
    name: "set_task_scheduled",
    description: "Set or clear a task's scheduled date",
    inputSchema: {
      type: "object",
      properties: {
        uuid: {
          type: "string",
          description: "UUID of the task block",
        },
        date: {
          type: ["string", "null"],
          description: "Scheduled date in ISO format (YYYY-MM-DD) or null to clear",
        },
      },
      required: ["uuid", "date"],
    },
  },
  {
    name: "search_tasks",
    description: "Search tasks by keyword. Returns tasks whose text contains the term.",
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "Text to search for in task content",
        },
        statuses: {
          type: "array",
          items: statusEnum,
          description: "Optional: statuses to include (default: all)",
        },
        pageName: {
          type: "string",
          description: "Optional: filter to a specific page",
        },
      },
      required: ["query"],
    },
  },
  {
    name: "get_overdue_tasks",
    description:
      "Get open tasks whose deadline has passed. Done and Canceled tasks are never overdue.",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
  {
    name: "get_tasks_due_soon",
    description: "Get tasks with deadlines within the next N days",
    inputSchema: {
      type: "object",
      properties: {
        days: {
          type: "number",
          description: "Number of days to look ahead (default: 7)",
        },
        statuses: {
          type: "array",
          items: statusEnum,
          description: "Optional: statuses to include (default: open statuses)",
        },
      },
    },
  },
  {
    name: "get_task_stats",
    description: "Get aggregated task counts by status, priority, and overdue state",
    inputSchema: {
      type: "object",
      properties: {
        pageName: {
          type: "string",
          description: "Optional: filter stats to a specific page",
        },
      },
    },
  },
];
