import { Address, TupleItem, beginCell } from '@ton/core';
import { LRUCache } from 'lru-cache';
import { AccountIndex, IndexedJettonWallet } from './data/accountIndex';
import { TonDataSource } from './data/dataSource';
import { JettonMetadata } from './models';

export type JettonHolding = {
  master: string;
  wallet: string;
  balance: string;
  symbol?: string;
  name?: string;
  decimals?: number;
};

type WalletData = { balance: bigint; owner: string; master: string };

// Reads at most this many jettons for one request at a time.
const READ_CONCURRENCY = 32;
// An unchanged jetton wallet is still read again after this long, in case the index is late.
const UNCHANGED_READ_MAX_AGE_MS = 5 * 60_000;

/**
 * Reads what an account holds in jettons from the chain. An index says which jetton wallets to look at; the amount
 * comes from the jetton wallet, and the jetton's own contract must name that wallet as the owner's. A contract that
 * only claims to be, say, a USDT wallet is left out. A read that fails throws: it never looks like an empty wallet.
 */
export class JettonHoldings {
  private readonly lists: LRUCache<string, IndexedJettonWallet[]>;
  private readonly reads = new LRUCache<string, { data: WalletData | null; lastTxLt: string; readAt: number }>({ max: 200_000 });
  // The wallet address a jetton contract gives an owner never changes, so an answer is kept.
  private readonly genuine = new LRUCache<string, boolean>({ max: 200_000 });

  constructor(
    private readonly source: Pick<TonDataSource, 'runGetMethod'>,
    private readonly metadata: (master: string) => Promise<JettonMetadata | null>,
    private readonly index: AccountIndex | undefined,
    private readonly options: { listTtlMs: number; readTtlMs: number }
  ) {
    this.lists = new LRUCache({ max: 20_000, ttl: Math.max(1, options.listTtlMs) });
  }

  get canList() {
    return Boolean(this.index);
  }

  async list(owner: string): Promise<JettonHolding[]> {
    const account = Address.parse(owner).toRawString();
    const entries = await this.walletsOf(account);
    const holdings = await mapLimited(entries, READ_CONCURRENCY, (entry) => this.read(account, entry));
    return holdings.filter((holding): holding is JettonHolding => holding !== null);
  }

  /** The jetton behind a jetton wallet of this owner; null when the contract is not one. */
  async identify(owner: string, wallet: string): Promise<Omit<JettonHolding, 'balance'> | null> {
    const account = Address.parse(owner).toRawString();
    const address = Address.parse(wallet).toRawString();
    // Owner and jetton are fixed when a jetton wallet is created, so any earlier read will do.
    const data = this.reads.get(address)?.data ?? (await this.walletData(address));
    if (!data || data.owner !== account || !(await this.isGenuine(account, data.master, address))) return null;
    let description = await this.describe(data.master);
    if (this.index && (description.symbol === undefined || description.decimals === undefined)) {
      // USDT, for one, keeps its symbol outside its contract; the index has read it there.
      const entry = (await this.walletsOf(account)).find((candidate) => candidate.master === data.master);
      description = await this.describe(data.master, entry);
    }
    return { master: friendly(data.master), wallet: friendly(address), ...description };
  }

  private async walletsOf(account: string): Promise<IndexedJettonWallet[]> {
    if (!this.index) throw new Error('no account index is configured');
    const known = this.lists.get(account);
    if (known) return known;
    const entries = await this.index.listWallets(account);
    this.lists.set(account, entries);
    return entries;
  }

  private async read(owner: string, entry: IndexedJettonWallet): Promise<JettonHolding | null> {
    const known = this.reads.get(entry.wallet);
    const age = known ? Date.now() - known.readAt : Infinity;
    const usable = age < this.options.readTtlMs || (known?.lastTxLt === entry.lastTxLt && age < UNCHANGED_READ_MAX_AGE_MS);
    const [data, genuine, description] = await Promise.all([
      known && usable ? known.data : this.walletData(entry.wallet),
      this.isGenuine(owner, entry.master, entry.wallet),
      this.describe(entry.master, entry),
    ]);
    if (!known || !usable) this.reads.set(entry.wallet, { data, lastTxLt: entry.lastTxLt, readAt: Date.now() });
    if (!genuine || !data || data.owner !== owner || data.master !== entry.master) return null;
    return { master: friendly(entry.master), wallet: friendly(entry.wallet), balance: data.balance.toString(), ...description };
  }

  private async describe(master: string, entry?: IndexedJettonWallet) {
    // What the contract itself states wins over the index.
    const own = await this.metadata(master);
    return {
      symbol: own?.symbol ?? entry?.symbol,
      name: own?.name ?? entry?.name,
      decimals: own?.decimals ?? entry?.decimals,
    };
  }

  private async walletData(wallet: string): Promise<WalletData | null> {
    const stack = await this.get(wallet, 'get_wallet_data');
    const balance = stack?.[0];
    const owner = addressOf(stack?.[1]);
    const master = addressOf(stack?.[2]);
    if (balance?.type !== 'int' || balance.value < 0n || !owner || !master) return null;
    return { balance: balance.value, owner, master };
  }

  private async isGenuine(owner: string, master: string, wallet: string): Promise<boolean> {
    const key = `${master}|${owner}|${wallet}`;
    const known = this.genuine.get(key);
    if (known !== undefined) return known;
    const ownerCell = beginCell().storeAddress(Address.parse(owner)).endCell();
    const stack = await this.get(master, 'get_wallet_address', [{ type: 'slice', cell: ownerCell }]);
    const genuine = addressOf(stack?.[0]) === wallet;
    this.genuine.set(key, genuine);
    return genuine;
  }

  /** The getter's stack; null when the contract itself refuses the call. */
  private async get(address: string, method: string, args: TupleItem[] = []): Promise<TupleItem[] | null> {
    const result = await this.source.runGetMethod(address, method, args);
    if (!result) throw new Error(`${method} could not be read`);
    if (result.exitCode !== 0 && result.exitCode !== 1) return null;
    return result.stack.length === 1 && result.stack[0].type === 'tuple' ? result.stack[0].items : result.stack;
  }
}

const friendly = (raw: string) => Address.parse(raw).toString({ urlSafe: true, bounceable: true });

const addressOf = (item?: TupleItem): string | null => {
  if (item?.type !== 'slice' && item?.type !== 'cell') return null;
  try {
    return item.cell.beginParse().loadAddress().toRawString();
  } catch {
    return null;
  }
};

async function mapLimited<T, R>(items: T[], limit: number, run: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  let failed = false;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (!failed && next < items.length) {
        const position = next++;
        try {
          results[position] = await run(items[position]);
        } catch (error) {
          failed = true;
          throw error;
        }
      }
    })
  );
  return results;
}
