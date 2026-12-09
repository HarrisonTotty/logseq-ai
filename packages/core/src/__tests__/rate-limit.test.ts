import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { LogseqClient } from "../logseq-client.js";
import {
  DEFAULT_MIN_REQUEST_INTERVAL_MS,
  RequestGate,
  normalizeRequestInterval,
} from "../request-gate.js";
import { mockPage } from "./mocks.js";

/** One request as seen by {@link recordingFetch}. */
interface Sent {
  method: string;
  args: unknown[];
  /** Fake-clock time the request was sent at. */
  at: number;
}

/**
 * A fetch stub that records when each request was sent.
 *
 * @param failFirst - How many leading requests whose first argument is
 * `"flaky"` should fail as dropped connections (which the client retries)
 */
function recordingFetch(failFirst = 0) {
  const sent: Sent[] = [];
  let flakyFailures = 0;
  const fetchImpl = async (_url: string, options?: RequestInit): Promise<Response> => {
    const body = JSON.parse(options?.body as string) as { method: string; args: unknown[] };
    sent.push({ method: body.method, args: body.args, at: performance.now() });
    if (body.args[0] === "flaky" && flakyFailures < failFirst) {
      flakyFailures += 1;
      throw new TypeError("fetch failed");
    }
    return new Response(JSON.stringify(mockPage), { status: 200 });
  };
  return { sent, fetchImpl };
}

/** Send times relative to the first request, so tests read as offsets. */
function offsets(sent: Sent[]): number[] {
  const first = sent[0]?.at ?? 0;
  return sent.map((s) => s.at - first);
}

describe("request pacing", () => {
  let originalFetch: typeof global.fetch;

  beforeEach(() => {
    vi.useFakeTimers();
    originalFetch = global.fetch;
  });

  afterEach(() => {
    global.fetch = originalFetch;
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  describe("RequestGate", () => {
    it("releases concurrent callers one interval apart, in arrival order", async () => {
      const gate = new RequestGate(100);
      const released: string[] = [];

      const all = Promise.all(
        ["a", "b", "c"].map(async (name) => {
          await gate.acquire();
          released.push(name);
        })
      );

      await vi.advanceTimersByTimeAsync(0);
      expect(released).toEqual(["a"]);
      await vi.advanceTimersByTimeAsync(99);
      expect(released).toEqual(["a"]);
      await vi.advanceTimersByTimeAsync(1);
      expect(released).toEqual(["a", "b"]);
      await vi.advanceTimersByTimeAsync(100);
      expect(released).toEqual(["a", "b", "c"]);
      await all;
    });

    it("lets a caller through at once after an idle interval", async () => {
      const gate = new RequestGate(100);
      await gate.acquire();
      await vi.advanceTimersByTimeAsync(150);

      let released = false;
      void gate.acquire().then(() => (released = true));
      await vi.advanceTimersByTimeAsync(0);

      expect(released).toBe(true);
    });

    it("only makes a caller wait out the rest of the interval", async () => {
      const gate = new RequestGate(100);
      await gate.acquire();
      await vi.advanceTimersByTimeAsync(60);

      let released = false;
      void gate.acquire().then(() => (released = true));
      await vi.advanceTimersByTimeAsync(39);
      expect(released).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(released).toBe(true);
    });

    it("does not delay anyone when disabled", async () => {
      const gate = new RequestGate(0);
      let released = 0;
      await Promise.all([1, 2, 3].map(() => gate.acquire().then(() => (released += 1))));

      expect(released).toBe(3);
      expect(vi.getTimerCount()).toBe(0);
    });
  });

  describe("normalizeRequestInterval", () => {
    it.each([
      [undefined, DEFAULT_MIN_REQUEST_INTERVAL_MS],
      [250, 250],
      [0, 0],
      [-5, 0],
      [Number.NaN, DEFAULT_MIN_REQUEST_INTERVAL_MS],
      [Number.POSITIVE_INFINITY, DEFAULT_MIN_REQUEST_INTERVAL_MS],
    ])("maps %s to %s", (input, expected) => {
      expect(normalizeRequestInterval(input)).toBe(expected);
    });

    it("defaults to a modest interval", () => {
      expect(DEFAULT_MIN_REQUEST_INTERVAL_MS).toBe(100);
    });
  });

  describe("LogseqClient", () => {
    it("spaces concurrent calls by the configured interval", async () => {
      const { sent, fetchImpl } = recordingFetch();
      global.fetch = fetchImpl as typeof fetch;
      const client = new LogseqClient({ minRequestIntervalMs: 100 });

      const calls = Promise.all([client.getPage("a"), client.getPage("b"), client.getPage("c")]);

      await vi.advanceTimersByTimeAsync(0);
      expect(sent).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(99);
      expect(sent).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(sent).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(100);
      expect(sent).toHaveLength(3);

      const results = await calls;
      expect(results.every((r) => r.success)).toBe(true);
      expect(sent.map((s) => s.args[0])).toEqual(["a", "b", "c"]);
      expect(offsets(sent)).toEqual([0, 100, 200]);
    });

    it("paces back-to-back sequential calls too", async () => {
      const { sent, fetchImpl } = recordingFetch();
      global.fetch = fetchImpl as typeof fetch;
      const client = new LogseqClient({ minRequestIntervalMs: 100 });

      const run = (async () => {
        await client.getPage("a");
        await client.getPage("b");
      })();
      await vi.advanceTimersByTimeAsync(100);
      await run;

      expect(offsets(sent)).toEqual([0, 100]);
    });

    it("applies the default interval when none is configured", async () => {
      const { sent, fetchImpl } = recordingFetch();
      global.fetch = fetchImpl as typeof fetch;
      const client = new LogseqClient();

      const calls = Promise.all([client.getPage("a"), client.getPage("b")]);
      await vi.advanceTimersByTimeAsync(DEFAULT_MIN_REQUEST_INTERVAL_MS);
      await calls;

      expect(offsets(sent)).toEqual([0, DEFAULT_MIN_REQUEST_INTERVAL_MS]);
    });

    it("sends everything at once when the interval is 0", async () => {
      const { sent, fetchImpl } = recordingFetch();
      global.fetch = fetchImpl as typeof fetch;
      const client = new LogseqClient({ minRequestIntervalMs: 0 });

      await Promise.all([client.getPage("a"), client.getPage("b"), client.getPage("c")]);

      expect(offsets(sent)).toEqual([0, 0, 0]);
    });

    it("paces a retry even when its backoff is shorter than the interval", async () => {
      const { sent, fetchImpl } = recordingFetch(1);
      global.fetch = fetchImpl as typeof fetch;
      const client = new LogseqClient({ minRequestIntervalMs: 100, retryBaseDelayMs: 0 });

      const call = client.getPage("flaky");
      await vi.advanceTimersByTimeAsync(100);
      const result = await call;

      expect(result.success).toBe(true);
      expect(offsets(sent)).toEqual([0, 100]);
    });

    it("queues a retry behind calls already waiting for a turn", async () => {
      const { sent, fetchImpl } = recordingFetch(1);
      global.fetch = fetchImpl as typeof fetch;
      const client = new LogseqClient({ minRequestIntervalMs: 100, retryBaseDelayMs: 0 });

      const flaky = client.getPage("flaky");
      const other = client.getPage("other");
      await vi.advanceTimersByTimeAsync(200);
      await Promise.all([flaky, other]);

      expect(sent.map((s) => s.args[0])).toEqual(["flaky", "other", "flaky"]);
      expect(offsets(sent)).toEqual([0, 100, 200]);
    });

    it("shares one gate across every method of a client", async () => {
      const { sent, fetchImpl } = recordingFetch();
      global.fetch = fetchImpl as typeof fetch;
      const client = new LogseqClient({ minRequestIntervalMs: 100 });

      const calls = Promise.all([client.getPage("a"), client.query("[:find ?e :where [?e]]")]);
      await vi.advanceTimersByTimeAsync(100);
      await calls;

      expect(sent.map((s) => s.method)).toEqual([
        "logseq.Editor.getPage",
        "logseq.DB.datascriptQuery",
      ]);
      expect(offsets(sent)).toEqual([0, 100]);
    });

    it("starts the request timeout only once a call leaves the queue", async () => {
      const { fetchImpl } = recordingFetch();
      global.fetch = fetchImpl as typeof fetch;
      const timeoutSpy = vi.spyOn(AbortSignal, "timeout");
      const client = new LogseqClient({ minRequestIntervalMs: 100, timeoutMs: 50 });

      const calls = Promise.all([client.getPage("a"), client.getPage("b")]);
      await vi.advanceTimersByTimeAsync(0);
      // The second call has been queued for 0ms of its 100ms wait; a timeout
      // armed now would expire (50ms) before it is even sent.
      expect(timeoutSpy).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(100);
      expect(timeoutSpy).toHaveBeenCalledTimes(2);

      const results = await calls;
      expect(results.every((r) => r.success)).toBe(true);
    });
  });
});
