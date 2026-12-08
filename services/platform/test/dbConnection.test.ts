import { EventEmitter } from 'node:events';
import pg from 'pg';
import { afterEach, expect, it, vi } from 'vitest';
import { postgres } from '../src/db.js';

afterEach(() => vi.restoreAllMocks());

function scriptedDatabase() {
  const client = Object.assign(new EventEmitter(), {
    query: vi.fn(async (_statement: string) => ({ rows: [], rowCount: 0 })),
    release: vi.fn((destroy?: boolean | Error) => { pool.emit('release', destroy, client); }),
  });
  const pool = Object.assign(new EventEmitter(), {
    connect: vi.fn(async () => { pool.emit('acquire', client); return client; }),
    end: vi.fn(async () => {}),
  });
  vi.spyOn(pg, 'Pool').mockImplementation(class {
    constructor() { return pool; }
  } as unknown as typeof pg.Pool);
  return { db: postgres('postgresql://scripted'), pool, client };
}

it('handles an idle pg-pool error after the pool removes the client', () => {
  const { pool, client } = scriptedDatabase();
  expect(() => pool.emit('error', Error('connection terminated'), client)).not.toThrow();
});

it.each(['BEGIN', 'work', 'between statements', 'COMMIT'])('reports the checked-out session loss at %s and destroys the client', async stage => {
  const { db, client } = scriptedDatabase();
  const loss = Object.assign(Error('backend terminated'), { code: '57P01' });
  client.query.mockImplementation(async statement => {
    if (statement === stage) { client.emit('error', loss); throw loss; }
    if (statement === 'ROLLBACK') throw Error('session is gone');
    return { rows: [], rowCount: 0 };
  });
  await expect(db.transaction(async sql => {
    if (stage === 'between statements') client.emit('error', loss);
    await sql.query('work');
  })).rejects.toBe(loss);
  expect(client.release).toHaveBeenCalledTimes(1);
  expect(client.release.mock.calls[0]?.[0]).toBeTruthy();
  expect(client.listenerCount('error')).toBe(0);
});

it('cleans up the listener on every healthy reuse', async () => {
  const { db, client } = scriptedDatabase();
  for (let i = 0; i < 12; i++) {
    await db.transaction(async sql => {
      expect(client.listenerCount('error')).toBe(1);
      await sql.query('SELECT 1');
    });
    expect(client.listenerCount('error')).toBe(0);
    expect(client.release.mock.lastCall?.[0]).toBeFalsy();
  }
});

it.each([true, false])('preserves a statement error when rollback succeeds=%s', async succeeds => {
  const { db, client } = scriptedDatabase();
  const failure = Object.assign(Error('original database failure'), { code: '23505' });
  client.query.mockImplementation(async statement => {
    if (statement === 'work') throw failure;
    if (statement === 'ROLLBACK' && !succeeds) throw Error('rollback could not be confirmed');
    return { rows: [], rowCount: 0 };
  });
  await expect(db.transaction(sql => sql.query('work'))).rejects.toBe(failure);
  expect(client.query.mock.calls.map(([statement]) => statement)).toEqual(['BEGIN', 'work', 'ROLLBACK']);
  expect(client.release).toHaveBeenCalledTimes(1);
  expect(Boolean(client.release.mock.lastCall?.[0])).toBe(!succeeds);
});
