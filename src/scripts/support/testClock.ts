/** Holds `Date.now` at one instant until the test moves it, so verdicts about wall-clock windows (the one-second
 * process head, the 30-second freshness bound) depend on what the test does and not on how fast the host runs it.
 * Timers and `performance.now` keep the host's time. */
export function holdWallClock(at = Date.now()) {
  const host = Date.now;
  let now = at;
  Date.now = () => now;
  return {
    now: () => now,
    /** Moves the held clock forward, as that much time passing would. */
    advance(ms: number) { now += ms; },
    release() { Date.now = host; },
  };
}

/** Holds `performance.now` at one instant until released, so a budget computed from two of its readings (a deadline
 * and the time left before it) does not shrink when the host stalls between the readings. The instant is a whole
 * millisecond, so such a budget is exact (`at + 400 - at` is 399.99999999999994 for some fractional `at`). Timers keep
 * the host's time. */
export function holdMonotonicClock(at = Math.floor(performance.now())) {
  performance.now = () => at;
  return { release() { delete (performance as { now?: unknown }).now; } };
}

/** Starts work, such as a lite query, on a held `performance.now`: what it reads before it first waits (the query's
 * deadline, the time left before it) is read at one instant, so a host stall there cannot spend its budget before its
 * first request. Use it where a test needs that request sent; the clock is the host's again once `start` returns. */
export function startOnHeldClock<T>(start: () => T): T {
  const clock = holdMonotonicClock();
  try { return start(); } finally { clock.release(); }
}
