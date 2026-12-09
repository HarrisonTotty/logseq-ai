/**
 * Journal and link-discovery operations for DB graphs.
 * @module
 */

import type {
  Block,
  JournalPage,
  GetRecentJournalsOptions,
  BlockBacklinks,
  Page,
  PageData,
  PageLinks,
} from "../types.js";
import { LogseqApiError, LogseqNotFoundError } from "../errors.js";
import { LogseqOperations } from "./base.js";
import { propertiesByTitle } from "./render.js";
import {
  escapeQueryString,
  liveBlockOnLivePage,
  assertUuid,
  journalDayToIso,
  isoToJournalDay,
  getTodayIso,
  addDaysIso,
} from "./helpers.js";

/**
 * Gets today's journal page, creating it if Logseq hasn't yet.
 *
 * @remarks
 * Journals are looked up by `:block/journal-day` rather than by title, because
 * the title depends on the graph's configured date format.
 */
export async function getToday(ops: LogseqOperations): Promise<JournalPage> {
  const isoDate = getTodayIso();

  const existing = await getJournalByDate(ops, isoDate);
  if (existing) return existing;

  const created = await ops.createJournalPage(isoDate);
  if (!created) {
    throw new LogseqApiError(
      `Failed to create today's journal page (${isoDate})`,
      "logseq.Editor.createJournalPage"
    );
  }

  const journal = await getJournalByDate(ops, isoDate);
  if (!journal) {
    throw new LogseqApiError(
      `Created today's journal page (${isoDate}) but could not read it back`,
      "logseq.Editor.createJournalPage"
    );
  }

  return journal;
}

/**
 * Looks up a journal page by ISO date.
 *
 * @returns The journal page, or null if Logseq hasn't created it yet
 */
export async function getJournalByDate(
  ops: LogseqOperations,
  isoDate: string
): Promise<JournalPage | null> {
  const journalDay = isoToJournalDay(isoDate);

  const rows = await ops.query(`
    [:find ?title ?uuid
     :where
     [?p :block/journal-day ${journalDay}]
     [?p :block/title ?title]
     [?p :block/uuid ?uuid]
     (not [?p :logseq.property/deleted-at _])]
  `);

  const row = rows[0];
  if (!row) return null;

  const pageData = await ops.getPage(String(row[1]));
  if (!pageData) return null;

  return renderJournal(ops, pageData, journalDay, isoDate);
}

/**
 * Renders a fetched journal: its page, outline and properties.
 *
 * @remarks
 * Journals carry page-level properties too (daily mood or energy, say), and
 * their text values are value blocks in the tree, so the page goes through
 * {@link LogseqOperations.renderPage} like any other read. The page object
 * drops its raw property attributes: those are keyed by ident and hold bare
 * value-block ids and Logseq's bookkeeping, which the title-keyed
 * `properties` replace.
 */
async function renderJournal(
  ops: LogseqOperations,
  pageData: PageData,
  journalDay: number,
  date: string
): Promise<JournalPage> {
  const rendered = await ops.renderPage(pageData);
  const properties = propertiesByTitle(rendered.properties);
  return {
    page: journalPageSummary(pageData.page, journalDay),
    date,
    content: rendered.content,
    ...(Object.keys(properties).length > 0 && { properties }),
  };
}

/** A journal's page object, without its raw property attributes. */
function journalPageSummary(page: Page, journalDay: number): Page {
  const { properties: _raw, ...summary } = page;
  return { ...summary, journalDay, journal: true };
}

/**
 * Appends a block to today's journal.
 */
export async function appendToToday(ops: LogseqOperations, content: string): Promise<Block> {
  const today = await getToday(ops);
  return ops.createBlock({ pageName: today.page.uuid, content });
}

/**
 * Gets journal pages from the last N days.
 *
 * @param options.days - How many days back to look, inclusive of today (default: 7)
 * @param options.includeContent - Fetch each journal's blocks too (default: false)
 * @returns Journals, newest first
 */
export async function getRecentJournals(
  ops: LogseqOperations,
  options?: GetRecentJournalsOptions
): Promise<JournalPage[]> {
  const days = options?.days ?? 7;
  const includeContent = options?.includeContent ?? false;

  const today = getTodayIso();
  const start = isoToJournalDay(addDaysIso(today, -(days - 1)));
  const end = isoToJournalDay(today);

  const rows = await ops.query(`
    [:find ?journal-day ?title ?uuid
     :where
     [?p :block/journal-day ?journal-day]
     [?p :block/title ?title]
     [?p :block/uuid ?uuid]
     (not [?p :logseq.property/deleted-at _])
     [(>= ?journal-day ${start})]
     [(<= ?journal-day ${end})]]
  `);

  const journals: JournalPage[] = [];

  for (const row of rows) {
    const journalDay = Number(row[0]);
    const uuid = String(row[2]);
    const date = journalDayToIso(journalDay) ?? "";

    const pageData = includeContent ? await ops.getPage(uuid) : null;
    if (pageData) {
      journals.push(await renderJournal(ops, pageData, journalDay, date));
      continue;
    }

    journals.push({
      page: {
        id: 0,
        uuid,
        name: String(row[1]).toLowerCase(),
        title: String(row[1]),
        journalDay,
        journal: true,
      },
      date,
      content: "",
    });
  }

  return journals.sort((a, b) => b.date.localeCompare(a.date));
}

/**
 * Finds pages linking to and from a page.
 *
 * @throws {LogseqNotFoundError} If the page doesn't exist
 */
export async function findRelatedPages(
  ops: LogseqOperations,
  pageName: string
): Promise<PageLinks> {
  const pageData = await ops.getPage(pageName);
  if (!pageData) {
    throw new LogseqNotFoundError("page", pageName);
  }

  const uuid = assertUuid(pageData.page.uuid);
  const title = pageData.page.title;
  const escaped = escapeQueryString(title);

  const backlinkRows = await ops.query(`
    [:find ?title
     :where
     [?p :block/uuid #uuid "${uuid}"]
     [?b :block/refs ?p]
     [?b :block/page ?bp]
     [?bp :block/title ?title]
     ${liveBlockOnLivePage("?b", "?bp")}
     [(not= ?title "${escaped}")]]
  `);

  // Pages only: a referenced block (every ((uuid)) gets a real edge) has no
  // :block/name, and its text is no page title.
  const forwardRows = await ops.query(`
    [:find ?title
     :where
     [?p :block/uuid #uuid "${uuid}"]
     [?b :block/page ?p]
     [?b :block/refs ?r]
     [?r :block/name _]
     [?r :block/title ?title]
     (not [?b :logseq.property/deleted-at _])
     (not [?r :logseq.property/deleted-at _])
     [(not= ?title "${escaped}")]]
  `);

  return {
    pageName: title,
    backlinks: [...new Set(backlinkRows.map((r) => String(r[0])))].sort(),
    forwardLinks: [...new Set(forwardRows.map((r) => String(r[0])))].sort(),
  };
}

/**
 * Finds every block referencing a given block.
 */
export async function getBlockBacklinks(
  ops: LogseqOperations,
  uuid: string
): Promise<BlockBacklinks> {
  const safeUuid = assertUuid(uuid);

  const rows = await ops.query(`
    [:find ?block-uuid ?title ?page-title
     :where
     [?target :block/uuid #uuid "${safeUuid}"]
     [?b :block/refs ?target]
     [?b :block/uuid ?block-uuid]
     [?b :block/title ?title]
     [?b :block/page ?p]
     [?p :block/title ?page-title]
     ${liveBlockOnLivePage("?b", "?p")}]
  `);

  return {
    uuid,
    backlinks: rows.map((row) => ({
      uuid: String(row[0]),
      title: String(row[1]),
      pageName: String(row[2]),
    })),
  };
}
