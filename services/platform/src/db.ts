import pg from 'pg';
export interface QueryResult<T> { rows: T[]; rowCount?: number | null }
export interface Sql { query<T = Record<string, unknown>>(text: string, values?: unknown[]): Promise<QueryResult<T>> }
export interface Database extends Sql { transaction<T>(fn: (sql: Sql) => Promise<T>): Promise<T>; close(): Promise<void> }
export function postgres(databaseUrl: string): Database {
  const pool = new pg.Pool({ connectionString: databaseUrl, max: 12, connectionTimeoutMillis: 5000,
    statement_timeout: 15000, application_name: 'tonswap-platform' });
  // pg-pool has already removed an idle client by the time it emits the error.
  pool.on('error', () => console.warn('Platform PostgreSQL lost an idle connection'));
  const disconnected = new WeakMap<pg.PoolClient, Error>();
  function recordDisconnect(this: pg.PoolClient, error: Error) {
    if (!disconnected.has(this)) disconnected.set(this, error);
  }
  // pg-pool removes its idle listener during acquisition, before connect() resolves.
  pool.on('acquire', client => client.on('error', recordDisconnect));
  pool.on('release', (_error, client) => {
    client.off('error', recordDisconnect);
    disconnected.delete(client);
  });
  return {
    async query<T>(text: string, values?: unknown[]) {
      const result = await pool.query(text, values);
      return { rows: result.rows as T[], rowCount: result.rowCount };
    },
    async transaction(fn) {
      const client = await pool.connect();
      const sql: Sql = { async query<T>(text: string, values?: unknown[]) {
        const loss = disconnected.get(client);
        if (loss) throw loss;
        const result = await client.query(text, values);
        return { rows: result.rows as T[], rowCount: result.rowCount };
      } };
      let discard = false;
      try {
        await sql.query('BEGIN');
        const result = await fn(sql);
        await sql.query('COMMIT');
        return result;
      } catch (error) {
        if (!disconnected.has(client)) {
          try { await client.query('ROLLBACK'); }
          catch { discard = true; }
        }
        throw error;
      } finally {
        client.release(discard || disconnected.has(client));
      }
    },
    close: () => pool.end(),
  };
}
