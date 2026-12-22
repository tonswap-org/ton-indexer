/** The programs of the proofs do what the service does: each method runs on a real database, and Lean runs the program that
 * scripts/formal read from it on the same answers. Both must take the same steps with the same values and end the same. */
import fs from 'node:fs';
import { join } from 'node:path';
import { beginCell, Cell, contractAddress, storeStateInit } from '@ton/core';
import { keyPairFromSeed, sign } from '@ton/crypto';
import { WalletContractV1R1, WalletContractV5R1 } from '@ton/ton';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { workTimeout } from '../../vitest.config.js';
import type { Database } from '../../src/db.js';
import { ApiError } from '../../src/errors.js';
import { readSecretText } from '../../src/secrets.js';
import { createServer } from '../../src/server.js';
import { Store } from '../../src/store.js';
import { proofDigest, verifyTonProof, type TonProofInput } from '../../src/tonProof.js';
import type { Job, Network, Session, SubscriptionInput } from '../../src/types.js';
import { Worker } from '../../src/worker.js';
import { address, applicationServerKey, database, proof, pushConfig, secondAddress, wallet } from '../helpers.js';
import { random } from './cases.js';
import { noted, recording, type Event } from './recording.js';
import { Replay, root } from './replay.js';
import { recorded, Trace } from './trace.js';

vi.mock('node:crypto', async load => { const real = await load<typeof import('node:crypto')>(), { noted } = await import('./recording.js'); return { ...real, randomUUID: () => noted('randomUUID', [], real.randomUUID) }; });
vi.mock('../../src/crypto.js', async load => { const real = await load<typeof import('../../src/crypto.js')>(), { noted } = await import('./recording.js'); return { ...real, token: () => noted('token', [], real.token), encrypt: (value: unknown, key: Buffer) => noted('encrypt', [value, key], () => real.encrypt(value, key)) }; });

let lean: Replay, db: Database;
beforeAll(async () => { [lean, db] = await Promise.all([Replay.start('programs', 'Trace.lean', ['Program', 'Numbered']), database()]); }, workTimeout(15_000));
afterAll(async () => { lean?.stop(); await db?.close(); });

/** What each program did over all its runs. */
const done = new Map<string, { runs: number; statements: Set<number>; messages: Set<string> }>();
const config = pushConfig({ networks: ['testnet', 'mainnet'], priceSeconds: 60 });
async function compare<T>(name: string, env: Record<string, unknown>, run: () => T | Promise<T>): Promise<T | undefined> {
  const events: Event[] = [], clock = Date.now(), still = vi.spyOn(Date, 'now').mockReturnValue(clock); let outcome: { ok?: T; error?: unknown };
  recording.events = events; try { outcome = { ok: await run() }; } catch (error) { outcome = { error }; } finally { recording.events = null; }
  try {
    const { statements, message } = await new Trace(lean, config).follow(name, { config, ...env }, events, clock, outcome), seen = done.get(name) ?? { runs: 0, statements: new Set(), messages: new Set() };
    seen.runs++; for (const n of statements) seen.statements.add(n); if (message) seen.messages.add(message); done.set(name, seen);
  } finally { still.mockRestore(); }
  return outcome.ok;
}
/** The statements and refusals in the text of a program that no run reached. */
function unreached(name: string): string[] {
  const body = new RegExp(`^def ${name} : S :=\\n([\\s\\S]*?)\\n\\n`, 'm').exec(lean.service.lean)![1]!, seen = done.get(name)!, { found } = lean.service.statements;
  return [...[...body.matchAll(/\.sql "\w+" \w+ (\w+)/g)].map(([, id]) => found.findIndex(item => item.name === id)).filter(n => !seen.statements.has(n)).map(n => found[n]!.sql),
    ...[...body.matchAll(/"message" \(\.lit \(\.str "([^"]+)"\)\)/g)].map(match => match[1]!).filter(text => !seen.messages.has(text))];
}

it('runs the methods of the store and the delivery of notifications', async () => {
  const next = random(20261222), pick = <T>(from: readonly T[]): T => from[Math.floor(next() * from.length)]!, id = () => pick(known), wallets = [address, secondAddress], networks: Network[] = ['testnet', 'mainnet'];
  let failing = 0; const store = new Store(recorded(db, () => failing > 0 && next() < failing), config), plain = new Store(db, config), known = ['11111111-2222-4333-8444-555555555555'];
  const sessions: (Session & { token: string })[] = [], challenges: { payload: string; address: string; network: Network }[] = [], endpoints = ['a', 'b', 'c', 'd'].map(name => `https://fcm.googleapis.com/fcm/send/${name}`), otherKey = pushConfig().vapidPublicKey!.replace(/.$/, last => last === 'A' ? 'E' : 'A');
  let sending: (() => void) = () => {}, available = true;
  const push = { get available() { return available; }, send: async (...args: unknown[]) => noted('this.push.send', args, sending) }, worker = new Worker(config, store, {} as never, push as never);
  const input = (): SubscriptionInput => ({ endpoint: pick(endpoints), keys: { p256dh: Buffer.alloc(65, 4).toString('base64url'), auth: Buffer.alloc(16, pick([1, 1, 1, 1, 1, 2])).toString('base64url') }, applicationServerKey, ...(next() < 0.5 ? { deviceName: 'Phone' } : {}) }) as SubscriptionInput;
  const session = async (): Promise<Session & { token: string }> => {
    if (sessions.length < 3 || next() < 0.1) { const at = { address: pick(wallets), network: pick(networks) }, { payload } = await plain.createChallenge(at.address, at.network, 'app.example.test'); sessions.push(await plain.createSession(payload, at.address, at.network)); }
    return pick(sessions.slice(-6));
  };
  const steps: Record<string, () => Promise<unknown>> = {
    createChallenge: async () => { const at = { address: pick(wallets), network: pick(networks) }, made = await compare('createChallenge', { ...at, domain: 'app.example.test' }, () => store.createChallenge(at.address, at.network, 'app.example.test')); if (made) challenges.push({ ...at, payload: made.payload }); },
    challenge: async () => { const at = { ...pick([{ payload: 'other', address, network: 'testnet' as const }, ...challenges.slice(-4)]), ...(next() < 0.2 ? { address: pick(wallets) } : {}) }; await compare('challenge', at, () => store.challenge(at.payload, at.address, at.network)); },
    createSession: async () => { const at = pick([{ payload: 'other', address, network: 'testnet' as const }, ...challenges.slice(-4)]); const made = await compare('createSession', { payload: at.payload, walletAddress: at.address, network: at.network }, () => store.createSession(at.payload, at.address, at.network)); if (made) sessions.push(made); },
    session: async () => { const value = next() < 0.2 ? 'other' : (await session()).token; await compare('session', { value }, () => store.session(value)); },
    logout: async () => { const at = await session(); await compare('logout', { session: at }, () => store.logout(at)); },
    preferences: async () => { const wallet = pick(wallets), network = pick(networks); await compare('preferences', { wallet, network }, () => store.preferences(wallet, network)); },
    setPreferences: async () => { const at = await session(), value = Object.fromEntries(['priceAlerts', 'activity', 'governance', 'walletProtocol'].filter(() => next() < 0.6).map(key => [key, next() < 0.6])); await compare('setPreferences', { session: at, value }, () => store.setPreferences(at, value)); },
    listSubscriptions: async () => { const at = await session(); await compare('listSubscriptions', { session: at }, () => store.listSubscriptions(at)); },
    saveSubscription: async () => { const at = await session(), given = input(), replaces = next() < 0.3 ? id() : undefined; const made = await compare('saveSubscription', { session: at, input: given, replacesSubscriptionId: replaces }, () => store.saveSubscription(at, given, replaces)); if (made) known.push(made.id); },
    retireSubscription: async () => { const at = await session(), of = id(); await compare('retireSubscription', { id: of, reason: 'removed', session: at }, () => store.retireSubscription(of, 'removed', at)); },
    subscription: async () => { const of = id(), wallet = pick(wallets), network = pick(networks); await compare('subscription', { id: of, wallet, network }, () => store.subscription(of, wallet, network)); },
    rules: async () => { const at = await session(); await compare('rules', { session: at }, () => store.rules(at)); },
    saveRule: async () => {
      const at = await session(), asset = pick([{ kind: 'ton', network: at.network, assetId: pick(['native', `0:${'A'.repeat(64)}`]) }, { kind: 'ton', network: at.network, assetId: 'native' }, { kind: 'ton', network: pick(networks), assetId: 'native' }, { kind: 'listed', coinGeckoId: 'the-open-network' }, { kind: 'ton' }]);
      const given = { asset, enabled: next() < 0.7, targetPrice: '1.25', direction: pick(['above', 'below']), currency: 'T3', quoteAssetId: `0:${'b'.repeat(64)}`, releaseManifestHash: pick(['c'.repeat(64), 'c'.repeat(64), '']) } as never;
      if (!('coinGeckoId' in asset) && !('assetId' in asset)) { recording.events = null; await expect(store.saveRule(at, given)).rejects.toThrow(); return; }
      const made = await compare('saveRule', { session: at, input: given }, () => store.saveRule(at, given)); if (made) known.push(made.id);
    },
    deleteRule: async () => { const at = await session(), of = id(); await compare('deleteRule', { session: at, id: of }, () => store.deleteRule(at, of)); },
    inbox: async () => {
      const at = await session(), limit = pick([1, 2, 50]), first = await plain.inbox(at, limit), json = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url'), good = { createdAt: '2026-12-22T10:00:00.000001Z', id: known[0] };
      const cursor = pick([undefined, first.nextCursor ?? undefined, first.nextCursor ?? undefined, json(good), '', '!', 'eyJ', json(null), json([1]), json({ ...good, more: 1 }), json({ ...good, createdAt: 5 }), json({ ...good, createdAt: 'yesterday' }), json({ ...good, createdAt: '2026-13-22T10:00:00.000001Z' }), json({ ...good, createdAt: '2026-02-30T10:00:00.000001Z' }), json({ ...good, id: 7 }), json({ ...good, id: 'x' })]);
      await compare('inbox', { session: at, limit, cursor }, () => store.inbox(at, limit, cursor));
    },
    markRead: async () => { const at = await session(), of = id(); await compare('markRead', { session: at, id: of }, () => store.markRead(at, of)); },
    notification: async () => { const of = id(), wallet = pick(wallets), network = pick(networks); await compare('notification', { id: of, wallet, network }, () => store.notification(of, wallet, network)); },
    deliver: async () => {
      const at = await session(); await plain.setPreferences(at, { activity: next() < 0.9 }); if (next() < 0.8) { const { id: made } = await plain.saveSubscription(at, input()).catch(() => ({ id: known[0]! })); known.push(made); }
      const notice = { category: pick(['activity', 'activity', 'governance', 'priceAlerts'] as const), title: 'T', body: 'B', href: '/x', occurredAt: new Date(Date.now() + pick([-3_600_000, 60_000, 60_000])).toISOString(), sourceEventId: `event-${next()}`, evidence: { seen: 1 } };
      const force = next() < 0.6, emitted = await plain.emit(at.walletAddress, at.network, notice, { force }); if (emitted) known.push(emitted);
      for (const leased of (await plain.lease('worker', 50)).filter(item => item.kind === 'deliver_push').slice(0, 3)) {
        const job: Job = { ...leased, payload: { ...leased.payload } }; available = next() < 0.95;
        const change = pick([null, null, null, null, () => { job.payload.walletAddress = pick(wallets); }, () => { job.payload.notificationId = id(); }, () => { job.payload.applicationServerKey = otherKey; }, () => { job.leaseToken = known[0]!; }, () => { job.payload.applicationServerKey = 'short'; }, async () => { await db.query('UPDATE platform_subscriptions SET application_server_key=$1', [otherKey]); job.payload.applicationServerKey = otherKey; }]); await change?.();
        const error = pick([null, null, null, { statusCode: 410 }, { statusCode: 404 }, { statusCode: 500 }, { code: 'expired_push_subscription' }, { code: 'push_key_changed' }]); sending = () => { if (error) throw Object.assign(Error('refused by the provider'), error); };
        await compare('deliver', { job, push: { available } }, () => worker.deliver(job));
      }
    },
  };
  // What happens beside them: time passes, and some wallets are full.
  const beside = [() => db.query("UPDATE platform_challenges SET expires_at=now()-interval '1 second' WHERE random()<0.2"), () => db.query("UPDATE platform_sessions SET expires_at=now()-interval '1 second' WHERE random()<0.1"), () => db.query("UPDATE platform_preferences SET activity_enabled_at=now()-interval '1 day' WHERE activity_enabled_at IS NOT NULL"),
    () => db.query('DELETE FROM platform_subscriptions'), () => db.query('DELETE FROM platform_price_rules'), () => db.query('DELETE FROM platform_preferences WHERE random()<0.3'),
    async () => { const at = await session(); await db.query(`INSERT INTO platform_subscriptions(id,wallet_address,network,session_id,endpoint_hash,encrypted_subscription,device_name,application_server_key) SELECT gen_random_uuid(),$1,$2,$3,gen_random_uuid()::text,'x','Phone',$4 FROM generate_series(1,12)`, [at.walletAddress, at.network, at.id, applicationServerKey]); await steps.saveSubscription!(); },
    async () => { const at = await session(); await db.query(`INSERT INTO platform_price_rules(id,wallet_address,network,asset_kind,asset_id,target_price,direction,currency,quote_asset_id,release_manifest_hash) SELECT gen_random_uuid(),$1,$2,'ton','0:'||lpad(to_hex(n),64,'0'),1,'above','T3','0:'||repeat('b',64),repeat('c',64) FROM generate_series(1,30) n ON CONFLICT DO NOTHING`, [at.walletAddress, at.network]); await steps.saveRule!(); }];
  const names = Object.keys(steps), once = async (name: string) => { failing = next() < 0.12 ? 0.25 : 0; await steps[name]!(); failing = 0; if (next() < 0.12) await pick(beside)(); };
  // The table's CHECK keeps an enrollment that contradicts its preferences out, so nothing reaches that refusal.
  const left = () => Object.fromEntries(names.map(name => [name, unreached(name).filter(text => text !== 'notification_enrollment_invalid')] as const).filter(([, items]) => items.length));
  for (let i = 0; i < 900; i++) await once(names[i % names.length]!);
  // Some steps need a rare state: their programs go on until each statement and refusal was reached.
  for (let more = 600; more > 0 && Object.keys(left()).length; more--) await once(next() < 0.5 ? pick(Object.keys(left())) : pick(names));
  console.log(names.map(name => `${name} ${done.get(name)!.runs}`).join(', '));
  expect(left()).toEqual({});
}, workTimeout(60_000));

it('runs the check of every request that needs a session', async () => {
  const release = 'a'.repeat(64), app = await createServer({ ...config, dexRelease: { manifestHash: release } as never }, recorded(db, () => false), { logger: false }), store = new Store(db, config), next = random(7), pick = <T>(from: readonly T[]): T => from[Math.floor(next() * from.length)]!, answers = new Set<string>(), sessions = await Promise.all([address, secondAddress].flatMap(wallet => (['testnet', 'mainnet'] as const).map(async network => {
    const { payload } = await store.createChallenge(wallet, network, 'app.example.test'); return store.createSession(payload, wallet, network); })));
  await store.logout(sessions[3]!);
  const token = [...sessions.map(item => item.token), 'other', undefined], csrf = [...sessions.map(item => item.csrfToken), 'other', undefined], maybe = <T>(own: T, from: readonly T[]): T => next() < 0.75 ? own : pick(from);
  for (let i = 0; i < 300; i++) {
    const own = pick(sessions), write = next() < 0.6, cookie = maybe(own.token, token), headers = Object.fromEntries(Object.entries({ origin: maybe('https://app.example.test', ['https://evil.example.test', undefined]), 'x-wallet-address': maybe(own.walletAddress, [address, secondAddress, undefined]), 'x-wallet-network': maybe(own.network, ['testnet', 'mainnet', undefined]), 'x-csrf-token': maybe(own.csrfToken, csrf) }).filter(([, value]) => value !== undefined)) as Record<string, string>;
    // After the check this DELETE only finds that its parameter is no identifier, so all that is recorded is the check.
    await compare('authenticated', { write, request: { headers, cookies: cookie ? { '__Host-tonswap_session': cookie } : {} } }, async () => {
      const reply = await app.inject({ method: write ? 'DELETE' : 'GET', url: write ? '/v1/push/subscriptions/none' : '/v1/auth/session', headers: { ...headers, 'x-tonswap-release': release }, remoteAddress: `10.0.0.${i % 200}`, ...(cookie ? { cookies: { '__Host-tonswap_session': cookie } } : {}) }), { error } = reply.json<{ error?: { code: string; message: string } }>();
      if (error && error.code !== 'invalid_request') { answers.add(error.code); throw new ApiError(reply.statusCode, error.code, error.message); }
      answers.add(write ? 'write' : 'read'); recording.events = null; return store.session(cookie!);
    });
  }
  await app.close(); expect([...answers].sort()).toEqual(['authentication_required', 'invalid_csrf', 'invalid_origin', 'read', 'wallet_session_changed', 'write']); expect(unreached('authenticated')).toEqual([]);
}, workTimeout(10_000));

it('runs the check of a login', async () => {
  const now = Math.floor(Date.now() / 1000), expected = { domain: 'app.example.test', payload: 'tonswap-platform:testnet:x', nowSeconds: now }, mine = keyPairFromSeed(Buffer.alloc(32, 7)), boc = (cell: Cell) => cell.toBoc().toString('base64');
  const signed = (init: { code: Cell; data: Cell }, change: (input: TonProofInput) => void = () => {}): TonProofInput => {
    const at = contractAddress(0, init), input = proof(expected.payload, { address: at.toRawString(), walletStateInit: boc(beginCell().store(storeStateInit(init)).endCell()) });
    input.proof.signature = sign(proofDigest(at, input.proof), mine.secretKey).toString('base64'); change(input); return input;
  };
  const own = { code: beginCell().storeUint(7, 8).endCell(), data: beginCell().storeUint(1, 8).endCell() }, five = WalletContractV5R1.create({ workchain: 0, publicKey: mine.publicKey }).init, one = WalletContractV1R1.create({ workchain: 0, publicKey: mine.publicKey }).init;
  const resign = (input: TonProofInput) => { input.proof.signature = sign(proofDigest(wallet.address, input.proof), mine.secretKey).toString('base64'); };
  const cases: [TonProofInput, ((address: string) => Promise<Buffer | null>)?][] = [[signed(wallet.init)], [signed(five)], [signed(one)], [signed(own)], [signed(own), async () => null], [signed(own), async () => mine.publicKey], [signed(own), async () => mine.publicKey.subarray(1)], [signed(own), async () => { throw Error('offline'); }],
    [signed({ ...wallet.init, data: beginCell().storeUint(1, 8).endCell() })], ...([input => { input.address = secondAddress; }, input => { input.address = 'nowhere'; }, input => { input.publicKey = 'ff'.repeat(32); }, input => { input.publicKey = input.publicKey.toUpperCase(); }, input => { input.publicKey = 'x'; },
      input => { input.walletStateInit = boc(beginCell().endCell()); }, input => { input.walletStateInit = '!'; }, input => { input.proof.domain.value = 'evil.example.test'; }, input => { input.proof.domain.lengthBytes++; }, input => { input.proof.payload += 'x'; }, input => { input.proof.signature = Buffer.alloc(64).toString('base64'); },
      input => { input.proof.signature = '-'; }, input => { input.proof.signature = Buffer.alloc(63, 1).toString('base64'); }, ...[-301, -300, -299, 29, 30, 31].map(shift => (input: TonProofInput) => { input.proof.timestamp = now + shift; resign(input); }), input => { input.proof.timestamp--; }] as ((input: TonProofInput) => void)[]).map(change => [signed(wallet.init, change)] as [TonProofInput])];
  let accepted = 0; for (const [input, resolve] of cases) {
    const resolvePublicKey = resolve && (async (address: string) => { const event: Event = { call: 'expected.resolvePublicKey', args: [address] }; recording.events?.push(event); try { const ok = await resolve(address); event.ok = ok; return ok; } catch (error) { event.error = error; throw error; } });
    if (await compare('verifyTonProof', { input, expected }, () => verifyTonProof(input, { ...expected, ...(resolvePublicKey ? { resolvePublicKey } : {}) }))) accepted++;
  }
  console.log(`${cases.length} logins, ${accepted} accepted`); expect(accepted).toBe(9); expect(unreached('verifyTonProof')).toEqual([]);
}, workTimeout(5_000));

it('runs the reader of secret files', async () => {
  const directory = join(root, 'node_modules/.cache/platform-lean-files'); fs.rmSync(directory, { recursive: true, force: true }); fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const calls = ['openSync', 'fstatSync', 'readSync', 'lstatSync', 'closeSync'] as const, spies: { mockRestore(): void }[] = [], during: Partial<Record<typeof calls[number], () => void>> = {};
  for (const name of calls) { const real = fs[name] as (...args: unknown[]) => unknown; spies.push(vi.spyOn(fs, name as 'openSync').mockImplementation(((...args: unknown[]) => { const { events } = recording; if (!events) return real.apply(fs, args);
    const change = during[name]; delete during[name]; recording.events = null; try { change?.(); } finally { recording.events = events; }
    const ok = noted(`fs.${name}`, args, () => { const result = real.apply(fs, args); if (stuck) { stuck = false; throw Error('EIO'); } return result; });
    // The reader wipes its buffer at the end, so the recording keeps the bytes itself.
    if (name === 'readSync') (events.at(-1) as { args: unknown[] }).args[1] = Buffer.from(args[1] as Buffer); return ok; }) as never)); }
  const uid = process.getuid!.bind(process); spies.push(vi.spyOn(process, 'getuid').mockImplementation(() => noted('process.getuid', [], uid)));
  let made = 0, stuck = false; const file = (content: string | Buffer, mode = 0o600) => { const path = join(directory, `f${made++}`); fs.writeFileSync(path, content, { mode }); fs.chmodSync(path, mode); return path; }, spare = (name: string) => join(directory, `f${made++}-${name}`);
  try {
    const link = spare('link'), twice = file('twice'), other = file('one'), more = file('more'), moved = file('here'), closed = file('close'), folder = spare('folder'); fs.symlinkSync(other, link); fs.linkSync(twice, spare('same')); fs.mkdirSync(folder, { mode: 0o700 });
    const cases: [string, boolean, Partial<typeof during>?][] = [[file('value'), true], [file('\ufeffvalue'), true], [file(Buffer.alloc(65_536, 97)), true], [file(Buffer.alloc(65_537, 97)), false], [file(''), false], [file('value', 0o640), false], [file('value', 0o604), false], [file('value', 0o400), true], [file('a\0b'), false], [file(Buffer.from([0xff, 0x61])), false],
      [link, false], [twice, false], [folder, false], [spare('none'), false], ['relative', false], ['/a\0b', false], [more, false, { readSync: () => fs.appendFileSync(more, 'x') }], [moved, false, { lstatSync: () => { fs.rmSync(moved); fs.writeFileSync(moved, 'here', { mode: 0o600 }); } }], [closed, false, { closeSync: () => { stuck = true; } }]];
    for (const [path, good, change] of cases) {
      Object.assign(during, change);
      const value = await compare('readSecretFile', { name: 'DATABASE_URL', path, fs: { constants: { ...fs.constants } } }, () => readSecretText({ DATABASE_URL_FILE: path }, 'DATABASE_URL', true)); expect(value !== undefined, path).toBe(good);
    }
  } finally { for (const spy of spies) spy.mockRestore(); fs.rmSync(directory, { recursive: true, force: true }); }
}, workTimeout(5_000));
