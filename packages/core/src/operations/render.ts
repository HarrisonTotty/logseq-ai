/**
 * Rendering of tags and property values for page and block reads.
 *
 * @remarks
 * In a DB graph a property value is data, and for `default` (text), `url` and
 * `number` properties that data is an entity of its own: a *value block*
 * carrying `:logseq.property/created-from-property`, parented to the node that
 * holds the property and placed on that node's page. A property's closed-value
 * choices are built the same way on the property's own page.
 * `getPageBlocksTree` returns every entity whose `:block/page` is the page,
 * value blocks included, so rendering the tree as-is printed a page's
 * `codeRepository` URL as if it were the page's last block, and a block's text
 * properties as if they were its children.
 *
 * This module splits value blocks out of a block tree and renders the tags and
 * properties of pages and blocks as labeled `Title: value` lines instead; a
 * property page's choices become its `Choices` line. Child blocks written
 * under a text value are content and stay, printed under the value's line.
 * A value block that is itself the root of a render (`get_block` on its uuid)
 * prints as a block instead, after a line naming its property. Logseq's own bookkeeping (creator, timestamps, order, embeddings, view
 * settings) is left out; user and plugin properties, and the built-ins a user
 * edits (tags, alias, task status and dates, description, ...), are kept.
 *
 * Naming the values costs at most two queries per render, each skipped when
 * there is nothing to look up: one for the titles and types of the
 * user-defined properties involved, one for the entities the values point at.
 *
 * @module
 */

import type { Block, QueryResult, RenderedPage, RenderedProperty } from "../types.js";
import { identSet } from "./helpers.js";
import { isInlinableIdent } from "./property-refs.js";

/** Attribute that marks an entity as a property value rather than content. */
export const CREATED_FROM_PROPERTY = ":logseq.property/created-from-property";

/** Where a `number` value block keeps its number. */
const PROPERTY_VALUE = ":logseq.property/value";

/** Attribute that marks a value block as one of a property's choices. */
export const CLOSED_VALUE_PROPERTY = ":block/closed-value-property";

/**
 * Ident under which a property page's choices are rendered.
 *
 * @remarks
 * Choices are not a property; this is the reverse of the attribute each choice
 * carries, which is how a query would list them.
 */
export const CHOICES_IDENT = ":block/_closed-value-property";

/** Ident under which a node's tags are listed. */
const TAGS_IDENT = ":block/tags";

/**
 * Stands in for a value whose entity could not be looked up.
 *
 * @remarks
 * Shown rather than leaving the property out, so a reader can tell a failed
 * read from a property with no value.
 */
export const UNLOADED_VALUE = "(could not be loaded)";

/**
 * Leads each of a block's property lines in a rendered outline.
 *
 * @remarks
 * Block lines start with `- `; a property line must not, or a reader cannot
 * tell a block's properties from its children.
 */
export const BLOCK_PROPERTY_MARKER = "·";

/**
 * Leads each continuation line of a multi-line property value.
 *
 * @remarks
 * Child blocks written under a value print at the indent its continuation
 * lines would take, so a value line reading `- something` must not pass for
 * one of them.
 */
export const VALUE_CONTINUATION_MARKER = "|";

/**
 * A rendered property, with the entities behind each value.
 *
 * @remarks
 * What lets a reader print the child blocks of a value block under the line
 * that shows that value.
 */
export interface DescribedProperty extends RenderedProperty {
  /** Entity ids behind each entry of `values`, index for index; none for scalars */
  valueIds: number[][];
}

/** What display needs to know about a property. */
interface PropertySchema {
  title: string;
  /** Logseq property type without the colon, e.g. `"node"`, `"datetime"` */
  type: string;
}

/**
 * The built-in properties shown to readers, in display order.
 *
 * @remarks
 * Every other property in a `logseq.*` namespace is Logseq's bookkeeping -
 * who created a node and when, its order, embeddings, view and query settings,
 * recycle-bin origin - and is left out. Titles and types are Logseq's own
 * (2.0.4 `logseq.db.frontend.property/built-in-properties`), so these need no
 * lookup. Status and priority are `default`-typed closed values, which is why
 * they render as plain text rather than links. A query block's query text is
 * kept too: Logseq hides it behind the results it draws, but without it a
 * reader sees an empty block.
 */
export const DISPLAYED_BUILT_IN_PROPERTIES: ReadonlyMap<string, PropertySchema> = new Map([
  [TAGS_IDENT, { title: "Tags", type: "class" }],
  [":block/alias", { title: "Alias", type: "page" }],
  [":logseq.property/status", { title: "Status", type: "default" }],
  [":logseq.property/priority", { title: "Priority", type: "default" }],
  [":logseq.property/deadline", { title: "Deadline", type: "datetime" }],
  [":logseq.property/scheduled", { title: "Scheduled", type: "datetime" }],
  [":logseq.property/assignee", { title: "Assignee", type: "node" }],
  [":logseq.property/description", { title: "Description", type: "default" }],
  [":logseq.property/query", { title: "Query", type: "default" }],
  [":logseq.property/page-tags", { title: "Page Tags", type: "page" }],
  [":logseq.property.class/extends", { title: "Extends", type: "class" }],
  [":logseq.property.class/properties", { title: "Tag Properties", type: "property" }],
]);

/** Display position of each built-in; user properties sort after all of them. */
const BUILT_IN_ORDER = new Map([...DISPLAYED_BUILT_IN_PROPERTIES.keys()].map((k, i) => [k, i]));

/**
 * Property types whose values are nodes - pages, journals, tags, properties or
 * blocks. Pages render as `[[Title]]`; a block a `node` value points at
 * renders as `text ((uuid))` (see {@link formatBlockValue}).
 */
const NODE_TYPES = new Set(["node", "date", "page", "class", "property", "entity", "asset"]);

/**
 * Property types whose values are entity refs (Logseq's
 * `all-ref-property-types`). `default`, `url` and `number` values are value
 * blocks; the rest are nodes.
 */
const REF_TYPES = new Set([...NODE_TYPES, "default", "url", "number"]);

/**
 * Tags Logseq applies to say what kind of entity something is.
 *
 * @remarks
 * Every content page carries `Page`, every journal `Journal`, and so on, so
 * listing them would repeat on every read without saying anything. Tags Logseq
 * itself hides from nodes (`:logseq.property.class/hide-from-node`, set on
 * Code, Quote, Math, Asset and a few others) are left out as well.
 */
const KIND_TAGS = new Set([
  ":logseq.class/Page",
  ":logseq.class/Journal",
  ":logseq.class/Tag",
  ":logseq.class/Property",
  ":logseq.class/Whiteboard",
]);

/** A page or block whose tags and properties get rendered. */
export interface PropertyHolder {
  /** Raw title; a block's tags already written into it are not repeated */
  title?: string;
  tags?: Array<{ id: number }>;
  /** Raw property values keyed by `:db/ident`, see `Block.properties` */
  properties?: Record<string, unknown>;
}

/** Runs a Datalog query. */
export type QueryRunner = (query: string) => Promise<QueryResult>;

/**
 * One raw value: an entity ref, a scalar stored on the holder itself, or - for
 * a property whose type is unknown - a number that may be either.
 */
type ValueItem = { ref: number } | { maybeRef: number } | { scalar: unknown };

/**
 * Largest entity id Datascript hands out (`emax`).
 *
 * @remarks
 * Epoch-millisecond datetimes are far above it, which is what lets a number of
 * unknown meaning be tried as an id without mistaking a date for one.
 */
const MAX_ENTITY_ID = 0x7fffffff;

/** An entity a value points at, as far as display needs it. */
interface ValueEntity {
  uuid?: string | undefined;
  title?: string | undefined;
  ident?: string | undefined;
  /** `:block/name`; pages, tags and properties have one, blocks do not */
  name?: string | undefined;
  /** A `number` value block's number */
  value?: unknown;
  recycled?: boolean;
  /** A tag Logseq hides from the nodes it is on */
  hiddenTag?: boolean;
  /**
   * An ordinary block: no `:block/name` (pages, tags and properties have
   * one), no ident, and not a property value
   */
  block?: boolean;
}

/**
 * Reports whether a block is a property value or closed-value choice rather
 * than content.
 */
export function isPropertyValueBlock(block: Block): boolean {
  return block.properties?.[CREATED_FROM_PROPERTY] !== undefined;
}

/** A block tree with its property value blocks taken out. */
export interface SplitBlocks {
  /** The content tree without value blocks */
  content: Block[];
  /** Value blocks keyed by entity id */
  values: Map<number, Block>;
  /**
   * Content blocks under a value block, keyed by the value block's id; their
   * own value blocks are split out in turn
   */
  valueChildren: Map<number, Block[]>;
}

/**
 * Separates property value blocks from a block tree.
 *
 * @param blocks - Tree as returned by `getPageBlocksTree` or `getBlock`
 * @returns The content tree without value blocks (the input is not
 *   modified), the value blocks keyed by entity id so values can be rendered
 *   without another lookup, and the content blocks found under value blocks
 *
 * @remarks
 * A text value block is a full block in Logseq 2.0.4: the property editor
 * shows its children (only url values and a property's default value are
 * leaves, `leaf-property-value?`), and `getPageBlocksTree` nests them under
 * it. They carry no `created-from-property`, so they are content - they come
 * back in `valueChildren` for the reader to print under the property line.
 */
export function splitPropertyValueBlocks(blocks: readonly Block[]): SplitBlocks {
  const values = new Map<number, Block>();
  const valueChildren = new Map<number, Block[]>();

  const keepContent = (list: readonly Block[]): Block[] => {
    const kept: Block[] = [];
    for (const block of list) {
      if (isPropertyValueBlock(block)) {
        values.set(block.id, block);
        // Under a value block sit its own value blocks and any child blocks
        // written under the value.
        const children = keepContent(block.children ?? []);
        if (children.length > 0) valueChildren.set(block.id, children);
        continue;
      }
      kept.push(block.children ? { ...block, children: keepContent(block.children) } : block);
    }
    return kept;
  };

  return { content: keepContent(blocks), values, valueChildren };
}

/** Every block in a tree, parents before their children. */
export function flattenBlocks(blocks: readonly Block[]): Block[] {
  return blocks.flatMap((block) => [block, ...flattenBlocks(block.children ?? [])]);
}

/**
 * Every content block of a split tree, those under value blocks included,
 * each once.
 */
export function contentBlocks(split: SplitBlocks): Block[] {
  return [
    ...flattenBlocks(split.content),
    ...[...split.valueChildren.values()].flatMap((children) => flattenBlocks(children)),
  ];
}

/** Attribute namespaces, sub-namespaces included, that belong to Logseq. */
const INTERNAL_NAMESPACES = ["logseq", "block", "db", "file"];

/**
 * Reports whether a property is shown to readers.
 *
 * @param ident - `:db/ident` with its leading colon
 *
 * @remarks
 * User (`user.*`) and plugin (`plugin.*`) properties are always shown, as is
 * anything in a namespace this code does not know - it is somebody's data.
 * Logseq's own namespaces and their sub-namespaces are hidden: the API strips
 * `:block.temp/*` keys (`has-children?`, `property-keys`) only from maps that
 * have both a uuid and a title, so they can reach a read.
 */
export function isDisplayedProperty(ident: string): boolean {
  if (DISPLAYED_BUILT_IN_PROPERTIES.has(ident)) return true;
  const slash = ident.indexOf("/");
  if (!ident.startsWith(":") || slash < 0) return false;
  const namespace = ident.slice(1, slash);
  return !INTERNAL_NAMESPACES.some((ns) => namespace === ns || namespace.startsWith(`${ns}.`));
}

/**
 * Renders the tags and properties of several pages and blocks at once.
 *
 * @param runQuery - Runs the (at most two) lookups
 * @param holders - Pages and blocks to describe
 * @param valueBlocks - Value blocks already at hand, from
 *   {@link splitPropertyValueBlocks}; values found here need no lookup
 * @param valueChildren - Content blocks under value blocks, from
 *   {@link splitPropertyValueBlocks}; a value with child blocks is kept even
 *   when its own text is empty, so the blocks have a line to sit under
 * @returns Rendered properties per holder, in display order; holders with
 *   nothing to show are absent
 *
 * @remarks
 * Lookups that fail degrade the output rather than the read, visibly: a
 * property whose schema lookup failed is titled by its ident's name, and a
 * value whose entity lookup failed shows as {@link UNLOADED_VALUE}.
 */
export async function describeProperties(
  runQuery: QueryRunner,
  holders: readonly PropertyHolder[],
  valueBlocks: ReadonlyMap<number, Block> = new Map(),
  valueChildren: ReadonlyMap<number, readonly Block[]> = new Map()
): Promise<Map<PropertyHolder, DescribedProperty[]>> {
  const entries = new Map<PropertyHolder, Array<[string, unknown]>>();
  const unknownIdents = new Set<string>();

  for (const holder of holders) {
    const list = displayedEntries(holder);
    if (list.length === 0) continue;
    entries.set(holder, list);
    for (const [ident] of list) {
      if (!DISPLAYED_BUILT_IN_PROPERTIES.has(ident)) unknownIdents.add(ident);
    }
  }
  if (entries.size === 0) return new Map();

  const schemas = await loadPropertySchemas(runQuery, [...unknownIdents]);
  const schemaOf = (ident: string): PropertySchema =>
    DISPLAYED_BUILT_IN_PROPERTIES.get(ident) ?? schemas.get(ident) ?? fallbackSchema(ident);

  // Parse every value first so all the entities they point at can be named in
  // one lookup.
  const parsed = new Map<PropertyHolder, Array<{ ident: string; items: ValueItem[] }>>();
  const wanted = new Set<number>();
  for (const [holder, list] of entries) {
    const holderItems = list.map(([ident, raw]) => {
      const items = parseValues(raw, valueKind(schemaOf(ident)));
      for (const item of items) {
        const id = "ref" in item ? item.ref : "maybeRef" in item ? item.maybeRef : undefined;
        if (id !== undefined && !valueBlocks.has(id)) wanted.add(id);
      }
      return { ident, items };
    });
    parsed.set(holder, holderItems);
  }

  const entities = await loadValueEntities(runQuery, [...wanted]);
  const lookup: EntityLookup = {
    get: (id) => {
      const local = valueBlocks.get(id);
      return local ? valueBlockEntity(local) : entities?.get(id);
    },
    complete: entities !== null,
  };

  const result = new Map<PropertyHolder, DescribedProperty[]>();
  for (const [holder, list] of parsed) {
    const rendered: DescribedProperty[] = [];
    for (const { ident, items } of list) {
      const schema = schemaOf(ident);
      const values = renderValues(items, schema, lookup, {
        tagHolder: ident === TAGS_IDENT ? holder : undefined,
        valueChildren,
      });
      if (values.length > 0) {
        rendered.push({
          title: schema.title,
          ident,
          values: values.map((value) => value.text),
          valueIds: values.map((value) => value.ids),
        });
      }
    }
    if (rendered.length > 0) result.set(holder, sortProperties(rendered));
  }
  return result;
}

/**
 * Formats a property as `Title: value, value`.
 *
 * @param indent - Indent for the continuation lines of a multi-line value,
 *   which then start with {@link VALUE_CONTINUATION_MARKER}; without it the
 *   text is returned as is
 */
export function formatProperty(property: RenderedProperty, indent?: string): string {
  const joined = property.values.filter((value) => value !== "").join(", ");
  const text = joined ? `${property.title}: ${joined}` : `${property.title}:`;
  if (indent === undefined) return text;
  const [first = "", ...rest] = text.split("\n");
  const marker = `${indent}${VALUE_CONTINUATION_MARKER}`;
  return [first, ...rest.map((line) => (line ? `${marker} ${line}` : marker))].join("\n");
}

/** One outline line for a property, and the blocks that go under it. */
export interface PropertyLine {
  property: RenderedProperty;
  /** Child blocks of the value block(s) the line shows */
  children: Block[];
}

/**
 * Lays a property out as outline lines, each with the child blocks of the
 * values it shows.
 *
 * @param valueChildren - Content blocks under value blocks, from
 *   {@link splitPropertyValueBlocks}
 *
 * @remarks
 * A property takes one line. When several of its values exist and any of
 * them has child blocks, each value takes a line of its own, so every child
 * block sits under the value it belongs to.
 */
export function propertyLines(
  property: RenderedProperty & { valueIds?: readonly (readonly number[])[] },
  valueChildren: ReadonlyMap<number, readonly Block[]>
): PropertyLine[] {
  const { title, ident, values } = property;
  const childrenOf = values.map((_, i) =>
    uniqueBlocks((property.valueIds?.[i] ?? []).flatMap((id) => valueChildren.get(id) ?? []))
  );
  if (values.length <= 1 || childrenOf.every((children) => children.length === 0)) {
    return [{ property: { title, ident, values }, children: childrenOf.flat() }];
  }
  return values.map((value, i) => ({
    property: { title, ident, values: [value] },
    children: childrenOf[i] ?? [],
  }));
}

/**
 * Lays a rendered page out as text.
 *
 * @returns A `Properties:` section, then the outline under `Blocks:`; a page
 *   with no tags or properties renders as its outline alone
 */
export function formatRenderedPage(page: RenderedPage): string {
  if (page.properties.length === 0) return page.content;
  return [
    "Properties:",
    ...page.properties.map((property) => `  ${formatProperty(property, "    ")}`),
    "",
    "Blocks:",
    page.content || "(none)",
  ].join("\n");
}

/**
 * Keys rendered properties by title, values joined with `", "`.
 *
 * @remarks
 * Titles are not unique - a user property may share a built-in's title - so a
 * repeated title is qualified with its ident rather than overwriting the first.
 */
export function propertiesByTitle(properties: readonly RenderedProperty[]): Record<string, string> {
  const byTitle: Record<string, string> = {};
  for (const property of properties) {
    const key =
      property.title in byTitle ? `${property.title} (${property.ident})` : property.title;
    byTitle[key] = property.values.filter((value) => value !== "").join(", ");
  }
  return byTitle;
}

/**
 * Renders a property page's closed-value choices as a `Choices` line.
 *
 * @param values - Value blocks from {@link splitPropertyValueBlocks}
 * @returns The choices in the page's order, or undefined when there are none
 *
 * @remarks
 * A property's choices (Status's Backlog/Todo/..., or a user property's) are
 * value blocks on the property's own page, so they leave the outline with the
 * other values. Without this line a property page would lose them.
 */
export function describeChoices(values: ReadonlyMap<number, Block>): RenderedProperty | undefined {
  const choices: string[] = [];
  for (const block of values.values()) {
    const marker = block.properties?.[CLOSED_VALUE_PROPERTY];
    if (marker === undefined || marker === null) continue;
    const text = block.title.trim()
      ? block.title
      : formatScalar(block.properties?.[PROPERTY_VALUE], "");
    if (text && !choices.includes(text)) choices.push(text);
  }
  return choices.length > 0
    ? { title: "Choices", ident: CHOICES_IDENT, values: choices }
    : undefined;
}

/**
 * Turns a value block that a caller asked for into a block the outline prints.
 *
 * @returns A copy without the markers that make it a value; a `number`
 *   value, which has no title, shows its number as its text
 *
 * @remarks
 * Value block uuids reach callers through `find_blocks`, `search_logseq` and
 * older `includeUuids` output, and `get_block` on one hands the value block
 * over as the root to render. Split out like any other value it would leave
 * nothing to print - not even the blocks written under it, which `getBlock`
 * returns for a value block as for any other. As a root it keeps its line.
 */
export function valueBlockAsRoot(block: Block): Block {
  const properties = { ...block.properties };
  delete properties[CREATED_FROM_PROPERTY];
  delete properties[CLOSED_VALUE_PROPERTY];
  const title = block.title.trim()
    ? block.title
    : (formatScalar(properties[PROPERTY_VALUE], "") ?? block.title);
  const { properties: _markers, ...rest } = block;
  return Object.keys(properties).length > 0 ? { ...rest, title, properties } : { ...rest, title };
}

/**
 * Writes the line that introduces each value block among the roots of a
 * render, naming the property it is a value of.
 *
 * @param blocks - The roots a caller asked to render
 * @returns Lines such as `Value of the "Location" property:` (or `Choice of
 *   ...` for one of a property's choices), keyed by value block id; roots
 *   that are not values are absent
 *
 * @remarks
 * Printed as a block, a value would otherwise pass for ordinary content.
 * `getBlock` sends the property as a summary that carries its title, so this
 * usually costs no query; any other shape (`{id}` from a pull, a bare id) is
 * named with one entity lookup. A property that cannot be named still gets
 * a line.
 */
export async function describeValueRoots(
  runQuery: QueryRunner,
  blocks: readonly Block[]
): Promise<Map<number, string>> {
  const roots = blocks.filter(isPropertyValueBlock);
  const intros = new Map<number, string>();
  if (roots.length === 0) return intros;

  const titles = new Map<number, string>();
  const propertyIds = new Map<number, number>();
  for (const block of roots) {
    const raw = block.properties?.[CREATED_FROM_PROPERTY];
    const record = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : undefined;
    const title = optionalString(record?.["title"])?.trim();
    const id = typeof raw === "number" ? raw : record?.["id"];
    if (title) titles.set(block.id, title);
    else if (typeof id === "number") propertyIds.set(block.id, id);
  }

  const entities =
    propertyIds.size > 0 ? await loadValueEntities(runQuery, [...propertyIds.values()]) : null;
  for (const [blockId, propertyId] of propertyIds) {
    const entity = entities?.get(propertyId);
    const title = entity?.title?.trim() || (entity?.ident && fallbackSchema(entity.ident).title);
    if (title) titles.set(blockId, title);
  }

  for (const block of roots) {
    const marker = block.properties?.[CLOSED_VALUE_PROPERTY];
    const choice = marker !== undefined && marker !== null;
    const title = titles.get(block.id);
    intros.set(
      block.id,
      title
        ? `${choice ? "Choice" : "Value"} of the "${title}" property:`
        : `${choice ? "Property choice" : "Property value"}:`
    );
  }
  return intros;
}

// =============================================================================
// Internals
// =============================================================================

/** A holder's shown properties as `[ident, raw value]`, tags first. */
function displayedEntries(holder: PropertyHolder): Array<[string, unknown]> {
  const list: Array<[string, unknown]> = [];
  if (holder.tags && holder.tags.length > 0) list.push([TAGS_IDENT, holder.tags]);
  for (const [ident, raw] of Object.entries(holder.properties ?? {})) {
    if (ident === TAGS_IDENT) continue;
    if (isDisplayedProperty(ident)) list.push([ident, raw]);
  }
  return list;
}

/** Whether a property's values are entity refs, scalars, or unknown. */
type ValueKind = "ref" | "scalar" | "unknown";

/** Classifies a property's values by its type. */
function valueKind(schema: PropertySchema): ValueKind {
  if (!schema.type) return "unknown";
  return REF_TYPES.has(schema.type) ? "ref" : "scalar";
}

/** Whether a number can be a Datascript entity id. */
function isEntityId(value: number): boolean {
  return Number.isInteger(value) && value > 0 && value <= MAX_ENTITY_ID;
}

/**
 * Splits a raw property value into items.
 *
 * @param kind - What the property's values are; decides what a bare number
 *   means
 *
 * @remarks
 * Refs arrive as `{id}` maps (`getPageBlocksTree`), `{id, title, ...}`
 * summaries (`getBlock`) or bare ids (`getPage`, which flattens refs to ids),
 * and many-valued properties as arrays. A bare number is only a ref when the
 * property is ref-typed: `datetime` values are numbers too. When the type is
 * unknown, a number in the entity-id range is tried as a ref first.
 */
function parseValues(raw: unknown, kind: ValueKind): ValueItem[] {
  if (raw === null || raw === undefined) return [];
  if (Array.isArray(raw)) return raw.flatMap((value) => parseValues(value, kind));
  if (typeof raw === "object") {
    const id = (raw as Record<string, unknown>)["id"];
    return typeof id === "number" ? [{ ref: id }] : [{ scalar: raw }];
  }
  if (typeof raw === "number" && kind === "ref") return [{ ref: raw }];
  if (typeof raw === "number" && kind === "unknown" && isEntityId(raw)) {
    return [{ maybeRef: raw }];
  }
  return [{ scalar: raw }];
}

/** Resolves value entities by id. */
interface EntityLookup {
  get(id: number): ValueEntity | undefined;
  /** False when the entity lookup failed, so a miss proves nothing */
  complete: boolean;
}

/** A rendered value and the entities it came from. */
interface RenderedValue {
  text: string;
  ids: number[];
}

/**
 * Renders a property's items, dropping values whose entity no longer exists.
 *
 * @param context.tagHolder - Set for a `Tags` line: the holder whose tags
 *   these are
 * @param context.valueChildren - Content blocks under value blocks; a value
 *   with some is kept even when its text is empty
 * @returns Values sorted by text; items that render alike are merged
 */
function renderValues(
  items: readonly ValueItem[],
  schema: PropertySchema,
  lookup: EntityLookup,
  context: {
    tagHolder: PropertyHolder | undefined;
    valueChildren: ReadonlyMap<number, readonly Block[]>;
  }
): RenderedValue[] {
  const values = new Map<string, number[]>();
  for (const item of items) {
    let text: string | undefined;
    let id: number | undefined;
    if ("scalar" in item) {
      text = formatScalar(item.scalar, schema.type);
    } else {
      id = "ref" in item ? item.ref : item.maybeRef;
      const entity = lookup.get(id);
      if (entity) {
        if (entity.recycled) continue;
        if (context.tagHolder && !showTag(entity, context.tagHolder)) continue;
        text = formatEntity(entity, schema.type);
      } else if (!lookup.complete) {
        // The lookup failed, so there is no telling what the id names, and an
        // id shown as a value is misleading. Dropping the value silently is
        // worse still: it hid a refused query for every node, date and tag.
        text = UNLOADED_VALUE;
        id = undefined;
      } else if ("maybeRef" in item) {
        // Nothing has that id, so it was a number after all.
        text = formatScalar(id, schema.type);
        id = undefined;
      }
    }
    // A value with child blocks keeps its line even with no text, so the
    // blocks have somewhere to sit.
    const hasChildren = id !== undefined && context.valueChildren.has(id);
    if (!text && !hasChildren) continue;
    const key = text ?? "";
    const ids = values.get(key) ?? [];
    if (id !== undefined && !ids.includes(id)) ids.push(id);
    values.set(key, ids);
  }
  return [...values]
    .map(([text, ids]) => ({ text, ids }))
    .sort((a, b) => a.text.localeCompare(b.text, undefined, { numeric: true }));
}

/**
 * Whether a tag belongs in the holder's `Tags` line.
 *
 * @remarks
 * A tag already written into the text (`#[[uuid]]`) shows there; listing it
 * again would only add noise.
 */
function showTag(tag: ValueEntity, holder: PropertyHolder): boolean {
  if (tag.hiddenTag) return false;
  if (tag.ident && KIND_TAGS.has(tag.ident)) return false;
  if (tag.uuid && holder.title?.includes(tag.uuid)) return false;
  return true;
}

/** Renders a ref value by what its property says it is. */
function formatEntity(entity: ValueEntity, type: string): string | undefined {
  const title = entity.title?.trim() ? entity.title : undefined;

  // A node property can point at a block (writes accept block uuids).
  if (type === "node" && entity.block && entity.uuid) return formatBlockValue(entity.uuid, title);

  const asNode = NODE_TYPES.has(type) || (!REF_TYPES.has(type) && entity.name !== undefined);
  if (asNode) {
    // A node value stored as a hidden value block holds the target's uuid as
    // its title; `[[uuid]]` is resolved to the target's title with the rest of
    // the text's references.
    const label = title ?? entity.uuid;
    if (!label) return undefined;
    return /^\[\[.*\]\]$/s.test(label) ? label : `[[${label}]]`;
  }

  if (entity.value !== undefined && entity.value !== null) {
    return formatScalar(entity.value, type);
  }
  return title;
}

/**
 * Renders a block a node value points at as `text ((uuid))`.
 *
 * @remarks
 * `[[block text]]` would read as a link to a page of that title, and written
 * back it would name (or, in block text, create) such a page. The uuid in
 * `((uuid))` form is what the write tools accept for a block, and it is how an
 * `includeUuids` outline line ends. Only the first line of the text is shown,
 * so a long block does not turn into a multi-line value.
 */
function formatBlockValue(uuid: string, title: string | undefined): string {
  const [first = "", ...rest] = (title ?? "").trim().split("\n");
  const text = first.trim() + (rest.length > 0 ? " …" : "");
  return text ? `${text} ((${uuid}))` : `((${uuid}))`;
}

/** Renders a value stored on the holder itself. */
function formatScalar(value: unknown, type: string): string | undefined {
  if (value === null || value === undefined) return undefined;
  if (typeof value === "number" && type === "datetime") return formatDateTime(value);
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return JSON.stringify(value);
}

/**
 * Renders epoch milliseconds as a date, with the time when there is one.
 *
 * @remarks
 * Deadlines and scheduled dates set without a time are stored at UTC
 * midnight (Logseq's `journal-day->utc-ms`), so those print as `YYYY-MM-DD`;
 * anything else prints as UTC `YYYY-MM-DDTHH:MMZ`.
 */
function formatDateTime(epochMs: number): string {
  const date = new Date(epochMs);
  if (!Number.isFinite(date.getTime())) return String(epochMs);
  const iso = date.toISOString();
  return epochMs % 86_400_000 === 0 ? iso.slice(0, 10) : `${iso.slice(0, 16)}Z`;
}

/** Built-ins in their fixed order, then user properties by title. */
function sortProperties<T extends RenderedProperty>(properties: T[]): T[] {
  const rank = (p: RenderedProperty): number => BUILT_IN_ORDER.get(p.ident) ?? BUILT_IN_ORDER.size;
  return properties.sort(
    (a, b) =>
      rank(a) - rank(b) ||
      a.title.localeCompare(b.title, undefined, { sensitivity: "base" }) ||
      a.ident.localeCompare(b.ident)
  );
}

/**
 * Title and type for a property the lookup did not return.
 *
 * @remarks
 * The name part of the ident is the best title left. The type stays unknown,
 * which {@link parseValues} treats with care.
 */
function fallbackSchema(ident: string): PropertySchema {
  return { title: ident.slice(ident.indexOf("/") + 1), type: "" };
}

/** Blocks without repeats, first occurrence kept. */
function uniqueBlocks(blocks: readonly Block[]): Block[] {
  const seen = new Set<number>();
  return blocks.filter((block) => {
    if (seen.has(block.id)) return false;
    seen.add(block.id);
    return true;
  });
}

/** Reads what display needs off a value block in the tree. */
function valueBlockEntity(block: Block): ValueEntity {
  return {
    uuid: block.uuid,
    title: block.title,
    value: block.properties?.[PROPERTY_VALUE],
  };
}

/**
 * Looks up the titles and types of user-defined properties.
 *
 * @param idents - Property idents with their leading colon
 * @returns Schemas keyed by ident; idents that cannot be inlined into a query
 *   safely, or that the graph does not know, are absent
 */
async function loadPropertySchemas(
  runQuery: QueryRunner,
  idents: readonly string[]
): Promise<Map<string, PropertySchema>> {
  const schemas = new Map<string, PropertySchema>();
  const inlinable = idents.filter(isInlinableIdent);
  if (inlinable.length === 0) return schemas;

  let rows: QueryResult;
  try {
    rows = await runQuery(`
      [:find ?ident ?title ?type
       :where
       [?p :db/ident ?ident]
       [(contains? ${identSet(inlinable)} ?ident)]
       [?p :block/title ?title]
       [(get-else $ ?p :logseq.property/type :default) ?type]]
    `);
  } catch {
    return schemas;
  }

  for (const [rawIdent, title, type] of rows) {
    if (typeof rawIdent !== "string" || typeof title !== "string") continue;
    const ident = rawIdent.startsWith(":") ? rawIdent : `:${rawIdent}`;
    schemas.set(ident, { title, type: String(type ?? "default").replace(/^:/, "") });
  }
  return schemas;
}

/**
 * Looks up the entities property values point at, by entity id.
 *
 * @returns Entities keyed by id, or null if the lookup failed
 *
 * @remarks
 * `ground` binds the ids directly, so the lookup costs one pull per id rather
 * than a scan of every entity in the graph.
 *
 * The `[?e :block/uuid _]` pattern is required, not decoration. Logseq's
 * datascript infers a query's missing `:in` from its data patterns, and a
 * query made only of `ground` gets `:in []`; the API always passes the
 * database, so Logseq 2.0.4 refused the query with `Extra inputs passed,
 * expected: [], got: 1` and every node, number, date and tag value went
 * missing from reads. Every entity a value can point at has a uuid, so the
 * pattern drops only ids that name nothing.
 */
async function loadValueEntities(
  runQuery: QueryRunner,
  ids: readonly number[]
): Promise<Map<number, ValueEntity> | null> {
  const entities = new Map<number, ValueEntity>();
  const safe = [...new Set(ids)].filter(isEntityId);
  if (safe.length === 0) return entities;

  let rows: QueryResult;
  try {
    rows = await runQuery(`
      [:find (pull ?e [:db/id :db/ident :block/uuid :block/title :block/name
                       :logseq.property/value :logseq.property/deleted-at
                       :logseq.property.class/hide-from-node
                       :logseq.property/created-from-property])
       :where
       [(ground [${safe.join(" ")}]) [?e ...]]
       [?e :block/uuid _]]
    `);
  } catch {
    return null;
  }

  for (const row of rows) {
    const raw = row[0];
    if (!raw || typeof raw !== "object") continue;
    const record = raw as Record<string, unknown>;
    const id = record["id"];
    if (typeof id !== "number") continue;
    const entity: ValueEntity = {
      uuid: optionalString(record["uuid"]),
      title: optionalString(record["title"]),
      ident: optionalString(record["ident"]),
      name: optionalString(record["name"]),
      value: record[PROPERTY_VALUE],
    };
    if (!isKnownEntity(entity)) continue;
    const deletedAt = record[":logseq.property/deleted-at"];
    entity.recycled = deletedAt !== undefined && deletedAt !== null;
    entity.hiddenTag = record[":logseq.property.class/hide-from-node"] === true;
    const fromProperty = record[CREATED_FROM_PROPERTY];
    entity.block =
      entity.uuid !== undefined &&
      entity.name === undefined &&
      entity.ident === undefined &&
      (fromProperty === undefined || fromProperty === null);
    entities.set(id, entity);
  }
  return entities;
}

/**
 * Whether a pulled entity exists.
 *
 * @remarks
 * Datascript's pull always fills in `:db/id`, so pulling an id that no entity
 * has yields `{"id": 7}` rather than nothing. Every entity a value can point
 * at has at least a uuid; a pull with none of the attributes asked for is an
 * id with no datoms, which lets a number of unknown meaning show as a number.
 */
function isKnownEntity(entity: ValueEntity): boolean {
  return (
    entity.uuid !== undefined ||
    entity.title !== undefined ||
    entity.ident !== undefined ||
    entity.name !== undefined ||
    (entity.value !== undefined && entity.value !== null)
  );
}

/** A string field, or undefined when absent. */
function optionalString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}
