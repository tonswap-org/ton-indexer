import assert from 'node:assert/strict';

/**
 * A native web producer's Vitest log reports no failed or skipped test. Every line is searched for "failed" or
 * "skipped" except a passing line without a count annotation (`✓ <title> <ms>`): Vitest 5's default reporter lists
 * every slow passing test by title, and a passing test's title may itself say "failed" (a failed sale's refund, a
 * failed T3 delivery's recovery). A failed test is listed with `×`, a skipped one with `↓`, a file or group with
 * skipped or failed members carries `| <n> skipped` or `| <n> failed`, and the summary lines count both; all of
 * those lines are still searched.
 */
export function assertNoFailedOrSkippedTests(log: string) {
  assert.doesNotMatch(log.replace(/^[ \t]*✓ [^|\n]*$/gm, ''), /\b(?:failed|skipped)\b/i);
}
