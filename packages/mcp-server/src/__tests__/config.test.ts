/**
 * Tests for reading the client configuration from the environment.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { DEFAULT_MIN_REQUEST_INTERVAL_MS, LogseqClient } from "@logseq-ai/core";
import { clientConfigFromEnv } from "../config.js";

describe("clientConfigFromEnv", () => {
  it("falls back to the local API URL and leaves other defaults to the client", () => {
    expect(clientConfigFromEnv({})).toEqual({ baseUrl: "http://localhost:12315" });
  });

  it("reads the URL and token", () => {
    const config = clientConfigFromEnv({
      LOGSEQ_API_URL: "http://logseq:9999",
      LOGSEQ_API_TOKEN: "secret",
    });

    expect(config.baseUrl).toBe("http://logseq:9999");
    expect(config.token).toBe("secret");
  });

  it("reads LOGSEQ_MAX_RETRIES and ignores a non-numeric value", () => {
    expect(clientConfigFromEnv({ LOGSEQ_MAX_RETRIES: "5" }).maxRetries).toBe(5);
    expect(clientConfigFromEnv({ LOGSEQ_MAX_RETRIES: "two" })).not.toHaveProperty("maxRetries");
  });

  describe("LOGSEQ_MIN_REQUEST_INTERVAL_MS", () => {
    it("sets the request interval", () => {
      const config = clientConfigFromEnv({ LOGSEQ_MIN_REQUEST_INTERVAL_MS: "250" });
      expect(config.minRequestIntervalMs).toBe(250);
    });

    it("passes 0 through so pacing can be switched off", () => {
      const config = clientConfigFromEnv({ LOGSEQ_MIN_REQUEST_INTERVAL_MS: "0" });
      expect(config.minRequestIntervalMs).toBe(0);
    });

    it.each(["", "fast", "ms100"])("ignores %j and keeps the client default", (value) => {
      const config = clientConfigFromEnv({ LOGSEQ_MIN_REQUEST_INTERVAL_MS: value });
      expect(config).not.toHaveProperty("minRequestIntervalMs");
    });
  });

  // End to end: the parsed config must actually reach the client's gate.
  describe("pacing of a client built from the environment", () => {
    let originalFetch: typeof global.fetch;
    let sentAt: number[];

    beforeEach(() => {
      vi.useFakeTimers();
      originalFetch = global.fetch;
      sentAt = [];
      global.fetch = (async () => {
        sentAt.push(performance.now());
        return new Response(JSON.stringify(null), { status: 200 });
      }) as typeof fetch;
    });

    afterEach(() => {
      global.fetch = originalFetch;
      vi.useRealTimers();
    });

    const sendThree = async (env: NodeJS.ProcessEnv): Promise<number[]> => {
      const client = new LogseqClient(clientConfigFromEnv(env));
      const calls = Promise.all([client.getPage("a"), client.getPage("b"), client.getPage("c")]);
      await vi.advanceTimersByTimeAsync(10_000);
      await calls;
      const first = sentAt[0] ?? 0;
      return sentAt.map((t) => t - first);
    };

    it("paces by the default interval when the variable is unset", async () => {
      const d = DEFAULT_MIN_REQUEST_INTERVAL_MS;
      expect(await sendThree({})).toEqual([0, d, 2 * d]);
    });

    it("paces by the configured interval", async () => {
      expect(await sendThree({ LOGSEQ_MIN_REQUEST_INTERVAL_MS: "250" })).toEqual([0, 250, 500]);
    });

    it("does not pace when the variable is 0", async () => {
      expect(await sendThree({ LOGSEQ_MIN_REQUEST_INTERVAL_MS: "0" })).toEqual([0, 0, 0]);
    });
  });
});
