import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { workTimeout } from '../vitest.config.js';

/** The API with the log it has in production, over a database whose errors repeat everything a statement was given. */
const SCRIPT = `
import { randomUUID } from 'node:crypto';
import { loadConfig } from './src/config.ts';
import { createServer } from './src/server.ts';
const query = async (text, values) => { throw Object.assign(new Error('refused: ' + JSON.stringify(values)), { detail: process.env.MARK, input: process.env.MARK }); };
const config = loadConfig({ DATABASE_URL: 'postgres://platform:' + process.env.MARK + '@localhost/platform', DATA_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64'), APP_ORIGIN: 'https://app.example.test', PLATFORM_URL: 'https://app.example.test/platform', NETWORKS: 'testnet' });
config.dexRelease = { manifestHash: 'a'.repeat(64) };
const app = await createServer(config, { query, transaction: work => work({ query }), close: async () => {} });
const mark = process.env.MARK, headers = { origin: config.appOrigins[0], 'x-tonswap-release': 'a'.repeat(64), cookie: 'tonswap_session_dev=' + mark + '; __Host-tonswap_session=' + mark, 'x-csrf-token': mark, authorization: 'Bearer ' + mark, 'x-wallet-address': '0:' + '1'.repeat(64), 'x-wallet-network': 'testnet' };
const subscription = { endpoint: 'https://fcm.googleapis.com/fcm/send/' + mark, keys: { p256dh: mark, auth: mark }, applicationServerKey: mark, token: mark };
const answers = [];
for (const [method, url, payload] of [['GET', '/v1/auth/session?token=' + mark], ['GET', '/v1/health'], ['POST', '/v1/auth/logout', {}], ['POST', '/v1/push/subscriptions', subscription], ['DELETE', '/v1/push/subscriptions/' + randomUUID()],
  ['POST', '/v1/push/subscriptions', '{"endpoint":"' + mark], ['POST', '/v1/auth/verify', { token: mark, proof: { payload: mark, signature: mark } }], ['POST', '/v1/auth/challenge', { address: '0:' + '1'.repeat(64), network: 'testnet', extra: mark }], ['GET', '/v1/nowhere?token=' + mark]])
  answers.push(await app.inject({ method, url, headers: { ...headers, ...(payload ? { 'content-type': 'application/json' } : {}) }, payload }));
await app.close();
process.stderr.write(JSON.stringify(answers.map(answer => ({ status: answer.statusCode, body: answer.body, headers: answer.headers }))));
`;
it('tells no cookie, token, CSRF token, subscription query string or database error in its log or its answers', () => {
  const MARK = 'mark-5d1c7e90ab';
  // Starting the API under tsx and nine requests take 1.1-1.3 s of CPU (measured 2026-12-22).
  const run = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '--eval', SCRIPT], { cwd: fileURLToPath(new URL('..', import.meta.url)), encoding: 'utf8', timeout: workTimeout(1_500),
    env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', MARK } });
  expect(run.status, run.stderr).toBe(0);
  const answers = JSON.parse(run.stderr) as { status: number }[], lines = run.stdout.trim().split('\n').map(line => JSON.parse(line) as { msg: string });
  expect(answers.map(answer => answer.status)).toEqual([503, 503, 503, 503, 503, 400, 400, 400, 404]);
  expect(lines.filter(line => line.msg === 'incoming request')).toHaveLength(9);
  expect(run.stdout).not.toContain(MARK); expect(run.stderr).not.toContain(MARK);
}, workTimeout(1_600));
