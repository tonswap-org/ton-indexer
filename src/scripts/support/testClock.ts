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
