import type { Page, Block, SearchResult, Task } from "../types.js";

/**
 * Mock data for testing Logseq API interactions.
 */

export const mockPage: Page = {
  id: 1,
  uuid: "page-uuid-123",
  name: "Test Page",
  originalName: "Test Page",
  journal: false,
  properties: {},
};

export const mockJournalPage: Page = {
  id: 2,
  uuid: "journal-uuid-456",
  name: "Dec 4th, 2024",
  originalName: "Dec 4th, 2024",
  journal: true,
  journalDay: 20241204,
  properties: {},
};

export const mockBlock: Block = {
  id: 100,
  uuid: "block-uuid-abc",
  content: "This is a test block",
  left: { id: 99 },
  parent: { id: 1 },
  page: { id: 1 },
  properties: {},
};

export const mockBlockWithChildren: Block = {
  id: 101,
  uuid: "block-uuid-def",
  content: "Parent block",
  left: { id: 100 },
  parent: { id: 1 },
  page: { id: 1 },
  children: [
    {
      id: 102,
      uuid: "block-uuid-ghi",
      content: "Child block 1",
      left: { id: 101 },
      parent: { id: 101 },
      page: { id: 1 },
    },
    {
      id: 103,
      uuid: "block-uuid-jkl",
      content: "Child block 2",
      left: { id: 102 },
      parent: { id: 101 },
      page: { id: 1 },
    },
  ],
};

export const mockSearchResults: SearchResult[] = [
  { page: "Test Page" },
  { page: "Another Page", block: { uuid: "block-123", content: "matching content" } },
];

export const mockGraph = {
  name: "test-graph",
  path: "/Users/test/logseq/test-graph",
};

// Task mock data
export const mockTaskBlock: Block = {
  id: 200,
  uuid: "task-uuid-001",
  content: "TODO [#A] Complete the report",
  left: { id: 199 },
  parent: { id: 1 },
  page: { id: 1 },
  properties: {},
};

export const mockTaskBlockWithDeadline: Block = {
  id: 201,
  uuid: "task-uuid-002",
  content: "TODO Review pull request",
  left: { id: 200 },
  parent: { id: 1 },
  page: { id: 1 },
  properties: {
    deadline: "<2024-12-15 Sun>",
  },
};

export const mockTask: Task = {
  uuid: "task-uuid-001",
  content: "TODO [#A] Complete the report",
  marker: "TODO",
  priority: "A",
  description: "Complete the report",
  pageName: "test page",
};

export const mockTaskQueryResult = [
  [
    {
      uuid: "task-uuid-001",
      content: "TODO [#A] Complete the report",
      marker: "TODO",
    },
    "test page",
  ],
  [
    {
      uuid: "task-uuid-002",
      content: "DOING Review PR",
      marker: "DOING",
    },
    "project",
  ],
];

/**
 * Creates a mock fetch function that returns predefined responses.
 */
export function createMockFetch(responses: Map<string, unknown>) {
  return async (_url: string, options?: RequestInit): Promise<Response> => {
    const body = options?.body ? JSON.parse(options.body as string) : {};
    const method = body.method as string;

    if (responses.has(method)) {
      const data = responses.get(method);
      // Handle undefined (void responses) by returning null in JSON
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
    throw new Error(errorMessage);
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
