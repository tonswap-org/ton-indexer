import assert from 'node:assert/strict';
import { loadConfig, singleClientCeiling } from '../config';
import { canonicalClient, EDGE_CLIENT_HEADER, EDGE_KEY_HEADER, rateLimitKey, RateLimiter } from '../api/rateLimit';

const names = ['accounts', 'stream', 'snapshot', 'rpc', 'docs', 'default'] as const;
const config = {
  ...loadConfig(), rateLimitEnabled: true, rateLimitWindowMs: 1500, rateLimitMax: 2,
  rateLimitBuckets: Object.fromEntries(names.map(name => [name, { windowMs: 1500, max: 2 }])) as ReturnType<typeof loadConfig>['rateLimitBuckets']
};
const key = 'e'.repeat(32), socket = { remoteAddress: '127.0.0.1' };
const request = (client: string | string[], supplied: string | string[] | undefined = key) => ({ socket,
  headers: { [EDGE_CLIENT_HEADER]: client, [EDGE_KEY_HEADER]: supplied, 'x-forwarded-for': '203.0.113.250' } });
assert.deepEqual(rateLimitKey(request('203.0.113.1'), key), { key: '203.0.113.1', identity: 'edge' });
// One IPv6 client owns its whole /64: no spelling and no choice of the low 64 bits is another client.
assert.deepEqual(rateLimitKey(request('2001:db8::1'), key), { key: '2001:db8:0:0::/64', identity: 'edge' });
for (const same of ['2001:db8::1', '2001:0db8:0:0:0:0:0:1', '2001:db8::ffff:ffff:ffff:ffff', '2001:DB8:0:0:1234::', '2001:db8::192.0.2.1'])
  assert.equal(canonicalClient(same), '2001:db8:0:0::/64');
assert.notEqual(canonicalClient('2001:db8:0:1::1'), canonicalClient('2001:db8::1'));
for (const mapped of ['::ffff:203.0.113.7', '::ffff:cb00:7107', '0:0:0:0:0:ffff:cb00:7107']) assert.equal(canonicalClient(mapped), '203.0.113.7');
assert.equal(canonicalClient('::1'), '0:0:0:0::/64'); assert.equal(canonicalClient('fe80::1%eth0'), 'fe80:0:0:0::/64');
assert.equal(canonicalClient('unknown'), 'unknown'); assert.equal(canonicalClient(canonicalClient('2001:db8::1')), '2001:db8:0:0::/64');
assert.deepEqual(rateLimitKey({ socket: { remoteAddress: '::ffff:127.0.0.1' }, headers: {} }, key), { key: '127.0.0.1', identity: 'socket' });
for (const req of [request('203.0.113.1', ''), request('203.0.113.1', 'f'.repeat(32)), request('203.0.113.1', 'x'),
  request('not-an-ip'), request('203.0.113.1,203.0.113.2'), request(['203.0.113.1']), request('203.0.113.1', [key]),
  { socket, headers: { 'x-forwarded-for': '203.0.113.3' } }]) assert.deepEqual(rateLimitKey(req, key), { key: socket.remoteAddress, identity: 'socket' });
assert.equal(rateLimitKey(request('203.0.113.1'), undefined).identity, 'socket');
assert.equal(rateLimitKey(request('203.0.113.1'), '').identity, 'socket');

const originalNow = Date.now; let now = 10_000; Date.now = () => now;
try {
  const limiter = new RateLimiter(config);
  const a = rateLimitKey(request('203.0.113.1'), key), b = rateLimitKey(request('203.0.113.2'), key);
  assert(limiter.check(a.key).allowed); assert(limiter.check(a.key).allowed); assert(!limiter.check(a.key).allowed); assert(limiter.check(b.key).allowed);
  assert.equal(limiter.check(a.key).retryAfterSeconds, 2); now += 501; assert.equal(limiter.check(a.key).retryAfterSeconds, 1);
  now += 999; assert(limiter.check(a.key).allowed);
  const forged = new RateLimiter(config);
  for (let i = 0; i < 3; i++) assert.equal(forged.check(rateLimitKey(request(`203.0.113.${i + 1}`, 'wrong'), key).key).allowed, i < 2);
  const rotating = new RateLimiter(config);
  for (let i = 0; i < 3; i++) assert.equal(rotating.check(rateLimitKey(request(`2001:db8::${(i + 1).toString(16)}`), key).key).allowed, i < 2,
    'addresses of one /64 share one budget');

  // A full counter table never refuses a client: the oldest window is given up instead.
  const bounded = new RateLimiter({ ...config, rateLimitMaxKeys: 2 });
  assert(bounded.check('client-1').allowed); now += 1;
  assert(bounded.check('client-2').allowed); now += 1;
  for (let i = 3; i <= 50; i++) {
    const admitted = bounded.check(`client-${i}`);
    assert.equal(admitted.allowed, true, 'a client that fills the table cannot have the next client refused');
    assert.equal(admitted.scope, 'client'); assert.equal(bounded.getTrackedKeyCount(), 2, 'the table stays bounded');
  }
  // The windows still present are enforced.
  assert(bounded.check('client-50').allowed); assert.equal(bounded.check('client-50').allowed, false);
  assert(bounded.check('client-49').allowed); assert.equal(bounded.check('client-49').allowed, false);
  now += 1500;
  assert(bounded.check('client-49').allowed, 'expired counters release their budget');

  // The client's own budget is checked first; the global ceiling is charged only for admitted requests.
  const global = new RateLimiter({ ...config, rateLimitGlobalMax: 4, rateLimitGlobalWindowMs: 1500 });
  assert(global.check('first').allowed); assert(global.check('first').allowed);
  for (let i = 0; i < 5; i++) {
    const refused = global.check('first');
    assert.equal(refused.allowed, false); assert.equal(refused.scope, 'client');
  }
  assert(global.check('second', 'accounts').allowed, 'client refusals must not exhaust the global budget');
  assert(global.check('third', 'rpc').allowed);
  const rejected = global.check('fourth');
  assert.equal(rejected.allowed, false); assert.equal(rejected.scope, 'global'); assert.equal(rejected.retryAfterSeconds, 2);
  assert.equal(global.getTrackedKeyCount(), 3, 'global refusals must not allocate a client counter');
  assert.equal(global.check('first').scope, 'client', 'a client over its own budget is told so, even at the global ceiling');
  now += 1500;
  assert(global.check('fourth').allowed);

  // One client at every budget of the shipped configuration stays below the ceiling; others are still admitted.
  for (const mode of ['production', 'dev'] as const) {
    const previous = process.env.INDEXER_MODE; process.env.INDEXER_MODE = mode;
    let shipped: ReturnType<typeof loadConfig>;
    try { shipped = loadConfig(); } finally { if (previous === undefined) delete process.env.INDEXER_MODE; else process.env.INDEXER_MODE = previous; }
    const ceiling = singleClientCeiling(shipped);
    assert(ceiling < shipped.rateLimitGlobalMax / 2, `${mode}: one client reaches less than half of the global ceiling`);
    const shippedLimiter = new RateLimiter(shipped), start = now;
    let admitted = 0;
    for (let step = 0; now - start < shipped.rateLimitGlobalWindowMs; step++, now += 1_000)
      for (const name of names) for (let i = 0; i < shipped.rateLimitBuckets[name].max + 1; i++) if (shippedLimiter.check('greedy', name).allowed) admitted++;
    assert(admitted > 0 && admitted <= ceiling, `${mode}: ${admitted} admitted, at most ${ceiling}`);
    const other = shippedLimiter.check('other'); assert(other.allowed, 'a greedy client leaves the service open to others');
    now += shipped.rateLimitGlobalWindowMs;
  }
  // A configuration in which one client could reach the ceiling is refused by name.
  const saved = { ...process.env };
  try {
    delete process.env.INDEXER_MODE; delete process.env.RATE_LIMIT_BUCKETS_JSON; delete process.env.RATE_LIMIT_MAX;
    process.env.RATE_LIMIT_GLOBAL_MAX = String(singleClientCeiling(loadConfig()));
    assert.throws(loadConfig, /RATE_LIMIT_GLOBAL_MAX must be greater than \d+, the most one client can be admitted/);
    process.env.RATE_LIMIT_GLOBAL_MAX = String(singleClientCeiling({ ...loadConfigWithout('RATE_LIMIT_GLOBAL_MAX') }) + 1);
    assert.doesNotThrow(loadConfig);
    process.env.RATE_LIMIT_GLOBAL_MAX = '10'; process.env.RATE_LIMIT_ENABLED = 'false';
    assert.doesNotThrow(loadConfig, 'the ceiling is not checked when limiting is off');
  } finally { process.env = saved; }

  const disabled = new RateLimiter({ ...config, rateLimitEnabled: false });
  for (let i = 0; i < 5; i++) assert(disabled.check('same').allowed);
  assert.equal(disabled.check('same').retryAfterSeconds, 2);
} finally { Date.now = originalNow; }
function loadConfigWithout(name: string) {
  const value = process.env[name]; delete process.env[name];
  try { return loadConfig(); } finally { if (value !== undefined) process.env[name] = value; }
}
console.log('rate limit identities, client-first budgets, eviction instead of refusal, unreachable global ceiling and retry windows ok');
