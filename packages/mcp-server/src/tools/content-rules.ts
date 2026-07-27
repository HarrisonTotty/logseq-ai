/**
 * The block-content rules, phrased for the model reading the tool schema.
 *
 * @remarks
 * Kept next to the tool definitions rather than in the validator because this
 * is guidance, not enforcement - `validation/block-content.ts` is what actually
 * rejects a call. Both exist because Logseq stores unsupported markup verbatim:
 * the write succeeds and the graph is quietly wrong, so it is worth saying up
 * front as well as catching after the fact.
 *
 * @module
 */

export const CONTENT_RULES =
  "Content rules: one logical unit per block (no markdown list markers, no second heading); " +
  "no 'TODO ' prefix (use create_task) and no [#A] priority markup (use set_task_priority); " +
  "no 'key:: value' text (use 'properties'); no [[Page|label]] - write [label]([[Page]]).";
