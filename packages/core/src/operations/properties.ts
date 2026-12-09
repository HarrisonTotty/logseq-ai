/**
 * Property lookup for DB graphs: ident namespaces and title resolution.
 * @module
 */

import { LogseqValidationError } from "../errors.js";
import { MANY_CARDINALITY_PROPERTY_TYPES, USER_PROPERTY_TYPES } from "../db-idents.js";

/**
 * Who owns a property, judging by its `:db/ident` namespace.
 *
 * - `user`: created in the Logseq UI or through `upsertNodes` (`:user.property/...`)
 * - `built-in`: Logseq's own schema (`:logseq.property/...`, `:block/...`)
 * - `plugin`: created by a plugin's `upsertProperty`; over HTTP that is
 *   `:plugin.property._test_plugin/...`
 * - `other`: anything else
 */
export type PropertyNamespace = "user" | "built-in" | "plugin" | "other";

/**
 * Classifies a property ident by namespace.
 *
 * @param ident - `:db/ident`, with or without the leading colon
 */
export function propertyNamespace(ident: string): PropertyNamespace {
  const bare = ident.replace(/^:/, "");
  if (bare.startsWith("user.property/")) return "user";
  if (bare.startsWith("plugin.property.")) return "plugin";
  if (bare.startsWith("logseq.") || bare.startsWith("block/")) return "built-in";
  return "other";
}

/**
 * Returns the name part of a keyword in a query result.
 *
 * @param value - A keyword as `datascriptQuery` serializes it, e.g.
 *   `":db.cardinality/many"` or `"default"`
 * @returns The part after the namespace, e.g. `"many"` or `"default"`
 *
 * @remarks
 * Keywords cross the HTTP bridge as strings in one of two shapes
 * (`normalize-keyword-for-json`): a namespaced keyword outside `block`, `db`
 * and `file` keeps the leading colon and the namespace
 * (`":db.cardinality/one"`), while any other keyword is reduced to its bare
 * name - `:default` arrives as `"default"`, `:block/alias` as `"alias"`.
 * Stripping both makes the comparison indifferent to either shape.
 */
export function keywordName(value: unknown): string {
  const text = String(value).replace(/^:/, "");
  return text.slice(text.lastIndexOf("/") + 1);
}

/**
 * Tells whether a property key is meant as a `:db/ident` rather than a title.
 *
 * @param key - A key of a property map
 *
 * @remarks
 * Every ident has a namespace, so it contains `/`, and Logseq refuses `/` in
 * property titles; a leading `:` is the keyword form. Such a key that matches
 * no property is a mistyped ident, not a new title.
 */
export function looksLikeIdent(key: string): boolean {
  const trimmed = key.trim();
  return trimmed.startsWith(":") || trimmed.includes("/");
}

/**
 * Preference order when several properties share a title; lower wins.
 *
 * @remarks
 * A user property beats a plugin one because plugin-namespace properties are
 * what earlier versions of this library created by accident - the user's own
 * property is the one they see and mean. Logseq lets a user property reuse a
 * built-in's title, and a user who did that means theirs too.
 *
 * @internal
 */
const NAMESPACE_RANK: Record<PropertyNamespace, number> = {
  user: 0,
  "built-in": 1,
  other: 2,
  plugin: 3,
};

/** One property as the index sees it. */
export interface PropertyIndexEntry {
  /** `:db/ident` with the leading colon */
  ident: string;
  /** Display title */
  title: string;
}

/**
 * Narrows entities sharing a title to the ones a title lookup should pick.
 *
 * @param candidates - Entities whose title matches case-insensitively
 * @param wanted - The title as the caller wrote it, trimmed
 * @param namespaceOf - Classifies an entity's ident
 * @returns The best-ranked candidates: one when the choice is clear, several
 *   when the lookup is ambiguous, none when there were no candidates
 *
 * @remarks
 * Shared by property and tag lookups so both follow one rule: a user entity
 * beats a built-in one, which beats a plugin-namespace one (see
 * {@link NAMESPACE_RANK}), and a tie within one namespace is broken only by an
 * exact-case match.
 */
export function preferByNamespace<T extends { ident: string; title: string }>(
  candidates: readonly T[],
  wanted: string,
  namespaceOf: (ident: string) => PropertyNamespace
): T[] {
  if (candidates.length === 0) return [];

  const rank = (entry: T): number => NAMESPACE_RANK[namespaceOf(entry.ident)];
  const best = Math.min(...candidates.map(rank));
  const top = candidates.filter((entry) => rank(entry) === best);
  if (top.length < 2) return top;

  const exact = top.filter((entry) => entry.title.trim() === wanted);
  return exact.length > 0 ? exact : top;
}

/**
 * Checks a property schema against what Logseq can store.
 *
 * @param type - Value type, as Logseq names it (`default` is text)
 * @param cardinality - `one` or `many`
 * @throws {LogseqValidationError} If the type is unknown, the cardinality is
 *   neither `one` nor `many`, or the type cannot hold several values
 *
 * @remarks
 * Logseq silently ignores an unknown `property-type` and makes a text
 * property, so the type has to be checked before the call rather than after.
 */
export function checkPropertySchema(type: string, cardinality: string): void {
  if (!(USER_PROPERTY_TYPES as readonly string[]).includes(type)) {
    throw new LogseqValidationError(
      `Unsupported property type "${type}". Use one of: ${USER_PROPERTY_TYPES.join(", ")}.`,
      "type",
      type
    );
  }
  if (cardinality !== "one" && cardinality !== "many") {
    throw new LogseqValidationError(
      `Unsupported cardinality "${cardinality}". Use "one" or "many".`,
      "cardinality",
      cardinality
    );
  }
  if (cardinality === "many" && !MANY_CARDINALITY_PROPERTY_TYPES.includes(type)) {
    throw new LogseqValidationError(
      `A ${type} property can only hold one value.`,
      "cardinality",
      cardinality
    );
  }
}

/**
 * Resolves property titles and idents to idents.
 *
 * @remarks
 * Titles are matched case-insensitively, the way Logseq matches page names.
 * Logseq itself keeps property titles unique only case-sensitively, lets a
 * user property reuse a built-in's title, and plugin-namespace properties can
 * sit beside user ones, so one title can name several properties;
 * {@link resolve} picks by namespace and refuses a choice it cannot make.
 */
export class PropertyIndex {
  private readonly byIdent = new Map<string, string>();
  private readonly byTitle = new Map<string, PropertyIndexEntry[]>();

  constructor(entries: Iterable<PropertyIndexEntry>) {
    for (const entry of entries) {
      this.byIdent.set(entry.ident.replace(/^:/, "").toLowerCase(), entry.ident);

      const key = entry.title.trim().toLowerCase();
      const list = this.byTitle.get(key);
      if (list) list.push(entry);
      else this.byTitle.set(key, [entry]);
    }
  }

  /**
   * Resolves a property title or ident.
   *
   * @param nameOrIdent - Property title (e.g. `"Team"`) or `:db/ident`
   * @returns The ident, or undefined if nothing matches
   * @throws {LogseqValidationError} If the title names several properties of
   *   the same namespace and none matches its exact case
   */
  resolve(nameOrIdent: string): string | undefined {
    const wanted = nameOrIdent.trim();

    const ident = this.byIdent.get(wanted.replace(/^:/, "").toLowerCase());
    if (ident) return ident;

    const top = preferByNamespace(
      this.byTitle.get(wanted.toLowerCase()) ?? [],
      wanted,
      propertyNamespace
    );
    if (top.length === 0) return undefined;

    const [only] = top;
    if (top.length === 1 && only) return only.ident;

    throw new LogseqValidationError(
      `Property "${wanted}" is ambiguous: ${top.length} properties share that title ` +
        `(${top.map((entry) => entry.ident).join(", ")}). Pass the :db/ident instead.`,
      "properties",
      nameOrIdent
    );
  }
}
