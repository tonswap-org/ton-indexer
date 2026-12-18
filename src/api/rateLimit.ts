import { timingSafeEqual } from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';
import { isIP } from 'node:net';
import type { Config, RateLimitBucketName } from '../config';

export const EDGE_KEY_HEADER = 'x-tonswap-edge-key', EDGE_CLIENT_HEADER = 'x-tonswap-client-ip';

/** One identity for one network client, whatever spelling its address arrives in. An IPv4-mapped
 * IPv6 address is its IPv4 address. An IPv6 client is its /64: a host is routinely given that whole
 * prefix, so the low 64 bits are the client's own choice and must not make a new client. */
export function canonicalClient(value: string): string {
  if (isIP(value) !== 6) return value;
  const address = new URL(`http://[${value.split('%')[0]}]/`).hostname.slice(1, -1);
  const [head, tail] = address.split('::') as [string, string | undefined];
  const left = head ? head.split(':') : [], right = tail ? tail.split(':') : [];
  const groups = tail === undefined ? left : [...left, ...Array<string>(8 - left.length - right.length).fill('0'), ...right];
  if (groups.slice(0, 5).every(group => group === '0') && groups[5] === 'ffff') {
    const high = parseInt(groups[6], 16), low = parseInt(groups[7], 16);
    return `${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`;
  }
  return `${groups.slice(0, 4).join(':')}::/64`;
}

/** The visitor address is taken from the edge header only together with the edge key, which the
 * edge alone holds; otherwise the client is whoever opened the socket. X-Forwarded-For and any
 * other header a visitor can write never select an identity. */
export function rateLimitKey(request: { headers: IncomingHttpHeaders; socket: { remoteAddress?: string } }, edgeKey: string | undefined): { key: string; identity: 'edge' | 'socket' } {
  const candidate = request.headers[EDGE_KEY_HEADER], client = request.headers[EDGE_CLIENT_HEADER];
  if (edgeKey && typeof candidate === 'string' && typeof client === 'string' && isIP(client)) {
    const expected = Buffer.from(edgeKey), supplied = Buffer.from(candidate);
    if (expected.length === supplied.length && timingSafeEqual(expected, supplied)) return { key: canonicalClient(client), identity: 'edge' };
  }
  return { key: canonicalClient(request.socket.remoteAddress ?? 'unknown'), identity: 'socket' };
}

type Counter = { count: number; resetAt: number };
type RateLimitScope = 'client' | 'global';

/** Fixed-window request budgets. A request is first held to its own client's budget for its route
 * class. The process-wide ceiling is the last line of defence against many clients at once and is
 * only charged for admitted requests. The counter table is bounded by giving up its oldest window,
 * never by refusing a client the table has no room for. */
export class RateLimiter {
  private readonly counters = new Map<RateLimitBucketName, Map<string, Counter>>();
  private trackedKeys = 0;
  private nextExpiryAt = Infinity;
  private latestWindowStart = 0;
  private global: Counter = { count: 0, resetAt: 0 };

  constructor(private readonly config: Config) {}

  isEnabled() {
    return this.config.rateLimitEnabled;
  }

  getTrackedKeyCount() {
    return this.trackedKeys;
  }

  check(key: string, bucketName: RateLimitBucketName = 'default', now = Date.now()) {
    const { max, windowMs } = this.config.rateLimitBuckets[bucketName];
    const result = (scope: RateLimitScope, allowed: boolean, remaining: number, limit: number, resetAt: number) => ({
      scope, allowed, remaining, limit, resetAt, bucket: bucketName,
      retryAfterSeconds: Math.max(1, Math.ceil((resetAt - now) / 1000))
    });

    if (!this.isEnabled()) return result('client', true, max, max, now + windowMs);

    if (now >= this.nextExpiryAt) this.pruneExpired(now);
    let clients = this.counters.get(bucketName);
    if (!clients) {
      clients = new Map();
      this.counters.set(bucketName, clients);
    }
    let counter = clients.get(key);
    // The client's own budget comes first: what it is refused never depends on other clients.
    if (counter && counter.count >= max) return result('client', false, 0, max, counter.resetAt);

    if (now >= this.global.resetAt) {
      this.global = { count: 0, resetAt: now + this.config.rateLimitGlobalWindowMs };
    }
    if (this.global.count >= this.config.rateLimitGlobalMax) {
      return result('global', false, 0, this.config.rateLimitGlobalMax, this.global.resetAt);
    }

    if (!counter) {
      if (this.trackedKeys >= this.config.rateLimitMaxKeys) this.evictOldest();
      // Keep windows in start order even if the wall clock moves backwards.
      this.latestWindowStart = Math.max(this.latestWindowStart, now);
      counter = { count: 0, resetAt: this.latestWindowStart + windowMs };
      clients.set(key, counter);
      this.trackedKeys++;
      this.nextExpiryAt = Math.min(this.nextExpiryAt, counter.resetAt);
    }

    counter.count++;
    this.global.count++;
    return result('client', true, max - counter.count, max, counter.resetAt);
  }

  /** A full table gives up the window closest to its end, the first of one route class's map. A
   * client that fills the table with new keys therefore only shortens windows, its own included;
   * it cannot have another client refused. The global ceiling still bounds what is admitted. */
  private evictOldest() {
    let oldest: { clients: Map<string, Counter>; key: string; resetAt: number } | undefined;
    for (const clients of this.counters.values()) {
      for (const [key, counter] of clients) {
        if (!oldest || counter.resetAt < oldest.resetAt) oldest = { clients, key, resetAt: counter.resetAt };
        break;
      }
    }
    if (!oldest) return;
    oldest.clients.delete(oldest.key);
    this.trackedKeys--;
  }

  private pruneExpired(now: number) {
    this.nextExpiryAt = Infinity;
    // Each route class has one window duration. Its map is in expiry order.
    for (const clients of this.counters.values()) {
      for (const [key, counter] of clients) {
        if (counter.resetAt > now) {
          this.nextExpiryAt = Math.min(this.nextExpiryAt, counter.resetAt);
          break;
        }
        clients.delete(key);
        this.trackedKeys--;
      }
    }
  }
}
