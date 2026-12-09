/**
 * Core LogseqOperations class: pages, blocks, search and query for DB graphs.
 * @module
 */

import { LogseqClient, isRecycled } from "../logseq-client.js";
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
  DeletePageOptions,
  DeletePageResult,
  NestedPage,
  PurgedPage,
  PageKind,
  RenamedPage,
  FindBlocksOptions,
  FindBlocksResult,
  FoundBlock,
  RenderedPage,
  RenderedProperty,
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
  rewriteBlockRefs,
  rewritePageRefs,
  toNodeRefs,
} from "./refs.js";
import {
  ALIAS_PROPERTY_IDENT,
  BUILT_IN_PAGE_REF_PROPERTIES,
  REF_PROPERTY_IDENTS_QUERY,
  parsePropertyReferences,
  parseRefPropertyIdents,
  propertyReferencesQuery,
  type PropertyReference,
} from "./property-refs.js";
import {
  BLOCK_PROPERTY_MARKER,
  contentBlocks,
  describeChoices,
  describeProperties,
  describeValueRoots,
  formatProperty,
  formatRenderedPage,
  isPropertyValueBlock,
  propertiesByTitle,
  propertyLines,
  splitPropertyValueBlocks,
  valueBlockAsRoot,
} from "./render.js";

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

/** How {@link LogseqOperations.blocksToText} lays an outline out. */
export interface OutlineOptions {
  /** Append each block's uuid to its line as `((uuid))` */
  includeUuids?: boolean;
  /**
   * Rendered properties per block, printed under each block's line; the
   * `valueIds` of a `DescribedProperty` place the blocks written under each
   * value
   */
  properties?: { get(block: Block): readonly RenderedProperty[] | undefined };
  /** Content blocks under value blocks, keyed by the value block's id */
  valueChildren?: ReadonlyMap<number, readonly Block[]>;
}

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
 * Pull pattern describing a page entity that holds a title.
 *
 * @remarks
 * A pull rather than scalar columns because `:block/tags` is many-valued and
 * the optional attributes may be absent; pull leaves out a missing attribute
 * instead of dropping the row.
 *
 * @internal
 */
const PAGE_HOLDER_PULL = `[:block/uuid :block/title
                           :logseq.property/deleted-at
                           :logseq.property/built-in?
                           {:block/tags [:db/ident]}]`;

/**
 * `:block/name` of Logseq's built-in Recycle page, the hidden page every
 * recycled page and block is parented to (`logseq.outliner.recycle`).
 * @internal
 */
const RECYCLE_PAGE_NAME = "recycle";

/**
 * A page entity - ordinary page, journal, tag or property - holding a title.
 * @internal
 */
interface PageHolder {
  uuid: string;
  title: string;
  recycled: boolean;
  /** When it was moved to the recycle bin (epoch ms), if it was */
  deletedAt: number | undefined;
  /** Pages, tags and properties that ship with Logseq */
  builtIn: boolean;
  kind: PageKind;
}

/**
 * Converts an entity pulled with {@link PAGE_HOLDER_PULL}.
 *
 * @remarks
 * The kind follows Logseq's own `ldb/property?` and `ldb/class?`: membership
 * of the built-in Property or Tag class.
 *
 * @internal
 */
function toPageHolder(raw: Record<string, unknown>): PageHolder {
  const tags = Array.isArray(raw["tags"]) ? (raw["tags"] as Array<{ ident?: unknown }>) : [];
  const classes = new Set(tags.map((t) => String(t?.ident ?? "")));
  const kind: PageKind = classes.has(":logseq.class/Property")
    ? "property"
    : classes.has(":logseq.class/Tag")
      ? "tag"
      : classes.has(":logseq.class/Journal")
        ? "journal"
        : "page";

  return {
    uuid: String(raw["uuid"] ?? ""),
    title: String(raw["title"] ?? ""),
    recycled: isRecycled(raw),
    deletedAt:
      typeof raw[":logseq.property/deleted-at"] === "number"
        ? raw[":logseq.property/deleted-at"]
        : undefined,
    builtIn: raw[":logseq.property/built-in?"] === true,
    kind,
  };
}

/** Names a page holder for error messages, e.g. `tag "Book" (uuid …)`. @internal */
function describeHolder(holder: PageHolder): string {
  return `${holder.kind} "${holder.title}" (uuid ${holder.uuid})`;
}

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

  /**
   * Uuids of pages resolved from `[[Title]]` refs, keyed by the lowercased ref
   * text (for a namespace page, the full path such as "projects/alpha").
   */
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
   *
   * Cached `[[Title]]` lookups that resolve to the entity are dropped, as
   * {@link renamePage} and {@link purgePage} do: the old title no longer names
   * it, so a later `[[Old Title]]` has to be looked up afresh rather than link
   * to the renamed entity.
   */
  async renameEntity(uuid: string, newTitle: string): Promise<void> {
    const result = await this.client.renamePage(assertUuid(uuid), newTitle);
    this.forgetCachedRefPages([uuid]);
    this.refPageCache.delete(newTitle.toLowerCase());
    this.invalidatePropertyCache();
    this.throwOnError(result, `Rename ${uuid} to "${newTitle}"`);
  }

  /**
   * Deletes a page, tag or property addressed by uuid (`deletePage`).
   *
   * @remarks
   * A page goes to the recycle bin; a tag or property is hard-retracted,
   * with every reference to it (verified on 2.0.4; see
   * doc/logseq-api-notes.md). The property lookup cache is dropped, so a
   * deleted property's title stops resolving to it, and so is every cached
   * `[[Title]]` lookup that resolves to the entity: a hard-retracted uuid
   * would otherwise be written into later references as a dangling
   * `[[uuid]]`.
   */
  async deleteEntity(uuid: string): Promise<void> {
    const result = await this.client.deletePage(assertUuid(uuid));
    this.forgetCachedRefPages([uuid]);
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
   * Retrieves a page as plain text: its tags and properties, then its blocks.
   *
   * @param pageName - Page title or uuid
   * @param options.includeUuids - Append each block's uuid to its line as `((uuid))`
   * @returns The rendered page, or null if the page doesn't exist
   *
   * @remarks
   * A page with tags or properties gets a `Properties:` section ahead of a
   * `Blocks:` outline (see {@link renderPage}); a page with neither renders
   * as the outline alone.
   *
   * @example
   * ```typescript
   * await ops.getPageContent("Weekly Sync");
   * // Properties:
   * //   Tags: [[Meeting]]
   * //   Code repository: https://github.com/acme/app
   * //
   * // Blocks:
   * // - Agenda
   * //   · Attendee: [[Alice]], [[Bob]]
   * //   - Nested block
   * ```
   */
  async getPageContent(
    pageName: string,
    options?: { includeUuids?: boolean }
  ): Promise<string | null> {
    const pageData = await this.getPage(pageName);
    return pageData ? formatRenderedPage(await this.renderPage(pageData, options)) : null;
  }

  /**
   * Renders a page's tags and properties, and its blocks.
   *
   * @param pageData - Page and block tree from {@link getPage}
   * @param options.includeUuids - Append each block's uuid to its line as `((uuid))`
   * @returns The page's properties (values as display strings, links as
   *   `[[Title]]`) and its block outline as {@link renderBlocks} renders it
   *
   * @remarks
   * Text, url and number property values are stored as value blocks on the
   * page, and the block tree Logseq returns includes them. They are taken out
   * of the outline and shown as the properties they are; on a property's
   * page, its closed-value choices come last, as `Choices`. Page and blocks
   * are described together, so the whole page costs one round of lookups.
   *
   * A text value can have child blocks of its own. A block's go under the
   * value's `·` line; a page property's have no block line to sit under, so
   * the outline opens with that property's `·` line and its blocks.
   */
  async renderPage(
    pageData: PageData,
    options?: { includeUuids?: boolean }
  ): Promise<RenderedPage> {
    const split = splitPropertyValueBlocks(pageData.blocks);
    const described = await describeProperties(
      (query) => this.query(query),
      [pageData.page, ...contentBlocks(split)],
      split.values,
      split.valueChildren
    );
    const ownProperties = described.get(pageData.page) ?? [];
    const choices = describeChoices(split.values);
    const pageProperties = [...ownProperties, ...(choices ? [choices] : [])];
    const textOptions = { ...options, properties: described, valueChildren: split.valueChildren };
    const outline = [
      ...this.propertyLinesToText(ownProperties, 0, textOptions, { withChildrenOnly: true }),
      this.blocksToText(split.content, 0, textOptions),
    ]
      .filter(Boolean)
      .join("\n");

    // One lookup names every reference, in the outline and the page's values.
    const refs = await this.lookupRefTitles(
      collectRefUuids([outline, ...pageProperties.flatMap((p) => p.values)].join("\n"))
    );

    return {
      properties: pageProperties.map(({ title, ident, values }) => ({
        title,
        ident,
        values: values.map((value) => replaceRefUuids(value, refs.titles, refs.blocks)),
      })),
      content: replaceRefUuids(outline, refs.titles, refs.blocks),
    };
  }

  /**
   * Renders a block tree as an indented bullet list, with page references shown
   * by title and each block's properties under its line.
   *
   * @param options.includeUuids - Append each block's uuid to its line as
   *   `((uuid))`, so a caller can target follow-up edits without a query
   *
   * @remarks
   * Prefer this to {@link blocksToText}. A DB graph stores references as
   * `[[uuid]]`, which is what the raw block text contains; rendering that
   * verbatim gives output nobody can read or verify against the Logseq UI.
   *
   * A block's properties follow its line as `· Title: value`, indented like
   * its children but never bulleted, so they cannot be mistaken for child
   * blocks. Property value blocks under the roots are rendered as those
   * values, not as blocks; child blocks written under a value are listed
   * under its `·` line.
   *
   * The roots themselves are always rendered: they are what the caller asked
   * for. A root that is a value block (`get_block` on a value's uuid, which
   * `find_blocks` and `search_logseq` return) prints as a block - its text,
   * uuid and the blocks written under it - after a line naming its property,
   * e.g. `Value of the "Location" property:`.
   */
  async renderBlocks(blocks: Block[], options?: { includeUuids?: boolean }): Promise<string> {
    const runQuery = (query: string) => this.query(query);
    const intros = await describeValueRoots(runQuery, blocks);
    const roots = blocks.map((block) => (intros.has(block.id) ? valueBlockAsRoot(block) : block));
    const split = splitPropertyValueBlocks(roots);
    const described = await describeProperties(
      runQuery,
      contentBlocks(split),
      split.values,
      split.valueChildren
    );
    const textOptions = { ...options, properties: described, valueChildren: split.valueChildren };
    const text = split.content
      .map((root) => {
        const outline = this.blocksToText([root], 0, textOptions);
        const intro = intros.get(root.id);
        return intro === undefined ? outline : [intro, outline].filter(Boolean).join("\n");
      })
      .filter(Boolean)
      .join("\n");
    return this.resolveRefTitles(text);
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
    const refs = await this.lookupRefTitles(uuids);
    return replaceRefUuids(text, refs.titles, refs.blocks);
  }

  /**
   * Resolves the targets of `[[uuid]]` references in one query.
   *
   * @returns Page titles keyed by uuid, and the uuids that name blocks;
   *   unresolvable uuids are in neither, and a failed lookup yields empty
   *   results rather than throwing
   *
   * @remarks
   * A DB graph writes a block reference as `[[<block uuid>]]` too (see
   * {@link toNodeRefs}), so the uuids are split by kind: an entity with a
   * `:block/name` is a page (tags and properties included), anything else a
   * block. A row without the name column counts as a page.
   *
   * @internal
   */
  protected async lookupRefTitles(
    uuids: string[]
  ): Promise<{ titles: Map<string, string>; blocks: Set<string> }> {
    const titles = new Map<string, string>();
    const blocks = new Set<string>();
    if (uuids.length === 0) return { titles, blocks };

    const literals = [...new Set(uuids)].map((uuid) => `#uuid "${assertUuid(uuid)}"`).join(" ");

    try {
      const rows = await this.query(`
        [:find ?uuid ?title ?name
         :where
         [?e :block/uuid ?uuid]
         [(contains? #{${literals}} ?uuid)]
         [(get-else $ ?e :block/title "") ?title]
         [(get-else $ ?e :block/name "") ?name]]
      `);

      for (const row of rows) {
        const uuid = String(row[0]);
        if (row[2] === "") blocks.add(uuid);
        else if (row[1]) titles.set(uuid, String(row[1]));
      }
    } catch {
      // Raw uuids beat no text at all.
    }
    return { titles, blocks };
  }

  /**
   * Renders a block tree as an indented bullet list.
   *
   * @param options.includeUuids - Append each block's uuid to its line
   * @param options.properties - Rendered properties per block, printed under
   *   each block's line
   * @param options.valueChildren - Content blocks under value blocks, from
   *   `splitPropertyValueBlocks`; each is printed under the property line that
   *   shows its value
   *
   * @remarks
   * Leaves `[[uuid]]` references as stored, and shows only the properties it
   * is handed. {@link renderBlocks} is the display-facing version. Property
   * value blocks are skipped either way: they are values, not content. Split
   * them out first and pass `valueChildren`, or blocks written under a value
   * are skipped with it.
   */
  blocksToText(blocks: Block[], indent = 0, options?: OutlineOptions): string {
    const lines: string[] = [];
    const prefix = "  ".repeat(indent);

    for (const block of blocks) {
      if (isPropertyValueBlock(block)) continue;

      const properties = options?.properties?.get(block) ?? [];
      if (block.title || properties.length > 0) {
        const suffix = options?.includeUuids && block.uuid ? ` ((${block.uuid}))` : "";
        lines.push(`${prefix}-${block.title ? ` ${block.title}` : ""}${suffix}`);
        lines.push(...this.propertyLinesToText(properties, indent + 1, options));
      }
      if (block.children && block.children.length > 0) {
        const nested = this.blocksToText(block.children, indent + 1, options);
        if (nested) lines.push(nested);
      }
    }

    return lines.join("\n");
  }

  /**
   * Renders properties as `· Title: value` outline lines, each followed by the
   * child blocks of the values it shows.
   *
   * @param indent - Outline level of the `·` lines; child blocks go one deeper
   * @param filter.withChildrenOnly - Only the lines that have child blocks
   *
   * @internal
   */
  protected propertyLinesToText(
    properties: readonly RenderedProperty[],
    indent: number,
    options: OutlineOptions | undefined,
    filter?: { withChildrenOnly?: boolean }
  ): string[] {
    const prefix = "  ".repeat(indent);
    const lines: string[] = [];
    for (const property of properties) {
      for (const line of propertyLines(property, options?.valueChildren ?? new Map())) {
        if (filter?.withChildrenOnly && line.children.length === 0) continue;
        lines.push(
          `${prefix}${BLOCK_PROPERTY_MARKER} ${formatProperty(line.property, `${prefix}  `)}`
        );
        const nested = this.blocksToText(line.children, indent + 1, options);
        if (nested) lines.push(nested);
      }
    }
    return lines;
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

          const rendered = await this.renderPage(pageData);
          const properties = propertiesByTitle(rendered.properties);

          return {
            name,
            exists: true,
            content: rendered.content,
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
   * Reads a page's tags and properties the way the read tools show them.
   *
   * @returns Values keyed by property title, Logseq's bookkeeping left out,
   *   links as `[[Title]]` (a block as `text ((uuid))`); empty if the page
   *   cannot be read
   *
   * @remarks
   * `getPageProperties` keys its answer by ident (`:user.property/team-x`),
   * includes bookkeeping such as `created-by-ref`, and flattens every value
   * to a title, which is what `update_page_properties` used to echo. This
   * goes through {@link describeProperties}, as `get_page` does: the page
   * entity, then at most three lookups (property titles, value entities,
   * references in the values).
   *
   * @internal
   */
  protected async describePageProperties(pageUuid: string): Promise<Record<string, string>> {
    const result = await this.client.getPage(pageUuid);
    if (!result.success || !result.data) return {};
    const page = result.data;

    const described = await describeProperties((query) => this.query(query), [page]);
    const properties = described.get(page) ?? [];
    const refs = await this.lookupRefTitles(
      collectRefUuids(properties.flatMap((property) => property.values).join("\n"))
    );
    return propertiesByTitle(
      properties.map((property) => ({
        ...property,
        values: property.values.map((value) => replaceRefUuids(value, refs.titles, refs.blocks)),
      }))
    );
  }

  /**
   * Reads a page's property values as `getPageProperties` gives them: keyed
   * by ident string, values flattened to their titles.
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
   * Resolves `[[Title]]` references in a single block's text to `[[uuid]]`,
   * and writes `((uuid))` block references as `[[uuid]]`.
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
   * @param pageName - Title or uuid of a live page, journal or tag
   * @param options.force - For a tag: delete it even though nodes carry it
   * @returns What the delete did, read back from the graph
   * @throws {LogseqNotFoundError} If nothing live has the title or uuid
   * @throws {LogseqValidationError} If the page is built in, already in the
   *   recycle bin, a property, a tag that nodes still carry (without `force`),
   *   or several live entities share the title
   * @throws {LogseqApiError} If Logseq reports success but the page is still
   *   live
   *
   * @remarks
   * Logseq moves the page to the recycle bin rather than erasing it. It stops
   * appearing in queries and search, and can be restored from the Logseq UI or
   * with {@link restorePage}. Its title stays reserved while it is in the bin;
   * {@link purgePage} erases it for good.
   *
   * Tags and properties are not recycled: Logseq hard-retracts them, with
   * every reference to them (verified on 2.0.4). A property is refused here,
   * since `deletePage` would skip what `delete_property` checks (values held
   * for it, tags listing it). A tag is refused while any node carries it,
   * recycled ones included, unless `force` is set: every one of them would
   * lose the tag for good.
   *
   * The page is read back by uuid afterwards. `deletePage` answers success
   * whatever happened: its API handler swallows errors, and the page op
   * declines quietly for built-ins, today's journal (it only clears the
   * blocks), and a page still parented to the hidden Recycle page - which an
   * older `restore_page` left behind, and where a delete did nothing at all
   * (seen on Logseq 2.0.4).
   */
  async deletePage(pageName: string, options: DeletePageOptions = {}): Promise<DeletePageResult> {
    await this.ensureDbGraph();

    const target = await this.findLiveTarget(pageName, "delete");
    if (target.builtIn) {
      throw new LogseqValidationError(
        `Cannot delete ${describeHolder(target)}: it is built into Logseq.`,
        "pageName"
      );
    }
    if (target.kind === "property") {
      throw new LogseqValidationError(
        `Cannot delete ${describeHolder(target)} here: use delete_property, which refuses ` +
          `while nodes hold values for it (unless forced) and detaches it from its tags first.`,
        "pageName"
      );
    }

    let untaggedNodes: number | undefined;
    if (target.kind === "tag") {
      const tagged = await this.findTaggedNodes(target.uuid);
      if (tagged.length > 0 && options.force !== true) {
        const shown = tagged.slice(0, 5).map((node) => `"${truncate(node, 40)}"`);
        const more =
          tagged.length > shown.length ? ` and ${tagged.length - shown.length} more` : "";
        throw new LogseqValidationError(
          `Cannot delete ${describeHolder(target)}: ${tagged.length} node(s) still carry it ` +
            `(e.g. ${shown.join(", ")}${more}); nodes in the recycle bin count too. Logseq ` +
            `erases a deleted tag rather than recycling it, so every one of them would lose ` +
            `the tag for good. Take it off them with remove_tags, or pass force: true.`,
          "force"
        );
      }
      untaggedNodes = tagged.length;
    }

    const result = await this.client.deletePage(target.uuid);
    // Whatever the answer, its title must stop resolving to it.
    this.forgetCachedRefPages([target.uuid]);
    this.throwOnError(result, `Delete ${target.kind} "${target.title}"`);

    const summary = {
      name: target.title,
      uuid: target.uuid,
      kind: target.kind,
      ...(untaggedNodes ? { untaggedNodes } : {}),
    };
    const after = await this.findPageByUuid(target.uuid);
    if (!after) return { ...summary, outcome: "erased" };
    if (after.recycled) return { ...summary, outcome: "recycled" };

    const state = await this.recycleState(target.uuid);
    const reason = state?.underRecycle
      ? ` It is still parented to Logseq's hidden Recycle page, left there by an earlier ` +
        `restore; run restore_page on it (uuid ${target.uuid}) to put it back properly, ` +
        `then delete it again.`
      : target.kind === "journal"
        ? ` Logseq does not delete today's journal page; it only clears its blocks.`
        : "";
    throw new LogseqApiError(
      `Delete of ${describeHolder(target)} reported success, but the page is still live ` +
        `and not in the recycle bin - Logseq did not delete it.${reason}`,
      "logseq.Editor.deletePage"
    );
  }

  /**
   * Reads where a page stands relative to the recycle bin.
   *
   * @returns Its title, `deleted-at` stamp, and whether it is parented to
   *   Logseq's hidden Recycle page; null if no entity has the uuid
   *
   * @remarks
   * Logseq parks a recycled page under the built-in Recycle page as well as
   * stamping it. A page that is under Recycle without the stamp is half
   * restored: it looks live, but Logseq treats it as hidden.
   *
   * @internal
   */
  private async recycleState(
    uuid: string
  ): Promise<{ title: string; deletedAt: number | undefined; underRecycle: boolean } | null> {
    const rows = await this.query(`
      [:find (pull ?p [:block/title :logseq.property/deleted-at
                       {:block/parent [:block/name :logseq.property/built-in?]}])
       :where
       [?p :block/uuid #uuid "${assertUuid(uuid)}"]]
    `);
    const raw = rows[0]?.[0] as Record<string, unknown> | undefined;
    if (!raw) return null;
    const parent = raw["parent"] as Record<string, unknown> | undefined;
    const deletedAt = raw[":logseq.property/deleted-at"];
    return {
      title: String(raw["title"] ?? ""),
      deletedAt: typeof deletedAt === "number" ? deletedAt : undefined,
      underRecycle:
        parent?.["name"] === RECYCLE_PAGE_NAME && parent[":logseq.property/built-in?"] === true,
    };
  }

  /**
   * Names every node that carries a tag directly, recycled ones included.
   *
   * @returns The nodes' titles (a block with no title by its uuid)
   *
   * @remarks
   * Recycled nodes count: deleting the tag erases their tagging too, so a
   * block restored later would come back without it.
   *
   * @internal
   */
  private async findTaggedNodes(tagUuid: string): Promise<string[]> {
    const rows = await this.query(`
      [:find ?n ?uuid ?title
       :where
       [?t :block/uuid #uuid "${assertUuid(tagUuid)}"]
       [?n :block/tags ?t]
       [?n :block/uuid ?uuid]
       [(get-else $ ?n :block/title "") ?title]]
    `);
    return rows.map(([, uuid, title]) => String(title || uuid));
  }

  /**
   * Finds every page entity holding a title, live or recycled.
   *
   * @remarks
   * Ordinary lookups stop at the first match, which hides the cases this
   * exists for: a live page and a recycled page sharing one title, and
   * entities of different kinds sharing one (tags and properties are page
   * entities with a `:block/name`, and Logseq only keeps titles unique within
   * a kind, e.g. a page "Book" next to a tag "Book").
   *
   * @internal
   */
  private async findPagesByName(name: string): Promise<PageHolder[]> {
    const rows = await this.query(`
      [:find (pull ?p ${PAGE_HOLDER_PULL})
       :where
       [?p :block/name "${escapeQueryString(name.toLowerCase())}"]]
    `);
    return rows.map((row) => toPageHolder(row[0] as Record<string, unknown>));
  }

  /**
   * Finds the page entity (page, journal, tag or property) with this uuid.
   *
   * @returns The entity, or null if the uuid is unknown or names a block
   * @internal
   */
  private async findPageByUuid(uuid: string): Promise<PageHolder | null> {
    const rows = await this.query(`
      [:find (pull ?p ${PAGE_HOLDER_PULL})
       :where
       [?p :block/uuid #uuid "${assertUuid(uuid)}"]
       [?p :block/name _]]
    `);
    const raw = rows[0]?.[0];
    return raw ? toPageHolder(raw as Record<string, unknown>) : null;
  }

  /**
   * Resolves the subject of a rename or delete to exactly one live page
   * entity.
   *
   * @param name - Title or uuid, as the caller passed it
   * @param action - What is about to happen to it, for the messages
   * @throws {LogseqNotFoundError} If nothing live matches
   * @throws {LogseqValidationError} If the uuid names a recycled entity, or
   *   several live entities share the title
   * @internal
   */
  private async findLiveTarget(name: string, action: "rename" | "delete"): Promise<PageHolder> {
    const field = action === "rename" ? "oldName" : "pageName";
    if (isUuid(name)) {
      const holder = await this.findPageByUuid(name);
      if (!holder) {
        throw new LogseqNotFoundError("page", name);
      }
      if (holder.recycled) {
        throw new LogseqValidationError(
          `Cannot ${action} ${describeHolder(holder)}: it is in the recycle bin. ` +
            (action === "rename"
              ? `Restore it first.`
              : `Restore it with restore_page, or erase it for good with purge_page.`),
          field
        );
      }
      return holder;
    }

    const live = (await this.findPagesByName(name)).filter((h) => !h.recycled);
    const [only, ...others] = live;
    if (!only) {
      throw new LogseqNotFoundError("page", name);
    }
    if (others.length > 0) {
      throw new LogseqValidationError(
        `Cannot ${action} "${name}": ${live.length} entities share this title - ` +
          `${live.map(describeHolder).join(", ")}. Pass the uuid of the one to ` +
          `${action} as ${field}.`,
        field
      );
    }
    return only;
  }

  /**
   * Renames a page, tag or property, keeping its uuid, ident, blocks, values
   * and incoming references.
   *
   * @param oldName - Current title, or the uuid of the page, tag or property
   * @param newName - New title
   * @returns The renamed entity, with its kind and previous title
   * @throws {LogseqNotFoundError} If nothing live has the old title or uuid
   * @throws {LogseqValidationError} If the old title is ambiguous, the entity
   *   is built-in or recycled, or the new title is held by a live or recycled
   *   page, tag or property
   *
   * @remarks
   * Logseq 2.x's `renamePage` takes the page **uuid** (`page-handler/rename!`
   * throws "Invalid page uuid" for a title), so the title is resolved here.
   * Tags and properties are page entities with a `:block/name`, so they are
   * found and renamed the same way. Titles are only unique within a kind, so a
   * title shared by a page and a tag is refused as ambiguous rather than
   * guessed at; the caller passes the uuid instead.
   *
   * Built-ins are refused: Logseq does not guard their titles on rename, yet
   * recognises some of them by title (e.g. the Library page).
   *
   * The new title is checked against live *and* recycled holders of any kind.
   * Logseq itself allows a tag to share a page's title, but this library
   * looks titles up case-insensitively and regardless of kind, so a shared
   * title would make later lookups ambiguous. The rename is verified by
   * reading the entity back rather than trusting the success response.
   */
  async renamePage(oldName: string, newName: string): Promise<RenamedPage> {
    await this.ensureDbGraph();

    const target = await this.findLiveTarget(oldName, "rename");
    if (target.builtIn) {
      throw new LogseqValidationError(
        `Cannot rename ${describeHolder(target)}: it is built into Logseq, which relies ` +
          `on the titles of some built-ins.`,
        "oldName"
      );
    }

    // A same-title rename (case change only) targets the entity that already
    // holds the name, so the clash check would reject its own subject.
    if (target.title.toLowerCase() !== newName.toLowerCase()) {
      const clashes = await this.findPagesByName(newName);
      const liveClash = clashes.find((c) => !c.recycled);
      if (liveClash) {
        throw new LogseqValidationError(
          `Cannot rename "${target.title}" to "${newName}": a ${liveClash.kind} with that ` +
            `title already exists (uuid ${liveClash.uuid}).`,
          "newName"
        );
      }
      const recycledClash = clashes[0];
      if (recycledClash) {
        throw new LogseqValidationError(
          `Cannot rename "${target.title}" to "${newName}": a ${recycledClash.kind} with ` +
            `that title is in the recycle bin, and Logseq will not reuse the title while ` +
            `it is there. Restore it, rename it, or purge it from the bin first.`,
          "newName"
        );
      }
    }

    const result = await this.client.renamePage(target.uuid, newName);

    // Cached title lookups go stale whether or not the call reported success
    // (a timed-out rename can still land): the old title would keep resolving
    // to this entity, and a renamed property would keep its old title. They
    // are dropped by uuid, as renameEntity does: the cache is keyed by the ref
    // text written, which for a namespace page is its path, not its title.
    this.forgetCachedRefPages([target.uuid]);
    this.refPageCache.delete(newName.toLowerCase());
    this.invalidatePropertyCache();

    this.throwOnError(result, `Rename ${target.kind} "${target.title}" to "${newName}"`);

    // Logseq can report success for a rename it quietly dropped, so the only
    // trustworthy answer is the entity itself.
    const after = await this.client.getPage(target.uuid);
    this.throwOnError(after, `Read back renamed ${target.kind} "${newName}"`);
    if (!after.data || after.data.title !== newName) {
      throw new LogseqApiError(
        `Rename of ${target.kind} "${target.title}" reported success, but it still reads ` +
          `"${after.data?.title ?? "(missing)"}" - the rename did not take.`,
        "logseq.Editor.renamePage"
      );
    }
    return { ...after.data, kind: target.kind, previousTitle: target.title };
  }

  /**
   * Lists pages sitting in Logseq's recycle bin, most recently deleted first.
   *
   * @remarks
   * `deletePage` stamps `:logseq.property/deleted-at` rather than erasing, and
   * a recycled page blocks its title from reuse. {@link restorePage} brings one
   * back; {@link purgePage} erases one for good.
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
   * @throws {LogseqApiError} If the page reads back as still in the bin
   *
   * @remarks
   * Uses Logseq's own restore (`logseq.Editor.restorePage`), which also moves
   * the page out from under the hidden Recycle page it was parked on.
   * Removing the `deleted-at` stamp by hand, as this did before, left the page
   * there: it looked restored, but a later delete did nothing and a purge
   * refused it (Logseq 2.0.4). A page in that half-restored state is accepted
   * here too, so restoring it again repairs it.
   *
   * Both halves are read back afterwards: Logseq reports success for writes
   * it quietly discards, and a "restored" page still in the bin would be worse
   * than an error.
   */
  async restorePage(pageName: string): Promise<{ name: string; uuid: string }> {
    await this.ensureDbGraph();

    let uuid: string;
    if (isUuid(pageName)) {
      uuid = pageName;
    } else {
      const holders = await this.findPagesByName(pageName);
      const recycled = holders.find((h) => h.recycled);
      let found = recycled?.uuid;
      for (const holder of recycled ? [] : holders) {
        if ((await this.recycleState(holder.uuid))?.underRecycle) {
          found = holder.uuid;
          break;
        }
      }
      if (!found) {
        throw new LogseqNotFoundError("page", `${pageName} (in the recycle bin)`);
      }
      uuid = found;
    }

    const state = await this.recycleState(uuid);
    if (!state) {
      throw new LogseqNotFoundError("page", pageName);
    }
    const title = state.title;
    if (state.deletedAt === undefined && !state.underRecycle) {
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

    const result = await this.client.restorePage(uuid);
    // A restored page takes its title back from whatever was cached for it.
    this.refPageCache.delete(title.toLowerCase());
    this.throwOnError(result, `Restore page "${title}"`);

    const after = await this.recycleState(uuid);
    if (!after || after.deletedAt !== undefined || after.underRecycle) {
      throw new LogseqApiError(
        `Restore of "${title}" reported success, but the page is still in the recycle ` +
          `bin` +
          (after && after.deletedAt === undefined
            ? ` - it is still parented to Logseq's hidden Recycle page.`
            : ` - Logseq did not restore it.`),
        "logseq.Editor.restorePage"
      );
    }

    return { name: title, uuid };
  }

  /**
   * Resolves the subject of a purge to exactly one page entity in the
   * recycle bin.
   *
   * @throws {LogseqNotFoundError} If nothing, live or recycled, matches
   * @throws {LogseqValidationError} If the match is not in the recycle bin,
   *   or several recycled entities share the title
   *
   * @remarks
   * A page refused for not being in the bin may still sit under a recycled
   * page. Logseq then treats it as deleted (`ldb/hidden?` walks the parent
   * chain) and refuses to delete it on its own, so "delete it first" would
   * lead nowhere; the refusal names the recycled ancestor instead.
   *
   * @internal
   */
  private async findPurgeTarget(pageName: string): Promise<PageHolder> {
    const notInBin = async (holder: PageHolder): Promise<LogseqValidationError> => {
      const ancestor = await this.findRecycledAncestor(holder.uuid);
      if (ancestor) {
        return new LogseqValidationError(
          `Cannot purge ${describeHolder(holder)}: it is not in the recycle bin itself, ` +
            `but it is nested under ${describeHolder(ancestor)}, which is. Logseq counts ` +
            `it as deleted along with "${ancestor.title}" and will not delete it on its ` +
            `own. Purge "${ancestor.title}" (uuid ${ancestor.uuid}) with ` +
            `includeNestedPages: true to erase both, or restore "${ancestor.title}" to ` +
            `keep it.`,
          "pageName"
        );
      }
      return new LogseqValidationError(
        `Cannot purge ${describeHolder(holder)}: it is not in the recycle bin. Purging ` +
          `only erases what has already been deleted - delete it first if you mean to ` +
          `erase it.`,
        "pageName"
      );
    };

    if (isUuid(pageName)) {
      const holder = await this.findPageByUuid(pageName);
      if (!holder) {
        throw new LogseqNotFoundError("page", pageName);
      }
      if (!holder.recycled) {
        throw await notInBin(holder);
      }
      return holder;
    }

    const holders = await this.findPagesByName(pageName);
    const recycled = holders.filter((h) => h.recycled);
    const [only, ...others] = recycled;
    if (!only) {
      const live = holders[0];
      if (live) {
        throw await notInBin(live);
      }
      throw new LogseqNotFoundError("page", `${pageName} (in the recycle bin)`);
    }
    if (others.length > 0) {
      throw new LogseqValidationError(
        `Cannot purge "${pageName}": ${recycled.length} entities in the recycle bin share ` +
          `this title - ${recycled.map(describeHolder).join(", ")}. Pass the uuid of the ` +
          `one to erase as pageName.`,
        "pageName"
      );
    }
    return only;
  }

  /**
   * Finds the closest page above this one, through `:block/parent`, that is
   * in the recycle bin.
   *
   * @returns The recycled ancestor, or null if none of its ancestors is
   *   recycled
   *
   * @remarks
   * Mirrors Logseq's `some-parent` walk in `ldb/recycled?`, closest parent
   * first, stopping at a parent that is not a page or at a cycle. Costs one
   * query per level walked. Only the refusal path calls it.
   *
   * @internal
   */
  private async findRecycledAncestor(uuid: string): Promise<PageHolder | null> {
    const seen = new Set([uuid]);
    let current = uuid;

    for (;;) {
      const rows = await this.query(`
        [:find (pull ?p ${PAGE_HOLDER_PULL})
         :where
         [?c :block/uuid #uuid "${assertUuid(current)}"]
         [?c :block/parent ?p]
         [?p :block/name _]]
      `);
      const raw = rows[0]?.[0];
      if (!raw) return null;

      const parent = toPageHolder(raw as Record<string, unknown>);
      if (parent.recycled) return parent;
      // A parent cycle would otherwise loop forever.
      if (seen.has(parent.uuid)) return null;
      seen.add(parent.uuid);
      current = parent.uuid;
    }
  }

  /**
   * Finds every page nested under a page through `:block/parent`, at any
   * depth.
   *
   * @returns The nested pages, breadth-first; empty when there are none
   *
   * @remarks
   * Namespace pages ("Projects/Alpha" is split into "Alpha" with "Projects" as
   * its `:block/parent`) and pages outlined in the Library nest this way.
   * Deleting a page stamps `deleted-at` on that page alone, so the pages under
   * it look live to every lookup here, yet Logseq's permanent delete
   * (`page-tree-ids`) erases them with it. Costs one query per level of
   * nesting; a page with nothing under it costs one.
   *
   * @internal
   */
  private async findNestedPages(uuid: string): Promise<PageHolder[]> {
    const nested: PageHolder[] = [];
    const seen = new Set([uuid]);
    let level = [uuid];

    while (level.length > 0) {
      const parents = level.map((u) => `[?p :block/uuid #uuid "${assertUuid(u)}"]`);
      const rows = await this.query(`
        [:find (pull ?c ${PAGE_HOLDER_PULL})
         :where
         ${parents.length === 1 ? parents[0] : `(or ${parents.join(" ")})`}
         [?c :block/parent ?p]
         [?c :block/name _]]
      `);

      level = [];
      for (const row of rows) {
        const child = toPageHolder(row[0] as Record<string, unknown>);
        // A parent cycle would otherwise loop forever.
        if (seen.has(child.uuid)) continue;
        seen.add(child.uuid);
        nested.push(child);
        level.push(child.uuid);
      }
    }

    return nested;
  }

  /**
   * Reports whether any entity still carries this uuid.
   * @internal
   */
  private async entityExists(uuid: string): Promise<boolean> {
    const rows = await this.query(`
      [:find ?e
       :where
       [?e :block/uuid #uuid "${assertUuid(uuid)}"]]
    `);
    return rows.length > 0;
  }

  /**
   * Reports whether a timed-out purge landed, for post-failure read-backs.
   *
   * @remarks
   * A page still present is re-checked once after {@link readBackGraceMs};
   * see {@link describeBlockOnPage} for why an early look is never reported
   * as proof that the write failed.
   *
   * @internal
   */
  private async describePurge(uuid: string): Promise<string> {
    let exists = await this.entityExists(uuid);
    if (exists && this.readBackGraceMs > 0) {
      await sleep(this.readBackGraceMs);
      exists = await this.entityExists(uuid);
    }
    return exists
      ? `It is still in the recycle bin for now, but the timed-out purge may still be ` +
          `queued inside Logseq and can commit minutes later. Check the recycle bin ` +
          `before retrying.`
      : `It is gone from the graph, so the purge did land.`;
  }

  /**
   * Permanently erases a page or journal that sits in Logseq's recycle bin,
   * freeing its title for reuse.
   *
   * @param pageName - Title or uuid of the recycled page
   * @param options - `includeNestedPages` agrees to erase the pages nested
   *   under it as well
   * @returns What was erased
   * @throws {LogseqNotFoundError} If nothing has the title or uuid
   * @throws {LogseqValidationError} If the page is not in the recycle bin,
   *   several recycled entities share the title, or pages are nested under it
   *   and `includeNestedPages` is not set
   * @throws {LogseqApiError} If the page is still in the graph afterwards
   *
   * @remarks
   * A recycled page keeps its title reserved: `createPage` hands the recycled
   * page back instead of making a new one. Logseq only erases recycled pages
   * itself after 30 days. This uses the API's
   * `deleteRecycledPagePermanently`, the recycle bin's own Delete button, which
   * retracts the page, its blocks and any pages nested under it. It cannot be
   * undone, so only pages already in the bin are accepted: erasing a live
   * page takes an explicit {@link deletePage} first. Tags and properties never
   * reach the bin: Logseq erases them when they are deleted.
   *
   * Pages nested under the recycled one (namespace pages, Library outlines)
   * carry no `deleted-at` of their own, so they still look live here, yet the
   * purge erases them too. They are named and the purge refused unless the
   * caller opts in, and then they are reported back.
   *
   * The page is passed by uuid so that a live page sharing the title can never
   * be hit. Afterwards the uuid is looked up again, because Logseq reports
   * success for writes it quietly drops. The nested pages go in the same
   * transaction, so the page itself being gone shows they went too.
   */
  async purgePage(
    pageName: string,
    options: { includeNestedPages?: boolean } = {}
  ): Promise<PurgedPage> {
    await this.ensureDbGraph();

    const target = await this.findPurgeTarget(pageName);
    const nested = await this.findNestedPages(target.uuid);
    if (nested.length > 0 && options.includeNestedPages !== true) {
      throw new LogseqValidationError(
        `Cannot purge ${describeHolder(target)}: ${nested.length} page(s) are nested ` +
          `under it, and Logseq would erase them with it - ` +
          `${nested.map(describeHolder).join(", ")}. They are not in the recycle bin ` +
          `themselves, so they still show up as live pages. Restore it to keep them, or ` +
          `pass includeNestedPages: true to erase them as well.`,
        "includeNestedPages"
      );
    }

    const result = await this.client.deleteRecycledPagePermanently(target.uuid);

    // A purge that timed out can still land, and an erased page must not keep
    // resolving from the cache.
    this.forgetCachedRefPages([target, ...nested].map((page) => page.uuid));
    this.invalidatePropertyCache();

    const operation = `Purge ${target.kind} "${target.title}" (uuid ${target.uuid})`;
    if (!result.success) {
      throw await this.toVerifiedError(result, operation, () => this.describePurge(target.uuid));
    }

    if (await this.entityExists(target.uuid)) {
      throw new LogseqApiError(
        result.data
          ? `${operation} reported success, but it is still in the graph - Logseq did ` +
              `not erase it.`
          : `${operation} did nothing: Logseq did not find it in the recycle bin.`,
        "logseq.Editor.deleteRecycledPagePermanently"
      );
    }

    return {
      name: target.title,
      uuid: target.uuid,
      kind: target.kind,
      deletedAt: epochMsToIso(target.deletedAt),
      nestedPages: nested.map(({ title, uuid, kind }): NestedPage => ({ name: title, uuid, kind })),
    };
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
      properties: await this.describePageProperties(uuid),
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

    // Only pages (tags and properties included) have a :block/name. Every
    // ((uuid)) is written as [[uuid]] and gets a real edge, so without it the
    // referenced blocks would be listed as pages, by their text.
    const forwardRows = await this.query(`
      [:find ?linked-title
       :where
       [?p :block/uuid #uuid "${uuid}"]
       [?b :block/page ?p]
       [?b :block/refs ?linked]
       [?linked :block/name _]
       [?linked :block/title ?linked-title]
       ${LIVE_BLOCK_CLAUSE}
       [(not= ?linked-title "${escaped}")]]
    `);

    const forwardLinks = [...new Set(forwardRows.map((row) => String(row[0])))].sort();

    const rendered = await this.renderPage(pageData);

    return {
      page: {
        name: title,
        content: rendered.content,
        properties: propertiesByTitle(rendered.properties),
      },
      backlinks,
      forwardLinks,
    };
  }

  // ===========================================================================
  // Graph analysis
  // ===========================================================================

  /**
   * Loads the idents of the properties whose values link to pages.
   *
   * @returns User and plugin properties typed `node` or `date`, followed by
   *   {@link BUILT_IN_PAGE_REF_PROPERTIES}
   *
   * @remarks
   * Not cached: properties are created and retyped often enough that a stale
   * list would quietly misreport orphans, and the query is cheap.
   *
   * @internal
   */
  protected async loadPageRefPropertyIdents(): Promise<string[]> {
    const rows = await this.query(REF_PROPERTY_IDENTS_QUERY);
    return [...parseRefPropertyIdents(rows), ...BUILT_IN_PAGE_REF_PROPERTIES];
  }

  /**
   * Lists references to pages made through property values.
   *
   * @param idents - Properties to follow, from {@link loadPageRefPropertyIdents}
   * @param targetClauses - Where-clauses constraining the referenced page `?p`
   * @returns One entry per (referenced page, referencing page) pair, without
   *   self-references
   *
   * @internal
   */
  protected async findPropertyReferences(
    idents: readonly string[],
    targetClauses: string
  ): Promise<PropertyReference[]> {
    if (idents.length === 0) return [];
    const rows = await this.query(propertyReferencesQuery(idents, targetClauses));
    return parsePropertyReferences(rows);
  }

  /**
   * Summarizes the graph: page counts, tags, orphans, empty pages and tasks.
   *
   * @remarks
   * The orphan and empty-page counts follow property references as well as
   * text links (see {@link findOrphanPages}); the list of ref-typed properties
   * is loaded once and shared between the two.
   */
  async getGraphStats(): Promise<GraphStats> {
    await this.ensureDbGraph();

    const [pageRows, journalRows, tagRows, taskRows, refIdents] = await Promise.all([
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
      this.loadPageRefPropertyIdents(),
    ]);

    const pagesByTag: Record<string, number> = {};
    for (const row of tagRows) {
      pagesByTag[String(row[0])] = Number(row[1]);
    }

    const [orphans, missing] = await Promise.all([
      this.collectOrphanPages({ limit: Number.MAX_SAFE_INTEGER }, refIdents),
      this.collectMissingPages(1, refIdents),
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
   * A page counts as referenced by a text link from another page or by another
   * entity's property value (see {@link findOrphanPages}), except through an
   * alias: an alias page is meant to stay empty, its content lives on the page
   * it names.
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
    return this.collectMissingPages(minReferences, await this.loadPageRefPropertyIdents());
  }

  /**
   * {@link findMissingPages} with the ref-typed property idents already loaded.
   * @internal
   */
  private async collectMissingPages(
    minReferences: number,
    refIdents: readonly string[]
  ): Promise<FindMissingPagesResult> {
    const [rows, propertyRefs] = await Promise.all([
      this.query(`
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
    `),
      this.findPropertyReferences(
        refIdents.filter((ident) => ident !== ALIAS_PROPERTY_IDENT),
        `${USER_PAGE_CLAUSES}
       (not [?child :block/page ?p])`
      ),
    ]);

    const pageMap = new Map<string, Set<string>>();
    const addReference = (name: string, referencedBy: string): void => {
      const referrers = pageMap.get(name) ?? new Set<string>();
      referrers.add(referencedBy);
      pageMap.set(name, referrers);
    };
    for (const row of rows) addReference(String(row[0]), String(row[1]));
    for (const ref of propertyRefs) addReference(ref.targetTitle, ref.sourceTitle);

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
   * @remarks
   * A page is referenced when a block on another page links to it, or when
   * another page or block holds it as a property value: a user (or plugin)
   * property typed `node` or `date`, or one of the built-ins in
   * {@link BUILT_IN_PAGE_REF_PROPERTIES} such as an alias. So a team page that
   * people point at through a `memberOf` property is not an orphan, even though
   * no text links to it. A page referring to itself does not count.
   *
   * @example
   * ```typescript
   * const result = await ops.findOrphanPages({ tag: "Person" });
   * ```
   */
  async findOrphanPages(options: FindOrphanPagesOptions = {}): Promise<FindOrphanPagesResult> {
    await this.ensureDbGraph();
    return this.collectOrphanPages(options, await this.loadPageRefPropertyIdents());
  }

  /**
   * {@link findOrphanPages} with the ref-typed property idents already loaded.
   * @internal
   */
  private async collectOrphanPages(
    options: FindOrphanPagesOptions,
    refIdents: readonly string[]
  ): Promise<FindOrphanPagesResult> {
    const { tag, includeJournals = false, limit = 100 } = options;

    const [rows, propertyRefs] = await Promise.all([
      this.query(`
      [:find ?title ?uuid
       :where
       [?p :block/title ?title]
       [?p :block/uuid ?uuid]
       ${USER_PAGE_CLAUSES}
       (not-join [?p]
         [?b :block/refs ?p]
         [?b :block/page ?other]
         [(not= ?other ?p)])]
    `),
      this.findPropertyReferences(refIdents, USER_PAGE_CLAUSES),
    ]);

    const referencedByProperty = new Set(propertyRefs.map((ref) => ref.targetUuid));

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
      if (referencedByProperty.has(String(row[1]))) continue;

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
   * @remarks
   * `[[Title]]` references are resolved to uuids, and `((uuid))` block
   * references written as `[[uuid]]`, before the write (see
   * {@link resolvePageRefs}), so the insert records both kinds of edge.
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
   *
   * @remarks
   * `((uuid))` block references in the new text are written as `[[uuid]]`
   * (see {@link toNodeRefs}). Saved as `((uuid))`, a reference the block
   * already had lost its `:block/refs` edge: Logseq rebuilds a saved block's
   * refs from its `[[uuid]]`s and retracts the rest. `[[Title]]` and `#tag`
   * are left to Logseq's editor save, which resolves them by title.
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
      const result = await this.client.updateBlock(options.uuid, toNodeRefs(options.content));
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
   * calls record an edge for every `[[uuid]]`, a block's included, and parse
   * tags by title, so they get the resolved tree.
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
   * that does not exist yet, and `((uuid))` block references with `[[uuid]]`.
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
   * whole call - the sequential path still handles it correctly. Tags
   * (`#[[Title]]`) stay as written: Logseq resolves a tag by its title only
   * (see {@link collectPageRefTitles}).
   *
   * Block references are rewritten because Logseq links a block's text
   * references only from `[[uuid]]` (see {@link toNodeRefs}); every
   * single-block write path, and through them `append_to_today`,
   * `create_task` and template instantiation, gets the edge from its insert.
   *
   * @internal
   */
  protected async resolvePageRefs(input: BlockNode[]): Promise<BlockNode[]> {
    const nodes = rewriteBlockRefs(input);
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
   * Drops every cached `[[Title]]` lookup that resolves to one of these
   * pages.
   *
   * @remarks
   * Entries are matched by uuid, not by title: the cache is keyed by the ref
   * text the caller wrote, and that need not be the page's title. A namespace
   * page is written `[[Projects/Alpha]]` but titled "Alpha", so dropping the
   * "alpha" key would leave "projects/alpha" pointing at the erased uuid, and
   * the next `[[Projects/Alpha]]` would become a dangling `[[uuid]]`.
   *
   * @internal
   */
  private forgetCachedRefPages(uuids: string[]): void {
    const gone = new Set(uuids.map((uuid) => uuid.toLowerCase()));
    for (const [key, uuid] of this.refPageCache) {
      if (gone.has(uuid.toLowerCase())) this.refPageCache.delete(key);
    }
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
   * Sends one `moveBlock` call, with no validation and no read-back.
   *
   * @param uuid - Block to move; its children move with it
   * @param targetUuid - Anchor block, or a block or page with `children`
   * @param options.children - Move in as the anchor's first child instead of
   *   as its next sibling
   * @param describe - Says where the block is now; called only when a
   *   timed-out call leaves the outcome unknown
   *
   * @remarks
   * Logseq skips unknown uuids and moves it does not allow without reporting
   * an error. Call `moveBlock` instead, which checks both ends first and
   * confirms where the block landed.
   *
   * @internal
   */
  async moveBlockUnchecked(
    uuid: string,
    targetUuid: string,
    options: { children?: boolean },
    describe: () => Promise<string | undefined>
  ): Promise<void> {
    await this.ensureDbGraph();
    const result = await this.client.moveBlock(uuid, targetUuid, options);
    if (!result.success) {
      throw await this.toVerifiedError(result, `Move block "${uuid}"`, describe);
    }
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

    const refs = await this.lookupRefTitles(kept.flatMap((b) => collectRefUuids(b.content)));
    const blocks: FoundBlock[] = kept.map((b) => ({
      ...b,
      content: replaceRefUuids(b.content, refs.titles, refs.blocks),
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
