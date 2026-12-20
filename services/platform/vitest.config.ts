import { defineConfig } from 'vitest/config';

export function scaledHookTimeout(milliseconds: number): number {
  const scale = process.env.TONSWAP_CAPTURE_TIMEOUT_SCALE ?? '1';
  if (!/^(?:[1-9][0-9]?|100)$/.test(scale)) throw Error('TONSWAP_CAPTURE_TIMEOUT_SCALE must be an integer from 1 to 100');
  return milliseconds * Number(scale);
}

export default defineConfig({
  test: {
    fsModuleCache: false,
    globalSetup: ['test/globalSetup.ts'],
    hookTimeout: scaledHookTimeout(10_000),
  },
});
