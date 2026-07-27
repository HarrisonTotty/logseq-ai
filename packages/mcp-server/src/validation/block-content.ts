/**
 * Format checks for text written into a Logseq block.
 *
 * @remarks
 * Logseq 2.x accepts almost any string as block text, which is the problem:
 * markup it no longer understands is stored verbatim rather than rejected. A
 * piped link dangles, `[#A]` creates a junk class, `TODO ` produces a block
 * that merely looks like a task, and a markdown list collapses into a single
 * bullet. None of it errors, and none of it is visible until someone goes
 * looking. These checks turn those silent misfires into a validation error the
 * caller can act on.
 *
 * @module
 */

import { z } from "zod";

/** Opens or closes a fenced code block. */
const FENCE = /^\s*(?:```|~~~)/;

/**
 * Rejects Roam-style piped links.
 *
 * Logseq has no `[[Page|label]]` syntax. It stores the whole string as the
 * page title, so the reference silently dangles instead of failing.
 */
const PIPED_LINK = /\[\[[^\][]*\|[^\][]*\]\]/;

/** Legacy file-graph priority markup, e.g. `[#A]`. */
const PRIORITY_MARKUP = /\[#([A-C])\]/;

/** Legacy file-graph task markers, only meaningful at the start of a block. */
const TASK_MARKER = /^(TODO|DOING|DONE|NOW|LATER|WAITING|IN-PROGRESS|CANCELED|CANCELLED)\s/;

/** A markdown list item: `- item`, `* item`, `+ item`, `1. item`, `2) item`. */
const BULLET_LINE = /^\s*(?:[-*+]|\d+[.)])\s+\S/;

/** An ATX heading line, e.g. `## Overview`. */
const HEADING_LINE = /^\s{0,3}#{1,6}\s+\S/;

/** File-graph property syntax, e.g. `type:: person`. */
const PROPERTY_LINE = /^\s*[A-Za-z][A-Za-z0-9_-]*(?: [A-Za-z0-9_-]+)*::\s/;

/**
 * How strictly to read a piece of text.
 */
export interface BlockContentOptions {
  /** Accept empty or whitespace-only text (an update that clears a block). */
  allowEmpty?: boolean;
  /**
   * The text is substituted into a block rather than being the whole block -
   * a template variable value, say. Block-level rules such as the leading task
   * marker do not apply.
   */
  fragment?: boolean;
}

/**
 * Lines that are not inside a fenced code block.
 *
 * @remarks
 * A fenced block is the one place where list markers, headings and `::` are
 * meant literally, so every prose rule skips it.
 */
function proseLines(text: string): string[] {
  const lines: string[] = [];
  let inFence = false;

  for (const line of text.split(/\r?\n/)) {
    if (FENCE.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (!inFence) lines.push(line);
  }

  return lines;
}

/** Counts non-overlapping occurrences of a literal substring. */
function occurrences(text: string, needle: string): number {
  return text.split(needle).length - 1;
}

/**
 * Checks text against Logseq's block formatting rules.
 *
 * @param text - Candidate block text
 * @param options - Whether empty text is allowed, and whether this is a fragment
 * @returns One message per problem found; empty when the text is fine
 *
 * @example
 * ```typescript
 * checkBlockContent("TODO Ship it [#A]");
 * // [ 'A "TODO " prefix does not create a task...', 'Logseq 2.x has no [#A]...' ]
 * ```
 */
export function checkBlockContent(text: string, options: BlockContentOptions = {}): string[] {
  const { allowEmpty = false, fragment = false } = options;

  if (text.trim() === "") {
    return allowEmpty || fragment ? [] : ["Block content cannot be empty or whitespace only."];
  }

  const problems: string[] = [];
  const lines = proseLines(text);
  const prose = lines.join("\n");

  if (PIPED_LINK.test(prose)) {
    problems.push(
      "Logseq does not support [[Page|label]]. Write [[Page]], " +
        "or [label]([[Page]]) to show different link text."
    );
  }

  const opened = occurrences(prose, "[[");
  const closed = occurrences(prose, "]]");
  if (opened !== closed) {
    problems.push(
      `Unbalanced page-reference brackets (${opened} "[[" against ${closed} "]]"). ` +
        "An unclosed reference is stored as literal text, not a link."
    );
  }

  const priority = PRIORITY_MARKUP.exec(prose);
  if (priority) {
    problems.push(
      `Logseq 2.x has no [#${priority[1]}] priority markup - it parses as a tag literally ` +
        `named "${priority[1]}]", adding a junk class to the graph. Use the create_task ` +
        "'priority' argument, or set_task_priority on an existing task."
    );
  }

  if (!fragment) {
    const marker = TASK_MARKER.exec(text);
    if (marker) {
      problems.push(
        `A "${marker[1]} " prefix does not create a task in a DB graph - it creates an ` +
          `ordinary block whose text begins with "${marker[1]}". Use create_task, or mark_task ` +
          "to change an existing task's status."
      );
    }
  }

  if (lines.some((line) => BULLET_LINE.test(line))) {
    problems.push(
      "Markdown list markers ('- ', '* ', '1. ') do not create bullets - Logseq is an " +
        "outliner and renders one bullet per block, so the marker stays as literal text. " +
        "Give each item its own block (create_blocks, or 'children' on a block node)."
    );
  }

  const headings = lines.filter((line) => HEADING_LINE.test(line));
  const nonHeadings = lines.filter((line) => line.trim() !== "" && !HEADING_LINE.test(line));
  if (headings.length > 1) {
    problems.push(
      `A block holds one logical unit, but this text has ${headings.length} headings. ` +
        "Create each heading as its own block and nest its content underneath " +
        "(create_blocks with 'children')."
    );
  } else if (headings.length === 1 && nonHeadings.length > 0) {
    problems.push(
      "This text mixes a heading with other content. Create the heading as its own block " +
        "and nest the rest underneath (create_blocks with 'children', or create_block with " +
        "parentBlockUuid)."
    );
  }

  if (lines.some((line) => PROPERTY_LINE.test(line))) {
    problems.push(
      "'key:: value' is file-graph (Logseq 1.x) syntax and stays literal text in a DB graph. " +
        "Set properties with the 'properties' argument, or update_page_properties for a page."
    );
  }

  return problems;
}

/**
 * Builds a Zod string schema that reports every formatting problem it finds.
 *
 * @remarks
 * Text is trimmed first: leading and trailing whitespace is invisible in
 * Logseq but survives in the stored title.
 */
function contentSchema(options: BlockContentOptions = {}) {
  return z
    .string()
    .transform((text) => text.trim())
    .superRefine((text, ctx) => {
      for (const message of checkBlockContent(text, options)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message });
      }
    });
}

/** Text of a block. Must be non-empty and free of unsupported markup. */
export const blockContent = contentSchema();

/**
 * Block text that may be empty, for updates that clear a block and for
 * optional initial page content.
 */
export const blockContentOrEmpty = contentSchema({ allowEmpty: true });

/** A value substituted into block text, such as a template variable. */
export const blockContentFragment = contentSchema({ allowEmpty: true, fragment: true });
