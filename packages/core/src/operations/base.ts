/**
 * Core LogseqOperations class: pages, blocks, search and query for DB graphs.
 * @module
 */

import { LogseqClient } from "../logseq-client.js";
import type {
  Page,
  Block,
  PageData,
  SearchResult,
  CreateBlockOptions,
  UpdateBlockOptions,
  QueryResult,
  ApiResponse,
  BlockNode,
  CreateBlocksOptions,
  CreateBlocksResult,
  CreatePageOptions,
  CreatePageResult,
  GetPagesResult,
  GetPagesResultItem,
  GraphStats,
  FindMissingPagesResult,
  MissingPage,
  FindPagesByPropertiesOptions,
  FindPagesByPropertiesResult,
  PageWithProperties,
  FindOrphanPagesOptions,
  FindOrphanPagesResult,
  OrphanPage,
  UpdatePagePropertiesOptions,
  UpdatePagePropertiesResult,
  PageWithContext,
  BacklinkReference,
  TaskStatus,
  TaskPriority,
  DeletedPage,
  FindBlocksOptions,
  FindBlocksResult,
  FoundBlock,
  CreatePropertyOptions,
  PropertyRef,
} from "../types.js";
import {
  LogseqApiError,
  LogseqError,
  LogseqIndeterminateWriteError,
  LogseqNotFoundError,
  LogseqValidationError,
} from "../errors.js";
import { IdentResolver, TASK_CLASS_IDENT, PROPERTY_CLASS_IDENT } from "../db-idents.js";
import {
  escapeQueryString,
  assertUuid,
  isUuid,
  truncate,
  epochMsToIso,
  notRecycled,
} from "./helpers.js";
import {
  PropertyIndex,
  checkPropertySchema,
  keywordName,
  looksLikeIdent,
  propertyNamespace,
} from "./properties.js";
import {
  findJournalPages,
  loadWriteSchemas,
  preparePropertyValues,
  readStoredValues,
  readsBackAs,
  sameStoredValues,
  writePayload,
  type PreparedProperty,
  type PropertyKeyEntry,
  type PropertyWriteSchema,
  type StoredValue,
} from "./property-values.js";
import {
  collectPageRefTitles,
  collectRefUuids,
  hasRefMarkup,
  replaceRefUuids,
  rewritePageRefs,
} from "./refs.js";

/**
 * Where-clauses shared by page queries.
 *
 * @remarks
 * `:logseq.class/Page` is the tag Logseq puts on ordinary content pages, which
 * excludes journals, tags and properties. Deleted pages keep their entity but
 * gain `:logseq.property/deleted-at` (they sit in the recycle bin), so they
 * must be filtered out explicitly - a raw `[?p :block/name]` query still
 * returns them.
 *
 * @internal
 */
const USER_PAGE_CLAUSES = `
       [?p :block/tags ?page-class]
       [?page-class :db/ident :logseq.class/Page]
       (not [?p :logseq.property/deleted-at _])
       (not [?p :logseq.property/built-in? true])`;

/** Excludes recycled blocks from a block query bound to `?b`. @internal */
const LIVE_BLOCK_CLAUSE = `(not [?b :logseq.property/deleted-at _])`;

/**
 * Excludes blocks that are themselves recycled *or* sit on a recycled page.
 *
 * @remarks
 * Deleting a page recycles the page entity but leaves its blocks alone, so a
 * block-only filter still surfaces content from deleted pages.
 *
 * @internal
 */
const liveBlockOn = (pageVar: string): string =>
  `${LIVE_BLOCK_CLAUSE}
       (not [${pageVar} :logseq.property/deleted-at _])`;

/**
 * High-level operations against a Logseq 2.x DB graph.
 *
 * Wraps {@link LogseqClient} with typed errors and a friendlier surface.
 *
 * @example
 * ```typescript
 * const client = new LogseqClient();
 * const ops = new LogseqOperations(client);
 *
 * const results = await ops.search("meeting");
 * const content = await ops.getPageContent("My Notes");
 * ```
 *
 * @throws {LogseqApiError} When an API call fails
 * @throws {LogseqConnectionError} When unable to connect to Logseq
 * @throws {LogseqValidationError} When invalid arguments are provided
 * @throws {LogseqNotFoundError} When a requested resource doesn't exist
 */
export class LogseqOperations {
  protected client: LogseqClient;

  /** Resolves status/priority idents to the numeric ids property writes need. */
  protected idents: IdentResolver;

  /** Cached title/ident index of the graph's live properties. */
  private propertyIndexCache: PropertyIndex | null = null;

  /** Cached result of the DB-graph check. */
  private isDbGraph: boolean | null = null;

  /** Uuids of pages resolved from `[[Title]]` refs, keyed by lowercased title. */
  private refPageCache = new Map<string, string>();

  /**
   * How long a post-timeout read-back waits before its second look.
   *
   * @remarks
   * A write that times out client-side is usually still queued inside Logseq
   * (a hidden window trickles its queue at roughly one op per second), so a
   * read-back taken immediately sees nothing even when the write goes on to
   * commit. One delayed re-check catches the near misses; anything slower is
   * reported as "not yet" rather than "did not land".
   */
  private readBackGraceMs: number;

  constructor(client: LogseqClient, options?: { readBackGraceMs?: number }) {
    this.client = client;
    this.idents = new IdentResolver((q) => this.query(q));
    this.readBackGraceMs = options?.readBackGraceMs ?? 10_000;
  }

  /**
   * Throws an appropriate error based on the API response.
   * @internal
   */
  protected throwOnError<T>(
    result: ApiResponse<T>,
    operation: string
  ): asserts result is ApiResponse<T> & { success: true } {
    if (!result.success) {
      throw this.toError(result, operation);
    }
  }

  /**
   * Builds the error for a failed response, distinguishing writes whose outcome
   * is unknown from ones that definitely did nothing.
   *
   * @param outcome - What a read-back found, when the caller performed one
   * @internal
   */
  protected toError<T>(result: ApiResponse<T>, operation: string, outcome?: string): LogseqError {
    const details = result.errorDetails;

    if (details?.indeterminate) {
      return new LogseqIndeterminateWriteError(
        `${operation} may or may not have been applied: ${result.error}` +
          (outcome ? ` ${outcome}` : ""),
        details.method ?? "unknown",
        outcome
      );
    }

    return new LogseqApiError(
      `${operation} failed: ${result.error}`,
      details?.method ?? "unknown",
      details?.statusCode
    );
  }

  /**
   * Builds the error for a failed write, reading the graph back first when the
   * outcome is in doubt.
   *
   * @param readBack - Describes what actually landed; only called when needed
   * @internal
   */
  protected async toVerifiedError<T>(
    result: ApiResponse<T>,
    operation: string,
    readBack: () => Promise<string | undefined>
  ): Promise<LogseqError> {
    if (!result.errorDetails?.indeterminate) return this.toError(result, operation);

    let outcome: string | undefined;
    try {
      outcome = await readBack();
    } catch {
      // The read-back is best-effort: if Logseq is still unreachable, report the
      // original failure rather than replacing it with a second one.
    }
    return this.toError(result, operation, outcome);
  }

  /**
   * Verifies the open graph is a DB graph, once per instance.
   *
   * @throws {LogseqValidationError} If a file graph is open
   *
   * @remarks
   * File graphs use the Logseq 1.x schema (`:block/content`, `:block/marker`),
   * which none of these operations understand. Failing loudly beats returning
   * silently empty results.
   */
  protected async ensureDbGraph(): Promise<void> {
    if (this.isDbGraph === true) return;

    const result = await this.client.checkCurrentIsDbGraph();
    this.throwOnError(result, "Check graph type");

    if (result.data !== true) {
      throw new LogseqValidationError(
        "This tool requires a Logseq 2.x DB graph, but the open graph is a file graph. " +
          "File graphs use the older :block/content and :block/marker schema, which is not supported."
      );
    }

    this.isDbGraph = true;
  }

  // ===========================================================================
  // Search & query
  // ===========================================================================

  /**
   * Full-text search across pages and blocks.
   *
   * @param query - Search query string
   * @returns Matching pages and blocks, with highlight markers stripped
   */
  async search(query: string): Promise<SearchResult[]> {
    const result = await this.client.search(query);
    this.throwOnError(result, "Search");
    return result.data ?? [];
  }

  /**
   * Executes a Datalog query.
   *
   * @param queryString - Datalog query
   * @returns Result rows
   *
   * @example
   * ```typescript
   * const tasks = await ops.query(`
   *   [:find (pull ?b [:block/uuid :block/title])
   *    :where [?b :block/tags ?t] [?t :db/ident :logseq.class/Task]]
   * `);
   * ```
   */
  async query(queryString: string): Promise<QueryResult> {
    const result = await this.client.query(queryString);
    this.throwOnError(result, "Execute query");
    return result.data ?? [];
  }

  /**
   * Gets information about the currently open graph.
   */
  async getCurrentGraph(): Promise<{ name: string; path: string } | null> {
    const result = await this.client.getCurrentGraph();
    this.throwOnError(result, "Get current graph");
    return result.data ?? null;
  }

  // ===========================================================================
  // Property helpers
  // ===========================================================================

  /**
   * Loads the graph's live property titles and idents.
   *
   * @remarks
   * Properties sitting in the recycle bin are left out: the user deleted them,
   * so a value must not land on one, and a deleted title must not shadow - or
   * make ambiguous - a live property's.
   *
   * The ident is selected as a string. Returned as a keyword, a built-in such
   * as `:block/alias` would cross the HTTP bridge as the bare `"alias"`, and a
   * value written to that unqualified key lands in a new plugin-namespace
   * property instead of the built-in.
   *
   * @internal
   */
  protected async getPropertyIndex(): Promise<PropertyIndex> {
    if (this.propertyIndexCache) return this.propertyIndexCache;

    const rows = await this.query(`
      [:find ?ident ?title
       :where
       [?p :block/tags ?c]
       [?c :db/ident ${PROPERTY_CLASS_IDENT}]
       [?p :db/ident ?ident-kw]
       [(str ?ident-kw) ?ident]
       [?p :block/title ?title]
       ${notRecycled("?p")}]
    `);

    const index = new PropertyIndex(
      rows.map((row) => ({ ident: String(row[0]), title: String(row[1]) }))
    );

    this.propertyIndexCache = index;
    return index;
  }

  /**
   * Resolves a property title or ident to a `:db/ident`.
   *
   * @param nameOrIdent - Property title (e.g. `"Status"`) or ident
   * @returns The matching ident, or undefined if the property doesn't exist
   * @throws {LogseqValidationError} If the title is ambiguous
   *
   * @remarks
   * When several properties share a title, a user property wins over a
   * built-in one, and either wins over a plugin-namespace one. Several of the
   * same kind are refused rather than picked at random.
   */
  async resolvePropertyIdent(nameOrIdent: string): Promise<string | undefined> {
    const index = await this.getPropertyIndex();
    return index.resolve(nameOrIdent);
  }

  /** Drops cached property lookups. Call after creating a property. */
  protected invalidatePropertyCache(): void {
    this.propertyIndexCache = null;
  }

  /**
   * Creates a property in the user namespace (`:user.property/...`).
   *
   * @param title - Property title as it should appear in Logseq
   * @param options - Value type (default `default`, i.e. text) and cardinality
   *   (default `one`)
   * @returns The new property, as read back from the graph
   * @throws {LogseqValidationError} If the title is blank or a uuid, the type
   *   or cardinality is not supported, or a live user property already has
   *   this title
   * @throws {LogseqApiError} If Logseq rejects the creation, or the property
   *   cannot be found afterwards with the requested schema
   *
   * @remarks
   * `logseq.Editor.upsertProperty` always creates inside the calling plugin's
   * namespace - over HTTP that is `:plugin.property._test_plugin/`, which is
   * where stray properties came from. `upsertNodes` goes through Logseq's
   * import path instead and mints a user ident with a random suffix
   * (`:user.property/<name>-<suffix>`). There is deliberately no fallback to
   * `upsertProperty`: a property in the wrong namespace is worse than an error.
   *
   * `upsertNodes` only answers with a summary string, so the property is found
   * again by title. Refusing an existing title up front is what makes that
   * lookup unambiguous - and Logseq would otherwise happily mint a second
   * property with the same title under a new suffix.
   *
   * Logseq silently ignores an unknown `property-type` and creates a text
   * property, so types are checked here and the stored schema is read back.
   *
   * @example
   * ```typescript
   * const team = await ops.createUserProperty("Team");
   * const members = await ops.createUserProperty("Members", { type: "node", cardinality: "many" });
   * ```
   */
  async createUserProperty(
    title: string,
    options: CreatePropertyOptions = {}
  ): Promise<PropertyRef> {
    await this.ensureDbGraph();

    const name = title.trim();
    if (!name) {
      throw new LogseqValidationError("A property title must not be empty", "title", title);
    }
    if (isUuid(name)) {
      throw new LogseqValidationError(
        `"${name}" cannot be a property title: Logseq reads a uuid as a reference to an ` +
          `existing property, not as a name.`,
        "title",
        title
      );
    }

    const type = options.type ?? "default";
    const cardinality = options.cardinality ?? "one";
    checkPropertySchema(type, cardinality);

    const existing = await this.findUserPropertiesByTitle(name);
    const [clash] = existing;
    if (clash) {
      throw new LogseqValidationError(
        `A user property titled "${clash.title}" already exists (${clash.ident}).`,
        "title",
        title
      );
    }

    const data: Record<string, unknown> = { title: name, "property-type": type };
    if (options.cardinality) data["property-cardinality"] = options.cardinality;

    const result = await this.client.upsertNodes([
      { operation: "add", entityType: "property", data },
    ]);
    // Even a failed call may have landed (a timeout), so never trust the cache now.
    this.invalidatePropertyCache();

    if (!result.success) {
      throw await this.toVerifiedError(result, `Create property "${name}"`, () =>
        this.describeCreatedProperty(name)
      );
    }

    const created = await this.findUserPropertiesByTitle(name);
    const [property] = created;
    if (!property) {
      throw new LogseqApiError(
        `Create property "${name}" reported success (${String(result.data)}), but no user ` +
          `property with that title exists afterwards.`,
        "logseq.Editor.upsertNodes"
      );
    }
    if (created.length > 1) {
      throw new LogseqApiError(
        `Create property "${name}" left ${created.length} user properties with that title ` +
          `(${created.map((p) => p.ident).join(", ")}); something else created one at the same time.`,
        "logseq.Editor.upsertNodes"
      );
    }
    if (property.type !== type || property.cardinality !== cardinality) {
      throw new LogseqApiError(
        `Property "${name}" was created (${property.ident}) as ${property.type}/` +
          `${property.cardinality} instead of ${type}/${cardinality}.`,
        "logseq.Editor.upsertNodes"
      );
    }

    return property;
  }

  /**
   * Finds live user properties whose title matches, case-insensitively.
   *
   * @remarks
   * The ident is selected as a string, as in {@link getPropertyIndex}, so it
   * arrives exactly as stored whatever its namespace.
   *
   * @internal
   */
  private async findUserPropertiesByTitle(title: string): Promise<PropertyRef[]> {
    const rows = await this.query(`
      [:find ?p ?ident ?title ?uuid ?type ?cardinality
       :where
       [?p :block/tags ?c]
       [?c :db/ident ${PROPERTY_CLASS_IDENT}]
       [?p :db/ident ?ident-kw]
       [(str ?ident-kw) ?ident]
       [?p :block/title ?title]
       [(clojure.string/lower-case ?title) ?lower-title]
       [(= ?lower-title "${escapeQueryString(title.toLowerCase())}")]
       [?p :block/uuid ?uuid]
       [(get-else $ ?p :logseq.property/type :default) ?type]
       [(get-else $ ?p :db/cardinality :db.cardinality/one) ?cardinality]
       ${notRecycled("?p")}]
    `);

    return rows
      .map((row) => ({
        id: Number(row[0]),
        ident: String(row[1]),
        title: String(row[2]),
        uuid: String(row[3]),
        type: keywordName(row[4]),
        cardinality: keywordName(row[5]) === "many" ? ("many" as const) : ("one" as const),
      }))
      .filter((property) => propertyNamespace(property.ident) === "user");
  }

  /**
   * Describes whether a timed-out property creation landed.
   * @internal
   */
  private async describeCreatedProperty(title: string): Promise<string> {
    let found = await this.findUserPropertiesByTitle(title);
    if (found.length === 0 && this.readBackGraceMs > 0) {
      await sleep(this.readBackGraceMs);
      found = await this.findUserPropertiesByTitle(title);
    }
    const [property] = found;
    if (property) {
      return (
        `A user property titled "${property.title}" now exists (${property.ident}), so the ` +
        `write did land despite the error - use it instead of creating it again.`
      );
    }
    return (
      `No user property titled "${title}" exists yet, but the timed-out create may still be ` +
      `queued inside Logseq and can commit minutes later. Check before retrying - creating ` +
      `it again too early makes a duplicate.`
    );
  }

  /**
   * Resolves a task status to the numeric entity id property writes require.
   *
   * @remarks
   * Status is a ref-valued closed-value property. Writing it with the ident
   * string or the value's uuid is accepted by the API but stores nothing, so
   * the numeric `:db/id` has to be looked up first.
   */
  async resolveStatusId(status: TaskStatus): Promise<number> {
    return this.idents.resolveStatus(status);
  }

  /**
   * Resolves a task priority to the numeric entity id property writes require.
   *
   * @see {@link resolveStatusId} for why the numeric id is necessary.
   */
  async resolvePriorityId(priority: TaskPriority): Promise<number> {
    return this.idents.resolvePriority(priority);
  }

  /**
   * Sets a single property value on a block or page.
   *
   * @param uuid - Target entity
   * @param ident - Property `:db/ident`, with or without the leading colon
   * @param value - Value to store; ref-valued properties need a numeric id
   * @param options.reset - For a many-valued property, replace the stored
   *   values with `value` instead of adding to them
   *
   * @remarks
   * Logseq writes an array value one element at a time, and each write adds to
   * a many-valued property, so without `reset` nothing is ever removed.
   */
  async setBlockProperty(
    uuid: string,
    ident: string,
    value: unknown,
    options?: { reset?: boolean }
  ): Promise<void> {
    const result = await this.client.upsertBlockProperty(
      uuid,
      ident.replace(/^:/, ""),
      value,
      options
    );
    this.throwOnError(result, `Set property "${ident}"`);
  }

  /**
   * Removes a property from a block or page.
   */
  async removeBlockProperty(uuid: string, ident: string): Promise<void> {
    const result = await this.client.removeBlockProperty(uuid, ident.replace(/^:/, ""));
    this.throwOnError(result, `Remove property "${ident}"`);
  }

  /**
   * Applies a tag (class) to a block or page.
   *
   * @param uuid - Target entity
   * @param tag - Class ident, uuid, or title
   */
  async addTag(uuid: string, tag: string): Promise<void> {
    const result = await this.client.addBlockTag(uuid, tag);
    this.throwOnError(result, `Add tag "${tag}"`);
  }

  /**
   * Removes a tag (class) from a block or page.
   */
  async removeTag(uuid: string, tag: string): Promise<void> {
    const result = await this.client.removeBlockTag(uuid, tag);
    this.throwOnError(result, `Remove tag "${tag}"`);
  }

  /**
   * Creates a tag (class) in the user namespace.
   *
   * @param title - Tag title
   * @returns The entity Logseq hands back. Logseq returns an existing page with
   *   this title instead of creating one, so callers must check the title is
   *   free first and that the result is a tag.
   *
   * @remarks
   * `createPage` with `class: true` mints a `:user.class/<Title>-<suffix>`
   * ident; `createTag` would mint `:plugin.class._test_plugin/<Title>`.
   */
  async createTagPage(title: string): Promise<Page> {
    await this.ensureDbGraph();

    const result = await this.client.createPage(title, {}, { class: true, redirect: false });
    if (!result.success) {
      throw await this.toVerifiedError(result, `Create tag "${title}"`, () =>
        this.describePage(title)
      );
    }
    if (!result.data) {
      throw new LogseqApiError(
        `Create tag "${title}" failed: Logseq returned no page`,
        "logseq.Editor.createPage"
      );
    }
    return result.data;
  }

  /**
   * Adds a parent tag (`:logseq.property.class/extends`).
   *
   * @remarks
   * Logseq drops any existing parent that is an ancestor of the new one, so
   * the default Root parent gives way to the first real parent.
   */
  async addTagParent(tagUuid: string, parentUuid: string): Promise<void> {
    const result = await this.client.addTagExtends(tagUuid, parentUuid);
    this.throwOnError(result, `Add parent tag ${parentUuid} to ${tagUuid}`);
  }

  /**
   * Removes a parent tag. A tag losing its last parent extends Root again.
   */
  async removeTagParent(tagUuid: string, parentUuid: string): Promise<void> {
    const result = await this.client.removeTagExtends(tagUuid, parentUuid);
    this.throwOnError(result, `Remove parent tag ${parentUuid} from ${tagUuid}`);
  }

  /**
   * Renames a page, tag or property addressed by uuid, without preflight.
   *
   * @remarks
   * Schema edits use this on entities they have already resolved; for content
   * pages prefer {@link renamePage}, which checks both titles first.
   */
  async renameEntity(uuid: string, newTitle: string): Promise<void> {
    const result = await this.client.renamePage(assertUuid(uuid), newTitle);
    this.throwOnError(result, `Rename ${uuid} to "${newTitle}"`);
  }

  /**
   * Deletes a page, tag or property addressed by uuid (`deletePage`).
   *
   * @remarks
   * A page goes to the recycle bin. For tags and properties the live check and
   * the 2.0.4 source disagree (recycle bin vs. hard retraction); see
   * doc/logseq-api-notes.md. The property lookup cache is dropped either way,
   * so a deleted property's title stops resolving to it.
   */
  async deleteEntity(uuid: string): Promise<void> {
    const result = await this.client.deletePage(assertUuid(uuid));
    this.invalidatePropertyCache();
    this.throwOnError(result, `Delete ${uuid}`);
  }

  /**
   * Deletes a plugin-namespace property (`removeProperty`).
   *
   * @param ident - The property's `:db/ident`, e.g.
   *   `:plugin.property._test_plugin/rating`
   * @throws {LogseqValidationError} If the ident is not in a plugin namespace
   *
   * @remarks
   * User properties are deleted with {@link deleteEntity}; `removeProperty`
   * refuses them. The full ident is passed because Logseq would read a bare
   * name as one in the caller's own plugin namespace. Logseq answers nothing
   * when no property has the ident, so callers must read the graph back.
   */
  async removePluginProperty(ident: string): Promise<void> {
    const name = ident.trim().replace(/^:/, "");
    if (propertyNamespace(name) !== "plugin") {
      throw new LogseqValidationError(
        `${ident} is not a plugin-namespace property; removeProperty only deletes those.`,
        "ident",
        ident
      );
    }
    const result = await this.client.removeProperty(name);
    this.invalidatePropertyCache();
    this.throwOnError(result, `Remove property "${ident}"`);
  }

  // ===========================================================================
  // Pages
  // ===========================================================================

  /**
   * Retrieves a page with its block tree.
   *
   * @param pageName - Page title or uuid
   * @returns Page and blocks, or null if the page doesn't exist
   */
  async getPage(pageName: string): Promise<PageData | null> {
    const result = await this.client.getPageData(pageName);
    this.throwOnError(result, `Get page "${pageName}"`);
    return result.data ?? null;
  }

  /**
   * Retrieves page content as indented plain text.
   *
   * @param pageName - Page title or uuid
   * @param options.includeUuids - Append each block's uuid to its line as `((uuid))`
   * @returns Indented bullet list, or null if the page doesn't exist
   *
   * @example
   * ```typescript
   * await ops.getPageContent("Meeting Notes");
   * // - First block
   * // - Second block
   * //   - Nested block
   * ```
   */
  async getPageContent(
    pageName: string,
    options?: { includeUuids?: boolean }
  ): Promise<string | null> {
    const pageData = await this.getPage(pageName);
    return pageData ? this.renderBlocks(pageData.blocks, options) : null;
  }

  /**
   * Renders a block tree as an indented bullet list, with page references shown
   * by title.
   *
   * @param options.includeUuids - Append each block's uuid to its line as
   *   `((uuid))`, so a caller can target follow-up edits without a query
   *
   * @remarks
   * Prefer this to {@link blocksToText}. A DB graph stores references as
   * `[[uuid]]`, which is what the raw block text contains; rendering that
   * verbatim gives output nobody can read or verify against the Logseq UI.
   */
  async renderBlocks(blocks: Block[], options?: { includeUuids?: boolean }): Promise<string> {
    return this.resolveRefTitles(this.blocksToText(blocks, 0, options));
  }

  /**
   * Rewrites `[[uuid]]` references in rendered text to `[[Page Title]]`.
   *
   * @remarks
   * Resolves every uuid in one query. Falls back to the original text if the
   * lookup fails - a readable page with raw uuids beats no page at all.
   *
   * @internal
   */
  protected async resolveRefTitles(text: string): Promise<string> {
    const uuids = collectRefUuids(text);
    if (uuids.length === 0) return text;
    return replaceRefUuids(text, await this.lookupRefTitles(uuids));
  }

  /**
   * Resolves entity uuids to display titles in one query.
   *
   * @returns Titles keyed by uuid; unresolvable uuids are simply absent, and a
   *   failed lookup yields an empty map rather than throwing
   *
   * @internal
   */
  protected async lookupRefTitles(uuids: string[]): Promise<Map<string, string>> {
    if (uuids.length === 0) return new Map();

    const literals = [...new Set(uuids)].map((uuid) => `#uuid "${assertUuid(uuid)}"`).join(" ");

    try {
      const rows = await this.query(`
        [:find ?uuid ?title
         :where
         [?e :block/uuid ?uuid]
         [?e :block/title ?title]
         [(contains? #{${literals}} ?uuid)]]
      `);

      return new Map(rows.map((row) => [String(row[0]), String(row[1])]));
    } catch {
      return new Map();
    }
  }

  /**
   * Renders a block tree as an indented bullet list.
   *
   * @remarks
   * Leaves `[[uuid]]` references as stored. {@link renderBlocks} is the
   * display-facing version.
   */
  blocksToText(blocks: Block[], indent = 0, options?: { includeUuids?: boolean }): string {
    const lines: string[] = [];
    const prefix = "  ".repeat(indent);

    for (const block of blocks) {
      if (block.title) {
        const suffix = options?.includeUuids && block.uuid ? ` ((${block.uuid}))` : "";
        lines.push(`${prefix}- ${block.title}${suffix}`);
      }
      if (block.children && block.children.length > 0) {
        const nested = this.blocksToText(block.children, indent + 1, options);
        if (nested) lines.push(nested);
      }
    }

    return lines.join("\n");
  }

  /**
   * Retrieves several pages in one batch.
   *
   * @param pageNames - Page titles to fetch
   * @returns Per-page content and existence flags
   *
   * @remarks
   * Missing pages come back with `exists: false` rather than throwing.
   *
   * @example
   * ```typescript
   * const result = await ops.getPages(["Milvus", "MLflow", "NonExistent"]);
   * console.log(`Found ${result.found}, missing ${result.missing}`);
   * ```
   */
  async getPages(pageNames: string[]): Promise<GetPagesResult> {
    const results = await Promise.all(
      pageNames.map(async (name): Promise<GetPagesResultItem> => {
        try {
          const pageData = await this.getPage(name);
          if (!pageData) {
            return { name, exists: false };
          }

          const properties = await this.readPageProperties(pageData.page.uuid);

          return {
            name,
            exists: true,
            content: await this.renderBlocks(pageData.blocks),
            properties: Object.keys(properties).length > 0 ? properties : undefined,
          };
        } catch {
          return { name, exists: false };
        }
      })
    );

    const found = results.filter((r) => r.exists).length;

    return { pages: results, found, missing: results.length - found };
  }

  /**
   * Reads a page's property values keyed by property title.
   * @internal
   */
  protected async readPageProperties(pageUuid: string): Promise<Record<string, string>> {
    const result = await this.client.getPageProperties(pageUuid);
    if (!result.success || !result.data) return {};

    const properties: Record<string, string> = {};
    for (const [key, value] of Object.entries(result.data)) {
      // Logseq reports the page's own class under :block/tags; that's not a
      // user-facing property.
      if (key === ":block/tags") continue;
      properties[key] = formatPropertyValue(value);
    }
    return properties;
  }

  /**
   * Lists the graph's user content pages.
   *
   * @returns Page titles and uuids, alphabetically
   *
   * @remarks
   * Excludes journals, tags, properties, Logseq's built-in schema pages, and
   * anything sitting in the recycle bin.
   */
  async listPages(): Promise<Array<{ name: string; uuid: string }>> {
    await this.ensureDbGraph();

    const rows = await this.query(`
      [:find ?title ?uuid
       :where
       [?p :block/title ?title]
       [?p :block/uuid ?uuid]
       ${USER_PAGE_CLAUSES}]
    `);

    return rows
      .map((row) => ({ name: String(row[0]), uuid: String(row[1]) }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  /**
   * Creates a page, optionally with initial content, tags and blocks.
   *
   * @param pageNameOrOptions - Page title, or a full options object
   * @param content - Initial block text (when passing a title)
   * @param properties - Property values (when passing a title)
   *
   * @example
   * ```typescript
   * const page = await ops.createPage("New Project", "Kickoff notes");
   *
   * const result = await ops.createPage({
   *   pageName: "New Tool",
   *   tags: ["Tool"],
   *   properties: { Owner: "MLOps" },
   *   blocks: [{ content: "## Overview", children: [{ content: "Description" }] }],
   * });
   * ```
   */
  async createPage(
    pageNameOrOptions: string | CreatePageOptions,
    content?: string,
    properties?: Record<string, unknown>
  ): Promise<Page | CreatePageResult> {
    await this.ensureDbGraph();

    const options: CreatePageOptions =
      typeof pageNameOrOptions === "string"
        ? { pageName: pageNameOrOptions, content, properties }
        : pageNameOrOptions;

    // Property values are checked before the page exists, so an unknown page
    // or a bad date fails the call instead of leaving a half-filled page.
    const prepared = options.properties ? await this.prepareProperties(options.properties) : [];

    const result = await this.client.createPage(options.pageName, undefined, {
      createFirstBlock: false,
      redirect: false,
    });
    if (!result.success) {
      throw await this.toVerifiedError(result, `Create page "${options.pageName}"`, () =>
        this.describePage(options.pageName)
      );
    }

    if (!result.data) {
      throw new LogseqApiError(
        `Failed to create page "${options.pageName}": Logseq returned no page`,
        "logseq.Editor.createPage"
      );
    }

    const page = result.data;

    // From here on the page exists, so any failure has to say so - otherwise the
    // caller retries the whole call and creates a second copy.
    return this.fillPage(page, options, prepared);
  }

  /**
   * Writes tags, properties and content into a page that already exists.
   *
   * @remarks
   * Split out of {@link createPage} so every failure past the point of creation
   * can name the page that is already there, along with how much of the content
   * landed. Retrying the original call would duplicate the page; the caller
   * needs to fix this one in place.
   *
   * @param properties - The page's property values, already prepared
   *
   * @internal
   */
  private async fillPage(
    page: Page,
    options: CreatePageOptions,
    properties: readonly PreparedProperty[]
  ): Promise<Page | CreatePageResult> {
    let blocksCreated = 0;

    try {
      for (const tag of options.tags ?? []) {
        const tagResult = await this.client.addBlockTag(page.uuid, tag);
        this.throwOnError(tagResult, `Tag page "${options.pageName}" with "${tag}"`);
      }

      if (properties.length > 0) {
        await this.writeProperties(page.uuid, properties);
      }

      // Address the page by uuid from here on: a title can resolve to an older
      // page of the same name sitting in the recycle bin.
      if (options.content) {
        const content = await this.resolveContentRefs(options.content);
        const appended = await this.client.appendBlockInPage(page.uuid, content);
        this.throwOnError(appended, `Add content to page "${options.pageName}"`);
        blocksCreated++;
      }

      if (!options.blocks || options.blocks.length === 0) {
        return page;
      }

      const blocksResult = await this.createBlocks(page.uuid, options.blocks);
      blocksCreated += blocksResult.created;

      return { page, blocksCreated, rootBlocks: blocksResult.rootBlocks };
    } catch (error) {
      if (error instanceof Error) {
        error.message +=
          ` The page "${options.pageName}" was created (uuid ${page.uuid}) with ` +
          `${blocksCreated} block(s) before this failed - add the rest to that ` +
          `page rather than calling create again, which would duplicate it.`;
      }
      throw error;
    }
  }

  /**
   * Resolves `[[Title]]` references in a single block's text to `[[uuid]]`.
   *
   * @see {@link resolvePageRefs} for why references are resolved before writing.
   * @internal
   */
  protected async resolveContentRefs(content: string): Promise<string> {
    const [resolved] = await this.resolvePageRefs([{ content }]);
    return resolved?.content ?? content;
  }

  /**
   * Counts blocks on a page whose text matches, for post-failure read-backs.
   *
   * @remarks
   * An absent block is re-checked once after {@link readBackGraceMs}: the
   * timed-out write may still be queued inside Logseq, and even after the
   * second look it can commit minutes later, so absence is reported as "not
   * yet" - never as proof the write failed.
   *
   * @internal
   */
  private async describeBlockOnPage(pageName: string, content: string): Promise<string> {
    let matches = await this.countBlockMatches(pageName, content);
    if (matches === 0 && this.readBackGraceMs > 0) {
      await sleep(this.readBackGraceMs);
      matches = await this.countBlockMatches(pageName, content);
    }

    if (matches === null) {
      return `Page "${pageName}" could not be read back, so whether the block landed is unknown.`;
    }
    if (matches === 0) {
      return (
        `No block with this text is on "${pageName}" yet, but the timed-out write may ` +
        `still be queued inside Logseq and can commit minutes later. Re-read the page ` +
        `before retrying - repeating the call too early creates duplicates.`
      );
    }
    return (
      `${matches} block(s) with this exact text are already on "${pageName}", so the ` +
      `write did land - do not repeat it.`
    );
  }

  /**
   * Counts matching blocks on a page, or null when the page cannot be read.
   * @internal
   */
  private async countBlockMatches(pageName: string, content: string): Promise<number | null> {
    const pageData = await this.client.getPageData(pageName);
    if (!pageData.success || !pageData.data) return null;
    return countBlocksWithText(pageData.data.blocks, content);
  }

  /**
   * Read-back message for a write whose destination cannot be re-read cheaply.
   * @internal
   */
  private describeBlockUnknown(): Promise<string> {
    return Promise.resolve(
      "Check the parent block before retrying: the write may already be there."
    );
  }

  /**
   * Reports whether a page with this title exists, for post-failure read-backs.
   *
   * @remarks
   * An absent page is re-checked once after {@link readBackGraceMs}; see
   * {@link describeBlockOnPage} for why absence is never reported as failure.
   *
   * @internal
   */
  private async describePage(pageName: string): Promise<string> {
    let existing = await this.client.getPage(pageName);
    if (!(existing.success && existing.data) && this.readBackGraceMs > 0) {
      await sleep(this.readBackGraceMs);
      existing = await this.client.getPage(pageName);
    }
    if (existing.success && existing.data) {
      return (
        `A page titled "${pageName}" now exists (uuid ${existing.data.uuid}), so the ` +
        `write did land despite the error - use that page instead of creating it again.`
      );
    }
    return (
      `No page titled "${pageName}" exists yet, but the timed-out create may still be ` +
      `queued inside Logseq and can commit minutes later. Search for the page before ` +
      `retrying - calling create again too early makes a duplicate.`
    );
  }

  /**
   * Creates (or returns) the journal page for a date.
   *
   * @param isoDate - Date in `YYYY-MM-DD` form
   * @returns The journal page, or null if Logseq declined to create it
   */
  async createJournalPage(isoDate: string): Promise<Page | null> {
    const result = await this.client.createJournalPage(isoDate);
    this.throwOnError(result, `Create journal page for ${isoDate}`);
    return result.data ?? null;
  }

  /**
   * Deletes a page.
   *
   * @remarks
   * Logseq moves the page to the recycle bin rather than erasing it. It stops
   * appearing in queries and search, and can be restored from the Logseq UI.
   */
  async deletePage(pageName: string): Promise<void> {
    const result = await this.client.deletePage(pageName);
    this.throwOnError(result, `Delete page "${pageName}"`);
  }

  /**
   * Finds every page entity holding a title, live or recycled.
   *
   * @remarks
   * Ordinary lookups stop at the first match, which hides the case this
   * exists for: a live page and a recycled page sharing one title.
   *
   * @internal
   */
  private async findPagesByName(name: string): Promise<Array<{ uuid: string; recycled: boolean }>> {
    const rows = await this.query(`
      [:find ?uuid ?deleted
       :where
       [?p :block/name "${escapeQueryString(name.toLowerCase())}"]
       [?p :block/uuid ?uuid]
       [(get-else $ ?p :logseq.property/deleted-at false) ?deleted]]
    `);
    return rows.map((row) => ({ uuid: String(row[0]), recycled: Boolean(row[1]) }));
  }

  /**
   * Renames a page, keeping its uuid, blocks and incoming references.
   *
   * @param oldName - Current page title
   * @param newName - New page title
   * @returns The renamed page
   * @throws {LogseqNotFoundError} If no live page has the old title
   * @throws {LogseqValidationError} If either title is also held by a recycled
   *   page, or the new title by a live one
   *
   * @remarks
   * Both titles are preflighted. Logseq resolves the old title itself and a
   * recycled page can shadow a live one, so renaming through a shadowed title
   * could rename the recycled entity instead. The rename is then verified by
   * reading the page back rather than trusting the success response.
   */
  async renamePage(oldName: string, newName: string): Promise<Page> {
    await this.ensureDbGraph();

    const holders = await this.findPagesByName(oldName);
    const live = holders.find((h) => !h.recycled);
    if (!live) {
      throw new LogseqNotFoundError("page", oldName);
    }
    if (holders.some((h) => h.recycled)) {
      throw new LogseqValidationError(
        `Cannot rename "${oldName}": a page with that title is also in the recycle bin, ` +
          `and Logseq resolves titles before renaming, so it could rename the recycled ` +
          `page instead. Restore or rename the recycled copy first.`,
        "oldName"
      );
    }

    // A same-title rename (case change only) targets the entity that already
    // holds the name, so the clash check would reject its own subject.
    if (oldName.toLowerCase() !== newName.toLowerCase()) {
      const clashes = await this.findPagesByName(newName);
      if (clashes.some((c) => !c.recycled)) {
        throw new LogseqValidationError(
          `Cannot rename "${oldName}" to "${newName}": a page with that title already exists.`,
          "newName"
        );
      }
      if (clashes.length > 0) {
        throw new LogseqValidationError(
          `Cannot rename "${oldName}" to "${newName}": a page with that title is in the ` +
            `recycle bin, and Logseq will not reuse the title while it is there. ` +
            `Restore it, rename it, or empty the recycle bin first.`,
          "newName"
        );
      }
    }

    const result = await this.client.renamePage(oldName, newName);
    this.throwOnError(result, `Rename page "${oldName}" to "${newName}"`);

    // Logseq can report success for a rename it quietly dropped, so the only
    // trustworthy answer is the page itself.
    const after = await this.client.getPage(live.uuid);
    this.throwOnError(after, `Read back renamed page "${newName}"`);
    if (!after.data || after.data.title !== newName) {
      throw new LogseqApiError(
        `Rename of "${oldName}" reported success, but the page still reads ` +
          `"${after.data?.title ?? "(missing)"}" - the rename did not take.`,
        "logseq.Editor.renamePage"
      );
    }
    return after.data;
  }

  /**
   * Lists pages sitting in Logseq's recycle bin, most recently deleted first.
   *
   * @remarks
   * `deletePage` stamps `:logseq.property/deleted-at` rather than erasing, and
   * a recycled page blocks its title from reuse. {@link restorePage} brings one
   * back.
   */
  async listDeletedPages(): Promise<DeletedPage[]> {
    await this.ensureDbGraph();

    const rows = await this.query(`
      [:find ?title ?uuid ?at
       :where
       [?p :block/name _]
       [?p :logseq.property/deleted-at ?at]
       [?p :block/title ?title]
       [?p :block/uuid ?uuid]]
    `);

    return rows
      .map((row) => ({
        name: String(row[0]),
        uuid: String(row[1]),
        at: Number(row[2]),
      }))
      .sort((a, b) => b.at - a.at)
      .map(({ name, uuid, at }) => ({ name, uuid, deletedAt: epochMsToIso(at) }));
  }

  /**
   * Restores a page from Logseq's recycle bin.
   *
   * @param pageName - Title or uuid of the recycled page
   * @returns The restored page's title and uuid
   * @throws {LogseqNotFoundError} If no recycled page matches
   * @throws {LogseqValidationError} If a live page also holds the title, which
   *   restoring would duplicate
   *
   * @remarks
   * Restoring removes the `:logseq.property/deleted-at` stamp. The removal is
   * read back afterwards: Logseq reports success for property writes it
   * quietly discards, and a "restored" page still in the bin would be worse
   * than an error.
   */
  async restorePage(pageName: string): Promise<{ name: string; uuid: string }> {
    await this.ensureDbGraph();

    let uuid: string;
    if (isUuid(pageName)) {
      uuid = pageName;
    } else {
      const recycled = (await this.findPagesByName(pageName)).find((h) => h.recycled);
      if (!recycled) {
        throw new LogseqNotFoundError("page", `${pageName} (in the recycle bin)`);
      }
      uuid = recycled.uuid;
    }

    const entity = await this.query(`
      [:find ?title ?at
       :where
       [?p :block/uuid #uuid "${assertUuid(uuid)}"]
       [?p :block/title ?title]
       [(get-else $ ?p :logseq.property/deleted-at false) ?at]]
    `);
    const row = entity[0];
    if (!row) {
      throw new LogseqNotFoundError("page", pageName);
    }
    const title = String(row[0]);
    if (!row[1]) {
      throw new LogseqValidationError(
        `Page "${title}" is not in the recycle bin - nothing to restore.`,
        "pageName"
      );
    }

    // Restoring under a title a live page now holds would duplicate it.
    const holders = await this.findPagesByName(title);
    if (holders.some((h) => h.uuid !== uuid && !h.recycled)) {
      throw new LogseqValidationError(
        `Cannot restore "${title}": a live page also holds this title, so restoring ` +
          `would create a duplicate. Rename the live page first.`,
        "pageName"
      );
    }

    await this.removeBlockProperty(uuid, "logseq.property/deleted-at");

    const check = await this.query(`
      [:find ?at
       :where
       [?p :block/uuid #uuid "${uuid}"]
       [?p :logseq.property/deleted-at ?at]]
    `);
    if (check.length > 0) {
      throw new LogseqApiError(
        `Restore of "${title}" reported success, but the page is still in the recycle ` +
          `bin - Logseq discarded the property removal.`,
        "logseq.Editor.removeBlockProperty"
      );
    }

    return { name: title, uuid };
  }

  /**
   * Sets property values on a page.
   *
   * @returns The page's properties after the update, how many changed, and
   *   the keys that did not read back as requested
   * @throws {LogseqNotFoundError} If the page doesn't exist
   * @throws {LogseqValidationError} If a property title is ambiguous, a key
   *   shaped like an ident matches no property, or a value does not suit its
   *   property (see {@link prepareProperties}); nothing is written then
   *
   * @remarks
   * Properties in DB graphs are first-class entities, not `key:: value` text in
   * the first block. Properties left out keep their values; each one given is
   * set to exactly the value or values given (see `PropertyValueInput`),
   * and an empty string clears it. Built-ins with their own schema types, such
   * as Alias and Tags, are the exception: their values are added to the ones
   * already there.
   *
   * A property that does not exist yet is created as a user property
   * (`:user.property/...`) of the default (text) type; see
   * {@link createUserProperty}. When a title matches both a user property and
   * a plugin-namespace one, the user property is written.
   *
   * @example
   * ```typescript
   * await ops.updatePageProperties({
   *   pageName: "John Doe",
   *   properties: { Team: "Platform", "Job title": "Senior Engineer", memberOf: ["MLOps", "SRE"] },
   * });
   * ```
   */
  async updatePageProperties(
    options: UpdatePagePropertiesOptions
  ): Promise<UpdatePagePropertiesResult> {
    await this.ensureDbGraph();

    const { pageName, properties } = options;

    const pageData = await this.getPage(pageName);
    if (!pageData) {
      throw new LogseqNotFoundError("page", pageName);
    }
    const uuid = pageData.page.uuid;

    const prepared = await this.prepareProperties(properties);
    const before = await this.readStoredProperties(uuid, prepared);
    const written = await this.writeProperties(uuid, prepared);
    const after = await this.readStoredProperties(uuid, written);

    // Compare what is actually stored, before against after. Comparing the
    // request against `before` would count a write as successful even when
    // Logseq accepted the call and stored nothing: upsertBlockProperty reports
    // success even for a value it discarded. Properties and values are
    // resolved before any value is written, so neither is the cause: the
    // value did not take, or it does not read back as sent.
    let changed = 0;
    const unwritten: string[] = [];
    written.forEach((property, index) => {
      const stored = after[index] ?? [];
      if (!sameStoredValues(property.type, before[index] ?? [], stored)) changed++;
      if (!readsBackAs(property, stored)) unwritten.push(property.key);
    });

    return {
      pageName,
      properties: await this.readPageProperties(uuid),
      changed,
      unwritten,
    };
  }

  /**
   * Writes property values onto a block or page entity.
   *
   * @see {@link prepareProperties} and {@link writeProperties}, which callers
   *   that create the entity first use separately, so a bad value fails the
   *   call before anything exists.
   * @internal
   */
  protected async applyProperties(
    uuid: string,
    properties: Record<string, unknown>
  ): Promise<void> {
    await this.writeProperties(uuid, await this.prepareProperties(properties));
  }

  /**
   * Resolves the keys of a property map and converts its values, without
   * writing anything.
   *
   * @param properties - Values keyed by property title or ident; undefined
   *   values are skipped
   * @returns One prepared write per key, in order
   * @throws {LogseqValidationError} If a title is ambiguous, an ident-shaped
   *   key matches no property, or any value cannot be used - every unusable
   *   value is named in one error
   *
   * @remarks
   * Each value is read by its property's type (see `PropertyValueInput`
   * and the `property-values` module): node values are resolved to existing
   * pages, refusing ones that lack the property's allowed tags; dates to
   * journal pages; checkboxes and numbers are parsed. A key that matches no
   * property is checked as the single-valued text property it will be created
   * as.
   *
   * The title index is cached, but the schemas are read fresh: the type
   * decides how a value is converted, so it must be the current one. If a
   * cached ident has gone (deleted, or recycled, since the index was loaded),
   * the index is reloaded once before giving up, so a recycled property's
   * title is treated as new rather than written to.
   *
   * @internal
   */
  protected async prepareProperties(
    properties: Record<string, unknown>
  ): Promise<PreparedProperty[]> {
    const entries = Object.entries(properties).filter(([, value]) => value !== undefined);
    if (entries.length === 0) return [];

    const load = async () => {
      const keys = await this.resolvePropertyKeys(entries);
      const schemas = await loadWriteSchemas(
        (q) => this.query(q),
        keys.flatMap((entry) => (entry.ident ? [entry.ident] : []))
      );
      const stale = keys.filter((entry) => entry.ident && !isLive(schemas.get(entry.ident)));
      return { keys, schemas, stale };
    };

    let loaded = await load();
    if (loaded.stale.length > 0) {
      this.invalidatePropertyCache();
      loaded = await load();
    }
    const [stale] = loaded.stale;
    if (stale) {
      throw new LogseqValidationError(
        `Property "${stale.key}" (${stale.ident}) is in the recycle bin or no longer exists.`,
        "properties",
        stale.key
      );
    }

    return preparePropertyValues((q) => this.query(q), loaded.keys, loaded.schemas);
  }

  /**
   * Writes prepared property values onto a page or block.
   *
   * @param uuid - The page or block
   * @param prepared - From {@link prepareProperties}
   * @returns The writes as made, in the same order: idents of created
   *   properties and ids of created journal pages filled in
   * @throws {LogseqValidationError} If a node or date value is the target
   *   itself
   *
   * @remarks
   * Missing properties are created first, as user text properties; a key
   * that only clears a property that does not exist is skipped rather than
   * created. Missing journal pages for date values are created next. Then
   * each value is written: a cleared property is removed, a many-valued one
   * is written with `reset` so it ends up holding exactly the values given,
   * and a built-in schema type is written as given.
   *
   * Logseq refuses a node as its own property value, but as a UI
   * notification an HTTP caller may never see, so that is checked here. The
   * check covers every ref type (2.0.4 source: `throw-error-if-self-value`),
   * so it also catches a journal page given its own date. A journal created
   * by this write cannot be the target, which already exists.
   *
   * @internal
   */
  protected async writeProperties(
    uuid: string,
    prepared: readonly PreparedProperty[]
  ): Promise<PreparedProperty[]> {
    const target = uuid.toLowerCase();
    const self = prepared.find(
      (property) =>
        !property.asIs &&
        property.values.some(
          (value) =>
            (value.kind === "node" || value.kind === "journal") &&
            value.uuid?.toLowerCase() === target
        )
    );
    if (self) {
      throw new LogseqValidationError(
        `${self.key}: a page or block cannot be a property value of itself.`,
        "properties",
        self.key
      );
    }

    const withIdents: PreparedProperty[] = [];
    for (const property of prepared) {
      if (property.ident || (!property.asIs && property.values.length === 0)) {
        withIdents.push(property);
        continue;
      }
      // Re-resolving after each creation lets a later key that differs only in
      // case land on the property an earlier one just created.
      const ident =
        (await this.resolvePropertyIdent(property.key)) ??
        (await this.createUserProperty(property.key)).ident;
      withIdents.push({ ...property, ident });
    }

    const written = await this.fillJournalIds(withIdents);

    for (const property of written) {
      if (!property.ident) continue;
      const key = property.ident.replace(/^:/, "");
      if (property.asIs) {
        const set = await this.client.upsertBlockProperty(uuid, key, property.value);
        this.throwOnError(set, `Set property "${property.key}"`);
      } else if (property.values.length === 0) {
        const cleared = await this.client.removeBlockProperty(uuid, key);
        this.throwOnError(cleared, `Clear property "${property.key}"`);
      } else {
        const set = await this.client.upsertBlockProperty(
          uuid,
          key,
          writePayload(property),
          property.cardinality === "many" ? { reset: true } : undefined
        );
        this.throwOnError(set, `Set property "${property.key}"`);
      }
    }
    return written;
  }

  /**
   * Creates the journal pages date values point at that do not exist yet,
   * and fills in their ids.
   *
   * @remarks
   * `createJournalPage` answers with a page, but the id is taken from a
   * lookup by `:block/journal-day` afterwards, the same way the values were
   * resolved, rather than trusted from the response.
   *
   * @internal
   */
  private async fillJournalIds(properties: PreparedProperty[]): Promise<PreparedProperty[]> {
    const missing = new Map<number, string>();
    for (const property of properties) {
      if (property.asIs || !property.ident) continue;
      for (const value of property.values) {
        if (value.kind === "journal" && value.id === undefined) missing.set(value.day, value.iso);
      }
    }
    if (missing.size === 0) return properties;

    for (const iso of missing.values()) {
      const created = await this.client.createJournalPage(iso);
      this.throwOnError(created, `Create journal page for ${iso}`);
    }
    const found = await findJournalPages((q) => this.query(q), new Set(missing.keys()));

    const ids = new Map<number, { id: number; uuid: string; title: string }>();
    for (const [day, iso] of missing) {
      const live = (found.get(day) ?? []).find((journal) => !journal.recycled);
      if (!live) {
        throw new LogseqApiError(
          `Created the journal page for ${iso}, but it cannot be found afterwards, so no ` +
            `property values were written.`,
          "logseq.Editor.createJournalPage"
        );
      }
      ids.set(day, { id: live.id, uuid: live.uuid, title: live.title });
    }

    return properties.map((property) =>
      property.asIs
        ? property
        : {
            ...property,
            values: property.values.map((value) =>
              value.kind === "journal" && value.id === undefined
                ? { ...value, ...ids.get(value.day) }
                : value
            ),
          }
    );
  }

  /**
   * Reads back what a page or block holds for some prepared properties.
   *
   * @returns Stored values in the same order; a property with no ident yet
   *   reads as no value
   * @internal
   */
  private async readStoredProperties(
    uuid: string,
    properties: readonly PreparedProperty[]
  ): Promise<StoredValue[][]> {
    const known = properties.flatMap((property) =>
      property.ident ? [{ ident: property.ident, type: property.type }] : []
    );
    const stored =
      known.length > 0 ? await readStoredValues((q) => this.query(q), uuid, known) : new Map();
    return properties.map((property) => (property.ident ? (stored.get(property.ident) ?? []) : []));
  }

  /**
   * Resolves the keys of a property map to idents, without creating anything.
   *
   * @returns The entries in order; a key that matches no property has no
   *   ident and is created when written
   *
   * @remarks
   * The property index is cached for the life of this instance, so a property
   * added in the Logseq UI since then looks missing. Re-reading once before
   * treating a key as new is what stops that from becoming a second property
   * with the same title.
   *
   * A key shaped like an ident that matches nothing (a mistyped
   * `:user.property/...`) is refused rather than created: it is not meant as a
   * title, and Logseq would only reject it with a message about `/` in page
   * names.
   *
   * @throws {LogseqValidationError} If a title is ambiguous, or an ident-shaped
   *   key matches no property
   *
   * @internal
   */
  private async resolvePropertyKeys(
    entries: Array<[string, unknown]>
  ): Promise<PropertyKeyEntry[]> {
    const resolved: PropertyKeyEntry[] = [];
    for (const [key, value] of entries) {
      resolved.push({ key, ident: await this.resolvePropertyIdent(key), value });
    }

    if (resolved.some((entry) => !entry.ident)) {
      this.invalidatePropertyCache();
      for (const entry of resolved) {
        entry.ident ??= await this.resolvePropertyIdent(entry.key);
      }
      const unknownIdent = resolved.find((entry) => !entry.ident && looksLikeIdent(entry.key));
      if (unknownIdent) {
        throw new LogseqValidationError(
          `No property with ident "${unknownIdent.key}". A key containing "/" or starting ` +
            `with ":" is read as a :db/ident, not as a title for a new property.`,
          "properties",
          unknownIdent.key
        );
      }
    }
    return resolved;
  }

  /**
   * Gets a page together with its backlinks and forward links.
   *
   * @returns Page context, or null if the page doesn't exist
   *
   * @example
   * ```typescript
   * const context = await ops.getPageWithContext("MLOps");
   * console.log(context?.backlinks.length, context?.forwardLinks);
   * ```
   */
  async getPageWithContext(pageName: string): Promise<PageWithContext | null> {
    await this.ensureDbGraph();

    const pageData = await this.getPage(pageName);
    if (!pageData) return null;

    const title = pageData.page.title;
    const escaped = escapeQueryString(title);
    const uuid = assertUuid(pageData.page.uuid);

    const backlinkRows = await this.query(`
      [:find ?ref-page-title ?block-title ?block-uuid
       :where
       [?p :block/uuid #uuid "${uuid}"]
       [?b :block/refs ?p]
       [?b :block/title ?block-title]
       [?b :block/uuid ?block-uuid]
       [?b :block/page ?ref-page]
       [?ref-page :block/title ?ref-page-title]
       ${liveBlockOn("?ref-page")}
       [(not= ?ref-page-title "${escaped}")]]
    `);

    const backlinks: BacklinkReference[] = backlinkRows.map((row) => ({
      pageName: String(row[0]),
      blockContent: String(row[1]),
      blockUuid: String(row[2]),
    }));
    backlinks.sort((a, b) => a.pageName.localeCompare(b.pageName));

    const forwardRows = await this.query(`
      [:find ?linked-title
       :where
       [?p :block/uuid #uuid "${uuid}"]
       [?b :block/page ?p]
       [?b :block/refs ?linked]
       [?linked :block/title ?linked-title]
       ${LIVE_BLOCK_CLAUSE}
       [(not= ?linked-title "${escaped}")]]
    `);

    const forwardLinks = [...new Set(forwardRows.map((row) => String(row[0])))].sort();

    return {
      page: {
        name: title,
        content: await this.renderBlocks(pageData.blocks),
        properties: await this.readPageProperties(pageData.page.uuid),
      },
      backlinks,
      forwardLinks,
    };
  }

  // ===========================================================================
  // Graph analysis
  // ===========================================================================

  /**
   * Summarizes the graph: page counts, tags, orphans, empty pages and tasks.
   */
  async getGraphStats(): Promise<GraphStats> {
    await this.ensureDbGraph();

    const [pageRows, journalRows, tagRows, taskRows] = await Promise.all([
      this.query(`[:find (count ?p) :where [?p :block/name] ${USER_PAGE_CLAUSES}]`),
      this.query(`
        [:find (count ?p)
         :where
         [?p :block/tags ?c]
         [?c :db/ident :logseq.class/Journal]
         (not [?p :logseq.property/deleted-at _])]
      `),
      this.query(`
        [:find ?tag-title (count ?p)
         :where
         [?p :block/tags ?tag]
         [?tag :block/title ?tag-title]
         (not [?tag :db/ident :logseq.class/Page])
         ${USER_PAGE_CLAUSES}]
      `),
      this.query(`
        [:find (count ?b)
         :where
         [?b :block/tags ?c]
         [?c :db/ident ${TASK_CLASS_IDENT}]
         [?b :block/page ?task-page]
         ${liveBlockOn("?task-page")}]
      `),
    ]);

    const pagesByTag: Record<string, number> = {};
    for (const row of tagRows) {
      pagesByTag[String(row[0])] = Number(row[1]);
    }

    const [orphans, missing] = await Promise.all([
      this.findOrphanPages({ limit: Number.MAX_SAFE_INTEGER }),
      this.findMissingPages(),
    ]);

    return {
      totalPages: Number(pageRows[0]?.[0] ?? 0),
      pagesByTag,
      orphanPages: orphans.total,
      missingPages: missing.total,
      journalPages: Number(journalRows[0]?.[0] ?? 0),
      tasks: Number(taskRows[0]?.[0] ?? 0),
    };
  }

  /**
   * Finds referenced pages that have no content.
   *
   * @param minReferences - Only report pages referenced at least this often
   *
   * @remarks
   * DB graphs create a real page entity as soon as you write `[[Something]]`,
   * so there is no such thing as a dangling reference. The useful analogue is a
   * page that is referenced but still empty - a stub someone meant to fill in.
   *
   * @example
   * ```typescript
   * const result = await ops.findMissingPages(3);
   * result.missingPages.forEach((p) =>
   *   console.log(`${p.name}: ${p.referenceCount} refs`)
   * );
   * ```
   */
  async findMissingPages(minReferences = 1): Promise<FindMissingPagesResult> {
    await this.ensureDbGraph();

    const rows = await this.query(`
      [:find ?title ?ref-page-title
       :where
       [?b :block/refs ?p]
       [?p :block/title ?title]
       ${USER_PAGE_CLAUSES}
       (not [?child :block/page ?p])
       [?b :block/page ?ref-page]
       [?ref-page :block/title ?ref-page-title]
       ${liveBlockOn("?ref-page")}
       [(not= ?ref-page-title ?title)]]
    `);

    const pageMap = new Map<string, Set<string>>();
    for (const row of rows) {
      const name = String(row[0]);
      const referencedBy = String(row[1]);
      if (!pageMap.has(name)) pageMap.set(name, new Set());
      pageMap.get(name)!.add(referencedBy);
    }

    const missingPages: MissingPage[] = [];
    for (const [name, referencedBy] of pageMap) {
      if (referencedBy.size >= minReferences) {
        missingPages.push({
          name,
          referenceCount: referencedBy.size,
          referencedBy: [...referencedBy].sort(),
        });
      }
    }

    missingPages.sort((a, b) => b.referenceCount - a.referenceCount);

    return { missingPages, total: missingPages.length };
  }

  /**
   * Finds pages by their property values.
   *
   * @param options - Properties to match, properties that must be absent, limit
   *
   * @example
   * ```typescript
   * // Person pages that still need a job title
   * const result = await ops.findPagesByProperties({
   *   properties: { Type: "Person" },
   *   missingProperties: ["Job title"],
   * });
   * ```
   */
  async findPagesByProperties(
    options: FindPagesByPropertiesOptions = {}
  ): Promise<FindPagesByPropertiesResult> {
    await this.ensureDbGraph();

    const { properties = {}, missingProperties = [], limit = 100 } = options;

    const rows = await this.query(`
      [:find ?title ?uuid
       :where
       [?p :block/title ?title]
       [?p :block/uuid ?uuid]
       ${USER_PAGE_CLAUSES}]
    `);

    const matching: PageWithProperties[] = [];

    for (const row of rows) {
      if (matching.length >= limit) break;

      const name = String(row[0]);
      const props = await this.readPageProperties(String(row[1]));

      const matchesAll = Object.entries(properties).every(([key, value]) =>
        valuesMatch(lookupProperty(props, key), value)
      );
      if (!matchesAll) continue;

      if (missingProperties.length > 0) {
        const hasMissing = missingProperties.some((prop) => !lookupProperty(props, prop));
        if (!hasMissing) continue;
      }

      matching.push({ name, properties: props });
    }

    matching.sort((a, b) => a.name.localeCompare(b.name));

    return { pages: matching, total: matching.length };
  }

  /**
   * Finds pages with no incoming references.
   *
   * @param options - Tag filter, journal inclusion, result limit
   *
   * @example
   * ```typescript
   * const result = await ops.findOrphanPages({ tag: "Person" });
   * ```
   */
  async findOrphanPages(options: FindOrphanPagesOptions = {}): Promise<FindOrphanPagesResult> {
    await this.ensureDbGraph();

    const { tag, includeJournals = false, limit = 100 } = options;

    const rows = await this.query(`
      [:find ?title ?uuid
       :where
       [?p :block/title ?title]
       [?p :block/uuid ?uuid]
       ${USER_PAGE_CLAUSES}
       (not-join [?p]
         [?b :block/refs ?p]
         [?b :block/page ?other]
         [(not= ?other ?p)])]
    `);

    const journalTitles = includeJournals
      ? new Set<string>()
      : new Set(
          (
            await this.query(`
              [:find ?title
               :where
               [?p :block/tags ?c]
               [?c :db/ident :logseq.class/Journal]
               [?p :block/title ?title]]
            `)
          ).map((row) => String(row[0]))
        );

    const tagRows = await this.query(`
      [:find ?page-title ?tag-title
       :where
       [?p :block/tags ?tag]
       [?tag :block/title ?tag-title]
       (not [?tag :db/ident :logseq.class/Page])
       [?p :block/title ?page-title]]
    `);

    const tagsByPage = new Map<string, string[]>();
    for (const row of tagRows) {
      const page = String(row[0]);
      if (!tagsByPage.has(page)) tagsByPage.set(page, []);
      tagsByPage.get(page)!.push(String(row[1]));
    }

    const orphanPages: OrphanPage[] = [];

    for (const row of rows) {
      if (orphanPages.length >= limit) break;

      const name = String(row[0]);
      const isJournal = journalTitles.has(name);
      if (isJournal && !includeJournals) continue;

      const tags = tagsByPage.get(name);
      if (tag && !(tags ?? []).some((t) => t.toLowerCase() === tag.toLowerCase())) continue;

      orphanPages.push({ name, tags, isJournal });
    }

    orphanPages.sort((a, b) => a.name.localeCompare(b.name));

    return { orphanPages, total: orphanPages.length };
  }

  // ===========================================================================
  // Blocks
  // ===========================================================================

  /**
   * Creates a block on a page or under a parent block.
   *
   * @throws {LogseqValidationError} If neither or both of pageName and parentBlockUuid are given
   *
   * @example
   * ```typescript
   * const block = await ops.createBlock({ pageName: "My Notes", content: "New thought" });
   * await ops.createBlock({ parentBlockUuid: block.uuid, content: "Sub-item" });
   * ```
   */
  async createBlock(options: CreateBlockOptions): Promise<Block> {
    if (!options.pageName && !options.parentBlockUuid) {
      throw new LogseqValidationError(
        "Either pageName or parentBlockUuid must be provided",
        "pageName | parentBlockUuid"
      );
    }

    // Accepting both would mean silently ignoring one of them, which is the
    // failure mode this layer exists to prevent.
    if (options.pageName && options.parentBlockUuid) {
      throw new LogseqValidationError(
        "Provide either pageName or parentBlockUuid, not both",
        "pageName | parentBlockUuid"
      );
    }

    // Checked before the block exists, so a bad value cannot leave it behind.
    const prepared = options.properties ? await this.prepareProperties(options.properties) : [];

    const content = await this.resolveContentRefs(options.content);

    const result = options.pageName
      ? await this.client.appendBlockInPage(options.pageName, content)
      : await this.insertUnderParent(options.parentBlockUuid!, content, options.before);

    if (!result.success) {
      const pageName = options.pageName;
      throw await this.toVerifiedError(result, "Create block", () =>
        pageName ? this.describeBlockOnPage(pageName, content) : this.describeBlockUnknown()
      );
    }

    if (!result.data) {
      throw new LogseqApiError("Failed to create block: Logseq returned no block", "createBlock");
    }

    const block = result.data;

    for (const tag of options.tags ?? []) {
      const tagResult = await this.client.addBlockTag(block.uuid, tag);
      this.throwOnError(tagResult, `Tag block with "${tag}"`);
    }

    if (prepared.length > 0) {
      await this.writeProperties(block.uuid, prepared);
    }

    return block;
  }

  /**
   * Inserts a single block under a parent: appended after any existing
   * children, or as the first child when `before` asks for the top.
   * @internal
   */
  private async insertUnderParent(
    parentUuid: string,
    content: string,
    before?: boolean
  ): Promise<ApiResponse<Block | null>> {
    if (before) {
      return this.client.insertBlock(parentUuid, content, { sibling: false, before: true });
    }
    const anchor = await this.appendAnchor(parentUuid);
    return this.client.insertBlock(anchor.anchorUuid, content, { sibling: anchor.sibling });
  }

  /**
   * Updates a block's text and/or properties.
   *
   * @throws {LogseqValidationError} If neither content nor properties is given
   * @throws {LogseqNotFoundError} If the block doesn't exist
   */
  async updateBlock(options: UpdateBlockOptions): Promise<void> {
    if (options.content === undefined && !options.properties) {
      throw new LogseqValidationError(
        "Either content or properties must be provided",
        "content | properties"
      );
    }

    // Checked before the text changes, so a bad value leaves the block as it was.
    const prepared = options.properties ? await this.prepareProperties(options.properties) : [];

    if (options.content !== undefined) {
      const result = await this.client.updateBlock(options.uuid, options.content);
      this.throwOnError(result, `Update block "${options.uuid}"`);
    }

    if (prepared.length > 0) {
      await this.writeProperties(options.uuid, prepared);
    }
  }

  /**
   * Prepends a block to the top of a page.
   *
   * @throws {LogseqApiError} If the block could not be created
   */
  async prependBlock(pageName: string, content: string): Promise<Block> {
    const resolved = await this.resolveContentRefs(content);
    const result = await this.client.prependBlockInPage(pageName, resolved);
    this.throwOnError(result, `Prepend block to "${pageName}"`);

    if (!result.data) {
      throw new LogseqApiError(
        `Failed to prepend block to "${pageName}": Logseq returned no block`,
        "logseq.Editor.prependBlockInPage"
      );
    }

    return result.data;
  }

  /**
   * Inserts a tree of blocks beneath an existing block, after any children the
   * block already has.
   *
   * @param parentUuid - Block the tree is nested under
   * @param nodes - Block tree to create
   * @returns Every created block, flattened
   */
  async insertBlockTree(parentUuid: string, nodes: BlockNode[]): Promise<Block[]> {
    if (nodes.length === 0) return [];
    const anchor = await this.appendAnchor(parentUuid);
    const { all } = await this.insertNodes(anchor.anchorUuid, nodes, anchor.sibling);
    return all;
  }

  /**
   * Finds the anchor that makes an insert under a parent *append*.
   *
   * @param parentUuid - Block the new content should end up inside
   * @returns The parent's last child as a sibling anchor, or the parent itself
   *
   * @remarks
   * `insertBlock` and `insertBatchBlock` with `sibling: false` place new blocks
   * *before* any children the parent already has, so filling a parent in
   * several calls builds the section in reverse. Anchoring after the last
   * existing child is what makes each call land at the end.
   *
   * A malformed parent uuid cannot be inlined into the child query; it is
   * returned as the anchor unchanged so the write path reports Logseq's own
   * error for it.
   */
  private async appendAnchor(
    parentUuid: string
  ): Promise<{ anchorUuid: string; sibling: boolean }> {
    if (!isUuid(parentUuid)) return { anchorUuid: parentUuid, sibling: false };

    const rows = await this.query(`
      [:find ?uuid ?order
       :where
       [?p :block/uuid #uuid "${parentUuid}"]
       [?c :block/parent ?p]
       [?c :block/uuid ?uuid]
       [?c :block/order ?order]
       (not [?c :logseq.property/deleted-at _])]
    `);

    // :block/order is a fractional index; plain string comparison finds the
    // last child in document order.
    let last: unknown[] | undefined;
    for (const row of rows) {
      if (!last || String(row[1]) > String(last[1])) last = row;
    }

    return last
      ? { anchorUuid: String(last[0]), sibling: true }
      : { anchorUuid: parentUuid, sibling: false };
  }

  /**
   * Writes a block tree relative to an anchor block.
   *
   * @param anchorUuid - Block the tree is placed under (or after, when `sibling`)
   * @param nodes - Tree to create, in document order
   * @param sibling - Place the first node after the anchor rather than inside it
   * @returns Every created block, plus just the top-level ones
   *
   * @remarks
   * A tree without reference markup goes in as a single `insertBatchBlock`
   * call - one request instead of one per block, and atomic, so a timeout
   * cannot leave a half-built page behind.
   *
   * A tree with any reference markup (see {@link hasRefMarkup}) is written one
   * editor call per block instead, because batch insert cannot write
   * references. It re-parses each block as pasted Markdown, which (on Logseq
   * 2.0.4):
   * - rewrites every `[[...]]` - title *or* uuid - to `[[<fresh-uuid>]]` naming
   *   an entity it never creates, so the link renders but has no
   *   `:block/refs` edge and resolves to nothing;
   * - rejects `#tag` with "DB write failed with invalid data";
   * - keeps `((block))` text but adds no `:block/refs` edge.
   *
   * Resolving titles to uuids first (see {@link resolvePageRefs}) does not
   * help the batch path, and rewriting a corrupted block afterwards cannot
   * repair it: its text already names the fresh uuid. The single-block editor
   * calls parse page references and tags properly, so they get the resolved
   * tree. (A `((block))` reference gets its `:block/refs` edge from neither
   * insert path; only re-saving the block with `updateBlock` adds it.)
   *
   * @internal
   */
  protected async insertNodes(
    anchorUuid: string,
    nodes: BlockNode[],
    sibling: boolean
  ): Promise<{ all: Block[]; roots: Block[] }> {
    if (nodes.length === 0) return { all: [], roots: [] };

    const resolved = await this.resolvePageRefs(nodes);

    if (!hasRefMarkup(resolved)) {
      const result = await this.client.insertBatchBlock(anchorUuid, resolved, { sibling });
      this.throwOnError(result, `Insert blocks under "${anchorUuid}"`);

      const all = result.data ?? [];
      // insertBatchBlock returns every created block flattened; the roots are
      // the ones whose text matches the requested root nodes, in order.
      const roots = resolved
        .map((node) => all.find((b) => b.title === node.content || node.content.endsWith(b.title)))
        .filter((b): b is Block => b !== undefined);

      return { all, roots };
    }

    const all: Block[] = [];
    const roots: Block[] = [];

    // The first node attaches to the anchor; each later one goes after the
    // previous sibling, which preserves document order.
    let target = anchorUuid;
    let after = sibling;

    for (const node of resolved) {
      const result = await this.client.insertBlock(target, node.content, { sibling: after });
      if (!result.success) {
        throw this.partialWriteError(result, `Insert block under "${target}"`, all);
      }

      const block = result.data;
      if (!block) {
        throw new LogseqApiError(
          "Failed to insert block: Logseq returned no block",
          "logseq.Editor.insertBlock"
        );
      }

      all.push(block);
      roots.push(block);
      target = block.uuid;
      after = true;

      const children = await this.insertNodes(block.uuid, node.children ?? [], false);
      all.push(...children.all);
    }

    return { all, roots };
  }

  /**
   * Replaces `[[Title]]` references with `[[uuid]]`, creating any target page
   * that does not exist yet.
   *
   * @param nodes - Tree about to be written
   * @returns The tree with resolvable references rewritten
   *
   * @remarks
   * Letting Logseq auto-create reference targets is what produced duplicate
   * pages: each write path minted its own page for the same title instead of
   * resolving to the existing one. Resolving up front makes each title map to
   * exactly one page, once per instance, and is what allows the batch write path
   * in {@link insertNodes}.
   *
   * A title that cannot be resolved is left as written rather than failing the
   * whole call - the sequential path still handles it correctly.
   *
   * @internal
   */
  protected async resolvePageRefs(nodes: BlockNode[]): Promise<BlockNode[]> {
    const titles = collectPageRefTitles(nodes);
    if (titles.length === 0) return nodes;

    const uuidsByTitle = new Map<string, string>();
    for (const title of titles) {
      const uuid = await this.resolveOrCreatePage(title);
      if (uuid) uuidsByTitle.set(title.toLowerCase(), uuid);
    }

    return rewritePageRefs(nodes, uuidsByTitle);
  }

  /**
   * Finds the page with this title, creating it if it does not exist.
   *
   * @returns The page uuid, or null if it could neither be found nor created
   *
   * @remarks
   * A failed creation is re-checked by title before giving up: `createPage` can
   * time out on the client while Logseq goes on to create the page anyway, and
   * treating that as a failure would mint a second page for the same title on
   * the next attempt.
   *
   * @internal
   */
  protected async resolveOrCreatePage(title: string): Promise<string | null> {
    const key = title.toLowerCase();
    const cached = this.refPageCache.get(key);
    if (cached) return cached;

    const existing = await this.client.getPage(title);
    if (existing.success && existing.data) {
      this.refPageCache.set(key, existing.data.uuid);
      return existing.data.uuid;
    }

    const created = await this.client.createPage(title, undefined, {
      createFirstBlock: false,
      redirect: false,
    });
    if (created.success && created.data) {
      this.refPageCache.set(key, created.data.uuid);
      return created.data.uuid;
    }

    const recheck = await this.client.getPage(title);
    if (recheck.success && recheck.data) {
      this.refPageCache.set(key, recheck.data.uuid);
      return recheck.data.uuid;
    }

    return null;
  }

  /**
   * Builds the error for a write that failed partway through a tree, naming
   * what already landed.
   *
   * @remarks
   * Without this the caller sees a bare failure and has no way to tell a page
   * that was never touched from one that is half-written, which is precisely
   * when a retry does damage.
   *
   * @internal
   */
  private partialWriteError<T>(
    result: ApiResponse<T>,
    operation: string,
    written: Block[]
  ): LogseqError {
    const error = this.toError(result, operation);
    if (written.length > 0) {
      error.message +=
        ` ${written.length} block(s) were already written and are still there ` +
        `(${written.map((b) => b.uuid).join(", ")}); repair the page in place ` +
        `rather than writing the tree again.`;
    }
    return error;
  }

  /**
   * Deletes a block and its children.
   */
  async deleteBlock(uuid: string): Promise<void> {
    const result = await this.client.removeBlock(uuid);
    this.throwOnError(result, `Delete block "${uuid}"`);
  }

  /**
   * Retrieves a block by uuid.
   *
   * @param options.includeChildren - Also return the block's nested children
   * @returns The block, or null if it doesn't exist
   */
  async getBlock(uuid: string, options?: { includeChildren?: boolean }): Promise<Block | null> {
    const result = await this.client.getBlock(uuid, options);
    this.throwOnError(result, `Get block "${uuid}"`);
    return result.data ?? null;
  }

  /**
   * Finds blocks by content text, page, and/or tag.
   *
   * @param options - Filters; at least one of contains, pageName, or tag
   * @throws {LogseqValidationError} If no filter is given
   *
   * @remarks
   * A structured alternative to hand-written Datalog: values are escaped, and
   * recycled blocks and pages are filtered out automatically.
   *
   * Matching runs on the raw stored text, where page references appear as
   * `[[uuid]]` - a reference to `[[Foo]]` will not match `contains: "Foo"`.
   * Use {@link findRelatedPages} or {@link getBlockBacklinks} to find
   * references. Returned text renders references back as titles.
   */
  async findBlocks(options: FindBlocksOptions): Promise<FindBlocksResult> {
    const { contains, pageName, tag, limit = 50 } = options;
    if (!contains && !pageName && !tag) {
      throw new LogseqValidationError(
        "At least one of contains, pageName, or tag is required",
        "contains | pageName | tag"
      );
    }

    await this.ensureDbGraph();

    const clauses: string[] = [];

    if (pageName) {
      clauses.push(
        isUuid(pageName)
          ? `[?p :block/uuid #uuid "${pageName}"]`
          : `[?p :block/name "${escapeQueryString(pageName.toLowerCase())}"]`
      );
    }

    if (tag) {
      // A well-formed ident can be matched directly; anything else is treated
      // as a display title. The character check doubles as injection safety -
      // idents are never quoted, so they must not be able to carry clauses.
      if (/^:[A-Za-z0-9_.\-/]+$/.test(tag)) {
        clauses.push(`[?b :block/tags ?tag]
       [?tag :db/ident ${tag}]`);
      } else {
        clauses.push(`[?b :block/tags ?tag]
       [?tag :block/title ?tag-title]
       [(clojure.string/lower-case ?tag-title) ?tag-lower]
       [(= ?tag-lower "${escapeQueryString(tag.toLowerCase())}")]`);
      }
    }

    if (contains) {
      clauses.push(`[(clojure.string/lower-case ?title) ?lower-title]
       [(clojure.string/includes? ?lower-title "${escapeQueryString(contains.toLowerCase())}")]`);
    }

    const rows = await this.query(`
      [:find ?uuid ?title ?page-title
       :where
       [?b :block/title ?title]
       [?b :block/uuid ?uuid]
       [?b :block/page ?p]
       [?p :block/title ?page-title]
       ${clauses.join("\n       ")}
       ${liveBlockOn("?p")}]
    `);

    const sorted = rows
      .map((row) => ({
        uuid: String(row[0]),
        content: String(row[1]),
        pageName: String(row[2]),
      }))
      .sort((a, b) => a.pageName.localeCompare(b.pageName) || a.content.localeCompare(b.content));

    const truncated = sorted.length > limit;
    const kept = sorted.slice(0, limit);

    const titles = await this.lookupRefTitles(kept.flatMap((b) => collectRefUuids(b.content)));
    const blocks: FoundBlock[] = kept.map((b) => ({
      ...b,
      content: replaceRefUuids(b.content, titles),
    }));

    return { blocks, total: blocks.length, truncated };
  }

  /**
   * Creates a tree of blocks on a page, or under an existing block.
   *
   * @param target - Target page title/uuid, or a full options object
   * @param blocks - Block tree to create (when passing a page name)
   * @throws {LogseqNotFoundError} If the page or parent block doesn't exist
   * @throws {LogseqValidationError} If neither or both destinations are given
   *
   * @remarks
   * Each block's content should be one logical unit (one heading, one
   * paragraph, one list item). Packing a whole Markdown list into one block
   * will not render as separate blocks in Logseq.
   *
   * @example
   * ```typescript
   * await ops.createBlocks("My Page", [
   *   { content: "## Section 1", children: [{ content: "First point" }] },
   *   { content: "## Section 2" },
   * ]);
   *
   * // Nested under an existing block instead
   * await ops.createBlocks({
   *   parentBlockUuid: heading.uuid,
   *   blocks: [{ content: "First point" }, { content: "Second point" }],
   * });
   * ```
   */
  async createBlocks(pageName: string, blocks: BlockNode[]): Promise<CreateBlocksResult>;
  async createBlocks(options: CreateBlocksOptions): Promise<CreateBlocksResult>;
  async createBlocks(
    target: string | CreateBlocksOptions,
    blocks?: BlockNode[]
  ): Promise<CreateBlocksResult> {
    const options: CreateBlocksOptions =
      typeof target === "string" ? { pageName: target, blocks: blocks ?? [] } : target;
    const { pageName, parentBlockUuid } = options;
    const nodes = options.blocks;

    if (pageName && parentBlockUuid) {
      throw new LogseqValidationError(
        "Provide either pageName or parentBlockUuid, not both",
        "pageName | parentBlockUuid"
      );
    }

    if (nodes.length === 0) {
      return { created: 0, rootBlocks: [] };
    }

    if (parentBlockUuid) {
      return this.createBlocksUnder(parentBlockUuid, nodes);
    }

    if (!pageName) {
      throw new LogseqValidationError(
        "Either pageName or parentBlockUuid must be provided",
        "pageName | parentBlockUuid"
      );
    }

    return this.createBlocksOnPage(pageName, nodes);
  }

  /**
   * Writes a block tree as children of an existing block.
   * @internal
   */
  private async createBlocksUnder(
    parentBlockUuid: string,
    blocks: BlockNode[]
  ): Promise<CreateBlocksResult> {
    // The parent has to exist: insertBlock against an unknown uuid fails in a
    // way that says nothing about which uuid was wrong.
    const parent = await this.getBlock(parentBlockUuid);
    if (!parent) {
      throw new LogseqNotFoundError("block", parentBlockUuid);
    }

    const anchor = await this.appendAnchor(parentBlockUuid);
    const { roots } = await this.insertNodes(anchor.anchorUuid, blocks, anchor.sibling);

    return {
      created: countBlockNodes(blocks),
      rootBlocks: blocks.map((node, index) => ({
        uuid: roots[index]?.uuid ?? "",
        content: truncate(node.content),
      })),
    };
  }

  /**
   * Writes a block tree as top-level blocks on a page.
   * @internal
   */
  private async createBlocksOnPage(
    pageName: string,
    blocks: BlockNode[]
  ): Promise<CreateBlocksResult> {
    const pageData = await this.getPage(pageName);
    if (!pageData) {
      throw new LogseqNotFoundError("page", pageName);
    }

    // Both insert paths need an existing block to anchor against, so the first
    // root block is created directly and the rest are inserted after it.
    const [first, ...rest] = blocks;
    if (!first) {
      return { created: 0, rootBlocks: [] };
    }

    const anchor = await this.createBlock({ pageName, content: first.content });

    const rootBlocks: CreateBlocksResult["rootBlocks"] = [
      { uuid: anchor.uuid, content: truncate(first.content) },
    ];
    let created = 1;

    const firstChildren = first.children ?? [];
    if (firstChildren.length > 0) {
      await this.insertNodes(anchor.uuid, firstChildren, false);
      created += countBlockNodes(firstChildren);
    }

    if (rest.length > 0) {
      const { roots } = await this.insertNodes(anchor.uuid, rest, true);
      created += countBlockNodes(rest);

      rest.forEach((node, index) => {
        rootBlocks.push({
          uuid: roots[index]?.uuid ?? "",
          content: truncate(node.content),
        });
      });
    }

    return { created, rootBlocks };
  }
}

/**
 * Waits before a read-back's second look.
 * @internal
 */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Total number of blocks in a tree, children included.
 * @internal
 */
function countBlockNodes(nodes: BlockNode[]): number {
  return nodes.reduce((sum, node) => sum + 1 + countBlockNodes(node.children ?? []), 0);
}

/**
 * Counts blocks anywhere in a tree whose text matches exactly.
 *
 * @remarks
 * Used to tell a timed-out write that landed from one that did not. Exact
 * matching is the point: a near-match is a different block, and reporting it as
 * the same one would talk a caller out of a write it still needs to make.
 *
 * @internal
 */
function countBlocksWithText(blocks: Block[], text: string): number {
  return blocks.reduce(
    (sum, block) =>
      sum + (block.title === text ? 1 : 0) + countBlocksWithText(block.children ?? [], text),
    0
  );
}

/**
 * Renders a raw property value as a display string.
 *
 * @remarks
 * DB property values may be scalars, entity refs (`{title}`), or arrays of
 * either, depending on the property's type and cardinality.
 *
 * @internal
 */
function formatPropertyValue(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (Array.isArray(value)) return value.map(formatPropertyValue).filter(Boolean).join(", ");
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    const label = record["title"] ?? record["block/title"] ?? record["name"] ?? record["ident"];
    return label === undefined ? JSON.stringify(value) : String(label);
  }
  return String(value);
}

/** Whether a property's schema was found and it is not recycled. @internal */
function isLive(schema: PropertyWriteSchema | undefined): boolean {
  return schema !== undefined && !schema.recycled;
}

/**
 * Looks a property up by title, case-insensitively.
 * @internal
 */
function lookupProperty(properties: Record<string, string>, key: string): string | undefined {
  if (properties[key] !== undefined) return properties[key];
  const lowered = key.toLowerCase();
  for (const [name, value] of Object.entries(properties)) {
    if (name.toLowerCase() === lowered) return value;
  }
  return undefined;
}

/**
 * Compares a property value against a filter, case-insensitively.
 * @internal
 */
function valuesMatch(actual: string | undefined, expected: string): boolean {
  if (actual === undefined) return false;
  return actual.toLowerCase() === expected.toLowerCase();
}
