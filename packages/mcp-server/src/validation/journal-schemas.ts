/**
 * Validation schemas for journal tools.
 * @module
 */

import { z } from "zod";
import { blockContent } from "./block-content.js";

// get_today - no params
export const getTodaySchema = z.object({});

// append_to_today - content required
export const appendToTodaySchema = z.object({
  content: blockContent,
});

// get_recent_journals - all optional
export const getRecentJournalsSchema = z.object({
  days: z.number().int().positive().optional(),
  includeContent: z.boolean().optional(),
});

// find_related_pages - pageName required
export const findRelatedPagesSchema = z.object({
  pageName: z.string().min(1, "Page name is required"),
});

// get_block_backlinks - uuid required
export const getBlockBacklinksSchema = z.object({
  uuid: z.string().min(1, "UUID is required"),
});
