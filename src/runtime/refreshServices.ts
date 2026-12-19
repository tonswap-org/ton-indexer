import { LedgerService } from '../ledger/service';
import { DlmmMarketService } from '../ledger/marketService';
import { PostgresLedgerStore, type LedgerSqlPool } from '../ledger/store';
import { PostgresMarketStore } from '../ledger/marketStore';
import type { CurrentDlmmMarketProjection } from '../ledger/currentDlmmMarketTypes';
import type { LedgerT3RedemptionBinding } from '../ledger/bindings';
import type { RuntimeDeps } from './worker';
import type { RefreshClient } from './refreshClient';

/** Construct identical release bindings in both threads. Background timers
 * are started only in ledgerRuntime, never by the execution thread. */
export function createRefreshServices(
  deps: Pick<RuntimeDeps, 'config' | 'manifest' | 'bindings' | 'registry' | 'source' | 'opcodes' | 'logger' | 'metrics'>,
  candidate: LedgerSqlPool, readCandidate: LedgerSqlPool, t3RedemptionBinding?: LedgerT3RedemptionBinding,
  client?: RefreshClient,
) {
  const { config, manifest, bindings, registry, source, opcodes, logger } = deps;
  const store = new PostgresLedgerStore(candidate), readStore = new PostgresLedgerStore(readCandidate);
  const ledger = new LedgerService(config.network, store, source, opcodes, logger, config.ledgerWorkers, {
    ownerRefresh: client && (account => client.owner(account)),
    readStore, metrics: deps.metrics, dependencyPools: manifest.runtime.spotMarkets.map(market => market.pool),
    tokens: bindings.jettonRoots,
    jettonRoots: bindings.jettonRoots.map(root => root.master),
    optionFactory: registry.OptionFactory, optionVault: registry.OptionVault,
    currentOptionsBinding: bindings.currentOptionsBinding,
    t3Hub: bindings.t3Hub, t3Root: bindings.t3Hub, t3RedemptionBinding,
    perpsEngine: registry.PerpsEngine, perpsEngineCodeHash: bindings.perpsEngineCodeHash,
    currentPerpsBinding: bindings.currentPerpsBinding,
    currentDlmmBinding: bindings.currentDlmmBinding, currentLaunchpadBinding: bindings.currentLaunchpadBinding,
    maxWatchedAccounts: config.ledgerMaxWatchedAccounts, maxWatchesPerClient: config.watchMaxPerClient, maxPagesPerSync: config.ledgerMaxPagesPerSync,
    maxRelatedAccounts: config.ledgerMaxRelatedAccounts,
  });
  const market = new DlmmMarketService(ledger, source, new PostgresMarketStore<CurrentDlmmMarketProjection>(candidate, 'dlmm-market-ledger-v2'), bindings.currentMarketBindings, logger, config.ledgerMaxRelatedAccounts, new PostgresMarketStore<CurrentDlmmMarketProjection>(readCandidate, 'dlmm-market-ledger-v2'),
    client && (pool => client.market(pool)));
  return { ledger, market };
}
