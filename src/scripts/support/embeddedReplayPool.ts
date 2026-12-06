import type { PGlite } from '@electric-sql/pglite';
import type { LedgerSqlPool } from '../../ledger/store';

// PGlite has one SQL session. Give a transaction exclusive use of it as the
// existing market store suite does. A native run uses actual independent clients.
export function embeddedReplayPool(db: PGlite): LedgerSqlPool {
  let tail = Promise.resolve();
  const connect = async () => {
    const previous = tail;
    let release!: () => void;
    tail = new Promise<void>(r => { release = r; });
    await previous;
    return { release, query: (query: string, params?: unknown[]) => db.query(query, params) };
  };
  return { connect, query: async (query, params) => {
    const client = await connect();
    try { return await client.query(query, params); } finally { client.release(); }
  }, end: () => db.close() };
}
