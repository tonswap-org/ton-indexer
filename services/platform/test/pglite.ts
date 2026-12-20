import type { PGlite } from '@electric-sql/pglite';
import type { Database, Sql } from '../src/db.js';

/** A PGlite database behind the service's Database interface. */
export function pgliteDatabase(pg: PGlite): Database {
  const adapter = (client: Pick<PGlite, 'query' | 'exec'>): Sql => ({
    async query<T>(sql: string, values?: unknown[]) {
      if (!values && sql.split(';').filter(value => value.trim()).length > 1) {
        const results = await client.exec(sql); return { rows: (results.at(-1)?.rows ?? []) as T[] };
      }
      const result = await client.query<T>(sql, values); return { rows: result.rows, rowCount: result.affectedRows };
    },
  });
  return { ...adapter(pg), transaction: fn => pg.transaction(tx => fn(adapter(tx as typeof pg))), close: () => pg.close() };
}
