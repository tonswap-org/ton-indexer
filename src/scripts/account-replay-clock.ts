import { AsyncLocalStorage } from 'node:async_hooks';
import type { LedgerSqlPool } from '../ledger/store';

const fixtureClock = new AsyncLocalStorage<number>();

/** A retained head supplies wall time for the collector's freshness checks. */
export const atReplayTime = <T>(unixSeconds: number, work: () => T): T => fixtureClock.run(unixSeconds * 1000, work);

/** Embedded PostgreSQL and the timers it starts always run on the process clock. */
export const realReplayTime = <T>(work: () => T): T => fixtureClock.exit(work);

export function realTimeReplayPool(pool: LedgerSqlPool): LedgerSqlPool {
  return {
    query: (sql, params) => realReplayTime(() => pool.query(sql, params)),
    end: () => realReplayTime(() => pool.end()),
    async connect() {
      const client = await realReplayTime(() => pool.connect());
      return {
        query: (sql, params) => realReplayTime(() => client.query(sql, params)),
        release: destroy => realReplayTime(() => client.release?.(destroy)),
      };
    },
  };
}

/** Scope Date.now and warning collection to this test's lifetime. */
export async function withReplayClock<T>(work: () => Promise<T>): Promise<T> {
  const wallTime = Date.now;
  let overflow: Error | undefined;
  const record = (warning: Error) => { if (warning.name === 'TimeoutOverflowWarning') overflow ??= warning; };
  process.on('warning', record);
  Date.now = () => fixtureClock.getStore() ?? wallTime();
  try {
    const value = await work();
    await new Promise<void>(resolve => setImmediate(resolve));
    if (overflow) throw overflow;
    return value;
  } finally {
    Date.now = wallTime;
    process.removeListener('warning', record);
  }
}
