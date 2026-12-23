import { createDecipheriv, createHash, randomBytes, randomInt } from 'node:crypto';
import { Address, type Cell } from '@ton/core';
import * as ton from '@ton/ton';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { workTimeout } from '../../vitest.config.js';
import { decrypt, encrypt } from '../../src/crypto.js';
import { extractPublicKey, proofDigest } from '../../src/tonProof.js';
import { Replay } from './replay.js';

let lean: Replay;
beforeAll(async () => { lean = await Replay.start('bytes', 'Encode.lean', ['Bytes']); }, workTimeout(15_000));
afterAll(() => { lean?.stop(); });
const sha256 = (hex: string) => createHash('sha256').update(Buffer.from(hex, 'hex')).digest('hex'), pick = <T>(from: readonly T[]): T => from[randomInt(from.length)]!;

it('writes the login message that proofDigest hashes', async () => {
  const texts = ['', 'app.example.test', 'a', 'tonswap-platform:testnet:x', 'пример.рф', '例え.テスト', '😀', 'x'.repeat(300), '\u0000', 'ton-proof-item-v2/'];
  await Promise.all(Array.from({ length: 400 }, async () => {
    const workchain = pick([0, -1, 127, -128, randomInt(-128, 128)]), hash = randomBytes(32), domain = pick(texts), payload = pick(texts), timestamp = pick([0, 1, 2 ** 32, Number.MAX_SAFE_INTEGER, randomInt(2 ** 40)]);
    const length = pick([Buffer.byteLength(domain), Buffer.byteLength(domain), 0, 2 ** 32 - 1]);
    const message = await lean.ask({ op: 'message', workchain, hash: hash.toString('hex'), length, domain, timestamp, payload }) as string, outer = await lean.ask({ op: 'outer', inner: sha256(message) }) as string;
    expect(sha256(outer)).toBe(proofDigest(new Address(workchain, hash), { timestamp, domain: { lengthBytes: length, value: domain }, signature: '', payload }).toString('hex'));
  }));
}, workTimeout(5_000));

it('finds the key where the wallet contracts put it', async () => {
  const names = await lean.ask({ op: 'wallets' }) as string[]; expect(names).toEqual(['V1R1', 'V1R2', 'V1R3', 'V2R1', 'V2R2', 'V3R1', 'V3R2', 'V4', 'V5R1'].map(name => `WalletContract${name}`));
  for (const name of names) for (let i = 0; i < 10; i++) {
    const publicKey = randomBytes(32), kind = (ton as unknown as Record<string, { create(args: object): { init: { code: Cell; data: Cell } } }>)[name]!;
    const { init } = kind.create({ publicKey, workchain: pick([0, -1]), ...(name.includes('V5') ? {} : { walletId: randomInt(2 ** 31) }) }), slice = init.data.beginParse(), bits = Array.from({ length: slice.remainingBits }, () => slice.loadBit() ? '1' : '0').join('');
    const key = BigInt(`0b${await lean.ask({ op: 'key', wallet: name, bits }) as string}`).toString(16).padStart(64, '0');
    expect(key, name).toBe(publicKey.toString('hex')); expect(extractPublicKey(init)?.toString('hex'), name).toBe(key);
  }
}, workTimeout(5_000));

it('cuts a stored value as encrypt and decrypt do, whole, shortened or changed', async () => {
  const key = randomBytes(32);
  /** AES-256-GCM of the library on the parts that the model cuts out. */
  const open = async (stored: Buffer): Promise<unknown> => {
    const parts = await lean.ask({ op: 'opened', stored: stored.toString('hex') }) as string | null; if (parts === null) return 'refused';
    const all = Buffer.from(parts, 'hex'), n = all.readUInt32BE(all.length - 8), t = all.readUInt32BE(all.length - 4), cipher = createDecipheriv('aes-256-gcm', key, all.subarray(0, n), { authTagLength: 16 });
    try { cipher.setAuthTag(all.subarray(n, n + t)); return JSON.parse(Buffer.concat([cipher.update(all.subarray(n + t, all.length - 8)), cipher.final()]).toString()); } catch { return 'refused'; }
  };
  const real = (stored: Buffer): unknown => { try { return decrypt(stored.toString('base64'), key); } catch { return 'refused'; } };
  for (let i = 0; i < 60; i++) {
    const value = { endpoint: `https://fcm.googleapis.com/${randomBytes(randomInt(40)).toString('hex')}`, keys: { auth: 'é😀' } }, stored = Buffer.from(encrypt(value, key), 'base64');
    expect(await lean.ask({ op: 'sealed', nonce: stored.subarray(0, 12).toString('hex'), tag: stored.subarray(12, 28).toString('hex'), body: stored.subarray(28).toString('hex') })).toBe(stored.toString('hex'));
    expect(await open(stored)).toEqual(value); expect(real(stored)).toEqual(value);
    const changed = Buffer.from(stored), at = randomInt(stored.length); changed[at] = changed[at]! ^ 1 << randomInt(8);
    for (const other of [changed, stored.subarray(0, randomInt(stored.length)), stored.subarray(0, randomInt(29)), stored.subarray(randomInt(1, 30)), Buffer.concat([stored, Buffer.from([0])])]) { expect(real(other)).toBe('refused'); expect(await open(other)).toBe('refused'); }
  }
}, workTimeout(5_000));
