/**
 * Template operations for Logseq DB graphs.
 *
 * @remarks
 * Logseq 1.x marked a template by putting a `template:: name` property on a
 * block. DB graphs make a template a first-class node tagged with
 * `:logseq.class/Template`: the node's title is the template name, and its
 * child blocks are the body.
 *
 * Placeholders use `{{name}}` syntax and are substituted textually. The Full
 * House Templates plugin's `` `expression` `` syntax was a 1.x plugin feature
 * and has no DB-graph equivalent.
 *
 * @module
 */

import type {
  Block,
  TemplateInfo,
  ListTemplatesResult,
  Template,
  TemplateBlock,
  CreatePageFromTemplateOptions,
  CreatePageFromTemplateResult,
  CreateBlocksFromTemplateOptions,
  CreateBlocksFromTemplateResult,
  Page,
  BlockNode,
} from "../types.js";
import { LogseqNotFoundError, LogseqValidationError } from "../errors.js";
import { LogseqOperations } from "./base.js";
import { TEMPLATE_CLASS_IDENT } from "../db-idents.js";
import { escapeQueryString, assertUuid } from "./helpers.js";

/** Matches `{{placeholder}}` occurrences. */
const VARIABLE_PATTERN = /\{\{\s*([a-zA-Z0-9_-]+)\s*\}\}/g;

/**
 * Collects placeholder names used in a string.
 * @internal
 */
function extractVariables(text: string): string[] {
  return [...text.matchAll(VARIABLE_PATTERN)].flatMap((m) => (m[1] ? [m[1]] : []));
}

/**
 * Substitutes `{{placeholder}}` occurrences.
 *
 * @returns The rendered text plus the names that were and weren't filled
 * @internal
 */
function substituteVariables(
  text: string,
  variables: Record<string, string>
): { text: string; filled: string[]; unfilled: string[] } {
  const filled: string[] = [];
  const unfilled: string[] = [];

  const rendered = text.replace(VARIABLE_PATTERN, (match, rawName: string) => {
    const name = rawName;
    const value = variables[name];
    if (value === undefined) {
      unfilled.push(name);
      return match;
    }
    filled.push(name);
    return value;
  });

  return { text: rendered, filled, unfilled };
}

/**
 * Reads a template node's child blocks recursively.
 * @internal
 */
async function readTemplateBody(
  ops: LogseqOperations,
  parentUuid: string
): Promise<TemplateBlock[]> {
  const rows = await ops.query(`
    [:find ?uuid ?title ?order
     :where
     [?p :block/uuid #uuid "${assertUuid(parentUuid)}"]
     [?c :block/parent ?p]
     [?c :block/uuid ?uuid]
     [?c :block/title ?title]
     [?c :block/order ?order]
     (not [?c :logseq.property/deleted-at _])]
  `);

  // :block/order is a fractional index, so lexical sort restores document order.
  const ordered = rows.sort((a, b) => String(a[2]).localeCompare(String(b[2])));

  const blocks: TemplateBlock[] = [];
  for (const row of ordered) {
    const uuid = String(row[0]);
    blocks.push({
      uuid,
      content: String(row[1]),
      children: await readTemplateBody(ops, uuid),
    });
  }

  return blocks;
}

/**
 * Reads the tags a template is automatically applied to.
 * @internal
 */
async function readAppliedTo(ops: LogseqOperations, templateUuid: string): Promise<string[]> {
  const rows = await ops.query(`
    [:find ?tag-title
     :where
     [?t :block/uuid #uuid "${assertUuid(templateUuid)}"]
     [?t :logseq.property/template-applied-to ?tag]
     [?tag :block/title ?tag-title]]
  `);
  return rows.map((row) => String(row[0])).sort();
}

/**
 * Lists the graph's templates.
 */
export async function listTemplates(ops: LogseqOperations): Promise<ListTemplatesResult> {
  const rows = await ops.query(`
    [:find ?title ?uuid
     :where
     [?t :block/tags ?c]
     [?c :db/ident ${TEMPLATE_CLASS_IDENT}]
     [?t :block/title ?title]
     [?t :block/uuid ?uuid]
     (not [?t :logseq.property/deleted-at _])]
  `);

  const templates: TemplateInfo[] = [];
  for (const row of rows) {
    const uuid = String(row[1]);
    templates.push({
      name: String(row[0]),
      uuid,
      appliedTo: await readAppliedTo(ops, uuid),
    });
  }

  templates.sort((a, b) => a.name.localeCompare(b.name));

  return { templates, total: templates.length };
}

/**
 * Gets one template with its body and placeholders.
 *
 * @param templateName - Template name (the node's title)
 * @returns The template, or null if no template has that name
 */
export async function getTemplate(
  ops: LogseqOperations,
  templateName: string
): Promise<Template | null> {
  const rows = await ops.query(`
    [:find ?uuid
     :where
     [?t :block/tags ?c]
     [?c :db/ident ${TEMPLATE_CLASS_IDENT}]
     [?t :block/title "${escapeQueryString(templateName)}"]
     [?t :block/uuid ?uuid]
     (not [?t :logseq.property/deleted-at _])]
  `);

  const row = rows[0];
  if (!row) return null;

  const uuid = String(row[0]);
  const blocks = await readTemplateBody(ops, uuid);

  const variables = new Set<string>();
  const collect = (list: TemplateBlock[]): void => {
    for (const block of list) {
      extractVariables(block.content).forEach((v) => variables.add(v));
      collect(block.children);
    }
  };
  collect(blocks);

  return {
    name: templateName,
    uuid,
    appliedTo: await readAppliedTo(ops, uuid),
    blocks,
    variables: [...variables].sort(),
  };
}

/**
 * Renders a template body into a block tree, substituting placeholders.
 * @internal
 */
function renderTemplate(
  blocks: TemplateBlock[],
  variables: Record<string, string>,
  filled: Set<string>,
  unfilled: Set<string>
): BlockNode[] {
  return blocks.map((block) => {
    const result = substituteVariables(block.content, variables);
    result.filled.forEach((v) => filled.add(v));
    result.unfilled.forEach((v) => unfilled.add(v));

    const node: BlockNode = { content: result.text };
    if (block.children.length > 0) {
      node.children = renderTemplate(block.children, variables, filled, unfilled);
    }
    return node;
  });
}

/**
 * Creates a page from a template.
 *
 * @throws {LogseqNotFoundError} If the template doesn't exist
 *
 * @example
 * ```typescript
 * await ops.createPageFromTemplate({
 *   pageName: "Weekly Review 2026-W31",
 *   template: "Weekly Review",
 *   variables: { week: "31" },
 * });
 * ```
 */
export async function createPageFromTemplate(
  ops: LogseqOperations,
  options: CreatePageFromTemplateOptions
): Promise<CreatePageFromTemplateResult> {
  const { pageName, template: templateName, variables = {} } = options;

  const template = await getTemplate(ops, templateName);
  if (!template) {
    throw new LogseqNotFoundError("template", templateName);
  }

  const filled = new Set<string>();
  const unfilled = new Set<string>();
  const nodes = renderTemplate(template.blocks, variables, filled, unfilled);

  const page = (await ops.createPage(pageName)) as Page;

  // Address the new page by uuid: a title can resolve to a same-named page in
  // the recycle bin.
  const result = await ops.createBlocks(page.uuid, nodes);

  return {
    page,
    templateName,
    blocksCreated: result.created,
    filledVariables: [...filled].sort(),
    unfilledVariables: [...unfilled].sort(),
  };
}

/**
 * Adds a template's blocks to an existing page.
 *
 * @throws {LogseqNotFoundError} If the template, page, or target heading is missing
 * @throws {LogseqValidationError} If `insertPosition` is "under-heading" without a heading
 */
export async function createBlocksFromTemplate(
  ops: LogseqOperations,
  options: CreateBlocksFromTemplateOptions
): Promise<CreateBlocksFromTemplateResult> {
  const {
    pageName,
    template: templateName,
    insertPosition = "append",
    heading,
    variables = {},
  } = options;

  if (insertPosition === "under-heading" && !heading) {
    throw new LogseqValidationError(
      "heading is required when insertPosition is 'under-heading'",
      "heading"
    );
  }

  const template = await getTemplate(ops, templateName);
  if (!template) {
    throw new LogseqNotFoundError("template", templateName);
  }

  const pageData = await ops.getPage(pageName);
  if (!pageData) {
    throw new LogseqNotFoundError("page", pageName);
  }

  const filled = new Set<string>();
  const unfilled = new Set<string>();
  const nodes = renderTemplate(template.blocks, variables, filled, unfilled);

  const rootBlockUuids: string[] = [];
  let blocksCreated = 0;

  const countNodes = (list: BlockNode[]): number =>
    list.reduce((sum, node) => sum + 1 + countNodes(node.children ?? []), 0);

  if (insertPosition === "under-heading" && heading) {
    const target = findBlockByTitle(pageData.blocks, heading);
    if (!target) {
      throw new LogseqNotFoundError("block", `heading "${heading}" on page "${pageName}"`);
    }

    for (const node of nodes) {
      const block = await ops.createBlock({
        parentBlockUuid: target.uuid,
        content: node.content,
      });
      rootBlockUuids.push(block.uuid);
      blocksCreated++;

      if (node.children && node.children.length > 0) {
        await ops.insertBlockTree(block.uuid, node.children);
        blocksCreated += countNodes(node.children);
      }
    }
  } else if (insertPosition === "prepend") {
    // Build in reverse so each prepend lands above the previous one.
    for (const node of [...nodes].reverse()) {
      const block = await ops.prependBlock(pageName, node.content);
      rootBlockUuids.unshift(block.uuid);
      blocksCreated++;

      if (node.children && node.children.length > 0) {
        await ops.insertBlockTree(block.uuid, node.children);
        blocksCreated += countNodes(node.children);
      }
    }
  } else {
    const result = await ops.createBlocks(pageName, nodes);
    blocksCreated = result.created;
    rootBlockUuids.push(...result.rootBlocks.map((b) => b.uuid));
  }

  return {
    pageName,
    templateName,
    blocksCreated,
    filledVariables: [...filled].sort(),
    unfilledVariables: [...unfilled].sort(),
    rootBlockUuids,
  };
}

/**
 * Finds a block on a page whose text matches or starts with the given heading.
 * @internal
 */
function findBlockByTitle(blocks: Block[], heading: string): Block | undefined {
  const target = heading.toLowerCase();

  for (const block of blocks) {
    const title = block.title.toLowerCase();
    if (title === target || title.startsWith(target)) {
      return block;
    }
    if (block.children) {
      const nested = findBlockByTitle(block.children, heading);
      if (nested) return nested;
    }
  }

  return undefined;
}
