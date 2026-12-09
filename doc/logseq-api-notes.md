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

### Response bodies: JSON, except for strings

The server hands each result to Fastify's `reply.send`
(`electron.server/api-handler!`). Objects, arrays, numbers, booleans and
`null` go out as JSON (`application/json`), but a **string** result goes out
as it is, labelled `text/plain; charset=utf-8`. `upsertNodes` is the method
that matters: it answers

```text
HTTP/1.1 200 OK
content-type: text/plain; charset=utf-8

Added: {:property 1}.
```

not `"Added: {:property 1}."` (verified on 2.0.4; a dry run answers
`Dry run: Added: {:property 1}.`). A client that `JSON.parse`s every body
reports a parse error for a write that landed. `LogseqClient` decodes JSON
and falls back to the raw text for a body that is not labelled JSON.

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
- The result is a summary such as `Added: {:property 1}.`, with no ident or
  uuid, so look the property up by title afterwards. It is computed from the
  operations sent, not from what was stored, and arrives as a bare
  `text/plain` body (see [Response bodies](#response-bodies-json-except-for-strings)).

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
`batch-set-property!`) unless marked verified (live on 2.0.4, 2026-12-09):

| Type | What to send | What a wrong value does |
|------|--------------|-------------------------|
| `node` | the target's `:db/id`, or a list of them, one datom per value (**verified**) | a title string goes to `find-or-create-property-value` and is stored as a new *text value block*, not a link |
| `date` | the journal page's `:db/id` (`date` is a ref type like `node`); stored as a link to the journal (**verified**) | as for `node` |
| `default` (text), `url` | a string; it becomes a value block with the text in `:block/title` (**verified**) | a whole number is read as a `:db/id` (the `(integer? v)` branch) and links whatever entity has it |
| `number` | a number; the API routes it through `batch-set-property!` with `entity-id? false`, so it is stored in a value block's `:logseq.property/value` (**verified**) | |
| `checkbox` | a boolean; not a ref type, stored as is, and `false` reads back as `false` (**verified**) | |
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
title (`:block/name`), `[[Title]]` or uuid, never created; dates given as
`YYYY-MM-DD` are looked up by `:block/journal-day` and their journal pages
created if missing, and dates given as a journal page's title
(`[[Dec 9th, 2026]]`, which is how reads render a date value) are looked up
by `:block/name` among pages that have a `:block/journal-day`, so a title in
any date format works but only for a journal that exists; datetimes given as
ISO 8601 text (`YYYY-MM-DD` as UTC midnight, or a date and time with `Z` or an
offset - the forms reads render) are converted to epoch milliseconds, and a
time without a zone is refused; checkboxes and numbers are parsed; text gets
numbers as strings. A node property's allowed tags
(`:logseq.property/classes`) are enforced here - a page qualifies through a
tag that extends an allowed one, at any depth - because nothing in the write
path checks them. Every value is resolved before the first write, and
`create_page` / `create_block` / `update_block` do it before the page, block or
text changes. Types outside the user set (`page`, `class`, ... as used by
`:block/alias` and `:block/tags`) are passed through unchanged, without `reset`.

### Reading values back

`getPageProperties` is not a usable read-back: it goes through
`into-readable-db-properties`, which is `readable-properties` with
`{:original-key? true :key-fn str}`, so its keys are ident strings
(`":user.property/team-Ab3k9QpZ"`, verified live on 2.0.4) rather than
titles, it includes bookkeeping such as `:logseq.property/created-by-ref`, and
ref values are flattened to their title or value (`property-value-content`).
Nor is it what `update_page_properties` replies with any more: the reply
lists the page's properties through the same renderer as `get_page` (keyed by
title, bookkeeping left out).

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
Verified live on 2.0.4: the variable-attribute pattern runs over HTTP (one
call setting node, date, checkbox, number, url and text properties read all
six back as changed), and a text value containing `[[links]]`
(`see [[Some Page]] here`) reads back as sent rather than as unwritten.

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
- `removeTagExtends(tagUuid, parentUuid)` removes one parent; removing the
  last one sets Root again (verified). **(source)** A built-in tag's parents
  can't be changed ("Built-in tag's extends can't be modified").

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
  same transaction (`reset-property-values`); verified: a tag's list `[A]`
  written with `reset` as `[B, C]` read back as exactly `[B, C]`.
  `removeBlockProperty(uuid, key)` clears a description (verified) or a
  list.
- The tools write a list that only grows without `reset` (correct whether
  Logseq adds or replaces) and use `reset` only when a list loses entries.
  Stored ids of recycled entities are kept in rewritten lists.
- A description is a text value, so it lives in a value block:
  `[?e :logseq.property/description ?d] [?d :block/title ?text]` (verified:
  descriptions set by `create_tag` and `update_property` read back this way).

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
5. `deletePage(oldUuid)` - `deletePage` accepts a uuid as well as a title
   (verified).

The new property has a new ident and uuid. The read-back checks each of those
tags: it must list the new property and otherwise the same live properties
as before. Checking for the old id is not enough: per the source below, the
delete removes the old id from every list, so a dropped re-attach would leave
a tag with neither property. Values are checked with
`[:find (count-distinct ?e) :where [?e :user.property/<name>-<suffix> _]]`.

**Deleting a tag or property erases it** (verified live on 2.0.4,
2026-12-09). The outliner's page `delete!` says "properties and tags will be
hard retracted": it retracts the entity (`:db/retractEntity`, which also
drops every ref to it, such as a tag's `class/properties` entry) instead of
moving it to the recycle bin. After `deletePage` on a tag and on a property,
no entity was left under either uuid or ident, and the recycle bin held no
tags or properties, so their titles are free at once. (An earlier check, on
2026-12-08, had seemed to show them recycled like pages.) The refs go too:
when `update_property` replaced a property, the delete of the old one left the
tag that had listed both with exactly the new one (verified, 2026-12-09).
**(source)** The same transaction retracts every value datom of a property
and points child tags of a deleted tag back at Root; neither was isolated
live, since `delete_property` removes values before the delete. Nothing here
handles a recycled tag or property any more: `delete_property` reports one as
an error, and `delete_page` refuses properties outright and tags that nodes
still carry unless forced (a deleted tag goes with every tagging).

### Deleting a property

There is one call per namespace that Logseq accepts:

- A **user** property: `deletePage(propertyUuid)`. `removeProperty` refuses it
  ("Plugins can only remove their own properties").
- A **plugin-namespace** property: `removeProperty(name)`. A qualified name
  such as `plugin.property._test_plugin/rating` is used as the ident as-is
  (`get-db-ident-from-property-name`; verified: `delete_property` deleted a
  plugin property this way); an unqualified one is put in the caller's own
  namespace, so `delete_property` passes the full ident without the colon.
  **(source)** Logseq then only checks that the namespace starts with
  `plugin.property.`, and deletes through the same page `delete!` as
  `deletePage`. An unknown name returns nothing and raises nothing.

Both end in the outliner page `delete!`, which erases properties (see
above). After the delete, the property must be gone from the live
properties, and

```clojure
[:find ?deleted
 :where
 [?p :block/uuid #uuid "<property uuid>"]
 [(get-else $ ?p :logseq.property/deleted-at false) ?deleted]]
```

must find no row, which is what 2.0.4 gives (verified). A row with a
timestamp would mean Logseq recycled the property instead; `delete_property`
reports that as an error rather than as success.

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
  that uses the property's ident (`property-pair-tx-data`).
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
  A dropped detach therefore stops the call while the property is still live,
  and the call can simply be repeated.
- Built-in tags (Task, say) are not rewritten. A `reset` write removes the
  whole list before adding the entries back, and a built-in tag's list holds
  Logseq's own properties (Task: status, priority, deadline, scheduled).
  `removeTagProperty` would take off exactly one entry
  (`class-remove-property!`), but it looks the tag up with `<get-case-page`,
  the lookup `addTagProperty` fails on ("Not a valid tag"). The hard
  retraction takes the entry with the property, as it takes every other ref
  to it.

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
- `removeBlockTag` retracts the one `:block/tags` datom and leaves the
  node's other tags (verified on a block). **(source)** It goes through
  `batch-delete-property-value!`, after a validation that refuses removing
  tags from built-ins and removing private tags. Removing #Page is refused
  for a top-level page, but from a page nested under another page it turns
  the page into a block. It does not touch the node's text.
- An inline tag is stored in a block's text as `#[[<tag uuid>]]` (verified),
  and **(source)** Logseq derives `:block/tags` from the text when the block
  is saved. A tag removed with `removeBlockTag` whose inline form is still in
  the text can therefore come back on the next edit; `remove_tags` reports
  that case.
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
  single-block inserts do not add one either; see
  [Block references are `[[uuid]]` in a DB graph](#block-references-are-uuid-in-a-db-graph).
- Markdown links such as `[#label](https://…)`, inline code, and `## headings`
  batch fine.

A block corrupted this way cannot be repaired by re-saving its text: the text
already names the fresh uuid. Rewrite it from the original content instead.

`createBlocks` in `@logseq-ai/core` works around this: if any node in the tree
contains reference markup (`[[`, `((`, or a `#tag`), it writes the tree one
block at a time with `insertBlock`, after resolving `[[Title]]` to `[[uuid]]`
and writing `((uuid))` as `[[uuid]]`. Trees without references still take the
fast batch path. Page references, block references and tags written this way
get real edges.

### Tags must reach Logseq by title

`#[[Big Tag]]` and `#Tag` are left as written. Logseq's parser looks a tag up
by title only (`page-name-string->map` with `:class? true` uses
`ldb/page-exists?` on the title), so `#[[<tag uuid>]]` in written text made it
mint a new tag *titled* with that uuid - `:user.class/NUM-<uuid>-<suffix>` -
and set the block's `:block/tags` to that tag alone (seen live on 2.0.4, when
this library still rewrote `#[[Title]]` to `#[[uuid]]`; whether the insert or
the re-save that followed it minted the tag was not told apart, and both run
the same parser). Given the title, Logseq finds the existing tag (or creates a
tag, not a plain page) and stores the reference as `#[[<uuid>]]` itself
(`title-ref->id-ref`). **(source)** That a multi-word `#[[Title]]` written by
title over the API gets the right `:block/tags` and no stray tag has not been
checked live yet.

## Block references are `[[uuid]]` in a DB graph

A DB graph stores and links a block reference the same way as a page
reference: `[[<block uuid>]]` in the text. Logseq's own editor writes that
form when a block is picked from `((` search (`frontend.util.ref/->block-ref`
is `page-ref/->page-ref` in 2.0.4). After every outliner write, the pipeline
rebuilds the block's `:block/refs` (`rebuild-block-refs` →
`block-content-refs`), and the text part of that comes from the `[[uuid]]`s in
the title alone (`db-content/get-matched-ids`), whatever entity each names.
`((uuid))`, the file-graph syntax, is invisible to it.

What that did to `((uuid))` written over the API (verified live on 2.0.4,
2026-12-09):

- `appendBlockInPage`, `prependBlockInPage` and `insertBlock` store the text
  but **no** `:block/refs` edge, so the referenced block shows no backlink.
- `updateBlock(uuid, sameText)` adds nothing either: the editor save
  (`save-block-if-changed!`) skips text equal to the stored title, so no
  write happens.
- A save of *changed* text can add the edge - the editor's parse finds the
  `((uuid))` - but only while the block did not have it before. The rebuild
  retracts every old ref it cannot derive itself, so the next save drops it
  again. Saving `See ((A)) x` added the edge, saving `See ((A))` after it
  removed it.

So `LogseqOperations` writes every `((uuid))` as `[[uuid]]` (lower-cased)
before it reaches Logseq: `resolvePageRefs` does it for `createBlock`, the
per-block path of `createBlocks` and `insertBlockTree`, `prependBlock` and a
new page's `content` - and through them `append_to_today`, `create_task` and
template instantiation - and `updateBlock` does it for new text. Per the
source, the insert then records the edge and later saves keep it, with no
second request; see below for what is still to be confirmed live.
Only Logseq's own block-reference form is rewritten: `((` + a uuid + `))`,
nothing else inside the parentheses.

For `[[<block uuid>]]` the parser itself adds nothing (`page-name->map`
returns nil for a uuid that names a non-page entity, so no page is created);
the edge comes from the rebuild. That `[[<block uuid>]]` written over the API
gets its edge from the insert is read from the source and **unverified live**:
check `get_block_backlinks` on the target after `create_block "See ((A))"`.

Reads turn the form back: `[[uuid]]` naming a page renders as `[[Title]]`,
and one naming a block (no `:block/name`) as `((uuid))`, which round-trips
through the write tools. Rendering a block's text as `[[Some text]]` would
read as a page link and, written back, create that page. For the same reason
a `node` property value that points at a block (writes accept block uuids)
renders as the block's first line followed by `((uuid))`, not as `[[text]]`.

The edge also makes a referenced block a `:block/refs` target of the page it
is mentioned on. Forward links (`get_page_with_context`,
`find_related_pages`) promise pages, so they only take targets with a
`:block/name` (pages, journals, tags and properties); a referenced block is
not listed by its text.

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
confirm the block's parent and position. Verified live on 2.0.4: `{}` and
`{children: true}` place the block as described (a page uuid works as the
target, for an empty page too), descendants moved to another page take its
`:block/page`, and the HTTP call returns only after the move is applied, so
an immediate read-back sees it. `{before: true}` was not exercised.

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

`deletePage` on a page or journal does **not** erase anything. It stamps
`:logseq.property/deleted-at` and hides the page. (Tags and properties are
the exception: `deletePage` erases them outright, see
[Erasing a recycled page for good](#erasing-a-recycled-page-for-good).)
Consequences:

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

Deleting also re-parents the page to Logseq's built-in, hidden **Recycle**
page (`:block/name "recycle"`, `logseq.outliner.recycle/recycle-page-tx-data`)
and records where it came from (`:logseq.property.recycle/original-parent`,
`original-page`, `original-order`).

`deletePage` reports success whatever happens: the API's `<delete!` catches
and only logs errors, and the page op declines quietly for built-ins and
hidden pages and only clears today's journal. `LogseqOperations.deletePage`
therefore resolves the title to one live page first (refusing built-ins, a
recycled page, or a title several live entities share), deletes it by uuid,
and reads it back: gone means erased (a tag), `deleted-at` means recycled,
anything else is an error. Because Logseq erases tags and properties with
every reference to them, it refuses a property (`delete_property` checks
values and tags first) and a tag that any node still carries, recycled nodes
included, unless `force` is set; the refusal names a few of those nodes.

`LogseqOperations` covers the escape hatches: `listDeletedPages` shows the bin,
`restorePage` calls Logseq's own restore, `logseq.Editor.restorePage(uuid)`
(the `:restore-recycled` op behind the bin's Restore button), and
`renamePage` resolves the old title to the live page's uuid itself (so a
recycled twin cannot be renamed by mistake), refuses a new title held by a
live *or* recycled page, then verifies the rename by re-reading the page.

### Restoring needs `restorePage`, not removing `deleted-at`

Removing the `deleted-at` stamp with `removeBlockProperty`, which this library
used to do, only undoes half of the delete. Verified live on 2.0.4: the page
lost its stamp but stayed parented to the Recycle page. It then looked live,
yet `delete_page` on it reported success and did nothing, `purge_page` refused
it as not in the bin, and `create_page` with its title returned the same
entity. `logseq.Editor.restorePage(uuid)` (which returned `true`) removed the
Recycle parent, after which delete and purge worked.

The restore op (`restore-tx-data`) retracts the page's parent and order, puts
it back under its original parent if that is still live, and clears
`deleted-at`, `deleted-by-ref` and the recycle bookkeeping. `restorePage`
reads back both halves - no `deleted-at`, and no Recycle parent - and also
accepts a page in the half-restored state above, so running `restore_page` on
one repairs it.

### Erasing a recycled page for good

`logseq.Editor.deleteRecycledPagePermanently(idOrTitle)` erases a page that is
in the recycle bin. Verified live on 2.0.4 (2026-12-09): it answers `true`,
the page is gone from a query issued straight after, its blocks and the pages
nested under it go with it, and its title can be reused at once. It
is `logseq.api.editor/delete_recycled_page_permanently` (the HTTP server turns
`logseq.Editor.fooBar` into `logseq.api.foo_bar`) and runs the outliner op
`:recycle-delete-permanently`, the same as the recycle bin's Delete button:

- It looks the page up with `<get-block`, so a title can resolve to a live page
  of the same name. Pass the uuid.
- **(source)** It does nothing and answers `null` unless the fetched page is
  recycled (`ldb/recycled?`); otherwise it answers `true` once the op has
  run. The worker re-checks `deleted-at` on the page itself and silently
  skips anything else, so read the graph back rather than trusting the
  answer.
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

**Tags and properties never reach the bin.** `outliner.page/delete!`
hard-retracts them with `build-page-retract-tx` (verified live on 2.0.4,
2026-12-09; see
[A user property's type and cardinality can't be changed over HTTP](#a-user-propertys-type-and-cardinality-cant-be-changed-over-http)),
which per the source also retracts every value datom of a property
(`d/datoms :avet ident`) and resets the `:logseq.property.class/extends` of
child tags to `:logseq.class/Root`. So `purge_page` only ever finds pages and
journals in the bin.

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

### A query needs at least one data pattern

Logseq's datascript infers a query's missing `:in` from its clauses
(`datascript.parser/default-in`): `[$]` if any data pattern (`[?e :attr ?v]`,
nested ones included) is present, `[]` otherwise. The API always passes the
database as an input, so a query made only of function and binding clauses is
refused before it runs (verified on 2.0.4):

```clojure
;; HTTP 500 "Extra inputs passed, expected: [], got: 1"
[:find (pull ?e [:block/title]) :where [(ground [4136 4137]) [?e ...]]]

;; HTTP 500 "Where uses unknown source vars: [$]"
[:find ?t :where [(ground [4136]) [?e ...]] [(get-else $ ?e :block/title "") ?t]]

;; Works: one data pattern is enough
[:find (pull ?e [:block/title]) :where [(ground [4136 4137]) [?e ...]] [?e :block/uuid _]]
```

Every entity a query is likely to want has a `:block/uuid`, which makes
`[?e :block/uuid _]` a harmless pattern to add. The unit tests' fetch stubs
refuse a query with no data pattern the same way, so such a query cannot pass
a test.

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
(`normalize-keyword-for-json` in the 2.0.4 source; verified live for property
types, cardinalities and idents): a keyword whose namespace is `block`, `db`
or `file`, or that has no namespace at all, arrives as its bare name; any
other keyword keeps the colon and namespace.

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

## Property values are references too

A `node` or `date` property value is a ref datom from the entity holding the
property straight to the target, e.g. `[alice :user.property/memberOf-… team]`
(many-cardinality properties hold one datom per value). A `date` value points
at the journal page for that day. Graph analysis that only follows
`:block/refs` from *blocks* misses these (from Logseq's
`logseq.outliner.pipeline/block-refs`, read from the 2.0.4 bundle):

- Logseq does copy property values that are pages or tagged blocks into the
  holder's `:block/refs` (except for private built-ins), but for a
  **page-level** property the holder is the page, which has no `:block/page`.
  A query shaped `[?b :block/refs ?p] [?b :block/page ?other]` never sees it.
- **Alias values are removed** from `:block/refs` ("to avoid recursive display
  bugs"), so an alias is never a ref edge.

`:block/refs` is derived data either way; the property values are the source
of truth.

Read the values instead. A property's type is `:logseq.property/type`
(`:node`, `:date`, `:default`, `:url`, `:number`, `:checkbox`, `:datetime`,
`:asset`); only `:node` and `:date` values are links to pages (`:default`,
`:url` and `:number` values are value entities owned by the holder). Built-in
properties carry `:logseq.property/built-in? true`; many built-ins are
`node`-typed bookkeeping (recycle-bin origin, linked-reference filters, view
owners, reactions), so follow only the user-facing ones:

| Built-in                     | Title     | Values            |
| ---------------------------- | --------- | ----------------- |
| `:block/alias`               | Alias     | Pages (many)      |
| `:logseq.property/page-tags` | Page Tags | Pages (many)      |
| `:logseq.property/assignee`  | Assignee  | Pages (many)      |

Note the alias ident is `:block/alias`, not `:logseq.property/alias`.

Datascript only narrows a pattern to an index when its attribute is a
constant (or a variable bound to exactly one value), so
`[?holder ?a ?p]` with several property idents bound to `?a` scans every datom
in the graph. Look the idents up first, then inline one constant-attribute
pattern per property:

```clojure
;; 1. Ref-typed user and plugin properties
[:find ?ident
 :where
 [?prop :logseq.property/type ?type]
 [(contains? #{:node :date} ?type)]
 [?prop :db/ident ?ident]
 (not [?prop :logseq.property/built-in? true])
 (not [?prop :logseq.property/deleted-at _])]

;; 2. Who references what. The referencing page is the holder itself for a
;;    page-level property, or the holder's page for a block-level one.
[:find ?target-uuid ?source-title
 :where
 (or [?holder :user.property/memberOf-… ?p]
     [?holder :block/alias ?p])
 [?p :block/uuid ?target-uuid]
 [(get-else $ ?holder :block/page ?holder) ?source]
 (not [?holder :logseq.property/deleted-at _])
 (not [?source :logseq.property/deleted-at _])
 [?source :block/title ?source-title]]
```

Inlined idents must be valid EDN keywords. Logseq builds them from titles by
keeping only `[0-9a-zA-Z*+!_'?<>=-]` and prefixing a leading digit with `NUM-`
(the EDN reader rejects a keyword name starting with a digit), so its own
idents always qualify; check anyway before inlining.

Journal pages are tagged `:logseq.class/Journal` but, unlike other pages, not
`:logseq.class/Page` (`outliner.page/build-page-tx` skips the type tag when
`:block/journal-day` is set), so the "user content pages" filter above never
matches a journal: a `date` value only matters to queries that also look at
journals.

`findOrphanPages`, `findMissingPages` and `getGraphStats` in
`@logseq-ai/core` count these references. `findMissingPages` skips aliases: an
alias page is meant to stay empty. The reasoning in this section comes from
the 2.0.4 bundle source; the queries were run live on 2.0.4 (2026-12-09) and
gave the expected results for page-level and block-level node values, an
alias, a self-reference and references from a recycled page, with one datom
per value of a many-valued property. Page Tags and Assignee were not
exercised.

## Text, URL and number values are blocks in the page tree

`default` (text), `url` and `number` property values are not stored on the
node that has the property. Each value is an entity of its own, built by
`build-property-value-block` (2.0.4 bundle):

| Attribute                                | Value                                         |
| ---------------------------------------- | --------------------------------------------- |
| `:block/parent`                          | the node holding the property                 |
| `:block/page`                            | that node's page (the page itself for a page-level property) |
| `:logseq.property/created-from-property` | the property                                  |
| `:block/title`                           | the text, for `default` and `url`             |
| `:logseq.property/value`                 | the number, for `number`                      |

A property's closed-value choices (Status's Todo/Doing/..., or a user
property's choices) are built the same way, with `:block/closed-value-property`
as well (it arrives as `closedValueProperty`), on the property's own page.

Different read paths treat these differently:

- **`getPageBlocksTree` returns them as blocks.** It pulls `[*]` for every
  entity whose `:block/page` is the page and builds the tree by
  `:block/parent`, so a page-level value comes back as a top-level block and a
  block-level value as a child of its block - an unlabeled bullet among the
  content. Logseq's own child lookup (`:block/_parent` in `entity-plus`) drops
  anything with `created-from-property`; this endpoint does not.
- **A text value block can have child blocks.** Only url values and a
  property's default value are leaves (`leaf-property-value?`); the property
  editor renders a `default` value through the block container and hides its
  children only for `:logseq.property/default-value`. Blocks written under a
  value have the value block as `:block/parent`, no `created-from-property`,
  and come back from `getPageBlocksTree` nested under the value block. They
  are ordinary, editable content.
- **`getBlock` with `includeChildren` leaves them out**, and with them every
  block written under a value: Logseq's child lookups drop anything with
  `created-from-property` (`direct-child-blocks` in the worker, and
  `:block/_parent` in `entity-plus`, which `get-block-and-children-aux` and
  `get-block-children-ids` follow; only `:block/_raw-parent` keeps them). The
  block's own values are still on the block. `getBlock` on a value block's own
  uuid returns the value block with the blocks under it, since those carry no
  `created-from-property`.

The holder carries each value as an attribute keyed by the property's ident.
How a ref value is serialized depends on the endpoint:

| Endpoint                          | Ref value                                       |
| --------------------------------- | ----------------------------------------------- |
| `getPageBlocksTree`               | `{"id": 123}` (a pull)                          |
| `getPage`                         | `123` (`result->js` flattens refs to ids)       |
| `getBlock`                        | `{"id", "uuid", "title", "ident", ...}` summary |
| `datascriptQuery` with `pull`     | `{"id": 123}`                                   |

Keys follow the usual rule: `:block/*`, `:db/*` and `:file/*` attributes lose
their namespace (`:block/alias` arrives as `alias`), every other ident keeps it
and its leading colon (`":user.property/team-x"`). Scalar values (`checkbox`,
`datetime` epoch ms) are stored on the holder directly, which is why a bare
number from `getPage` is only an id when the property is ref-typed. A `node`
value can also be a hidden value block whose title is the target's uuid
(`node-property-target-id` in the worker).

`renderPage` / `renderBlocks` in `@logseq-ai/core` (used by `get_page`,
`get_block`, `get_pages`, `get_page_with_context` and the journal reads) take
value blocks out of the outline and print properties instead: page properties
in a `Properties:` section, a block's under its line as `· Title: value`, with
continuation lines of a multi-line value marked `|`. Blocks under a value block
stay in the outline, under the `·` line of the value they belong to (one line
per value when several of a property's values have some); a page property's
`·` line and its blocks open the outline. `get_block` does not receive them,
as above, so its tool description sends callers to `get_page` for them.
`renderBlocks` never drops the roots it is given: a root that is a value block
(`get_block` on a value's uuid, which `find_blocks` and `search_logseq` can
return) prints as a block with its uuid and the blocks under it, after a line
naming the property (`Value of the "Location" property:`), read from the
property summary `getBlock` sends or else looked up by id. User
and plugin properties are shown, plus the built-ins people edit - tags (minus
kind tags such as `Page`/`Journal` and tags with
`:logseq.property.class/hide-from-node`), alias, status, priority, deadline,
scheduled, assignee, description, a query block's query, page tags, a tag's
`extends` and `properties`; the rest of `logseq.*` is bookkeeping and hidden.
A property page's choices are listed as its `Choices` line, in page order.
Naming the values costs up to two queries per read: titles and types of the
user properties involved (`[?p :db/ident ?i] [(contains? #{...} ?i)]`), and
the entities the values point at, bound by id with
`[(ground [123 456]) [?e ...]]`, kept to real entities with
`[?e :block/uuid _]`, and pulled. That second pattern is what makes Logseq run
the query at all (see
[A query needs at least one data pattern](#a-query-needs-at-least-one-data-pattern));
without it, every node, number, date and tag value was missing from reads. A
value whose entity lookup fails anyway is shown as `(could not be loaded)`
rather than left out.

Two details of the serialization matter here:

- Datascript's pull always fills in `:db/id`, so pulling an id with no datoms
  gives `{"id": 7}`, not a missing row. The `:block/uuid` pattern drops such
  ids; a pulled map with nothing but `id` is treated as "no such entity" too.
- `:block.temp/*` attributes (`has-children?`, `property-keys`) keep their
  full ident in the JSON (only `block`, `db` and `file` lose their namespace),
  and the API's `remove-hidden-properties` strips them only from maps with both
  a uuid and a title. Every Logseq namespace and sub-namespace (`logseq.*`,
  `block.*`, `db.*`, `file.*`) is hidden from reads for that reason.

Most of this section comes from the 2.0.4 bundle source. The live check
(2026-12-09) confirmed text and url values leaving the outline as labelled
lines and block-level `·` lines; tags, node, number and date values rendered
as described once a test shim added the data pattern to the entity lookup,
which is the form the code now sends.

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
(`Added: {:page 1, :block 2}.`, as plain text rather than JSON) and **not** the
created uuids — look entities up by title afterwards if you need them. Editing
pages, tags or properties is not supported yet.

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
