import { defineConfig } from 'vitest/config';
import config from './vitest.config.js';

/** `npm run test:lean`: the proofs against the real database and library functions, and against changed sources. They need Lean. */
export default defineConfig({ test: { ...config.test, include: ['test/formal/*.test.ts'], exclude: ['node_modules/**'] } });
