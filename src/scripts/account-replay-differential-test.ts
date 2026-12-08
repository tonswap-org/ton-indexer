/** Check full collector bytes against the retained expectations for each original
 * capture and head. ACCOUNT_REPLAY_STORE selects memory, embedded or native
 * PostgreSQL. ACCOUNT_REPLAY_PAGE can force the SQL replay to reopen every row.
 * ACCOUNT_REPLAY_DUMP=<directory> writes every full response there as <name>.json and
 * lists every response that differs from its expectation before failing, so a
 * re-record can be justified field by field against the previous responses. */
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { readFileSync, writeFileSync } from 'node:fs';
import { brotliDecompressSync, gunzipSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import { t3OperationFixture } from './current-t3-operation-evidence-test';
import { currentT3BasketFixture } from './support/currentT3BasketFixture';
import { t3BasketCaptureAdapter } from './current-t3-basket-evidence-test';
import { currentDlmmRecoveryOriginals } from './support/currentDlmmFixture';
import { poolCaptureAdapter } from './current-pool-operation-evidence-test';
import { optionsCaptureAdapter } from './current-options-operation-evidence-test';
import { currentLaunchpadCaptures } from './support/currentLaunchpadCaptures';
import { launchpadCaptureAdapter } from './current-launchpad-native-evidence-test';
import { perpsOriginalAdapter, perpsNativeManifest } from './current-perps-native-evidence-test';
import { currentPerpsCaptures } from './support/currentPerpsCaptures';
import { currentOwedFixture } from './support/currentOwedFixture';
import { currentOwedNativeAdapter } from './support/currentOwedNativeAdapter';
import { syntheticBlockChain } from './support/syntheticBlockChain';
import { orderHash, type OrderRelease } from '../orders/discovery';
import { verifyOrderTransaction } from '../orders/evidence';
import { ACCOUNT_REPLAY_LIMITS, createAccountReplayIndex, shareAccountReplays } from '../runtime/accountReplayIndex';
import type { PhysicalEvidenceStore } from '../runtime/physicalEvidence';
import { collectT3OperationEvidence } from '../runtime/t3OperationEvidence';
import { readT3OperationRequest } from '../runtime/t3OperationRequest';
import { collectT3WalletClaimEvidence, readT3WalletClaimRequest } from '../runtime/t3WalletClaimEvidence';
import { collectPoolWalletClaimEvidence, readPoolWalletClaimRequest } from '../runtime/poolWalletClaimEvidence';
import { collectOptionsWalletClaimEvidence, readOptionsWalletClaimRequest } from '../runtime/optionsWalletClaimEvidence';
import { collectPerpsWalletClaimEvidence } from '../runtime/perpsWalletClaimEvidence';
import { readPerpsOperationRequest } from '../runtime/perpsOperationEvidence';
import { collectLaunchpadWalletClaimEvidence, readLaunchpadWalletClaimRequest } from '../runtime/launchpadWalletClaimEvidence';
import { collectLaunchpadHolderRecoveryEvidence, readLaunchpadHolderRecoveryRequest } from '../runtime/launchpadHolderRecoveryEvidence';
import { collectLaunchpadOwedArchiveEvidence, readLaunchpadOwedArchiveRequest } from '../runtime/launchpadOwedArchiveEvidence';
import { collectOwedEvidence } from '../runtime/owedEvidence';
import { collectOwedWalletClaimEvidence, readOwedWalletClaimRequest } from '../runtime/owedWalletClaimEvidence';
import { collectCurrentOrders } from '../runtime/orderChain';
import { embeddedReplayDatabase, nativeReplayDatabase, replayNamespace, retainedInPostgres, type ReplayDatabase } from './support/replayStoreBackends';
import { atReplayTime, realTimeReplayPool, withReplayClock } from './account-replay-clock';
import { replayExpectations } from './account-replay-expectations';

const fixture = (file: string) => readFileSync(join(__dirname, 'fixtures', file));
const zipped = (file: string) => JSON.parse(gunzipSync(fixture(file)).toString());
function expandOriginal(x: any, strings: string[]): any {
  if (!x || typeof x !== 'object') return x;
  if (Array.isArray(x)) return x.map(value => expandOriginal(value, strings));
  return Object.hasOwn(x, 'originalString') ? strings[x.originalString] : Object.fromEntries(Object.entries(x).map(([key, value]) => [key, expandOriginal(value, strings)]));
}
const mode = process.env.ACCOUNT_REPLAY_STORE ?? 'memory', page = Number(process.env.ACCOUNT_REPLAY_PAGE ?? ACCOUNT_REPLAY_LIMITS.walk);
assert(['memory', 'native', 'embedded'].includes(mode) && (mode !== 'memory' || page === ACCOUNT_REPLAY_LIMITS.walk), 'Unknown replay store mode');
let database: ReplayDatabase | undefined;
const checked = new Set<string>(), dump = process.env.ACCOUNT_REPLAY_DUMP, mismatched: string[] = [];
const filter = process.argv[2] ?? 'all';
const enabled = (group: string) => filter === 'all' || filter.split(',').includes(group);

const session = () => ({ namespace: replayNamespace(), index: createAccountReplayIndex() });

function replayStore(store: PhysicalEvidenceStore, kept = session()) {
  if (database) return retainedInPostgres(store, database.pool, kept.namespace, { walk: page });
  shareAccountReplays(store, kept.index);
  return store;
}

async function compare(name: string, unixTime: number, run: () => Promise<unknown>) {
  let bytes: string;
  try { bytes = JSON.stringify(await atReplayTime(unixTime, run)); }
  catch (error) {
    // This recorded refusal is part of the public result. An unexpected error
    // (including a fixture or adapter bug) must fail the case.
    if (name !== 'owed wallet archive-refused-default.json' || !(error instanceof Error)) throw error;
    assert.equal((error as { status?: number }).status, 503);
    bytes = JSON.stringify({ error: error.message, status: 503 });
  }
  const hash = createHash('sha256').update(bytes).digest('hex');
  const coverage = JSON.parse(bytes)?.coverage;
  const partial = coverage?.complete === false ? ' partial ' + [...new Set(coverage.gaps.map((g: {code: string}) => g.code))].join(',') : '';
  console.log(name, Buffer.byteLength(bytes), hash + partial);
  if (dump) {
    writeFileSync(join(dump, name.replace(/[^\w.-]+/g, '_') + '.json'), bytes);
    if (hash !== replayExpectations[name]) { mismatched.push(name); checked.add(name); return bytes; }
  }
  assert.equal(hash, replayExpectations[name], name + ' full response bytes');
  checked.add(name);
  return bytes;
}

async function main() {
  if (mode !== 'memory') {
    database = mode === 'native' ? await nativeReplayDatabase() : await embeddedReplayDatabase();
    database.pool = realTimeReplayPool(database.pool);
  }
  try { await groups(); } finally { await database?.close(); }
  assert.deepEqual(mismatched, [], `full responses that differ from their expectation (dumped to ${dump})`);
  assert(checked.size, 'the selected groups must exercise a collector');
  if (filter === 'all') assert.deepEqual([...checked].sort(), Object.keys(replayExpectations).sort(), 'every recorded expectation is exercised');
  console.log(checked.size, 'distinct full responses matched on', mode, 'page', page);
}

async function groups() {
  if (enabled('hub')) {
    for (const kind of ['mint', 'redeem'] as const) {
      const f = t3OperationFixture();
      await compare('hub ' + kind, f.unixTime, () => collectT3OperationEvidence(f.manifest, f.source, replayStore(f.store), f.makeRequest(kind)));
    }
    for (const { file, capture: c } of currentT3BasketFixture().cases()) {
      const a = t3BasketCaptureAdapter(c), p = readT3OperationRequest(c.request, c.manifest);
      await compare(file, c.unixTime, () => collectT3OperationEvidence(c.manifest, a.source, replayStore(a.store), p));
    }
  }
  if (enabled('wallets')) {
    for (const c of currentDlmmRecoveryOriginals().filter(c => c.file.includes('default'))) {
      const a = poolCaptureAdapter(c), p = readPoolWalletClaimRequest(c.request, a.manifest);
      await compare('pool ' + c.file, c.unixTime, () => collectPoolWalletClaimEvidence(a.manifest, a.source, replayStore(a.store), p));
    }
    for (const file of ['retry-before-mark-default', 'retry-marked-default', 'retry-default'])
      await optionsWallet(file, 'options ' + file, session());
    let close: { capture: any } | undefined;
    for (const entry of currentPerpsCaptures()) {
      if (entry.file === 'close-default.json') { close = entry; break; }
    }
    assert(close, 'retained Perps close capture');
    const c = close.capture, a = perpsOriginalAdapter(c), manifest = perpsNativeManifest(c);
    const p = readPerpsOperationRequest(c.request, manifest);
    await compare('perps close', a.head.utime, () => collectPerpsWalletClaimEvidence(manifest, a.source, replayStore(a.store), p));
  }
  if (enabled('launchpad')) {
    const { capture: c, requests } = currentLaunchpadCaptures().next().value!;
    const request = requests.find((p: any) => p.kind === 'finalize') ?? requests[0];
    for (const kind of ['holder', 'wallet', 'archive']) {
      const a = launchpadCaptureAdapter(c, request), store = replayStore(a.store);
      await compare('launchpad ' + kind, a.head.utime, async () => {
        if (kind === 'wallet') return collectLaunchpadWalletClaimEvidence(a.manifest, a.source, store, readLaunchpadWalletClaimRequest(request, a.manifest));
        if (kind === 'holder') return collectLaunchpadHolderRecoveryEvidence(a.manifest, a.source, store, readLaunchpadHolderRecoveryRequest(request, a.manifest));
        const { network, releaseId, manifestHash, owner, factory, sale, creator, nonce, model } = request;
        const p = readLaunchpadOwedArchiveRequest({ network, releaseId, manifestHash, owner, factory, sale, creator, nonce, model, target: sale, slot: 0 }, a.manifest);
        return collectLaunchpadOwedArchiveEvidence(a.manifest, a.source, store, p);
      });
    }
    const dir = 'current-launchpad-holder-native/capture/captures/lost-bounce-default/';
    const lost = zipped(dir + '0-default-complete.json.gz'), original = zipped(dir + 'original.json.gz').request;
    const a = launchpadCaptureAdapter(lost, original), p = readLaunchpadHolderRecoveryRequest(original, a.manifest);
    await compare('native lost-bounce holder response', lost.unixTime, () => collectLaunchpadHolderRecoveryEvidence(a.manifest, a.source, replayStore(a.store), p));
  }
  if (enabled('owed')) {
    for (const { file, capture: c } of currentOwedFixture().cases()) {
      if (!['archive-refused-default.json', 'protected-marked-default.json'].includes(file)) continue;
      for (const kind of ['discovery', 'wallet']) {
        const a = currentOwedNativeAdapter(c), p = c.plan, store = replayStore(a.store);
        await compare('owed ' + kind + ' ' + file, a.head.utime, async () => {
          if (kind === 'discovery') return collectOwedEvidence(a.manifest, a.source, store, p.scope);
          const req = readOwedWalletClaimRequest({ ...p.scope, kind: p.kind, queryId: p.queryId,
            amountRaw: p.amountRaw, bodyBoc: p.bodyBoc, bodyHash: p.bodyHash, valueNano: p.valueNano, dispatch: c.dispatch }, a.manifest);
          return collectOwedWalletClaimEvidence(a.manifest, a.source, store, req);
        });
      }
    }
  }
  if (enabled('orders')) {
    const pooled = zipped('current-order-expired-native/originals.json.gz');
    const c = expandOriginal(pooled.cases.at(-1).original, pooled.strings), release: OrderRelease = { releaseId: c.manifest.releaseId, manifestHash: orderHash(c.manifest), network: 'ton:localnet',
      factory: c.original.factory, factoryCodeHash: c.manifest.contracts.SpotOrderFactory.codeHash, orderCodeHash: c.manifest.templates.SpotOrder };
    const rows = c.completeTransactions.map((row: any) => ({ row, t: verifyOrderTransaction(row) })).sort((a: any, b: any) => a.t.tx.lt < b.t.tx.lt ? -1 : 1);
    const kept = session();
    for (const [i, { row }] of rows.entries()) {
      if (![release.factory, c.original.order].includes(row.account)) continue;
      const collect = (use: ReturnType<typeof session>) => {
        const a = syntheticBlockChain({ rows: rows.slice(0, i + 1).map((e: any) => e.row), account: async () => null,
          getter: async () => { throw Error('unexpected getter'); } });
        return compare('orders cut ' + i, a.head.utime, () => collectCurrentOrders(a.source, release, replayStore(a.store, use), { now: () => a.head.utime * 1000 }));
      };
      const incremental = await collect(kept), rebuilt = await collect(session());
      assert.equal(incremental, rebuilt, 'incremental and rebuilt order snapshot at cut ' + i);
    }
  }
  if (enabled('t3-wallet')) {
    const f = t3OperationFixture();
    for (let index = 0; index < 32; index++) {
      let request: ReturnType<typeof f.makeRequest>['request'];
      try { request = f.makeRequest('redeem', index).request; }
      catch (error) { if (String(error).includes('No original redeem request found')) break; throw error; }
      const g = t3OperationFixture(), p = readT3WalletClaimRequest(request, g.manifest);
      await compare('t3 wallet claim ' + index, g.unixTime, () => collectT3WalletClaimEvidence(g.manifest, g.source, replayStore(g.store), p));
    }
  }
  if (enabled('boundaries')) {
    const full = t3OperationFixture();
    const hubLts = full.rows.filter(row => row.evidence.account === full.hub).map(row => verifyOrderTransaction(row.evidence).tx.lt).sort((a, b) => a < b ? -1 : 1);
    for (const kind of ['mint', 'redeem'] as const) {
      let cut: string | undefined;
      for (const lt of hubLts.slice(1)) {
        try {
          const early = t3OperationFixture(undefined, String(lt));
          const result = await atReplayTime(early.unixTime, () => collectT3OperationEvidence(early.manifest, early.source, early.store, early.makeRequest(kind)));
          if (result.coverage.complete && result.receipts.length) { cut = String(lt); break; }
        } catch { /* this prefix has no complete original request of this kind */ }
      }
      assert(cut, 'an older hub boundary with a complete ' + kind);
      const kept = session();
      for (const [label, beforeLt] of [['older', cut], ['newest', undefined], ['superseded', cut]] as const) {
        const f = t3OperationFixture(undefined, beforeLt), p = f.makeRequest(kind);
        await compare('hub ' + kind + ' ' + label + ' boundary', f.unixTime,
          () => collectT3OperationEvidence(f.manifest, f.source, replayStore(f.store, kept), p));
      }
    }
    const kept = session();
    for (const [file, suffix] of [['retry-before-mark-default', ''], ['retry-marked-default', ''], ['retry-default', ''], ['retry-before-mark-default', ' superseded']])
      await optionsWallet(file, 'options kept ' + file + suffix, kept);
  }
}

async function optionsWallet(file: string, name: string, use: ReturnType<typeof session>) {
  const c = JSON.parse(brotliDecompressSync(fixture('current-options-native/' + file + '.json.br')).toString());
  const a = optionsCaptureAdapter(c), p = readOptionsWalletClaimRequest(c.request, a.manifest);
  await compare(name, c.unixTime, () => collectOptionsWalletClaimEvidence(a.manifest, a.source, replayStore(a.store, use), p));
}

withReplayClock(main).catch(error => { console.error(error); process.exitCode = 1; });
