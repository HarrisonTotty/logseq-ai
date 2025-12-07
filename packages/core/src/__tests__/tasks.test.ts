import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { LogseqClient } from "../logseq-client.js";
import { LogseqOperations, parseTaskContent, buildTaskContent } from "../operations/index.js";
import {
  mockPage,
  mockBlock,
  mockTaskBlock,
  mockTaskQueryResult,
  createMockFetch,
} from "./mocks.js";

// =============================================================================
// Unit Tests for Task Parsing Helpers
// =============================================================================

describe("parseTaskContent", () => {
  it("parses TODO with priority and description", () => {
    const result = parseTaskContent("TODO [#A] Complete the report");
    expect(result).toEqual({
      marker: "TODO",
      priority: "A",
      description: "Complete the report",
    });
  });

  it("parses DOING without priority", () => {
    const result = parseTaskContent("DOING Review pull request");
    expect(result).toEqual({
      marker: "DOING",
      description: "Review pull request",
    });
  });

  it("parses DONE with priority B", () => {
    const result = parseTaskContent("DONE [#B] Write tests");
    expect(result).toEqual({
      marker: "DONE",
      priority: "B",
      description: "Write tests",
    });
  });

  it("parses CANCELED task", () => {
    const result = parseTaskContent("CANCELED Old feature");
    expect(result).toEqual({
      marker: "CANCELED",
      description: "Old feature",
    });
  });

  it("parses LATER marker", () => {
    const result = parseTaskContent("LATER [#C] Low priority item");
    expect(result).toEqual({
      marker: "LATER",
      priority: "C",
      description: "Low priority item",
    });
  });

  it("returns content as description when no marker", () => {
    const result = parseTaskContent("Just a regular block");
    expect(result).toEqual({
      description: "Just a regular block",
    });
  });

  it("handles empty content", () => {
    const result = parseTaskContent("");
    expect(result).toEqual({
      description: "",
    });
  });

  it("handles marker with no description", () => {
    const result = parseTaskContent("TODO");
    expect(result).toEqual({
      marker: "TODO",
      description: "",
    });
  });

  it("handles marker with priority but no description", () => {
    const result = parseTaskContent("TODO [#A]");
    expect(result).toEqual({
      marker: "TODO",
      priority: "A",
      description: "",
    });
  });

  it("strips duplicate markers from description (DONE DOING bug)", () => {
    // This was a bug where marking a DOING task as DONE would result in "DONE DOING task"
    const result = parseTaskContent("DONE DOING **Meet your manager**");
    expect(result).toEqual({
      marker: "DONE",
      description: "**Meet your manager**",
    });
  });

  it("strips multiple duplicate markers", () => {
    const result = parseTaskContent("DONE DOING TODO [#A] Some task");
    expect(result).toEqual({
      marker: "DONE",
      description: "Some task",
    });
  });

  it("strips duplicate markers case-insensitively", () => {
    const result = parseTaskContent("DONE doing Some task");
    expect(result).toEqual({
      marker: "DONE",
      description: "Some task",
    });
  });
});

describe("buildTaskContent", () => {
  it("builds content with marker and priority", () => {
    const result = buildTaskContent("TODO", "A", "Complete the report");
    expect(result).toBe("TODO [#A] Complete the report");
  });

  it("builds content without priority", () => {
    const result = buildTaskContent("DOING", undefined, "Review PR");
    expect(result).toBe("DOING Review PR");
  });

  it("builds content with DONE marker", () => {
    const result = buildTaskContent("DONE", "B", "Finished task");
    expect(result).toBe("DONE [#B] Finished task");
  });

  it("builds content with CANCELED marker", () => {
    const result = buildTaskContent("CANCELED", undefined, "Dropped feature");
    expect(result).toBe("CANCELED Dropped feature");
  });

  it("handles empty description", () => {
    const result = buildTaskContent("TODO", "A", "");
    expect(result).toBe("TODO [#A] ");
  });
});

// =============================================================================
// Integration Tests for Task Operations
// =============================================================================

describe("LogseqOperations - Task Management", () => {
  let client: LogseqClient;
  let ops: LogseqOperations;
  let originalFetch: typeof global.fetch;

  beforeEach(() => {
    client = new LogseqClient({ baseUrl: "http://localhost:12315" });
    ops = new LogseqOperations(client);
    originalFetch = global.fetch;
  });

  afterEach(() => {
    global.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  describe("getTasks", () => {
    it("returns all tasks when no options provided", async () => {
      const responses = new Map([["logseq.DB.datascriptQuery", mockTaskQueryResult]]);
      global.fetch = createMockFetch(responses) as typeof fetch;

      const tasks = await ops.getTasks();

      expect(tasks).toHaveLength(2);
      const task0 = tasks[0]!;
      const task1 = tasks[1]!;
      expect(task0.uuid).toBe("task-uuid-001");
      expect(task0.marker).toBe("TODO");
      expect(task0.priority).toBe("A");
      expect(task0.description).toBe("Complete the report");
      expect(task1.uuid).toBe("task-uuid-002");
      expect(task1.marker).toBe("DOING");
    });

    it("filters by page name", async () => {
      const responses = new Map([["logseq.DB.datascriptQuery", [mockTaskQueryResult[0]]]]);
      global.fetch = createMockFetch(responses) as typeof fetch;

      const tasks = await ops.getTasks({ pageName: "test page" });

      expect(tasks).toHaveLength(1);
      expect(tasks[0]!.pageName).toBe("test page");
    });

    it("filters by markers", async () => {
      const responses = new Map([["logseq.DB.datascriptQuery", [mockTaskQueryResult[1]]]]);
      global.fetch = createMockFetch(responses) as typeof fetch;

      const tasks = await ops.getTasks({ markers: ["DOING"] });

      expect(tasks).toHaveLength(1);
      expect(tasks[0]!.marker).toBe("DOING");
    });
  });

  describe("createTask", () => {
    it("creates a basic task", async () => {
      const createdBlock = { ...mockBlock, uuid: "new-task-uuid", content: "TODO New task" };
      const responses = new Map<string, unknown>([
        ["logseq.Editor.getPage", mockPage],
        ["logseq.Editor.appendBlockInPage", createdBlock],
      ]);
      global.fetch = createMockFetch(responses) as typeof fetch;

      const task = await ops.createTask({
        pageName: "Test Page",
        content: "New task",
      });

      expect(task.uuid).toBe("new-task-uuid");
      expect(task.marker).toBe("TODO");
      expect(task.description).toBe("New task");
    });

    it("creates a task with priority", async () => {
      const createdBlock = {
        ...mockBlock,
        uuid: "new-task-uuid",
        content: "TODO [#A] Important task",
      };
      const responses = new Map<string, unknown>([
        ["logseq.Editor.getPage", mockPage],
        ["logseq.Editor.appendBlockInPage", createdBlock],
      ]);
      global.fetch = createMockFetch(responses) as typeof fetch;

      const task = await ops.createTask({
        pageName: "Test Page",
        content: "Important task",
        priority: "A",
      });

      expect(task.priority).toBe("A");
      expect(task.content).toBe("TODO [#A] Important task");
    });

    it("creates a task with deadline", async () => {
      const createdBlock = {
        ...mockBlock,
        uuid: "new-task-uuid",
        content: "TODO Task with deadline",
      };
      const responses = new Map<string, unknown>([
        ["logseq.Editor.getPage", mockPage],
        ["logseq.Editor.appendBlockInPage", createdBlock],
      ]);
      global.fetch = createMockFetch(responses) as typeof fetch;

      const task = await ops.createTask({
        pageName: "Test Page",
        content: "Task with deadline",
        deadline: "2024-12-15",
      });

      expect(task.deadline).toBe("2024-12-15");
    });
  });

  describe("markTask", () => {
    it("marks task as DOING", async () => {
      const responses = new Map<string, unknown>([
        ["logseq.Editor.getBlock", mockTaskBlock],
        ["logseq.Editor.updateBlock", undefined],
      ]);
      global.fetch = createMockFetch(responses) as typeof fetch;

      await expect(ops.markTask("task-uuid-001", "DOING")).resolves.toBeUndefined();
    });

    it("marks task as DONE", async () => {
      const responses = new Map<string, unknown>([
        ["logseq.Editor.getBlock", mockTaskBlock],
        ["logseq.Editor.updateBlock", undefined],
      ]);
      global.fetch = createMockFetch(responses) as typeof fetch;

      await expect(ops.markTask("task-uuid-001", "DONE")).resolves.toBeUndefined();
    });

    it("throws when task not found", async () => {
      const responses = new Map([["logseq.Editor.getBlock", null]]);
      global.fetch = createMockFetch(responses) as typeof fetch;

      await expect(ops.markTask("nonexistent", "DONE")).rejects.toThrow("task not found");
    });
  });

  describe("markTasks", () => {
    it("marks multiple tasks successfully", async () => {
      // For multiple tasks, we need a dynamic mock that returns the right task for each getBlock call
      const responses = new Map<string, unknown>([
        ["logseq.Editor.getBlock", mockTaskBlock],
        ["logseq.Editor.updateBlock", undefined],
      ]);
      global.fetch = createMockFetch(responses) as typeof fetch;

      const result = await ops.markTasks(["task-1", "task-2", "task-3"], "DONE");

      expect(result.success).toEqual(["task-1", "task-2", "task-3"]);
      expect(result.failed).toEqual([]);
    });

    it("handles partial failures", async () => {
      let getBlockCallCount = 0;
      global.fetch = vi.fn(async (_url: string, options?: RequestInit) => {
        const body = options?.body ? JSON.parse(options.body as string) : {};
        const method = body.method as string;

        if (method === "logseq.Editor.getBlock") {
          getBlockCallCount++;
          // First call succeeds, second returns null (not found)
          if (getBlockCallCount === 1) {
            return new Response(JSON.stringify(mockTaskBlock), { status: 200 });
          }
          return new Response(JSON.stringify(null), { status: 200 });
        }
        if (method === "logseq.Editor.updateBlock") {
          return new Response(JSON.stringify(null), { status: 200 });
        }
        return new Response(JSON.stringify(null), { status: 200 });
      }) as typeof fetch;

      const result = await ops.markTasks(["task-1", "nonexistent"], "DONE");

      expect(result.success).toEqual(["task-1"]);
      expect(result.failed).toHaveLength(1);
      expect(result.failed[0]!.uuid).toBe("nonexistent");
      expect(result.failed[0]!.error).toContain("not found");
    });

    it("handles empty array", async () => {
      const result = await ops.markTasks([], "DONE");

      expect(result.success).toEqual([]);
      expect(result.failed).toEqual([]);
    });

    it("handles all failures", async () => {
      const responses = new Map<string, unknown>([["logseq.Editor.getBlock", null]]);
      global.fetch = createMockFetch(responses) as typeof fetch;

      const result = await ops.markTasks(["bad-1", "bad-2"], "DONE");

      expect(result.success).toEqual([]);
      expect(result.failed).toHaveLength(2);
      expect(result.failed[0]!.uuid).toBe("bad-1");
      expect(result.failed[1]!.uuid).toBe("bad-2");
    });
  });

  describe("setTaskPriority", () => {
    it("sets priority to A", async () => {
      const responses = new Map<string, unknown>([
        ["logseq.Editor.getBlock", mockTaskBlock],
        ["logseq.Editor.updateBlock", undefined],
      ]);
      global.fetch = createMockFetch(responses) as typeof fetch;

      await expect(ops.setTaskPriority("task-uuid-001", "A")).resolves.toBeUndefined();
    });

    it("removes priority when null", async () => {
      const responses = new Map<string, unknown>([
        ["logseq.Editor.getBlock", mockTaskBlock],
        ["logseq.Editor.updateBlock", undefined],
      ]);
      global.fetch = createMockFetch(responses) as typeof fetch;

      await expect(ops.setTaskPriority("task-uuid-001", null)).resolves.toBeUndefined();
    });

    it("throws when block is not a task", async () => {
      const regularBlock = { ...mockBlock, content: "Not a task" };
      const responses = new Map([["logseq.Editor.getBlock", regularBlock]]);
      global.fetch = createMockFetch(responses) as typeof fetch;

      await expect(ops.setTaskPriority("block-uuid", "A")).rejects.toThrow("not a task");
    });
  });

  describe("setTaskDeadline", () => {
    it("sets deadline", async () => {
      const responses = new Map<string, unknown>([
        ["logseq.Editor.getBlock", mockTaskBlock],
        ["logseq.Editor.updateBlock", undefined],
      ]);
      global.fetch = createMockFetch(responses) as typeof fetch;

      await expect(
        ops.setTaskDeadline({ uuid: "task-uuid-001", date: "2024-12-15" })
      ).resolves.toBeUndefined();
    });

    it("removes deadline when null", async () => {
      const responses = new Map<string, unknown>([
        ["logseq.Editor.getBlock", mockTaskBlock],
        ["logseq.Editor.updateBlock", undefined],
      ]);
      global.fetch = createMockFetch(responses) as typeof fetch;

      await expect(
        ops.setTaskDeadline({ uuid: "task-uuid-001", date: null })
      ).resolves.toBeUndefined();
    });

    it("throws when task not found", async () => {
      const responses = new Map([["logseq.Editor.getBlock", null]]);
      global.fetch = createMockFetch(responses) as typeof fetch;

      await expect(
        ops.setTaskDeadline({ uuid: "nonexistent", date: "2024-12-15" })
      ).rejects.toThrow("task not found");
    });
  });

  describe("setTaskScheduled", () => {
    it("sets scheduled date", async () => {
      const responses = new Map<string, unknown>([
        ["logseq.Editor.getBlock", mockTaskBlock],
        ["logseq.Editor.updateBlock", undefined],
      ]);
      global.fetch = createMockFetch(responses) as typeof fetch;

      await expect(
        ops.setTaskScheduled({ uuid: "task-uuid-001", date: "2024-12-10" })
      ).resolves.toBeUndefined();
    });

    it("removes scheduled date when null", async () => {
      const responses = new Map<string, unknown>([
        ["logseq.Editor.getBlock", mockTaskBlock],
        ["logseq.Editor.updateBlock", undefined],
      ]);
      global.fetch = createMockFetch(responses) as typeof fetch;

      await expect(
        ops.setTaskScheduled({ uuid: "task-uuid-001", date: null })
      ).resolves.toBeUndefined();
    });
  });
});
