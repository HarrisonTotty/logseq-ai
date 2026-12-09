/**
 * A stub {@link LogseqOperations} for handler tests.
 *
 * Handlers are a thin layer: validate args, call one operation, format the
 * result. Testing them against a stub keeps the assertions on that mapping
 * rather than on Logseq's API, which the core package already covers.
 */

import { vi } from "vitest";
import type { Mock } from "vitest";
import type {
  LogseqOperations,
  Page,
  Block,
  Task,
  TagInfo,
  PropertyInfo,
  NodeTagsResult,
} from "@logseq-ai/core";

export const PAGE: Page = {
  id: 1,
  uuid: "11111111-1111-4111-8111-111111111111",
  name: "meeting notes",
  title: "Meeting Notes",
};

export const BLOCK: Block = {
  id: 2,
  uuid: "22222222-2222-4222-8222-222222222222",
  title: "a block",
};

export const TASK: Task = {
  uuid: "33333333-3333-4333-8333-333333333333",
  title: "Write the report",
  status: "Doing",
  priority: "High",
  deadline: "2026-08-15",
  pageName: "Meeting Notes",
};

export const TAG: TagInfo = {
  id: 10,
  uuid: "44444444-4444-4444-8444-444444444444",
  ident: ":user.class/Person-Ab3k9QpZ",
  title: "Person",
  namespace: "user",
  parents: [
    {
      uuid: "55555555-5555-4555-8555-555555555555",
      ident: ":user.class/Agent-Cd4m0RsT",
      title: "Agent",
    },
  ],
  properties: [
    {
      uuid: "66666666-6666-4666-8666-666666666666",
      ident: ":user.property/memberof-Ef5n1StU",
      title: "memberOf",
    },
  ],
  description: "People I work with",
};

/** What add_tags returns for tagging {@link PAGE} with {@link TAG}. */
export const NODE_TAGS: NodeTagsResult = {
  node: { uuid: PAGE.uuid, title: PAGE.title, kind: "page" },
  changed: [{ uuid: TAG.uuid, ident: TAG.ident, title: TAG.title }],
  unchanged: [],
  tags: [{ uuid: TAG.uuid, ident: TAG.ident, title: TAG.title }],
  notes: [],
};

export const PROPERTY: PropertyInfo = {
  id: 50,
  uuid: "66666666-6666-4666-8666-666666666666",
  ident: ":user.property/memberof-Ef5n1StU",
  title: "memberOf",
  namespace: "user",
  type: "node",
  cardinality: "many",
  allowedTags: [
    {
      uuid: "77777777-7777-4777-8777-777777777777",
      ident: ":user.class/Team-Gh6p2TuV",
      title: "Team",
    },
  ],
  description: "Teams this person belongs to",
};

/**
 * Every operation the handlers reach for, stubbed with a plausible return.
 *
 * The intersection matters: mapping each key to `Mock` alone would not satisfy
 * `LogseqOperations`, while `LogseqOperations` alone would hide `mockResolvedValue`.
 * Intersecting them keeps both the call signature and the spy API.
 */
export type StubOps = { [K in keyof LogseqOperations]: Mock } & LogseqOperations;

/**
 * Builds a fresh stub. Each call returns independent spies, so tests can assert
 * on arguments without bleeding into one another.
 */
export function makeStubOps(): StubOps {
  const stub = {
    // Pages and blocks
    search: vi.fn().mockResolvedValue([]),
    getPageContent: vi.fn().mockResolvedValue("- a block"),
    getPages: vi.fn().mockResolvedValue({ found: 1, missing: 0, pages: [] }),
    getPageWithContext: vi.fn().mockResolvedValue({
      page: { name: "Meeting Notes", content: "- a block", properties: { Team: "Platform" } },
      backlinks: [{ pageName: "Index", blockContent: "see [[Meeting Notes]]" }],
      forwardLinks: ["Platform"],
    }),
    listPages: vi.fn().mockResolvedValue([PAGE]),
    createPage: vi.fn().mockResolvedValue(PAGE),
    deletePage: vi.fn().mockResolvedValue({
      name: PAGE.title,
      uuid: PAGE.uuid,
      kind: "page",
      outcome: "recycled",
    }),
    renamePage: vi.fn().mockResolvedValue({ ...PAGE, kind: "page", previousTitle: "Old" }),
    listDeletedPages: vi.fn().mockResolvedValue([]),
    restorePage: vi.fn().mockResolvedValue({ name: PAGE.title, uuid: PAGE.uuid }),
    purgePage: vi.fn().mockResolvedValue({
      name: PAGE.title,
      uuid: PAGE.uuid,
      kind: "page",
      deletedAt: "2026-07-01",
      nestedPages: [],
    }),
    getBlock: vi.fn().mockResolvedValue(BLOCK),
    renderBlocks: vi.fn().mockResolvedValue(`- a block ((${BLOCK.uuid}))`),
    findBlocks: vi.fn().mockResolvedValue({ blocks: [], total: 0, truncated: false }),
    createBlock: vi.fn().mockResolvedValue(BLOCK),
    updateBlock: vi.fn().mockResolvedValue(undefined),
    deleteBlock: vi.fn().mockResolvedValue(undefined),
    moveBlock: vi.fn().mockResolvedValue({
      uuid: BLOCK.uuid,
      parentUuid: PAGE.uuid,
      pageUuid: PAGE.uuid,
      pageName: PAGE.title,
      index: 1,
      siblingCount: 3,
      moved: true,
    }),
    createBlocks: vi.fn().mockResolvedValue({
      created: 2,
      rootBlocks: [{ uuid: BLOCK.uuid, content: "a block" }],
    }),
    query: vi.fn().mockResolvedValue([]),
    getCurrentGraph: vi.fn().mockResolvedValue({ name: "graph", path: "/tmp/graph" }),
    getGraphStats: vi.fn().mockResolvedValue({
      totalPages: 10,
      pagesByTag: { Person: 3, Tool: 1 },
      orphanPages: 2,
      missingPages: 1,
      journalPages: 4,
      tasks: 5,
    }),
    findMissingPages: vi.fn().mockResolvedValue({ total: 0, missingPages: [] }),
    findPagesByProperties: vi.fn().mockResolvedValue({ total: 0, pages: [] }),
    findOrphanPages: vi.fn().mockResolvedValue({ total: 0, orphanPages: [] }),
    updatePageProperties: vi.fn().mockResolvedValue({
      pageName: "Meeting Notes",
      changed: 1,
      properties: { Team: "Platform" },
      unwritten: [],
    }),

    // Tasks
    getTasks: vi.fn().mockResolvedValue([TASK]),
    createTask: vi.fn().mockResolvedValue(TASK),
    markTask: vi.fn().mockResolvedValue(undefined),
    markTasks: vi.fn().mockResolvedValue({ success: [TASK.uuid], failed: [] }),
    setTaskPriority: vi.fn().mockResolvedValue(undefined),
    setTaskDeadline: vi.fn().mockResolvedValue(undefined),
    setTaskScheduled: vi.fn().mockResolvedValue(undefined),
    searchTasks: vi.fn().mockResolvedValue([TASK]),
    getOverdueTasks: vi.fn().mockResolvedValue([]),
    getTasksDueSoon: vi.fn().mockResolvedValue([TASK]),
    getTaskStats: vi.fn().mockResolvedValue({
      total: 1,
      byStatus: { Backlog: 0, Todo: 0, Doing: 1, "In Review": 0, Done: 0, Canceled: 0 },
      byPriority: { Low: 0, Medium: 0, High: 1, Urgent: 0, none: 0 },
      withDeadline: 1,
      overdue: 0,
    }),

    // Journals and discovery
    getToday: vi.fn().mockResolvedValue({ ...PAGE, journalDay: 20260727, journal: true }),
    appendToToday: vi.fn().mockResolvedValue(BLOCK),
    getRecentJournals: vi.fn().mockResolvedValue([]),
    findRelatedPages: vi.fn().mockResolvedValue({ backlinks: [], forwardLinks: [] }),
    getBlockBacklinks: vi.fn().mockResolvedValue({ uuid: BLOCK.uuid, backlinks: [] }),

    // Templates
    listTemplates: vi.fn().mockResolvedValue({ total: 0, templates: [] }),
    getTemplate: vi.fn().mockResolvedValue(null),
    createPageFromTemplate: vi.fn().mockResolvedValue({
      page: PAGE,
      templateName: "Daily",
      blocksCreated: 3,
      filledVariables: ["name"],
      unfilledVariables: [],
    }),
    createBlocksFromTemplate: vi.fn().mockResolvedValue({
      pageName: "Meeting Notes",
      templateName: "Daily",
      blocksCreated: 3,
      filledVariables: [],
      unfilledVariables: ["name"],
      rootBlockUuids: [BLOCK.uuid],
    }),

    // Schema
    listTags: vi.fn().mockResolvedValue([{ ...TAG, taggedCount: 3 }]),
    listProperties: vi.fn().mockResolvedValue([{ ...PROPERTY, usageCount: 2 }]),
    createTag: vi.fn().mockResolvedValue(TAG),
    updateTag: vi.fn().mockResolvedValue(TAG),
    createProperty: vi.fn().mockResolvedValue(PROPERTY),
    updateProperty: vi.fn().mockResolvedValue({ property: PROPERTY, notes: [] }),
    deleteProperty: vi.fn().mockResolvedValue({
      property: PROPERTY,
      outcome: "recycled",
      removedValues: 0,
      detachedFrom: [{ uuid: TAG.uuid, ident: TAG.ident, title: TAG.title }],
      notes: [],
    }),
    addTags: vi.fn().mockResolvedValue(NODE_TAGS),
    removeTags: vi.fn().mockResolvedValue({ ...NODE_TAGS, tags: [] }),
  };

  return stub as unknown as StubOps;
}
