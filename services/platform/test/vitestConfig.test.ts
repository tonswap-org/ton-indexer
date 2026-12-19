import { afterEach, expect, it, vi } from 'vitest';

afterEach(() => { vi.unstubAllEnvs(); vi.resetModules(); });

it.each([[undefined, 10_000], ['3', 30_000], ['100', 1_000_000]] as const)(
  'sets the default hook deadline with capture scale %s', async (scale, timeout) => {
    vi.stubEnv('TONSWAP_CAPTURE_TIMEOUT_SCALE', scale);
    const { default: config } = await import('../vitest.config.js');
    expect(config.test?.hookTimeout).toBe(timeout);
  });

it.each(['', '0', '1.5', '101'])('refuses an invalid capture timeout scale %j', async scale => {
  vi.stubEnv('TONSWAP_CAPTURE_TIMEOUT_SCALE', scale);
  await expect(import('../vitest.config.js')).rejects.toThrow('TONSWAP_CAPTURE_TIMEOUT_SCALE must be an integer from 1 to 100');
});
