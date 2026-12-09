/**
 * Default minimum spacing between the starts of two API requests, in
 * milliseconds.
 *
 * @remarks
 * Modest on purpose: 100 ms caps a client at ten requests a second, which is
 * enough to keep a burst of tool calls from piling onto Logseq's renderer while
 * adding little latency to the handful of calls a typical tool makes.
 */
export const DEFAULT_MIN_REQUEST_INTERVAL_MS = 100;

/**
 * Normalizes a configured request interval.
 *
 * @remarks
 * Mirrors how `maxRetries` is treated: a negative value means "off", like `0`.
 * A non-finite value (`NaN` from a bad parse, `Infinity`) is a caller bug
 * rather than a request to disable pacing, so it falls back to the default
 * instead of silently removing the protection.
 *
 * @internal
 */
export function normalizeRequestInterval(intervalMs: number | undefined): number {
  if (intervalMs === undefined || !Number.isFinite(intervalMs)) {
    return DEFAULT_MIN_REQUEST_INTERVAL_MS;
  }
  return Math.max(0, intervalMs);
}

/**
 * Serial gate that spaces out request start times by a minimum interval.
 *
 * @remarks
 * Every {@link RequestGate.acquire} call joins one FIFO chain, and a caller is
 * released only once the previous caller has been released and `intervalMs`
 * has passed since then. That is what makes the limit hold across concurrent
 * callers: a per-caller `sleep(intervalMs)` would let N callers that arrive
 * together sleep in parallel and then fire together.
 *
 * Spacing is measured from the previous caller's actual release, not from a
 * precomputed slot, so a timer that fires late (a busy event loop) delays the
 * callers behind it instead of letting them catch up in a burst.
 *
 * Time comes from `performance.now()`, which is monotonic: a wall-clock step
 * backwards must not stall the queue until the clock catches up.
 *
 * The gate limits how often requests *start*, not how many are in flight; a
 * slow request does not hold up the next one beyond the interval.
 *
 * @internal
 */
export class RequestGate {
  private readonly intervalMs: number;
  /** Release time of the most recent caller, from `performance.now()`. */
  private lastRelease = Number.NEGATIVE_INFINITY;
  /** Settles when the most recently queued caller has been released. */
  private tail: Promise<void> = Promise.resolve();

  /** @param intervalMs - Minimum spacing in ms; `0` or less disables the gate. */
  constructor(intervalMs: number) {
    this.intervalMs = intervalMs;
  }

  /**
   * Waits until the caller may start its request.
   *
   * @remarks
   * Callers are released in the order they called `acquire`. With the gate
   * disabled this returns at once, so `0` restores unpaced behaviour exactly.
   */
  acquire(): Promise<void> {
    if (this.intervalMs <= 0) return Promise.resolve();

    const turn = this.tail.then(async () => {
      // Node measures timers against libuv's cached loop time, so one can fire
      // up to a millisecond early; re-check so the interval is a strict floor.
      for (;;) {
        const wait = this.lastRelease + this.intervalMs - performance.now();
        if (wait <= 0) break;
        await new Promise<void>((resolve) => setTimeout(resolve, Math.ceil(wait)));
      }
      this.lastRelease = performance.now();
    });
    this.tail = turn;
    return turn;
  }
}
