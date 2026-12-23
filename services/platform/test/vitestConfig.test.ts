import { afterEach, expect, it, vi } from 'vitest';

afterEach(() => { vi.unstubAllEnvs(); vi.resetModules(); });

it.each([[undefined, 40_000], ['3', 120_000], ['100', 4_000_000]] as const)(
  'sets the default test and hook deadlines with capture scale %s', async (scale, timeout) => {
    vi.stubEnv('TONSWAP_CAPTURE_TIMEOUT_SCALE', scale);
    const { default: config, workTimeout } = await import('../vitest.config.js');
    expect(config.test?.testTimeout).toBe(timeout);
    expect(config.test?.hookTimeout).toBe(timeout);
    // A bound is twenty times the CPU time of the work it allows, times the scale.
    expect(workTimeout(6_000)).toBe(timeout * 3);
  });

it.each(['', '0', '1.5', '101'])('refuses an invalid capture timeout scale %j', async scale => {
  vi.stubEnv('TONSWAP_CAPTURE_TIMEOUT_SCALE', scale);
  await expect(import('../vitest.config.js')).rejects.toThrow('TONSWAP_CAPTURE_TIMEOUT_SCALE must be an integer from 1 to 100');
});
