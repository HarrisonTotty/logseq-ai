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

The same goes for `upsertProperty(key, schema, opts)`: it always creates
`:plugin.property._test_plugin/<key>`, and on an existing **user** property it
fails with `"Plugins can only upsert its own properties"`. Those plugin
properties are where stray `_test_plugin` properties in a graph come from.

### Creating user properties: `upsertNodes`

`upsertNodes` goes through Logseq's EDN import path instead, which mints
user idents (verified on 2.0.4):

```json
["logseq.Editor.upsertNodes", [
  [{"operation": "add", "entityType": "property",
    "data": {"title": "Nickname", "property-type": "default",
             "property-cardinality": "one"}}],
  {}
]]
```

- Creates `:user.property/<normalized title>-<random suffix>`. The suffix is
  random every time, so the call never collides with an existing ident — and
  will happily create a **second** property with a title that is already
  taken. Check for the title first.
- `property-type` is one of `default` (text), `number`, `date`, `datetime`,
  `checkbox`, `url`, `node` (Logseq also knows `asset`). **An unknown type is
  silently ignored** and a text property is created (`ops->properties` only
  sets `:logseq.property/type` for types in `user-built-in-property-types`).
- `property-cardinality` is `"one"` or `"many"`; `checkbox` and `datetime`
  cannot be many (`cardinality-property-types`).
- `id` is optional for properties; it only correlates pages with the blocks
  added to them in the same call.
- A title that is a uuid string is read as a reference to an **existing**
  property, not as a name — never pass one.
- Titles are validated like page titles: not blank, no `#` or `/`, and not
  starting with `[[`.
- The result is a summary string such as `"Added: {:property 1}."`, with no
  ident or uuid, so look the property up by title afterwards.

`LogseqOperations.createUserProperty(title, {type, cardinality})` does all of
this: it refuses titles a live user property already has, creates the
property, reads it back by title and checks the stored type and cardinality.
`update_page_properties`, `create_page`, `create_block` and `update_block` use
it for unknown property titles and never fall back to `upsertProperty`.

### Resolving a property title

Several properties can share a title: Logseq keeps property titles unique
only case-sensitively, lets a user property reuse a built-in's title, and
plugin-namespace properties sit alongside user ones. Title lookups here are
case-insensitive and pick a **user** property first, then a built-in, then
anything else, then a plugin one. Two candidates of the same kind (that do not
differ in exact case) are refused as ambiguous; pass the `:db/ident` instead.
Properties in the recycle bin are ignored. A key that contains `/` or starts
with `:` is read as an ident; if no property has it, the write is refused
rather than creating a property with that title (Logseq refuses `/` in titles
anyway).

### A discarded property write still reports success

`upsertBlockProperty` returns `{"success": true}` whether or not the value was
stored. When the property could not be created, nothing lands and nothing
complains — the page simply keeps its old value. Properties are now resolved or
created before any value is written, so an unwritten key means the value
itself did not take or did not read back as sent.

The only reliable check is to read the property back after writing.
`updatePageProperties` does this (see [Reading values back](#reading-values-back))
and returns the keys that did not take in `unwritten`; `update_page_properties`
reports them as an error rather than a checkmark.

### Writing typed values

`upsertBlockProperty(uuid, ident, value, opts)` converts a value itself, from
the property's type. Read from the 2.0.4 source (API `set-block-properties!`,
outliner `set-block-property!`, `convert-ref-property-value`,
`batch-set-property!`) unless marked verified:

| Type | What to send | What a wrong value does |
|------|--------------|-------------------------|
| `node` | the target's `:db/id`, or a list of them (**verified**) | a title string goes to `find-or-create-property-value` and is stored as a new *text value block*, not a link |
| `date` | the journal page's `:db/id` (`date` is a ref type like `node`) | as for `node` |
| `default` (text), `url` | a string; it becomes a value block with the text in `:block/title` | a whole number is read as a `:db/id` (the `(integer? v)` branch) and links whatever entity has it |
| `number` | a number; the API routes it through `batch-set-property!` with `entity-id? false`, so it is stored in a value block's `:logseq.property/value` | |
| `checkbox` | a boolean; not a ref type, stored as is | |
| `datetime` | epoch milliseconds as a number; not a ref type, stored as is | anything else, an ISO date string included, fails validation (`:datetime [:fn … number?]` in `built-in-validation-schemas`) |

- A `null` value removes the property (`(nil? value')` in the API's
  `set-block-properties!` calls `remove-block-property!`). `JSON.stringify`
  turns `Infinity` and `NaN` into `null`, so a non-finite number clears the
  property instead of failing; `parseElement` refuses those first.

- A **single-valued** property refuses any array, even one with a single
  element: "Property … has cardinality `one` but passed multiple values".
- A **many-valued** property gets each element of an array written separately,
  each *added* to the stored values. `{reset: true}` (`reset-property-values`)
  removes the property first, so the values end up as the ones sent.
- A node cannot be its own value ("Can't set this block itself as own property
  value"). Logseq raises it as a notification-type error, which an HTTP caller
  may not see, so `writeProperties` refuses it first. The check
  (`throw-error-if-self-value`) runs for every ref type, so a journal page
  given its own date as a `date` value is refused too.
- Every write of a `default` or `url` value creates a new value block, even
  when the same text is already stored (`find-or-create-property-value` calls
  `create-property-text-block!` for those types without looking for an
  existing one). So a value block's id says nothing about whether the value
  changed; `updatePageProperties` counts a text, url or number property as
  changed only when its text differs.
- `createJournalPage("YYYY-MM-DD")` reads a date-only string as that exact
  calendar day in every time zone (`journal-page-input->yyyy-mm-dd`) and
  returns the existing journal if there is one.

The operations layer (`packages/core/src/operations/property-values.ts`) does
the conversion before writing: node values are resolved to existing pages by
title (`:block/name`), `[[Title]]` or uuid, never created; dates are looked up
by `:block/journal-day` and their journal pages created if missing; checkboxes
and numbers are parsed; text gets numbers as strings. A node property's allowed
tags (`:logseq.property/classes`) are enforced here - a page qualifies through a
tag that extends an allowed one, at any depth - because nothing in the write
path checks them. Every value is resolved before the first write, and
`create_page` / `create_block` / `update_block` do it before the page, block or
text changes. Types outside the user set (`page`, `class`, ... as used by
`:block/alias` and `:block/tags`) are passed through unchanged, without `reset`.

### Reading values back

`getPageProperties` is not a usable read-back **(source)**: it goes through
`into-readable-db-properties`, which is `readable-properties` with
`{:original-key? true :key-fn str}`, so its keys are ident strings
(`":user.property/team-Ab3k9QpZ"`) rather than titles, and ref values are
flattened to their title or value (`property-value-content`).

`updatePageProperties` reads written properties back with Datalog instead,
one query for ref types and one for scalars:

```clojure
[:find ?a-str ?v ?title ?value
 :where
 [?e :block/uuid #uuid "…"]
 [?e ?a ?v]
 [(str ?a) ?a-str]
 [(contains? #{":user.property/team-Ab3k9QpZ"} ?a-str)]
 [(get-else $ ?v :block/title "") ?title]
 [(get-else $ ?v :logseq.property/value "") ?value]
 (not [?v :db/ident :logseq.property/empty-placeholder])]
```

With `?e` bound first, `[?e ?a ?v]` is an index lookup on that entity's own
datoms, and comparing `(str ?a)` works for any ident. A value block keeps text
in `:block/title` and numbers in `:logseq.property/value`
(`build-property-value-block`). Node and date values are compared by the
`:db/id` they were resolved to, so two pages sharing a title are not confused,
and `[[MLOps]]`, `mlops` and the page's uuid all count as the stored "MLOps".
**Unverified live:** the variable-attribute pattern over HTTP, and whether a
text value containing `[[links]]` reads back with its links rewritten to
`[[uuid]]` form (which would report it as unwritten).

Each ident goes into the `#{…}` set once, even when two keys of one call
name the same property (`Team` and `team`): `datascriptQuery` parses the query
with `cljs.reader/read-string`, and the EDN set reader throws "Set literal
contains duplicate key" on a repeat (`read-set` in tools.reader) **(source)**.
The same goes for every set literal built into a query.

## Tag and property schema

Behaviour the schema tools (`list_tags`, `create_tag`, `update_tag`,
`list_properties`, `create_property`, `update_property`, `delete_property`,
`add_tags`, `remove_tags`) rely on. Verified
live on 2.0.4 unless marked **(source)**: read from the 2.0.4 app bundle
but not yet exercised over HTTP.

### Creating a tag

- `createPage(title, {}, {"class": true, "redirect": false})` creates a tag
  with a `:user.class/<Title>-<suffix>` ident. `createTag(title)` creates
  `:plugin.class._test_plugin/<Title>` instead, so it is not used.
- **(source)** `createPage` looks the title up first and returns whatever
  already holds it, unchanged: a content page stays a content page, and no
  tag is made. Check the title is free (live *and* recycled) before calling.
- **(source)** `createPage` parses the title: a title containing `" #"` is
  read as a tagged page (`"Foo #bar"` makes `Foo` tagged `#bar`),
  `[[Foo]]` loses its brackets, and any other `#` is refused ("Page name
  can't include \"#\""). `create_tag` refuses `#` and `[[` anywhere in a
  title and compares the title it reads back with the one requested.

### Parents: `addTagExtends` / `removeTagExtends`

- `addTagExtends(tagUuid, parentUuid)` replaces the default parent, Root.
- **(source)** It *adds* a parent; Root goes because Logseq normalizes
  `:logseq.property.class/extends` by retracting any existing parent that is
  an ancestor of the new one. Adding `Agent` and then `Person` (which extends
  `Agent`) therefore leaves only `Person` - the tag still inherits from
  `Agent`. Read-backs should accept a requested parent that is an ancestor of
  a stored one.
- **(source)** `removeTagExtends(tagUuid, parentUuid)` removes one parent;
  removing the last one sets Root again. A built-in tag's parents can't be
  changed ("Built-in tag's extends can't be modified").

### Attached properties, allowed tags and descriptions

These are ordinary property values on the tag or property entity, written
with `upsertBlockProperty`:

| What | Entity | Key | Value |
|---|---|---|---|
| Properties attached to a tag | tag | `logseq.property.class/properties` | `[propertyDbId, ...]` |
| Allowed tags of a node property | property | `logseq.property/classes` | `[tagDbId, ...]` |
| Description | tag or property | `logseq.property/description` | `"text"` |

- `addTagProperty(tag, property)` fails with "Not a valid tag" (it looks the
  tag up with `<get-case-page`); use the `class/properties` write instead.
- **(source)** An array value is written one element at a time, and each
  element is *added* to a many-valued property - nothing is taken away. A
  fourth argument `{"reset": true}` removes the stored values first, in the
  same transaction (`reset-property-values`). `removeBlockProperty(uuid, key)`
  clears a list or a description.
- The tools write a list that only grows without `reset` (correct whether
  Logseq adds or replaces) and use `reset` only when a list loses entries.
  Stored ids of recycled entities are kept in rewritten lists.
- A description is a text value, so it lives in a value block:
  `[?e :logseq.property/description ?d] [?d :block/title ?text]`.

### A user property's type and cardinality can't be changed over HTTP

- `upsertProperty` on a user property fails with "Plugins can only upsert its
  own properties".
- `upsertBlockProperty(uuid, "logseq.property/type", ...)` fails: the value
  must be a keyword, which JSON cannot carry.
- **(source)** `:db/cardinality` is a datascript attribute, not a property
  entity, so `upsertBlockProperty` cannot write it either.
- **(source)** Logseq itself refuses a type change once anything holds a
  value: `upsert-property!` throws "This property's type can't be changed
  because it has existing data" when any datom uses the property's ident.

`update_property` therefore changes type or cardinality by **replacing** the
property, and only while nothing holds a value for it (recycled nodes
included) and it has no closed values (choices), which the API cannot
recreate:

1. rename the old property out of the way:
   `renamePage(oldUuid, "<title> (replaced <timestamp>)")`, and read it back;
2. create the replacement under the original title with `upsertNodes`;
3. copy the description and (for node properties) the allowed tags;
4. add the new id to the `class/properties` of every tag that listed the
   old one, without `reset`, so nothing else on the list is rewritten (a
   built-in tag such as Task may list a user property too);
5. `deletePage(oldUuid)` - **(source)** `deletePage` accepts a uuid as well
   as a title.

The new property has a new ident and uuid. The read-back checks each of those
tags: it must list the new property and otherwise the same live properties
as before. Checking for the old id is not enough: per the source below, the
delete removes the old id from every list, so a dropped re-attach would leave
a tag with neither property. Values are checked with
`[:find (count-distinct ?e) :where [?e :user.property/<name>-<suffix> _]]`.

**(source, conflicts with the live check)** The 2.0.4 outliner's page
`delete!` says "properties and tags will be hard retracted": it retracts the
entity (`:db/retractEntity`, which also drops every ref to it, such as a
tag's `class/properties` entry) and every value datom of a property, and
points child tags of a deleted tag back at Root, instead of moving them to
the recycle bin. Checked live (2026-12-08), `deletePage` on a tag or a
property stamped `:logseq.property/deleted-at` and kept the title reserved,
like a page (see
[Deleted content lives in a recycle bin](#deleted-content-lives-in-a-recycle-bin)).
Renaming before deleting frees the title either way; which one happens still
needs a live test.

### Deleting a property

There is one call per namespace that Logseq accepts:

- A **user** property: `deletePage(propertyUuid)`. `removeProperty` refuses it
  ("Plugins can only remove their own properties").
- A **plugin-namespace** property: `removeProperty(name)`. **(source)** A
  qualified name such as `plugin.property._test_plugin/rating` is used as the
  ident as-is (`get-db-ident-from-property-name`); an unqualified one is put
  in the caller's own namespace, so `delete_property` passes the full ident
  without the colon. Logseq then only checks that the namespace starts with
  `plugin.property.`, and deletes through the same page `delete!` as
  `deletePage`. An unknown name returns nothing and raises nothing.

Both end in the outliner page `delete!`, so the conflict described above
(hard retraction per the source, recycle bin per the live check) applies.
`delete_property` handles either. After the delete, the property must be
gone from the live properties, and

```clojure
[:find ?deleted
 :where
 [?p :block/uuid #uuid "<property uuid>"]
 [(get-else $ ?p :logseq.property/deleted-at false) ?deleted]]
```

tells the two apart: a timestamp means recycled, so the title stays reserved
until the property is restored or permanently deleted, and no row means
erased. The result reports which.

Values come first. `delete_property` refuses while any entity, recycled ones
included, holds a value, unless `force` is set. With `force` it calls
`removeBlockProperty(nodeUuid, "user.property/<name>-<suffix>")` once per
holder and checks that none is left before it touches anything else. Holders
are found with `[?e :user.property/<name>-<suffix> ?v]`, leaving out the empty
placeholder:

- **(source)** A node can hold `:logseq.property/empty-placeholder` for a
  property, meaning "no value": the placeholder entity's id for a ref-valued
  property, the keyword itself for a scalar one (`empty-placeholder-value?`).
  Logseq writes it, for example, as the starting value of a new property
  object, and when a removed value was the property's default.
  `remove-block-property!` does nothing to a ref placeholder. The placeholder
  is therefore not counted.
  The delete deals with it: the source's hard retraction removes every datom
  that uses the property's ident (`property-pair-tx-data`). If the property is
  recycled instead, the placeholders stay on their nodes under the recycled
  ident.
- It is left out with `[(not= ?v :logseq.property/empty-placeholder)]` (the
  keyword) and
  `(not-join [?v] [?ph :db/ident :logseq.property/empty-placeholder] [(= ?v ?ph)])`
  (the entity) rather than by joining on `?v`, so a graph without a
  placeholder still reports every holder, and `?v` (a boolean for checkbox, a
  number for datetime) is never used as an entity.

Tags are dealt with before the delete:

- A user or plugin tag that lists the property gets its `class/properties`
  written without it: with `reset` when entries remain, with
  `removeBlockProperty` when none do. It is read back before the delete. It
  must not list the property and must still list its other live properties.
  A dropped detach therefore stops the call while the property is still live.
  Found after a recycling delete, it could not be repaired: the tag would list
  a recycled property, which `update_tag` cannot resolve and a repeated
  `delete_property` no longer finds.
- Built-in tags (Task, say) are not rewritten. A `reset` write removes the
  whole list before adding the entries back, and a built-in tag's list holds
  Logseq's own properties (Task: status, priority, deadline, scheduled).
  `removeTagProperty` would take off exactly one entry
  (`class-remove-property!`), but it looks the tag up with `<get-case-page`,
  the lookup `addTagProperty` fails on ("Not a valid tag"). Under hard
  retraction the entry goes with the property. Under recycling it stays,
  pointing at the recycled property, which listings skip, and the result says
  so in `notes`.

### Tagging pages and blocks: `addBlockTag` / `removeBlockTag`

- `addBlockTag(nodeUuid, tagUuid)` and `removeBlockTag(nodeUuid, tagUuid)`
  work on pages and blocks alike. `add_tags` / `remove_tags` resolve both
  sides first and pass uuids. **(source)** The tag may also be an ident or a
  title, but a bare title is first read as an ident in the caller's plugin
  namespace.
- **(source)** `addBlockTag` does nothing, and reports nothing, when the node
  does not exist (`(when (and tag block) ...)`); a tag that is not a class
  fails with "Not a tag". The write itself is
  `set-block-property! node :block/tags tagId`, whose validation refuses
  tagging a built-in entity ("Can't add tag on built-in ...") and Logseq's
  private tags (Tag, Property, Asset, Journal, Whiteboard, Pdf-annotation:
  "Can't set tag with built-in #..."); adding #Page turns a block into a page.
  Those refusals are raised as UI notifications, which need not reach an HTTP
  caller, so the tools refuse such targets and tags themselves (the built-in
  check is `:logseq.property/built-in?`) and read `:block/tags` back:
  `[:find ?t :where [?n :block/uuid #uuid "<uuid>"] [?n :block/tags ?t]]`.
- **(source)** Before that write, `addBlockTag` runs a second check that
  only notifies: `add-tag` → `<valid-tag?` → `:thread-api/validate-block-tag`
  → `validate-unique-by-name-and-tags`, which refuses a tag that another live
  page with the same title already has ("Another page named "Apple" already
  exists for tags: #Fruit"). On failure it shows the notification and
  returns nil without writing, so this too is caught only by the read-back.
  For a page, `add_tags`' read-back error mentions it as a possible cause.
  **Unverified:** the worker looks the node up as `[:block/uuid <db id>]`
  with the numeric id `add-block-tag` passes, which may find nothing, in
  which case the check never fires. The integration phase should add a tag
  to one of two same-titled pages that another already carries.
- **(source)** `removeBlockTag` retracts the one `:block/tags` datom
  (`batch-delete-property-value!`), after a validation that refuses removing
  tags from built-ins and removing private tags. Removing #Page is refused
  for a top-level page, but from a page nested under another page it turns
  the page into a block. It does not touch the node's text.
- **(source)** An inline tag is stored in a block's text as `#[[<tag uuid>]]`,
  and Logseq derives `:block/tags` from the text when the block is saved. A
  tag removed with `removeBlockTag` whose inline form is still in the text can
  therefore come back on the next edit; `remove_tags` reports that case.
- **(source)** Two live pages may share a title when they carry different
  tags ("Apple #Company", "Apple #Fruit"), so a page title can be ambiguous;
  `add_tags` / `remove_tags` refuse an ambiguous title and want the uuid.

### Counting

- Tagged nodes, for every listed tag in one query:
  `[:find ?t (count-distinct ?n) :where [?n :block/tags ?t] [(contains? #{<ids>} ?t)] ...]`.
- Property usage, for every listed property in one query: an `or-join` with
  one branch per property,
  `(and [?e :user.property/x _] [(ground ":user.property/x") ?ident])`. A
  constant attribute keeps each lookup on the attribute index; a variable one
  (`[?e ?a _]`) would scan every datom. `:block/*` attributes are not counted
  (nearly every node has them).
- Idents are inlined as keywords. Logseq builds them from
  `[0-9a-zA-Z*+!_'?<>=-]` plus a random suffix; an ident with an apostrophe
  (not an EDN symbol character) is not inlined, so its usage is left unknown.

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
  single-block inserts (`appendBlockInPage`, `insertBlock`) do not add it
  either; only re-saving the block with `updateBlock` does.
- Markdown links such as `[#label](https://…)`, inline code, and `## headings`
  batch fine.

A block corrupted this way cannot be repaired by re-saving its text: the text
already names the fresh uuid. Rewrite it from the original content instead.

`createBlocks` in `@logseq-ai/core` works around this: if any node in the tree
contains reference markup (`[[`, `((`, or a `#tag`), it writes the tree one
block at a time with `insertBlock`, after resolving `[[Title]]` to `[[uuid]]`.
Trees without references still take the fast batch path. Page references and
tags written this way get real edges; block references still do not (see
above), which `createBlocks` does not yet work around.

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
  rename it, or empty the bin.

`LogseqOperations` covers the escape hatches: `listDeletedPages` shows the bin,
`restorePage` removes the `deleted-at` stamp (and reads it back — the removal
reports success even when discarded), and `renamePage` preflights both titles
against live *and* recycled pages before calling `logseq.Editor.renamePage`,
then verifies the rename by re-reading the page.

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

The same rule applies to keyword **values** in `:find` results
(`normalize-keyword-for-json`, read from the 2.0.4 source): a keyword whose
namespace is `block`, `db` or `file`, or that has no namespace at all, arrives
as its bare name; any other keyword keeps the colon and namespace.

| Stored | Arrives as |
|---|---|
| `:default` (a property type) | `"default"` |
| `:db.cardinality/one` | `":db.cardinality/one"` |
| `:block/alias` (a built-in property ident) | `"alias"` |
| `:user.property/team-Ab3k9QpZ` | `":user.property/team-Ab3k9QpZ"` |

A bare `"alias"` is not a usable ident: `upsertBlockProperty` puts an
unqualified key in the caller's plugin namespace. Select idents as strings
instead, which Logseq's own queries do too:

```clojure
[:find ?ident ?title
 :where
 [?p :db/ident ?ident-kw]
 [(str ?ident-kw) ?ident]
 [?p :block/title ?title]]
```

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
- `data.property-type` / `data.property-cardinality`: schema of a new
  property; see [Creating user properties](#creating-user-properties-upsertnodes)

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
