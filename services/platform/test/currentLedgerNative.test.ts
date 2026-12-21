import { beforeAll, afterAll, describe, expect, it, vi } from 'vitest';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { brotliDecompressSync } from 'node:zlib';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
const { Address } = createRequire(resolve(__dirname, '../../../package.json'))('@ton/core');
import { ledgerEventSchema, type LedgerEvent } from '../src/ledger.js';
import { ledgerNotification } from '../src/worker.js';
import { workTimeout } from '../vitest.config.js';
import { projectOwnerLedger } from '../../../src/ledger/project';
import { currentT3MintFixture } from '../../../src/scripts/support/currentT3Fixture';
import { currentDlmmHistoryOriginals, currentDlmmRecoveryOriginals, currentDlmmFixtureBinding } from '../../../src/scripts/support/currentDlmmFixture';
import { currentDlmmProjectionFixture } from '../../../src/scripts/support/currentDlmmProjectionFixture';
import { currentDlmmLedgerInput, currentDlmmRouteBinding } from '../../../src/scripts/support/currentDlmmLedger';
import { currentRouteFixture } from '../../../src/scripts/support/currentRouteFixture';
import { perpsStage1Case } from '../../../src/scripts/support/perpsStage1Fixture';
import { currentPerpsProjectionFixture } from '../../../src/scripts/support/currentPerpsFixture';
import { currentOptionsProjectionFixture } from '../../../src/scripts/support/currentOptionsFixture';
import { currentLaunchpadCaptures } from '../../../src/scripts/support/currentLaunchpadCaptures';
import { currentLaunchpadProjectionFixture } from '../../../src/scripts/support/currentLaunchpadFixture';
import { currentLaunchpadBindingFromManifest } from '../../../src/ledger/currentLaunchpadProof';
import { readCurrentCaptureManifest, assertCurrentCaptureTargets, currentCaptureSha256 as sha } from '../../../src/scripts/current-capture-build';
import { database, config, session } from './helpers.js';
import { Store } from '../src/store.js';
import { Worker } from '../src/worker.js';
import { Providers } from '../src/providers.js';
import { PushSender } from '../src/push.js';
import { postgres, type Database } from '../src/db.js';
import { migrate } from '../src/migrate.js';
import { released, walletConfig } from './walletRelease.js';

// These are unchanged native financial envelopes, producer receipts and source
// closures. The maintained adapters supply explicitly synthetic sandbox heads;
// neither this test nor its synthetic clock qualifies public consensus.
function optionsCapture(name: string) {
  const root = resolve(__dirname, '../../../src/scripts/fixtures/current-options-native');
  const build = resolve(root, '../current-capture-build');
  const indexBytes = readFileSync(resolve(root, 'index.json')), index = JSON.parse(indexBytes.toString());
  assert.equal(sha(indexBytes), 'aa32dcf95266857264e67e8c4489671303fb9f548c5dcbfa4e9846ed300c05f8');
  const snapshot = readCurrentCaptureManifest({ nativeRoot: resolve(build, 'source'), artifactRoot: resolve(build, 'artifacts'),
    manifestPath: resolve(build, 'manifest.json'), expectedManifestSha256: 'a098a4113c0e5d28aa90e4098549520789d4475cc6c0938dd3b24b985d58ce7e' });
  assertCurrentCaptureTargets(snapshot, Object.keys(snapshot.manifest.targets));
  assert.equal(index.manifestSha256, snapshot.sha256);
  const receiptBytes = readFileSync(resolve(root, 'producer-receipt.json')), receipt = JSON.parse(receiptBytes.toString());
  const log = readFileSync(resolve(root, 'producer.log'));
  assert.equal(sha(receiptBytes), index.producerReceiptSha256);
  assert.equal(sha(log), index.logSha256);
  assert.equal(sha(readFileSync(resolve(root, 'source-inventory.json'))), index.sourceInventorySha256);
  assert.equal(receipt.exitCode, 0); assert.equal(receipt.completed, true); assert.equal(receipt.sourcePrePostEqual, true);
  assert.equal(receipt.manifestSha256, snapshot.sha256); assert.match(log.toString(), /^\s+Tests\s+14 passed \(14\)$/m);
  const entry = index.files.find((f: any) => f.originalFile === name); assert(entry);
  const compressed = readFileSync(resolve(root, entry.file)); assert.equal(sha(compressed), entry.sha256);
  const bytes = brotliDecompressSync(compressed);
  assert.equal(bytes.length, entry.originalBytes); assert.equal(sha(bytes), entry.originalSha256);
  assert.equal(receipt.artifacts['captures/' + name], sha(bytes));
  const c = JSON.parse(bytes.toString());
  for (const [key, role] of Object.entries({ factoryHash: 'OptionFactory', vaultHash: 'OptionVault', managerHash: 'OptionSeriesManager',
    shoutHash: 'ShoutOption', outperfHash: 'OutperformanceOption', t3MasterHash: 'T3Hub', t3WalletHash: 'T3Wallet' }))
    assert.equal(c.binding.options[key], snapshot.manifest.targets[role].codeHash);
  assert.equal(c.binding.proofCodeHash, snapshot.manifest.targets.T3RecoveryProof.codeHash);
  // The capture's release is transaction-driven, so its binding names the factory's activity relay.
  for (const key of ['factory', 'vault', 'manager', 'governance', 'feeSink', 'treasury', 't3Root', 'activityRelay'])
    c.binding.options[key] = Address.parse(c.binding.options[key]);
  return c;
}

describe('current native ledger platform consumption', () => {
  const samples: { name: string; original: any; event: LedgerEvent }[] = [];
  /** Each route capture's own request body hash: its complete history is the producer world's, so it holds the owner's earlier routes too. */
  const routeRequests = new Map<string, string>();
  beforeAll(async () => {
    // Native captures are in 2027; leave their original transaction times intact.
    vi.spyOn(Date, 'now').mockReturnValue(1_900_000_000_000);
    async function add(name: string, input: Parameters<typeof projectOwnerLedger>[0]) {
      const result = await projectOwnerLedger(input);
      await new Promise(resolve => setTimeout(resolve, 0));
      for (const original of result.events) {
        const parsed = ledgerEventSchema.safeParse(original);
        expect(parsed.success, `${name}: ${original.id}: ${parsed.success ? '' : parsed.error.message}`).toBe(true);
        if (parsed.success) samples.push({ name, original, event: parsed.data });
      }
    }
    await add('t3', currentT3MintFixture().input);
    const sample = currentDlmmRecoveryOriginals()[0], dlmm = sample.capture ?? sample;
    await add('dlmm', currentDlmmProjectionFixture({ binding: currentDlmmFixtureBinding(dlmm), request: dlmm.request,
      transactions: dlmm.completeTransactions }));
    const withdrawal = currentDlmmHistoryOriginals().find(row => row.file === 'remove-default.json');
    assert(withdrawal, 'The retained native pool histories include a plain withdrawal');
    await add('dlmm:withdrawal', currentDlmmProjectionFixture({ binding: currentDlmmFixtureBinding(withdrawal),
      request: withdrawal.request, transactions: withdrawal.completeTransactions }));
    // The web's coordinator routes as the owner dispatched them: refunded by the second pool, and refunded by the
    // SwapCoordinator itself before the second pool (the deadline passed while the first hop's T3 was on its way).
    const routesWanted = new Set(['route-second-refund-default.json', 'route-coordinator-refund-default.json']);
    for (const { file, capture } of currentRouteFixture().cases()) {
      if (!routesWanted.delete(file)) continue;
      routeRequests.set(file, capture.request.bodyHash);
      await add(`route:${file}`, currentDlmmLedgerInput(currentDlmmRouteBinding(capture), capture.request.owner, capture.completeTransactions));
    }
    expect(routesWanted.size).toBe(0);
    // Stage-1 two-step orders (sandbox captures of the frozen contracts): a whole lifecycle, and an order refused at
    // its fill with a charge.
    for (const name of ['lifecycle', 'void']) { const c = perpsStage1Case(name);
      await add(`perps:${name}`, currentPerpsProjectionFixture({ binding: c.binding, request: { owner: c.owner }, transactions: c.rows })); }
    expect(samples.some(s => s.event.settlement?.currentPerps?.fill) && samples.some(s => s.event.settlement?.currentPerps?.orderRefundRaw)).toBe(true);
    for (const file of ['buy-default.json', 'refund-default.json', 'payout-default.json', 'owed-default.json', 'refund-owed-default.json'])
      await add(`options:${file}`, currentOptionsProjectionFixture(optionsCapture(file)));
    const world = currentLaunchpadCaptures().next().value!;
    const capture = world.capture, binding = currentLaunchpadBindingFromManifest(capture.release);
    for (const owner of new Set<string>(world.requests.map((r: any) => r.owner)))
      await add(`launchpad:${owner}`, currentLaunchpadProjectionFixture({ binding, request: { owner },
        completeTransactions: capture.completeTransactions }));
    vi.mocked(Date.now).mockReturnValue((Math.max(...samples.flatMap(s => [s.event.utime, ...(s.event.settlement?.evidence ?? []).map(r => r.utime)])) + 3600) * 1000);
    // Projecting and proving every capture spends about 31 s of CPU.
  }, workTimeout(32_000));
  afterAll(() => vi.restoreAllMocks());

  it('preserves every current economics object without dropping its fields', () => {
    for (const key of ['currentDlmm', 'currentPerps', 'currentOptions', 'currentLaunchpad'] as const) {
      const selected = samples.filter(s => s.original.settlement?.[key]);
      expect(selected.length, key).toBeGreaterThan(0);
      for (const s of selected) expect(s.event.settlement![key]).toEqual(s.original.settlement[key]);
    }
    expect(samples.some(s => s.event.settlement?.t3?.stage === 'refunded')).toBe(true);
    // Every T3 operation names the hub's three reserve roots, whatever its stage.
    const t3 = samples.filter(s => s.event.settlement?.t3);
    expect(t3.length).toBeGreaterThan(0);
    for (const s of t3) expect(new Set(s.event.settlement!.t3!.reserveRoots).size).toBe(3);
  });

  it('announces native current product settlement with physical cash and retained source evidence', () => {
    for (const key of ['currentDlmm', 'currentPerps', 'currentOptions', 'currentLaunchpad'] as const) {
      const events = samples.filter(s => s.event.settlement?.[key] && s.event.settlement.status === 'confirmed');
      expect(events.length, key).toBeGreaterThan(0);
      for (const { event, name } of events) {
        const notice = ledgerNotification(event);
        expect(notice, `${name}: ${key} ${event.settlement![key]!.kind}`).not.toBeNull();
        expect(notice!.category).toBe('activity');
        expect(notice!.title).not.toBe('Wallet transaction confirmed');
        expect(notice!.evidence.settlement).toEqual(event.settlement);
        expect(Date.parse(notice!.occurredAt)).toBe(Math.max(...event.settlement!.evidence.map(ref => ref.utime)) * 1000);
      }
    }
    for (const stage of ['minted', 'redeemed', 'refunded']) {
      const selected = samples.filter(s => s.event.settlement?.t3?.identity && s.event.settlement.t3.stage === stage);
      expect(selected.length, stage).toBeGreaterThan(0);
      for (const { event } of selected) expect(ledgerNotification(event)?.category, stage).toBe('activity');
    }
  });

  it('refuses incomplete, missing-cash, substituted-owner and detached physical references', () => {
    for (const key of ['currentDlmm', 'currentPerps', 'currentOptions', 'currentLaunchpad'] as const) {
      const original = samples.find(s => s.event.settlement?.[key] && s.event.settlement.status === 'confirmed' &&
        s.event.settlement[key]!.cash.length)!.event;
      for (const mutate of [
        (event: LedgerEvent) => { event.settlement!.status = 'incomplete'; },
        (event: LedgerEvent) => { event.movements = event.movements.filter(m => m.asset.kind !== 'jetton'); },
        (event: LedgerEvent) => { event.settlement![key]!.owner = `0:${'11'.repeat(32)}`; },
        (event: LedgerEvent) => { event.settlement!.evidence.pop(); },
        (event: LedgerEvent) => { event.settlement![key]!.cash.push(structuredClone(event.settlement![key]!.cash[0]!) as never); },
      ]) {
        const event = structuredClone(original); mutate(event); expect(ledgerNotification(event), key).toBeNull();
      }
    }
  });

  it('refuses a current DLMM record whose credit buckets do not follow its T3 root', () => {
    const original = samples.find(s => s.event.settlement?.currentDlmm && s.event.settlement.status === 'confirmed' &&
      s.event.settlement.currentDlmm.paidOutT3Raw !== s.event.settlement.currentDlmm.paidOutXRaw)?.event;
    expect(original).toBeDefined();
    expect(ledgerNotification(original!)).not.toBeNull();
    const exchanged = structuredClone(original!), d = exchanged.settlement!.currentDlmm!;
    [d.paidOutT3Raw, d.paidOutXRaw] = [d.paidOutXRaw, d.paidOutT3Raw];
    expect(ledgerNotification(exchanged)).toBeNull();
  });

  it('names a route the SwapCoordinator refunded before the second pool apart from a second-pool refund', () => {
    const routed = (file: string, stage: string) => {
      // The route producer sends success, first-refund, second-refund and coordinator-refund in turn in one world
      // (tonswap_web tests/wire/currentSpotRoute.native.test.ts), and a capture's complete history is that world's, so the
      // owner's ledger holds one route event per earlier request: this capture's is the one for its own request.
      const found = samples.filter(s => s.name === `route:${file}` && s.event.settlement?.currentDlmm?.route && s.event.settlement.status === 'confirmed'
        && s.event.settlement.currentDlmm.requestBodyHash === routeRequests.get(file));
      expect(found.length, file).toBe(1);
      expect(found[0]!.event.settlement!.currentDlmm!.route!.stage, file).toBe(stage);
      return found[0]!.event;
    };
    const event = routed('route-coordinator-refund-default.json', 'coordinator-refunded'), d = event.settlement!.currentDlmm!;
    expect(d.outcome).toBe('refunded');
    expect(d.route!.hops).toHaveLength(1);
    expect(d.route!.coordinatorRefusal).toMatchObject({ reason: 4, plain: false, amountRaw: d.paidOutT3Raw });
    expect(d.cash.filter(leg => leg.direction === 'in').map(leg => leg.root)).toEqual([d.t3Root]);
    const notice = ledgerNotification(event);
    expect(notice?.title).toBe('Route stopped before the second pool: T3 returned');
    expect(notice?.body).toBe('The recorded token outputs were credited to your wallet.');
    expect(notice!.evidence.settlement).toEqual(event.settlement);
    expect(ledgerNotification(routed('route-second-refund-default.json', 'second-refunded'))?.title).toBe('Route stopped at the second pool: T3 returned');
    // Without the coordinator's own transaction the refusal is unproven and nothing is announced.
    const detached = structuredClone(event);
    detached.settlement!.evidence = detached.settlement!.evidence.filter(ref => ref.account !== d.route!.coordinator);
    expect(detached.settlement!.evidence.length).toBeLessThan(event.settlement!.evidence.length);
    expect(ledgerNotification(detached)).toBeNull();
  });

  it('reports a returned T3 for every SwapCoordinator refusal reason and refuses an inconsistent refusal', () => {
    // The recorded coordinator refund (the case above) is a DEADLINE refusal; for every reason a confirmed record
    // carrying T3 output gets the route a coordinator refusal projects. route_credit refunds the first hop's
    // T3 with MALFORMED 1, DEADLINE 4, ADDRESS 5, VALUE 6 and PAYLOAD_SIZE 11.
    const original = samples.find(s => s.event.settlement?.currentDlmm && s.event.settlement.status === 'confirmed' &&
      s.event.settlement.currentDlmm.paidOutT3Raw !== '0' && ledgerNotification(s.event))?.event;
    expect(original).toBeDefined();
    const other = `0:${'33'.repeat(32)}`, hash = (n: string) => n.repeat(64);
    const refunded = (reason: number, change: (route: any) => void = () => {}) => {
      const event: any = structuredClone(original!), d = event.settlement.currentDlmm;
      d.route = { coordinator: other, pool2: `0:${'44'.repeat(32)}`, outputRoot: d.t3Root, minIntermediateRaw: '1', minOutRaw: '1', stage: 'coordinator-refunded',
        hops: [{ pool: d.pool, side: 1, poolTransactionHash: hash('a'), status: 'executed', reason: 0, amountInRaw: '1', amountOutRaw: d.paidOutT3Raw, grossFeeT3Raw: '0', protocolFeeT3Raw: '0' }],
        coordinatorRefusal: { reason, plain: reason === 6, amountRaw: d.paidOutT3Raw, coordinatorTransactionHash: hash('b') } };
      change(d.route); return ledgerEventSchema.safeParse(event);
    };
    for (const reason of [1, 4, 5, 6, 11]) {
      const parsed = refunded(reason);
      expect(parsed.success, `reason ${reason}`).toBe(true);
      expect(ledgerNotification(parsed.data!)?.title, `reason ${reason}`).toBe('Route stopped before the second pool: T3 returned');
    }
    for (const reason of [0, 2, 3, 7, 8, 10, 12]) expect(refunded(reason).success, `reason ${reason}`).toBe(false);
    expect(refunded(11, route => { delete route.coordinatorRefusal; }).success).toBe(false);
    expect(refunded(11, route => { route.stage = 'second-refunded'; }).success).toBe(false);
    const wrongAmount = refunded(11, route => {
      route.coordinatorRefusal.amountRaw = String(BigInt(route.coordinatorRefusal.amountRaw) + 1n);
    });
    expect(wrongAmount.success).toBe(true);
    expect(ledgerNotification(wrongAmount.data!)).toBeNull();
  });

  it('does not call accounting allocations or owed recovery additional income', () => {
    // A refund the vault keeps as the owner's owed balance (a debt account the owner claims later) pays nothing now.
    const events = samples.filter(s => s.event.settlement?.currentOptions?.aggregateOwed && s.event.settlement.status === 'confirmed');
    expect(events.length).toBeGreaterThan(0);
    for (const { event } of events) {
      expect(event.settlement!.currentOptions!.paidOutRaw).toBe('0');
      const body = ledgerNotification(event)?.body;
      expect(body).toContain('not additional wallet cash');
      expect(body).not.toMatch(/credited to your wallet/);
    }
  });

  it('requires both physical legs of current Launchpad project-token delivery', () => {
    const event = structuredClone(samples.find(s => s.event.settlement?.currentLaunchpad &&
      s.event.settlement.status === 'confirmed' && s.event.movements.some(m => m.evidence?.kind === 'jetton_transfer'))!.event);
    expect(ledgerNotification(event)).not.toBeNull();
    const movement = event.movements.find(m => m.evidence?.kind === 'jetton_transfer')!;
    movement.evidence!.transactions = movement.evidence!.transactions!.filter(ref => ref.account === movement.asset.wallet);
    expect(ledgerNotification(event)).toBeNull();
  });

  it('refuses contradictory current T3 identities and stages and missing original cash', () => {
    for (const { event: original } of samples.filter(s => s.event.settlement?.t3?.identity && s.event.settlement.status === 'confirmed')) {
      for (const mutate of [
        (event: LedgerEvent) => { event.movements = event.movements.filter(m => m.direction !== 'out'); },
        (event: LedgerEvent) => { event.settlement!.t3!.identity!.request.sourceWallet = null; },
        (event: LedgerEvent) => { event.settlement!.t3!.identity!.request.amountRaw = '0'; },
        (event: LedgerEvent) => { event.settlement!.t3!.stage = 'claimable'; },
      ]) {
        const event = structuredClone(original); mutate(event); expect(ledgerNotification(event)).toBeNull();
      }
    }
  });

  it('rejects malformed current shapes rather than admitting arbitrary records', () => {
    const original = samples.find(s => s.event.settlement?.currentPerps)!.event;
    const malformed: any = structuredClone(original); malformed.settlement.currentPerps.cash = [{ received: true }];
    expect(ledgerEventSchema.safeParse(malformed).success).toBe(false);
    const unknown: any = structuredClone(original); unknown.settlement.currentPerps.inventedCash = '1';
    expect(ledgerEventSchema.safeParse(unknown).success).toBe(false);
    const t3: any = structuredClone(samples.find(s => s.event.settlement?.t3?.stage === 'minted')!.event);
    t3.settlement.t3.reserveRoots = []; expect(ledgerEventSchema.safeParse(t3).success).toBe(false);
  });

  it('rejects the retired Perps balance asset kind, which the indexer no longer publishes', () => {
    const original = samples.find(s => s.event.settlement?.currentPerps && s.event.movements.some(m => m.asset.kind === 'jetton'))!.event;
    expect(ledgerEventSchema.safeParse(original).success).toBe(true);
    const retired: any = structuredClone(original); retired.movements.find((m: any) => m.asset.kind === 'jetton').asset.kind = 'perps_balance';
    expect(ledgerEventSchema.safeParse(retired).success).toBe(false);
  });

  it('rejects retired product formats retained as historical evidence', () => {
    for (const name of ['t3-mint', 'perps-open', 'option-activation', 'option-exercise', 'launchpad-fixed-refund-confirmed']) {
      const fixture = JSON.parse(readFileSync(resolve(__dirname, `fixtures/${name}.json`), 'utf8'));
      const products = fixture.events.filter((e: any) => e.settlement && e.settlement.protocol !== 'jetton');
      expect(products.length, name).toBeGreaterThan(0);
      for (const event of products) expect(ledgerEventSchema.safeParse(event).success, name).toBe(false);
    }
  });

  it('persists native current settlement once after completion and keeps read state across publication revisions', async () => {
    const original = samples.find(s => s.event.settlement?.currentOptions?.kind === 'payout' &&
      s.event.settlement.status === 'confirmed')!.event;
    // Only the service network/asset namespace is translated for this isolated
    // test transport. Original addresses, amounts, hashes and times stay intact.
    const complete = structuredClone(original); complete.network = 'testnet';
    for (const m of complete.movements) m.asset.id = m.asset.id.replace(/^localnet:/, 'testnet:');
    const pending = structuredClone(complete); pending.settlement!.status = 'incomplete';
    pending.settlement!.currentOptions!.pendingOutRaw = '1';
    let db: Database, cleanup: () => Promise<void>;
    if (process.env.PLATFORM_TEST_DATABASE_URL) {
      const url = new URL(process.env.PLATFORM_TEST_DATABASE_URL);
      if (!['127.0.0.1', 'localhost'].includes(url.hostname) || !url.pathname.startsWith('/tonswap_platform_test_'))
        throw Error('Native integration requires its disposable loopback test database.');
      const admin = postgres(url.toString()), schema = `current_ledger_${randomUUID().replaceAll('-', '')}`;
      await admin.query(`CREATE SCHEMA ${schema}`); url.searchParams.set('options', `-csearch_path=${schema}`);
      db = postgres(url.toString()); await migrate(db);
      cleanup = async () => { await db.close(); await admin.query(`DROP SCHEMA ${schema} CASCADE`); await admin.close(); };
    } else { db = await database(); cleanup = () => db.close(); }
    try {
      const cfg = config(), store = new Store(db, cfg), owner = await session(store, complete.account);
      await store.setPreferences(owner, { activity: true });
      await db.query('UPDATE platform_preferences SET activity_enabled_at=to_timestamp($1) WHERE wallet_address=$2 AND network=$3',
        [Math.min(complete.utime, ...complete.settlement!.evidence.map(r => r.utime)) - 1, complete.account, 'testnet']);
      const job = (await store.lease('native-current-ledger', 10)).find(row => row.kind === 'poll_wallet')!;
      const since = (await store.walletMonitoring(complete.account, 'testnet')).activity!;
      const timestamp = new Date(Date.now()).toISOString(), checkpoint = `ledger-discovery:testnet:${complete.account}`;
      let revision = 1, current = pending;
      const worker = new Worker(walletConfig(), store, new Providers(db, cfg), new PushSender(cfg), released(async () => {
        const generation = randomUUID();
        return new Response(JSON.stringify({ network: 'testnet', account: complete.account, since,
          throughRevision: String(revision), nextCursor: null,
          revisions: [{ revision: String(revision), generation, discoveredAt: timestamp,
            evidenceUtime: Math.max(...complete.settlement!.evidence.map(r => r.utime)), event: current }],
          coverage: { generation, publishedAt: timestamp, headObservedAt: timestamp, checkedAt: timestamp,
            snapshotComplete: true, historyComplete: true, decodingComplete: true, syncing: false, issues: [] } }));
      }));
      await worker.pollWallet(job); expect((await store.inbox(owner, 100)).notifications).toHaveLength(0);
      current = complete; revision++; await worker.pollWallet(job);
      const delivered = (await store.inbox(owner, 100)).notifications;
      expect(delivered).toHaveLength(1); expect(delivered[0]!.title).toBe('Option settlement confirmed');
      await store.markRead(owner, delivered[0]!.id);
      current = { ...complete, id: 'rebuilt-native-current-event' }; revision++; await worker.pollWallet(job);
      const retained = (await store.inbox(owner, 100)).notifications;
      expect(retained).toHaveLength(1); expect(retained[0]!.id).toBe(delivered[0]!.id);
      expect(retained[0]!.readAt).not.toBeNull();
      expect(await store.checkpoint(checkpoint)).toMatchObject({ afterRevision: '3' });
    } finally { await cleanup(); }
  });
});
