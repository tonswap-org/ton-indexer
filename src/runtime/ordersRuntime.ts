import { collectReleaseOwedEvidence, collectOwedJournalEvidence, collectOwedOperationEvidence, type OwedJournalRequest, type OwedRequest, type readOwedOperationRequest } from './owedEvidence';
import { bindOrderRelease, type OrderRelease } from '../orders/discovery';
import { pageOpenOrders } from '../orders/openOrders';
import { currentNativeRuntime } from '../api/serviceMetadata';
import { createReleaseLedgerPool, type ReleasePoolOptions } from '../ledger/releasePool';
import { PostgresLedgerStore, type LedgerSqlPool } from '../ledger/store';
import { assertLedgerDatabaseReady, type LedgerCatalog } from '../ledger/schemaReadiness';
import { runningLedgerBuild } from '../ledger/buildIdentity';
import { errorDiagnostic } from '../utils/logger';
import type { RuntimeDeps } from './worker';
import { collectCurrentOrders } from './orderChain';
import { ACCOUNT_REPLAY_VERSION } from './accountReplayIndex';
import { PostgresOrderStore, type OrderStore } from './orderStore';
import { collectT3OperationEvidence, type CurrentT3OperationEvidence } from './t3OperationEvidence';
import { T3EvidenceError, type readT3OperationRequest } from './t3OperationRequest';
import { collectSpotOperationEvidence, type CurrentSpotOperationEvidence } from './spotOperationEvidence';
import { SpotEvidenceError, type ParsedSpotOperationRequest } from './spotOperationRequest';
import { createOperationEvidenceGate, EVIDENCE_GATE_LIMITS } from './operationEvidenceGate';
import { collectT3RecordBurnEvidence, type T3RecordBurnEvidence, type readT3WalletClaimRequest } from './t3RecordBurnEvidence';
import { collectOrderWalletClaimEvidence, type CurrentOrderWalletClaimEvidence, type readOrderWalletClaimRequest } from './orderWalletClaimEvidence';
import { collectOptionsOperationEvidence, type CurrentOptionsOperationEvidence, type readOptionsOperationRequest } from './optionsOperationEvidence';
import { collectFaucetOperationEvidence, type CurrentFaucetOperationEvidence, type readFaucetOperationRequest } from './faucetOperationEvidence';
import { collectFaucetRecoveryEvidence, type CurrentFaucetRecoveryEvidence, type readFaucetRecoveryRequest } from './faucetRecoveryEvidence';
import { collectFaucetProofSession, type FaucetProofSessionEvidence, type readFaucetProofSessionRequest } from './t3ProofSession';
import { collectT3ProofMaterial, type T3ProofMaterialEvidence, type T3ProofMaterialRequest } from './t3ProofMaterial';
import { collectLaunchpadOperationEvidence, type CurrentLaunchpadOperationEvidence, type readLaunchpadOperationRequest } from './launchpadOperationEvidence';
import { collectLaunchpadSalesEvidence, type CurrentLaunchpadSalesEvidence, type CurrentLaunchpadSalesRequest } from './launchpadSalesEvidence';
import { collectPoolExecutionEvidence, type CurrentPoolExecutionEvidence, collectPoolOperationEvidence, type CurrentPoolOperationEvidence, type readPoolOperationRequest } from './poolOperationEvidence';
import { collectLaunchpadTokenEvidence, type CurrentLaunchpadTokenEvidence, type readLaunchpadTokenRequest } from './launchpadTokenEvidence';
import { collectPerpsEvents, collectPerpsMarkets, collectPerpsPending, type CurrentPerpsEvents, type CurrentPerpsMarkets, type CurrentPerpsPending, type PerpsFeedFilter, type PerpsPageRequest } from './perpsPendingEvidence';
import { PostgresPerpsStore } from './perpsStore';
import { stepPerpsTracker } from './perpsTracker';
import { collectPerpsExecutionEvidence, collectPerpsOperationEvidence, type CurrentPerpsExecutionEvidence, type CurrentPerpsOperationEvidence, type readPerpsOperationRequest } from './perpsOperationEvidence';
import { collectWalletTransferEvidence, type CurrentWalletTransferEvidence, type readWalletTransferEvidenceRequest } from './walletTransferEvidence';
import { collectLaunchpadHolderRecoveryEvidence, type CurrentLaunchpadHolderRecoveryEvidence, type readLaunchpadHolderRecoveryRequest } from './launchpadHolderRecoveryEvidence';
import { collectLaunchpadHolderProofSession, type LaunchpadHolderProofSessionEvidence, type readLaunchpadHolderProofSessionRequest } from './launchpadHolderProofSession';
import { ProductEvidenceError } from './productEvidence';

export class OrderPageError extends Error {
  constructor(readonly status: 400 | 409 | 503, readonly code: 'invalid_cursor' | 'cursor_mismatch' | 'upstream_unavailable') {
    super(status === 503 ? 'Current order evidence is unavailable.' : 'The order cursor is invalid or expired.');
  }
}
export type CurrentOrdersRuntime = { start(): void; stop(): Promise<void>; status(): 'disabled' | 'connecting' | 'ready' | 'unavailable';
  page(options: { cursor?: string; limit?: number; owner?: string }): Promise<ReturnType<typeof pageOpenOrders>>;
  operationEvidence(request: ReturnType<typeof readT3OperationRequest>, signal?: AbortSignal, client?: string): Promise<CurrentT3OperationEvidence>;
  walletClaimEvidence(request: ReturnType<typeof readT3WalletClaimRequest>, signal?: AbortSignal, client?: string): Promise<T3RecordBurnEvidence>;
  orderWalletClaimEvidence(request: ReturnType<typeof readOrderWalletClaimRequest>, signal?: AbortSignal, client?: string): Promise<CurrentOrderWalletClaimEvidence>;
  poolExecutionEvidence(request: ReturnType<typeof readPoolOperationRequest>, signal?: AbortSignal, client?: string): Promise<CurrentPoolExecutionEvidence>;
  poolOperationEvidence(request: ReturnType<typeof readPoolOperationRequest>, signal?: AbortSignal, client?: string): Promise<CurrentPoolOperationEvidence>;
  launchpadTokenEvidence(request: ReturnType<typeof readLaunchpadTokenRequest>, signal?: AbortSignal, client?: string): Promise<CurrentLaunchpadTokenEvidence>;
  perpsExecutionEvidence(request: ReturnType<typeof readPerpsOperationRequest>, signal?: AbortSignal, client?: string): Promise<CurrentPerpsExecutionEvidence>;
  perpsOperationEvidence(request: ReturnType<typeof readPerpsOperationRequest>, signal?: AbortSignal, client?: string): Promise<CurrentPerpsOperationEvidence>;
  perpsPending(owner: string, page?: PerpsPageRequest, signal?: AbortSignal, client?: string): Promise<CurrentPerpsPending>;
  perpsMarkets(signal?: AbortSignal, client?: string): Promise<CurrentPerpsMarkets>;
  perpsEvents(page?: PerpsPageRequest & PerpsFeedFilter, signal?: AbortSignal, client?: string): Promise<CurrentPerpsEvents>;
  walletTransferEvidence(request: ReturnType<typeof readWalletTransferEvidenceRequest>, signal?: AbortSignal, client?: string): Promise<CurrentWalletTransferEvidence>;
  owedEvidence(request: OwedRequest, signal?: AbortSignal, client?: string): Promise<Awaited<ReturnType<typeof collectReleaseOwedEvidence>>>;
  owedOperationEvidence(request: ReturnType<typeof readOwedOperationRequest>, signal?: AbortSignal, client?: string): Promise<Awaited<ReturnType<typeof collectOwedOperationEvidence>>>;
  owedJournal(request: OwedJournalRequest, signal?: AbortSignal, client?: string): Promise<Awaited<ReturnType<typeof collectOwedJournalEvidence>>>;
  launchpadHolderRecoveryEvidence(request: ReturnType<typeof readLaunchpadHolderRecoveryRequest>, signal?: AbortSignal, client?: string): Promise<CurrentLaunchpadHolderRecoveryEvidence>;
  launchpadHolderProofSession(request: ReturnType<typeof readLaunchpadHolderProofSessionRequest>, signal?: AbortSignal, client?: string): Promise<LaunchpadHolderProofSessionEvidence>;
  launchpadSales(request: CurrentLaunchpadSalesRequest, signal?: AbortSignal, client?: string): Promise<CurrentLaunchpadSalesEvidence>;
  launchpadOperationEvidence(request: ReturnType<typeof readLaunchpadOperationRequest>, signal?: AbortSignal, client?: string): Promise<CurrentLaunchpadOperationEvidence>;
  optionsOperationEvidence(request: ReturnType<typeof readOptionsOperationRequest>, signal?: AbortSignal, client?: string): Promise<CurrentOptionsOperationEvidence>;
  faucetOperationEvidence(request: ReturnType<typeof readFaucetOperationRequest>, signal?: AbortSignal, client?: string): Promise<CurrentFaucetOperationEvidence>;
  faucetProofSession(request: ReturnType<typeof readFaucetProofSessionRequest>, signal?: AbortSignal, client?: string): Promise<FaucetProofSessionEvidence>;
  t3ProofMaterial(request: T3ProofMaterialRequest, signal?: AbortSignal, client?: string): Promise<T3ProofMaterialEvidence>;
  faucetRecoveryEvidence(request: ReturnType<typeof readFaucetRecoveryRequest>, signal?: AbortSignal, client?: string): Promise<CurrentFaucetRecoveryEvidence>;
  spotOperationEvidence(request: ParsedSpotOperationRequest, signal?: AbortSignal, client?: string): Promise<CurrentSpotOperationEvidence> };
function cursorSnapshot(cursor: string): string {
  try {
    if (!cursor || cursor.length > 1024 || !/^[A-Za-z0-9_-]+$/.test(cursor)) throw Error();
    const bytes = Buffer.from(cursor, 'base64url'); if (bytes.toString('base64url') !== cursor) throw Error();
    const value = JSON.parse(bytes.toString('utf8'));
    if (typeof value?.snapshotId !== 'string' || !/^[0-9a-f]{64}$/.test(value.snapshotId)) throw Error();
    return value.snapshotId;
  } catch { throw new OrderPageError(400, 'invalid_cursor'); }
}
/** A page never refreshes rows underneath a cursor. Immutable snapshots remain
 * durable; current publication moves forward only after fresh collection. */
export async function readOrderPage(store: Pick<OrderStore, 'current' | 'snapshot'>, release: OrderRelease, options: { cursor?: string; limit?: number; owner?: string }, now = Date.now()) {
  const limit = options.limit ?? 50;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new OrderPageError(400, 'invalid_cursor');
  const snapshot = options.cursor === undefined ? await store.current() : await store.snapshot(cursorSnapshot(options.cursor));
  if (!snapshot) throw new OrderPageError(options.cursor === undefined ? 503 : 409, options.cursor === undefined ? 'upstream_unavailable' : 'cursor_mismatch');
  try { return pageOpenOrders(snapshot, release, { ...options, limit, now }); }
  catch { throw new OrderPageError(options.cursor === undefined ? 503 : 409, options.cursor === undefined ? 'upstream_unavailable' : 'cursor_mismatch'); }
}
export function createOrdersRuntime(deps: RuntimeDeps, options: {
  poolFactory?: (url: string, hash: string, options?: ReleasePoolOptions) => Promise<LedgerSqlPool>;
  catalog?: LedgerCatalog;
} = {}): CurrentOrdersRuntime {
  const { config, manifest, logger, source } = deps;
  const native = currentNativeRuntime(config.network, manifest);
  if (!native) throw Error('Current orders require the validated current release');
  const release = bindOrderRelease(native);
  const pools: LedgerSqlPool[] = [];
  let store: PostgresOrderStore | undefined, pageStore: Pick<OrderStore, 'current' | 'snapshot'> | undefined, perps: PostgresPerpsStore | undefined;
  let perpsPruned = 0, perpsFailures = 0;
  const closePools = async () => {
    store = undefined; pageStore = undefined; perps = undefined;
    const closed = await Promise.allSettled(pools.splice(0).map(pool => pool.end()));
    const failure = closed.find(result => result.status === 'rejected');
    if (failure) throw failure.reason;
  };
  let stopped = false, started = false, failures = 0;
  let timer: NodeJS.Timeout | undefined, work: Promise<void> | undefined, controller: AbortController | undefined;
  let state: ReturnType<CurrentOrdersRuntime['status']> = config.databaseUrl ? 'connecting' : 'disabled';
  const evidenceRequests = createOperationEvidenceGate({ observe: (event, detail) => {
    if (event === 'started') deps.metrics.observe('evidence_gate_wait_ms', detail.waitedMs ?? 0);
    else deps.metrics.count('evidence_gate_refused', 1, { scope: detail.scope ?? 'service' });
  } });
  const schedule = (ms: number) => { if (!stopped) { timer = setTimeout(run, ms); timer.unref(); } };
  const cycle = async () => {
    try {
      if (!store) {
        const catalog = options.catalog ?? runningLedgerBuild?.catalog;
        if (!catalog) throw Error('Canonical compiled order catalog is unavailable');
        runningLedgerBuild?.assertCurrent();
        const open = options.poolFactory ?? createReleaseLedgerPool;
        const settings = { statementTimeoutMs: 5_000, metrics: deps.metrics };
        // One connection for each running evidence collection, and one for this cycle.
        const workers = await open(config.databaseUrl!, native.manifestHash, { ...settings, size: EVIDENCE_GATE_LIMITS.concurrency + 1, role: 'worker' });
        pools.push(workers);
        await new PostgresLedgerStore(workers).initialize();
        await assertLedgerDatabaseReady(workers, native.manifestHash, catalog);
        if (stopped) return;
        // Child replay views can queue on the same row. Only snapshot pages may
        // check out this release's fourth orders connection.
        const pages = await open(config.databaseUrl!, native.manifestHash, { ...settings, size: 1, role: 'read' });
        pools.push(pages);
        if (stopped) return;
        pageStore = new PostgresOrderStore(pages, release);
        store = new PostgresOrderStore(workers, release);
        perps = new PostgresPerpsStore(workers, native.manifestHash);
      }
      // Every cycle, also one that later fails or times out (a long seeding),
      // removes a bounded batch of replay state no request can select again.
      await store.replays.collectGarbage(ACCOUNT_REPLAY_VERSION).catch(error => logger.warn('replay garbage collection failed', { error: errorDiagnostic(error) }));
      if (stopped) return;
      controller = new AbortController();
      const timeout = setTimeout(() => controller?.abort(new DOMException('Order collection deadline', 'TimeoutError')), 20_000); timeout.unref();
      try {
        const snapshot = await collectCurrentOrders(source, release, store, { signal: controller.signal });
        if (stopped) return;
        runningLedgerBuild?.assertCurrent();
        await store.publish(snapshot); state = 'ready'; failures = 0;
      } finally { clearTimeout(timeout); controller = undefined; }
      schedule(await followPerps() ? 200 : 2_000);
    } catch (error) {
      if (stopped) return;
      state = 'unavailable'; logger.warn('current order evidence unavailable', { error: errorDiagnostic(error) });
      if (!store) await closePools().catch(() => {});
      schedule(Math.min(30_000, 2_000 * 2 ** Math.min(failures++, 4)));
    }
  };
  /** One step of the Perps tracker, on this cycle's own database connection and after the orders are published. Its
   * failure never makes the order book unavailable: the cursor stays where it is and the answers say how far it read.
   * Returns true while there is more to catch up on. */
  const followPerps = async () => {
    if (!native.contracts.PerpsEngine || !store || !perps || stopped) return false;
    controller = new AbortController();
    const timeout = setTimeout(() => controller?.abort(new DOMException('Perps tracker deadline', 'TimeoutError')), 10_000); timeout.unref();
    try {
      const step = await stepPerpsTracker(native, source, store, perps, { signal: controller.signal }); perpsFailures = 0;
      deps.metrics.count('perps_tracker_step', 1, { step });
      if (step === 'current' && Date.now() - perpsPruned > 3_600_000) { perpsPruned = Date.now(); await perps.prune(Math.floor(Date.now() / 1000)); }
      return step === 'catching-up';
    } catch (error) {
      if (!stopped && (perpsFailures++ % 30 === 0)) logger.warn('perps tracker step failed', { error: errorDiagnostic(error) });
      return false;
    } finally { clearTimeout(timeout); controller = undefined; }
  };
  const run = () => { timer = undefined; if (!stopped && !work) work = cycle().finally(() => { work = undefined; }); };
  // All operation collectors share the worker pool and the same live-work cap; a request
  // that finds it taken waits its client's fair turn (see operationEvidenceGate.ts).
  // Completed results are never reused for a later current-chain request.
  const evidence = async <T>(collect: (store: PostgresOrderStore, signal: AbortSignal) => Promise<T>,
    unavailable: () => Error, signal?: AbortSignal, client?: string): Promise<T> => {
    const currentStore = store;
    if (!currentStore || stopped) throw unavailable();
    runningLedgerBuild?.assertCurrent();
    return evidenceRequests.run(async active => {
      const result = await collect(currentStore, active); runningLedgerBuild?.assertCurrent(); return result;
    }, unavailable, signal, client);
  };
  return {
    status: () => state,
    start() { if (started || stopped || !config.databaseUrl) return; started = true; run(); },
    async stop() {
      stopped = true; clearTimeout(timer); controller?.abort();
      await Promise.allSettled([work, evidenceRequests.stop()]);
      state = 'unavailable'; await closePools();
    },
    async page(query) {
      if (!pageStore || stopped) throw new OrderPageError(503, 'upstream_unavailable');
      runningLedgerBuild?.assertCurrent();
      return readOrderPage(pageStore, release, query);
    },
    operationEvidence(request, signal, client) {
      return evidence((store, active) => collectT3OperationEvidence(native, source, store, request, active),
        () => new T3EvidenceError(503, 'upstream_unavailable'), signal, client);
    },
    walletClaimEvidence(request, signal, client) {
      return evidence((store, active) => collectT3RecordBurnEvidence(native, source, store, request, active),
        () => new T3EvidenceError(503, 'upstream_unavailable'), signal, client);
    },
    orderWalletClaimEvidence(request, signal, client) {
      return evidence((store, active) => collectOrderWalletClaimEvidence(native, source, store, request, active),
        () => new SpotEvidenceError(503, 'upstream_unavailable'), signal, client);
    },
    spotOperationEvidence(request, signal, client) {
      return evidence((store, active) => collectSpotOperationEvidence(native, source, store, request, active),
        () => new SpotEvidenceError(503, 'upstream_unavailable'), signal, client);
    },
    poolExecutionEvidence(request, signal, client) {
      return evidence((store, active) => collectPoolExecutionEvidence(native, source, store, request, active),
        () => new ProductEvidenceError(503, 'upstream_unavailable'), signal, client);
    },
    poolOperationEvidence(request, signal, client) {
      return evidence((store, active) => collectPoolOperationEvidence(native, source, store, request, active),
        () => new ProductEvidenceError(503, 'upstream_unavailable'), signal, client);
    },
    launchpadTokenEvidence(request, signal, client) {
      return evidence((store, active) => collectLaunchpadTokenEvidence(native, source, store, request, active),
        () => new ProductEvidenceError(503, 'upstream_unavailable'), signal, client);
    },
    perpsExecutionEvidence(request, signal, client) {
      return evidence((store, active) => collectPerpsExecutionEvidence(native, source, store, request, active),
        () => new ProductEvidenceError(503, 'upstream_unavailable'), signal, client);
    },
    perpsOperationEvidence(request, signal, client) {
      return evidence((store, active) => collectPerpsOperationEvidence(native, source, store, request, active),
        () => new ProductEvidenceError(503, 'upstream_unavailable'), signal, client);
    },
    perpsPending(owner, page, signal, client) {
      return evidence((store, active) => { if (!perps) throw new ProductEvidenceError(503, 'upstream_unavailable'); return collectPerpsPending(native, source, store, perps, owner, page, active); },
        () => new ProductEvidenceError(503, 'upstream_unavailable'), signal, client);
    },
    perpsMarkets(signal, client) {
      return evidence((store, active) => collectPerpsMarkets(native, source, store, perps, active), () => new ProductEvidenceError(503, 'upstream_unavailable'), signal, client);
    },
    perpsEvents(page, signal, client) {
      return evidence((store, active) => { if (!perps) throw new ProductEvidenceError(503, 'upstream_unavailable'); return collectPerpsEvents(native, source, store, perps, page, active); },
        () => new ProductEvidenceError(503, 'upstream_unavailable'), signal, client);
    },
    walletTransferEvidence(request, signal, client) {
      return evidence((store, active) => collectWalletTransferEvidence(native, source, store, request, active),
        () => new ProductEvidenceError(503, 'upstream_unavailable'), signal, client);
    },
    owedEvidence(request, signal, client) { return evidence((store, active) => collectReleaseOwedEvidence(native, source, store, request, active), () => new ProductEvidenceError(503, 'upstream_unavailable'), signal, client); },
    owedOperationEvidence(request, signal, client) { return evidence((store, active) => collectOwedOperationEvidence(native, source, store, request, active), () => new ProductEvidenceError(503, 'upstream_unavailable'), signal, client); },
    owedJournal(request, signal, client) { return evidence((store, active) => collectOwedJournalEvidence(native, source, store, request, active), () => new ProductEvidenceError(503, 'upstream_unavailable'), signal, client); },
    launchpadHolderRecoveryEvidence(request, signal, client) {
      return evidence((store, active) => collectLaunchpadHolderRecoveryEvidence(native, source, store, request, active),
        () => new ProductEvidenceError(503, 'upstream_unavailable'), signal, client);
    },
    launchpadHolderProofSession(request, signal, client) {
      return evidence((store, active) => collectLaunchpadHolderProofSession(native, source, store, request, active),
        () => new ProductEvidenceError(503, 'upstream_unavailable'), signal, client);
    },
    launchpadSales(request, signal, client) {
      return evidence((store, active) => collectLaunchpadSalesEvidence(native, source, store, request, active),
        () => new ProductEvidenceError(503, 'upstream_unavailable'), signal, client);
    },
    launchpadOperationEvidence(request, signal, client) {
      return evidence((store, active) => collectLaunchpadOperationEvidence(native, source, store, request, active),
        () => new ProductEvidenceError(503, 'upstream_unavailable'), signal, client);
    },
    optionsOperationEvidence(request, signal, client) {
      return evidence((store, active) => collectOptionsOperationEvidence(native, source, store, request, active),
        () => new ProductEvidenceError(503, 'upstream_unavailable'), signal, client);
    },
    faucetProofSession(request, signal, client) {
      return evidence((store, active) => collectFaucetProofSession(native, source, store, request, active),
        () => new ProductEvidenceError(503, 'upstream_unavailable'), signal, client);
    },
    t3ProofMaterial(request, signal, client) {
      return evidence((_store, active) => collectT3ProofMaterial(native, source, request, active),
        () => new ProductEvidenceError(503, 'upstream_unavailable'), signal, client);
    },
    faucetRecoveryEvidence(request, signal, client) {
      return evidence((store, active) => collectFaucetRecoveryEvidence(native, source, store, request, active),
        () => new ProductEvidenceError(503, 'upstream_unavailable'), signal, client);
    },
    faucetOperationEvidence(request, signal, client) {
      return evidence((store, active) => collectFaucetOperationEvidence(native, source, store, request, active),
        () => new ProductEvidenceError(503, 'upstream_unavailable'), signal, client);
    },
  };
}
