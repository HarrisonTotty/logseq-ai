/**
 * Date conversion and query-building helpers for DB graphs.
 * @module
 */

// =============================================================================
// Datalog query escaping
// =============================================================================

/**
 * Escapes a string for embedding in a Datalog string literal.
 *
 * @param value - Raw string
 * @returns The string with backslashes and double quotes escaped
 *
 * @remarks
 * Query parameters (`:in`) are not forwarded across Logseq's HTTP bridge, so
 * values have to be inlined into the query text. Everything inlined must go
 * through this first - an unescaped quote turns a page title into a syntax
 * error or, worse, a query that silently matches the wrong thing.
 */
export function escapeQueryString(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

/**
 * Builds a Datalog set literal of keywords, e.g. `#{:a/b :c/d}`.
 *
 * @param idents - Fully-qualified `:db/ident` strings
 */
export function identSet(idents: readonly string[]): string {
  return `#{${idents.join(" ")}}`;
}

/**
 * Excludes an entity that sits in Logseq's recycle bin.
 *
 * @param variable - The Datalog variable to constrain, e.g. `"?b"`
 *
 * @remarks
 * `deletePage` and block deletion stamp `:logseq.property/deleted-at` rather
 * than retracting the entity, so raw queries still return deleted content
 * unless it is filtered out explicitly.
 */
export function notRecycled(variable: string): string {
  return `(not [${variable} :logseq.property/deleted-at _])`;
}

/**
 * Constrains a block to be live *and* to live on a page that is itself live.
 *
 * @param blockVar - Variable bound to the block
 * @param pageVar - Variable bound to that block's page
 *
 * @remarks
 * Deleting a page recycles the page entity but leaves its blocks untouched, so
 * filtering on the block alone still surfaces content from deleted pages.
 */
export function liveBlockOnLivePage(blockVar: string, pageVar: string): string {
  return `${notRecycled(blockVar)}
       ${notRecycled(pageVar)}`;
}

const UUID_PATTERN =
  /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

/**
 * Reports whether a string is a well-formed UUID.
 *
 * @param value - Candidate UUID string
 */
export function isUuid(value: string): boolean {
  return UUID_PATTERN.test(value);
}

/**
 * Validates a UUID so it can be inlined into a `#uuid "..."` literal.
 *
 * @param uuid - Candidate UUID string
 * @returns The UUID unchanged
 * @throws {Error} If the value is not a well-formed UUID
 */
export function assertUuid(uuid: string): string {
  if (!isUuid(uuid)) {
    throw new Error(`Not a valid UUID: ${JSON.stringify(uuid)}`);
  }
  return uuid;
}

// =============================================================================
// Date conversion
// =============================================================================

/**
 * Converts an ISO date to the epoch milliseconds Logseq stores for datetime
 * properties such as deadline and scheduled.
 *
 * @param isoDate - Date in `YYYY-MM-DD` form
 * @returns Milliseconds since the epoch at UTC midnight of that day
 *
 * @remarks
 * UTC midnight matches Logseq's own `journal-day->utc-ms`, so dates written
 * here line up with the journal pages Logseq derives from them.
 */
export function isoToEpochMs(isoDate: string): number {
  const match = isoDate.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) {
    throw new Error(`Expected a YYYY-MM-DD date, got ${JSON.stringify(isoDate)}`);
  }
  const [, year, month, day] = match;
  return Date.UTC(Number(year), Number(month) - 1, Number(day));
}

/**
 * Converts epoch milliseconds back to an ISO date.
 *
 * @param epochMs - Milliseconds since the epoch
 * @returns Date in `YYYY-MM-DD` form, or undefined for a missing value
 */
export function epochMsToIso(epochMs: number | undefined | null): string | undefined {
  if (epochMs === undefined || epochMs === null || !Number.isFinite(epochMs)) {
    return undefined;
  }
  return new Date(epochMs).toISOString().slice(0, 10);
}

/**
 * Converts a `journalDay` integer to an ISO date.
 *
 * @param journalDay - Journal date as `YYYYMMDD`, e.g. `20260727`
 * @returns Date in `YYYY-MM-DD` form, or undefined if malformed
 */
export function journalDayToIso(journalDay: number | undefined | null): string | undefined {
  if (journalDay === undefined || journalDay === null) return undefined;
  const str = String(journalDay);
  if (str.length !== 8) return undefined;
  return `${str.slice(0, 4)}-${str.slice(4, 6)}-${str.slice(6, 8)}`;
}

/**
 * Converts an ISO date to a `journalDay` integer.
 *
 * @param isoDate - Date in `YYYY-MM-DD` form
 * @returns The date as `YYYYMMDD`
 */
export function isoToJournalDay(isoDate: string): number {
  return parseInt(isoDate.replace(/-/g, ""), 10);
}

/**
 * Today's date in the local timezone as an ISO string.
 */
export function getTodayIso(): string {
  return dateToIso(new Date());
}

/**
 * Formats a Date as an ISO date string using local-time components.
 *
 * @remarks
 * Deliberately not `toISOString()`, which would shift the calendar day for
 * anyone east or west of UTC late in the day.
 */
export function dateToIso(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

/**
 * Adds a number of days to an ISO date.
 *
 * @param isoDate - Starting date in `YYYY-MM-DD` form
 * @param days - Days to add (may be negative)
 */
export function addDaysIso(isoDate: string, days: number): string {
  const ms = isoToEpochMs(isoDate) + days * 86_400_000;
  return new Date(ms).toISOString().slice(0, 10);
}

/**
 * Ordinal suffix for a day of the month.
 */
function getOrdinalSuffix(day: number): string {
  if (day >= 11 && day <= 13) return "th";
  switch (day % 10) {
    case 1:
      return "st";
    case 2:
      return "nd";
    case 3:
      return "rd";
    default:
      return "th";
  }
}

const MONTH_NAMES = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
];

/**
 * Formats a Date as a Logseq journal page title.
 *
 * @param date - Date to format
 * @returns A title like `"Jul 27th, 2026"`
 *
 * @remarks
 * This is Logseq's default journal title format. A graph configured with a
 * different format will produce different titles, so prefer looking journals up
 * by `:block/journal-day` rather than by title.
 */
export function formatJournalTitle(date: Date): string {
  const month = MONTH_NAMES[date.getMonth()];
  const day = date.getDate();
  const year = date.getFullYear();
  return `${month} ${day}${getOrdinalSuffix(day)}, ${year}`;
}

// =============================================================================
// Text
// =============================================================================

/**
 * Truncates text for inclusion in a result summary.
 */
export function truncate(text: string, max = 50): string {
  return text.length > max ? `${text.slice(0, max)}...` : text;
}
