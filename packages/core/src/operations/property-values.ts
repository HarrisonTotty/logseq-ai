/**
 * Typed property values for DB graphs: turning what a caller sends into what
 * Logseq stores, and reading it back.
 *
 * @remarks
 * `upsertBlockProperty` converts a value itself, from the property's type
 * (2.0.4 source: `set-block-properties!` in the API layer, then
 * `convert-ref-property-value` in the outliner), and several inputs go wrong
 * without an error:
 * - a node property given a page title stores a new text value block, not a
 *   link to the page;
 * - a text property given a whole number links whatever entity has that
 *   number as its `:db/id`;
 * - a single-valued property given an array fails, even an array of one.
 *
 * So values are converted here first, from the property's schema: node values
 * become the entity ids of existing pages (or blocks), dates the ids of
 * journal pages, checkboxes booleans and numbers numbers. Everything is
 * resolved before anything is written, so a typo fails the call instead of
 * leaving half the values behind.
 *
 * Types outside {@link USER_PROPERTY_TYPES} (built-in schema types such as
 * `page` or `class`, used by `:block/alias` and `:block/tags`) are written
 * exactly as given, as before.
 *
 * @module
 */

import type { PropertyCardinality } from "../types.js";
import { LogseqValidationError } from "../errors.js";
import {
  EMPTY_PLACEHOLDER_IDENT,
  PROPERTY_CLASSES_PROPERTY_IDENT,
  TAG_EXTENDS_PROPERTY_IDENT,
  USER_PROPERTY_TYPES,
} from "../db-idents.js";
import {
  assertUuid,
  escapeQueryString,
  isUuid,
  isoToEpochMs,
  isoToJournalDay,
  journalDayToIso,
  notRecycled,
} from "./helpers.js";
import { keywordName } from "./properties.js";

/** Runs a Datalog query and returns its rows. */
export type RunQuery = (query: string) => Promise<unknown[][]>;

/** Reads a stored flag: Logseq leaves absent attributes out, so false or null. @internal */
const flag = (value: unknown): boolean => value !== false && value !== null && value !== undefined;

/** Builds a Datalog set literal of strings. @internal */
const stringSet = (values: Iterable<string>): string =>
  [...values].map((value) => `"${escapeQueryString(value)}"`).join(" ");

/** Builds a Datalog set literal of uuids. @internal */
const uuidSet = (values: Iterable<string>): string =>
  [...values].map((value) => `#uuid "${assertUuid(value)}"`).join(" ");

// =============================================================================
// Schema
// =============================================================================

/** A tag a node property's values must carry. */
export interface AllowedTag {
  id: number;
  title: string;
}

/** What writing a property needs to know about it. */
export interface PropertyWriteSchema {
  /** `:db/ident`, with the leading colon */
  ident: string;
  /** `:db/id` of the property entity */
  id: number;
  /** Value type as Logseq names it (`default` is text) */
  type: string;
  cardinality: PropertyCardinality;
  /** Live tags a node value must carry one of (`:logseq.property/classes`) */
  allowedTags: AllowedTag[];
  /** The property sits in the recycle bin */
  recycled: boolean;
}

/** The part of a schema that decides how a value is converted. @internal */
type WriteSchema = Pick<PropertyWriteSchema, "type" | "cardinality" | "allowedTags">;

/** The schema a property created by a write gets: text, one value. @internal */
const NEW_PROPERTY_SCHEMA: WriteSchema = { type: "default", cardinality: "one", allowedTags: [] };

/**
 * Loads the type, cardinality and allowed tags of properties, by ident.
 *
 * @param idents - `:db/ident`s with the leading colon, as `getPropertyIndex`
 *   gives them
 * @returns Schemas keyed by ident; an ident that matches nothing is absent
 *
 * @remarks
 * Read fresh for every write rather than cached with the title index, because
 * the type decides how a value is converted and a schema edited in the UI
 * since the index was loaded must not be written with the old one. Idents are
 * compared as strings (`str`) so any ident works, whatever characters it has.
 * The allowed-tags query only runs when a node property is involved.
 */
export async function loadWriteSchemas(
  run: RunQuery,
  idents: readonly string[]
): Promise<Map<string, PropertyWriteSchema>> {
  const schemas = new Map<string, PropertyWriteSchema>();
  const unique = [...new Set(idents)];
  if (unique.length === 0) return schemas;

  const rows = await run(`
    [:find ?ident ?p ?type ?cardinality ?deleted
     :where
     [?p :db/ident ?ident-kw]
     [(str ?ident-kw) ?ident]
     [(contains? #{${stringSet(unique)}} ?ident)]
     [(get-else $ ?p :logseq.property/type :default) ?type]
     [(get-else $ ?p :db/cardinality :db.cardinality/one) ?cardinality]
     [(get-else $ ?p :logseq.property/deleted-at false) ?deleted]]
  `);

  for (const [ident, id, type, cardinality, deleted] of rows) {
    schemas.set(String(ident), {
      ident: String(ident),
      id: Number(id),
      type: keywordName(type),
      cardinality: keywordName(cardinality) === "many" ? "many" : "one",
      allowedTags: [],
      recycled: flag(deleted),
    });
  }

  const nodeProperties = [...schemas.values()].filter((schema) => schema.type === "node");
  if (nodeProperties.length > 0) {
    const allowedRows = await run(`
      [:find ?p ?t ?title
       :where
       [?p ${PROPERTY_CLASSES_PROPERTY_IDENT} ?t]
       [(contains? #{${nodeProperties.map((schema) => schema.id).join(" ")}} ?p)]
       [?t :block/title ?title]
       ${notRecycled("?t")}]
    `);
    for (const [propertyId, tagId, title] of allowedRows) {
      const schema = nodeProperties.find((candidate) => candidate.id === Number(propertyId));
      schema?.allowedTags.push({ id: Number(tagId), title: String(title) });
    }
  }

  return schemas;
}

// =============================================================================
// Preparing values
// =============================================================================

/** One value, converted for writing. */
export type PreparedValue =
  /** A page or block, written as its `:db/id` */
  | { kind: "node"; id: number; uuid: string; title: string }
  /**
   * A journal page, written as its `:db/id`; no id yet means it is created
   * first. The uuid is there to catch a journal given as its own value.
   */
  | {
      kind: "journal";
      iso: string;
      day: number;
      id?: number | undefined;
      uuid?: string;
      title?: string;
    }
  | { kind: "text"; text: string }
  | { kind: "number"; value: number }
  | { kind: "checkbox"; value: boolean }
  /** A datetime, in epoch milliseconds */
  | { kind: "datetime"; value: number };

/** A property write that has been resolved and converted but not made. */
export type PreparedProperty = {
  /** The key as the caller wrote it */
  key: string;
  /** Undefined when the property does not exist yet; it is created as text on write */
  ident: string | undefined;
  type: string;
  cardinality: PropertyCardinality;
} & (
  | {
      /** Converted values; empty clears the property */
      asIs: false;
      values: PreparedValue[];
    }
  | {
      /** A built-in schema type: the value is written exactly as given */
      asIs: true;
      value: unknown;
    }
);

/** A key of a property map, resolved to its ident or to nothing. */
export interface PropertyKeyEntry {
  key: string;
  ident: string | undefined;
  value: unknown;
}

/** A node reference as the caller wrote it, before resolution. @internal */
interface NodeRef {
  kind: "node-ref";
  /** Title or uuid, unwrapped */
  ref: string;
}

/** A date as the caller wrote it, before the journal lookup. @internal */
interface DateRef {
  kind: "date-ref";
  iso: string;
  day: number;
}

/**
 * A date given as a journal page's title (`Dec 9th, 2026`, or `[[...]]` as
 * reads render it), before the title lookup. @internal
 */
interface JournalTitleRef {
  kind: "journal-title-ref";
  /** Title, unwrapped */
  title: string;
  /** The value as the caller wrote it, for messages */
  given: string;
}

type ParsedValue = PreparedValue | NodeRef | DateRef | JournalTitleRef;

const CONVERTED_TYPES: ReadonlySet<string> = new Set(USER_PROPERTY_TYPES);

/** Quotes a caller's value for an error message. @internal */
const show = (value: unknown): string =>
  typeof value === "string" ? JSON.stringify(value) : String(value);

/**
 * Strips the markup a caller may copy along with a node value: `[[Title]]` or
 * `[[uuid]]` from a link, `((uuid))` from `get_page` output.
 * @internal
 */
function unwrapNodeRef(value: string): string {
  const trimmed = value.trim();
  const wrapped = /^\[\[(.*)\]\]$/.exec(trimmed) ?? /^\(\((.*)\)\)$/.exec(trimmed);
  return (wrapped?.[1] ?? trimmed).trim();
}

/** A number as text, strictly: no blanks, hex or trailing junk. @internal */
const NUMBER_TEXT = /^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/;

/**
 * Reads a number, or a number written as text.
 *
 * @returns The number, or undefined if the value is not one
 *
 * @remarks
 * Only finite numbers count. Text such as `"1e400"` reads as `Infinity`,
 * which `JSON.stringify` sends as `null`, and Logseq treats a null value as
 * "remove the property" - the write would clear it instead of failing.
 *
 * @internal
 */
function parseNumber(element: unknown): number | undefined {
  const parsed =
    typeof element === "number"
      ? element
      : typeof element === "string" && NUMBER_TEXT.test(element.trim())
        ? Number(element.trim())
        : undefined;
  return parsed !== undefined && Number.isFinite(parsed) ? parsed : undefined;
}

/** Checks that a `YYYY-MM-DD` string names a real calendar day. @internal */
function parseIsoDate(text: string): { iso: string; day: number } | undefined {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  if (!match) return undefined;
  const [, year, month, day] = match.map(Number) as [number, number, number, number];
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1) return undefined;
  if (date.getUTCDate() !== day) return undefined;
  return { iso: text, day: isoToJournalDay(text) };
}

/**
 * An ISO 8601 date and time: `T` or a space, `HH:MM`, optional seconds and
 * fraction, then `Z` or an offset (`+01:00`, `+0100`), if any. @internal
 */
const ISO_DATE_TIME =
  /^(\d{4}-\d{2}-\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?$/i;

/**
 * Reads an ISO 8601 date or date and time as epoch milliseconds.
 *
 * @returns The instant, a problem description, or undefined when the text is
 *   not ISO 8601 at all
 *
 * @remarks
 * Reads render a datetime as `YYYY-MM-DD` when it falls on UTC midnight
 * (how Logseq stores a deadline set without a time) and as UTC
 * `YYYY-MM-DDTHH:MMZ` otherwise, so both are read back as UTC: a date alone
 * is UTC midnight. A time without `Z` or an offset is refused rather than
 * read in the server's time zone, which the caller cannot see.
 *
 * @internal
 */
function parseIsoDateTime(text: string): number | string | undefined {
  if (parseIsoDate(text)) return isoToEpochMs(text);

  const match = ISO_DATE_TIME.exec(text);
  if (!match) return undefined;
  const [, isoDay = "", hour = "", minute = "", second = "0", fraction = "", zone] = match;
  if (!parseIsoDate(isoDay) || Number(hour) > 23 || Number(minute) > 59 || Number(second) > 59) {
    return `${show(text)} is not a valid date and time`;
  }
  if (!zone) {
    return `${show(text)} has no time zone - add Z (UTC) or an offset such as +01:00`;
  }
  const offset = zone.toUpperCase() === "Z" ? "Z" : zone.replace(/^([+-]\d{2}):?(\d{2})$/, "$1:$2");
  const ms = Date.parse(
    `${isoDay}T${hour}:${minute}:${second.padStart(2, "0")}${fraction}${offset}`
  );
  return Number.isFinite(ms) ? ms : `${show(text)} is not a valid date and time`;
}

/**
 * Converts one element of a value for a property of a user type.
 *
 * @returns The parsed value, or a problem description
 * @internal
 */
function parseElement(type: string, element: unknown): ParsedValue | string {
  switch (type) {
    case "node": {
      if (typeof element !== "string") {
        return `expects page titles or uuids, not ${show(element)}`;
      }
      const ref = unwrapNodeRef(element);
      return ref ? { kind: "node-ref", ref } : `${show(element)} names no page`;
    }
    case "date": {
      // `[[Dec 9th, 2026]]` is how reads render a date value.
      const text = typeof element === "string" ? unwrapNodeRef(element) : "";
      const parsed = parseIsoDate(text);
      if (parsed) return { kind: "date-ref", ...parsed };
      return text && typeof element === "string"
        ? { kind: "journal-title-ref", title: text, given: element }
        : `${show(element)} is not a date - use YYYY-MM-DD or a journal page's title`;
    }
    case "checkbox": {
      if (typeof element === "boolean") return { kind: "checkbox", value: element };
      const text = typeof element === "string" ? element.trim().toLowerCase() : "";
      if (text === "true" || text === "false") return { kind: "checkbox", value: text === "true" };
      return `${show(element)} is not true or false`;
    }
    case "number": {
      const value = parseNumber(element);
      return value === undefined ? `${show(element)} is not a number` : { kind: "number", value };
    }
    case "datetime": {
      // Logseq validates a datetime with `number?` (epoch milliseconds), so
      // an ISO date is converted here; sent as text it would fail mid-write.
      const number = parseNumber(element);
      const value =
        number ?? (typeof element === "string" ? parseIsoDateTime(element.trim()) : undefined);
      if (typeof value === "number") return { kind: "datetime", value };
      return (
        value ??
        `${show(element)} is not a datetime - use YYYY-MM-DD (UTC midnight), an ISO 8601 date ` +
          `and time with Z or an offset (YYYY-MM-DDTHH:MMZ), or epoch milliseconds`
      );
    }
    default: {
      // Text and url. A number has to be sent as text: Logseq would read a
      // whole number as the :db/id of an entity to link.
      if (typeof element === "string") return { kind: "text", text: element };
      if (typeof element === "number" || typeof element === "boolean") {
        return { kind: "text", text: String(element) };
      }
      return `${show(element)} is not text`;
    }
  }
}

/**
 * Splits a value into its elements and converts each one.
 *
 * @remarks
 * A string is always one value: titles can contain commas, so nothing is
 * split. An empty string, an empty array or null clears the property, and
 * empty strings inside an array are dropped.
 *
 * @internal
 */
function parseValue(
  key: string,
  value: unknown,
  schema: { type: string; cardinality: PropertyCardinality },
  problems: string[]
): ParsedValue[] {
  const list: unknown[] =
    value === null || value === "" ? [] : Array.isArray(value) ? [...value] : [value];
  const elements = list.filter((element) => element !== "");

  if (schema.cardinality === "one" && elements.length > 1) {
    problems.push(
      `${key}: takes a single value, but ${elements.length} were given ` +
        `(${elements.map(show).join(", ")})`
    );
    return [];
  }

  const parsed: ParsedValue[] = [];
  for (const element of elements) {
    if (Array.isArray(element) || (typeof element === "object" && element !== null)) {
      problems.push(`${key}: ${JSON.stringify(element)} is not a value this tool can write`);
      continue;
    }
    const result = parseElement(schema.type, element);
    if (typeof result === "string") problems.push(`${key}: ${result}`);
    else parsed.push(result);
  }
  return parsed;
}

// =============================================================================
// Resolving node values
// =============================================================================

/** A page or block a node value may name. @internal */
interface NodeCandidate {
  id: number;
  uuid: string;
  title: string;
  recycled: boolean;
  /** A tag or property (it has a `:db/ident`) rather than a content page */
  schemaEntity?: boolean;
}

/** Everything the node lookups found, for every property at once. @internal */
interface NodeLookup {
  /** Pages by lowercased title, live and recycled */
  byName: Map<string, NodeCandidate[]>;
  /** Pages and blocks by lowercased uuid */
  byUuid: Map<string, NodeCandidate>;
  /** Tags of candidates, only loaded when a property has allowed tags */
  tagsOf: Map<number, number[]>;
  /** Parent tags, only loaded when a property has allowed tags */
  parentsOf: Map<number, number[]>;
}

/**
 * Looks up every node value of every property in a few queries.
 *
 * @remarks
 * Titles are matched against `:block/name` (Logseq's lowercased title), which
 * only pages have. Uuids can name a page or a block; a block counts as
 * recycled when its page is. Tags and parent tags are only loaded when a
 * property restricts its values to tags.
 *
 * @internal
 */
async function lookUpNodes(
  run: RunQuery,
  refs: readonly NodeRef[],
  needTags: boolean
): Promise<NodeLookup> {
  const names = new Set<string>();
  const uuids = new Set<string>();
  for (const { ref } of refs) {
    if (isUuid(ref)) uuids.add(ref.toLowerCase());
    else names.add(ref.toLowerCase());
  }

  const [nameRows, uuidRows, recycledPageRows] = await Promise.all([
    names.size === 0
      ? Promise.resolve([])
      : run(`
          [:find ?name ?p ?uuid ?title ?deleted ?ident
           :where
           [?p :block/name ?name]
           [(contains? #{${stringSet(names)}} ?name)]
           [?p :block/uuid ?uuid]
           [(get-else $ ?p :block/title "") ?title]
           [(get-else $ ?p :logseq.property/deleted-at false) ?deleted]
           [(get-else $ ?p :db/ident "") ?ident]]
        `),
    uuids.size === 0
      ? Promise.resolve([])
      : run(`
          [:find ?uuid ?e ?title ?deleted
           :where
           [?e :block/uuid ?uuid]
           [(contains? #{${uuidSet(uuids)}} ?uuid)]
           [(get-else $ ?e :block/title "") ?title]
           [(get-else $ ?e :logseq.property/deleted-at false) ?deleted]]
        `),
    uuids.size === 0
      ? Promise.resolve([])
      : run(`
          [:find ?uuid
           :where
           [?e :block/uuid ?uuid]
           [(contains? #{${uuidSet(uuids)}} ?uuid)]
           [?e :block/page ?pg]
           [?pg :logseq.property/deleted-at _]]
        `),
  ]);

  const byName = new Map<string, NodeCandidate[]>();
  for (const [name, id, uuid, title, deleted, ident] of nameRows) {
    const candidate = {
      id: Number(id),
      uuid: String(uuid),
      title: String(title),
      recycled: flag(deleted),
      schemaEntity: String(ident ?? "") !== "",
    };
    const list = byName.get(String(name));
    if (list) list.push(candidate);
    else byName.set(String(name), [candidate]);
  }

  const onRecycledPage = new Set(recycledPageRows.map((row) => String(row[0]).toLowerCase()));
  const byUuid = new Map<string, NodeCandidate>();
  for (const [uuid, id, title, deleted] of uuidRows) {
    const key = String(uuid).toLowerCase();
    byUuid.set(key, {
      id: Number(id),
      uuid: String(uuid),
      title: String(title),
      recycled: flag(deleted) || onRecycledPage.has(key),
    });
  }

  const tagsOf = new Map<number, number[]>();
  const parentsOf = new Map<number, number[]>();
  const ids = new Set([...byName.values()].flat().map((candidate) => candidate.id));
  for (const candidate of byUuid.values()) ids.add(candidate.id);
  if (needTags && ids.size > 0) {
    const [tagRows, parentRows] = await Promise.all([
      run(`
        [:find ?n ?t
         :where
         [?n :block/tags ?t]
         [(contains? #{${[...ids].join(" ")}} ?n)]]
      `),
      run(`[:find ?t ?parent :where [?t ${TAG_EXTENDS_PROPERTY_IDENT} ?parent]]`),
    ]);
    addEdges(tagsOf, tagRows);
    addEdges(parentsOf, parentRows);
  }

  return { byName, byUuid, tagsOf, parentsOf };
}

/** Adds `[from to]` rows to an adjacency map. @internal */
function addEdges(map: Map<number, number[]>, rows: readonly unknown[][]): void {
  for (const [from, to] of rows) {
    const list = map.get(Number(from));
    if (list) list.push(Number(to));
    else map.set(Number(from), [Number(to)]);
  }
}

/**
 * Tells whether a node carries one of the allowed tags, or a tag that extends
 * one of them (at any depth).
 * @internal
 */
function carriesAllowedTag(lookup: NodeLookup, nodeId: number, allowed: Set<number>): boolean {
  const seen = new Set<number>();
  const queue = [...(lookup.tagsOf.get(nodeId) ?? [])];
  for (let tag = queue.shift(); tag !== undefined; tag = queue.shift()) {
    if (allowed.has(tag)) return true;
    if (seen.has(tag)) continue;
    seen.add(tag);
    queue.push(...(lookup.parentsOf.get(tag) ?? []));
  }
  return false;
}

/** Names the allowed tags for a message: `#Team or #Squad`. @internal */
const allowedTagText = (allowed: readonly AllowedTag[]): string =>
  allowed.map((tag) => `#${tag.title}`).join(" or ");

/**
 * Picks the node a reference names, for one property.
 *
 * @returns The node, or a problem description
 *
 * @remarks
 * Logseq lets two pages share a title when their tags differ ("Apple
 * #Company", "Apple #Fruit"), and a tag or property is a page too, so a title
 * can match several live entities. When the property allows only some tags,
 * the candidates that do not carry one are set aside first. Of what is left,
 * a single content page wins over tags and properties with its title (a page
 * "Platform" over a tag "Platform"); anything else still ambiguous is refused.
 *
 * @internal
 */
function pickNode(
  lookup: NodeLookup,
  ref: string,
  allowed: readonly AllowedTag[]
): PreparedValue | string {
  const allowedIds = new Set(allowed.map((tag) => tag.id));
  const fits = (candidate: NodeCandidate): boolean =>
    allowedIds.size === 0 || carriesAllowedTag(lookup, candidate.id, allowedIds);
  const node = (candidate: NodeCandidate): PreparedValue => ({
    kind: "node",
    id: candidate.id,
    uuid: candidate.uuid,
    title: candidate.title,
  });
  const notTagged = `is not tagged ${allowedTagText(allowed)} (or a tag that extends one)`;

  if (isUuid(ref)) {
    const candidate = lookup.byUuid.get(ref.toLowerCase());
    if (!candidate) return `no page or block has uuid ${ref}`;
    if (candidate.recycled)
      return `${show(candidate.title || ref)} (uuid ${ref}) is in the recycle bin`;
    if (!fits(candidate)) return `${show(candidate.title || ref)} (uuid ${ref}) ${notTagged}`;
    return node(candidate);
  }

  const all = lookup.byName.get(ref.toLowerCase()) ?? [];
  const live = all.filter((candidate) => !candidate.recycled);
  if (live.length === 0) {
    return all.length > 0
      ? `page ${show(ref)} is in the recycle bin; restore it with restore_page first`
      : `no page titled ${show(ref)} - create it first (values never create pages)`;
  }
  const fitting = live.filter(fits);
  const [only] = fitting;
  if (!only) return `page ${show(live[0]?.title ?? ref)} ${notTagged}`;
  if (fitting.length === 1) return node(only);

  const pages = fitting.filter((candidate) => !candidate.schemaEntity);
  const [page] = pages;
  if (page && pages.length === 1) return node(page);
  return (
    `${show(ref)} is ambiguous: ${fitting.length} pages have that title ` +
    `(${fitting.map((candidate) => `uuid ${candidate.uuid}`).join(", ")}); pass the uuid instead`
  );
}

/** A journal page found by date. */
export interface JournalCandidate {
  id: number;
  uuid: string;
  title: string;
  recycled: boolean;
}

/**
 * Looks journal pages up by `:block/journal-day`, live and recycled.
 *
 * @remarks
 * By day rather than title, because a journal's title depends on the graph's
 * date format.
 */
export async function findJournalPages(
  run: RunQuery,
  days: ReadonlySet<number>
): Promise<Map<number, JournalCandidate[]>> {
  const journals = new Map<number, JournalCandidate[]>();
  if (days.size === 0) return journals;
  const rows = await run(`
    [:find ?day ?p ?uuid ?title ?deleted
     :where
     [?p :block/journal-day ?day]
     [(contains? #{${[...days].join(" ")}} ?day)]
     [?p :block/uuid ?uuid]
     [(get-else $ ?p :block/title "") ?title]
     [(get-else $ ?p :logseq.property/deleted-at false) ?deleted]]
  `);
  for (const [day, id, uuid, title, deleted] of rows) {
    const candidate = {
      id: Number(id),
      uuid: String(uuid),
      title: String(title),
      recycled: flag(deleted),
    };
    const list = journals.get(Number(day));
    if (list) list.push(candidate);
    else journals.set(Number(day), [candidate]);
  }
  return journals;
}

/** A journal page found by title, with its day. @internal */
interface TitledJournal extends JournalCandidate {
  day: number;
}

/**
 * Looks journal pages up by title (`:block/name`, Logseq's lowercased
 * title), live and recycled.
 *
 * @returns Journals keyed by lowercased title
 *
 * @remarks
 * Reads render a date value as its journal page's title, in whatever date
 * format the graph uses, so a title is matched against the journals that
 * exist rather than parsed. A title no journal has names no day.
 *
 * @internal
 */
async function findJournalPagesByTitle(
  run: RunQuery,
  names: ReadonlySet<string>
): Promise<Map<string, TitledJournal[]>> {
  const journals = new Map<string, TitledJournal[]>();
  if (names.size === 0) return journals;
  const rows = await run(`
    [:find ?name ?p ?uuid ?title ?day ?deleted
     :where
     [?p :block/name ?name]
     [(contains? #{${stringSet(names)}} ?name)]
     [?p :block/journal-day ?day]
     [?p :block/uuid ?uuid]
     [(get-else $ ?p :block/title "") ?title]
     [(get-else $ ?p :logseq.property/deleted-at false) ?deleted]]
  `);
  for (const [name, id, uuid, title, day, deleted] of rows) {
    const journal = {
      id: Number(id),
      uuid: String(uuid),
      title: String(title),
      day: Number(day),
      recycled: flag(deleted),
    };
    const list = journals.get(String(name));
    if (list) list.push(journal);
    else journals.set(String(name), [journal]);
  }
  return journals;
}

/** Identity of a converted value, for dropping repeats. @internal */
function valueKey(value: PreparedValue): string {
  switch (value.kind) {
    case "node":
      return `#${value.id}`;
    case "journal":
      return `@${value.day}`;
    case "text":
      return `t:${value.text}`;
    default:
      return `v:${String(value.value)}`;
  }
}

/**
 * Converts the values of a property map from each property's schema.
 *
 * @param entries - Keys resolved to idents; an undefined ident is a property
 *   that will be created as a single-valued text property
 * @param schemas - Schemas of the resolved properties, from
 *   {@link loadWriteSchemas}
 * @returns One prepared write per entry, in order
 * @throws {LogseqValidationError} Naming every value that could not be
 *   converted or resolved, before anything is written
 *
 * @remarks
 * Node values must name existing pages (titles, `[[Title]]`) or pages and
 * blocks (uuids); nothing is created. Dates are `YYYY-MM-DD`, whose journal
 * pages may be missing and are then created on write, or the title of an
 * existing journal page (`[[Dec 9th, 2026]]`, as reads render a date), so a
 * value read with `get_page` can be written back as it is.
 */
export async function preparePropertyValues(
  run: RunQuery,
  entries: readonly PropertyKeyEntry[],
  schemas: ReadonlyMap<string, PropertyWriteSchema>
): Promise<PreparedProperty[]> {
  const problems: string[] = [];

  const parsed = entries.map(
    (
      entry
    ): { entry: PropertyKeyEntry; schema: WriteSchema; asIs: boolean; values: ParsedValue[] } => {
      const schema = (entry.ident && schemas.get(entry.ident)) || NEW_PROPERTY_SCHEMA;
      // Built-in schema types are written exactly as given, as they always were.
      if (!CONVERTED_TYPES.has(schema.type)) return { entry, schema, asIs: true, values: [] };
      const values = parseValue(entry.key, entry.value, schema, problems);
      return { entry, schema, asIs: false, values };
    }
  );

  const refs = parsed.flatMap((item) =>
    item.values.filter((value): value is NodeRef => value.kind === "node-ref")
  );
  const needTags = parsed.some(
    (item) => item.schema.allowedTags.length > 0 && item.values.some((v) => v.kind === "node-ref")
  );
  const days = new Set(
    parsed.flatMap((item) =>
      item.values.filter((value): value is DateRef => value.kind === "date-ref").map((v) => v.day)
    )
  );
  const journalTitles = new Set(
    parsed.flatMap((item) =>
      item.values
        .filter((value): value is JournalTitleRef => value.kind === "journal-title-ref")
        .map((value) => value.title.toLowerCase())
    )
  );

  // The lookups issue no queries when there is nothing to look up.
  const [nodes, journals, titledJournals] = await Promise.all([
    lookUpNodes(run, refs, needTags),
    findJournalPages(run, days),
    findJournalPagesByTitle(run, journalTitles),
  ]);

  const prepared: PreparedProperty[] = [];
  for (const { entry, schema, asIs, values } of parsed) {
    const base = {
      key: entry.key,
      ident: entry.ident,
      type: schema.type,
      cardinality: schema.cardinality,
    };
    if (asIs) {
      prepared.push({ ...base, asIs: true, value: entry.value });
      continue;
    }

    const resolved = new Map<string, PreparedValue>();
    for (const value of values) {
      let result: PreparedValue | string;
      if (value.kind === "node-ref") {
        result = pickNode(nodes, value.ref, schema.allowedTags);
      } else if (value.kind === "date-ref") {
        const live = (journals.get(value.day) ?? []).filter((journal) => !journal.recycled);
        const [journal] = live;
        if (journal) {
          result = {
            kind: "journal",
            iso: value.iso,
            day: value.day,
            id: journal.id,
            uuid: journal.uuid,
            title: journal.title,
          };
        } else if (journals.has(value.day)) {
          result = `the journal page for ${value.iso} is in the recycle bin; restore it first`;
        } else {
          result = { kind: "journal", iso: value.iso, day: value.day };
        }
      } else if (value.kind === "journal-title-ref") {
        const found = titledJournals.get(value.title.toLowerCase()) ?? [];
        const [journal] = found.filter((candidate) => !candidate.recycled);
        if (journal) {
          result = {
            kind: "journal",
            iso: journalDayToIso(journal.day) ?? String(journal.day),
            day: journal.day,
            id: journal.id,
            uuid: journal.uuid,
            title: journal.title,
          };
        } else if (found.length > 0) {
          result = `the journal page ${show(value.title)} is in the recycle bin; restore it first`;
        } else {
          result =
            `${show(value.given)} is not a date - use YYYY-MM-DD or the title of an existing ` +
            `journal page`;
        }
      } else {
        result = value;
      }

      if (typeof result === "string") problems.push(`${entry.key}: ${result}`);
      else resolved.set(valueKey(result), result);
    }
    prepared.push({ ...base, asIs: false, values: [...resolved.values()] });
  }

  if (problems.length > 0) {
    throw new LogseqValidationError(
      `Nothing was written - these property values could not be used: ${problems.join("; ")}.`,
      "properties",
      problems
    );
  }
  return prepared;
}

// =============================================================================
// Writing
// =============================================================================

/**
 * The value to hand `upsertBlockProperty` for a converted property.
 *
 * @remarks
 * A single-valued property gets a scalar: Logseq refuses any array for it.
 * A many-valued one gets an array, written with `reset` so the stored values
 * end up as the ones given rather than added to the old ones.
 *
 * @throws {Error} If a journal value has no id yet; journals are created
 *   before the payload is built
 */
export function writePayload(
  property: PreparedProperty & { asIs: false }
): number | string | boolean | Array<number | string | boolean> {
  const payloads = property.values.map((value): number | string | boolean => {
    switch (value.kind) {
      case "node":
        return value.id;
      case "journal":
        if (value.id === undefined) {
          throw new Error(`The journal page for ${value.iso} has not been created yet`);
        }
        return value.id;
      case "text":
        return value.text;
      default:
        return value.value;
    }
  });
  if (property.cardinality === "many") return payloads;
  const [single] = payloads;
  if (single === undefined) throw new Error(`No value to write for "${property.key}"`);
  return single;
}

// =============================================================================
// Reading back
// =============================================================================

/** A stored property value, as read back. */
export interface StoredValue {
  /** `:db/id` of the referenced entity, for ref-typed properties */
  id?: number;
  /** What the value reads as: an entity's title or value, or the raw value */
  text: string;
}

/**
 * Property types whose values are references to other entities
 * (`all-ref-property-types` in the 2.0.4 source). Text, url and number values
 * are value blocks; node and date values are the pages themselves.
 * @internal
 */
const REF_TYPES: ReadonlySet<string> = new Set([
  "default",
  "url",
  "number",
  "date",
  "node",
  "asset",
  "entity",
  "class",
  "page",
  "property",
]);

/**
 * Reads the values a node holds for some properties, by ident.
 *
 * @param uuid - The page or block
 * @param properties - Idents (with the leading colon) and their types
 * @returns Values keyed by ident; a property the node does not hold maps to
 *   an empty list
 *
 * @remarks
 * Read with Datalog rather than `getPageProperties`, which keys its result by
 * ident string rather than title (`readable-properties` with `key-fn str` in
 * the 2.0.4 source) and flattens ref values to their titles. Here a reference
 * keeps its entity id, so a node value is checked against the page it was
 * resolved to and two pages with one title are not confused.
 *
 * The node's own datoms are scanned (`[?e ?a ?v]` with `?e` bound, which is
 * an index lookup) and the attribute compared as a string, so any ident
 * works. Ref and scalar properties are read separately: a ref's entity is
 * looked into for its title, a scalar (checkbox, datetime) is the value
 * itself. The empty placeholder Logseq stores for "shown but empty" counts as
 * no value.
 *
 * Each ident appears once in the query even when several properties given
 * share it: `datascriptQuery` parses the query with `cljs.reader/read-string`,
 * whose set reader throws on a repeated element (2.0.4 source: `read-set`).
 */
export async function readStoredValues(
  run: RunQuery,
  uuid: string,
  properties: ReadonlyArray<{ ident: string; type: string }>
): Promise<Map<string, StoredValue[]>> {
  const stored = new Map<string, StoredValue[]>(properties.map((property) => [property.ident, []]));
  const literal = assertUuid(uuid.toLowerCase());
  // Two keys of one call can name the same property ("Team" and "team").
  const identsWhere = (ref: boolean): string[] => [
    ...new Set(properties.filter((p) => REF_TYPES.has(p.type) === ref).map((p) => p.ident)),
  ];
  const refIdents = identsWhere(true);
  const scalarIdents = identsWhere(false);

  const [refRows, scalarRows] = await Promise.all([
    refIdents.length === 0
      ? Promise.resolve([])
      : run(`
          [:find ?a-str ?v ?title ?value
           :where
           [?e :block/uuid #uuid "${literal}"]
           [?e ?a ?v]
           [(str ?a) ?a-str]
           [(contains? #{${stringSet(refIdents)}} ?a-str)]
           [(get-else $ ?v :block/title "") ?title]
           [(get-else $ ?v :logseq.property/value "") ?value]
           (not [?v :db/ident ${EMPTY_PLACEHOLDER_IDENT}])]
        `),
    scalarIdents.length === 0
      ? Promise.resolve([])
      : run(`
          [:find ?a-str ?v
           :where
           [?e :block/uuid #uuid "${literal}"]
           [?e ?a ?v]
           [(str ?a) ?a-str]
           [(contains? #{${stringSet(scalarIdents)}} ?a-str)]]
        `),
  ]);

  for (const [ident, id, title, value] of refRows) {
    const text = String(title ?? "") !== "" ? String(title) : String(value ?? "");
    stored.get(String(ident))?.push({ id: Number(id), text });
  }
  for (const [ident, value] of scalarRows) {
    stored.get(String(ident))?.push({ text: String(value) });
  }
  return stored;
}

/** What one requested value must read back as. @internal */
interface Expected {
  id?: number;
  text?: string;
}

const matches = (expected: Expected, value: StoredValue): boolean =>
  (expected.id !== undefined && value.id === expected.id) ||
  (expected.text !== undefined && value.text === expected.text);

/** What a converted value reads back as. @internal */
function expectedOf(value: PreparedValue): Expected {
  switch (value.kind) {
    case "node":
      return { id: value.id };
    case "journal":
      // Journals are created before anything is read back, so the id is set;
      // an unset one matches nothing.
      return value.id === undefined ? {} : { id: value.id };
    case "text":
      return { text: value.text };
    default:
      return { text: String(value.value) };
  }
}

/**
 * Tells whether a property reads back as it was written.
 *
 * @param property - The write, with every journal created (see
 *   {@link writePayload})
 * @param stored - What the node holds for the property afterwards
 *
 * @remarks
 * Converted values must match exactly, as a set: node and date values by the
 * entity they were resolved to, everything else by text. An unchecked
 * checkbox may also read back as no value. A value written as given (a
 * built-in schema type) only has to be among the stored values, since it is
 * added rather than set and its stored form is not known in advance.
 */
export function readsBackAs(property: PreparedProperty, stored: readonly StoredValue[]): boolean {
  if (property.asIs) {
    const list = Array.isArray(property.value) ? property.value : [property.value];
    const wanted: Expected[] = list
      .filter((element) => element !== "" && element !== null && element !== undefined)
      .map((element) =>
        typeof element === "number"
          ? { id: element, text: String(element) }
          : { text: String(element) }
      );
    if (wanted.length === 0) return stored.every((value) => value.text === "");
    return wanted.every((expected) => stored.some((value) => matches(expected, value)));
  }

  const wanted = property.values.map(expectedOf);
  const [first] = property.values;
  if (property.values.length === 1 && first?.kind === "checkbox" && !first.value) {
    if (stored.length === 0) return true;
  }
  return (
    wanted.every((expected) => stored.some((value) => matches(expected, value))) &&
    stored.every((value) => wanted.some((expected) => matches(expected, value)))
  );
}

/**
 * Property types whose values are value blocks, compared by what they read
 * as rather than by entity. @internal
 */
const VALUE_BLOCK_TYPES: ReadonlySet<string> = new Set(["default", "url", "number"]);

/**
 * Tells whether two read-backs of one property hold the same values.
 *
 * @param type - The property's type
 *
 * @remarks
 * Text and url values are compared by text, number values by their value,
 * because their entity id says nothing: Logseq creates a new value block for
 * every text or url write, even of the text already stored (2.0.4 source:
 * `find-or-create-property-value` always calls `create-property-text-block!`
 * for `:default` and `:url`). Rewriting the same text is no change. Values
 * that are entities themselves (node and date values, built-in page refs)
 * are compared by id, so a link that moved to another page with the same
 * title counts as a change.
 */
export function sameStoredValues(
  type: string,
  a: readonly StoredValue[],
  b: readonly StoredValue[]
): boolean {
  const byText = VALUE_BLOCK_TYPES.has(type);
  const key = (value: StoredValue): string =>
    byText || value.id === undefined ? `t:${value.text}` : `#${value.id}`;
  const left = new Set(a.map(key));
  const right = new Set(b.map(key));
  return left.size === right.size && [...left].every((entry) => right.has(entry));
}
