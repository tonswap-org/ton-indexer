import type { FastifyInstance } from 'fastify';
import type { RegistryMetadata } from '../config/releaseManifest';
import { currentNativeRuntime, resolveServiceMetadata, type ServiceMetadataConfig } from '../api/serviceMetadata';
import { runningLedgerBuild, type AuthenticatedLedgerBuild } from './buildIdentity';
import { assertLedgerDatabaseReady } from './schemaReadiness';
import type { LedgerSqlPool } from './store';

/** The only release networks a durable ledger is admitted for, each with its TON global id. */
const READINESS_GLOBAL_ID: Partial<Record<ServiceMetadataConfig['network'], number>> = { testnet: -3, mainnet: -239 };

export function registerLedgerReadinessRoute(app: FastifyInstance, options: {
  config: ServiceMetadataConfig;
  metadata: RegistryMetadata;
  pool?: LedgerSqlPool;
  build?: AuthenticatedLedgerBuild;
}) {
  const build = options.build ?? runningLedgerBuild;
  app.get('/api/indexer/v1/ledger/readiness', { schema: { querystring: { type: 'object', additionalProperties: false } } }, async (_request, reply) => {
    reply.header('cache-control', 'no-store');
    try {
      const network = options.config.network, globalId = READINESS_GLOBAL_ID[network];
      const runtime = currentNativeRuntime(network, options.metadata);
      if (!runtime || globalId === undefined || runtime.network !== `ton:${network}` || runtime.globalId !== globalId || !options.pool || !build)
        throw Error('Native durable ledger identity is unavailable');
      build.assertCurrent();
      const database = await assertLedgerDatabaseReady(options.pool, runtime.manifestHash, build.catalog);
      build.assertCurrent();
      const service = resolveServiceMetadata(options.config, options.metadata);
      return { schema: 'tonswap-native-ledger-readiness-v1', ecosystem: 'ton', network, chainId: runtime.network,
        serviceId: service.serviceId, publicBaseUrl: service.publicBaseUrl,
        release: { releaseId: runtime.releaseId, manifestHash: runtime.manifestHash },
        build: { sha256: build.identity.sha256, sqlSha256: build.identity.sqlSha256 }, database, checkedAt: new Date().toISOString() };
    } catch {
      return reply.code(503).send({ code: 'ledger_not_ready', error: 'The current native durable ledger build or database is not ready.' });
    }
  });
}
