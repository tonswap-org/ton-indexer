import { LEDGER_SCHEMA_ACTION, LEDGER_SCHEMA_MISMATCH, PostgresLedgerStore } from '../ledger/store';
import { readDatabaseConnection } from '../config/database';
import { loadConfig } from '../config';
import { loadRuntimeManifest } from '../config/manifestSource';
import { createReleaseLedgerPool } from '../ledger/releasePool';
import { releaseDatabaseSchema } from '../releaseState';
import { errorDiagnostic } from '../utils/logger';

async function main() {
  const connectionString = readDatabaseConnection();
  if (!connectionString) throw new Error('A database URL secret is required');
  const config = loadConfig();
  if (!config.releaseManifestSource) throw Error('INDEXER_RELEASE_MANIFEST is required');
  const manifest = await loadRuntimeManifest(config.releaseManifestSource, config.network);
  const schema = releaseDatabaseSchema(manifest.runtime.manifestHash);
  const pool = await createReleaseLedgerPool(connectionString, manifest.runtime.manifestHash);
  try {
    await new PostgresLedgerStore(pool).initialize();
    console.log(`Ledger schema ${schema} is ready for release ${manifest.runtime.releaseId}.`);
  } catch (error) {
    if (error instanceof Error && error.message === LEDGER_SCHEMA_MISMATCH)
      throw new Error(`Ledger schema ${schema} was not created by this build. ${LEDGER_SCHEMA_ACTION}`, { cause: error.cause });
    throw error;
  } finally { await pool.end(); }
}
// The reason, never the connection URL: PostgreSQL, TLS and configuration errors name hosts, users and settings only.
main().catch(error => { console.error(`Ledger schema bootstrap failed: ${JSON.stringify(errorDiagnostic(error))}`); process.exitCode = 1; });
