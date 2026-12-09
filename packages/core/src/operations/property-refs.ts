/**
 * Page references made through property values rather than text links.
 *
 * @remarks
 * In a DB graph, a `node` or `date` property value is a ref datom from the
 * entity holding the property straight to the target page, e.g.
 * `[alice :user.property/memberOf-x team]`. A graph-analysis query that only
 * follows `:block/refs` from blocks misses these: Logseq does copy page-valued
 * properties into `:block/refs`, but a page-level property puts the edge on the
 * *page* entity, which has no `:block/page` to join through, and alias values
 * are deliberately left out of `:block/refs` altogether. So the values are read
 * directly instead.
 *
 * This module holds the query builders and row parsers; `LogseqOperations`
 * runs them. Detecting property references costs two queries: one for the
 * idents of the ref-typed properties, one for the references themselves.
 *
 * @module
 */

import type { QueryResult } from "../types.js";
import { identSet } from "./helpers.js";

/**
 * Property types whose values link to pages.
 *
 * @remarks
 * `node` values point at pages or tagged blocks; `date` values point at journal
 * pages. Logseq's other ref types are not page links: `default`, `url` and
 * `number` values are value entities owned by the holder, and `asset` values
 * are asset blocks.
 */
export const PAGE_REF_PROPERTY_TYPES = [":node", ":date"] as const;

/**
 * Built-in properties whose values are user-visible links to pages.
 *
 * @remarks
 * Built-in properties are excluded from the type-based lookup on purpose: many
 * of them are `node`-typed bookkeeping (recycle-bin origin, linked-reference
 * filters, view owners, reactions) whose targets are not "referenced" in any
 * sense a user would recognise. These are the ones that are:
 *
 * - `:block/alias` - the page's aliases (the "Alias" property). Logseq keeps
 *   alias values out of `:block/refs`, so nothing else would count them.
 * - `:logseq.property/page-tags` - "Page Tags", file-graph style tagging of a
 *   page with other pages.
 * - `:logseq.property/assignee` - a task's assignees.
 */
export const BUILT_IN_PAGE_REF_PROPERTIES = [
  ":block/alias",
  ":logseq.property/page-tags",
  ":logseq.property/assignee",
] as const;

/** `:db/ident` of the alias attribute. */
export const ALIAS_PROPERTY_IDENT = ":block/alias";

/**
 * Finds the user and plugin properties typed `node` or `date`.
 *
 * @remarks
 * Recycled properties are skipped: their values no longer show anywhere, so
 * they should not keep a page out of the orphan list.
 */
export const REF_PROPERTY_IDENTS_QUERY = `
      [:find ?ident
       :where
       [?prop :logseq.property/type ?type]
       [(contains? ${identSet(PAGE_REF_PROPERTY_TYPES)} ?type)]
       [?prop :db/ident ?ident]
       (not [?prop :logseq.property/built-in? true])
       (not [?prop :logseq.property/deleted-at _])]`;

/**
 * Matches an ident that can be inlined into a query as a keyword literal.
 *
 * @remarks
 * Logseq builds idents from titles by keeping only `[0-9a-zA-Z*+!_'?<>=-]` and
 * prefixing a leading digit with `NUM-`, so every ident it creates matches.
 * The check exists because the ident ends up in query text: anything else
 * could break out of the keyword token, and the EDN reader rejects a keyword
 * whose name starts with a digit.
 */
const INLINABLE_IDENT = /^:[A-Za-z][\w.-]*\/[A-Za-z*+!_'?<>=-][\w*+!'?<>=.-]*$/;

/**
 * Reports whether an ident can be inlined into a query as a keyword literal.
 *
 * @param ident - A `:db/ident` with its leading colon
 * @see {@link INLINABLE_IDENT} for the rules and why they matter
 */
export function isInlinableIdent(ident: string): boolean {
  return INLINABLE_IDENT.test(ident);
}

/**
 * Extracts the idents from {@link REF_PROPERTY_IDENTS_QUERY} rows.
 *
 * @param rows - Query result rows of `[ident]`
 * @returns Idents with a leading colon, deduplicated; idents that cannot be
 *   inlined into a query safely are dropped
 */
export function parseRefPropertyIdents(rows: QueryResult): string[] {
  const idents = new Set<string>();
  for (const row of rows) {
    const raw = row[0];
    if (typeof raw !== "string") continue;
    const ident = raw.startsWith(":") ? raw : `:${raw}`;
    if (isInlinableIdent(ident)) idents.add(ident);
  }
  return [...idents];
}

/**
 * A page referenced through a property value.
 */
export interface PropertyReference {
  /** Uuid of the referenced page */
  targetUuid: string;
  /** Title of the referenced page */
  targetTitle: string;
  /** Uuid of the page holding the reference (the page itself, or a block's page) */
  sourceUuid: string;
  /** Title of the page holding the reference */
  sourceTitle: string;
}

/**
 * Builds the query listing property references to pages.
 *
 * @param idents - Ref-typed property idents to follow; must be non-empty
 * @param targetClauses - Where-clauses constraining the target page `?p`
 *
 * @remarks
 * Each property becomes its own `or` branch with a constant attribute, so
 * Datascript answers it from the attribute index. A single pattern with a
 * variable attribute (`[?holder ?a ?p]`) would scan every datom in the graph.
 *
 * The referencing *page* is the holder itself for a page-level property, or the
 * holder's `:block/page` for a block-level one. References held by recycled
 * blocks, or by anything on a recycled page, are ignored.
 */
export function propertyReferencesQuery(idents: readonly string[], targetClauses: string): string {
  if (idents.length === 0) {
    throw new Error("propertyReferencesQuery needs at least one property ident");
  }

  const branches = idents.map((ident) => `[?holder ${ident} ?p]`).join("\n           ");

  return `
      [:find ?target-uuid ?target-title ?source-uuid ?source-title
       :where
       (or ${branches})
       ${targetClauses}
       [?p :block/uuid ?target-uuid]
       [?p :block/title ?target-title]
       [(get-else $ ?holder :block/page ?holder) ?source]
       (not [?holder :logseq.property/deleted-at _])
       (not [?source :logseq.property/deleted-at _])
       [?source :block/uuid ?source-uuid]
       [?source :block/title ?source-title]]`;
}

/**
 * Parses {@link propertyReferencesQuery} rows.
 *
 * @param rows - Query result rows
 * @returns One entry per (target, source) pair, excluding pages that only
 *   reference themselves
 *
 * @remarks
 * A page whose own property points back at it (or one of its blocks does) is
 * not thereby "referenced": that would hide exactly the disconnected pages an
 * orphan check is for. Logseq drops self-refs from `:block/refs` for the same
 * reason.
 */
export function parsePropertyReferences(rows: QueryResult): PropertyReference[] {
  const references: PropertyReference[] = [];
  const seen = new Set<string>();

  for (const [targetUuid, targetTitle, sourceUuid, sourceTitle] of rows) {
    if (typeof targetUuid !== "string" || typeof sourceUuid !== "string") continue;
    if (targetUuid === sourceUuid) continue;

    const key = `${targetUuid} ${sourceUuid}`;
    if (seen.has(key)) continue;
    seen.add(key);

    references.push({
      targetUuid,
      targetTitle: String(targetTitle ?? ""),
      sourceUuid,
      sourceTitle: String(sourceTitle ?? ""),
    });
  }

  return references;
}
