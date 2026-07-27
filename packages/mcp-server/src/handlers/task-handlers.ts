/**
 * Task management tool handlers.
 * @module
 */

import type { LogseqOperations } from "@logseq-ai/core";
import type { ToolResult } from "../types.js";
import { validate } from "../validation/index.js";
import {
  getTasksSchema,
  createTaskSchema,
  markTaskSchema,
  markTasksSchema,
  setTaskPrioritySchema,
  setTaskDeadlineSchema,
  setTaskScheduledSchema,
  searchTasksSchema,
  getOverdueTasksSchema,
  getTasksDueSoonSchema,
  getTaskStatsSchema,
} from "../validation/task-schemas.js";

export async function handleTaskTools(
  ops: LogseqOperations,
  name: string,
  args: Record<string, unknown> | undefined
): Promise<ToolResult | null> {
  switch (name) {
    case "get_tasks": {
      const { pageName, statuses } = validate(getTasksSchema, args);
      const tasks = await ops.getTasks({
        ...(pageName && { pageName }),
        ...(statuses && { statuses }),
      });
      return {
        content: [{ type: "text", text: JSON.stringify(tasks, null, 2) }],
      };
    }

    case "create_task": {
      const { pageName, content, status, priority, deadline, scheduled } = validate(
        createTaskSchema,
        args
      );
      const task = await ops.createTask({
        pageName,
        content,
        ...(status && { status }),
        ...(priority && { priority }),
        ...(deadline && { deadline }),
        ...(scheduled && { scheduled }),
      });
      return {
        content: [
          {
            type: "text",
            text: `Created task: ${task.title}\nStatus: ${task.status}\nUUID: ${task.uuid}`,
          },
        ],
      };
    }

    case "mark_task": {
      const { uuid, status } = validate(markTaskSchema, args);
      await ops.markTask(uuid, status);
      return {
        content: [{ type: "text", text: `Set task ${uuid} to ${status}` }],
      };
    }

    case "mark_tasks": {
      const { uuids, status } = validate(markTasksSchema, args);
      const result = await ops.markTasks(uuids, status);

      const lines: string[] = [`Set ${result.success.length}/${uuids.length} tasks to ${status}`];
      if (result.failed.length > 0) {
        lines.push(`\nFailed (${result.failed.length}):`);
        for (const failure of result.failed) {
          lines.push(`  • ${failure.uuid}: ${failure.error}`);
        }
      }

      return {
        content: [{ type: "text", text: lines.join("\n") }],
        isError: result.failed.length > 0 && result.success.length === 0,
      };
    }

    case "set_task_priority": {
      const { uuid, priority } = validate(setTaskPrioritySchema, args);
      await ops.setTaskPriority(uuid, priority);
      return {
        content: [
          {
            type: "text",
            text: priority
              ? `Set priority of task ${uuid} to ${priority}`
              : `Cleared priority of task ${uuid}`,
          },
        ],
      };
    }

    case "set_task_deadline": {
      const { uuid, date } = validate(setTaskDeadlineSchema, args);
      await ops.setTaskDeadline({ uuid, date });
      return {
        content: [
          {
            type: "text",
            text: date
              ? `Set deadline of task ${uuid} to ${date}`
              : `Cleared deadline of task ${uuid}`,
          },
        ],
      };
    }

    case "set_task_scheduled": {
      const { uuid, date } = validate(setTaskScheduledSchema, args);
      await ops.setTaskScheduled({ uuid, date });
      return {
        content: [
          {
            type: "text",
            text: date
              ? `Set scheduled date of task ${uuid} to ${date}`
              : `Cleared scheduled date of task ${uuid}`,
          },
        ],
      };
    }

    case "search_tasks": {
      const { query, statuses, pageName } = validate(searchTasksSchema, args);
      const results = await ops.searchTasks({
        query,
        ...(statuses && { statuses }),
        ...(pageName && { pageName }),
      });
      return {
        content: [{ type: "text", text: JSON.stringify(results, null, 2) }],
      };
    }

    case "get_overdue_tasks": {
      validate(getOverdueTasksSchema, args);
      const tasks = await ops.getOverdueTasks();
      return {
        content: [{ type: "text", text: JSON.stringify(tasks, null, 2) }],
      };
    }

    case "get_tasks_due_soon": {
      const { days, statuses } = validate(getTasksDueSoonSchema, args);
      const tasks = await ops.getTasksDueSoon({
        ...(days !== undefined && { days }),
        ...(statuses && { statuses }),
      });
      return {
        content: [{ type: "text", text: JSON.stringify(tasks, null, 2) }],
      };
    }

    case "get_task_stats": {
      const { pageName } = validate(getTaskStatsSchema, args);
      const stats = await ops.getTaskStats(pageName);
      return {
        content: [{ type: "text", text: JSON.stringify(stats, null, 2) }],
      };
    }

    default:
      return null;
  }
}
