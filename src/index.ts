import { writeSync } from 'node:fs';
import { loadConfig } from './config';
import { createLogger, errorDiagnostic } from './utils/logger';
import { createIndexerShutdown } from './shutdown';
import { installFaultHandlers } from './processFaults';
import { parseCanonicalReleaseManifest } from './config/releaseManifest';
import { loadRuntimeManifest, ManifestTransportError } from './config/manifestSource';
import { createManifestSupervisor } from './manifestSupervisor';
import { launchManifestWorker } from './manifestWorker';
import { startWorker } from './runtime/worker';

const logger = createLogger(process.env.LOG_LEVEL ?? 'info');
const startupFailure = (error: unknown): never => { logger.error('startup failed', { error: errorDiagnostic(error) }); return process.exit(1); };
/** A refused setting reaches the operator as the one sentence that names it, not as a stack trace. */
const configurationRefused = (error: unknown): never => {
  const reason = (error instanceof Error ? error.message : String(error)).replace(/[\r\n\u2028\u2029]+/g, ' ');
  writeSync(2, `indexer configuration refused: ${reason}\n`);
  return process.exit(1);
};
function readConfiguration<T>(read: () => T): T {
  try { return read(); } catch (error) { return configurationRefused(error); }
}
if (process.argv.includes('--manifest-worker')) {
  if (!process.send) startupFailure(Error('Manifest workers require the supervisor IPC channel'));
  else {
    let worker: Awaited<ReturnType<typeof startWorker>> | undefined;
    let starting: Promise<void> | undefined;
    const shutdown = createIndexerShutdown({ close: async () => { await starting; await worker?.close(); },
      onFailure: reason => logger.error('shutdown failed', { reason }) });
    process.on('SIGINT', shutdown); process.on('SIGTERM', shutdown);
    installFaultHandlers({ logger, shutdown: shutdown.afterFault });
    process.once('message', (message: any) => {
      starting = (async () => {
        if (message?.type !== 'manifest-start') throw Error('Invalid manifest worker initialization');
        const config = readConfiguration(loadConfig);
        const manifest = readConfiguration(() => parseCanonicalReleaseManifest(message.manifest, config.network));
        worker = await startWorker(manifest, { config, logger, ledger: { isolateRefreshes: true },
          onReady: () => { process.send?.({ type: 'manifest-ready', manifestHash: manifest.runtime.manifestHash }); } });
      })();
      void starting.catch(startupFailure);
    });
    process.once('disconnect', () => process.kill(process.pid, 'SIGTERM'));
  }
} else {
  const config = readConfiguration(loadConfig);
  const source = config.releaseManifestSource;
  if (!source) configurationRefused(Error('INDEXER_RELEASE_MANIFEST is required'));
  else {
    let initialRead = true;
    const supervisor = createManifestSupervisor({
      read: () => {
        const loading = loadRuntimeManifest(source, config.network);
        if (!initialRead) return loading;
        initialRead = false;
        return loading.catch(error => {
          if (error instanceof ManifestTransportError) return startupFailure(error);
          return configurationRefused(error);
        });
      },
      launch: manifest => launchManifestWorker(__filename, manifest),
      onError: error => logger.error('manifest reload failed', { error: errorDiagnostic(error) }),
    });
    const shutdown = createIndexerShutdown({ close: () => supervisor.stop(), timeoutMs: 30_000,
      onFailure: reason => logger.error('manifest supervisor shutdown failed', { reason }) });
    process.on('SIGTERM', shutdown); process.on('SIGINT', shutdown);
    installFaultHandlers({ logger, shutdown: shutdown.afterFault });
    void supervisor.start().catch(startupFailure);
  }
}
