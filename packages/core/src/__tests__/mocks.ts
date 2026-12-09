import type { Page, Block, SearchResult, Task } from "../types.js";
import {
  STATUS_IDENTS,
  PRIORITY_IDENTS,
  STATUS_PROPERTY_IDENT,
  PRIORITY_PROPERTY_IDENT,
  DEADLINE_PROPERTY_IDENT,
} from "../db-idents.js";

/**
 * Mock data for testing Logseq DB-graph API interactions.
 */

export const mockPage: Page = {
  id: 1,
  uuid: "6a678ba2-956d-463d-9e9e-b1a923532be3",
  name: "test page",
  title: "Test Page",
};

export const mockJournalPage: Page = {
  id: 2,
  uuid: "6a678ba2-0000-463d-9e9e-b1a923532be3",
  name: "jul 27th, 2026",
  title: "Jul 27th, 2026",
  journal: true,
  journalDay: 20260727,
};

export const mockBlock: Block = {
  id: 100,
  uuid: "6a678e27-49ae-4c90-8a06-c151e931f8e7",
  title: "This is a test block",
  parent: { id: 1 },
  page: { id: 1 },
};

export const mockBlockWithChildren: Block = {
  id: 101,
  uuid: "6a678e27-0001-4c90-8a06-c151e931f8e7",
  title: "Parent block",
  parent: { id: 1 },
  page: { id: 1 },
  children: [
    {
      id: 102,
      uuid: "6a678e27-0002-4c90-8a06-c151e931f8e7",
      title: "Child block 1",
      parent: { id: 101 },
      page: { id: 1 },
    },
    {
      id: 103,
      uuid: "6a678e27-0003-4c90-8a06-c151e931f8e7",
      title: "Child block 2",
      parent: { id: 101 },
      page: { id: 1 },
    },
  ],
};

export const mockSearchResults: SearchResult[] = [
  { page: "Test Page", isPage: true },
  {
    page: "Another Page",
    isPage: false,
    block: { uuid: "6a678e27-0004-4c90-8a06-c151e931f8e7", title: "matching content" },
  },
];

export const mockGraph = {
  name: "test-graph",
  path: "/home/test/logseq/graphs/test-graph",
};

// ---------------------------------------------------------------------------
// Task fixtures
// ---------------------------------------------------------------------------

export const mockTask: Task = {
  uuid: "6a679492-8e19-495b-a4cf-8ab191e9438b",
  title: "Complete the report",
  status: "Todo",
  priority: "High",
  pageName: "Test Page",
};

/**
 * Raw datascript rows shaped the way `logseq.DB.datascriptQuery` returns them:
 * `:block/` attributes lose their namespace, namespaced properties keep theirs,
 * and ref-valued properties come back as `{ident}` maps.
 */
export const mockTaskQueryResult = [
  [
    {
      uuid: "6a679492-8e19-495b-a4cf-8ab191e9438b",
      title: "Complete the report",
      [STATUS_PROPERTY_IDENT]: { ident: STATUS_IDENTS.Todo },
      [PRIORITY_PROPERTY_IDENT]: { ident: PRIORITY_IDENTS.High },
    },
    "Test Page",
  ],
  [
    {
      uuid: "6a679492-0002-495b-a4cf-8ab191e9438b",
      title: "Review PR",
      [STATUS_PROPERTY_IDENT]: { ident: STATUS_IDENTS.Doing },
    },
    "Project",
  ],
  [
    {
      uuid: "6a679492-0003-495b-a4cf-8ab191e9438b",
      title: "Ship the release",
      [STATUS_PROPERTY_IDENT]: { ident: STATUS_IDENTS.Done },
      // 2026-07-01 UTC midnight
      [DEADLINE_PROPERTY_IDENT]: Date.UTC(2026, 6, 1),
    },
    "Project",
  ],
];

/** Rows the IdentResolver expects when resolving status/priority entity ids. */
export const mockIdentResolutionResult = [
  ...Object.entries(STATUS_IDENTS).map(([, ident], i) => [{ id: 75 + i, ident }]),
  ...Object.entries(PRIORITY_IDENTS).map(([, ident], i) => [{ id: 82 + i, ident }]),
];

/**
 * Answers a stubbed API call the way Logseq's HTTP server does.
 *
 * @remarks
 * The server hands each result to Fastify's `reply.send`: a string goes out
 * as it is, labelled `text/plain` (`upsertNodes` answers
 * `Added: {:property 1}.`), and anything else as JSON. A stub that wraps a
 * string result in `JSON.stringify` hides a client that cannot read the real
 * answer.
 */
export function logseqResponse(value: unknown): Response {
  if (typeof value === "string") {
    return new Response(value, {
      status: 200,
      headers: { "Content-Type": "text/plain; charset=utf-8" },
    });
  }
  return new Response(JSON.stringify(value ?? null), {
    status: 200,
    headers: { "Content-Type": "application/json; charset=utf-8" },
  });
}

/**
 * Matches a Datalog data pattern such as `[?e :block/uuid _]` or
 * `[?b ?a ?v]`, as opposed to a function or predicate clause.
 */
const DATA_PATTERN = /\[\s*(\?[\w-]+|_|\d+)\s+(:[\w.?/-]+|\?[\w-]+)/;

/**
 * Returns the error Logseq answers for a query it rejects up front, or null.
 *
 * @remarks
 * Logseq's datascript infers a query's missing `:in` from its data patterns:
 * `[$]` when there is at least one (nested ones count), `[]` otherwise. The
 * API always passes the database, so a query without a data pattern fails
 * with HTTP 500 `Extra inputs passed, expected: [], got: 1` (verified on
 * Logseq 2.0.4 for a `[(ground [...]) [?e ...]]`-only query). Query stubs
 * call this so a query shape the real graph refuses cannot pass a test.
 */
export function rejectedQueryError(query: string): string | null {
  const where = query.split(":where")[1] ?? "";
  return DATA_PATTERN.test(where) ? null : "Extra inputs passed, expected: [], got: 1";
}

/**
 * The HTTP 500 Logseq answers for a `datascriptQuery` it refuses up front
 * (see {@link rejectedQueryError}), or null for any other call.
 */
export function refusedQueryResponse(method: string, args: readonly unknown[]): Response | null {
  if (method !== "logseq.DB.datascriptQuery") return null;
  const error = rejectedQueryError(String(args[0]));
  return error ? new Response(JSON.stringify({ error }), { status: 500 }) : null;
}

/**
 * Creates a mock fetch that resolves predefined responses per API method.
 */
export function createMockFetch(responses: Map<string, unknown>) {
  return async (_url: string, options?: RequestInit): Promise<Response> => {
    const body = options?.body ? JSON.parse(options.body as string) : {};
    const method = body.method as string;

    if (responses.has(method)) {
      const data = responses.get(method);
      // Void responses come back as JSON null.
      return new Response(JSON.stringify(data === undefined ? null : data), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }

    return new Response(JSON.stringify({ error: "Not found" }), {
      status: 404,
      headers: { "Content-Type": "application/json" },
    });
  };
}

/**
 * Creates a mock fetch that simulates network errors.
 */
export function createErrorFetch(errorMessage: string) {
  return async (): Promise<Response> => {
    throw new TypeError(errorMessage);
  };
}

/**
 * Creates a mock fetch that returns HTTP errors.
 */
export function createHttpErrorFetch(status: number, statusText: string) {
  return async (): Promise<Response> => {
    return new Response(null, { status, statusText });
  };
}

/**
 * Creates a mock fetch that returns an empty body, mimicking the response
 * Logseq gives when its window is backgrounded and its request queue stalls.
 */
export function createEmptyBodyFetch() {
  return async (): Promise<Response> => {
    return new Response("", { status: 200 });
  };
}

/**
 * Creates a mock fetch that aborts the way `AbortSignal.timeout` does, standing
 * in for a Logseq that holds the connection open without answering.
 */
export function createTimeoutFetch() {
  return async (): Promise<Response> => {
    const error = new Error("The operation was aborted due to timeout");
    error.name = "TimeoutError";
    throw error;
  };
}

/** A mock fetch that records how many times it was called. */
export interface CountingFetch {
  (url: string, options?: RequestInit): Promise<Response>;
  /** Number of attempts the client has made against this mock. */
  calls: number;
}

/**
 * Creates a mock fetch that fails `failures` times before serving `responses`.
 *
 * @param failures - How many leading attempts should fail
 * @param mode - Failure to simulate: a dropped connection, or the empty body
 * Logseq returns when its window is backgrounded
 * @param responses - Responses keyed by API method, used once failures run out
 */
export function createFlakyFetch(
  failures: number,
  mode: "connection" | "empty-body",
  responses: Map<string, unknown> = new Map()
): CountingFetch {
  const succeed = createMockFetch(responses);

  const fetchMock = async (url: string, options?: RequestInit): Promise<Response> => {
    fetchMock.calls += 1;
    if (fetchMock.calls <= failures) {
      if (mode === "connection") throw new TypeError("fetch failed");
      return new Response("", { status: 200 });
    }
    return succeed(url, options);
  };
  fetchMock.calls = 0;

  return fetchMock;
}
