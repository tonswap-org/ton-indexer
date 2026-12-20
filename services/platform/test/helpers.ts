import { readFileSync } from 'node:fs';
import webpush from 'web-push';
import { inject } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { WalletContractV4 } from '@ton/ton';
import { beginCell, storeStateInit } from '@ton/core';
import { keyPairFromSeed, sign } from '@ton/crypto';
import type { Config } from '../src/config.js';
import type { Database } from '../src/db.js';
import { Store } from '../src/store.js';
import { proofDigest, type TonProofInput } from '../src/tonProof.js';
import { pgliteDatabase } from './pglite.js';

export const config = (overrides: Partial<Config> = {}): Config => ({
  host: '127.0.0.1', port: 8787, mode: 'all', databaseUrl: 'postgres://unused',
  appOrigins: ['https://app.example.test'], platformUrl: 'https://app.example.test/platform', cookieSecure: true, cookieSameSite: 'lax',
  encryptionKey: Buffer.alloc(32, 42), networks: ['testnet'], sessionHours: 24,
  indexerUrls: { testnet: 'https://indexer.example.test/api/indexer/v1' }, tonRpcUrls: {}, coingeckoTier: 'demo',
  pollSeconds: 30, priceSeconds: 120, workerConcurrency: 4, retentionDays: 90, allowInsecureLocal: false,
  assetValuationPaths: [],
  trustLoopbackProxy: false,
  ...overrides,
});
/** A migrated database of its own: a copy of the one test/globalSetup.ts migrated for the run. */
export async function database(): Promise<Database> {
  const pg = new PGlite({ loadDataDir: new Blob([readFileSync(inject('migratedDatabase'))]) });
  await pg.waitReady; return pgliteDatabase(pg);
}
export const keys = keyPairFromSeed(Buffer.alloc(32, 7));
export const wallet = WalletContractV4.create({ workchain: 0, publicKey: keys.publicKey });
export const address = wallet.address.toRawString();
export const secondAddress = `0:${'1'.repeat(64)}`;
export function proof(payload: string, overrides: Partial<TonProofInput> = {}): TonProofInput {
  const input: TonProofInput = { address, publicKey: keys.publicKey.toString('hex'),
    walletStateInit: beginCell().store(storeStateInit(wallet.init)).endCell().toBoc().toString('base64'),
    proof: { timestamp: Math.floor(Date.now() / 1000), domain: { lengthBytes: 16, value: 'app.example.test' }, payload, signature: '' }, ...overrides };
  input.proof.signature = sign(proofDigest(wallet.address, input.proof), keys.secretKey).toString('base64');
  return input;
}
export async function session(store: Store, walletAddress = address) {
  const challenge = await store.createChallenge(walletAddress, 'testnet', 'app.example.test');
  return store.createSession(challenge.payload, walletAddress, 'testnet');
}

const vapid = webpush.generateVAPIDKeys();
export const applicationServerKey = vapid.publicKey;
export const pushConfig = (overrides: Partial<Config> = {}) => config({ vapidPublicKey: vapid.publicKey, vapidPrivateKey: vapid.privateKey, vapidSubject: 'mailto:test@example.test', ...overrides });
