import { Address } from '@ton/core';

/**
 * One jetton wallet that an index says belongs to an owner. A lite server cannot list these, so the list comes
 * from an index; nothing in it is trusted until the chain confirms it (see jettonHoldings.ts).
 */
export type IndexedJettonWallet = {
  wallet: string;
  master: string;
  /** Changes whenever the jetton wallet has a new transaction. */
  lastTxLt: string;
  symbol?: string;
  name?: string;
  decimals?: number;
};

export type TransactionId = { lt: string; hash: string };

/** Finds what a lite server cannot. It only points at contracts and transactions; their content is read from the chain. */
export interface AccountIndex {
  /** Every jetton wallet of the owner, emptied ones included. Throws when the list may be incomplete. */
  listWallets(owner: string): Promise<IndexedJettonWallet[]>;
  /** The account's newest transactions, or its newest ones before `lt`, newest first and at most `limit`. */
  listTransactions(account: string, limit: number, beforeLt?: string): Promise<TransactionId[]>;
}

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

const PAGE_SIZE = 1_000;
const MAX_PAGES = 3;
const MAX_ATTEMPTS = 3;
const RETRY_DELAY_MS = 1_100;
const REQUEST_TIMEOUT_MS = 5_000;

const record = (value: unknown): Record<string, any> =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, any>) : {};
const text = (value: unknown) => (typeof value === 'string' && value.trim() ? value.trim().slice(0, 128) : undefined);

export class ToncenterIndex implements AccountIndex {
  constructor(
    private readonly baseUrl: string,
    private readonly apiKey?: string,
    private readonly fetchFn: FetchLike = (input, init) => fetch(input, init),
    private readonly retryDelayMs = RETRY_DELAY_MS
  ) {}

  async listWallets(owner: string): Promise<IndexedJettonWallet[]> {
    const expected = Address.parse(owner);
    const entries: IndexedJettonWallet[] = [];
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const query = new URLSearchParams({
        owner_address: expected.toRawString(),
        exclude_zero_balance: 'false',
        limit: String(PAGE_SIZE),
        offset: String(page * PAGE_SIZE),
      });
      const body = record(await this.request(`${this.baseUrl.replace(/\/+$/, '')}/jetton/wallets?${query}`));
      if (!Array.isArray(body.jetton_wallets)) throw new Error('account index sent no list');
      const metadata = new Map(
        Object.entries(record(body.metadata)).map(([address, value]) => [address.toLowerCase(), record(value)])
      );
      for (const row of body.jetton_wallets.map(record)) {
        if (!Address.parse(String(row.owner)).equals(expected)) throw new Error('account index answered for another owner');
        if (!/^\d+$/.test(String(row.last_transaction_lt))) throw new Error('account index sent a row without its last change');
        const master = Address.parse(String(row.jetton)).toRawString();
        entries.push({
          wallet: Address.parse(String(row.address)).toRawString(),
          master,
          lastTxLt: String(row.last_transaction_lt),
          ...describe(metadata.get(master)),
        });
      }
      if (body.jetton_wallets.length < PAGE_SIZE) return entries;
    }
    throw new Error('owner has more jetton wallets than the index is asked for');
  }

  async listTransactions(account: string, limit: number, beforeLt?: string): Promise<TransactionId[]> {
    const expected = Address.parse(account);
    const query = new URLSearchParams({ account: expected.toRawString(), limit: String(limit), sort: 'desc' });
    if (beforeLt !== undefined) query.set('end_lt', String(BigInt(beforeLt) - 1n));
    const body = record(await this.request(`${this.baseUrl.replace(/\/+$/, '')}/transactions?${query}`));
    if (!Array.isArray(body.transactions)) throw new Error('account index sent no transaction list');
    let previous = beforeLt === undefined ? undefined : BigInt(beforeLt);
    return body.transactions.map((row) => {
      const { account: owner, lt, hash } = record(row);
      if (!Address.parse(String(owner)).equals(expected) || !/^\d+$/.test(String(lt)) || Buffer.from(String(hash), 'base64').length !== 32) {
        throw new Error('account index sent an unusable transaction');
      }
      if (previous !== undefined && BigInt(lt) >= previous) throw new Error('account index sent transactions out of order');
      previous = BigInt(lt);
      return { lt: String(lt), hash: String(hash) };
    });
  }

  private async request(url: string): Promise<unknown> {
    for (let attempt = 1; ; attempt += 1) {
      const response = await this.fetchFn(url, {
        headers: { accept: 'application/json', ...(this.apiKey ? { 'x-api-key': this.apiKey } : {}) },
        redirect: 'error',
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (response.ok) return response.json();
      await response.body?.cancel().catch(() => undefined);
      if (response.status !== 429 || attempt >= MAX_ATTEMPTS) throw new Error(`account index answered HTTP ${response.status}`);
      await new Promise((resolve) => setTimeout(resolve, this.retryDelayMs * attempt));
    }
  }
}

function describe(metadata: Record<string, any> | undefined): Pick<IndexedJettonWallet, 'symbol' | 'name' | 'decimals'> {
  // Only a description the index has really read says anything about decimals.
  if (metadata?.is_indexed !== true || !Array.isArray(metadata.token_info)) return {};
  const info = metadata.token_info.map(record).find((item) => item.type === 'jetton_masters' && item.valid !== false);
  if (!info) return {};
  const stated = record(info.extra).decimals;
  // TEP-64: a jetton that states no decimals has 9.
  const decimals = stated === undefined || stated === '' ? 9 : Number(stated);
  return {
    symbol: text(info.symbol),
    name: text(info.name),
    decimals: Number.isInteger(decimals) && decimals >= 0 && decimals <= 255 ? decimals : undefined,
  };
}
