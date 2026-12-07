/** Compare the complete serialized collector results to the actual 01e900b
 * modules. Pass a local git archive of that revision (only src is needed).
 * Open orders gained `creations` (every factory creation of each order) after
 * that baseline: each snapshot without that field and its snapshot id is still
 * compared byte for byte with 01e900b, and the whole current snapshot across
 * replay stores and across incremental and rebuilt state.
 * Each path receives the same recorded originals and frozen head independently. */
import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import { readFileSync } from 'node:fs';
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
import { currentOwedFixture } from './support/currentOwedFixture';
import { currentOwedNativeAdapter } from './support/currentOwedNativeAdapter';
import { syntheticBlockChain } from './support/syntheticBlockChain';
import { orderHash } from '../orders/discovery';
import { verifyOrderTransaction } from '../orders/evidence';
import { ACCOUNT_REPLAY_LIMITS } from '../runtime/accountReplayIndex';
import type { PhysicalEvidenceStore } from '../runtime/physicalEvidence';
import { embeddedReplayDatabase, nativeReplayDatabase, replayNamespace, retainedInPostgres, type ReplayDatabase } from './support/replayStoreBackends';

type Runtime = (name: string) => Record<string, (...args: any[]) => any>;
const runtime = (src: string): Runtime => name => require(join(src, 'runtime', name));
const fixture = (file: string) => readFileSync(join(__dirname, 'fixtures', file));
const zipped = (file: string) => JSON.parse(gunzipSync(fixture(file)).toString());
function expandOriginal(x: any, strings: string[]): any {
  if (!x || typeof x !== 'object') return x;
  if (Array.isArray(x)) return x.map(value => expandOriginal(value, strings));
  return Object.hasOwn(x, 'originalString') ? strings[x.originalString] : Object.fromEntries(Object.entries(x).map(([key, value]) => [key, expandOriginal(value, strings)]));
}
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
// ACCOUNT_REPLAY_STORE=native|embedded runs the current collectors on the
// PostgreSQL replay store (native: INDEXER_TEST_DATABASE_URL). ACCOUNT_REPLAY_PAGE
// shrinks the forward page, so every replay reopens from its stored checkpoint.
const mode = process.env.ACCOUNT_REPLAY_STORE ?? 'memory', page = Number(process.env.ACCOUNT_REPLAY_PAGE ?? ACCOUNT_REPLAY_LIMITS.walk);
assert(['memory', 'native', 'embedded'].includes(mode) && (mode !== 'memory' || page === ACCOUNT_REPLAY_LIMITS.walk), 'Unknown replay store mode');
let database: ReplayDatabase | undefined, namespace = replayNamespace();
const physical = (value: unknown): value is PhysicalEvidenceStore => !!value && typeof value === 'object'
  && typeof (value as PhysicalEvidenceStore).evidenceBoundary === 'function' && typeof (value as PhysicalEvidenceStore).retain === 'function';
const durable = (r: Runtime): Runtime => name => {
  const module = r(name);
  if (!database) return module;
  return new Proxy(module, { get: (target, key) => {
    const value = target[key as string];
    if (typeof value !== 'function' || !/^collect/.test(String(key))) return value;
    return (...args: unknown[]) => value(...args.map(arg => physical(arg) ? retainedInPostgres(arg, database!.pool, namespace, { walk: page }) : arg));
  } });
};
const reference = runtime(resolve(process.argv[2] ?? '.local/replay/base', 'src'));
const memory = runtime(resolve(__dirname, '..')), current = durable(memory);
let checks = 0;
async function compare(name: string, collect: (r: Runtime) => Promise<unknown>, refusal = false, shared?: string, baseline = reference,
  project = (value: unknown) => value) {
  namespace = shared ?? replayNamespace();
  const capture = async (r: Runtime) => {
    try { return JSON.stringify(project(await collect(r))); }
    catch (error) {
      if (!refusal || !(error instanceof Error)) throw error;
      // Adapter/fixture programming errors can never qualify as matching route refusals.
      const status = (error as { status?: number }).status;
      if (status === undefined && !/^Index \d+ > \d+ is out of bounds$/.test(error.message)) throw error;
      console.log(name, 'refusal', status ?? error.name, error.message);
      return JSON.stringify({ error: error.message, status: (error as { status?: number }).status });
    }
  };
  const old = await capture(baseline), next = await capture(current);
  assert.equal(digest(next), digest(old), name + ' full response bytes');
  assert(Buffer.from(old).equals(Buffer.from(next)), name);
  // Say which matching answers are partial, so a run shows how much complete evidence it compared.
  const coverage = (JSON.parse(next) as { coverage?: { complete?: boolean; gaps?: { code: string }[] } } | null)?.coverage;
  const partial = coverage?.complete === false ? ' partial ' + [...new Set((coverage.gaps ?? []).map(g => g.code))].join(',') : '';
  checks++; console.log(name, Buffer.byteLength(old), digest(old) + partial);
  return next;
}
async function main() {
  if (mode !== 'memory') database = mode === 'native' ? await nativeReplayDatabase() : await embeddedReplayDatabase();
  try { await groups(); } finally { await database?.close(); }
  console.log('replay store', mode, 'page', page);
}
async function groups() {
  const filter = process.argv[3] ?? 'all', enabled = (group: string) => filter === 'all' || filter.split(',').includes(group);
  if (enabled('hub')) {
    for (const kind of ['mint', 'redeem'] as const) await compare('hub ' + kind, async r => {
      const f = t3OperationFixture(); Date.now = () => f.unixTime * 1000;
      return r('t3OperationEvidence').collectT3OperationEvidence(f.manifest, f.source, f.store, f.makeRequest(kind));
    });
    for (const { file, capture: c } of currentT3BasketFixture().cases()) await compare(file, async r => {
      const a = t3BasketCaptureAdapter(c); Date.now = () => c.unixTime * 1000;
      const p = r('t3OperationRequest').readT3OperationRequest(c.request, c.manifest);
      return r('t3OperationEvidence').collectT3OperationEvidence(c.manifest, a.source, a.store, p);
    });
  }
  if (enabled('wallets')) {
    for (const c of currentDlmmRecoveryOriginals().filter(c => c.file.includes('default'))) await compare('pool ' + c.file, async r => {
      const a = poolCaptureAdapter(c); Date.now = () => c.unixTime * 1000;
      const m = r('poolWalletClaimEvidence'); return m.collectPoolWalletClaimEvidence(a.manifest, a.source, a.store, m.readPoolWalletClaimRequest(c.request, a.manifest));
    });
    for (const file of ['retry-before-mark-default', 'retry-marked-default', 'retry-default']) await compare('options ' + file, async r => {
      const c = JSON.parse(brotliDecompressSync(fixture('current-options-native/' + file + '.json.br')).toString());
      const a = optionsCaptureAdapter(c); Date.now = () => c.unixTime * 1000;
      const m = r('optionsWalletClaimEvidence'); return m.collectOptionsWalletClaimEvidence(a.manifest, a.source, a.store, m.readOptionsWalletClaimRequest(c.request, a.manifest));
    });
    // Retained browser transport input includes the current explicit launch-pool
    // binding. Authenticate the uncompressed original before using its adapter.
    const bytes = brotliDecompressSync(readFileSync(resolve(__dirname, '../../../tonswap_web/e2e/fixtures/perps-native-transport/close-default.json.br')));
    assert.equal(createHash('sha256').update(bytes).digest('hex'), '6bef67b5dd797e99c6fa409e1f8e697bf66d826d346f2a486f1bc94c0b7c0a30');
    const c = JSON.parse(bytes.toString());
    await compare('perps close', async r => {
      const a = perpsOriginalAdapter(c), manifest = perpsNativeManifest(c); Date.now = () => a.head.utime * 1000;
      return r('perpsWalletClaimEvidence').collectPerpsWalletClaimEvidence(manifest, a.source, a.store, r('perpsOperationEvidence').readPerpsOperationRequest(c.request, manifest));
    }, true);
  }
  if (enabled('launchpad')) {
    const { capture: c, requests } = currentLaunchpadCaptures().next().value!;
    const request = requests.find((p: any) => p.kind === 'finalize') ?? requests[0];
    for (const kind of ['holder', 'wallet', 'archive']) await compare('launchpad ' + kind, async r => {
      const a = launchpadCaptureAdapter(c, request); Date.now = () => a.head.utime * 1000;
      if (kind === 'wallet') {
        const m = r('launchpadWalletClaimEvidence'); return m.collectLaunchpadWalletClaimEvidence(a.manifest, a.source, a.store, m.readLaunchpadWalletClaimRequest(request, a.manifest));
      }
      if (kind === 'holder') {
        const m = r('launchpadHolderRecoveryEvidence'); return m.collectLaunchpadHolderRecoveryEvidence(a.manifest, a.source, a.store, m.readLaunchpadHolderRecoveryRequest(request, a.manifest));
      }
      const { network, releaseId, manifestHash, owner, factory, sale, creator, nonce, model } = request;
      const m = r('launchpadOwedArchiveEvidence');
      const p = m.readLaunchpadOwedArchiveRequest({ network, releaseId, manifestHash, owner, factory, sale, creator, nonce, model, target: sale, slot: 0 }, a.manifest);
      return m.collectLaunchpadOwedArchiveEvidence(a.manifest, a.source, a.store, p);
    }, true);
    // The retained holder-specific capture currently stops in the enclosing
    // product decoder. Compare the original refusal as well as a working replay.
    const dir = 'current-launchpad-holder-native/capture/captures/lost-bounce-default/';
    await compare('native lost-bounce holder response', async r => {
      const c = zipped(dir + '0-default-complete.json.gz'), { request } = zipped(dir + 'original.json.gz');
      const a = launchpadCaptureAdapter(c, request); Date.now = () => c.unixTime * 1000;
      const m = r('launchpadHolderRecoveryEvidence'); return m.collectLaunchpadHolderRecoveryEvidence(a.manifest, a.source, a.store, m.readLaunchpadHolderRecoveryRequest(request, a.manifest));
    }, true);
  }
  if (enabled('owed')) {
    for (const { file, capture: c } of currentOwedFixture().cases()) {
      if (!['archive-refused-default.json', 'protected-marked-default.json'].includes(file)) continue;
      for (const kind of ['discovery', 'wallet']) await compare('owed ' + kind + ' ' + file, async r => {
        const a = currentOwedNativeAdapter(c), p = c.plan; Date.now = () => a.head.utime * 1000;
        if (kind === 'discovery') return r('owedEvidence').collectOwedEvidence(a.manifest, a.source, a.store, p.scope);
        const m = r('owedWalletClaimEvidence'), req = m.readOwedWalletClaimRequest({ ...p.scope, kind: p.kind, queryId: p.queryId,
          amountRaw: p.amountRaw, bodyBoc: p.bodyBoc, bodyHash: p.bodyHash, valueNano: p.valueNano, dispatch: c.dispatch }, a.manifest);
        return m.collectOwedWalletClaimEvidence(a.manifest, a.source, a.store, req);
      }, true);
    }
  }
  if (enabled('orders')) {
    const pooled = zipped('current-order-expired-native/originals.json.gz');
    const c = expandOriginal(pooled.cases.at(-1).original, pooled.strings), release = { releaseId: c.manifest.releaseId, manifestHash: orderHash(c.manifest), network: 'ton:localnet',
      factory: c.original.factory, factoryCodeHash: c.manifest.contracts.SpotOrderFactory.codeHash, orderCodeHash: c.manifest.templates.SpotOrder };
    const rows = c.completeTransactions.map((row: any) => ({ row, t: verifyOrderTransaction(row) })).sort((a: any, b: any) => a.t.tx.lt < b.t.tx.lt ? -1 : 1);
    const indexes = new Map([reference, memory, current].map(r => [r, r('accountReplayIndex').createAccountReplayIndex()]));
    // What 01e900b answered: the snapshot without the later `creations` of each order, and so without its id.
    const baseline = (value: any) => {
      const { snapshotId, ...snapshot } = value;
      assert.equal(typeof snapshotId, 'string');
      return { ...snapshot, orders: snapshot.orders.map(({ creations, creationsComplete, ...item }: any) => item) };
    };
    const factoryHistory = replayNamespace();
    for (const [i, { row }] of rows.entries()) {
      if (![release.factory, c.original.order].includes(row.account)) continue;
      const collect = (rebuild: boolean) => async (r: Runtime) => {
        const a = syntheticBlockChain({ rows: rows.slice(0, i + 1).map((e: any) => e.row), account: async () => null,
          getter: async () => { throw Error('unexpected getter'); } });
        // 01e900b always keeps its replay: a rebuilt current replay is compared with the kept one.
        r('accountReplayIndex').shareAccountReplays(a.store, rebuild && r !== reference ? r('accountReplayIndex').createAccountReplayIndex() : indexes.get(r));
        return r('orderChain').collectCurrentOrders(a.source, release, a.store, { now: () => a.head.utime * 1000 });
      };
      const incremental = await compare('orders cut ' + i, collect(false), false, factoryHistory, memory);
      const rebuilt = await compare('orders cut ' + i + ' rebuilt', collect(true), false, undefined, memory);
      assert.equal(digest(incremental), digest(rebuilt), 'incremental and rebuilt order snapshot at cut ' + i);
      // 01e900b kept its replay in memory; the current one reopens the same stored namespace at the same head.
      await compare('orders cut ' + i + ' 01e900b', collect(false), false, factoryHistory, reference, baseline);
      await compare('orders cut ' + i + ' rebuilt 01e900b', collect(true), false, undefined, reference, baseline);
    }
  }
  if (enabled('t3-wallet')) {
    // Standalone wallet reconstruction (no kept replay) shares the wallet decoder.
    // Order-wallet claims use the same reconstructCurrentT3WalletClaims.
    const f = t3OperationFixture();
    for (let index = 0; index < 32; index++) {
      let request: ReturnType<typeof f.makeRequest>['request'];
      try { request = f.makeRequest('redeem', index).request; }
      catch (error) { if (String(error).includes('No original redeem request found')) break; throw error; }
      await compare('t3 wallet claim ' + index, async r => {
        const g = t3OperationFixture(); Date.now = () => g.unixTime * 1000;
        // The older strict request decoder derives this same retained burn
        // without the explicit source-wallet dispatch carried by the current API.
        const { dispatch: _dispatch, ...legacyRequest } = request;
        const m = r('t3WalletClaimEvidence');
        const parsed = m.readT3WalletClaimRequest(r === reference ? legacyRequest : request, g.manifest);
        return m.collectT3WalletClaimEvidence(g.manifest, g.source, g.store, parsed);
      });
    }
  }
  if (enabled('boundaries')) {
    // One kept hub replay per side answers an older boundary, extends to the
    // newest, then meets the superseded head again.
    const full = t3OperationFixture(), hub = full.hub;
    const hubLts = full.rows.filter(row => row.evidence.account === hub).map(row => verifyOrderTransaction(row.evidence).tx.lt).sort((a, b) => a < b ? -1 : 1);
    for (const kind of ['mint', 'redeem'] as const) {
      let cut: string | undefined;
      // The earliest prefix with a complete request leaves the most history to extend.
      for (const lt of hubLts.slice(1)) {
        try {
          const early = t3OperationFixture(undefined, String(lt)); Date.now = () => early.unixTime * 1000;
          const result = await reference('t3OperationEvidence').collectT3OperationEvidence(early.manifest, early.source, early.store, early.makeRequest(kind));
          if (result.coverage.complete && result.receipts.length) { cut = String(lt); break; }
        } catch { /* this prefix has no complete original request of this kind */ }
      }
      assert(cut, 'an older hub boundary with a complete ' + kind);
      const indexes = new Map([reference, current].map(r => [r, r('accountReplayIndex').createAccountReplayIndex()]));
      const history = replayNamespace();
      for (const [label, beforeLt] of [['older', cut], ['newest', undefined], ['superseded', cut]] as const) await compare(`hub ${kind} ${label} boundary`, async r => {
        const f = t3OperationFixture(undefined, beforeLt); Date.now = () => f.unixTime * 1000;
        r('accountReplayIndex').shareAccountReplays(f.store, indexes.get(r)!);
        const request = beforeLt === undefined && label === 'newest' ? f.makeRequest(kind) : t3OperationFixture(undefined, cut).makeRequest(kind);
        return r('t3OperationEvidence').collectT3OperationEvidence(f.manifest, f.source, f.store, request);
      }, false, history);
    }
    // The three Options captures in order, on one kept wallet replay per side.
    const indexes = new Map([reference, current].map(r => [r, r('accountReplayIndex').createAccountReplayIndex()]));
    const history = replayNamespace();
    for (const file of ['retry-before-mark-default', 'retry-marked-default', 'retry-default', 'retry-before-mark-default']) await compare('options kept ' + file, async r => {
      const c = JSON.parse(brotliDecompressSync(fixture('current-options-native/' + file + '.json.br')).toString());
      const a = optionsCaptureAdapter(c); Date.now = () => c.unixTime * 1000;
      r('accountReplayIndex').shareAccountReplays(a.store, indexes.get(r)!);
      const m = r('optionsWalletClaimEvidence'); return m.collectOptionsWalletClaimEvidence(a.manifest, a.source, a.store, m.readOptionsWalletClaimRequest(c.request, a.manifest));
    }, false, history);
  }
  assert(checks > 0); console.log(checks, 'full collector comparisons passed');
}
const saved = Date.now;
main().catch(error => { console.error(error); process.exitCode = 1; }).finally(() => { Date.now = saved; });
