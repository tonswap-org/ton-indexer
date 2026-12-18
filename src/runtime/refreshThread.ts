import { parentPort, workerData } from 'node:worker_threads';
import { loadConfig } from '../config';
import { parseCanonicalReleaseManifest } from '../config/releaseManifest';
import { deriveRuntimeManifestBindings } from '../config/runtimeManifestBindings';
import { loadOpcodes } from '../utils/opcodes';
import { createLogger } from '../utils/logger';
import { createChainRuntime } from './chainRuntime';
import { runningLedgerBuild } from '../ledger/buildIdentity';
import { validateT3RedemptionBinding } from '../ledger/bindings';
import { createReleaseLedgerPool } from '../ledger/releasePool';
import { assertLedgerDatabaseReady } from '../ledger/schemaReadiness';
import { createRefreshServices } from './refreshServices';
import type { RuntimeMetrics } from '../runtimeMetrics';
import type { RefreshInputs, RefreshTask, Reply, Metric } from './refreshClient';

const send = (message: Reply) => parentPort!.postMessage(message);

// Keep the existing bounded metrics registry on the HTTP side. Observations
// contain numbers and low-cardinality labels, never account state or proofs.
function metricsBridge(): RuntimeMetrics {
  let batch: Metric[] = [];
  const flush = () => {
    if (batch.length) send({ type: 'metrics', batch });
    batch = [];
  };
  const record = (metric: Metric) => {
    if (!batch.length) setImmediate(flush);
    batch.push(metric);
    if (batch.length >= 128) flush();
  };
  return {
    count: (key, n = 1, labels) => record(['count',key,n,labels]),
    gauge: (key, n, labels) => record(['gauge',key,n,labels]),
    observe: (key, n, labels) => record(['observe',key,n,labels]),
    snapshot: () => ({}), prometheus: () => '',
  };
}

let phase = 'configuration';
async function serve(inputs: RefreshInputs) {
  const config = loadConfig();
  if (!parentPort || !config.databaseUrl || !runningLedgerBuild ||
      runningLedgerBuild.identity.sha256 !== inputs.build || inputs.workers !== config.ledgerWorkers)
    throw Error('Ledger refresh runtime mismatch');
  phase = 'bindings';
  const manifest = parseCanonicalReleaseManifest(inputs.manifest, config.network);
  const bindings = deriveRuntimeManifestBindings(manifest.runtime);
  if (!bindings.currentLedgerDecodersQualified) throw Error('Unqualified ledger decoders');
  const redemption = inputs.redemption && validateT3RedemptionBinding(inputs.redemption, config.network);
  const logger = createLogger(config.logLevel);
  const metrics = metricsBridge(), opcodes = loadOpcodes();
  const chain = createChainRuntime(config, logger, metrics);
  phase = 'database';
  const pool = await createReleaseLedgerPool(config.databaseUrl, manifest.runtime.manifestHash,
    { size: config.ledgerWorkers * 3 + 2, role: 'worker', metrics, statementTimeoutMs: config.databaseStatementTimeoutMs });
  try {
    phase = 'catalog';
    await assertLedgerDatabaseReady(pool, manifest.runtime.manifestHash, runningLedgerBuild.catalog);
    runningLedgerBuild.assertCurrent();
    phase = 'services';
    const { ledger, market } = createRefreshServices({ config, logger, metrics, manifest, bindings,
      source: chain.source, registry: manifest.contracts, opcodes }, pool, pool, redemption);
    const execute = async ({ id, kind, account }: RefreshTask) => {
      try {
        if (kind === 'market') {
          await market.sync(account);
          send({ type: 'done', id });
        } else if (kind === 'owner') {
          const { status, retry, timings, generation, confirmedRegressions } = await ledger.runOwnerCycle(account);
          send({ type: 'done', id, result: { status, retry, timings, generation, confirmedRegressions } });
        } else throw Error('Invalid refresh task');
      } catch { send({ type: 'failed', id }); }
    };
    phase = 'running';
    await new Promise<void>(resolve => {
      parentPort!.on('message', (task: RefreshTask | { type: 'stop' }) => {
        if ('type' in task) { parentPort!.close(); resolve(); }
        else void execute(task);
      });
      send({ type: 'ready', build: inputs.build, manifestHash: manifest.runtime.manifestHash });
    });
  } finally {
    await Promise.all([chain.stop(), pool.end()]);
  }
}

void serve(workerData).catch(() => {
  // A failed connection can contain credentials. Only log the startup phase.
  createLogger('error').error('ledger refresh worker failed', { phase });
  process.exit(1);
});
