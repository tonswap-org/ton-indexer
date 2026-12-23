import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { sha256, writeGzipJson } from './pool';
import { recordedPath } from '../support/recordedPath';
import type { WebNativePack } from './packWebNative';

/** The faucet producer's raw captures (runs/faucet/captures), in the order the web reads them. */
export const FAUCET_WORLDS = ['claim', 'certified-recovery', 'direct-recovery'] as const;
/** The indexer collector exports over them (collectors/<name>.json): the operation collector over the claim world, the
 * recovery collector over each recovery world and the proof-session collector over the direct one. */
export const FAUCET_COLLECTORS = { claim: 'faucet-collector', 'certified-recovery': 'faucet-certified-recovery-collector',
  'direct-recovery': 'faucet-direct-recovery-collector', 'proof-session': 'faucet-proof-session-collector' } as const;
const PROOF_CONFIGS = ['default', 'x6'];
const POOLED = ['transactions', 'currentAccounts', 'getters'] as const;

/** A producer run that finished with its sources unchanged; each named output is the file its receipt names. */
function run(dir: string, files: string[]) {
  const completion = JSON.parse(readFileSync(join(dir, 'completion.json'), 'utf8'));
  assert.equal(completion.exitCode, 0, `${dir}: completed`); assert.deepEqual(completion.changedSources, [], `${dir}: unchanged sources`);
  return Object.fromEntries(files.map(file => {
    const path = join(dir, 'captures', file), bytes = readFileSync(path), digest = sha256(bytes);
    assert.equal(completion.outputs.find((o: { path: string }) => o.path === `captures/${file}`)?.sha256, digest, `${file}: completion receipt`);
    return [file, { path, bytes, sha256: digest, value: JSON.parse(bytes.toString('utf8')) }];
  }));
}

/** Every transaction, current account and getter answer kept once in `pools`; each case names its own by index. */
function pool(capture: { cases: Record<string, unknown>[] }) {
  const pools = Object.fromEntries(POOLED.map(k => [k, [] as unknown[]])), seen = Object.fromEntries(POOLED.map(k => [k, new Map<string, number>()]));
  const cases = capture.cases.map(c => ({ ...c, ...Object.fromEntries(POOLED.map(k => [k, (c[k] as unknown[]).map(item => {
    const key = JSON.stringify(item);
    let index = seen[k].get(key);
    if (index === undefined) { index = pools[k].push(item) - 1; seen[k].set(key, index); }
    return index;
  })])) }));
  return { capture: { ...capture, cases }, pools };
}

/** What proof-originals.json.gz keeps of a direct world's unrecorded source failure (tonswap_web
 * tests/helpers/currentFaucetRecoveryFixture.ts faucetProofOriginal): the native proof session's input. */
const proofOriginal = ({ config, now, owner, faucet, tokens, recovery, configBoc, librariesBoc, currentAccounts, transactions }: any) =>
  ({ config, now, owner, faucet, tokens, recovery, configBoc, librariesBoc, currentAccounts, transactions });

/**
 * tonswap_web tests/fixtures/fresh-faucet (tests/helpers/currentFaucet*Fixture.ts) from the faucet producer
 * (tests/wire/currentFaucet.native.test.ts), the indexer collectors over its captures, and the faucet proof stage
 * (tests/wire/parity.t3-proof-session.test.ts over the direct world):
 * - native, recovery-native, direct-recovery-native .json.gz: the claim, certified and direct recovery captures, pooled;
 * - collector, recovery-collector, direct-recovery-collector, proof-session-collector .json.gz: the collector exports;
 * - recovery-quotes.json: the producer's quotes at each certified recovery case;
 * - proof-originals.json.gz: the direct world's unrecorded failures the proof stage ran on;
 * - proof-certificates.json.gz: the proof stage's certificate captures, default then x6.
 * Every file is an unchanged capture or export, or one pooled or projected without reserializing a cell.
 */
export function packWebFaucet(o: WebNativePack) {
  const out = join(o.web, 'tests/fixtures/fresh-faucet'), files: Record<string, string> = {};
  const captures = run(o.runs('faucet'), [...FAUCET_WORLDS.map(w => `${w}.json`), 'certified-recovery-quotes.json']);
  const capture = (world: typeof FAUCET_WORLDS[number]) => captures[`${world}.json`];
  const exported = (name: string, source: { path: string; sha256: string }) => {
    const path = join(o.root, 'collectors', `${name}.json`), bytes = readFileSync(path), value = JSON.parse(bytes.toString('utf8'));
    // Each export names the capture it collected over by digest (the proof-session export as `source`).
    assert.equal(value.captureSha256 ?? value.sourceSha256, source.sha256, `${name}: collected over ${source.path}`);
    return { path, sha256: sha256(bytes), value };
  };
  const collectors = {
    claim: exported(FAUCET_COLLECTORS.claim, capture('claim')),
    'certified-recovery': exported(FAUCET_COLLECTORS['certified-recovery'], capture('certified-recovery')),
    'direct-recovery': exported(FAUCET_COLLECTORS['direct-recovery'], capture('direct-recovery')),
    'proof-session': exported(FAUCET_COLLECTORS['proof-session'], capture('direct-recovery')),
  };
  // The proof stage ran on exactly this direct capture and its recovery collector export (its source lock names both).
  const proofRun = o.runs('faucet-proof'), lock = JSON.parse(readFileSync(join(proofRun, 'source-lock.json'), 'utf8'));
  for (const [input, source] of [['TONSWAP_FAUCET_DIRECT_CAPTURE', capture('direct-recovery')], ['TONSWAP_FAUCET_DIRECT_COLLECTOR', collectors['direct-recovery']]] as const)
    assert(lock.files.some((f: { snapshot?: string; sha256: string }) => f.snapshot?.startsWith(`source/inputs/${input}/`) && f.sha256 === source.sha256),
      `faucet-proof read ${input} ${source.path}`);
  const certificates = run(proofRun, PROOF_CONFIGS.map(config => `proof-certificate-${config}.json`));
  mkdirSync(out, { recursive: true });
  for (const [world, file] of [['claim', 'native'], ['certified-recovery', 'recovery-native'], ['direct-recovery', 'direct-recovery-native']] as const) {
    const c = capture(world);
    assert.equal(c.value.schema, 'tonswap-faucet-native-sandbox-v1', `${world}: a faucet capture`);
    files[`${file}.json.gz`] = writeGzipJson(join(out, `${file}.json.gz`), { schema: 'tonswap-faucet-native-pooled-v1', sourceSha256: c.sha256, ...pool(c.value) });
  }
  for (const [name, file] of [['claim', 'collector'], ['certified-recovery', 'recovery-collector'], ['direct-recovery', 'direct-recovery-collector'], ['proof-session', 'proof-session-collector']] as const)
    files[`${file}.json.gz`] = writeGzipJson(join(out, `${file}.json.gz`), collectors[name].value);
  const quotes = captures['certified-recovery-quotes.json'];
  assert.equal(quotes.value.captureSha256, capture('certified-recovery').sha256, 'quotes of the certified capture');
  assert.deepEqual(quotes.value.cases.map((q: { index: number }) => q.index), capture('certified-recovery').value.cases.map((_: unknown, i: number) => i), 'a quote per certified case');
  writeFileSync(join(out, 'recovery-quotes.json'), quotes.bytes); files['recovery-quotes.json'] = quotes.sha256;
  const direct = capture('direct-recovery'), originals = direct.value.cases.filter((c: { scenario: string }) => c.scenario === 'source-failure-unrecorded').map(proofOriginal);
  assert.deepEqual(originals.map((c: { config: string }) => c.config), PROOF_CONFIGS, 'an unrecorded direct failure per configuration');
  files['proof-originals.json.gz'] = writeGzipJson(join(out, 'proof-originals.json.gz'), { source: recordedPath(direct.path), sha256: direct.sha256,
    qualification: 'The unrecorded direct source failures of the native direct-recovery capture, unchanged: the native proof session input.', cases: originals });
  const proofs = PROOF_CONFIGS.map((config, i) => {
    const value = certificates[`proof-certificate-${config}.json`].value;
    assert.equal(value.config, config); assert.deepEqual(value.originalSource, originals[i], `proof-certificate-${config}: ran on this direct capture`);
    return value;
  });
  files['proof-certificates.json.gz'] = writeGzipJson(join(out, 'proof-certificates.json.gz'), proofs);
  return { cases: Object.fromEntries(FAUCET_WORLDS.map(w => [w, capture(w).value.cases.length])), files };
}
