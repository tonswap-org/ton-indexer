import { configDefaults, defineConfig } from 'vitest/config';

/** How many times its CPU time a test may take on the hosts the gates run on. On the shared 16-core host at load
 * ~950 (2026-12-19) platform tests took up to 9 times their CPU time (test/launchpadAutomaticPage, 1.5 s of CPU, in
 * 12.9 s); twice that leaves room for the busiest moments. */
const HOST_SLOWDOWN = 20;

/** The time to allow work that spends `cpuMilliseconds` of CPU on an idle core: HOST_SLOWDOWN times that, times
 * TONSWAP_CAPTURE_TIMEOUT_SCALE (an integer from 1 to 100, default 1) on a slower host. A timeout is there to stop
 * work that hangs; sized from the work, it does not fail work that is only slow. */
export function workTimeout(cpuMilliseconds: number): number {
  const scale = process.env.TONSWAP_CAPTURE_TIMEOUT_SCALE ?? '1';
  if (!/^(?:[1-9][0-9]?|100)$/.test(scale)) throw Error('TONSWAP_CAPTURE_TIMEOUT_SCALE must be an integer from 1 to 100');
  return cpuMilliseconds * HOST_SLOWDOWN * Number(scale);
}

export default defineConfig({
  test: {
    fsModuleCache: false,
    globalSetup: ['test/globalSetup.ts'],
    // These need Lean: npm run test:lean.
    exclude: [...configDefaults.exclude, 'test/formal/**'],
    // A test or hook without a bound of its own spends at most 1.5 s of CPU (measured 2026-12-20: the heaviest are
    // test/launchpadAutomaticPage at 1.4-1.5 s and schemaShape's refusals at 1.2-1.3 s; a hook that copies the
    // migrated database spends under 0.9 s). 2 s leaves room for CPU time that varies with the cores a run lands on.
    // Heavier work states its own CPU with workTimeout.
    testTimeout: workTimeout(2_000),
    hookTimeout: workTimeout(2_000),
  },
});
