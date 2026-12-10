/**
 * The web's tax corpora, from this run's captures (run in its own process by packWeb, after the indexer loaders this
 * reads through were re-pinned):
 * - tests/fixtures/currentTaxDlmm.json: owner-ledger events of the spot, liquidity, farm, order and route captures (its
 *   marketSwapDelivered case is packWebTaxMarket's, added after this);
 * - tests/fixtures/taxCurrentProducts.json: owner-ledger events of the Options, Perps, Launchpad and T3 captures.
 * Each case is the one event of projectOwnerLedger over its capture whose product record has the case's kind, outcome
 * (or T3 stage) and query id. Every event of each projection meets the web's identity rule: each token debit names the
 * outgoing message that carries exactly its amount. Usage: tsx packWebTax.ts <web checkout> <run directory>
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Address } from '@ton/core';
import { currentDlmmFixtureBinding } from '../support/currentDlmmFixture';
import { assertCurrentDlmmBuckets, currentDlmmLedgerInput, currentDlmmRouteBinding } from '../support/currentDlmmLedger';
import { currentLaunchpadCaptures } from '../support/currentLaunchpadCaptures';
import { currentLaunchpadProjectionFixture } from '../support/currentLaunchpadFixture';
import { currentOptionsProjectionFixture } from '../support/currentOptionsFixture';
import { currentPerpsProjectionFixture } from '../support/currentPerpsFixture';
import { currentT3MintFixture } from '../support/currentT3Fixture';
import { assertPhysicalMovementEvidence } from '../support/ledgerMovementEvidence';
import { perpsCaptureBinding } from '../ledger-current-perps-test';
import { currentLaunchpadBindingFromManifest } from '../../ledger/currentLaunchpadProof';
import { verifyCurrentT3Transaction } from '../../ledger/currentDlmmPhysical';
import { projectOwnerLedger } from '../../ledger/project';
import type { ProjectionInput } from '../../ledger/project';
import { sha256 } from './pool';

const COMMAND = 'ton-indexer npm run recapture (src/scripts/recapture/packWebTax.ts)';
const plain = (v: unknown) => JSON.parse(JSON.stringify(v, (_key, x) => typeof x === 'bigint' ? x.toString() : x));

/** A producer capture the run's completion receipt names, with its digest. */
function runCapture(root: string, producer: string, file: string) {
  const run = join(root, 'runs', producer), completion = JSON.parse(readFileSync(join(run, 'completion.json'), 'utf8'));
  assert.equal(completion.exitCode, 0, `${producer}: completed`); assert.deepEqual(completion.changedSources, [], `${producer}: unchanged sources`);
  const bytes = readFileSync(join(run, 'captures', file)), digest = sha256(bytes);
  assert.equal(completion.outputs.find((o: { path: string }) => o.path === `captures/${file}`)?.sha256, digest, `${producer}/${file}: completion receipt`);
  return { file: `${producer}/captures/${file}`, sha256: digest, capture: JSON.parse(bytes.toString('utf8')) };
}
/** The one event of `events` that `match` accepts. */
function only(label: string, events: readonly any[], match: (event: any) => boolean) {
  const found = events.filter(match);
  assert.equal(found.length, 1, `${label}: ${found.length} matching events of ${events.length}`);
  return found[0];
}

type DlmmCase = { producer: string; file: string; kind: string; queryId: string; outcome: string; stage?: string; pendingRoute?: true };
/** The DLMM cases: a spot swap delivered and refunded; a removal delivered after its T3WalletRecord retry, the two seed
 * deposits of that world and the removal still waiting in its record; a refused deposit; a farm's creation, claim and
 * refund; a filled order; a delivered route, the same route before its output reaches the owner, and a route refunded at
 * each hop. */
const DLMM: Record<string, DlmmCase> = {
  swapDelivered: { producer: 'spot', file: 'spot-0-success-default.json', kind: 'swap', queryId: '700', outcome: 'delivered' },
  swapRefunded: { producer: 'spot', file: 'spot-0-refund-default.json', kind: 'swap', queryId: '701', outcome: 'refunded' },
  remove: { producer: 'liquidity', file: 'remove-retry-record-delivered-default.json', kind: 'remove', queryId: '501', outcome: 'delivered' },
  seed0: { producer: 'liquidity', file: 'remove-retry-record-delivered-default.json', kind: 'add', queryId: '90', outcome: 'accepted' },
  seed1: { producer: 'liquidity', file: 'remove-retry-record-delivered-default.json', kind: 'add', queryId: '91', outcome: 'accepted' },
  removePending: { producer: 'liquidity', file: 'remove-retry-record-failed-default.json', kind: 'remove', queryId: '501', outcome: 'unresolved' },
  addRefunded: { producer: 'liquidity', file: 'add-refused-1-default.json', kind: 'add', queryId: '202', outcome: 'refunded' },
  farmCreate: { producer: 'liquidity', file: 'farm-create-default.json', kind: 'farm-create', queryId: '301', outcome: 'accepted' },
  farmClaim: { producer: 'liquidity', file: 'farm-claim-default.json', kind: 'farm-action', queryId: '303', outcome: 'delivered' },
  farmRefund: { producer: 'liquidity', file: 'farm-refund-default.json', kind: 'farm-action', queryId: '306', outcome: 'delivered' },
  order: { producer: 'order', file: 'order-0-filled-default.json', kind: 'order', queryId: '1001', outcome: 'delivered' },
  routeDelivered: { producer: 'route', file: 'route-success-default.json', kind: 'swap', queryId: '3000', outcome: 'delivered', stage: 'delivered' },
  routePending: { producer: 'route', file: 'route-success-default.json', kind: 'swap', queryId: '3000', outcome: 'unresolved', stage: 'pending', pendingRoute: true },
  routeFirstRefunded: { producer: 'route', file: 'route-first-refund-default.json', kind: 'swap', queryId: '3001', outcome: 'refunded', stage: 'first-refunded' },
  routeSecondRefunded: { producer: 'route', file: 'route-second-refund-default.json', kind: 'swap', queryId: '3002', outcome: 'refunded', stage: 'second-refunded' },
};

async function packDlmm(root: string, indexer: string) {
  const projections = new Map<string, Promise<{ input: ProjectionInput; events: any[] }>>(), cases: Record<string, unknown> = {};
  const project = (key: string, binding: any, owner: string, transactions: any[]) => {
    if (!projections.has(key)) {
      const input = currentDlmmLedgerInput(binding, owner, transactions);
      projections.set(key, projectOwnerLedger(input).then(p => { assertPhysicalMovementEvidence(key, input, p.events); return { input, events: p.events }; }));
    }
    return projections.get(key)!;
  };
  const record = (event: any) => event.settlement?.currentDlmm;
  for (const [name, want] of Object.entries(DLMM)) {
    const { file, sha256: digest, capture: c } = runCapture(root, want.producer, want.file), route = want.producer === 'route';
    const binding = route ? currentDlmmRouteBinding(c) : currentDlmmFixtureBinding(c), owner: string = c.request?.owner ?? c.original.wallet;
    const pick = (events: any[]) => only(name, events, e => record(e)?.kind === want.kind && e.settlement.queryId === want.queryId);
    let transactions = c.completeTransactions, cut: string | undefined;
    if (want.pendingRoute) {
      // The route before its output reaches the owner: every transaction before the owner's output wallet credits the
      // delivered route's output.
      const full = await project(file, binding, owner, c.completeTransactions), delivered = pick(full.events), d = record(delivered);
      const credit = only(`${name} output`, delivered.movements, m => m.direction === 'in' && m.asset.master === d.route.outputRoot);
      const lts = credit.evidence.transactions.filter((t: any) => full.input.wallets.get(t.account)?.owner === owner).map((t: any) => BigInt(t.lt));
      assert.equal(lts.length, 1, `${name}: one owner wallet credit of the route output`);
      cut = `transactions with logical time strictly before ${lts[0]}`;
      transactions = c.completeTransactions.filter((e: any) => verifyCurrentT3Transaction(e).tx.lt < lts[0]);
    }
    const event = pick((await project(`${file}|${cut ?? ''}`, binding, owner, transactions)).events), d = record(event);
    assert.equal(d.outcome, want.outcome, `${name}: outcome`); assert.equal(d.route?.stage, want.stage, `${name}: route stage`);
    assert.equal(d.t3Root, binding.pools.find((p: any) => p.pool === d.pool)!.t3.root, `${name}: the bound pool's T3 root`);
    assertCurrentDlmmBuckets(name, d);
    cases[name] = { file, sha256: digest, ...(cut ? { cut } : {}), indexer, source: `recapture run ${file}`,
      generator: `${route ? 'currentDlmmRouteBinding(capture)' : 'currentDlmmFixtureBinding(capture)'} + currentDlmmLedgerInput(binding, owner, ${cut ? 'completeTransactions before the cut' : 'completeTransactions'}) + projectOwnerLedger; the ${want.kind} event of query ${want.queryId}`,
      command: COMMAND, event: plain(event) };
  }
  return cases;
}

async function packProducts(root: string, indexer: string) {
  const rows: unknown[] = [];
  const add = async (name: string, from: { file: string; sha256: string; source: string; generator: string }, input: ProjectionInput, match: (event: any) => boolean) => {
    const events = (await projectOwnerLedger(input)).events, event = only(name, events, match);
    assertPhysicalMovementEvidence(name, input, [event]);
    rows.push({ name, file: from.file, sha256: from.sha256, source: from.source, generator: from.generator, indexer, command: COMMAND, event: plain(event) });
  };
  // Options: a buy, a buy the vault refunded, and a buy refunded through a debt account.
  for (const [name, file, outcome, queryId] of [['options-buy', 'buy-default.json', 'accepted', '202'], ['options-refund', 'refund-default.json', 'refunded', '303'],
    ['options-refund-owed', 'refund-owed-default.json', 'refunded', '404']] as const) {
    const r = runCapture(root, 'options', file), c = r.capture;
    for (const k of ['factory', 'vault', 'manager', 'governance', 'feeSink', 'treasury', 't3Root', 'activityRelay']) c.binding.options[k] = Address.parse(c.binding.options[k]);
    await add(name, { ...r, source: `recapture run ${r.file}`, generator: 'currentOptionsProjectionFixture(capture) + projectOwnerLedger' },
      currentOptionsProjectionFixture(c), e => e.settlement?.currentOptions?.kind === 'buy' && e.settlement.currentOptions.outcome === outcome && e.settlement.queryId === queryId);
  }
  // Perps: a close.
  { const r = runCapture(root, 'perps', 'close-default.json'), c = r.capture;
    await add('perps-close', { ...r, source: `recapture run ${r.file}`, generator: 'currentPerpsProjectionFixture({...capture, binding: perpsCaptureBinding(capture)}) + projectOwnerLedger' },
      currentPerpsProjectionFixture({ ...c, binding: perpsCaptureBinding(c) }), e => e.settlement?.currentPerps?.kind === 'close' && e.settlement.queryId === c.request.queryId); }
  // Launchpad: the buyer's contribution to the default sale, and its refund claim in the refunded world.
  const launchpad = new Map([...currentLaunchpadCaptures()].map(c => [c.file, c] as const)), fixtures = join(__dirname, '../fixtures');
  const launchpadIndex = JSON.parse(readFileSync(join(fixtures, 'current-launchpad-native/index.json'), 'utf8'));
  for (const [name, file, kind, outcome] of [['launchpad-contribute', 'complete/0-default-complete.json', 'contribute', 'delivered'],
    ['launchpad-refund', 'refund/0-default-complete.json', 'claim', 'refunded']] as const) {
    const world = launchpad.get(file); assert(world, file);
    const owner = only(`${name} buyer`, world.requests, (r: any) => r.kind === 'contribute').owner;
    const { originalSha256 } = only(`${name} capture`, launchpadIndex.files, (f: any) => f.originalFile === file);
    await add(name, { file, sha256: originalSha256, source: `ton-indexer src/scripts/fixtures/current-launchpad-native/${file} (via currentLaunchpadCaptures)`,
      generator: 'currentLaunchpadProjectionFixture({...capture, binding: currentLaunchpadBindingFromManifest(capture.release), request: {owner: the contribute request owner}}) + projectOwnerLedger' },
      currentLaunchpadProjectionFixture({ ...world.capture, binding: currentLaunchpadBindingFromManifest(world.capture.release), request: { owner } }),
      e => e.settlement?.currentLaunchpad?.kind === kind && e.settlement.currentLaunchpad.outcome === outcome);
  }
  // T3: the pair mint (a basket of two reserves), the redemption, the refunded mint and the cancelled redemption of the
  // contracts recovery capture.
  const t3 = currentT3MintFixture('case-01.json'), t3Sha256 = sha256(readFileSync(join(fixtures, 'current-t3/recovery/case-01.json')));
  for (const stage of ['minted', 'redeemed', 'refunded', 'cancelled'])
    await add(`t3-${stage}`, { file: 'currentT3MintFixture(case-01.json)', sha256: t3Sha256, source: 'ton-indexer src/scripts/fixtures/current-t3/recovery/case-01.json (via currentT3MintFixture)',
      generator: "currentT3MintFixture('case-01.json').input + projectOwnerLedger" }, t3.input,
      e => e.settlement?.t3?.stage === stage && (stage !== 'minted' || e.settlement.t3.basketRaw.filter((raw: string) => raw !== '0').length === 2));
  return rows;
}

async function main() {
  const [web, root] = process.argv.slice(2); assert(web && root, 'usage: packWebTax.ts <web checkout> <run directory>');
  const indexer = execFileSync('git', ['rev-parse', '--short=7', 'HEAD'], { cwd: __dirname }).toString().trim();
  const dlmm = join(web, 'tests/fixtures/currentTaxDlmm.json'), products = join(web, 'tests/fixtures/taxCurrentProducts.json');
  writeFileSync(dlmm, JSON.stringify({ indexer, projector: 'projectOwnerLedger', cases: await packDlmm(root, indexer) }));
  writeFileSync(products, JSON.stringify(await packProducts(root, indexer), null, 2) + '\n');
  console.log(JSON.stringify({ dlmm: sha256(readFileSync(dlmm)), products: sha256(readFileSync(products)) }));
}
main().catch(error => { console.error(error); process.exitCode = 1; });
