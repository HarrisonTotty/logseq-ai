/**
 * Validation schemas for template tools.
 * @module
 */

import { z } from "zod";
import { blockContentFragment } from "./block-content.js";

/**
 * Values substituted for `{{placeholder}}` occurrences.
 *
 * @remarks
 * Substitution is textual, so a value carrying unsupported markup lands in the
 * rendered block just as it would if it had been written there directly.
 */
const variables = z.record(z.string(), blockContentFragment).optional();

/** list_templates - no params */
export const listTemplatesSchema = z.object({});

/** get_template - name required */
export const getTemplateSchema = z.object({
  name: z.string().min(1, "Template name is required"),
});

/** create_page_from_template - pageName and template required */
export const createPageFromTemplateSchema = z.object({
  pageName: z.string().min(1, "Page name is required"),
  template: z.string().min(1, "Template name is required"),
  variables,
});

/** create_blocks_from_template - pageName and template required */
export const createBlocksFromTemplateSchema = z
  .object({
    pageName: z.string().min(1, "Page name is required"),
    template: z.string().min(1, "Template name is required"),
    insertPosition: z.enum(["append", "prepend", "under-heading"]).optional(),
    heading: z.string().optional(),
    variables,
  })
  .refine((data) => data.insertPosition !== "under-heading" || Boolean(data.heading), {
    message: "heading is required when insertPosition is 'under-heading'",
    path: ["heading"],
  });
