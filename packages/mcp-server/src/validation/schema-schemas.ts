/**
 * Validation schemas for tag and property schema tools.
 * @module
 */

import { z } from "zod";
import { USER_PROPERTY_TYPES } from "@logseq-ai/core";

/**
 * Property types a caller may name. `text` is the Logseq UI's name for the
 * `default` type, so both are accepted.
 */
export const PROPERTY_TYPE_NAMES = [...USER_PROPERTY_TYPES, "text"] as const;

/** A tag or property, by title, ident or uuid. */
const ref = z.string().trim().min(1, "Must not be empty");

/** Several tags or properties. */
const refs = z.array(ref).optional();

const listOptions = {
  includeBuiltIn: z.boolean().optional(),
  includePlugin: z.boolean().optional(),
};

/** list_tags - all optional */
export const listTagsSchema = z.object(listOptions);

/** list_properties - all optional */
export const listPropertiesSchema = z.object(listOptions);

/** create_tag - title required */
export const createTagSchema = z.object({
  title: z.string().trim().min(1, "Tag title is required"),
  parents: refs,
  properties: refs,
  description: z.string().optional(),
});

/** update_tag - title and at least one change required */
export const updateTagSchema = z
  .object({
    title: z.string().trim().min(1, "Tag title or uuid is required"),
    addParents: refs,
    removeParents: refs,
    addProperties: refs,
    removeProperties: refs,
    description: z.string().optional(),
  })
  .refine(
    (data) =>
      data.description !== undefined ||
      [data.addParents, data.removeParents, data.addProperties, data.removeProperties].some(
        (list) => list && list.length > 0
      ),
    {
      message:
        "Nothing to change: pass addParents, removeParents, addProperties, removeProperties " +
        "or description",
    }
  );

const propertyType = z.enum(PROPERTY_TYPE_NAMES);
const cardinality = z.enum(["one", "many"]);

/** create_property - title and type required */
export const createPropertySchema = z
  .object({
    title: z.string().trim().min(1, "Property title is required"),
    type: propertyType,
    cardinality: cardinality.optional(),
    allowedTags: refs,
    description: z.string().optional(),
  })
  .refine((data) => !data.allowedTags?.length || data.type === "node", {
    message: "allowedTags only apply to node properties",
    path: ["allowedTags"],
  });

/** A change to allowed tags: set the list, or add and/or remove tags. */
const allowedTagsChange = z
  .object({
    set: refs,
    add: refs,
    remove: refs,
  })
  .refine((data) => data.set === undefined || (!data.add && !data.remove), {
    message: "Use either set, or add and/or remove - not both",
  })
  .refine((data) => data.set !== undefined || Boolean(data.add?.length || data.remove?.length), {
    message: "Pass set, add or remove",
  });

/** update_property - title and at least one change required */
export const updatePropertySchema = z
  .object({
    title: z.string().trim().min(1, "Property title, ident or uuid is required"),
    description: z.string().optional(),
    allowedTags: allowedTagsChange.optional(),
    cardinality: cardinality.optional(),
    type: propertyType.optional(),
  })
  .refine(
    (data) =>
      data.description !== undefined ||
      data.allowedTags !== undefined ||
      data.cardinality !== undefined ||
      data.type !== undefined,
    { message: "Nothing to change: pass description, allowedTags, cardinality or type" }
  );

/** delete_property - title required; force removes values first */
export const deletePropertySchema = z.object({
  title: z.string().trim().min(1, "Property title, ident or uuid is required"),
  force: z.boolean().optional(),
});

/**
 * add_tags / remove_tags - a target and at least one tag.
 *
 * @remarks
 * The target is a page title or a page or block uuid; core tells them apart.
 */
export const nodeTagsSchema = z.object({
  target: z.string().trim().min(1, "A page title or a page or block uuid is required"),
  tags: z.array(ref).min(1, "Pass at least one tag"),
});
