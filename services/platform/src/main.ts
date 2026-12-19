import { writeSync } from 'node:fs';
import { loadConfig } from './config.js';
import { postgres } from './db.js';
import { verifyPlatformSchema } from './schemaShape.js';
import { Store } from './store.js';
import { Providers } from './providers.js';
import { PushSender } from './push.js';
import { createServer } from './server.js';
import { Worker } from './worker.js';

/** A refused setting reaches the operator as the one sentence that names it, not as a stack trace. */
function startConfig() {
  try { return loadConfig(); } catch (error) {
    writeSync(2, `platform configuration refused: ${error instanceof Error ? error.message : String(error)}\n`);
    return process.exit(1);
  }
}
const config = startConfig();
const db = postgres(config.databaseUrl, config.mode === 'api' ? 0 : config.workerConcurrency);
/** Migrations are a deployment step; API and worker processes never create schema. They run only on a database whose
 * platform tables are exactly the schema's, and otherwise stop with the sentence that names each table and difference. */
async function startSchema() {
  try { await db.transaction(verifyPlatformSchema); } catch (error) {
    writeSync(2, `platform database refused: ${error instanceof Error ? error.message : String(error)}\n`);
    await db.close(); return process.exit(1);
  }
}
await startSchema();
const store = new Store(db, config); const providers = new Providers(db, config); const push = new PushSender(config);
const server = config.mode !== 'worker' ? await createServer(config, db, { store, providers, push }) : null;
const worker = config.mode !== 'api' ? new Worker(config, store, providers, push) : null;
if (server) await server.listen({ host: config.host, port: config.port });
const running = worker?.run();
let stopping = false;
async function shutdown(): Promise<void> {
  if (stopping) return; stopping = true; worker?.stop();
  await server?.close(); await running; await db.close();
}
process.once('SIGINT', () => { void shutdown(); });
process.once('SIGTERM', () => { void shutdown(); });
