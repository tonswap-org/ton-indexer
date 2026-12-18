/** The client of work the service asks for itself: a release-manifest market, a restart, a test.
 * It is exempt from the per-client budgets and never stands for a visitor. */
export const SHARED_CLIENT = '';

export type WatchLimits = {
  /** How long an address stays followed after a client last asked for it. */
  activeMs: number;
  /** Addresses one client can have followed at once. */
  perClient: number;
  /** Followed addresses re-read at one head. */
  refreshPerHead: number;
  /** Window of the chain-read budgets below. */
  enrolWindowMs: number;
  /** History requests of one client that may read the chain in one window. */
  enrolPerClient: number;
  /** History requests of all clients that may read the chain in one window. */
  enrolGlobal: number;
};

/** Clients remembered for one address. A popular address stays followed by its latest askers. */
const WATCHERS_PER_ADDRESS = 16;

/** A history request that would have to read the chain was refused for lack of budget. */
export class HistoryBusyError extends Error {
  readonly status: 429 | 503;
  constructor(readonly scope: 'client' | 'service', readonly retryAfterSeconds: number) {
    super(scope === 'client' ? 'Too many new account histories were requested. Retry shortly.' : 'Account history is busy. Retry shortly.');
    this.name = 'HistoryBusyError';
    this.status = scope === 'client' ? 429 : 503;
  }
}

/** Who is looking at which account history. It decides what an anonymous request may cost: how many
 * chain-reading requests a client may make, how many addresses are followed for it, and which followed
 * addresses one head re-reads. The store asks it which cached histories nobody is looking at. */
export class WatchInterest {
  /** address -> client -> time of its last request. Both maps run from least to most recently asked. */
  private readonly watchers = new Map<string, Map<string, number>>();
  /** client -> address -> time of its last request, least recently asked first. */
  private readonly clients = new Map<string, Map<string, number>>();
  /** The head turn in which an address was last re-read. */
  private readonly refreshed = new Map<string, number>();
  private turn = 0;
  private window = { resetAt: 0, total: 0, clients: new Map<string, number>() };

  constructor(private readonly limits: WatchLimits) {
    for (const [name, value] of Object.entries(limits))
      if (!Number.isSafeInteger(value) || value < 1) throw new Error(`Invalid watch limit ${name}`);
    if (limits.enrolGlobal < limits.enrolPerClient) throw new Error('The global chain-read budget must not be below one client\'s.');
  }

  /** Charges one history request that has to read the chain: a new address, or one whose retained
   * state is no longer current. A client over its own budget is refused before the shared one is. */
  spend(client: string, now = Date.now()): void {
    if (client === SHARED_CLIENT) return;
    if (now >= this.window.resetAt) this.window = { resetAt: now + this.limits.enrolWindowMs, total: 0, clients: new Map() };
    const retry = Math.max(1, Math.ceil((this.window.resetAt - now) / 1000));
    const used = this.window.clients.get(client) ?? 0;
    if (used >= this.limits.enrolPerClient) throw new HistoryBusyError('client', retry);
    if (this.window.total >= this.limits.enrolGlobal) throw new HistoryBusyError('service', retry);
    this.window.clients.set(client, used + 1);
    this.window.total++;
  }

  /** Records that `client` asked for `address`. Beyond its allowance the client gives up the address it
   * asked for longest ago; it can never take a place from another client. */
  request(address: string, client: string, now = Date.now()): void {
    let askers = this.watchers.get(address);
    if (askers) this.watchers.delete(address); else askers = new Map();
    this.watchers.set(address, askers);
    askers.delete(client); askers.set(client, now);
    if (askers.size > WATCHERS_PER_ADDRESS) this.release(address, askers.keys().next().value!);

    let own = this.clients.get(client);
    if (!own) { own = new Map(); this.clients.set(client, own); }
    own.delete(address); own.set(address, now);
    if (client !== SHARED_CLIENT && own.size > this.limits.perClient) this.release(own.keys().next().value!, client);
  }

  /** True while some client asked for the address within the active window. */
  watched(address: string, now = Date.now()): boolean {
    const askers = this.watchers.get(address);
    if (!askers) return false;
    for (const at of askers.values()) if (now - at < this.limits.activeMs) return true;
    return false;
  }

  /** The store no longer holds the address. */
  forget(address: string): void {
    const askers = this.watchers.get(address);
    if (!askers) return;
    for (const client of [...askers.keys()]) this.release(address, client);
  }

  clear(): void {
    this.watchers.clear(); this.clients.clear(); this.refreshed.clear();
  }

  /** Ends every watch nobody renewed within the active window. */
  expire(now = Date.now()): void {
    for (const [client, own] of this.clients) {
      for (const [address, at] of own) {
        if (now - at < this.limits.activeMs) break;
        this.release(address, client);
      }
    }
  }

  /** The addresses to re-read at this head, most recently asked first, never more than the head budget.
   * When more are followed than fit, release-manifest addresses go first and the clients then take
   * turns, each naming the address it has waited longest for, so a client following many addresses
   * cannot delay the few another client follows. */
  select(now = Date.now()): string[] {
    this.expire(now);
    this.turn++;
    const budget = this.limits.refreshPerHead;
    let picked: string[];
    if (this.watchers.size <= budget) picked = [...this.watchers.keys()].reverse();
    else {
      const waited = (address: string) => this.refreshed.get(address) ?? 0;
      const queue = (client: string) => [...this.clients.get(client)!.keys()].reverse().sort((a, b) => waited(a) - waited(b));
      const chosen = new Set<string>(this.clients.has(SHARED_CLIENT) ? queue(SHARED_CLIENT).slice(0, budget) : []);
      const queues = [...this.clients.keys()].filter(client => client !== SHARED_CLIENT).map(queue)
        .sort((a, b) => waited(a[0]) - waited(b[0]));
      for (let round = 0, open = true; open && chosen.size < budget; round++) {
        open = false;
        for (const addresses of queues) {
          if (round >= addresses.length) continue;
          open = true;
          chosen.add(addresses[round]);
          if (chosen.size >= budget) break;
        }
      }
      picked = [...chosen];
    }
    for (const address of picked) this.refreshed.set(address, this.turn);
    return picked;
  }

  stats(): { followed: number; clients: number } {
    return { followed: this.watchers.size, clients: this.clients.size - (this.clients.has(SHARED_CLIENT) ? 1 : 0) };
  }

  private release(address: string, client: string): void {
    const askers = this.watchers.get(address), own = this.clients.get(client);
    askers?.delete(client); own?.delete(address);
    if (askers && !askers.size) { this.watchers.delete(address); this.refreshed.delete(address); }
    if (own && !own.size) this.clients.delete(client);
  }
}
