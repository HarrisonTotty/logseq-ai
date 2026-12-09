import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { LogseqClient } from "../logseq-client.js";
import { LogseqOperations } from "../operations/index.js";
import {
  normalizeStatus,
  normalizePriority,
  STATUS_IDENTS,
  PRIORITY_IDENTS,
  STATUS_PROPERTY_IDENT,
  PRIORITY_PROPERTY_IDENT,
  DEADLINE_PROPERTY_IDENT,
  TASK_CLASS_UUID,
  IdentResolver,
} from "../db-idents.js";
import { isoToEpochMs, epochMsToIso } from "../operations/helpers.js";
import { mockTaskQueryResult, mockIdentResolutionResult, refusedQueryResponse } from "./mocks.js";

// =============================================================================
// Vocabulary normalization
// =============================================================================

describe("normalizeStatus", () => {
  it("accepts native names", () => {
    expect(normalizeStatus("Doing")).toBe("Doing");
    expect(normalizeStatus("In Review")).toBe("In Review");
  });

  it("is case-insensitive", () => {
    expect(normalizeStatus("doing")).toBe("Doing");
    expect(normalizeStatus("BACKLOG")).toBe("Backlog");
  });

  it("accepts the ident-style spelling", () => {
    expect(normalizeStatus("in-review")).toBe("In Review");
    expect(normalizeStatus("in_review")).toBe("In Review");
  });

  it("maps legacy file-graph markers", () => {
    expect(normalizeStatus("TODO")).toBe("Todo");
    expect(normalizeStatus("DOING")).toBe("Doing");
    expect(normalizeStatus("DONE")).toBe("Done");
    expect(normalizeStatus("CANCELED")).toBe("Canceled");
    expect(normalizeStatus("LATER")).toBe("Todo");
    expect(normalizeStatus("NOW")).toBe("Doing");
    expect(normalizeStatus("WAITING")).toBe("In Review");
  });

  it("returns undefined for unknown input", () => {
    expect(normalizeStatus("NOPE")).toBeUndefined();
  });
});

describe("normalizePriority", () => {
  it("accepts native names case-insensitively", () => {
    expect(normalizePriority("High")).toBe("High");
    expect(normalizePriority("urgent")).toBe("Urgent");
  });

  it("maps legacy letters, folding A onto High", () => {
    expect(normalizePriority("A")).toBe("High");
    expect(normalizePriority("B")).toBe("Medium");
    expect(normalizePriority("C")).toBe("Low");
  });

  it("returns undefined for unknown input", () => {
    expect(normalizePriority("Z")).toBeUndefined();
  });
});

// =============================================================================
// Date conversion
// =============================================================================

describe("date conversion", () => {
  it("converts ISO dates to UTC-midnight epoch milliseconds", () => {
    expect(isoToEpochMs("2026-07-27")).toBe(Date.UTC(2026, 6, 27));
  });

  it("round-trips through epoch milliseconds", () => {
    expect(epochMsToIso(isoToEpochMs("2026-01-05"))).toBe("2026-01-05");
  });

  it("returns undefined for a missing value", () => {
    expect(epochMsToIso(undefined)).toBeUndefined();
    expect(epochMsToIso(null)).toBeUndefined();
  });

  it("rejects malformed dates", () => {
    expect(() => isoToEpochMs("27/07/2026")).toThrow(/YYYY-MM-DD/);
  });
});

// =============================================================================
// IdentResolver
// =============================================================================

describe("IdentResolver", () => {
  it("resolves status and priority idents to numeric entity ids", async () => {
    const runQuery = vi.fn(async () => mockIdentResolutionResult);
    const resolver = new IdentResolver(runQuery);

    expect(await resolver.resolveStatus("Backlog")).toBe(75);
    expect(await resolver.resolvePriority("Low")).toBe(82);
  });

  it("loads once and caches", async () => {
    const runQuery = vi.fn(async () => mockIdentResolutionResult);
    const resolver = new IdentResolver(runQuery);

    await resolver.resolveStatus("Todo");
    await resolver.resolveStatus("Doing");
    await resolver.resolvePriority("High");

    expect(runQuery).toHaveBeenCalledTimes(1);
  });

  it("throws a graph-shaped error when a value is absent", async () => {
    const resolver = new IdentResolver(async () => []);
    await expect(resolver.resolveStatus("Todo")).rejects.toThrow(/DB graph/);
  });

  it("allows a retry after a failed load", async () => {
    let calls = 0;
    const resolver = new IdentResolver(async () => {
      calls++;
      if (calls === 1) throw new Error("boom");
      return mockIdentResolutionResult;
    });

    await expect(resolver.resolveStatus("Todo")).rejects.toThrow("boom");
    expect(await resolver.resolveStatus("Todo")).toBe(76);
  });
});

// =============================================================================
// Task operations
// =============================================================================

/**
 * Records every API call and answers with canned responses keyed by method.
 */
function stubFetch(responses: Record<string, unknown>) {
  const calls: Array<{ method: string; args: unknown[] }> = [];

  const fetchImpl = async (_url: string, options?: RequestInit): Promise<Response> => {
    const body = JSON.parse(options?.body as string) as { method: string; args: unknown[] };
    calls.push({ method: body.method, args: body.args });
    const refused = refusedQueryResponse(body.method, body.args);
    if (refused) return refused;

    const value = Object.prototype.hasOwnProperty.call(responses, body.method)
      ? responses[body.method]
      : null;

    return new Response(JSON.stringify(value ?? null), { status: 200 });
  };

  return { fetchImpl, calls };
}

describe("task operations", () => {
  let originalFetch: typeof global.fetch;
  let ops: LogseqOperations;

  beforeEach(() => {
    originalFetch = global.fetch;
    ops = new LogseqOperations(
      new LogseqClient({
        baseUrl: "http://localhost:12315",
        retryBaseDelayMs: 0,
        minRequestIntervalMs: 0,
      })
    );
  });

  afterEach(() => {
    global.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  describe("getTasks", () => {
    it("maps status and priority idents back to names", async () => {
      const { fetchImpl } = stubFetch({
        "logseq.DB.datascriptQuery": mockTaskQueryResult,
      });
      global.fetch = fetchImpl as typeof fetch;

      const tasks = await ops.getTasks({ statuses: ["Todo", "Doing", "Done"] });

      expect(tasks).toHaveLength(3);
      expect(tasks[0]).toMatchObject({
        title: "Complete the report",
        status: "Todo",
        priority: "High",
        pageName: "Test Page",
      });
      expect(tasks[1]?.status).toBe("Doing");
    });

    it("filters by status", async () => {
      const { fetchImpl } = stubFetch({
        "logseq.DB.datascriptQuery": mockTaskQueryResult,
      });
      global.fetch = fetchImpl as typeof fetch;

      const tasks = await ops.getTasks({ statuses: ["Doing"] });

      expect(tasks.map((t) => t.title)).toEqual(["Review PR"]);
    });

    it("excludes closed tasks by default", async () => {
      const { fetchImpl } = stubFetch({
        "logseq.DB.datascriptQuery": mockTaskQueryResult,
      });
      global.fetch = fetchImpl as typeof fetch;

      const tasks = await ops.getTasks();

      expect(tasks.map((t) => t.title)).toEqual(["Complete the report", "Review PR"]);
    });

    it("converts a deadline from epoch milliseconds to an ISO date", async () => {
      const { fetchImpl } = stubFetch({
        "logseq.DB.datascriptQuery": mockTaskQueryResult,
      });
      global.fetch = fetchImpl as typeof fetch;

      const tasks = await ops.getTasks({ statuses: ["Done"] });

      expect(tasks[0]?.deadline).toBe("2026-07-01");
    });

    it("scopes the query to a page when asked", async () => {
      const { fetchImpl, calls } = stubFetch({
        "logseq.DB.datascriptQuery": [],
      });
      global.fetch = fetchImpl as typeof fetch;

      await ops.getTasks({ pageName: "Project" });

      expect(calls[0]?.args[0]).toContain('(= ?page-title "Project")');
    });

    it("escapes quotes in the page name", async () => {
      const { fetchImpl, calls } = stubFetch({ "logseq.DB.datascriptQuery": [] });
      global.fetch = fetchImpl as typeof fetch;

      await ops.getTasks({ pageName: 'He said "hi"' });

      expect(calls[0]?.args[0]).toContain('\\"hi\\"');
    });
  });

  describe("createTask", () => {
    it("tags the block with the Task class and sets status by entity id", async () => {
      const { fetchImpl, calls } = stubFetch({
        "logseq.Editor.appendBlockInPage": { id: 1, uuid: "task-uuid", title: "Write docs" },
        "logseq.DB.datascriptQuery": mockIdentResolutionResult,
      });
      global.fetch = fetchImpl as typeof fetch;

      const task = await ops.createTask({ pageName: "Project", content: "Write docs" });

      const tagCall = calls.find((c) => c.method === "logseq.Editor.addBlockTag");
      expect(tagCall?.args).toEqual(["task-uuid", TASK_CLASS_UUID]);

      const statusCall = calls.find((c) => c.method === "logseq.Editor.upsertBlockProperty");
      expect(statusCall?.args[1]).toBe(STATUS_PROPERTY_IDENT.replace(/^:/, ""));
      // Ref-valued properties must be written with the numeric entity id.
      expect(statusCall?.args[2]).toBe(76);

      expect(task).toMatchObject({ uuid: "task-uuid", status: "Todo" });
    });

    // The live failure: Task and Todo were there, the edge to the block was
    // not. Logseq links text references only from [[uuid]].
    it("writes a task's block reference as [[uuid]]", async () => {
      const content = "Follow up on ((6a678e27-0000-4000-8000-000000000030))";
      const stored = "Follow up on [[6a678e27-0000-4000-8000-000000000030]]";
      const { fetchImpl, calls } = stubFetch({
        "logseq.Editor.appendBlockInPage": { id: 1, uuid: "task-uuid", title: stored },
        "logseq.DB.datascriptQuery": mockIdentResolutionResult,
      });
      global.fetch = fetchImpl as typeof fetch;

      await ops.createTask({ pageName: "Project", content });

      const append = calls.find((c) => c.method === "logseq.Editor.appendBlockInPage");
      expect(append?.args[1]).toBe(stored);
      expect(calls.some((c) => c.method === "logseq.Editor.updateBlock")).toBe(false);
      expect(calls.some((c) => c.method === "logseq.Editor.addBlockTag")).toBe(true);
    });

    it("does not put a TODO prefix in the block text", async () => {
      const { fetchImpl, calls } = stubFetch({
        "logseq.Editor.appendBlockInPage": { id: 1, uuid: "task-uuid", title: "Write docs" },
        "logseq.DB.datascriptQuery": mockIdentResolutionResult,
      });
      global.fetch = fetchImpl as typeof fetch;

      await ops.createTask({ pageName: "Project", content: "Write docs" });

      const appendCall = calls.find((c) => c.method === "logseq.Editor.appendBlockInPage");
      expect(appendCall?.args[1]).toBe("Write docs");
    });

    it("writes priority and deadline when supplied", async () => {
      const { fetchImpl, calls } = stubFetch({
        "logseq.Editor.appendBlockInPage": { id: 1, uuid: "task-uuid", title: "Ship it" },
        "logseq.Editor.getBlock": { id: 1, uuid: "task-uuid", title: "Ship it" },
        "logseq.DB.datascriptQuery": mockIdentResolutionResult,
      });
      global.fetch = fetchImpl as typeof fetch;

      await ops.createTask({
        pageName: "Project",
        content: "Ship it",
        priority: "Urgent",
        deadline: "2026-08-15",
      });

      const propertyCalls = calls.filter((c) => c.method === "logseq.Editor.upsertBlockProperty");

      const priorityCall = propertyCalls.find(
        (c) => c.args[1] === PRIORITY_PROPERTY_IDENT.replace(/^:/, "")
      );
      expect(priorityCall?.args[2]).toBe(85);

      const deadlineCall = propertyCalls.find(
        (c) => c.args[1] === DEADLINE_PROPERTY_IDENT.replace(/^:/, "")
      );
      expect(deadlineCall?.args[2]).toBe(Date.UTC(2026, 7, 15));
    });
  });

  describe("markTask", () => {
    it("sets the status property to the matching entity id", async () => {
      const { fetchImpl, calls } = stubFetch({
        "logseq.Editor.getBlock": { id: 1, uuid: "task-uuid", title: "Some task" },
        "logseq.DB.datascriptQuery": mockIdentResolutionResult,
      });
      global.fetch = fetchImpl as typeof fetch;

      await ops.markTask("task-uuid", "Done");

      const statusCall = calls.find((c) => c.method === "logseq.Editor.upsertBlockProperty");
      expect(statusCall?.args[2]).toBe(79);
    });

    it("throws when the block does not exist", async () => {
      const { fetchImpl } = stubFetch({ "logseq.Editor.getBlock": null });
      global.fetch = fetchImpl as typeof fetch;

      await expect(ops.markTask("missing", "Done")).rejects.toThrow(/not found/);
    });
  });

  describe("markTasks", () => {
    it("reports per-uuid successes and failures", async () => {
      const fetchImpl = async (_url: string, options?: RequestInit): Promise<Response> => {
        const body = JSON.parse(options?.body as string) as { method: string; args: unknown[] };

        if (body.method === "logseq.Editor.getBlock") {
          const uuid = body.args[0] as string;
          const value = uuid === "bad" ? null : { id: 1, uuid, title: "t" };
          return new Response(JSON.stringify(value), { status: 200 });
        }
        if (body.method === "logseq.DB.datascriptQuery") {
          return new Response(JSON.stringify(mockIdentResolutionResult), { status: 200 });
        }
        return new Response(JSON.stringify(null), { status: 200 });
      };
      global.fetch = fetchImpl as typeof fetch;

      const result = await ops.markTasks(["good", "bad"], "Done");

      expect(result.success).toEqual(["good"]);
      expect(result.failed).toHaveLength(1);
      expect(result.failed[0]?.uuid).toBe("bad");
    });
  });

  describe("setTaskPriority", () => {
    it("removes the property when priority is null", async () => {
      const { fetchImpl, calls } = stubFetch({
        "logseq.Editor.getBlock": { id: 1, uuid: "task-uuid", title: "t" },
      });
      global.fetch = fetchImpl as typeof fetch;

      await ops.setTaskPriority("task-uuid", null);

      const removeCall = calls.find((c) => c.method === "logseq.Editor.removeBlockProperty");
      expect(removeCall?.args[1]).toBe(PRIORITY_PROPERTY_IDENT.replace(/^:/, ""));
    });
  });

  describe("setTaskDeadline", () => {
    it("stores the date as epoch milliseconds", async () => {
      const { fetchImpl, calls } = stubFetch({
        "logseq.Editor.getBlock": { id: 1, uuid: "task-uuid", title: "t" },
      });
      global.fetch = fetchImpl as typeof fetch;

      await ops.setTaskDeadline({ uuid: "task-uuid", date: "2026-12-25" });

      const call = calls.find((c) => c.method === "logseq.Editor.upsertBlockProperty");
      expect(call?.args[2]).toBe(Date.UTC(2026, 11, 25));
    });

    it("removes the property when the date is null", async () => {
      const { fetchImpl, calls } = stubFetch({
        "logseq.Editor.getBlock": { id: 1, uuid: "task-uuid", title: "t" },
      });
      global.fetch = fetchImpl as typeof fetch;

      await ops.setTaskDeadline({ uuid: "task-uuid", date: null });

      expect(calls.some((c) => c.method === "logseq.Editor.removeBlockProperty")).toBe(true);
    });
  });

  describe("searchTasks", () => {
    it("matches on task text, case-insensitively", async () => {
      const { fetchImpl } = stubFetch({ "logseq.DB.datascriptQuery": mockTaskQueryResult });
      global.fetch = fetchImpl as typeof fetch;

      const tasks = await ops.searchTasks({ query: "REPORT" });

      expect(tasks.map((t) => t.title)).toEqual(["Complete the report"]);
    });

    it("searches every status by default", async () => {
      const { fetchImpl } = stubFetch({ "logseq.DB.datascriptQuery": mockTaskQueryResult });
      global.fetch = fetchImpl as typeof fetch;

      const tasks = await ops.searchTasks({ query: "e" });

      expect(tasks.length).toBe(3);
    });
  });

  describe("getTaskStats", () => {
    it("counts tasks by status and priority", async () => {
      const { fetchImpl } = stubFetch({ "logseq.DB.datascriptQuery": mockTaskQueryResult });
      global.fetch = fetchImpl as typeof fetch;

      const stats = await ops.getTaskStats();

      expect(stats.total).toBe(3);
      expect(stats.byStatus.Todo).toBe(1);
      expect(stats.byStatus.Doing).toBe(1);
      expect(stats.byStatus.Done).toBe(1);
      expect(stats.byPriority.High).toBe(1);
      expect(stats.byPriority.none).toBe(2);
      expect(stats.withDeadline).toBe(1);
    });

    it("does not count a Done task as overdue", async () => {
      const { fetchImpl } = stubFetch({ "logseq.DB.datascriptQuery": mockTaskQueryResult });
      global.fetch = fetchImpl as typeof fetch;

      const stats = await ops.getTaskStats();

      // The only deadline in the fixture is in the past but its task is Done.
      expect(stats.overdue).toBe(0);
    });
  });

  describe("status ident mapping", () => {
    it("covers every status and priority", () => {
      expect(Object.keys(STATUS_IDENTS)).toHaveLength(6);
      expect(Object.keys(PRIORITY_IDENTS)).toHaveLength(4);
    });
  });
});
