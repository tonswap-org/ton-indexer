import type { LedgerSqlPool } from '../../ledger/store';

/** The error pg 8 gives the statement that is running when PostgreSQL 16 terminates its backend (a server restart,
 * failover, `pg_terminate_backend`): the server's FATAL 57P01. */
export const terminatedBackend = () => Object.assign(new Error('terminating connection due to administrator command'),
  { code: '57P01', severity: 'FATAL', routine: 'ProcessInterrupts' });

/** Wraps a pool so that the next statement matching `control.at` loses its connection the way pg 8 reports it against
 * PostgreSQL 16.16 (logs/p2/n-c/repro/killed-client-with-listener.log): the server rolls the open transaction back,
 * that statement fails with `terminatedBackend()`, and every later statement on the same client, ROLLBACK included,
 * fails with an uncoded "Connection terminated unexpectedly". `released` records each release's destroy flag. */
export function droppingPool(base: LedgerSqlPool) {
  const control = { at: undefined as RegExp | undefined, released: [] as (boolean | undefined)[], thrown: undefined as Error | undefined };
  const pool: LedgerSqlPool = {
    query: (sql, params) => base.query(sql, params),
    end: () => base.end(),
    connect: async () => {
      const client = await base.connect();
      let dead = false;
      return {
        async query(sql, params) {
          if (dead) throw Error('Connection terminated unexpectedly');
          if (control.at?.test(sql)) {
            control.at = undefined; dead = true;
            await client.query('ROLLBACK').catch(() => undefined);
            throw control.thrown = terminatedBackend();
          }
          return client.query(sql, params);
        },
        release(destroy?: boolean) { control.released.push(destroy); client.release?.(); },
      };
    },
  };
  return { pool, control };
}
