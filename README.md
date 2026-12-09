# Logseq AI

AI-powered interactions with Logseq through two interfaces:

1. **MCP Server** - Enables external AI tools (Windsurf, Claude Desktop) to interact with your Logseq graph
2. **Lain** - Embedded AI assistant plugin within the Logseq UI

> "No matter where you go, everyone's connected." - Serial Experiments Lain

## Prerequisites

- Node.js 18+
- **Logseq 2.x with a DB graph.** File graphs (Logseq 1.x) are not supported —
  they use the older `:block/content` / `:block/marker` schema. The tools detect
  the graph type and fail with a clear message rather than returning empty
  results.
- HTTP API server enabled (Settings → Features → HTTP APIs server)

> **Keep the Logseq window visible while the MCP server is in use.** When the
> window is minimized or on another virtual desktop, Chromium throttles the
> timers Logseq's request queue depends on, and write calls hang until it
> regains focus. See [doc/logseq-api-notes.md](doc/logseq-api-notes.md).

### Task model in 2.x

Logseq 2.x replaced text markers with properties, so the task tools use
Logseq's native vocabulary:

| | Values |
|---|---|
| **Status** | `Backlog`, `Todo`, `Doing`, `In Review`, `Done`, `Canceled` |
| **Priority** | `Low`, `Medium`, `High`, `Urgent` |

Legacy spellings are still accepted on input and normalized (`TODO` → `Todo`,
`A` → `High`), so existing prompts keep working. Writing `"TODO buy milk"` as
block *text*, however, no longer creates a task — use `create_task`.

## Setup

```bash
# Install dependencies
pnpm install

# Build all packages
pnpm build
```

With [just](https://github.com/casey/just) installed, `just install` and
`just build` do the same; see [Development](#development) for the full list.

## Quick Start

### Using the Core Library

```typescript
import { LogseqClient, LogseqOperations } from "@logseq-ai/core";

// Create client and operations
const client = new LogseqClient({
  baseUrl: "http://localhost:12315",
  token: "your-api-token" // optional
});
const ops = new LogseqOperations(client);

// Search for pages
const results = await ops.search("meeting notes");

// Get page content as text
const content = await ops.getPageContent("My Notes");

// Create a new block
const block = await ops.createBlock({
  pageName: "My Notes",
  content: "New idea from AI!"
});

// Create multiple blocks with hierarchy (more efficient for structured content)
const result = await ops.createBlocks("My Notes", [
  {
    content: "## Project Overview",
    children: [
      { content: "Goal: Build a new feature" },
      { content: "Timeline: Q1 2025" },
    ]
  },
  {
    content: "## Tasks",
    children: [
      { content: "Design the API" },
      { content: "Implement backend" },
      { content: "Write tests" },
    ]
  }
]);
console.log(`Created ${result.created} blocks`);

// Run a Datalog query to find tasks.
// DB graphs store block text in :block/title; :block/content and
// :block/marker no longer exist.
const tasks = await ops.query(`
  [:find (pull ?b [:block/uuid :block/title])
   :where
   [?b :block/tags ?t]
   [?t :db/ident :logseq.class/Task]]
`);
```

### Task Management

```typescript
import { LogseqClient, LogseqOperations } from "@logseq-ai/core";

const client = new LogseqClient();
const ops = new LogseqOperations(client);

// Get open tasks (Backlog, Todo, Doing, In Review)
const tasks = await ops.getTasks();

// Or filter to specific statuses
const inFlight = await ops.getTasks({ statuses: ["Doing", "In Review"] });

// Get tasks from a specific page
const projectTasks = await ops.getTasks({ pageName: "Project A" });

// Create a task. In a DB graph this is a block tagged with Logseq's Task
// class - do NOT prefix the content with "TODO", that is just literal text.
const task = await ops.createTask({
  pageName: "Project A",
  content: "Review pull request",
  priority: "High",       // Low | Medium | High | Urgent
  deadline: "2026-08-15"
});

// Move it through the workflow
await ops.markTask(task.uuid, "Doing");
await ops.markTask(task.uuid, "In Review");
await ops.markTask(task.uuid, "Done");

// Set/change priority
await ops.setTaskPriority(task.uuid, "Medium");

// Set scheduled date
await ops.setTaskScheduled({ uuid: task.uuid, date: "2026-08-10" });

// Remove deadline
await ops.setTaskDeadline({ uuid: task.uuid, date: null });
```

### Task Analytics

```typescript
// Get overdue tasks
const overdue = await ops.getOverdueTasks();
console.log(`You have ${overdue.length} overdue tasks`);

// Get tasks due in the next 7 days
const dueSoon = await ops.getTasksDueSoon({ days: 7 });

// Get task statistics
const stats = await ops.getTaskStats();
console.log(`Total: ${stats.total}, Overdue: ${stats.overdue}`);
console.log(`By status:`, stats.byStatus);

// Search tasks by keyword
const reviewTasks = await ops.searchTasks({ query: "review", statuses: ["Todo"] });
```

### Journal Operations

```typescript
// Get or create today's journal
const today = await ops.getToday();
console.log(`Today's journal: ${today.page.title}`);

// Quick capture to today's journal
await ops.appendToToday("Meeting notes: discussed Q1 roadmap");

// Get recent journal entries
const journals = await ops.getRecentJournals({ days: 7, includeContent: true });
journals.forEach(j => console.log(`${j.date}: ${j.content.substring(0, 50)}...`));
```

### Page Links & Backlinks

```typescript
// Find pages related to a topic
const links = await ops.findRelatedPages("Project A");
console.log("Pages linking to Project A:", links.backlinks);
console.log("Pages Project A links to:", links.forwardLinks);

// Find blocks referencing a specific block
const backlinks = await ops.getBlockBacklinks("block-uuid-123");
console.log(`Found ${backlinks.backlinks.length} references`);
```

### Error Handling

```typescript
import { 
  LogseqOperations, 
  LogseqApiError, 
  LogseqNotFoundError,
  isLogseqError 
} from "@logseq-ai/core";

try {
  await ops.getPageContent("Nonexistent Page");
} catch (error) {
  if (error instanceof LogseqNotFoundError) {
    console.log(`Page not found: ${error.identifier}`);
  } else if (isLogseqError(error)) {
    console.log(`Logseq error: ${error.toDetailedString()}`);
  }
}
```

## Packages

### @logseq-ai/core

Shared library for Logseq API interactions. Used by both the MCP server and plugin.

**Key exports:**
- `LogseqClient` - Low-level HTTP client for Logseq API
- `LogseqOperations` - High-level operations with error handling
- Error classes: `LogseqError`, `LogseqApiError`, `LogseqConnectionError`, `LogseqNotFoundError`, `LogseqValidationError`
- Type definitions: `Page`, `Block`, `SearchResult`, etc.

### @logseq-ai/mcp-server

MCP server that exposes Logseq operations as tools for AI clients.

**Features:**
- Tools for comprehensive Logseq interaction (listed below)
- Input validation with clear error messages (powered by Zod)
- Proper error handling for Logseq API errors

```bash
# Build
pnpm --filter @logseq-ai/mcp-server build

# Run
LOGSEQ_API_TOKEN=your-token pnpm --filter @logseq-ai/mcp-server start

# Test
pnpm --filter @logseq-ai/mcp-server test
```

#### Configure in Windsurf/Claude Desktop

Add to your MCP configuration:

```json
{
  "mcpServers": {
    "logseq": {
      "command": "node",
      "args": ["/path/to/logseq-ai/packages/mcp-server/dist/index.js"],
      "env": {
        "LOGSEQ_API_URL": "http://localhost:12315",
        "LOGSEQ_API_TOKEN": "your-token"
      }
    }
  }
}
```

| Variable | Default | Description |
|----------|---------|-------------|
| `LOGSEQ_API_URL` | `http://localhost:12315` | Base URL of the Logseq HTTP API server |
| `LOGSEQ_API_TOKEN` | _(none)_ | Authorization token |
| `LOGSEQ_MAX_RETRIES` | `2` | Retries for transient failures; `0` disables them |
| `LOGSEQ_MIN_REQUEST_INTERVAL_MS` | `100` | Minimum milliseconds between the starts of two API requests; `0` disables pacing |

The client retries transient failures with exponential backoff and jitter.
Connection failures are retried for any call, since the request never reached
Logseq. Timeouts — including the empty response Logseq returns when its window
is backgrounded — are retried for reads only: a mutation may have been applied
before the response was lost, so replaying it could duplicate a block or page.
Logseq handler errors are never retried.

A write that times out is reported as **uncertain**, not failed. Logseq cannot
cancel a handler that is already running, so a timed-out write can commit
seconds or minutes later — retrying it blindly is how one appended block becomes
two. Where a cheap read-back exists, the error says what is actually there
("a page titled X now exists…", "2 blocks with this exact text are already on
Y…"). A tree write that fails partway names the blocks that already landed, so
the fix is to repair the page rather than write it again.

Requests are also paced. Logseq's HTTP server forwards every request straight
to the app window with no queue of its own, so a burst of tool calls makes
Logseq sluggish. The client therefore starts requests at least
`LOGSEQ_MIN_REQUEST_INTERVAL_MS` apart (at most ten a second by default). The
limit holds across concurrent tool calls, which queue in arrival order, and it
applies to retries as well: a retry waits out its backoff and then takes its
turn. Time spent queued does not count towards the request timeout. The limit
is per server process: several AI clients that each start their own server are
paced independently. Library users set the same limit, per `LogseqClient`, with
the `minRequestIntervalMs` option.

#### Available Tools

**Page & Block Operations**
| Tool | Description |
|------|-------------|
| `search_logseq` | Search for pages and blocks |
| `get_page` | Get a page as plain text: its tags and properties in a `Properties:` section, then the block outline, with each block's properties on `·` lines under it (`includeUuids` adds each block's uuid for editing) |
| `get_block` | Get one block and its children by uuid, with uuids attached and block properties on `·` lines |
| `find_blocks` | Find blocks by text, page, and/or tag - structured, escaped, bin-filtered |
| `get_pages` | Get multiple pages in a batch (more efficient); properties keyed by title |
| `get_page_with_context` | Get page with its properties, backlinks and forward links |
| `list_pages` | List all pages in the graph |
| `create_page` | Create a new page (optionally with tags, typed properties and blocks) |
| `delete_page` | Delete a page (moves it to the recycle bin) or a tag (erased with its taggings; refused while pages or blocks carry it unless `force`) and report which happened; properties are refused - use `delete_property` |
| `rename_page` | Rename a page, tag or property (by title or uuid); references and values follow automatically |
| `list_deleted_pages` | List pages in the recycle bin |
| `restore_page` | Restore a page from the recycle bin |
| `purge_page` | Permanently erase a page already in the recycle bin, freeing its title (needs `confirm: true`; cannot be undone; refuses and names any pages nested under it unless `includeNestedPages: true`) |
| `create_block` | Create a single block (optionally with tags and typed properties) |
| `create_blocks` | Create multiple blocks with hierarchy, on a page or under a block |
| `update_block` | Update a block's content and/or typed properties |
| `delete_block` | Delete a block |
| `move_block` | Move a block and its children before/after another block, under it (first or last child), or to the end of a page |
| `query_logseq` | Run Datalog queries |
| `update_page_properties` | Set properties on an existing page - node values by page title or uuid, dates as `YYYY-MM-DD` or a journal title, lists for many-valued properties - read them back, and reply with the page's properties by title; unknown titles become new user properties |

**Graph Discovery**
| Tool | Description |
|------|-------------|
| `get_current_graph` | Get current graph info |
| `get_graph_stats` | Get graph statistics (pages by type, orphans, empty referenced pages, etc.) |
| `find_missing_pages` | Find pages that are referenced (by text link or property value) but still empty |
| `find_orphan_pages` | Find pages nothing references: no text links, and no other page or block holds them as a property value (node/date properties, alias, page tags, assignee) |
| `find_pages_by_properties` | Find pages by property values |
| `find_related_pages` | Find pages linking to and from a page (forward links are pages only, not referenced blocks) |
| `get_block_backlinks` | Find blocks referencing a block |

**Journal Operations**
| Tool | Description |
|------|-------------|
| `get_today` | Get today's journal page; properties keyed by title |
| `append_to_today` | Add content to today's journal |
| `get_recent_journals` | Get recent journal entries; with `includeContent`, properties keyed by title |

**Task Management**
| Tool | Description |
|------|-------------|
| `get_tasks` | Get open tasks (Backlog/Todo/Doing/In Review) |
| `create_task` | Create a new task |
| `mark_task` | Change task status |
| `mark_tasks` | Change multiple tasks' status (batch) |
| `search_tasks` | Search tasks by keyword |
| `get_overdue_tasks` | Get tasks past deadline |
| `get_tasks_due_soon` | Get tasks due within N days |
| `get_task_stats` | Get task statistics |
| `set_task_priority` | Set task priority (Low/Medium/High/Urgent) |
| `set_task_deadline` | Set task deadline |
| `set_task_scheduled` | Set task scheduled date |

**Templates**
| Tool | Description |
|------|-------------|
| `list_templates` | List the graph's templates (nodes tagged with Logseq's Template class) |
| `get_template` | Get one template's body and the `{{placeholders}}` it uses |
| `create_page_from_template` | Create a page from a template, substituting `{{placeholders}}`; unfilled ones are reported |
| `create_blocks_from_template` | Add a template's blocks to an existing page: appended, prepended, or under a heading block |

**Tags & Properties (schema)**
| Tool | Description |
|------|-------------|
| `list_tags` | List tags with uuid/ident, parents, attached properties, description and tagged-node count (user tags unless `includeBuiltIn`/`includePlugin`; the latter lists every plugin's) |
| `list_properties` | List properties with ident namespace, type, cardinality, allowed tags, description and usage count (user properties unless `includeBuiltIn`/`includePlugin`; the latter lists every plugin's) |
| `create_tag` | Create a user tag (`:user.class/...`) with parents, attached properties and a description; parents and properties must already exist |
| `update_tag` | Add or remove a tag's parents and attached properties, or change its description |
| `create_property` | Create a user property with type, cardinality, allowed tags (node properties) and a description |
| `update_property` | Change a property's description or allowed tags (`set`, or `add`/`remove`); change its type or cardinality only while no node holds a value |
| `delete_property` | Delete a user or plugin-namespace property, detaching it from its tags first; refused for built-ins, and while any node holds a value unless `force` removes the values first |
| `add_tags` | Add existing tags to a page (by title or uuid) or block (by uuid); unknown tags are refused, never created |
| `remove_tags` | Remove tags from a page or block; tags it doesn't have are skipped, and an inline `#Tag` left in a block's text is reported |

Tags and properties are resolved by title (case-insensitive), ident or uuid;
an ambiguous title is refused, and when a user and a plugin-namespace entity
share a title the user one is used. Nothing is created implicitly, built-in
tags and properties are read-only, and every write is read back. Logseq's API
cannot change an existing user property's type or cardinality, so
`update_property` does it by replacing the property - same title,
description, allowed tags and tag attachments, but a new ident and uuid - and
refuses while any node (recycled ones included) holds a value for it.
Logseq erases a deleted property outright rather than recycling it (verified
on 2.0.4), so its title is free at once and there is no restoring it.
Built-in tags such as Task are not rewritten to detach it: Logseq's delete
drops their entry along with every other reference to the property.

`add_tags` and `remove_tags` take a page title (an ambiguous one is refused)
or a page or block uuid, and tags by title, `#Tag`, ident or uuid. All tags
are resolved before anything is written, so one unknown tag fails the whole
call. The built-in tags that decide what a node is (Page, Journal, Tag,
Property, ...) are never added or removed; other built-ins such as Task are
fine. Removing a tag does not edit a block's text: if the text still holds
the tag inline, Logseq may restore it the next time the block is saved, and
the result says so.

#### Example: Creating Structured Content

When creating pages with multiple sections, use `create_blocks` for efficiency:

```
User: Create a page about Python with sections for Overview, Features, and Links

AI uses:
1. create_page({ pageName: "Python", tags: ["Technology"], properties: { Topic: "Programming" } })
2. create_blocks({
     pageName: "Python",
     blocks: [
       {
         content: "## Overview",
         children: [
           { content: "Python is a high-level programming language." }
         ]
       },
       {
         content: "## Features",
         children: [
           { content: "Dynamic typing" },
           { content: "Garbage collection" }
         ]
       },
       {
         content: "## Links",
         children: [
           { content: "[Official Site](https://python.org)" }
         ]
       }
     ]
   })
```

To extend a section later, pass `parentBlockUuid` instead of `pageName` — the
tree lands under that block rather than at the top level of the page. Both
`create_block` and `create_blocks` take exactly one of the two; passing both is
an error rather than a silently ignored argument:

```
create_blocks({
  parentBlockUuid: "<uuid of the '## Features' block>",
  blocks: [{ content: "Large standard library" }]
})
```

#### Block Content Rules

Every tool that writes block text (`create_block`, `create_blocks`,
`create_page`, `update_block`, `append_to_today`, `create_task`, and template
variable values) validates it first. Logseq accepts unsupported markup and
stores it verbatim, so these mistakes succeed silently and corrupt the graph
quietly; the MCP server rejects them with a message naming the fix instead:

- **One logical unit per block.** No markdown list markers (`- `, `1. `), no
  second heading, no heading mixed with body text — Logseq is an outliner and
  renders one bullet per block. Use `children` for structure.
- **No file-graph task markup.** A `TODO ` prefix makes an ordinary block, not
  a task; `[#A]` creates a tag literally named `A]`. Use `create_task`,
  `mark_task` and `set_task_priority`.
- **No `key:: value` text.** DB graphs store properties as structured fields —
  use the `properties` argument or `update_page_properties`.
- **No `[[Page|label]]`** (a Roam convention) and no unbalanced `[[`. Write
  `[[Page]]`, or `[label]([[Page]])` for different link text.

Fenced code blocks are exempt — inside them the markup is meant literally.
Multi-line prose is fine; only list and heading *structure* has to be split
across blocks.

#### Page References

Write references as `[[Page Title]]`. A DB graph stores them by uuid, so before
writing, each title is resolved to a page — created once if it does not exist
yet — and rewritten to `[[uuid]]`. Letting Logseq auto-create reference targets
per insert is what produced duplicate pages for the same title.

Resolving up front also lets a whole block tree go in as a single request, so a
timeout cannot leave a half-built page behind. If a title cannot be resolved,
that tree falls back to one insert per block, which resolves references itself
at the cost of atomicity.

Tags (`#Tag`, `#[[Big Tag]]`) are left as written, by title. In a live test on
Logseq 2.0.4, a block written with `#[[<tag uuid>]]` (what this library used to
send; the block was inserted and then re-saved, and which write did it was not
isolated) ended up tagged only with a new tag titled with that uuid. Logseq's
parser looks a tag up by its title, so the title form should find the existing
tag; that has not been confirmed live yet.

Block references are written as `((block-uuid))`. Seen live on 2.0.4: inserted
as is and then re-saved with the same text, a `((uuid))` got no `:block/refs`
edge in five of six write paths (the sixth, in text that also held a page link
and a tag, got one), so the referenced block showed no backlink; and saving
changed text added the edge only sometimes (`See ((A)) x` did, and `See ((A))`
saved after it dropped it again). In the 2.0.4 source, Logseq's own editor
stores a reference picked from `((` search as `[[uuid]]` and derives a block's
text references from `[[uuid]]` alone, so every write tool (`update_block`
included) now stores `((uuid))` as `[[uuid]]`. That the insert then records the
edge and later edits keep it is read from the source and not yet confirmed
live.

Reads go the other way: `get_page` and friends render `[[uuid]]` back as
`[[Page Title]]` for a page and as `((uuid))` for a block, resolving every
reference on the page in one query. A uuid nothing can be found for is left
as-is rather than dropped.

#### Properties in Reads

In a DB graph, tags and properties are data rather than text, and text, URL and
number values are stored as hidden *value blocks* on the page. Logseq's block
tree hands those back among the content, so a page's `codeRepository` URL used
to read like its last block. Reads now take them out of the outline and show
them as properties:

```text
Properties:
  Tags: [[Project]]
  Code repository: https://github.com/acme/app
  Owner: [[Alice]]

Blocks:
- Weekly sync
  · Attendee: [[Alice]], [[Bob]]
  · Notes: Agreed on the plan
    | - ship the beta first
    - Follow-up written under the Notes value
  - Discussed the roadmap
- Email Carol
  · Tags: [[Task]]
  · Status: Todo
  · Deadline: 2026-07-01
```

Page properties come first under `Properties:` (a page with none renders as
the outline alone, as before). A block's own properties follow its line,
prefixed with `·` and never bulleted, so they cannot be mistaken for child
blocks; further lines of a multi-line value start with `|`. A text value can
have child blocks of its own: page reads list them, bulleted and with their
uuids under `includeUuids`, under the value's `·` line (each value gets its own
line when several values of one property have some). A page property's value
has no block line to sit under, so its `·` line and blocks open the outline.
`get_block` does not return blocks written under its block's values, because
Logseq's `getBlock` leaves value blocks and what sits under them out of a
block's children; read them with `get_page`. Given a value's own uuid (which
`find_blocks` and `search_logseq` can return), `get_block` shows that value as
a block with the blocks under it, after a line such as
`Value of the "Location" property:`. Links to
pages render as `[[Title]]`, a node value that points at a block as the block's
first line and its uuid (`Ship the beta ((6b19…))`), and `date`
properties as links to their journal page (`[[Dec 9th, 2026]]`); deadlines and
scheduled dates show as `YYYY-MM-DD`, or UTC `YYYY-MM-DDTHH:MMZ` when a time is
set. Values in these forms can be written back as they read (for a block,
pass its uuid). A property's page lists its choices (Status's Backlog, Todo, ...) as
`Choices:`. User and plugin properties are always shown, along with the
built-ins people edit (tags, alias, status, priority, deadline, scheduled,
assignee, description, a query block's query, and a tag's parents and
properties); Logseq's bookkeeping - who created a node and when, ordering,
embeddings, view settings - is left out. `get_page` and `get_block` return the
text above. `get_pages`, `get_page_with_context`, `get_today` and
`get_recent_journals` (with `includeContent`) return the outline as `content`
and the page's tags and properties separately, keyed by title. Change
properties with `update_page_properties` or `update_block`'s `properties`, not
by editing text.

#### Editing What You Read

Every edit tool addresses blocks by uuid, so reads can hand you the uuids
directly: pass `includeUuids: true` to `get_page` and each line comes back as
`- text ((uuid))`, ready for `update_block`, `delete_block`, `move_block`, or
`create_blocks({ parentBlockUuid })`. `get_block` re-reads a single subtree by
uuid (uuids always included), and `find_blocks` locates blocks by text, page,
and/or tag without hand-writing Datalog - values are escaped and recycle-bin
content filtered automatically.

`move_block` restructures without rewriting: the block keeps its uuid, text,
properties and incoming references, and its children come along. Give a
`targetBlockUuid` with a `position` (`before`, `after`, `firstChild`,
`lastChild`), or a `pageName` to append it to the end of that page's top level;
moves between pages work too. Logseq skips a move it will not make without
saying so, so both ends are checked first - a target inside the block's own
subtree, a recycled block or a property value is refused - and the block's new
place is read back and reported.

#### The Recycle Bin

`delete_page` never erases a page: Logseq stamps the page `deleted-at`, parks
it under its hidden Recycle page, and the title cannot be reused while the page
sits in the bin. Tags and properties are the exception - Logseq erases them
outright, with every reference to them, and there is no way back (verified on
2.0.4). So `delete_page` refuses a property (use `delete_property`, which
checks values and tags first), and refuses a tag that any page or block still
carries - recycled ones included - unless `force: true`; with `force` the
reply says how many lost the tag. Logseq's `deletePage` answers success even
when it deletes nothing, so `delete_page` reads the page back and says which
happened (recycled or erased), or fails. `list_deleted_pages` shows what is in
there, `restore_page` brings a page back with Logseq's own restore, which also takes
it out from under the Recycle page (verified by re-reading), and `rename_page`
frees a title without deleting anything. A page restored by an earlier version,
which only removed the stamp and left the page under Recycle where deletes do
nothing, is put right by running `restore_page` on it again. Rename and restore
both refuse conflicting titles - live or recycled - rather than creating
duplicates.

To reuse a deleted page's title straight away, `purge_page` erases the page from
the bin for good, using the same API call as the Delete button in Logseq's
recycle bin. Its blocks go with it, and there is no way back, so it takes an
explicit `confirm: true` and refuses anything that is not already in the bin:
deleting a live page for good is always two steps, `delete_page` then
`purge_page`. Left alone, Logseq erases recycled pages itself after 30 days.

Logseq also erases every page nested under the purged one - namespace pages
such as `Projects/Alpha` under `Projects`, or pages outlined under it in the
Library. Deleting `Projects` does not mark those pages deleted, so `list_pages`
and `get_page` still show them as live. `purge_page` therefore refuses and
names them, and erases them only with `includeNestedPages: true`, listing each
one in its reply. Logseq will not delete such a nested page on its own, so
asking `purge_page` for one names the recycled page above it to purge or restore
instead.

#### Writing Properties

A property title that does not exist yet (in `update_page_properties`, or the
`properties` of `create_page`, `create_block` and `update_block`) is created as
a text property in the user namespace (`:user.property/...`), the same as one
added in the Logseq UI - never under the API's plugin namespace. Titles match
case-insensitively; when a user property and a plugin-namespace one share a
title, the user property is written, and a title shared by two user
properties is refused rather than guessed (pass the `:db/ident` instead).

Values are read by the property's type:

| Type | Accepts | Stored as |
|------|---------|-----------|
| node | page titles, `[[Title]]`, page or block uuids (`((uuid))` too) | links to those existing pages or blocks; none are created |
| date | `YYYY-MM-DD`, or an existing journal page's title (`Dec 9th, 2026` or `[[Dec 9th, 2026]]`, as reads show it) | a link to that day's journal page, created if missing (for `YYYY-MM-DD`) |
| checkbox | `true`/`false`, or the strings `"true"`/`"false"` | a boolean |
| number | a number, or a number written as text | a number |
| datetime | epoch milliseconds (as a number or as text), `YYYY-MM-DD` (UTC midnight), or an ISO 8601 date and time with `Z` or an offset (`2026-12-09T15:30Z`, as reads show it); a time without a zone is refused | a number (epoch milliseconds) |
| text, url | a string (a number or boolean is stored as its text) | text |

A list gives the values of a many-valued property, and the property ends up
holding exactly those; a single-valued property refuses more than one. The
exception is built-ins with their own schema types, such as Alias and Tags:
their values are passed on as given and added to the ones already there. A
string is never split, so titles with commas are safe. An empty string clears
a property. When a node property has allowed tags, each page must carry one
of them or a tag that extends one; a title shared by several pages is narrowed
by those tags, then by preferring a content page over a tag or property, and
is otherwise refused (pass the uuid). Every value is checked before anything is
written - on `create_page` and `create_block` before the page or block exists -
and one error names every value that could not be used. `update_page_properties`
then reads each property back by ident, comparing node and date values by the
page they were resolved to, and replies with the page's properties keyed by
title, without Logseq's bookkeeping - the form `get_page` shows.

### logseq-lain

Lain - AI assistant plugin for Logseq.

```bash
# Build
pnpm --filter logseq-lain build

# Development (watch mode)
pnpm dev:plugin
```

#### Install in Logseq

1. Enable Developer Mode in Logseq (Settings → Advanced → Developer mode)
2. Go to Plugins → Load unpacked plugin
3. Select the `packages/logseq-plugin` directory
4. Use `/lain ask`, `/lain summarize`, `/lain expand` slash commands

## Architecture

See [doc/architecture.md](doc/architecture.md) for detailed architecture documentation.

## Development

Common tasks are wrapped in a [justfile](justfile). Run `just` to see them all.

```bash
just check          # format-check, lint, typecheck, test — everything CI enforces
just test           # run all test suites (1148 tests)
just typecheck      # tsc across all three packages
just lint           # eslint
just format-check   # prettier, without writing
just coverage       # tests with a coverage report
just fix            # apply formatting and fixable lint rules, then re-check
just build          # compile every package
```

Each recipe is a thin wrapper over the equivalent `pnpm` script, so
`pnpm test`, `pnpm typecheck` and friends still work on their own.

`just check` orders its steps cheapest-failure-first, so a formatting slip
surfaces before the test suite runs.

### Test layout

| Package      | Tests | Covers                                                          |
| ------------ | ----- | --------------------------------------------------------------- |
| `core`       | 771   | Client transport and request pacing, DB idents, operations, rendering, property references and values, schema, tagging, moves, tasks, templates, errors |
| `mcp-server` | 377   | Tool registry wiring, Zod validation, handler dispatch and output, environment config |

The `mcp-server` tests run against a stubbed `LogseqOperations` (one handler
test drives a real one over a stubbed `fetch`), so they need no running
Logseq. The tool-registry tests assert that every advertised tool
resolves to a handler — a tool without one is otherwise invisible until a
client calls it and gets `Unknown tool`.

## License

MIT
