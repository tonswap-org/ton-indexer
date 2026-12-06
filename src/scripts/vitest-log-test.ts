import assert from 'node:assert/strict';
import { assertNoFailedOrSkippedTests } from './support/vitestLog';

// The passing Vitest 5 log of the Order recovery producer (web tests/wire/currentOrderLedgerRecovery.native.test.ts).
const passing = `
 RUN  v5.0.5 /work/tonswap_web

 ✓ tests/wire/currentOrderLedgerRecovery.native.test.ts (2 tests) 216332ms
   ✓ current production Hub Order recovery ledger boundaries (2)
     ✓ retains unfunded closure and exact failed T3 delivery recovery (default) 112782ms
     ✓ retains unfunded closure and exact failed T3 delivery recovery (x6) 103547ms

 Test Files  1 passed (1)
      Tests  2 passed (2)
   Start at  16:41:25
   Duration  219.63s (tests 99%, transform 1%)
`;
assertNoFailedOrSkippedTests(passing);
assertNoFailedOrSkippedTests(passing.replaceAll('failed T3 delivery', 'skipped T3 delivery'));

// Every report of a failed or skipped test, and any other line that says so, is still refused.
const refused: [string, string][] = [
  ['failed test', passing.replace('     ✓ retains unfunded closure and exact failed T3 delivery recovery (x6) 103547ms', '     × retains unfunded closure and exact failed T3 delivery recovery (x6) 103547ms')],
  ['skipped test', passing.replace('     ✓ retains unfunded closure and exact failed T3 delivery recovery (x6) 103547ms', '     ↓ retains unfunded closure (x6) [skipped]')],
  ['file with a skipped member', passing.replace('(2 tests) 216332ms', '(3 tests | 1 skipped) 216332ms')],
  ['group with a failed member', passing.replace('boundaries (2)', 'boundaries (2 | 1 failed)')],
  ['summary with a failure', passing.replace('Tests  2 passed (2)', 'Tests  1 failed | 1 passed (2)')],
  ['summary with a skip', passing.replace('Tests  2 passed (2)', 'Tests  2 passed | 1 skipped (3)')],
  ['failed test file', passing.replace(' ✓ tests/wire/', ' ❯ tests/wire/') + '\n FAIL  tests/wire/x.test.ts > y\nAssertionError: transfer failed\n'],
  ['stderr', `${passing}stderr | tests/wire/x.test.ts\nsend failed: exit code 1\n`],
];
for (const [name, log] of refused) assert.throws(() => assertNoFailedOrSkippedTests(log), /doesNotMatch|match/i, name);
console.log(`Vitest producer log: a passing test titled "failed" is accepted; ${refused.length} failed/skipped reports are refused`);
