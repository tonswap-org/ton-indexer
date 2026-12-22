/** Each of these changes to the real source must be refused: by what reads it, by the list of places a secret may reach, or by a
 * proof that no longer holds. If one passes, the gate no longer sees what it is there to see. */
import { cpSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { Flow } from '../../scripts/formal/flow.js';
import { check } from '../../scripts/formal/lean.js';
import { readService } from '../../scripts/formal/service.js';
import { workTimeout } from '../../vitest.config.js';
import { root } from './replay.js';

const base = join(root, 'node_modules/.cache/platform-lean-controls'), ready = join(base, 'proofs');
type Change = readonly [file: string, from: string, to: string];
/** The parts of the service the gate reads, with these changes made. */
function copy(name: string, ...changes: Change[]): string {
  const at = join(base, name); rmSync(at, { recursive: true, force: true }); mkdirSync(at, { recursive: true });
  for (const part of ['src', 'migrations', 'formal', 'package.json']) cpSync(join(root, part), join(at, part), { recursive: true });
  symlinkSync(join(root, 'node_modules'), join(at, 'node_modules'));
  for (const [file, from, to] of changes) {
    const path = join(at, file), text = readFileSync(path, 'utf8'); expect(text.split(from).length, `${from} must be there once`).toBe(2); writeFileSync(path, text.replace(from, () => to));
  }
  return at;
}
/** These change nothing that the proofs are about, so the gate must accept them: it looks at what the source does, not at how it is written. */
const harmless: Change[] = [
  ['src/server.ts', "  app.get('/v1/push/config'", "  app.get('/v1/notifications/unread', async request => ({ unread: await store.unread(await authenticated(request)) }));\n  app.get('/v1/push/config'"],
  ['src/store.ts', '  async markRead(', `  async unread(session: Session): Promise<number> {
    return Number((await this.db.query<{ count: string }>('SELECT count(*) FROM platform_notifications WHERE wallet_address=$1 AND network=$2 AND read_at IS NULL', [session.walletAddress, session.network])).rows[0]?.count);
  }
  async markRead(`],
  ['src/store.ts', 'const live = await sql.query(', 'const current = await sql.query('], ['src/store.ts', 'if (!live.rows.length)', 'if (!current.rows.length)'],
  ['src/store.ts', 'Number(total.rows[0]?.count) >= 12', 'Number(total.rows[0]?.count) >= 20'], ['src/store.ts', "'Request a new wallet proof.'", "'Prove the wallet again.'"], ['src/tonProof.ts', "'Proof domain mismatch.'", "'This proof is for another site.'"],
];
beforeAll(async () => { rmSync(base, { recursive: true, force: true }); const at = copy('harmless', ...harmless); await check(at, { Source: readService(at).lean, Graph: new Flow(at).lean() }, ready); }, workTimeout(60_000));
afterAll(() => { rmSync(base, { recursive: true, force: true }); });

const session = "WHERE id=$1 AND wallet_address=$2 AND network=$3";
/** `by` is what must refuse it: the reading of the source, the list of places for secrets, or a file of formal/. */
type Control = [what: string, ...change: Change, by: string, says?: RegExp];
const controls: Control[] = [
  // Isolation.
  ['a rule is deleted by its identifier alone', 'src/store.ts', `'DELETE FROM platform_price_rules ${session}', [id, session.walletAddress, session.network]`, "'DELETE FROM platform_price_rules WHERE id=$1', [id]", 'Isolation', /own sessionW sessionN/],
  ['the network is dropped from a write', 'src/store.ts', "updated_at=now() WHERE id=$1 AND wallet_address=$3 AND network=$4',\n      [id, reason, session.walletAddress, session.network]", "updated_at=now() WHERE id=$1 AND wallet_address=$3',\n      [id, reason, session.walletAddress]", 'Isolation', /own sessionW sessionN/],
  ['wallet and network change places', 'src/store.ts', `read_at=COALESCE(read_at,now()) ${session}', [id, session.walletAddress, session.network]`, `read_at=COALESCE(read_at,now()) ${session}', [id, session.network, session.walletAddress]`, 'Isolation', /own sessionW sessionN/],
  ['the inbox of the whole network', 'src/store.ts', 'FROM platform_notifications WHERE wallet_address=$1 AND network=$2\n', 'FROM platform_notifications WHERE (wallet_address=$1 OR true) AND network=$2\n', 'Isolation', /own sessionW sessionN/],
  ['a route for the wallet the request names', 'src/server.ts', 'await store.preferences(session.walletAddress, session.network)', 'await store.preferences(String(request.headers.host), session.network)', 'Isolation', /own sessionW sessionN/],
  ['a new route without a session', 'src/server.ts', "  app.get('/v1/push/config'", "  app.get('/v1/push/all', async () => ({ rows: (await db.query('SELECT id FROM platform_subscriptions')).rows }));\n  app.get('/v1/push/config'", 'Account', /r\.auth ≠ Auth\.none/],
  ['a statement on user data outside the store', 'src/server.ts', "  app.get('/v1/push/config'", "  app.get('/v1/push/mine', async request => { const session = await authenticated(request); return (await db.query('SELECT id FROM platform_subscriptions WHERE wallet_address=$1 AND network=$2', [session.walletAddress, session.network])).rows; });\n  app.get('/v1/push/config'", 'Account', /s\.file = "store\.ts"/],
  ['a write that is only checked as a read', 'src/server.ts', 'const session = await authenticated(request, true); await store.markRead(', 'const session = await authenticated(request); await store.markRead(', 'Account', /r\.auth = Auth\.write/],
  ['a request is not asked for its CSRF token', 'src/server.ts', "if (write && (typeof csrf !== 'string' || !constantEquals(csrf, session.csrfToken)))", "if (write && typeof csrf !== 'string')", 'Account'],
  ['a request is not asked for its wallet', 'src/server.ts', "walletHeader !== session.walletAddress || networkHeader !== session.network))", "networkHeader !== session.network))", 'Account'],
  ['a write from any origin', 'src/server.ts', 'if (write) requireOrigin(request);', 'if (write && request.headers.origin) requireOrigin(request);', 'Account'],
  // Sessions.
  ['a login challenge can be used again', 'src/store.ts', 'AND network=$3 AND used_at IS NULL AND expires_at>now() RETURNING payload_hash', 'AND network=$3 AND expires_at>now() RETURNING payload_hash', 'Sessions', /uses sql_createSession_1/],
  ['a login challenge never expires', 'src/store.ts', 'AND network=$3 AND used_at IS NULL AND expires_at>now() RETURNING payload_hash', 'AND network=$3 AND used_at IS NULL RETURNING payload_hash', 'Sessions', /uses sql_createSession_1/],
  ['a session without a consumed challenge', 'src/store.ts', "      if (!consumed.rows.length) throw new ApiError(401, 'proof_replayed_or_expired', 'Request a new wallet proof.');\n", '', 'Sessions'],
  ['a revoked session authenticates', 'src/store.ts', 'WHERE token_hash=$1 AND revoked_at IS NULL AND expires_at>now()', 'WHERE token_hash=$1 AND expires_at>now()', 'Account', /findsSession/],
  ['a session never expires', 'src/store.ts', 'WHERE token_hash=$1 AND revoked_at IS NULL AND expires_at>now()', 'WHERE token_hash=$1 AND revoked_at IS NULL', 'Account', /findsSession/],
  ['a session token is stored as it is', 'src/store.ts', '[session.id, hash(session.token), walletAddress', '[session.id, session.token, walletAddress', 'secrets', /session token/],
  ['a challenge is stored as it is', 'src/store.ts', '[hash(payload), address, network, domain, expiresAt]', '[payload, address, network, domain, expiresAt]', 'secrets', /challenge/],
  // Devices and delivery.
  ['a device is registered without looking at the session again', 'src/store.ts', "      if (!live.rows.length) throw new ApiError(401, 'authentication_required', 'Verify wallet ownership to use notifications.');\n", '', 'Service'],
  ['the session is looked at without a lock', 'src/store.ts', 'AND revoked_at IS NULL AND expires_at>now() FOR UPDATE`', 'AND revoked_at IS NULL AND expires_at>now()`', 'Service', /locks/],
  ['a logout leaves the devices', 'src/store.ts', "retirement_reason='session_logout' WHERE session_id=$1 AND active\"", "retirement_reason='session_logout' WHERE session_id=$1 AND NOT active\"", 'Service', /retires/],
  ['an endpoint may have two devices', 'migrations/001_init.sql', ' endpoint_hash text UNIQUE NOT NULL', ' endpoint_hash text NOT NULL', 'reading', /No unique key \(endpoint_hash\)/],
  ['an endpoint is taken over without its keys', 'src/store.ts', 'if (previous.keys.auth !== input.keys.auth || previous.keys.p256dh', 'if (previous.keys.p256dh', 'Delivery'],
  ['a notification is sent without looking at the registration again', 'src/worker.ts', "    if (!await this.store.deliveryRegistration(job, subscription, 'check')) return;\n", '', 'Delivery'],
  ['the check before sending forgets the wallet', 'src/store.ts', "'id=$1 AND wallet_address=$2 AND network=$3 AND application_server_key=$4 AND encrypted_subscription=$5 AND active'", "'id=$1 AND (wallet_address=$2 OR true) AND network=$3 AND application_server_key=$4 AND encrypted_subscription=$5 AND active'", 'Delivery', /checksDevice/],
  ['device keys are stored as they are', 'src/store.ts', 'encrypt(input, this.config.encryptionKey), input.deviceName', 'JSON.stringify(input), input.deviceName', 'secrets', /push registration/],
  // The wallet's proof and the cipher.
  ['a proof for another domain', 'src/tonProof.ts', "input.proof.domain.value !== expected.domain || ", '', 'Checks'],
  ['a proof for another challenge', 'src/tonProof.ts', "  if (input.proof.payload !== expected.payload) reject('Proof challenge mismatch.');\n", '', 'Checks'],
  ['a proof of any age', 'src/tonProof.ts', 'age < -30 || age > 300', 'age < -30', 'Checks'],
  ['a wallet that the state does not derive', 'src/tonProof.ts', "    if (!contractAddress(address.workChain, state).equals(address)) reject('Wallet state does not derive the claimed address.');\n", '', 'Checks'],
  ['the signature is not checked', 'src/tonProof.ts', 'signature.length !== 64 || !signVerify(proofDigest(address, input.proof), signature, publicKey!)', 'signature.length !== 64', 'Checks'],
  ['the message leaves out the length of the domain', 'src/tonProof.ts', 'wc, address.hash, length,', 'wc, address.hash,', 'Bytes'],
  ['the key of a V5 wallet is read one bit off', 'src/tonProof.ts', 'slice.skip(65)', 'slice.skip(64)', 'Bytes'],
  ['a shortened tag is accepted', 'src/crypto.ts', ', { authTagLength: 16 }', '', 'reading', /Unmodelled decrypt/],
  ['the tag is cut from the wrong place', 'src/crypto.ts', 'packed.subarray(12, 28)', 'packed.subarray(12, 24)', 'Bytes'],
  // Secret files and secrets.
  ['a secret file with two names', 'src/secrets.ts', ' || before.nlink !== 1n', '', 'Checks'],
  ['a secret file that others can read', 'src/secrets.ts', '(before.mode & 0o077n) !== 0n', '(before.mode & 0o007n) !== 0n', 'Checks'],
  ['a secret file that changes while it is read', 'src/secrets.ts', 'before[field] === after[field] && ', '', 'Checks'],
  ['a refusal that repeats the setting', 'src/secrets.ts', "catch { throw new Error('DATABASE_URL must be a PostgreSQL connection URL.'); }", 'catch { throw new Error(`DATABASE_URL ${value} must be a PostgreSQL connection URL.`); }', 'secrets', /database URL|any secret setting/],
  ['the configuration is printed', 'src/main.ts', 'await startSchema();\n', 'await startSchema(); console.log(config);\n', 'secrets', /reaches main\.ts module: console\.log/],
  ['a route that shows a setting', 'src/server.ts', 'publicKey: config.vapidPublicKey ?? null', 'publicKey: config.vapidPrivateKey ?? null', 'secrets', /VAPID/],
  ['an entry of the list that nothing uses any more', 'src/store.ts', 'if (previous.keys.auth !== input.keys.auth || previous.keys.p256dh', 'if (previous.keys.p256dh', 'secrets', /no longer/],
  // What the gate does not know.
  ['a statement of a new kind', 'src/store.ts', "'SELECT preferences FROM platform_preferences WHERE wallet_address=$1 AND network=$2'", "'SELECT preferences FROM platform_preferences WHERE wallet_address=$1 AND network=$2 UNION SELECT preferences FROM platform_preferences'", 'reading', /Unmodelled SQL after the statement: "union"/],
  ['a statement put together at run time', 'src/store.ts', "'SELECT preferences FROM platform_preferences WHERE wallet_address=$1 AND network=$2'", "'SELECT preferences FROM platform_preferences WHERE wallet_address=$1 AND network=$2' + wallet", 'reading', /SQL text built from something other than constants/],
];
/** What refuses the source in `at`, and what it says. */
async function refusal(at: string, name: string, by: string): Promise<[string, string]> {
  let lean: string; try { ({ lean } = readService(at)); } catch (error) { return ['reading', (error as Error).message]; }
  if (by === 'secrets') { try { new Flow(at).lean(); } catch (error) { return ['secrets', (error as Error).message]; } return ['nothing', '']; }
  try { await check(at, { Source: lean }, join(base, `${name}-proofs`), [by], ready); } catch (error) { const { message } = error as Error; return [/^(\w+)\.lean does not hold/.exec(message)?.[1] ?? 'other', message]; }
  return ['nothing', ''];
}
it.concurrent.each(controls.map((control, i) => [control[0], `control-${i}`, control] as const))('refuses: %s', async (_what, name, [, file, from, to, by, says = /./]) => {
  const at = copy(name, [file, from, to]), [found, message] = await refusal(at, name, by);
  expect([found, message]).toEqual([by, expect.stringMatching(says)]);
}, workTimeout(40_000));
