/**
 * Tag and property schema operations for Logseq DB graphs.
 *
 * @remarks
 * In a DB graph tags (classes) and properties are entities with their own
 * schema: a tag has parent tags (`:logseq.property.class/extends`) and
 * attached properties (`:logseq.property.class/properties`); a property has a
 * type, a cardinality and, for node properties, the tags its values must
 * carry (`:logseq.property/classes`). Both can have a description.
 *
 * Logseq's HTTP API only offers part of what is needed to edit that schema,
 * so this module goes through the calls that are known to work:
 * - tags are created with `createPage(title, {}, {class: true})`, which gives a
 *   `:user.class/` ident (`createTag` would give a plugin one);
 * - parents go through `addTagExtends` / `removeTagExtends`;
 * - attached properties, allowed tags and descriptions are written as
 *   ordinary property values with `upsertBlockProperty` (`addTagProperty`
 *   fails with "Not a valid tag" over HTTP);
 * - properties are created through `upsertNodes` (see
 *   {@link LogseqOperations.createUserProperty}). The API cannot change an
 *   existing user property's type or cardinality, so that is done by
 *   replacing the property, and only while it has no values;
 * - properties are deleted with `deletePage(uuid)` (user ones) or
 *   `removeProperty(ident)` (plugin-namespace ones).
 *
 * Every write is read back: Logseq reports success for writes it drops.
 *
 * @module
 */

import type {
  CreateSchemaPropertyOptions,
  CreateTagOptions,
  DeleteSchemaPropertyOptions,
  DeleteSchemaPropertyResult,
  ListSchemaOptions,
  PropertyCardinality,
  PropertyInfo,
  PropertyRef,
  PropertyType,
  SchemaEntityRef,
  SchemaNamespace,
  TagInfo,
  UpdateSchemaPropertyOptions,
  UpdateSchemaPropertyResult,
  UpdateTagOptions,
} from "../types.js";
import { LogseqApiError, LogseqNotFoundError, LogseqValidationError } from "../errors.js";
import {
  DESCRIPTION_PROPERTY_IDENT,
  EMPTY_PLACEHOLDER_IDENT,
  PROPERTY_CLASSES_PROPERTY_IDENT,
  PROPERTY_CLASS_IDENT,
  ROOT_TAG_IDENT,
  TAG_CLASS_IDENT,
  TAG_EXTENDS_PROPERTY_IDENT,
  TAG_PROPERTIES_PROPERTY_IDENT,
} from "../db-idents.js";
import { LogseqOperations } from "./base.js";
import { assertUuid, escapeQueryString, isUuid, notRecycled, truncate } from "./helpers.js";
import {
  checkPropertySchema,
  keywordName,
  looksLikeIdent,
  preferByNamespace,
  propertyNamespace,
} from "./properties.js";

// =============================================================================
// Model
// =============================================================================

/**
 * A live tag without its schema, as loaded by {@link loadTagRefs}.
 * @internal
 */
export interface TagRef extends SchemaEntityRef {
  id: number;
  namespace: SchemaNamespace;
}

/**
 * A live tag as loaded by {@link loadSchemaGraph}.
 *
 * @remarks
 * The id lists are the stored values, recycled entities included, so a full
 * rewrite of a list does not drop entries the caller cannot see.
 *
 * @internal
 */
export interface TagEntity extends TagRef {
  parentIds: number[];
  propertyIds: number[];
  description?: string | undefined;
}

/**
 * A live property as loaded by {@link loadSchemaGraph}.
 * @internal
 */
export interface PropertyEntity extends SchemaEntityRef {
  id: number;
  namespace: SchemaNamespace;
  type: string;
  cardinality: PropertyCardinality;
  allowedTagIds: number[];
  description?: string | undefined;
}

/**
 * Every live tag and property with its schema, keyed by entity id.
 * @internal
 */
export interface SchemaGraph {
  tags: Map<number, TagEntity>;
  properties: Map<number, PropertyEntity>;
}

/**
 * Classifies a tag ident by namespace.
 *
 * @param ident - `:db/ident`, with or without the leading colon
 */
export function tagNamespace(ident: string): SchemaNamespace {
  const bare = ident.replace(/^:/, "");
  if (bare.startsWith("user.class/")) return "user";
  if (bare.startsWith("plugin.class.")) return "plugin";
  if (bare.startsWith("logseq.")) return "built-in";
  return "other";
}

/**
 * Idents that can be inlined into a query as a keyword.
 *
 * @remarks
 * Logseq builds idents from `[0-9a-zA-Z*+!_'?<>=-]` plus a random suffix.
 * The apostrophe is left out to be safe: EDN does not list it among symbol
 * characters, and whether the reader that parses `datascriptQuery` text
 * accepts it inside a keyword is unverified.
 *
 * @internal
 */
const INLINABLE_IDENT = /^:[A-Za-z0-9.*+!_?<>=-]+\/[A-Za-z0-9.*+!_?<>=-]+$/;

/** Schema attributes, as inlined into query text. */
const EXTENDS = TAG_EXTENDS_PROPERTY_IDENT;
const TAG_PROPERTIES = TAG_PROPERTIES_PROPERTY_IDENT;
const ALLOWED_TAGS = PROPERTY_CLASSES_PROPERTY_IDENT;
const DESCRIPTION = DESCRIPTION_PROPERTY_IDENT;

/** Every live tag, as `[id uuid ident title]` rows. @internal */
const TAGS_QUERY = `
  [:find ?t ?uuid ?ident ?title
   :where
   [?t :block/tags ?c]
   [?c :db/ident ${TAG_CLASS_IDENT}]
   [?t :db/ident ?ident-kw]
   [(str ?ident-kw) ?ident]
   [?t :block/uuid ?uuid]
   [?t :block/title ?title]
   ${notRecycled("?t")}]
`;

/** Reads a {@link TAGS_QUERY} row. @internal */
function tagRefFromRow([id, uuid, ident, title]: unknown[]): TagRef {
  return {
    id: Number(id),
    uuid: String(uuid),
    ident: String(ident),
    title: String(title),
    namespace: tagNamespace(String(ident)),
  };
}

/**
 * Loads every live tag, without parents, properties or descriptions.
 *
 * @remarks
 * One query, for callers that only need to resolve tags and name them;
 * {@link loadSchemaGraph} loads the full schema in six.
 *
 * @internal
 */
export async function loadTagRefs(ops: LogseqOperations): Promise<{ tags: Map<number, TagRef> }> {
  const rows = await ops.query(TAGS_QUERY);
  const tags = new Map<number, TagRef>();
  for (const row of rows) {
    const tag = tagRefFromRow(row);
    tags.set(tag.id, tag);
  }
  return { tags };
}

/**
 * Loads every live tag and property together with its schema.
 *
 * @remarks
 * Six small queries. Idents are selected as strings for the reason given in
 * `getPropertyIndex`: a `:block/*` keyword would otherwise arrive unqualified.
 * A description is a text value, stored as a value block whose text is in
 * `:block/title` (or `:logseq.property/value` for scalar values).
 *
 * @internal
 */
export async function loadSchemaGraph(ops: LogseqOperations): Promise<SchemaGraph> {
  const [tagRows, propertyRows, extendsRows, tagPropertyRows, allowedRows, descriptionRows] =
    await Promise.all([
      ops.query(TAGS_QUERY),
      ops.query(`
        [:find ?p ?uuid ?ident ?title ?type ?cardinality
         :where
         [?p :block/tags ?c]
         [?c :db/ident ${PROPERTY_CLASS_IDENT}]
         [?p :db/ident ?ident-kw]
         [(str ?ident-kw) ?ident]
         [?p :block/uuid ?uuid]
         [?p :block/title ?title]
         [(get-else $ ?p :logseq.property/type :default) ?type]
         [(get-else $ ?p :db/cardinality :db.cardinality/one) ?cardinality]
         ${notRecycled("?p")}]
      `),
      ops.query(`[:find ?t ?parent :where [?t ${EXTENDS} ?parent]]`),
      ops.query(`[:find ?t ?p :where [?t ${TAG_PROPERTIES} ?p]]`),
      ops.query(`[:find ?p ?t :where [?p ${ALLOWED_TAGS} ?t]]`),
      ops.query(`
        [:find ?e ?text
         :where
         [?e ${DESCRIPTION} ?d]
         (or [?d :block/title ?text]
             [?d :logseq.property/value ?text])]
      `),
    ]);

  const descriptions = new Map<number, string>();
  for (const [entity, text] of descriptionRows) {
    const id = Number(entity);
    if (!descriptions.has(id)) descriptions.set(id, String(text));
  }

  const edges = (rows: unknown[][]): Map<number, number[]> => {
    const map = new Map<number, number[]>();
    for (const [from, to] of rows) {
      const list = map.get(Number(from));
      if (list) list.push(Number(to));
      else map.set(Number(from), [Number(to)]);
    }
    return map;
  };
  const parents = edges(extendsRows);
  const tagProperties = edges(tagPropertyRows);
  const allowed = edges(allowedRows);

  const tags = new Map<number, TagEntity>();
  for (const row of tagRows) {
    const ref = tagRefFromRow(row);
    const tag: TagEntity = {
      ...ref,
      parentIds: parents.get(ref.id) ?? [],
      propertyIds: tagProperties.get(ref.id) ?? [],
    };
    const description = descriptions.get(tag.id);
    if (description !== undefined) tag.description = description;
    tags.set(tag.id, tag);
  }

  const properties = new Map<number, PropertyEntity>();
  for (const [id, uuid, ident, title, type, cardinality] of propertyRows) {
    const property: PropertyEntity = {
      id: Number(id),
      uuid: String(uuid),
      ident: String(ident),
      title: String(title),
      namespace: propertyNamespace(String(ident)),
      type: keywordName(type),
      cardinality: keywordName(cardinality) === "many" ? "many" : "one",
      allowedTagIds: allowed.get(Number(id)) ?? [],
    };
    const description = descriptions.get(property.id);
    if (description !== undefined) property.description = description;
    properties.set(property.id, property);
  }

  return { tags, properties };
}

// =============================================================================
// Resolution
// =============================================================================

/**
 * Finds one entity by uuid, ident or title.
 *
 * @remarks
 * Titles match case-insensitively. When several share a title the namespace
 * decides, as for property keys (see `preferByNamespace`); a tie is refused
 * rather than guessed, because editing the wrong schema entity is not
 * something a caller can easily notice or undo.
 *
 * @internal
 */
function resolveIn<T extends SchemaEntityRef>(
  entities: Iterable<T>,
  ref: string,
  kind: "tag" | "property",
  namespaceOf: (ident: string) => SchemaNamespace,
  field: string
): T {
  const wanted = ref.trim();
  if (!wanted) {
    throw new LogseqValidationError(`A ${kind} title must not be empty`, field, ref);
  }
  const all = [...entities];

  if (isUuid(wanted)) {
    const match = all.find((entity) => entity.uuid.toLowerCase() === wanted.toLowerCase());
    if (match) return match;
    throw new LogseqNotFoundError(kind, wanted);
  }

  if (looksLikeIdent(wanted)) {
    const bare = wanted.replace(/^:/, "").toLowerCase();
    const match = all.find((entity) => entity.ident.replace(/^:/, "").toLowerCase() === bare);
    if (match) return match;
  }

  const lowered = wanted.toLowerCase();
  const top = preferByNamespace(
    all.filter((entity) => entity.title.trim().toLowerCase() === lowered),
    wanted,
    namespaceOf
  );
  const [only] = top;
  if (!only) throw new LogseqNotFoundError(kind, wanted);
  if (top.length > 1) {
    throw new LogseqValidationError(
      `${kind === "tag" ? "Tag" : "Property"} "${wanted}" is ambiguous: ${top.length} ` +
        `${kind === "tag" ? "tags" : "properties"} share that title ` +
        `(${top.map((entity) => `${entity.ident}, uuid ${entity.uuid}`).join("; ")}). ` +
        `Pass the uuid instead.`,
      field,
      ref
    );
  }
  return only;
}

/**
 * Resolves a tag by title (case-insensitive), ident or uuid.
 *
 * @throws {LogseqNotFoundError} If no live tag matches
 * @throws {LogseqValidationError} If the title is ambiguous
 * @internal
 */
export function resolveTag<T extends TagRef>(
  graph: { tags: ReadonlyMap<number, T> },
  ref: string,
  field = "tag"
): T {
  return resolveIn(graph.tags.values(), ref, "tag", tagNamespace, field);
}

/**
 * Resolves a property by title (case-insensitive), ident or uuid.
 *
 * @throws {LogseqNotFoundError} If no live property matches
 * @throws {LogseqValidationError} If the title is ambiguous
 * @internal
 */
export function resolveProperty(
  graph: SchemaGraph,
  ref: string,
  field = "property"
): PropertyEntity {
  return resolveIn(graph.properties.values(), ref, "property", propertyNamespace, field);
}

/** Resolves several refs, dropping repeats of the same entity. @internal */
function resolveAll<T extends { id: number }>(
  refs: readonly string[] | undefined,
  resolve: (ref: string) => T
): T[] {
  const seen = new Map<number, T>();
  for (const ref of refs ?? []) {
    const entity = resolve(ref);
    if (!seen.has(entity.id)) seen.set(entity.id, entity);
  }
  return [...seen.values()];
}

// =============================================================================
// Presentation
// =============================================================================

const byTitle = (a: SchemaEntityRef, b: SchemaEntityRef): number => a.title.localeCompare(b.title);

const refOf = (entity: SchemaEntityRef): SchemaEntityRef => ({
  uuid: entity.uuid,
  ident: entity.ident,
  title: entity.title,
});

/** Maps stored ids to the live entities among them. @internal */
function liveRefs(ids: readonly number[], pool: Map<number, SchemaEntityRef>): SchemaEntityRef[] {
  return ids.flatMap((id) => {
    const entity = pool.get(id);
    return entity ? [refOf(entity)] : [];
  });
}

function toTagInfo(graph: SchemaGraph, tag: TagEntity): TagInfo {
  const info: TagInfo = {
    id: tag.id,
    uuid: tag.uuid,
    ident: tag.ident,
    title: tag.title,
    namespace: tag.namespace,
    parents: liveRefs(tag.parentIds, graph.tags).sort(byTitle),
    properties: liveRefs(tag.propertyIds, graph.properties).sort(byTitle),
  };
  if (tag.description !== undefined) info.description = tag.description;
  return info;
}

function toPropertyInfo(graph: SchemaGraph, property: PropertyEntity): PropertyInfo {
  const info: PropertyInfo = {
    id: property.id,
    uuid: property.uuid,
    ident: property.ident,
    title: property.title,
    namespace: property.namespace,
    type: property.type,
    cardinality: property.cardinality,
    allowedTags: liveRefs(property.allowedTagIds, graph.tags).sort(byTitle),
  };
  if (property.description !== undefined) info.description = property.description;
  return info;
}

/** Whether a listing with these options shows entities of this namespace. @internal */
function listed(namespace: SchemaNamespace, options: ListSchemaOptions): boolean {
  if (namespace === "built-in") return options.includeBuiltIn === true;
  if (namespace === "plugin") return options.includePlugin === true;
  return true;
}

// =============================================================================
// Counting
// =============================================================================

/**
 * Excludes an entity that is recycled or sits on a recycled page.
 * @internal
 */
const liveNode = (variable: string): string =>
  `${notRecycled(variable)}
     (not-join [${variable}] [${variable} :block/page ?pg] [?pg :logseq.property/deleted-at _])`;

/**
 * Counts the live nodes carrying each tag directly, in one query.
 * @internal
 */
async function countTagged(ops: LogseqOperations, tagIds: number[]): Promise<Map<number, number>> {
  if (tagIds.length === 0) return new Map();
  const rows = await ops.query(`
    [:find ?t (count-distinct ?n)
     :where
     [?n :block/tags ?t]
     [(contains? #{${tagIds.join(" ")}} ?t)]
     ${liveNode("?n")}]
  `);
  return new Map(rows.map((row) => [Number(row[0]), Number(row[1])]));
}

/**
 * Counts the live nodes holding a value for each property, in one query.
 *
 * @remarks
 * One `or-join` branch per property keeps every lookup on the attribute
 * index, where a variable attribute (`[?e ?a _]`) would scan every datom.
 * `:block/*` attributes are skipped: nearly every node has them, so counting
 * is expensive and says nothing.
 *
 * @returns Counts keyed by ident; properties that were not counted are absent
 * @internal
 */
async function countUsage(
  ops: LogseqOperations,
  properties: PropertyEntity[]
): Promise<Map<string, number>> {
  const countable = properties.filter(
    (property) => INLINABLE_IDENT.test(property.ident) && !property.ident.startsWith(":block/")
  );
  if (countable.length === 0) return new Map();

  const branches = countable
    .map(
      (property) =>
        `(and [?e ${property.ident} _] [(ground "${escapeQueryString(property.ident)}") ?ident])`
    )
    .join("\n       ");
  const rows = await ops.query(`
    [:find ?ident (count-distinct ?e)
     :where
     (or-join [?e ?ident]
       ${branches})
     ${liveNode("?e")}]
  `);

  const counts = new Map<string, number>(countable.map((property) => [property.ident, 0]));
  for (const [ident, count] of rows) counts.set(String(ident), Number(count));
  return counts;
}

/**
 * Counts every entity holding a value for a property, recycled ones included.
 *
 * @remarks
 * This is the guard for replacing a property, so it errs on the side of
 * "has values": a recycled block can be restored, and its value would then
 * point at a property that no longer exists.
 *
 * @internal
 */
async function countValues(ops: LogseqOperations, property: PropertyEntity): Promise<number> {
  if (!INLINABLE_IDENT.test(property.ident)) {
    throw new LogseqValidationError(
      `Cannot check whether property "${property.title}" has values: its ident ` +
        `${property.ident} cannot be used in a query.`,
      "title",
      property.title
    );
  }
  const rows = await ops.query(`
    [:find (count-distinct ?e)
     :where
     [?e ${property.ident} _]]
  `);
  return Number(rows[0]?.[0] ?? 0);
}

/** Counts a property's closed values (choices). @internal */
async function countChoices(ops: LogseqOperations, property: PropertyEntity): Promise<number> {
  const rows = await ops.query(`
    [:find (count ?v)
     :where
     [?v :block/closed-value-property ${property.id}]]
  `);
  return Number(rows[0]?.[0] ?? 0);
}

// =============================================================================
// Listing
// =============================================================================

/**
 * Lists tags with their parents, attached properties, description and how
 * many nodes carry them.
 *
 * @param options - User tags are always listed; built-in and plugin-namespace
 *   ones only on request
 * @returns Tags sorted by title
 */
export async function listTags(
  ops: LogseqOperations,
  options: ListSchemaOptions = {}
): Promise<TagInfo[]> {
  const graph = await loadSchemaGraph(ops);
  const tags = [...graph.tags.values()].filter((tag) => listed(tag.namespace, options));
  const counts = await countTagged(
    ops,
    tags.map((tag) => tag.id)
  );

  return tags
    .map((tag) => ({ ...toTagInfo(graph, tag), taggedCount: counts.get(tag.id) ?? 0 }))
    .sort(byTitle);
}

/**
 * Lists properties with their type, cardinality, allowed tags, description
 * and how many nodes hold a value.
 *
 * @param options - User properties are always listed; built-in and
 *   plugin-namespace ones only on request
 * @returns Properties sorted by title
 */
export async function listProperties(
  ops: LogseqOperations,
  options: ListSchemaOptions = {}
): Promise<PropertyInfo[]> {
  const graph = await loadSchemaGraph(ops);
  const properties = [...graph.properties.values()].filter((property) =>
    listed(property.namespace, options)
  );
  const counts = await countUsage(ops, properties);

  return properties
    .map((property) => {
      const info = toPropertyInfo(graph, property);
      const usage = counts.get(property.ident);
      if (usage !== undefined) info.usageCount = usage;
      return info;
    })
    .sort(byTitle);
}

// =============================================================================
// Writing helpers
// =============================================================================

/** Normalizes a caller's type name; `text` is the UI's name for `default`. @internal */
function normalizeType(type: string): string {
  const lowered = type.trim().toLowerCase();
  return lowered === "text" ? "default" : lowered;
}

/** Trims a description; undefined means "leave it alone". @internal */
function normalizeDescription(description: string | undefined): string | undefined {
  return description === undefined ? undefined : description.trim();
}

/**
 * Checks a title for a new tag before anything is written.
 * @internal
 */
function checkTagTitle(title: string): string {
  const name = title.trim();
  if (!name) {
    throw new LogseqValidationError("A tag title must not be empty", "title", title);
  }
  if (isUuid(name)) {
    throw new LogseqValidationError(
      `"${name}" cannot be a tag title: Logseq reads a uuid as a reference to an existing ` +
        `page, not as a name.`,
      "title",
      title
    );
  }
  if (name.includes("/")) {
    throw new LogseqValidationError(
      `Tag title "${name}" must not contain "/": Logseq reads it as a namespace path.`,
      "title",
      title
    );
  }
  // createPage reads "Foo #bar" as a page "Foo" tagged #bar, strips the
  // brackets off "[[Foo]]", and refuses any other "#" ("Page name can't
  // include '#'"), so none of these would make the tag asked for.
  if (name.includes("#") || name.includes("[[")) {
    throw new LogseqValidationError(
      `Tag title "${name}" must not contain "#" or "[[".`,
      "title",
      title
    );
  }
  return name;
}

/**
 * Refuses a tag title another page, tag or property already holds.
 *
 * @remarks
 * `createPage` looks the title up first and returns whatever holds it - a
 * content page stays a content page - so a clash would look like success.
 * A recycled holder blocks the title too.
 *
 * @internal
 */
async function assertTitleFree(
  ops: LogseqOperations,
  graph: SchemaGraph,
  title: string
): Promise<void> {
  const rows = await ops.query(`
    [:find ?p ?uuid ?deleted
     :where
     [?p :block/name "${escapeQueryString(title.toLowerCase())}"]
     [?p :block/uuid ?uuid]
     [(get-else $ ?p :logseq.property/deleted-at false) ?deleted]]
  `);

  for (const [id, uuid, deleted] of rows) {
    if (deleted) {
      throw new LogseqValidationError(
        `Cannot create tag "${title}": something with that title is in the recycle bin ` +
          `(uuid ${String(uuid)}), and Logseq will not reuse the title while it is there. ` +
          `Restore it, rename it, or empty the recycle bin first.`,
        "title",
        title
      );
    }
    const kind = graph.tags.has(Number(id))
      ? "tag"
      : graph.properties.has(Number(id))
        ? "property"
        : "page";
    throw new LogseqValidationError(
      kind === "tag"
        ? `A tag titled "${title}" already exists (uuid ${String(uuid)}). Use update_tag to change it.`
        : `Cannot create tag "${title}": a ${kind} with that title already exists ` +
            `(uuid ${String(uuid)}), and Logseq would return it instead of creating a tag.`,
      "title",
      title
    );
  }
}

/**
 * Writes a many-valued list of entity ids so that it ends up as `desired`.
 *
 * @remarks
 * An array written to a many-valued property is added element by element, so
 * a list that only grows can be written as is; a list that loses entries
 * needs `reset`, and an empty one is removed outright.
 *
 * @internal
 */
async function writeIdList(
  ops: LogseqOperations,
  uuid: string,
  ident: string,
  current: readonly number[],
  desired: readonly number[]
): Promise<boolean> {
  const wanted = new Set(desired);
  if (current.length === wanted.size && current.every((id) => wanted.has(id))) return false;

  if (wanted.size === 0) {
    await ops.removeBlockProperty(uuid, ident);
  } else {
    const shrinks = current.some((id) => !wanted.has(id));
    await ops.setBlockProperty(uuid, ident, [...wanted], shrinks ? { reset: true } : undefined);
  }
  return true;
}

/**
 * Sets, replaces or clears a description.
 * @returns Whether anything was written
 * @internal
 */
async function writeDescription(
  ops: LogseqOperations,
  uuid: string,
  current: string | undefined,
  desired: string | undefined
): Promise<boolean> {
  if (desired === undefined || desired === (current ?? "")) return false;
  if (desired === "") await ops.removeBlockProperty(uuid, DESCRIPTION);
  else await ops.setBlockProperty(uuid, DESCRIPTION, desired);
  return true;
}

/** Ids of a tag's ancestors, following stored parents. @internal */
function ancestorsOf(graph: SchemaGraph, tagId: number): Set<number> {
  const seen = new Set<number>();
  const queue = [...(graph.tags.get(tagId)?.parentIds ?? [])];
  for (let id = queue.shift(); id !== undefined; id = queue.shift()) {
    if (seen.has(id)) continue;
    seen.add(id);
    queue.push(...(graph.tags.get(id)?.parentIds ?? []));
  }
  return seen;
}

/**
 * Raises the error for a write that reported success but did not read back.
 * @internal
 */
export function readBackFailure(what: string, problems: string[], method: string): LogseqApiError {
  return new LogseqApiError(
    `${what} reported success, but reading it back shows ${problems.join("; ")}.`,
    method
  );
}

const titlesOf = (ids: Iterable<number>, pool: Map<number, SchemaEntityRef>): string =>
  [...ids].map((id) => `"${pool.get(id)?.title ?? id}"`).join(", ");

/**
 * Checks a tag read back after a write against what was asked for.
 *
 * @remarks
 * Logseq normalizes parents: adding a parent drops any existing one that is
 * its ancestor. A requested parent therefore only has to be the tag's parent
 * or an ancestor of one.
 *
 * @internal
 */
function tagProblems(
  graph: SchemaGraph,
  tag: TagEntity,
  expected: {
    parents: { present: number[]; absent: number[] };
    properties?: number[] | undefined;
    description?: string | undefined;
  }
): string[] {
  const problems: string[] = [];
  const ancestors = ancestorsOf(graph, tag.id);

  const missingParents = expected.parents.present.filter((id) => !ancestors.has(id));
  if (missingParents.length > 0) {
    problems.push(`it does not extend ${titlesOf(missingParents, graph.tags)}`);
  }
  const strayParents = expected.parents.absent.filter((id) => tag.parentIds.includes(id));
  if (strayParents.length > 0) {
    problems.push(`it still extends ${titlesOf(strayParents, graph.tags)}`);
  }

  if (expected.properties) {
    const live = (ids: readonly number[]) => ids.filter((id) => graph.properties.has(id));
    const stored = new Set(live(tag.propertyIds));
    const wanted = new Set(live(expected.properties));
    const missing = [...wanted].filter((id) => !stored.has(id));
    const extra = [...stored].filter((id) => !wanted.has(id));
    if (missing.length > 0) {
      problems.push(`the properties ${titlesOf(missing, graph.properties)} are not attached`);
    }
    if (extra.length > 0) {
      problems.push(`the properties ${titlesOf(extra, graph.properties)} are still attached`);
    }
  }

  if (expected.description !== undefined && (tag.description ?? "") !== expected.description) {
    problems.push(`the description reads ${JSON.stringify(tag.description ?? "")}`);
  }
  return problems;
}

/**
 * Checks a property read back after a write against what was asked for.
 * @internal
 */
function propertyProblems(
  graph: SchemaGraph,
  property: PropertyEntity,
  expected: {
    type: string;
    cardinality: PropertyCardinality;
    allowedTagIds?: number[] | undefined;
    description?: string | undefined;
  }
): string[] {
  const problems: string[] = [];
  if (property.type !== expected.type || property.cardinality !== expected.cardinality) {
    problems.push(
      `it is ${property.type}/${property.cardinality} instead of ` +
        `${expected.type}/${expected.cardinality}`
    );
  }
  if (expected.allowedTagIds) {
    const live = (ids: readonly number[]) => ids.filter((id) => graph.tags.has(id));
    const stored = new Set(live(property.allowedTagIds));
    const wanted = new Set(live(expected.allowedTagIds));
    if (stored.size !== wanted.size || [...wanted].some((id) => !stored.has(id))) {
      problems.push(
        `its allowed tags are [${titlesOf(stored, graph.tags)}] instead of ` +
          `[${titlesOf(wanted, graph.tags)}]`
      );
    }
  }
  if (expected.description !== undefined && (property.description ?? "") !== expected.description) {
    problems.push(`the description reads ${JSON.stringify(property.description ?? "")}`);
  }
  return problems;
}

/**
 * Appends what already happened to an error raised partway through a
 * multi-step write, so the caller repairs the graph instead of repeating the
 * whole call.
 * @internal
 */
export function annotate(error: unknown, done: string[], advice: string): never {
  if (error instanceof Error && done.length > 0) {
    error.message += ` Already done before this failed: ${done.join("; ")}. ${advice}`;
  }
  throw error;
}

// =============================================================================
// Tags
// =============================================================================

/**
 * Creates a tag in the user namespace, with optional parents, attached
 * properties and description.
 *
 * @throws {LogseqValidationError} If the title is unusable or already taken,
 *   or a parent or property title is ambiguous
 * @throws {LogseqNotFoundError} If a parent tag or property does not exist
 * @throws {LogseqApiError} If Logseq rejects a write, or the tag does not read
 *   back as requested
 *
 * @remarks
 * Parents and properties must already exist; nothing is created implicitly.
 * Everything is resolved before the tag is created, so a typo fails the call
 * without leaving a half-made tag behind.
 */
export async function createTag(
  ops: LogseqOperations,
  options: CreateTagOptions
): Promise<TagInfo> {
  const title = checkTagTitle(options.title);
  const description = normalizeDescription(options.description);

  const graph = await loadSchemaGraph(ops);
  // Root is every tag's parent until it has another, so asking for it is a no-op.
  const parents = resolveAll(options.parents, (ref) => resolveTag(graph, ref, "parents")).filter(
    (parent) => parent.ident !== ROOT_TAG_IDENT
  );
  const properties = resolveAll(options.properties, (ref) =>
    resolveProperty(graph, ref, "properties")
  );
  await assertTitleFree(ops, graph, title);

  const page = await ops.createTagPage(title);
  const done = [`created the tag "${title}" (uuid ${page.uuid})`];

  try {
    for (const parent of parents) {
      await ops.addTagParent(page.uuid, parent.uuid);
      done.push(`made it extend "${parent.title}"`);
    }
    if (properties.length > 0) {
      await ops.setBlockProperty(
        page.uuid,
        TAG_PROPERTIES,
        properties.map((property) => property.id)
      );
      done.push("attached its properties");
    }
    if (description) {
      await ops.setBlockProperty(page.uuid, DESCRIPTION, description);
      done.push("set its description");
    }

    const after = await loadSchemaGraph(ops);
    const tag = [...after.tags.values()].find((entity) => entity.uuid === page.uuid);
    if (!tag) {
      throw new LogseqApiError(
        `Create tag "${title}" reported success, but no live tag has uuid ${page.uuid}.`,
        "logseq.Editor.createPage"
      );
    }
    if (tag.namespace !== "user") {
      throw new LogseqApiError(
        `Create tag "${title}" made ${tag.ident}, which is not in the user namespace.`,
        "logseq.Editor.createPage"
      );
    }
    const problems = tagProblems(after, tag, {
      parents: { present: parents.map((parent) => parent.id), absent: [] },
      properties: properties.map((property) => property.id),
      description: description ?? "",
    });
    if (tag.title !== title) problems.unshift(`it is titled ${JSON.stringify(tag.title)}`);
    if (problems.length > 0) {
      throw readBackFailure(`Create tag "${title}"`, problems, "logseq.Editor.upsertBlockProperty");
    }
    return toTagInfo(after, tag);
  } catch (error) {
    annotate(error, done, "Fix the tag with update_tag rather than creating it again.");
  }
}

/**
 * Changes a tag's parents, attached properties or description.
 *
 * @throws {LogseqValidationError} If nothing would change, the tag is
 *   built-in, a parent would make a cycle, or a removal names something the
 *   tag does not have
 * @throws {LogseqNotFoundError} If the tag, a parent or a property does not
 *   exist
 * @throws {LogseqApiError} If Logseq rejects a write, or the tag does not read
 *   back as requested
 *
 * @remarks
 * Removals run before additions. Removing a tag's only parent makes it
 * extend Root again for a moment; the addition that follows drops Root,
 * because Root is an ancestor of every tag. Built-in tags are refused: Logseq
 * refuses their parents, and rewriting their property list could detach the
 * properties Logseq itself relies on (a Task's status, say).
 */
export async function updateTag(
  ops: LogseqOperations,
  options: UpdateTagOptions
): Promise<TagInfo> {
  const description = normalizeDescription(options.description);
  const lists = [
    options.addParents,
    options.removeParents,
    options.addProperties,
    options.removeProperties,
  ];
  if (description === undefined && lists.every((list) => !list || list.length === 0)) {
    throw new LogseqValidationError(
      "Nothing to change: pass parents or properties to add or remove, or a description.",
      "title",
      options.title
    );
  }

  const graph = await loadSchemaGraph(ops);
  const tag = resolveTag(graph, options.title, "title");
  if (tag.namespace === "built-in") {
    throw new LogseqValidationError(
      `"${tag.title}" is a built-in tag (${tag.ident}); built-in tags can't be changed.`,
      "title",
      options.title
    );
  }

  const addParents = resolveAll(options.addParents, (ref) =>
    resolveTag(graph, ref, "addParents")
  ).filter((parent) => parent.ident !== ROOT_TAG_IDENT);
  const removeParents = resolveAll(options.removeParents, (ref) =>
    resolveTag(graph, ref, "removeParents")
  );
  const addProperties = resolveAll(options.addProperties, (ref) =>
    resolveProperty(graph, ref, "addProperties")
  );
  const removeProperties = resolveAll(options.removeProperties, (ref) =>
    resolveProperty(graph, ref, "removeProperties")
  );

  const both = <T extends { id: number; title: string }>(a: T[], b: T[], what: string): void => {
    const clash = a.find((entity) => b.some((other) => other.id === entity.id));
    if (clash) {
      throw new LogseqValidationError(
        `"${clash.title}" is listed both to add and to remove as a ${what}.`,
        "title",
        options.title
      );
    }
  };
  both(addParents, removeParents, "parent");
  both(addProperties, removeProperties, "property");

  for (const parent of addParents) {
    if (parent.id === tag.id || ancestorsOf(graph, parent.id).has(tag.id)) {
      throw new LogseqValidationError(
        `"${tag.title}" cannot extend "${parent.title}": ` +
          (parent.id === tag.id
            ? "a tag cannot extend itself."
            : `"${parent.title}" already extends "${tag.title}", which would make a cycle.`),
        "addParents",
        parent.title
      );
    }
  }
  for (const parent of removeParents) {
    if (parent.ident === ROOT_TAG_IDENT) {
      throw new LogseqValidationError(
        `Root can't be removed: a tag extends Root until it has another parent, and stops ` +
          `as soon as it does.`,
        "removeParents",
        parent.title
      );
    }
    if (!tag.parentIds.includes(parent.id)) {
      throw new LogseqValidationError(
        `"${parent.title}" is not a parent of "${tag.title}".`,
        "removeParents",
        parent.title
      );
    }
  }
  for (const property of removeProperties) {
    if (!tag.propertyIds.includes(property.id)) {
      throw new LogseqValidationError(
        `"${property.title}" is not attached to "${tag.title}".`,
        "removeProperties",
        property.title
      );
    }
  }

  const removeIds = new Set(removeProperties.map((property) => property.id));
  const desiredProperties = [
    ...tag.propertyIds.filter((id) => !removeIds.has(id)),
    ...addProperties.map((property) => property.id).filter((id) => !tag.propertyIds.includes(id)),
  ];

  const done: string[] = [];
  try {
    for (const parent of removeParents) {
      await ops.removeTagParent(tag.uuid, parent.uuid);
      done.push(`removed parent "${parent.title}"`);
    }
    for (const parent of addParents) {
      if (tag.parentIds.includes(parent.id)) continue;
      await ops.addTagParent(tag.uuid, parent.uuid);
      done.push(`added parent "${parent.title}"`);
    }
    if (await writeIdList(ops, tag.uuid, TAG_PROPERTIES, tag.propertyIds, desiredProperties)) {
      done.push("rewrote the attached properties");
    }
    if (await writeDescription(ops, tag.uuid, tag.description, description)) {
      done.push(description ? "set the description" : "cleared the description");
    }

    const after = await loadSchemaGraph(ops);
    const updated = after.tags.get(tag.id);
    if (!updated) {
      throw new LogseqApiError(
        `Tag "${tag.title}" (uuid ${tag.uuid}) is gone after the update.`,
        "logseq.Editor.upsertBlockProperty"
      );
    }
    const problems = tagProblems(after, updated, {
      parents: {
        present: addParents.map((parent) => parent.id),
        absent: removeParents.map((parent) => parent.id),
      },
      properties: desiredProperties,
      description,
    });
    if (problems.length > 0) {
      throw readBackFailure(
        `Update tag "${tag.title}"`,
        problems,
        "logseq.Editor.upsertBlockProperty"
      );
    }
    return toTagInfo(after, updated);
  } catch (error) {
    annotate(error, done, "Re-read the tag with list_tags before retrying.");
  }
}

// =============================================================================
// Properties
// =============================================================================

/**
 * Checks that allowed tags fit the property's type.
 * @internal
 */
function checkAllowedTagsFit(type: string, allowedTags: readonly unknown[], title: string): void {
  if (allowedTags.length > 0 && type !== "node") {
    throw new LogseqValidationError(
      `Allowed tags only apply to node properties, and "${title}" would be a ${type} property.`,
      "allowedTags",
      title
    );
  }
}

/**
 * Creates a user property with its full schema: type, cardinality, allowed
 * tags and description.
 *
 * @throws {LogseqValidationError} If the schema is not one Logseq supports,
 *   allowed tags are given for a non-node property, or a user property
 *   already has the title
 * @throws {LogseqNotFoundError} If an allowed tag does not exist
 * @throws {LogseqApiError} If Logseq rejects a write, or the property does not
 *   read back as requested
 */
export async function createProperty(
  ops: LogseqOperations,
  options: CreateSchemaPropertyOptions
): Promise<PropertyInfo> {
  const type = normalizeType(options.type);
  const cardinality = options.cardinality ?? "one";
  checkPropertySchema(type, cardinality);
  const description = normalizeDescription(options.description);

  checkAllowedTagsFit(type, options.allowedTags ?? [], options.title.trim());

  const graph = await loadSchemaGraph(ops);
  const allowed = resolveAll(options.allowedTags, (ref) => resolveTag(graph, ref, "allowedTags"));
  const allowedIds = allowed.map((tag) => tag.id);

  const created = await ops.createUserProperty(options.title, {
    type: type as PropertyType,
    cardinality,
  });
  const done = [`created the property "${created.title}" (${created.ident})`];

  try {
    if (allowedIds.length > 0) {
      await ops.setBlockProperty(created.uuid, ALLOWED_TAGS, allowedIds);
      done.push("set its allowed tags");
    }
    if (description) {
      await ops.setBlockProperty(created.uuid, DESCRIPTION, description);
      done.push("set its description");
    }

    const after = await loadSchemaGraph(ops);
    const property = after.properties.get(created.id);
    if (!property) {
      throw new LogseqApiError(
        `Property "${created.title}" (${created.ident}) is gone after it was created.`,
        "logseq.Editor.upsertNodes"
      );
    }
    const problems = propertyProblems(after, property, {
      type,
      cardinality,
      allowedTagIds: allowedIds,
      description: description ?? "",
    });
    if (problems.length > 0) {
      throw readBackFailure(
        `Create property "${created.title}"`,
        problems,
        "logseq.Editor.upsertBlockProperty"
      );
    }
    return toPropertyInfo(after, property);
  } catch (error) {
    annotate(error, done, "Fix the property with update_property rather than creating it again.");
  }
}

/**
 * Builds a title for a property that is being replaced.
 *
 * @remarks
 * The old property is renamed before the replacement is created, so the
 * title is free for it whether Logseq then recycles the old one (which would
 * keep its title reserved) or erases it.
 *
 * @internal
 */
function tombstoneTitle(title: string): string {
  const stamp = new Date()
    .toISOString()
    .replace("T", " ")
    .replace(/:/g, "-")
    .replace(/\.(\d+)Z$/, "-$1");
  return `${title} (replaced ${stamp})`;
}

/**
 * A tag that listed a replaced property, with the property ids it should end
 * up listing: its old list with the replacement in place of the old property.
 * @internal
 */
interface Reattachment {
  tag: TagEntity;
  expected: number[];
}

/**
 * Replaces a user property with one of a different type or cardinality.
 *
 * @remarks
 * The API refuses schema changes to user properties (`upsertProperty`:
 * "Plugins can only upsert its own properties"), so the property is swapped
 * out: the old one is renamed away, a new one is created under the original
 * title, the description and allowed tags are carried over, every tag that
 * listed the old property gets the new one as well, and the old one is
 * deleted. That is only safe while nothing holds a value for it - values
 * belong to the old property's ident and would be lost - and while it has no
 * closed values (choices), which cannot be recreated through the API.
 *
 * The new property is added to each tag's list without `reset`, so nothing
 * else on the list is rewritten. That matters for built-in tags such as Task,
 * whose list must not be replaced wholesale; adding the user's own property
 * back is the only write they get. The old entry goes with the delete
 * (hard-retracted, as verified on 2.0.4) or, should Logseq recycle the
 * property instead, stays as a recycled id that listings skip. The caller
 * checks every tag in the
 * returned `reattached` list after reading back.
 *
 * @internal
 */
async function replaceProperty(
  ops: LogseqOperations,
  graph: SchemaGraph,
  old: PropertyEntity,
  schema: { type: string; cardinality: PropertyCardinality },
  carry: { description: string | undefined; allowedTagIds: number[] }
): Promise<{ created: PropertyRef; tombstone: string; reattached: Reattachment[] }> {
  if (old.namespace !== "user") {
    throw new LogseqValidationError(
      `Only user properties can change type or cardinality here; "${old.title}" is ` +
        `${old.ident}. Create a user property with create_property instead.`,
      "title",
      old.title
    );
  }
  // createUserProperty refuses a title any live user property holds,
  // case-insensitively. Check it now: after the rename it is too late.
  const lowered = old.title.trim().toLowerCase();
  const namesake = [...graph.properties.values()].find(
    (property) =>
      property.id !== old.id &&
      property.namespace === "user" &&
      property.title.trim().toLowerCase() === lowered
  );
  if (namesake) {
    throw new LogseqValidationError(
      `Property "${old.title}" can't be replaced: the user property "${namesake.title}" ` +
        `(${namesake.ident}, uuid ${namesake.uuid}) has the same title apart from case, ` +
        `and Logseq would not create the replacement next to it. Rename one of them first.`,
      "title",
      old.title
    );
  }
  const values = await countValues(ops, old);
  if (values > 0) {
    throw new LogseqValidationError(
      `Property "${old.title}" has values on ${values} node(s), so its type or ` +
        `cardinality can't be changed: Logseq's API refuses schema changes to user ` +
        `properties, and replacing the property would lose those values. Change it in the ` +
        `Logseq UI, or remove the values first.`,
      "title",
      old.title
    );
  }
  const choices = await countChoices(ops, old);
  if (choices > 0) {
    throw new LogseqValidationError(
      `Property "${old.title}" has ${choices} predefined choice(s), which can't be ` +
        `recreated through the API, so its type or cardinality can't be changed here. ` +
        `Change it in the Logseq UI.`,
      "title",
      old.title
    );
  }

  const tombstone = tombstoneTitle(old.title);
  const done: string[] = [];
  try {
    await ops.renameEntity(old.uuid, tombstone);
    const renamed = await ops.query(`
      [:find ?title
       :where
       [?p :block/uuid #uuid "${assertUuid(old.uuid)}"]
       [?p :block/title ?title]]
    `);
    if (String(renamed[0]?.[0] ?? "") !== tombstone) {
      throw new LogseqApiError(
        `Renaming property "${old.title}" out of the way reported success, but it still ` +
          `reads "${String(renamed[0]?.[0] ?? "(missing)")}".`,
        "logseq.Editor.renamePage"
      );
    }
    done.push(`renamed the old property to "${tombstone}" (uuid ${old.uuid})`);

    const created = await ops.createUserProperty(old.title, {
      type: schema.type as PropertyType,
      cardinality: schema.cardinality,
    });
    done.push(`created the replacement ${created.ident} (uuid ${created.uuid})`);

    if (carry.description) {
      await ops.setBlockProperty(created.uuid, DESCRIPTION, carry.description);
      done.push("set its description");
    }
    if (carry.allowedTagIds.length > 0) {
      await ops.setBlockProperty(created.uuid, ALLOWED_TAGS, carry.allowedTagIds);
      done.push("set its allowed tags");
    }
    const reattached: Reattachment[] = [];
    for (const tag of graph.tags.values()) {
      if (!tag.propertyIds.includes(old.id)) continue;
      await ops.setBlockProperty(tag.uuid, TAG_PROPERTIES, [created.id]);
      reattached.push({
        tag,
        expected: tag.propertyIds.map((id) => (id === old.id ? created.id : id)),
      });
      done.push(`attached it to tag "${tag.title}"`);
    }

    await ops.deleteEntity(old.uuid);
    return { created, tombstone, reattached };
  } catch (error) {
    annotate(
      error,
      done,
      `Finish or undo these steps by hand before retrying: the new property must end up ` +
        `titled "${old.title}" and the old one deleted.`
    );
  }
}

/**
 * Changes a property's description, allowed tags, type or cardinality.
 *
 * @throws {LogseqValidationError} If nothing is asked for, the property is
 *   built-in, the new schema is not supported, allowed tags are given for a
 *   non-node property, a removed tag is not allowed, or a type or cardinality
 *   change is not possible (see remarks)
 * @throws {LogseqNotFoundError} If the property or a tag does not exist
 * @throws {LogseqApiError} If Logseq rejects a write, or the property does not
 *   read back as requested
 *
 * @remarks
 * Description and allowed tags are edited in place. A type or cardinality
 * change replaces the property (see {@link replaceProperty}), so it only works
 * for user properties with no values and no choices; the result's `replaced`
 * names the old one. Allowed tags only exist on node properties, so changing a
 * node property to another type drops them, which `notes` reports.
 */
export async function updateProperty(
  ops: LogseqOperations,
  options: UpdateSchemaPropertyOptions
): Promise<UpdateSchemaPropertyResult> {
  const description = normalizeDescription(options.description);
  const change = options.allowedTags;
  if (change) {
    const { set, add, remove } = change;
    if (set !== undefined && (add !== undefined || remove !== undefined)) {
      throw new LogseqValidationError(
        "allowedTags takes either set, or add and/or remove - not both.",
        "allowedTags"
      );
    }
    if (set === undefined && !add?.length && !remove?.length) {
      throw new LogseqValidationError("allowedTags needs set, add or remove.", "allowedTags");
    }
  }
  if (
    description === undefined &&
    !change &&
    options.type === undefined &&
    options.cardinality === undefined
  ) {
    throw new LogseqValidationError(
      "Nothing to change: pass a description, allowedTags, type or cardinality.",
      "title",
      options.title
    );
  }

  const graph = await loadSchemaGraph(ops);
  const property = resolveProperty(graph, options.title, "title");
  if (property.namespace === "built-in") {
    throw new LogseqValidationError(
      `"${property.title}" is a built-in property (${property.ident}); built-in properties ` +
        `can't be changed.`,
      "title",
      options.title
    );
  }

  const type = options.type === undefined ? property.type : normalizeType(options.type);
  const cardinality = options.cardinality ?? property.cardinality;
  const schemaChange = type !== property.type || cardinality !== property.cardinality;
  if (schemaChange) checkPropertySchema(type, cardinality);

  const notes: string[] = [];
  let allowedIds = property.allowedTagIds;
  if (change) {
    const resolve = (field: string) => (ref: string) => resolveTag(graph, ref, field);
    if (change.set !== undefined) {
      allowedIds = resolveAll(change.set, resolve("allowedTags.set")).map((tag) => tag.id);
    } else {
      const remove = resolveAll(change.remove, resolve("allowedTags.remove"));
      for (const tag of remove) {
        if (!property.allowedTagIds.includes(tag.id)) {
          throw new LogseqValidationError(
            `"${tag.title}" is not an allowed tag of "${property.title}".`,
            "allowedTags.remove",
            tag.title
          );
        }
      }
      const removeIds = new Set(remove.map((tag) => tag.id));
      const add = resolveAll(change.add, resolve("allowedTags.add")).map((tag) => tag.id);
      allowedIds = [
        ...property.allowedTagIds.filter((id) => !removeIds.has(id)),
        ...add.filter((id) => !property.allowedTagIds.includes(id)),
      ];
    }
    checkAllowedTagsFit(
      type,
      allowedIds.filter((id) => graph.tags.has(id)),
      property.title
    );
  } else if (schemaChange && type !== "node") {
    const dropped = allowedIds.filter((id) => graph.tags.has(id));
    if (dropped.length > 0) {
      notes.push(
        `Dropped the allowed tags ${titlesOf(dropped, graph.tags)}: only node properties ` +
          `have them.`
      );
    }
    allowedIds = [];
  }
  const finalDescription = description ?? property.description;

  const done: string[] = [];
  try {
    if (schemaChange) {
      const { created, tombstone, reattached } = await replaceProperty(
        ops,
        graph,
        property,
        { type, cardinality },
        { description: finalDescription, allowedTagIds: type === "node" ? allowedIds : [] }
      );
      const replaced: SchemaEntityRef = {
        uuid: property.uuid,
        ident: property.ident,
        title: tombstone,
      };
      done.push(
        `replaced "${property.title}" with ${created.ident}; the old one, renamed ` +
          `"${tombstone}", was deleted`
      );
      const after = await loadSchemaGraph(ops);
      const fresh = after.properties.get(created.id);
      if (!fresh) {
        throw new LogseqApiError(
          `Replacement property ${created.ident} is gone after it was created.`,
          "logseq.Editor.upsertNodes"
        );
      }
      const problems = propertyProblems(after, fresh, {
        type,
        cardinality,
        allowedTagIds: type === "node" ? allowedIds : [],
        description: finalDescription ?? "",
      });
      if (after.properties.has(property.id)) {
        problems.push(`the old property ${property.ident} is still live`);
      }
      // Each tag must list the replacement and otherwise what it listed before.
      // The old property's id is no help here: the delete may have removed it
      // from every list, whether or not the re-attach landed.
      for (const { tag, expected } of reattached) {
        const now = after.tags.get(tag.id);
        if (!now) {
          problems.push(`the tag "${tag.title}" is gone`);
          continue;
        }
        const issues = tagProblems(after, now, {
          parents: { present: [], absent: [] },
          properties: expected,
        });
        problems.push(...issues.map((issue) => `on tag "${tag.title}", ${issue}`));
      }
      if (problems.length > 0) {
        throw readBackFailure(
          `Replace property "${property.title}"`,
          problems,
          "logseq.Editor.upsertNodes"
        );
      }
      notes.push(
        `"${property.title}" was replaced to change its schema: it has a new ident ` +
          `(${created.ident}) and uuid (${created.uuid}).`
      );
      return { property: toPropertyInfo(after, fresh), replaced, notes };
    }

    if (await writeIdList(ops, property.uuid, ALLOWED_TAGS, property.allowedTagIds, allowedIds)) {
      done.push("rewrote the allowed tags");
    }
    if (await writeDescription(ops, property.uuid, property.description, description)) {
      done.push(description ? "set the description" : "cleared the description");
    }
    if (done.length === 0) notes.push("Nothing needed to change.");

    const after = await loadSchemaGraph(ops);
    const fresh = after.properties.get(property.id);
    if (!fresh) {
      throw new LogseqApiError(
        `Property "${property.title}" (${property.ident}) is gone after the update.`,
        "logseq.Editor.upsertBlockProperty"
      );
    }
    const problems = propertyProblems(after, fresh, {
      type,
      cardinality,
      allowedTagIds: allowedIds,
      description,
    });
    if (problems.length > 0) {
      throw readBackFailure(
        `Update property "${property.title}"`,
        problems,
        "logseq.Editor.upsertBlockProperty"
      );
    }
    return { property: toPropertyInfo(after, fresh), notes };
  } catch (error) {
    annotate(error, done, "Re-read the property with list_properties before retrying.");
  }
}

// =============================================================================
// Deleting properties
// =============================================================================

/**
 * A node holding a value for a property.
 * @internal
 */
interface ValueHolder {
  uuid: string;
  title: string;
}

/**
 * Finds every entity holding a value for a property, recycled ones included.
 *
 * @remarks
 * A node can hold Logseq's empty placeholder, which stands for "no value":
 * the placeholder entity's id for a ref-valued property, the keyword itself
 * for a scalar one. Neither is counted, and per the 2.0.4 source
 * `removeBlockProperty` leaves a ref placeholder in place anyway. The entity
 * is matched in a `not-join` on its ident rather than joined into the main
 * clauses, so a graph without one still reports every holder.
 *
 * Recycled entities count, as they do for a type change: a recycled block can
 * be restored, and would come back holding a value for a deleted property.
 *
 * @internal
 */
async function findValueHolders(
  ops: LogseqOperations,
  property: PropertyEntity
): Promise<ValueHolder[]> {
  if (!INLINABLE_IDENT.test(property.ident)) {
    throw new LogseqValidationError(
      `Cannot check whether property "${property.title}" has values: its ident ` +
        `${property.ident} cannot be used in a query.`,
      "title",
      property.title
    );
  }
  const rows = await ops.query(`
    [:find ?e ?uuid ?title
     :where
     [?e ${property.ident} ?v]
     [(not= ?v ${EMPTY_PLACEHOLDER_IDENT})]
     (not-join [?v]
       [?ph :db/ident ${EMPTY_PLACEHOLDER_IDENT}]
       [(= ?v ?ph)])
     [?e :block/uuid ?uuid]
     [(get-else $ ?e :block/title "") ?title]]
  `);

  const holders = new Map<number, ValueHolder>();
  for (const [entity, uuid, title] of rows) {
    const id = Number(entity);
    if (!holders.has(id)) holders.set(id, { uuid: String(uuid), title: String(title) });
  }
  return [...holders.values()];
}

/** Names a few holders, so the caller can find them. @internal */
function describeHolders(holders: readonly ValueHolder[]): string {
  const shown = holders
    .slice(0, 5)
    .map((holder) => `"${truncate(holder.title || holder.uuid, 40)}"`);
  const more = holders.length - shown.length;
  return `e.g. ${shown.join(", ")}${more > 0 ? ` and ${more} more` : ""}`;
}

/**
 * Tells whether an entity was recycled or erased.
 *
 * @returns `recycled` if it still exists with a deleted-at stamp, `erased` if
 *   it no longer exists, `live` otherwise
 * @internal
 */
async function deletionState(
  ops: LogseqOperations,
  uuid: string
): Promise<"recycled" | "erased" | "live"> {
  const rows = await ops.query(`
    [:find ?deleted
     :where
     [?p :block/uuid #uuid "${assertUuid(uuid)}"]
     [(get-else $ ?p :logseq.property/deleted-at false) ?deleted]]
  `);
  const [row] = rows;
  if (!row) return "erased";
  return row[0] === false || row[0] === null || row[0] === undefined ? "live" : "recycled";
}

/**
 * Deletes a user or plugin-namespace property.
 *
 * @throws {LogseqValidationError} If the property is built-in or in no known
 *   namespace, or nodes still hold values for it and `force` is not set
 * @throws {LogseqNotFoundError} If no live property matches
 * @throws {LogseqApiError} If Logseq rejects a write, or reading back shows
 *   values left, a tag still listing the property, or the property still live
 *
 * @remarks
 * In order: refuse while nodes (recycled ones included) hold values, unless
 * `force`, which removes each node's value with `removeBlockProperty` and
 * checks none is left; detach the property from every tag that lists it and
 * read those tags back; delete it - `deletePage(uuid)` for a user property,
 * `removeProperty(ident)` for a plugin-namespace one, which is the only call
 * Logseq accepts for each; then check it is gone.
 *
 * The tags are checked before the delete, so a dropped detach stops the call
 * while the property is still live and the call can simply be repeated. Found
 * after a recycling delete, it could not be repaired: the tag would list a
 * recycled property, which `update_tag` cannot resolve and a repeated delete
 * no longer finds.
 *
 * Built-in tags (Task, say) are not rewritten: taking one entry off a list
 * means writing the whole list with `reset`, and a built-in tag's list holds
 * the properties Logseq itself relies on (a task's status). Their entry goes
 * with the delete, which on 2.0.4 retracts the property and every ref to it;
 * should Logseq recycle the property instead, the entry stays, pointing at
 * the recycled property, and `notes` says so.
 *
 * Whether Logseq recycles or erases the property is reported as `outcome`;
 * 2.0.4 erases it, so its title is free at once. A recycled property would
 * keep its title reserved until it is restored or permanently deleted.
 */
export async function deleteProperty(
  ops: LogseqOperations,
  options: DeleteSchemaPropertyOptions
): Promise<DeleteSchemaPropertyResult> {
  const graph = await loadSchemaGraph(ops);
  const property = resolveProperty(graph, options.title, "title");
  if (property.namespace === "built-in") {
    throw new LogseqValidationError(
      `"${property.title}" is a built-in property (${property.ident}); built-in properties ` +
        `can't be deleted.`,
      "title",
      options.title
    );
  }
  if (property.namespace === "other") {
    throw new LogseqValidationError(
      `"${property.title}" (${property.ident}) is neither a user nor a plugin-namespace ` +
        `property, so it is not deleted here.`,
      "title",
      options.title
    );
  }

  const holders = await findValueHolders(ops, property);
  if (holders.length > 0 && options.force !== true) {
    throw new LogseqValidationError(
      `Property "${property.title}" still has values on ${holders.length} node(s) ` +
        `(${describeHolders(holders)}); nodes in the recycle bin count too. Pass force: true ` +
        `to remove those values and delete it.`,
      "force",
      options.title
    );
  }

  const listing = [...graph.tags.values()].filter((tag) => tag.propertyIds.includes(property.id));
  const method =
    property.namespace === "plugin" ? "logseq.Editor.removeProperty" : "logseq.Editor.deletePage";

  let removed = 0;
  const done: string[] = [];
  try {
    for (const holder of holders) {
      await ops.removeBlockProperty(holder.uuid, property.ident);
      removed++;
    }
    if (holders.length > 0) {
      const left = await findValueHolders(ops, property);
      if (left.length > 0) {
        throw readBackFailure(
          `Removing the values of "${property.title}"`,
          [`${left.length} node(s) still hold one (${describeHolders(left)})`],
          "logseq.Editor.removeBlockProperty"
        );
      }
    }

    const rewritten = listing.filter((tag) => tag.namespace !== "built-in");
    const remaining = (tag: TagEntity): number[] =>
      tag.propertyIds.filter((id) => id !== property.id);
    for (const tag of rewritten) {
      await writeIdList(ops, tag.uuid, TAG_PROPERTIES, tag.propertyIds, remaining(tag));
    }

    const detachedFrom: SchemaEntityRef[] = [];
    if (rewritten.length > 0) {
      // The property is still live here, so tagProblems flags a tag that
      // still lists it (as "still attached").
      const detached = await loadSchemaGraph(ops);
      const problems: string[] = [];
      const failed: TagEntity[] = [];
      for (const tag of rewritten) {
        const now = detached.tags.get(tag.id);
        if (!now) continue;
        const issues = tagProblems(detached, now, {
          parents: { present: [], absent: [] },
          properties: remaining(tag),
        });
        if (issues.length === 0) {
          detachedFrom.push(refOf(now));
          done.push(`detached it from tag "${tag.title}"`);
        } else {
          failed.push(tag);
          problems.push(...issues.map((issue) => `on tag "${tag.title}", ${issue}`));
        }
      }
      if (problems.length > 0) {
        const error = readBackFailure(
          `Detaching "${property.title}" from its tags`,
          problems,
          failed.some((tag) => remaining(tag).length > 0)
            ? "logseq.Editor.upsertBlockProperty"
            : "logseq.Editor.removeBlockProperty"
        );
        error.message +=
          ` The property was not deleted, so it can still be detached with update_tag or ` +
          `by repeating this call.`;
        throw error;
      }
    }

    if (property.namespace === "plugin") await ops.removePluginProperty(property.ident);
    else await ops.deleteEntity(property.uuid);

    const [after, state] = await Promise.all([
      loadSchemaGraph(ops),
      deletionState(ops, property.uuid),
    ]);
    if (after.properties.has(property.id) || state === "live") {
      throw readBackFailure(
        `Delete property "${property.title}"`,
        [`the property ${property.ident} still exists and is not in the recycle bin`],
        method
      );
    }

    const notes: string[] = [];
    for (const tag of listing) {
      if (tag.namespace !== "built-in") continue;
      const now = after.tags.get(tag.id);
      if (!now) continue;
      if (now.propertyIds.includes(property.id)) {
        notes.push(
          `The built-in tag "${tag.title}" still lists the deleted property. Built-in tags' ` +
            `property lists are not rewritten here (that could detach Logseq's own ` +
            `properties); the entry points at the recycled property, which list_tags does ` +
            `not show.`
        );
      } else {
        detachedFrom.push(refOf(now));
      }
    }

    return {
      property: toPropertyInfo(graph, property),
      outcome: state === "erased" ? "erased" : "recycled",
      removedValues: removed,
      detachedFrom: detachedFrom.sort(byTitle),
      notes,
    };
  } catch (error) {
    annotate(
      error,
      [...(removed > 0 ? [`removed its values from ${removed} node(s)`] : []), ...done],
      "Check the property with list_properties before retrying; removed values are not restored."
    );
  }
}
