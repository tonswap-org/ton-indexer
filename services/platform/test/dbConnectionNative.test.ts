import pg from 'pg';
import { afterEach, expect, it, vi } from 'vitest';
import { postgres } from '../src/db.js';
import { workTimeout } from '../vitest.config.js';

afterEach(() => vi.restoreAllMocks());

const url = process.env.PLATFORM_TEST_DATABASE_URL;
const sessionPid = 'SELECT pg_backend_pid() AS pid';
// A case spends at most about 0.3 s, a new pooled session and its backend included (measured 2026-12-20: 18-279 ms).
const caseTimeout = workTimeout(500);
// A statement held in flight sleeps as long as the case may run, so it is still running when it is terminated.
const inFlight = `SELECT pg_sleep(${caseTimeout / 1000})`;

it.skipIf(!url).each(['idle', 'BEGIN', 'statement', 'between statements'])(
  'survives a terminated PostgreSQL backend while %s and uses a new connection', async stage => {
    const target = new URL(url!);
    if (!['127.0.0.1', 'localhost'].includes(target.hostname) || !target.pathname.startsWith('/tonswap_platform_test_'))
      throw Error('A disposable platform test database on loopback is required');
    const RealPool = pg.Pool;
    const admin = new RealPool({ connectionString: target.toString(), max: 1 });
    let client!: pg.PoolClient;
    // Observe the physical session under the normal production pool. Listening for
    // end (rather than error) leaves both idle and checked-out error handling to it.
    vi.spyOn(pg, 'Pool').mockImplementation(class extends RealPool {
      constructor(config?: pg.PoolConfig) {
        super(config);
        this.on('acquire', raw => { client = raw; });
      }
    });
    const db = postgres(target.toString());
    const resume = Promise.withResolvers<void>();
    let work: Promise<unknown> | undefined;
    try {
      const pid = (await db.query<{ pid: number }>(sessionPid)).rows[0]!.pid;
      const ended = new Promise<void>(resolve => client.once('end', resolve));
      if (stage === 'BEGIN') {
        // Keep the real opening transaction command in flight until the control
        // session has observed it. The other cases use unmodified SQL.
        const query = client.query.bind(client);
        vi.spyOn(client, 'query').mockImplementationOnce((text: string) => {
          expect(text).toBe('BEGIN');
          return query(`BEGIN; ${inFlight}`);
        });
      }
      if (stage !== 'idle') {
        const entered = Promise.withResolvers<void>();
        work = db.transaction(async sql => {
          entered.resolve();
          if (stage === 'between statements') await resume.promise;
          return sql.query(stage === 'statement' ? inFlight : 'SELECT 1');
        }).then(() => undefined, error => error);
        if (stage === 'between statements') await entered.promise;
        else {
          // Sending the statement and one poll of the activity view take about 10 ms (measured 2026-12-20, 5-11 ms).
          await vi.waitFor(async () => {
            const activity = await admin.query('SELECT wait_event FROM pg_stat_activity WHERE pid=$1', [pid]);
            expect(activity.rows[0]?.wait_event).toBe('PgSleep');
          }, { timeout: workTimeout(100), interval: 25 });
        }
      }
      expect((await admin.query('SELECT pg_terminate_backend($1) AS killed', [pid])).rows[0].killed).toBe(true);
      await ended;
      resume.resolve();
      if (work) expect(await work).toMatchObject({ code: '57P01' });
      const fresh = await db.query<{ pid: number }>(sessionPid);
      expect(fresh.rows[0]!.pid).not.toBe(pid);
    } finally {
      resume.resolve();
      await work;
      await Promise.all([db.close(), admin.end()]);
    }
  }, caseTimeout,
);
