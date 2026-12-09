# Logseq API Notes (Logseq 2.x DB graphs)

Quirks, limitations and gotchas when working with Logseq's local HTTP API.

These notes target **Logseq 2.x DB graphs**. File graphs (Logseq 1.x) use a
different schema and are not supported by this project — see
[Migrating from file graphs](#migrating-from-file-graphs).

## Enabling the API

1. Open Logseq Settings
2. Go to **Features**
3. Enable **HTTP APIs server**
4. Optionally set an authorization token

Default URL: `http://localhost:12315`

## API basics

All calls are `POST /api` with a JSON body:

```json
{
  "method": "logseq.Editor.getPage",
  "args": ["Page Name"]
}
```

The full method surface is the Logseq plugin SDK
(<https://plugins-doc.logseq.com>), exposed over HTTP.

Check which graph type is open before doing anything else:

```json
{ "method": "logseq.Editor.checkCurrentIsDbGraph", "args": [] }
```

---

## The big change in 2.x: everything is data

Logseq 1.x encoded structure in Markdown text. Logseq 2.x moves it into the
database as entities, properties and tags.

| Concept       | File graph (1.x)               | DB graph (2.x)                             |
| ------------- | ------------------------------ | ------------------------------------------ |
| Block text    | `:block/content`               | `:block/title`                             |
| Page title    | `:block/original-name`         | `:block/title` (`:block/name` is lowercase) |
| Task marker   | `TODO ` text prefix            | `:logseq.class/Task` tag                    |
| Task status   | `:block/marker`                | `:logseq.property/status` → ref             |
| Task priority | `[#A]` text markup             | `:logseq.property/priority` → ref           |
| Deadline      | `DEADLINE: <2026-08-15 Sat>`   | `:logseq.property/deadline` (epoch ms)      |
| Page property | `key:: value` in first block   | Property entity on the page                 |
| Page type     | `type:: #person` convention    | `:block/tags` → class entity                |
| Template      | `template:: name` property     | `:logseq.class/Template` tag                |

**`:block/content` and `:block/marker` no longer exist.** A Datalog query using
them returns an empty result rather than an error, which makes this a
particularly quiet way to break.

The HTTP API still emits a `content` field alongside `title` on blocks for
backward compatibility, but it is deprecated — read `title`.

### Writing `"TODO buy milk"` does not create a task

It creates an ordinary block whose text begins with "TODO". Worse, `[#A]` in the
text gets parsed as a **tag literally named `A]`**, creating a junk user class
in the graph. To create a task:

1. Create the block
2. `logseq.Editor.addBlockTag(uuid, "00000002-1282-1814-5700-000000000000")`
3. Set `:logseq.property/status` (see below)

## Task status and priority

Both are **closed-value ref properties**: the value is a reference to a built-in
entity, not a string.

| Status      | `:db/ident`                          |
| ----------- | ------------------------------------ |
| Backlog     | `:logseq.property/status.backlog`    |
| Todo        | `:logseq.property/status.todo`       |
| Doing       | `:logseq.property/status.doing`      |
| In Review   | `:logseq.property/status.in-review`  |
| Done        | `:logseq.property/status.done`       |
| Canceled    | `:logseq.property/status.canceled`   |

| Priority | `:db/ident`                        |
| -------- | ---------------------------------- |
| Low      | `:logseq.property/priority.low`    |
| Medium   | `:logseq.property/priority.medium` |
| High     | `:logseq.property/priority.high`   |
| Urgent   | `:logseq.property/priority.urgent` |

### Ref properties must be written with a numeric `:db/id`

This is the single most surprising write-path gotcha:

```jsonc
// Silently does nothing — no error, no value stored:
["<uuid>", "logseq.property/status", ":logseq.property/status.doing"]
["<uuid>", "logseq.property/status", "00000002-1840-1229-0800-000000000000"]

// Works:
["<uuid>", "logseq.property/status", 77]
```

Entity ids are **not stable across graphs**, so resolve them at runtime:

```clojure
[:find (pull ?e [:db/id :db/ident])
 :where
 [?e :db/ident ?ident]
 [(contains? #{:logseq.property/status.todo :logseq.property/status.doing} ?ident)]]
```

`IdentResolver` in `@logseq-ai/core` does this and caches the result.

Deadline and scheduled are `datetime` properties — plain **epoch milliseconds**
(this project writes UTC midnight, matching Logseq's own `journal-day->utc-ms`).

## Property creation permissions

`upsertBlockProperty` behaves differently depending on whether the property
already exists:

- **Setting a value on an existing property** — always allowed, any ident.
  This is why built-ins like `:logseq.property/status` can be written.
- **Creating a new property** — only inside the caller's own namespace.
  Over HTTP there is no real plugin identity, so new properties land under
  `:plugin.property._test_plugin/`. Attempting anything else fails with
  `"Plugins can only upsert its own properties"`.

Pre-creating a property in the Logseq UI gives it a cleaner ident.

### A discarded property write still reports success

`upsertBlockProperty` returns `{"success": true}` whether or not the value was
stored. When the property could not be created, nothing lands and nothing
complains — the page simply keeps its old value.

The only reliable check is to read the property back after writing.
`updatePageProperties` does this and returns the keys that did not take in
`unwritten`; `update_page_properties` reports them as an error rather than a
checkmark.

## `insertBatchBlock` does not resolve page references

This is the one to watch for, because the damage is invisible in the UI.

Given a block whose text contains `[[Some Page]]`, the single-block editor calls
(`appendBlockInPage`, `insertBlock`) parse the reference, create the target page
if it is new, and store a real `:block/refs` entry. **`insertBatchBlock` does
not.** It rewrites the markup to `[[<fresh-uuid>]]` and never transacts the
entity that uuid names, so the block ends up with:

- text that renders as a link,
- no `:block/refs` at all,
- a uuid resolving to nothing.

Backlinks, `find_related_pages` and any `:block/refs` query silently skip it. To
confirm on a graph:

```clojure
;; Blocks whose text links somewhere but that have no refs
[:find ?t
 :where
 [?b :block/title ?t]
 [(clojure.string/includes? ?t "[[")]
 (not [?b :block/refs _])]
```

Re-checked on Logseq 2.0.4 (2026-12-08). `insertBatchBlock` goes through the
paste path (`insert-block-tree` → `paste-blocks`), which re-parses each block as
Markdown, so:

- **Writing the reference by uuid does not help.** `[[6aaab64e-…]]` is
  re-parsed as a page *title* and rewritten to a fresh dangling uuid, exactly
  like `[[Some Page]]`. Resolving titles to uuids before a batch write is
  therefore not a fix.
- **`#tag` fails the whole call** with `DB write failed with invalid data`.
- **`((block-uuid))` keeps its text but gets no `:block/refs` edge.** The
  single-block inserts do not add it either; only re-saving the block with
  `updateBlock` does (see [Block references need a second save](#block-references-need-a-second-save)).
- Markdown links such as `[#label](https://…)`, inline code, and `## headings`
  batch fine.

A block corrupted this way cannot be repaired by re-saving its text: the text
already names the fresh uuid. Rewrite it from the original content instead.

`createBlocks` in `@logseq-ai/core` works around this: if any node in the tree
contains reference markup (`[[`, `((`, or a `#tag`), it writes the tree one
block at a time with `insertBlock`, after resolving `[[Title]]` to `[[uuid]]`.
Trees without references still take the fast batch path. Page references and
tags written this way get real edges; block references get theirs from a
second save, described next.

## Block references need a second save

`appendBlockInPage`, `prependBlockInPage` and `insertBlock` store a block
containing `((block-uuid))` with the text intact but **no `:block/refs` edge**
to the referenced block. The reference renders, but the referenced block shows
no backlink, and `get_block_backlinks` or any `:block/refs` query misses it.
`[[page]]` references and `#tags` in the same block do get their edges.
(Verified on Logseq 2.0.4 for `appendBlockInPage` and `insertBlock`. In the
bundled source `appendBlockInPage` and `prependBlockInPage` both delegate to
the API's `insert_block`, so the prepend variant shares the behaviour.)

Saving the block again with the same text adds the edge:

```json
{ "method": "logseq.Editor.updateBlock", "args": ["<block-uuid>", "See ((<target-uuid>))"] }
```

`LogseqOperations` does this in one place (`linkBlockRefs`). Every
single-block write path re-saves a block straight after its insert when its
text holds a `((uuid))` reference, before any tags or properties are applied:
`createBlock`, the per-block path of `createBlocks` and `insertBlockTree`,
`prependBlock`, and a new page's initial `content` - and through them
`append_to_today`, `create_task` and template instantiation. The re-save sends
the exact text that was inserted, with `[[Title]]` already resolved to
`[[uuid]]`. Blocks without a block reference cost no extra request. Only
Logseq's own block-reference form counts: `((` + a uuid + `))`, nothing else
inside the parentheses.

If the re-save fails, the error names the block, which is already written.
Re-save it with `update_block` and the same text rather than creating it again.

In the bundled source, `updateBlock` goes through the editor's
`save-block-if-changed!`, which skips a save whose text equals the block's
current title. The live check above still showed the edge being added, but
this is the first thing to re-test if backlinks go missing after a Logseq
upgrade.

## Child inserts land *before* existing children

`insertBlock` and `insertBatchBlock` with `sibling: false` place the new
blocks at the *top* of the parent's children, not the bottom. A parent filled
in several calls therefore builds its section in reverse, and appending a
batch under an already-populated heading prepends it.

To actually append, anchor on the parent's **last child** with
`sibling: true`. The last child is cheap to find because `:block/order` is a
fractional index that sorts lexically:

```clojure
[:find ?uuid ?order
 :where
 [?p :block/uuid #uuid "<parent-uuid>"]
 [?c :block/parent ?p]
 [?c :block/uuid ?uuid]
 [?c :block/order ?order]
 (not [?c :logseq.property/deleted-at _])]
```

`createBlocks`, `create_block` and `insertBlockTree` in `@logseq-ai/core` do
this re-anchoring automatically.

## `moveBlock`: three placements, and silent refusals

`logseq.Editor.moveBlock(srcUuid, targetUuid, opts)` moves a block together
with its children. Reading the bundled source (Logseq 2.0.4:
`logseq.api.editor/move_block` → `frontend.handler.dnd/move-blocks` →
`logseq.outliner.core/move-blocks`), `opts` selects one of three placements:

| `opts`             | Where `src` lands                                               |
| ------------------ | --------------------------------------------------------------- |
| `{}`               | Next sibling of `target`                                        |
| `{children: true}` | **First** child of `target` (a page uuid works as `target`)     |
| `{before: true}`   | First child of `target`'s **parent** - the top of the sibling list, *not* directly before `target` |

`before` wins if both flags are set. There is no "last child" placement and no
"directly before" placement; both have to be built from the other two:

- directly before `T`: after `T`'s previous sibling, or `{children: true}` on
  `T`'s parent when `T` is the first child;
- last child of `P` (or end of a page): after `P`'s current last child, or
  `{children: true}` on `P` when it has none.

When moving across pages, the block's children follow it: the outliner rewrites
their `:block/page`.

**The API skips a move it will not make, with no error.** All of these return
success and change nothing:

- either uuid is unknown (the handler checks that both blocks loaded and quietly
  returns otherwise);
- the target is inside the moved block's own subtree, or is the block itself;
- the block is already in the requested place.

Sibling anchors also need care: property values are stored as blocks among
their owner's children (`:block/parent` is the owner, with
`:logseq.property/created-from-property` set). Moving a block "after" one makes
the moved block a property value of the parent, so anchors must be ordinary
content blocks. Deleted blocks are moved to a hidden built-in page titled
"Recycle" (root marked `:logseq.property/deleted-at`), which is not a sensible
place to move into or out of.

`moveBlock` in `@logseq-ai/core` (the `move_block` tool) checks both ends
before writing - existence, the subtree rule, recycled blocks and property
values - uses only the `{}` and `{children: true}` placements with
content-block anchors, and reads the destination page's outline back to
confirm the block's parent and position. Not yet confirmed against a live
graph: that the HTTP call returns only after the move is applied, so an
immediate read-back sees it.

## There is no `[[Page|label]]` syntax

Piped links are a Roam convention. Logseq stores the whole string — pipe and
label included — as the page title, which produces a dangling reference rather
than an error. Use `[[Page]]`, or `[label]([[Page]])` for different link text.

## Block text is accepted as-is, whatever it says

This is the theme behind several of the gotchas above: Logseq validates almost
nothing about block text. Markup it no longer understands is stored verbatim,
the write reports success, and the mistake only shows up when someone looks at
the block — or, worse, when a query that should have matched it doesn't.

`validation/block-content.ts` in the MCP server rejects the known-silent cases
before they reach the graph, on every tool that accepts block text
(`create_block`, `create_blocks`, `create_page`, `update_block`,
`append_to_today`, `create_task`, and template variable values, which are
substituted into block text):

| Rejected                    | What Logseq does with it                              |
| --------------------------- | ----------------------------------------------------- |
| `[[Page\|label]]`           | Stores the whole string as a page title; ref dangles   |
| Unbalanced `[[`             | Stores literal text; no link, no ref                   |
| `[#A]`                      | Creates a tag literally named `A]`                     |
| Leading `TODO `/`DOING `…   | An ordinary block whose text starts with "TODO"        |
| `- item` / `1. item` lines  | One block containing the markers; no bullets           |
| Two headings, or a heading plus body text | One block; the outline is lost         |
| `key:: value`               | Literal text; no property entity                       |
| Empty / whitespace-only     | An empty block                                         |

Text inside a fenced code block is exempt from all of it — that is the one
place the markup is meant literally. Multi-line prose is fine; it is list and
heading *structure* that has to be split across blocks.

## Deleted content lives in a recycle bin

`deletePage` does **not** erase anything. It stamps
`:logseq.property/deleted-at` and hides the page. Consequences:

- Raw Datalog queries still return deleted pages and their blocks. Filter with
  `(not [?p :logseq.property/deleted-at _])`.
- **Deleting a page does not touch its blocks.** A block-only filter still
  surfaces content from deleted pages — join to the page and filter that too.
- `logseq.Editor.getPage("Some Name")` can resolve to a recycled page, shadowing
  a live page created later under the same title.
- `logseq.Editor.createPage` resolves the title *before* creating and returns
  whatever it finds — including a recycled page, which it will not replace. So
  **you cannot reuse a title held by a page in the recycle bin.** Restore it,
  rename it, or erase it for good (below).

`LogseqOperations` covers the escape hatches: `listDeletedPages` shows the bin,
`restorePage` removes the `deleted-at` stamp (and reads it back — the removal
reports success even when discarded), and `renamePage` resolves the old title
to the live page's uuid itself (so a recycled twin cannot be renamed by
mistake), refuses a new title held by a live *or* recycled page, then verifies
the rename by re-reading the page.

### Erasing a recycled page for good

`logseq.Editor.deleteRecycledPagePermanently(idOrTitle)` erases a page that is
in the recycle bin (read from the 2.0.4 source; **not yet verified live**). It
is `logseq.api.editor/delete_recycled_page_permanently` (the HTTP server turns
`logseq.Editor.fooBar` into `logseq.api.foo_bar`) and runs the outliner op
`:recycle-delete-permanently`, the same as the recycle bin's Delete button:

- It looks the page up with `<get-block`, so a title can resolve to a live page
  of the same name. Pass the uuid.
- It does nothing and answers `null` unless the fetched page is recycled
  (`ldb/recycled?`); otherwise it answers `true` once the op has run. The
  worker re-checks `deleted-at` on the page itself and silently skips
  anything else, so read the graph back rather than trusting the answer.
- `logseq.outliner.recycle/permanently-delete!` retracts the page, every block
  on it, and every page nested under it through `:block/parent` (with their
  blocks), plus the property history, views and reactions that point at them.
  References to the page were already turned into plain text when it was
  deleted.

**Nested pages are erased although nothing marks them deleted.** Namespace
pages (`page-with-parent-and-order` makes "Projects" the `:block/parent` of
"Alpha" for "Projects/Alpha") and pages outlined in the Library hang off
another page through `:block/parent`. `recycle-page-tx-data` stamps
`deleted-at` and re-parents only the deleted page itself; the pages under it
keep it as their parent and get no stamp. Logseq's own `ldb/recycled?` and
`ldb/hidden?` walk the parent chain, so the UI hides them (and `deletePage` on
one fails with "Built-in page cannot be deleted" while its parent is in the
bin). Every lookup in this library checks the entity's own `deleted-at`, so
they still count as live here. The permanent delete collects them with
`page-tree-ids` -> `page-descendants`, which follows `:block/_raw-parent`
filtered by `ldb/page?` and never checks `recycled?`, and retracts them all.
`purgePage` therefore walks `:block/parent` breadth-first (one query per level)
before purging, refuses and names what it finds, and erases them only when the
caller passes `includeNestedPages: true`, returning them in `nestedPages`.

**Unverified for tags and properties.** The 2.0.4 source contradicts the live
observation that `deletePage` recycles tags and properties: `outliner.page/delete!`
hard-retracts them with `build-page-retract-tx`, which also retracts every
value datom of a property (`d/datoms :avet ident`) and resets the
`:logseq.property.class/extends` of child tags to `:logseq.class/Root`. If a
tag or property does sit in the bin, `permanently-delete-tx-data` does none of
that cleanup: it only retracts the entity, its page blocks and nested pages. A
purged property could then leave value datoms behind under an ident with no
schema entity, and child tags could lose their parent instead of falling back
to Root. Live integration testing still has to purge a recycled property that
has values and a recycled tag that has child tags, then look for leftover
datoms. If any remain, `purgePage` should refuse tags and properties or clean
them up first.

Logseq also erases recycled entities by itself: `recycle/gc!` retracts anything
whose `deleted-at` is older than 30 days, run at most once a day on a
transaction.

`LogseqOperations.purgePage` resolves a title to the one recycled holder (a
live page sharing the title is skipped, several recycled holders are refused
as ambiguous), refuses anything not in the bin, refuses nested pages unless
told to include them, passes the uuid, then checks that no entity carries the
uuid any more. After a timeout it looks again once after the read-back grace
period before reporting the page as still there, and even then says the purge
may still be queued. A page refused for not being in the bin is checked for a
recycled ancestor (one query per `:block/parent` level): `deletePage` would
refuse such a page, so the refusal names the ancestor to purge with
`includeNestedPages: true` or to restore, instead of saying "delete it first".
The purge also drops every cached `[[Title]]` lookup whose value is one of the
erased uuids. That cache is keyed by the ref text the caller wrote, which for a
namespace page is the full path ("projects/alpha" for the page titled "Alpha"),
so it has to be cleared by uuid, not by title.

## Renaming pages, tags and properties

`logseq.Editor.renamePage(uuid, newTitle)` takes the page **uuid**. Passing
the title, as the 1.x API did, fails with `"Invalid page uuid"`
(`page-handler/rename!` checks `uuid-string?`). The rename is an ordinary
`save-block` of `:block/title`, which also rewrites `:block/name`.

Tags (classes) and properties are page entities in DB graphs — they have a
`:block/name` and `:block/title` — so the same call renames them. Verified on
2.0.4: the ident (`:user.class/…`, `:user.property/…`) and every stored value
are kept; only the title changes.

Titles are **not unique across kinds.** Logseq's
`validate-unique-by-name-and-tags` only compares entities that share a tag:

- ordinary pages are unique by `:block/name` among top-level pages (or within
  the same parent), but `Apple #Company` and `Apple #Fruit` may coexist;
- tags are unique by exact title among tags;
- properties are unique by exact title among properties, except that a user
  property may share a built-in's title (e.g. a user `Status`).

So a page `Book` and a tag `Book` can both exist, and `[?p :block/name "book"]`
matches both. Tell them apart by `:block/tags`: `:logseq.class/Tag` for tags,
`:logseq.class/Property` for properties, `:logseq.class/Journal` for journals.
The uniqueness check skips recycled entities (read from the source; not
verified live), unlike `createPage`, which resolves the title first.

Logseq does **not** stop a rename of a built-in page, tag or property, even
though it finds some built-ins by title (`library?` checks for the title
`Library`). Titles containing `#` or `/`, blank titles and journal-like titles
on non-journal pages are refused by `logseq.outliner.validate`.

`LogseqOperations.renamePage` resolves the title (or accepts a uuid), refuses
a title shared by several live entities instead of guessing, refuses
built-ins, and drops its cached title lookups after the call.

## `getPageData` flattens the block tree

`logseq.Editor.getPageData` builds a block tree internally and then strips
`:block/children` on the way out, so **every nested block is lost**. Only
top-level blocks come back.

Use `logseq.Editor.getPageBlocksTree` when you need the hierarchy.
(`getPageData` is still useful for page-level properties and for its clean
"not found" error.)

## Background throttling

If the Logseq window is minimized or on another virtual desktop, Chromium
throttles the timers Logseq's internal request queue depends on. Symptoms:

- Requests hang and the connection is dropped — the client sees an **empty
  response body**, not an HTTP error.
- Queued writes may all execute at once later, when the window regains focus.

This affects any API that resolves a block through `db-async/<get-block`:
`getPage`, `getBlock`, `createPage`, `updateBlock`, `upsertBlockProperty`, and
friends. Pure query paths (`datascriptQuery`, `getAllPages`) are unaffected.

`LogseqClient` reports this as a timeout with an actionable message. There is no
workaround beyond keeping the Logseq window visible.

## No server-side pacing

Logseq's HTTP server (Fastify in the Electron main process, `electron.server`
in the bundle) forwards each request to the app window over IPC as soon as it
arrives: `api-handler!` calls `invoke-logseq-api!`, which sends
`:invokeLogseqAPI` and waits for the matching sync reply. Only a CORS plugin
and the token pre-handler are registered; there is no queue, concurrency limit
or rate limit on that path, so a burst of requests from several callers all
lands on the app at once and Logseq becomes sluggish.

`LogseqClient` paces requests itself: consecutive request starts are at least
`minRequestIntervalMs` apart (default 100 ms; `LOGSEQ_MIN_REQUEST_INTERVAL_MS`
for the MCP server), across concurrent callers and including retries.

## Search results

`logseq.App.search` returns pages and blocks in one array:

```json
{ "blocks": [ { "uuid": "...", "title": "...", "page?": true } ], "hasMore?": false }
```

- Pages are flagged with `"page?": true`; there is no separate `pages` array.
- Matched substrings are wrapped in `$pfts_2lqh>$...$<pfts_2lqh$` markers, which
  must be stripped before display.

## Datalog queries

Logseq uses Datascript. Useful patterns for DB graphs:

```clojure
;; User content pages (excludes journals, tags, properties, built-ins, deleted)
[:find ?title
 :where
 [?p :block/title ?title]
 [?p :block/tags ?c]
 [?c :db/ident :logseq.class/Page]
 (not [?p :logseq.property/deleted-at _])
 (not [?p :logseq.property/built-in? true])]

;; Open tasks with their status
[:find (pull ?b [:block/uuid :block/title {:logseq.property/status [:db/ident]}])
 :where
 [?b :block/tags ?c]
 [?c :db/ident :logseq.class/Task]]

;; Journals by date (YYYYMMDD integer)
[:find ?title ?day
 :where
 [?p :block/journal-day ?day]
 [?p :block/title ?title]]
```

### Query parameters are not supported over HTTP

`:in` bindings are dropped by the HTTP bridge — this returns nothing:

```json
{ "method": "logseq.DB.datascriptQuery",
  "args": ["[:find ?t :in $ ?n :where [?p :block/name ?n] [?p :block/title ?t]]", "matroid"] }
```

Inline values into the query text instead, and **escape them** (see
`escapeQueryString` / `assertUuid` in `@logseq-ai/core`). An unescaped quote in
a page title turns into a syntax error or, worse, a query that quietly matches
the wrong thing.

### JSON serialization of query results

- `:block/*` attributes lose their namespace: `:block/title` → `"title"`.
- Other namespaced attributes keep it: `":logseq.property/status"`.
- Pulled refs become objects: `{"ident": ":logseq.property/status.doing"}`.
- `:db/ident` → `"ident"`, `:db/id` → `"id"`.

## Batch writes: `upsertNodes`

`logseq.Editor.upsertNodes(operations, opts)` creates pages, blocks, tags and
properties in one transaction. Schema:

- `operation`: `"add"` | `"edit"`
- `entityType`: `"block"` | `"page"` | `"tag"` | `"property"`
- `id`: correlation key for new entities; the block uuid for `edit`
- `data.title`: required on every `add`
- `data.page-id`: required for `add block` — a page uuid, or the `id` of a page
  created in the same call
- `data.tags`: class uuids to apply to a new block

`opts` accepts `{"dry-run": true}`. The call returns a human-readable summary
(`"Added: {:page 1, :block 2}."`) and **not** the created uuids — look entities
up by title afterwards if you need them. Editing pages, tags or properties is
not supported yet.

## Error semantics

| Situation                  | Response                                  |
| -------------------------- | ----------------------------------------- |
| Page not found (`getPage`) | `200` with `null`                         |
| Handler threw              | `500` with `{"error": "..."}`             |
| Invalid tool arguments     | `500` with a malli validation message     |
| Missing/invalid token      | `401`                                     |
| Window backgrounded        | Connection dropped, **empty body**        |
| Logseq not running         | Connection refused                        |

## Other notes

- **Page names are case-insensitive.** `:block/name` is the lowercased lookup
  key; `:block/title` is what to display.
- **Prefer UUIDs over `:db/id`.** Entity ids are not stable across sessions.
- **`##` heading markup is absorbed.** Creating a block with `"## Section A"`
  stores the title as `"Section A"` plus a heading property.
- **`:block/order` is a fractional index** (`"a0"`, `"a1"`, `"b1V"`). Sort
  lexically to recover document order.
- **Bulk operations can lag the UI.** Prefer `insertBatchBlock` over repeated
  `insertBlock` calls — but not for content containing `[[refs]]`, `((block
  refs))` or `#tags`, see above.

## Migrating from file graphs

This project targets DB graphs only. `LogseqOperations` calls
`checkCurrentIsDbGraph` once and raises a clear error on a file graph rather
than returning silently empty results.

If you need file-graph support, the queries in `packages/core/src/operations/`
would need `:block/content` / `:block/marker` variants selected at runtime.

## Resources

- [Logseq Plugin API docs](https://plugins-doc.logseq.com/)
- [`@logseq/libs` on npm](https://www.npmjs.com/package/@logseq/libs) — the
  `0.3.x` line ships the DB-graph guides under `guides/`
- [Datascript](https://github.com/tonsky/datascript)
