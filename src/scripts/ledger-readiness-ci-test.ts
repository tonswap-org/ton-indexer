import assert from 'node:assert/strict';
import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { contractsReadinessValidator } from './ledger-readiness-test';

async function main() {
  const workflow = readFileSync(join(__dirname, '../../.github/workflows/ci.yml'), 'utf8');
  const jobs = workflow.split('\njobs:\n')[1].split(/^  ([\w-]+):\n/m);
  const job = (id: string): string => {
    const index = jobs.indexOf(id);
    assert(index > 0, `Missing CI job ${id}`);
    return jobs[index + 1];
  };
  assert.doesNotMatch(job('verify'), /secrets\.|tonswap-org\/tonswap_tolk/);
  assert.match(job('verify'), /INDEXER_READINESS_SUITE: indexer\s+run: npm test/);
  const trusted = job('contracts-validator');
  assert.match(trusted, /^    if: github\.event_name == 'push' \|\| github\.event\.pull_request\.head\.repo\.full_name == github\.repository$/m);
  assert.match(trusted, /environment: contracts-readiness/);
  assert.doesNotMatch(trusted, /continue-on-error/);
  assert.match(trusted, /ref: \$\{\{ github\.sha \}\}/);
  assert.match(trusted, /repository: tonswap-org\/tonswap_tolk\s+ref: \$\{\{ env\.TONSWAP_TOLK_REV \}\}/);
  assert.match(trusted, /TONSWAP_TOLK_REV: [0-9a-f]{40}\n/);
  assert.match(trusted, /HAS_CONTRACTS_KEY: \$\{\{ secrets\.TONSWAP_TOLK_DEPLOY_KEY != '' \}\}/);
  const keyCheck = trusted.match(/        run: \|\n([\s\S]*?)\n      - uses:/)?.[1];
  assert(keyCheck);
  for (const present of ['true', 'false']) {
    const check: SpawnSyncReturns<string> = spawnSync('bash', ['-eu', '-c', keyCheck], {
      env: { HAS_CONTRACTS_KEY: present }, encoding: 'utf8',
    });
    assert.equal(check.status, present === 'true' ? 0 : 1, check.stderr);
    if (present === 'false') assert.match(check.stdout, /^Contracts validation did not run because the read-only deploy key is missing\.[^\n]+。\n$/);
  }
  assert.match(trusted, /INDEXER_READINESS_SUITE: contracts\s+run: npm run test:ledger:readiness/);
  const required = job('contracts-readiness');
  assert.match(required, /needs: contracts-validator\s+if: always\(\)/);
  assert.match(required, /RESULT: \$\{\{ needs\.contracts-validator\.result \}\}/);
  assert.doesNotMatch(required, /continue-on-error/);
  const gate = required.split('        run: |\n')[1];
  assert(gate);
  for (const result of ['success', 'failure', 'cancelled', 'skipped']) {
    const check = spawnSync('bash', ['-eu', '-c', gate], { env: { ...process.env, RESULT: result }, encoding: 'utf8' });
    assert.equal(check.status, result === 'success' ? 0 : 1, `${result}: ${check.stderr}`);
    if (result === 'skipped') assert.match(check.stdout, /^Contracts validation did not run because fork pull requests[^\n]+。\n$/);
  }

  const absent = mkdtempSync(join(tmpdir(), 'tonswap-no-validator-'));
  const previous = process.env.INDEXER_READINESS_SUITE;
  try {
    delete process.env.INDEXER_READINESS_SUITE;
    await assert.rejects(contractsReadinessValidator(absent), /deploy\/ledgerAdmission\.ts/);
    process.env.INDEXER_READINESS_SUITE = 'contracts';
    await assert.rejects(contractsReadinessValidator(absent), /deploy\/ledgerAdmission\.ts/);
    process.env.INDEXER_READINESS_SUITE = 'indexer';
    assert.equal(await contractsReadinessValidator(absent), undefined);
    process.env.INDEXER_READINESS_SUITE = 'typo';
    await assert.rejects(contractsReadinessValidator(absent), /INDEXER_READINESS_SUITE/);
  } finally {
    if (previous === undefined) delete process.env.INDEXER_READINESS_SUITE;
    else process.env.INDEXER_READINESS_SUITE = previous;
    rmSync(absent, { recursive: true, force: true });
  }
}

void main().catch(error => { console.error(error); process.exitCode = 1; });
