import type {
  ApiErrorDetails,
  LogseqClientConfig,
  Page,
  Block,
  PageData,
  SearchResult,
  QueryResult,
  ApiResponse,
} from "./types.js";
import { LogseqConnectionError } from "./errors.js";
import { RequestGate, normalizeRequestInterval } from "./request-gate.js";

/**
 * Re-wraps a failed response so it can be returned under a different data type.
 *
 * @remarks
 * On the failure path `data` is always absent, so only the error fields carry
 * over - this keeps that fact explicit instead of casting across payload types.
 *
 * @internal
 */
function asError<T>(result: { error?: string; errorDetails?: ApiErrorDetails }): ApiResponse<T> {
  const wrapped: ApiResponse<T> = { success: false };
  if (result.error !== undefined) wrapped.error = result.error;
  if (result.errorDetails !== undefined) wrapped.errorDetails = result.errorDetails;
  return wrapped;
}

/** Logseq wraps search hits in these markers to show where the match landed. */
const SEARCH_HIGHLIGHT_PATTERN = /\$pfts_2lqh>\$(.*?)\$<pfts_2lqh\$/g;

/** Verb prefixes that mark a `logseq.*` method as read-only. */
const READ_ONLY_PREFIX = /^(get|list|check)/;

/** Read-only methods whose names do not start with a {@link READ_ONLY_PREFIX} verb. */
const READ_ONLY_NAMES = new Set(["search", "datascriptQuery"]);

/**
 * Reports whether a `logseq.*` method only reads from the graph.
 *
 * @remarks
 * This drives retry safety, so it fails closed: anything unrecognized is
 * treated as a mutation. A new `getFoo` read is covered automatically, while a
 * new mutation only ever qualifies for retries that are safe regardless.
 *
 * @internal
 */
export function isReadOnlyMethod(method: string): boolean {
  const name = method.slice(method.lastIndexOf(".") + 1);
  return READ_ONLY_NAMES.has(name) || READ_ONLY_PREFIX.test(name);
}

/**
 * Reports whether a failed attempt is safe to repeat.
 *
 * @remarks
 * A `connection` failure means the request never reached Logseq, so replaying
 * it cannot double-apply anything. A `timeout` is different: Logseq may have
 * run the handler and lost the response on the way back, so repeating a
 * mutation could create a second block or page. Those are retried for reads
 * only. `api` failures are handler errors that would just fail again.
 *
 * @internal
 */
function isRetryable(details: ApiErrorDetails | undefined, method: string): boolean {
  if (details?.type === "connection") return true;
  if (details?.type === "timeout") return isReadOnlyMethod(method);
  return false;
}

/**
 * Warning appended to a timeout message when the call was a mutation.
 *
 * @remarks
 * Logseq cannot cancel a handler that is already running, so a write that times
 * out client-side may still land - in practice minutes later. Saying so in the
 * error itself is what stops a caller from "retrying a failed write" into a
 * duplicate.
 *
 * @internal
 */
function mutationCaveat(method: string): string {
  if (isReadOnlyMethod(method)) return "";
  return (
    ` Because this is a write, it may still be applied after this error - ` +
    `Logseq cannot cancel a handler already in flight. Verify the graph before ` +
    `retrying; a blind retry is how one write becomes two.`
  );
}

/**
 * Error details for a timed-out call, flagged indeterminate for mutations.
 * @internal
 */
function timeoutDetails(method: string, url: string): ApiErrorDetails {
  const details: ApiErrorDetails = { type: "timeout", method, url };
  if (!isReadOnlyMethod(method)) details.indeterminate = true;
  return details;
}

/** Resolves after `ms` milliseconds. @internal */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Strips Logseq's search highlight markers from a string.
 *
 * @param text - Raw text from a search result
 * @returns The text with `$pfts_2lqh>$...$<pfts_2lqh$` wrappers removed
 */
export function stripSearchHighlights(text: string): string {
  return text.replace(SEARCH_HIGHLIGHT_PATTERN, "$1");
}

/**
 * Raw block shape as returned by the HTTP API.
 * @internal
 */
interface RawBlock {
  id?: number;
  uuid?: string;
  title?: string;
  /** Deprecated mirror of `title`, still emitted for backward compatibility. */
  content?: string;
  level?: number;
  order?: string;
  parent?: { id: number } | number;
  page?: { id: number } | number;
  children?: RawBlock[];
  tags?: Array<{ id: number; ident?: string; title?: string } | number>;
  [key: string]: unknown;
}

/**
 * Normalizes a raw API block into a {@link Block}.
 *
 * @remarks
 * The HTTP API is inconsistent about whether `parent`/`page` come back as
 * `{id}` maps or bare numbers, and it emits both `title` and the deprecated
 * `content`. This smooths both over.
 *
 * @internal
 */
export function normalizeBlock(raw: RawBlock): Block {
  const toRef = (v: { id: number } | number | undefined): { id: number } | undefined => {
    if (typeof v === "number") return { id: v };
    return v;
  };

  const block: Block = {
    id: raw.id ?? 0,
    uuid: String(raw.uuid ?? ""),
    title: raw.title ?? raw.content ?? "",
  };

  if (raw.level !== undefined) block.level = raw.level;
  if (raw.order !== undefined) block.order = raw.order;

  const parent = toRef(raw.parent);
  if (parent) block.parent = parent;

  const page = toRef(raw.page);
  if (page) block.page = page;

  if (raw.children) block.children = raw.children.map(normalizeBlock);

  if (raw.tags) {
    block.tags = raw.tags.map((t) => (typeof t === "number" ? { id: t } : t));
  }

  const properties = extractProperties(raw);
  if (properties) block.properties = properties;

  return block;
}

/**
 * Normalizes a raw API page into a {@link Page}.
 * @internal
 */
export function normalizePage(raw: Record<string, unknown>): Page {
  const page: Page = {
    id: (raw["id"] as number) ?? 0,
    uuid: String(raw["uuid"] ?? ""),
    name: String(raw["name"] ?? ""),
    title: String(raw["title"] ?? raw["fullTitle"] ?? raw["name"] ?? ""),
  };

  const journalDay = (raw["journalDay"] ?? raw["journal-day"]) as number | undefined;
  if (journalDay !== undefined) {
    page.journalDay = journalDay;
    page.journal = true;
  }

  const createdAt = (raw["createdAt"] ?? raw["created-at"]) as number | undefined;
  if (createdAt !== undefined) page.createdAt = createdAt;

  const updatedAt = (raw["updatedAt"] ?? raw["updated-at"]) as number | undefined;
  if (updatedAt !== undefined) page.updatedAt = updatedAt;

  const tags = raw["tags"] as Array<{ id: number } | number> | undefined;
  if (tags) {
    page.tags = tags.map((t) => (typeof t === "number" ? { id: t } : t));
  }

  const properties = extractProperties(raw);
  if (properties) page.properties = properties;

  return page;
}

/** Block-namespaced attributes {@link extractProperties} keeps: API key, ident. */
const BLOCK_ATTRIBUTES_KEPT: ReadonlyArray<readonly [string, string]> = [
  ["alias", ":block/alias"],
  ["closedValueProperty", ":block/closed-value-property"],
];

/**
 * Collects a raw entity's property values, keyed by `:db/ident`.
 *
 * @remarks
 * The API serializes `:block/*`, `:db/*` and `:file/*` attributes without
 * their namespace (`title`, `uuid`, `tags`) and every other attribute under its
 * full ident, leading colon included (`":user.property/team-x"`,
 * `":logseq.property/status"`), so the colon is what marks a property.
 * Two block-namespaced attributes matter to reads and are filed under their
 * idents: `:block/alias` (arrives as `alias`), the one users treat as a
 * property, and `:block/closed-value-property` (arrives as
 * `closedValueProperty`), which marks a value block as one of a property's
 * choices.
 *
 * Values are kept as sent. Their shape depends on the endpoint: entity refs
 * come back as `{id}` maps from `getPageBlocksTree`, as bare ids from
 * `getPage`, and as `{id, uuid, title, ...}` summaries from `getBlock`.
 *
 * @internal
 */
function extractProperties(raw: Record<string, unknown>): Record<string, unknown> | undefined {
  const properties: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (key.startsWith(":") && value !== undefined && value !== null) {
      properties[key] = value;
    }
  }
  for (const [key, ident] of BLOCK_ATTRIBUTES_KEPT) {
    const value = raw[key];
    if (value !== undefined && value !== null) properties[ident] = value;
  }
  return Object.keys(properties).length > 0 ? properties : undefined;
}

/**
 * Reports whether a raw entity sits in Logseq's recycle bin.
 *
 * @remarks
 * `deletePage` does not erase a page - it stamps `:logseq.property/deleted-at`
 * and hides it. The read APIs still return such pages, so callers that want
 * "does this page exist" semantics have to filter them out.
 *
 * @internal
 */
export function isRecycled(raw: Record<string, unknown>): boolean {
  return raw[":logseq.property/deleted-at"] !== undefined || raw["deleted-at"] !== undefined;
}

/**
 * Decodes the body of a successful API response.
 *
 * @param body - The raw, non-empty response text
 * @param contentType - The response's `Content-Type` header, if any
 * @returns The decoded result
 * @throws {SyntaxError} If a body labelled as JSON does not parse
 *
 * @remarks
 * Logseq's HTTP server hands each result to Fastify's `reply.send`, which
 * serializes objects, arrays, numbers, booleans and `null` as JSON but sends a
 * **string** result as it is, labelled `text/plain; charset=utf-8`.
 * `upsertNodes` is such a method: it answers `Added: {:property 1}.`, not
 * `"Added: {:property 1}."` (verified on Logseq 2.0.4). Parsing every body
 * as JSON made each `upsertNodes` call report a parse error for a write that
 * had landed.
 *
 * So a body that does not parse is returned as the string it is, unless it was
 * labelled as JSON. A plain-text body that happens to be valid JSON (a string
 * result such as `"42"`) still comes back parsed; none of the methods wrapped
 * here returns such a string.
 *
 * @internal
 */
export function parseResultBody(body: string, contentType: string | null): unknown {
  try {
    return JSON.parse(body);
  } catch (error) {
    if (contentType && /\bjson\b/i.test(contentType)) throw error;
    return body;
  }
}

/**
 * Low-level HTTP client for Logseq's local API server (Logseq 2.x DB graphs).
 *
 * Provides direct access to the `logseq.*` plugin API over HTTP. For most use
 * cases prefer {@link LogseqOperations}, which adds typed errors and a more
 * ergonomic surface.
 *
 * @remarks
 * Requires the HTTP API server to be enabled:
 * Settings -> Features -> HTTP APIs server.
 *
 * @example
 * ```typescript
 * const client = new LogseqClient({
 *   baseUrl: "http://localhost:12315",
 *   token: "your-api-token",
 * });
 *
 * const result = await client.getPage("My Page");
 * if (result.success) {
 *   console.log(result.data?.title);
 * }
 * ```
 */
export class LogseqClient {
  private baseUrl: string;
  private token?: string;
  private timeoutMs: number;
  private maxRetries: number;
  private retryBaseDelayMs: number;
  private retryMaxDelayMs: number;
  private requestGate: RequestGate;

  /**
   * @param config - Configuration options
   * @param config.baseUrl - API base URL (default: "http://localhost:12315")
   * @param config.token - Authorization token
   * @param config.timeoutMs - Per-request timeout (default: 30000)
   * @param config.maxRetries - Retries for transient failures (default: 2)
   * @param config.retryBaseDelayMs - Backoff base delay (default: 250)
   * @param config.retryMaxDelayMs - Backoff delay ceiling (default: 4000)
   * @param config.minRequestIntervalMs - Minimum spacing between request starts
   *   (default: 100; `0` disables it)
   */
  constructor(config: LogseqClientConfig = {}) {
    this.baseUrl = config.baseUrl ?? "http://localhost:12315";
    this.timeoutMs = config.timeoutMs ?? 30_000;
    this.maxRetries = Math.max(0, config.maxRetries ?? 2);
    this.retryBaseDelayMs = config.retryBaseDelayMs ?? 250;
    this.retryMaxDelayMs = config.retryMaxDelayMs ?? 4_000;
    this.requestGate = new RequestGate(normalizeRequestInterval(config.minRequestIntervalMs));
    if (config.token !== undefined) {
      this.token = config.token;
    }
  }

  /**
   * Invokes a Logseq API method, retrying transient failures.
   *
   * @param method - Method name, e.g. `"logseq.Editor.getPage"`
   * @param args - Positional arguments for the method
   *
   * @remarks
   * Connection failures are retried for any method, since the request never
   * reached Logseq. Timeouts - including the empty-body case below - are
   * retried for read-only methods only: Logseq may have applied a mutation and
   * lost the response, so replaying one risks a duplicate block or page.
   * Handler errors (`api`) are never retried.
   *
   * Backoff is exponential with full jitter, capped at `retryMaxDelayMs`. Note
   * that a genuine timeout costs `timeoutMs` per attempt, so a read that times
   * out repeatedly can take roughly `(maxRetries + 1) * timeoutMs` to fail.
   *
   * When a call does fail, `errorDetails.attempts` records how many attempts it
   * survived.
   *
   * Every attempt, retries included, first waits its turn at the client's
   * request gate (`minRequestIntervalMs`), so concurrent calls and retries
   * alike start at least that far apart. A retry sleeps its backoff delay and
   * then queues for a turn like any other request. The wait is not part of
   * `timeoutMs`, which only starts once the request is sent.
   */
  async call<T>(method: string, args: unknown[] = []): Promise<ApiResponse<T>> {
    for (let attempt = 1; ; attempt++) {
      await this.requestGate.acquire();
      const result = await this.attempt<T>(method, args);
      if (result.success) return result;

      const canRetry = attempt <= this.maxRetries && isRetryable(result.errorDetails, method);
      if (!canRetry) {
        if (attempt > 1 && result.errorDetails) result.errorDetails.attempts = attempt;
        return result;
      }

      await sleep(this.backoffDelay(attempt));
    }
  }

  /**
   * Computes the backoff delay before retry number `attempt` (1-based).
   *
   * @remarks
   * Full jitter - a uniform draw from `[0, cap]` rather than the cap itself -
   * keeps concurrent callers from retrying in lockstep after a shared stall,
   * which is the common case when several agents hit a backgrounded window.
   *
   * @internal
   */
  private backoffDelay(attempt: number): number {
    const cap = Math.min(this.retryBaseDelayMs * 2 ** (attempt - 1), this.retryMaxDelayMs);
    return Math.random() * cap;
  }

  /**
   * Performs a single HTTP attempt against the API.
   *
   * @remarks
   * An empty response body means Logseq accepted the request but never
   * answered - in practice this happens when the Logseq window is backgrounded
   * and Chromium throttles the timers its internal request queue depends on.
   * That case is reported as a timeout with an actionable message rather than
   * as a generic parse failure.
   *
   * @internal
   */
  private async attempt<T>(method: string, args: unknown[]): Promise<ApiResponse<T>> {
    const url = `${this.baseUrl}/api`;

    try {
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
      };

      if (this.token) {
        headers["Authorization"] = `Bearer ${this.token}`;
      }

      const response = await fetch(url, {
        method: "POST",
        headers,
        body: JSON.stringify({ method, args }),
        signal: AbortSignal.timeout(this.timeoutMs),
      });

      const body = await response.text();

      if (!response.ok) {
        // Logseq reports handler failures as 500 with {"error": "..."}.
        let message = `${response.status} ${response.statusText}`;
        try {
          const parsed = JSON.parse(body) as { error?: string };
          if (parsed?.error) message = parsed.error;
        } catch {
          if (body) message = body;
        }

        return {
          success: false,
          error: `Logseq API error: ${message}`,
          errorDetails: {
            type: "api",
            method,
            statusCode: response.status,
            statusText: response.statusText,
            cause: message,
          },
        };
      }

      if (body === "") {
        return {
          success: false,
          error:
            `Logseq accepted "${method}" but returned an empty response. ` +
            `This is the signature of a minimized or off-screen Logseq window, ` +
            `whose internal request queue Chromium throttles. ` +
            `Bring the Logseq window to the foreground and retry.` +
            mutationCaveat(method),
          errorDetails: timeoutDetails(method, url),
        };
      }

      return {
        success: true,
        data: parseResultBody(body, response.headers.get("content-type")) as T,
      };
    } catch (error) {
      if (error instanceof Error && error.name === "TimeoutError") {
        return {
          success: false,
          error:
            `Request to Logseq timed out after ${this.timeoutMs}ms ("${method}"). ` +
            `Logseq held the connection open without answering, so it is busy or ` +
            `wedged rather than merely throttled.` +
            mutationCaveat(method),
          errorDetails: timeoutDetails(method, url),
        };
      }

      const isNetworkError = error instanceof TypeError;
      const connectionError = isNetworkError
        ? LogseqConnectionError.fromNetworkError(url, error)
        : null;

      return {
        success: false,
        error: connectionError?.message ?? (error instanceof Error ? error.message : String(error)),
        errorDetails: {
          type: isNetworkError ? "connection" : "unknown",
          method,
          url,
          cause: error instanceof Error ? error.message : String(error),
        },
      };
    }
  }

  // ===========================================================================
  // Graph
  // ===========================================================================

  /**
   * Gets information about the currently open graph.
   */
  async getCurrentGraph(): Promise<ApiResponse<{ name: string; path: string } | null>> {
    return this.call<{ name: string; path: string } | null>("logseq.App.getCurrentGraph", []);
  }

  /**
   * Reports whether the open graph is a DB graph (Logseq 2.x).
   *
   * @remarks
   * This library targets DB graphs only. File graphs use a different schema
   * (`:block/content`, `:block/marker`) and are not supported.
   */
  async checkCurrentIsDbGraph(): Promise<ApiResponse<boolean>> {
    return this.call<boolean>("logseq.Editor.checkCurrentIsDbGraph", []);
  }

  // ===========================================================================
  // Pages
  // ===========================================================================

  /**
   * Retrieves a page by name or uuid.
   *
   * @returns The page, or null if it does not exist
   */
  async getPage(nameOrUuid: string): Promise<ApiResponse<Page | null>> {
    const result = await this.call<Record<string, unknown> | null>("logseq.Editor.getPage", [
      nameOrUuid,
    ]);
    if (!result.success) return asError<Page | null>(result);

    if (!result.data) {
      return { success: true, data: null };
    }

    if (!isRecycled(result.data)) {
      return { success: true, data: normalizePage(result.data) };
    }

    // A name lookup can land on a page sitting in the recycle bin, shadowing a
    // live page created later under the same title. Fall back to a direct
    // database lookup for a page with that name that has not been deleted.
    const name = String(result.data["name"] ?? nameOrUuid);
    const live = await this.findLivePageUuidByName(name);
    if (!live) {
      return { success: true, data: null };
    }

    const retry = await this.call<Record<string, unknown> | null>("logseq.Editor.getPage", [live]);
    if (!retry.success) return asError<Page | null>(retry);

    return {
      success: true,
      data: retry.data && !isRecycled(retry.data) ? normalizePage(retry.data) : null,
    };
  }

  /**
   * Finds the uuid of a non-recycled page by its lowercased `:block/name`.
   *
   * @returns The uuid, or null if no live page has that name
   * @internal
   */
  private async findLivePageUuidByName(name: string): Promise<string | null> {
    const escaped = name.toLowerCase().replace(/\\/g, "\\\\").replace(/"/g, '\\"');

    const result = await this.query(`
      [:find ?uuid
       :where
       [?p :block/name "${escaped}"]
       [?p :block/uuid ?uuid]
       (not [?p :logseq.property/deleted-at _])]
    `);

    if (!result.success) return null;
    const row = result.data?.[0];
    return row?.[0] ? String(row[0]) : null;
  }

  /**
   * Retrieves a page together with its full block tree.
   *
   * @returns The page and its blocks, or null if the page doesn't exist
   *
   * @remarks
   * Deliberately composed from {@link getPage} and {@link getPageBlocksTree}
   * rather than Logseq's single-call `getPageData`. That endpoint flattens the
   * block tree and drops `:block/children` as it does so, which silently loses
   * every nested block; `getPageBlocksTree` preserves the hierarchy.
   */
  async getPageData(nameOrUuid: string): Promise<ApiResponse<PageData | null>> {
    const pageResult = await this.getPage(nameOrUuid);
    if (!pageResult.success) return asError<PageData | null>(pageResult);
    if (!pageResult.data) return { success: true, data: null };

    // Fetch blocks by uuid: a name can resolve to a recycled page.
    const blocksResult = await this.getPageBlocksTree(pageResult.data.uuid);
    if (!blocksResult.success) return asError<PageData | null>(blocksResult);

    return {
      success: true,
      data: { page: pageResult.data, blocks: blocksResult.data ?? [] },
    };
  }

  /**
   * Retrieves a page and its blocks through Logseq's `getPageData` endpoint.
   *
   * @remarks
   * Included for completeness, but note the endpoint returns blocks **flat**:
   * it builds a tree internally then strips `:block/children`, so nested blocks
   * are lost entirely. Prefer {@link getPageData}. Page-level properties do come
   * through here, which is occasionally useful.
   */
  async getPageDataFlat(
    nameOrUuid: string
  ): Promise<ApiResponse<{ entity: Record<string, unknown>; blocks: Block[] } | null>> {
    const result = await this.call<{
      entity: Record<string, unknown>;
      blocks: RawBlock[];
    }>("logseq.Editor.getPageData", [nameOrUuid]);

    if (!result.success) {
      // A missing page is reported as a 500 with a "not found" message.
      if (result.errorDetails?.statusCode === 500 && /not found/i.test(result.error ?? "")) {
        return { success: true, data: null };
      }
      return asError<{ entity: Record<string, unknown>; blocks: Block[] } | null>(result);
    }

    if (!result.data?.entity || isRecycled(result.data.entity)) {
      return { success: true, data: null };
    }

    return {
      success: true,
      data: {
        entity: result.data.entity,
        blocks: (result.data.blocks ?? []).map(normalizeBlock),
      },
    };
  }

  /**
   * Retrieves all pages in the current graph.
   *
   * @remarks
   * Includes Logseq's built-in schema pages (properties, classes). Use
   * {@link listPages} for a lighter payload.
   */
  async getAllPages(): Promise<ApiResponse<Page[]>> {
    const result = await this.call<Array<Record<string, unknown>>>("logseq.Editor.getAllPages", []);
    if (!result.success) return asError<Page[]>(result);
    return { success: true, data: (result.data ?? []).map(normalizePage) };
  }

  /**
   * Lists pages as `{title, uuid}` pairs, excluding hidden pages.
   *
   * @param expand - Include timestamps as well as title and uuid
   */
  async listPages(expand = false): Promise<ApiResponse<Array<{ title: string; uuid: string }>>> {
    return this.call<Array<{ title: string; uuid: string }>>("logseq.Editor.listPages", [
      { expand },
    ]);
  }

  /**
   * Retrieves the block tree for a page.
   */
  async getPageBlocksTree(nameOrUuid: string): Promise<ApiResponse<Block[]>> {
    const result = await this.call<RawBlock[] | null>("logseq.Editor.getPageBlocksTree", [
      nameOrUuid,
    ]);
    if (!result.success) return asError<Block[]>(result);
    return { success: true, data: (result.data ?? []).map(normalizeBlock) };
  }

  /**
   * Creates a new page.
   *
   * @param pageName - Title for the new page
   * @param properties - Property values to set on creation
   * @param options - Creation options
   * @param options.redirect - Navigate to the page in the Logseq UI
   * @param options.createFirstBlock - Create an initial empty block
   * @param options.journal - Create as a journal page
   * @param options.class - Create as a tag (class) in the user namespace
   */
  async createPage(
    pageName: string,
    properties?: Record<string, unknown>,
    options?: { redirect?: boolean; createFirstBlock?: boolean; journal?: boolean; class?: boolean }
  ): Promise<ApiResponse<Page | null>> {
    const result = await this.call<Record<string, unknown> | null>("logseq.Editor.createPage", [
      pageName,
      properties ?? {},
      { redirect: false, ...options },
    ]);
    if (!result.success) return asError<Page | null>(result);
    if (!result.data) return { success: true, data: null };

    // Logseq resolves the title before creating and hands back whatever it
    // finds - including a page sitting in the recycle bin, which it will not
    // replace. Reporting that plainly beats returning a deleted page as if it
    // were newly created.
    if (isRecycled(result.data)) {
      return {
        success: false,
        error:
          `Cannot create page "${pageName}": a page with that title is in Logseq's ` +
          `recycle bin, and Logseq will not reuse the title while it is there. ` +
          `Restore it, rename it, or purge it from the bin first.`,
        errorDetails: { type: "validation", method: "logseq.Editor.createPage" },
      };
    }

    return { success: true, data: normalizePage(result.data) };
  }

  /**
   * Creates (or returns) the journal page for a date.
   *
   * @param date - Date in `YYYY-MM-DD` form
   */
  async createJournalPage(date: string): Promise<ApiResponse<Page | null>> {
    const result = await this.call<Record<string, unknown> | null>(
      "logseq.Editor.createJournalPage",
      [date]
    );
    if (!result.success) return asError<Page | null>(result);
    return { success: true, data: result.data ? normalizePage(result.data) : null };
  }

  /**
   * Deletes a page and all of its blocks.
   */
  async deletePage(pageName: string): Promise<ApiResponse<void>> {
    return this.call<void>("logseq.Editor.deletePage", [pageName]);
  }

  /**
   * Restores a page from the recycle bin.
   *
   * @param pageUuid - Uuid of the recycled page
   * @returns `true` if Logseq ran the restore; `false` if it found no page
   *
   * @remarks
   * This is `logseq.api/restore_page`, the recycle bin's own Restore (the
   * `:restore-recycled` outliner op). Besides the `deleted-at` stamp it undoes
   * the move into the bin: a recycled page is parented to Logseq's hidden
   * Recycle page, and the op puts the page back under its original parent (or
   * none) and clears the recycle bookkeeping. Removing `deleted-at` alone left
   * the page under Recycle, where Logseq then silently declined to delete it
   * again (verified on Logseq 2.0.4). Callers should still read the page back.
   */
  async restorePage(pageUuid: string): Promise<ApiResponse<boolean>> {
    const result = await this.call<boolean | null>("logseq.Editor.restorePage", [pageUuid]);
    if (!result.success) return asError<boolean>(result);
    return { success: true, data: result.data === true };
  }

  /**
   * Permanently erases a page that sits in the recycle bin.
   *
   * @param pageUuid - Uuid of the recycled page
   * @returns `true` if Logseq ran the deletion, `false` if it found no
   *   recycled page under that id and did nothing
   *
   * @remarks
   * This is `logseq.api/delete_recycled_page_permanently`, the same outliner op
   * (`:recycle-delete-permanently`) as the recycle bin's Delete button. It
   * looks the page up, does nothing unless the page is recycled, and otherwise
   * retracts the page, its blocks and any pages nested under it. Pass the
   * uuid: a title lookup can land on a live page of the same name, which the
   * API would then decline to touch. Callers should still read the graph back
   * (see `LogseqOperations.purgePage`).
   */
  async deleteRecycledPagePermanently(pageUuid: string): Promise<ApiResponse<boolean>> {
    const result = await this.call<boolean | null>("logseq.Editor.deleteRecycledPagePermanently", [
      pageUuid,
    ]);
    if (!result.success) return asError<boolean>(result);
    return { success: true, data: result.data === true };
  }

  /**
   * Renames a page, tag or property.
   *
   * @param pageUuid - Uuid of the page entity (a title is rejected)
   * @param newName - New title
   *
   * @remarks
   * Logseq 2.x's `renamePage` takes the uuid: `page-handler/rename!` throws
   * "Invalid page uuid" for anything else. Tags and properties are page
   * entities, so the same call renames them and keeps their idents and values.
   * Resolve titles first (see `LogseqOperations.renamePage`).
   */
  async renamePage(pageUuid: string, newName: string): Promise<ApiResponse<void>> {
    return this.call<void>("logseq.Editor.renamePage", [pageUuid, newName]);
  }

  /**
   * Gets a page's property values, keyed by property title.
   */
  async getPageProperties(
    nameOrUuid: string
  ): Promise<ApiResponse<Record<string, unknown> | null>> {
    return this.call<Record<string, unknown> | null>("logseq.Editor.getPageProperties", [
      nameOrUuid,
    ]);
  }

  // ===========================================================================
  // Blocks
  // ===========================================================================

  /**
   * Retrieves a block by uuid.
   *
   * @param options.includeChildren - Also return the block's nested children
   */
  async getBlock(
    uuid: string,
    options?: { includeChildren?: boolean }
  ): Promise<ApiResponse<Block | null>> {
    const result = await this.call<RawBlock | null>(
      "logseq.Editor.getBlock",
      options?.includeChildren ? [uuid, { includeChildren: true }] : [uuid]
    );
    if (!result.success) return asError<Block | null>(result);
    return { success: true, data: result.data ? normalizeBlock(result.data) : null };
  }

  /**
   * Inserts a block relative to an existing block.
   *
   * @param srcBlockUuid - Reference block
   * @param content - Text for the new block
   * @param options.before - Insert before the reference block (default: after)
   * @param options.sibling - Insert as a sibling rather than a child
   */
  async insertBlock(
    srcBlockUuid: string,
    content: string,
    options?: { before?: boolean; sibling?: boolean }
  ): Promise<ApiResponse<Block | null>> {
    const result = await this.call<RawBlock | null>("logseq.Editor.insertBlock", [
      srcBlockUuid,
      content,
      options ?? {},
    ]);
    if (!result.success) return asError<Block | null>(result);
    return { success: true, data: result.data ? normalizeBlock(result.data) : null };
  }

  /**
   * Inserts a tree of blocks in one call.
   *
   * @param srcBlockUuid - Reference block
   * @param batch - Block tree; each node is `{content, children?}`
   * @param options.sibling - Insert as siblings of the reference block
   * @returns Every created block, flattened
   *
   * @remarks
   * Far cheaper than repeated {@link insertBlock} calls for structured content.
   */
  async insertBatchBlock(
    srcBlockUuid: string,
    batch: Array<{ content: string; children?: unknown[] }>,
    options?: { before?: boolean; sibling?: boolean }
  ): Promise<ApiResponse<Block[]>> {
    const result = await this.call<RawBlock[] | null>("logseq.Editor.insertBatchBlock", [
      srcBlockUuid,
      batch,
      options ?? {},
    ]);
    if (!result.success) return asError<Block[]>(result);
    return { success: true, data: (result.data ?? []).map(normalizeBlock) };
  }

  /**
   * Appends a block to the end of a page.
   */
  async appendBlockInPage(pageName: string, content: string): Promise<ApiResponse<Block | null>> {
    const result = await this.call<RawBlock | null>("logseq.Editor.appendBlockInPage", [
      pageName,
      content,
    ]);
    if (!result.success) return asError<Block | null>(result);
    return { success: true, data: result.data ? normalizeBlock(result.data) : null };
  }

  /**
   * Prepends a block to the start of a page.
   */
  async prependBlockInPage(pageName: string, content: string): Promise<ApiResponse<Block | null>> {
    const result = await this.call<RawBlock | null>("logseq.Editor.prependBlockInPage", [
      pageName,
      content,
    ]);
    if (!result.success) return asError<Block | null>(result);
    return { success: true, data: result.data ? normalizeBlock(result.data) : null };
  }

  /**
   * Replaces a block's text.
   */
  async updateBlock(uuid: string, content: string): Promise<ApiResponse<void>> {
    return this.call<void>("logseq.Editor.updateBlock", [uuid, content]);
  }

  /**
   * Deletes a block and its children.
   */
  async removeBlock(uuid: string): Promise<ApiResponse<void>> {
    return this.call<void>("logseq.Editor.removeBlock", [uuid]);
  }

  /**
   * Moves a block, with its children, relative to a target.
   *
   * @param srcBlockUuid - Block to move
   * @param targetUuid - Block to move relative to; with `children`, a page
   *   works too
   * @param options.children - Make the block the target's **first** child
   * @param options.before - Make the block the first child of the target's
   *   *parent*: the top of the target's sibling list, not the slot directly
   *   before the target
   *
   * @remarks
   * With neither flag the block becomes the target's next sibling. `before`
   * wins if both are set.
   *
   * Logseq does nothing, and reports no error, when either uuid is unknown,
   * when the target is inside the moved block's subtree, or when the block is
   * already in place. Check both ends first and read the result back, as
   * `LogseqOperations.moveBlock` does.
   */
  async moveBlock(
    srcBlockUuid: string,
    targetUuid: string,
    options?: { before?: boolean; children?: boolean }
  ): Promise<ApiResponse<void>> {
    return this.call<void>("logseq.Editor.moveBlock", [srcBlockUuid, targetUuid, options ?? {}]);
  }

  // ===========================================================================
  // Tags (classes)
  // ===========================================================================

  /**
   * Applies a tag to a block.
   *
   * @param blockUuid - Target block
   * @param tag - Class ident, uuid, or title
   */
  async addBlockTag(blockUuid: string, tag: string): Promise<ApiResponse<void>> {
    return this.call<void>("logseq.Editor.addBlockTag", [blockUuid, tag]);
  }

  /**
   * Removes a tag from a block.
   */
  async removeBlockTag(blockUuid: string, tag: string): Promise<ApiResponse<void>> {
    return this.call<void>("logseq.Editor.removeBlockTag", [blockUuid, tag]);
  }

  /**
   * Adds a parent to a tag (`:logseq.property.class/extends`).
   *
   * @param tagUuid - The tag to change
   * @param parentUuid - The tag it should extend
   *
   * @remarks
   * Adds rather than replaces, except that Logseq drops any existing parent
   * that is an ancestor of the new one - which is how the default Root parent
   * disappears.
   */
  async addTagExtends(tagUuid: string, parentUuid: string): Promise<ApiResponse<void>> {
    return this.call<void>("logseq.Editor.addTagExtends", [tagUuid, parentUuid]);
  }

  /**
   * Removes a parent from a tag. Removing the last parent leaves the tag
   * extending Root.
   */
  async removeTagExtends(tagUuid: string, parentUuid: string): Promise<ApiResponse<void>> {
    return this.call<void>("logseq.Editor.removeTagExtends", [tagUuid, parentUuid]);
  }

  /**
   * Lists all tags (classes) in the graph.
   */
  async listTags(expand = false): Promise<ApiResponse<Array<{ title: string; uuid: string }>>> {
    return this.call<Array<{ title: string; uuid: string }>>("logseq.Editor.listTags", [
      { expand },
    ]);
  }

  /**
   * Creates a new tag (class).
   */
  async createTag(tagName: string): Promise<ApiResponse<Page | null>> {
    const result = await this.call<Record<string, unknown> | null>("logseq.Editor.createTag", [
      tagName,
    ]);
    if (!result.success) return asError<Page | null>(result);
    return { success: true, data: result.data ? normalizePage(result.data) : null };
  }

  /**
   * Gets every node carrying a given tag.
   *
   * @param tag - Class ident, uuid, or title
   */
  async getTagObjects(tag: string): Promise<ApiResponse<Block[]>> {
    const result = await this.call<RawBlock[] | null>("logseq.Editor.getTagObjects", [tag]);
    if (!result.success) return asError<Block[]>(result);
    return { success: true, data: (result.data ?? []).map(normalizeBlock) };
  }

  // ===========================================================================
  // Properties
  // ===========================================================================

  /**
   * Sets a property value on a block.
   *
   * @param blockUuid - Target block
   * @param key - Property `:db/ident` (e.g. `"logseq.property/status"`). A
   *   namespaced key is used verbatim; a bare name becomes a plugin property.
   * @param value - The value to store
   * @param options.reset - For a many-valued property, remove the stored
   *   values before writing `value`
   *
   * @remarks
   * **Ref-valued properties must be passed the target's numeric `:db/id`.**
   * Status and priority are ref-valued closed-value properties: passing the
   * ident string or uuid silently does nothing. Resolve ids with
   * {@link IdentResolver}.
   *
   * An array is written one element at a time, and each element is added to
   * a many-valued property; only `reset` takes values away.
   */
  async upsertBlockProperty(
    blockUuid: string,
    key: string,
    value: unknown,
    options?: { reset?: boolean }
  ): Promise<ApiResponse<void>> {
    const args: unknown[] = [blockUuid, key, value];
    if (options) args.push(options);
    return this.call<void>("logseq.Editor.upsertBlockProperty", args);
  }

  /**
   * Removes a property from a block.
   */
  async removeBlockProperty(blockUuid: string, key: string): Promise<ApiResponse<void>> {
    return this.call<void>("logseq.Editor.removeBlockProperty", [blockUuid, key]);
  }

  /**
   * Deletes a plugin-namespace property (`:plugin.property.<id>/...`).
   *
   * @param name - The property's ident without the leading colon, e.g.
   *   `plugin.property._test_plugin/rating`
   *
   * @remarks
   * Logseq uses a qualified name as the ident as-is and puts an unqualified
   * one in the caller's plugin namespace, so pass the full ident. It refuses
   * anything outside a plugin namespace ("Plugins can only remove their own
   * properties") and answers nothing when no property has the name, so check
   * the result by reading the graph back.
   */
  async removeProperty(name: string): Promise<ApiResponse<void>> {
    return this.call<void>("logseq.Editor.removeProperty", [name]);
  }

  /**
   * Gets all property values on a block.
   */
  async getBlockProperties(
    blockUuid: string
  ): Promise<ApiResponse<Record<string, unknown> | null>> {
    return this.call<Record<string, unknown> | null>("logseq.Editor.getBlockProperties", [
      blockUuid,
    ]);
  }

  /**
   * Lists all properties defined in the graph.
   */
  async listProperties(
    expand = false
  ): Promise<ApiResponse<Array<{ title: string; uuid: string }>>> {
    return this.call<Array<{ title: string; uuid: string }>>("logseq.Editor.listProperties", [
      { expand },
    ]);
  }

  // ===========================================================================
  // Search & query
  // ===========================================================================

  /**
   * Full-text search across pages and blocks.
   *
   * @remarks
   * Logseq returns pages and blocks in a single `blocks` array, distinguished
   * by a `page?` flag, and wraps matched substrings in highlight markers. Both
   * are normalized away here.
   */
  async search(query: string): Promise<ApiResponse<SearchResult[]>> {
    const result = await this.call<{
      blocks?: Array<{
        uuid?: string;
        title?: string;
        content?: string;
        "page?"?: boolean;
        page?: string;
      }>;
    }>("logseq.App.search", [query]);

    if (!result.success) return asError<SearchResult[]>(result);

    const hits = result.data?.blocks ?? [];
    const results: SearchResult[] = hits.map((hit) => {
      const text = stripSearchHighlights(hit.title ?? hit.content ?? "");
      const isPage = hit["page?"] === true;

      if (isPage) {
        return { page: text, isPage: true };
      }

      return {
        page: hit.page ? String(hit.page) : "",
        isPage: false,
        block: { uuid: String(hit.uuid ?? ""), title: text },
      };
    });

    return { success: true, data: results };
  }

  /**
   * Executes a Datalog query against the graph database.
   *
   * @param queryString - Datalog query
   * @returns Result rows
   *
   * @example
   * ```typescript
   * // Every task block
   * const result = await client.query(`
   *   [:find (pull ?b [:block/uuid :block/title])
   *    :where
   *    [?b :block/tags ?t]
   *    [?t :db/ident :logseq.class/Task]]
   * `);
   * ```
   *
   * @remarks
   * DB graphs store block text in `:block/title`; `:block/content` and
   * `:block/marker` no longer exist. Query parameters (`:in`) are not passed
   * through the HTTP bridge, so values must be inlined into the query text.
   */
  async query(queryString: string): Promise<ApiResponse<QueryResult>> {
    return this.call<QueryResult>("logseq.DB.datascriptQuery", [queryString]);
  }

  // ===========================================================================
  // Batch upsert
  // ===========================================================================

  /**
   * Creates or edits pages, blocks, tags and properties in a single transaction.
   *
   * @param operations - Operation list; see the schema notes below
   * @param options.dryRun - Validate without writing
   * @returns A human-readable summary, e.g. `"Added: {:page 1, :block 2}."`
   *
   * @remarks
   * Operation shape:
   * - `operation`: `"add"` | `"edit"`
   * - `entityType`: `"block"` | `"page"` | `"tag"` | `"property"`
   * - `id`: correlation key for new entities; the block uuid for `edit`
   * - `data.title`: required for every `add`
   * - `data.page-id`: required for `add block` - either a page uuid or the `id`
   *   of a page created in the same call
   * - `data.tags`: class uuids to apply to a new block
   *
   * The summary does **not** include created uuids; look entities up by title
   * afterwards if you need them. Editing pages, tags or properties is not yet
   * supported by Logseq. Logseq sends the summary as a bare `text/plain`
   * body, not as a JSON string; see {@link parseResultBody}.
   */
  async upsertNodes(
    operations: Array<Record<string, unknown>>,
    options?: { dryRun?: boolean }
  ): Promise<ApiResponse<string>> {
    return this.call<string>("logseq.Editor.upsertNodes", [
      operations,
      options?.dryRun ? { "dry-run": true } : {},
    ]);
  }

  // ===========================================================================
  // UI
  // ===========================================================================

  /**
   * Shows a toast notification in the Logseq UI.
   */
  async showMsg(
    message: string,
    status?: "success" | "warning" | "error"
  ): Promise<ApiResponse<void>> {
    return this.call<void>("logseq.UI.showMsg", [message, status]);
  }
}
