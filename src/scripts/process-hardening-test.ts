import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import Fastify from 'fastify';
import { parse } from 'pg-connection-string';
import { installRequestDeadline } from '../api/deadline';
import { installErrorHandlers } from '../api/errors';
import { loadConfig } from '../config';
import { readDatabaseConnection } from '../config/database';
import { releasePoolConfig } from '../ledger/releasePool';
import { installFaultHandlers } from '../processFaults';
import { createIndexerShutdown } from '../shutdown';

async function faults() {
  const source = new EventEmitter(), logged: Array<[string, any]> = [], exits: number[] = [];
  let closes = 0, release!: () => void;
  const closing = new Promise<void>(resolve => { release = resolve; });
  const shutdown = createIndexerShutdown({ close: () => { closes++; return closing; }, onFailure: () => undefined, exit: code => exits.push(code) });
  installFaultHandlers({ logger: { error: (message, extra) => logged.push([message, extra]) }, shutdown: shutdown.afterFault, exit: code => exits.push(code), source: source as any });

  source.emit('unhandledRejection', new Error('one failed operation'), Promise.resolve());
  source.emit('unhandledRejection', 'not an error');
  await delay(5);
  assert.deepEqual(logged.map(([message]) => message), ['unhandled promise rejection', 'unhandled promise rejection']);
  assert.deepEqual(logged[0][1], { error: { name: 'Error', message: 'one failed operation' } }, 'recorded without a stack');
  assert.equal(closes, 0, 'an unhandled rejection does not stop the service'); assert.deepEqual(exits, []);

  source.emit('uncaughtException', new TypeError('broken invariant'));
  await delay(5);
  assert.equal(logged.at(-1)![0], 'uncaught exception'); assert.equal(closes, 1, 'an uncaught exception drains the process');
  assert.deepEqual(exits, [], 'the drain is given its time');
  release(); await delay(5);
  assert.deepEqual(exits, [1], 'a drain after a fault exits non-zero so the supervisor starts a clean process');

  const stuck = new EventEmitter(), stuckExits: number[] = [];
  installFaultHandlers({ logger: { error: () => undefined }, shutdown: () => undefined, exit: code => stuckExits.push(code), source: stuck as any });
  stuck.emit('uncaughtException', new Error('first')); assert.deepEqual(stuckExits, []);
  stuck.emit('uncaughtException', new Error('second')); assert.deepEqual(stuckExits, [1], 'a second fault while draining exits at once');

  const requested: number[] = [];
  await createIndexerShutdown({ close: async () => undefined, onFailure: () => undefined, exit: code => requested.push(code) })();
  assert.deepEqual(requested, [0], 'a requested stop still exits zero');
}

async function requestDeadline() {
  const app = Fastify(); let expired = 0, late = 0;
  installErrorHandlers(app);
  installRequestDeadline(app, 60, () => { expired++; });
  app.get('/fast', async () => ({ ok: true }));
  app.get('/slow', async () => { await delay(200); late++; return { ok: 'late' }; });
  app.get('/hung', () => new Promise(() => undefined));
  app.get('/stream', (_request, reply) => { reply.hijack(); reply.raw.writeHead(200, { 'content-type': 'text/event-stream' }); reply.raw.write('data: 1\n\n');
    setTimeout(() => reply.raw.end('data: 2\n\n'), 150); });
  try {
    assert.equal((await app.inject('/fast')).statusCode, 200);
    const started = Date.now();
    const [slow, hung, stream] = await Promise.all([app.inject('/slow'), app.inject('/hung'), app.inject('/stream')]);
    for (const response of [slow, hung]) {
      assert.equal(response.statusCode, 504); assert.deepEqual(response.json(), { error: 'The request took too long.', code: 'upstream_timeout' });
      assert.equal(response.headers['retry-after'], '1'); assert.equal(response.headers['cache-control'], 'no-store');
    }
    assert(Date.now() - started < 1_000, 'a handler that never answers does not hold its client');
    assert.equal(stream.statusCode, 200); assert.equal(stream.body, 'data: 1\n\ndata: 2\n\n', 'a response that has started is not cut');
    assert.equal(expired, 2);
    await delay(220); assert.equal(late, 1, 'the late handler result is discarded without a fault');
    assert.equal((await app.inject('/fast')).statusCode, 200);
  } finally { await app.close(); }
}

function database() {
  const read = (env: Record<string, string>) => readDatabaseConnection(env as NodeJS.ProcessEnv);
  const local = 'postgresql://ledger:fixture@127.0.0.1:5432/ledger', remote = 'postgresql://ledger:fixture@db.example.test:5432/ledger';
  // A database on this host is not encrypted by default; one on another host always is, and is verified.
  for (const url of [local, 'postgresql://ledger:fixture@localhost/ledger', 'postgresql://ledger:fixture@[::1]/ledger', 'postgresql:///ledger?host=/var/run/postgresql'])
    assert.equal(read({ INDEXER_DATABASE_URL: url }), url);
  const verified = read({ INDEXER_DATABASE_URL: remote })!;
  assert.equal(new URL(verified).searchParams.get('sslmode'), 'verify-full');
  assert.deepEqual(parse(verified).ssl, {}, 'full verification: the certificate chain and the host name');
  assert.equal(parse(releasePoolConfig(verified, 'a'.repeat(64)).connectionString).ssl !== false, true, 'the release pool keeps the TLS decision');
  assert.equal(read({ INDEXER_DATABASE_URL: remote, INDEXER_DATABASE_TLS: 'off' }), remote, 'clear text to another host only when the operator says so');
  assert.equal(new URL(read({ INDEXER_DATABASE_URL: local, INDEXER_DATABASE_TLS: 'verify' })!).searchParams.get('sslmode'), 'verify-full');
  const dir = mkdtempSync(join(tmpdir(), 'indexer-db-ca-'));
  try {
    const ca = join(dir, 'ca.pem'); writeFileSync(ca, '-----BEGIN CERTIFICATE-----\nfixture\n-----END CERTIFICATE-----\n');
    const pinned = read({ INDEXER_DATABASE_URL: remote, INDEXER_DATABASE_CA_FILE: ca })!;
    assert.deepEqual(parse(pinned).ssl, { ca: '-----BEGIN CERTIFICATE-----\nfixture\n-----END CERTIFICATE-----\n' });
    assert.throws(() => read({ INDEXER_DATABASE_URL: remote, INDEXER_DATABASE_CA_FILE: join(dir, 'missing.pem') }), /INDEXER_DATABASE_CA_FILE could not be read/);
    assert.throws(() => read({ INDEXER_DATABASE_URL: remote, INDEXER_DATABASE_TLS: 'off', INDEXER_DATABASE_CA_FILE: ca }), /requires INDEXER_DATABASE_TLS=verify/);
    assert.throws(() => read({ INDEXER_DATABASE_URL: local, INDEXER_DATABASE_CA_FILE: ca }), /requires INDEXER_DATABASE_TLS=verify/);
    assert.throws(() => read({ INDEXER_DATABASE_URL: `${remote}?sslmode=require`, INDEXER_DATABASE_CA_FILE: ca }), /cannot be combined with TLS parameters/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
  assert.equal(read({ INDEXER_DATABASE_URL: `${remote}?sslmode=verify-full` }), `${remote}?sslmode=verify-full`, 'a URL with its own TLS parameters keeps them');
  assert.throws(() => read({ INDEXER_DATABASE_URL: `${remote}?sslmode=disable`, INDEXER_DATABASE_TLS: 'verify' }), /cannot be combined with TLS parameters/);
  for (const value of ['', 'on', 'require', 'true']) assert.throws(() => read({ INDEXER_DATABASE_URL: remote, INDEXER_DATABASE_TLS: value }), /INDEXER_DATABASE_TLS must be off or verify/);
  assert.throws(() => read({ INDEXER_DATABASE_TLS: 'verify' }), /require INDEXER_DATABASE_URL/);
  assert.equal(read({}), undefined);
  assert.throws(() => read({ INDEXER_DATABASE_URL: remote, INDEXER_DATABASE_TLS: 'nope' }), error => !String(error).includes('fixture'), 'a refusal never repeats the URL');

  // Every pool carries a statement limit; the order runtime's own shorter limit replaces it.
  for (const ms of [5_000, 15_000, 120_000]) {
    const pool = parse(releasePoolConfig(verified, 'a'.repeat(64), { statementTimeoutMs: ms }).connectionString);
    assert.equal(pool.statement_timeout, String(ms)); assert.deepEqual(pool.ssl, {});
  }
  assert.throws(() => releasePoolConfig(local, 'a'.repeat(64), { statementTimeoutMs: 0 }), /Invalid release statement timeout/);

  const saved = { ...process.env };
  try {
    process.env = { ...saved, INDEXER_DATABASE_URL: remote };
    delete process.env.INDEXER_DATABASE_URL_FILE;
    const config = loadConfig();
    assert.equal(new URL(config.databaseUrl!).searchParams.get('sslmode'), 'verify-full');
    assert.deepEqual([config.requestDeadlineMs, config.databaseReadStatementTimeoutMs, config.databaseStatementTimeoutMs], [30_000, 15_000, 120_000]);
    const refuses = (values: Record<string, string>, pattern: RegExp) => { process.env = { ...saved, ...values }; assert.throws(loadConfig, pattern); };
    refuses({ INDEXER_REQUEST_DEADLINE_MS: '19999' }, /INDEXER_REQUEST_DEADLINE_MS/);
    refuses({ INDEXER_DATABASE_READ_STATEMENT_TIMEOUT_MS: '30001' }, /must not exceed INDEXER_REQUEST_DEADLINE_MS/);
    refuses({ INDEXER_DATABASE_STATEMENT_TIMEOUT_MS: '999' }, /INDEXER_DATABASE_STATEMENT_TIMEOUT_MS/);
    refuses({ INDEXER_DATABASE_URL: remote, INDEXER_DATABASE_TLS: 'maybe' }, /INDEXER_DATABASE_TLS must be off or verify/);
  } finally { process.env = saved; }
}

async function main() {
  await faults();
  await requestDeadline();
  database();
  console.log('process faults drain or are recorded, every request has a deadline, every pool has a statement limit, remote databases are verified TLS');
}
main().catch(error => { console.error(error); process.exitCode = 1; });
