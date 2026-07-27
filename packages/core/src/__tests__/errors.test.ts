/**
 * Tests for the error types.
 *
 * These messages are what a user sees when something goes wrong, so the
 * formatting is part of the interface rather than an implementation detail.
 */

import { describe, it, expect } from "vitest";
import {
  LogseqError,
  LogseqApiError,
  LogseqConnectionError,
  LogseqNotFoundError,
  LogseqValidationError,
  isLogseqError,
  formatError,
} from "../errors.js";

describe("LogseqError", () => {
  it("returns the bare message when there is no context", () => {
    expect(new LogseqError("something broke").toDetailedString()).toBe("something broke");
  });

  it("returns the bare message when context is empty", () => {
    expect(new LogseqError("something broke", {}).toDetailedString()).toBe("something broke");
  });

  it("appends context as indented JSON values", () => {
    const detailed = new LogseqError("something broke", {
      page: "Ada",
      count: 3,
    }).toDetailedString();
    expect(detailed).toBe('something broke\nContext:\n  page: "Ada"\n  count: 3');
  });

  it("is an Error with a name", () => {
    const error = new LogseqError("x");
    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe("LogseqError");
  });
});

describe("LogseqApiError", () => {
  it("builds an HTTP error carrying the status", () => {
    const error = LogseqApiError.fromHttpError("logseq.Editor.getPage", 500, "Internal Error");
    expect(error.name).toBe("LogseqApiError");
    expect(error.statusCode).toBe(500);
    expect(error.method).toBe("logseq.Editor.getPage");
    expect(error.message).toBe("Logseq API error: 500 Internal Error");
    expect(error.toDetailedString()).toContain("Internal Error");
  });

  it("builds a method error with no status code", () => {
    const error = LogseqApiError.fromMethodError("logseq.Editor.getPage", "boom");
    expect(error.statusCode).toBeUndefined();
    expect(error.message).toBe("Logseq API method failed: boom");
    expect(error.toDetailedString()).toContain("logseq.Editor.getPage");
  });
});

describe("LogseqConnectionError", () => {
  it("names the URL and the underlying cause", () => {
    const cause = new Error("ECONNREFUSED");
    const error = LogseqConnectionError.fromNetworkError("http://localhost:12315", cause);
    expect(error.url).toBe("http://localhost:12315");
    expect(error.cause).toBe(cause);
    expect(error.message).toBe(
      "Failed to connect to Logseq at http://localhost:12315: ECONNREFUSED"
    );
  });
});

describe("LogseqNotFoundError", () => {
  it.each(["page", "block", "graph", "task", "template"] as const)(
    "reports a missing %s",
    (kind) => {
      const error = new LogseqNotFoundError(kind, "Ada");
      expect(error.message).toBe(`${kind} not found: Ada`);
      expect(error.resourceType).toBe(kind);
      expect(error.identifier).toBe("Ada");
    }
  );
});

describe("LogseqValidationError", () => {
  it("carries the offending field and value", () => {
    const error = new LogseqValidationError("bad uuid", "uuid", 42);
    expect(error.field).toBe("uuid");
    expect(error.value).toBe(42);
    expect(error.toDetailedString()).toContain('field: "uuid"');
  });
});

describe("isLogseqError", () => {
  it.each([
    ["a LogseqError", new LogseqError("x"), true],
    ["a subclass", new LogseqNotFoundError("page", "Ada"), true],
    ["a plain Error", new Error("x"), false],
    ["a string", "x", false],
    ["null", null, false],
  ])("returns %s -> %s", (_label, value, expected) => {
    expect(isLogseqError(value)).toBe(expected);
  });
});

describe("formatError", () => {
  it("uses the detailed form for a LogseqError", () => {
    expect(formatError(new LogseqError("broke", { page: "Ada" }))).toContain("Context:");
  });

  it("uses the message for a plain Error", () => {
    expect(formatError(new Error("network down"))).toBe("network down");
  });

  it("stringifies anything else", () => {
    expect(formatError("just a string")).toBe("just a string");
    expect(formatError(42)).toBe("42");
  });
});
