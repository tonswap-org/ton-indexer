import { Address } from '@ton/core';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { CurrentPerpsEvents, CurrentPerpsMarkets, CurrentPerpsPending, PerpsFeedFilter, PerpsPageRequest } from '../runtime/perpsPendingEvidence';
import { PERPS_FEED_TYPES } from '../runtime/perpsStore';
import { ProductEvidenceError } from '../runtime/productEvidence';
import { EvidenceBusyError } from '../runtime/operationEvidenceGate';
import { requestDeadline, ROUTE_DEADLINE_MS } from './deadline';

/** Perps-only routes. The evidence endpoints stay in routes.ts beside the other products' evidence; what is specific
 * to the two-step order book is registered here. */
export type PerpsRouteContext = {
  /** Undefined when the current release or its evidence store is not running. */
  pending?: (owner: string, page: PerpsPageRequest, signal?: AbortSignal, client?: string) => Promise<CurrentPerpsPending>;
  markets?: (signal?: AbortSignal, client?: string) => Promise<CurrentPerpsMarkets>;
  events?: (page: PerpsPageRequest & PerpsFeedFilter, signal?: AbortSignal, client?: string) => Promise<CurrentPerpsEvents>;
  visitor(request: FastifyRequest): string;
  sendError(reply: FastifyReply, status: number, code: string, message: string): unknown;
  sendBusy(reply: FastifyReply, error: EvidenceBusyError): unknown;
  warn(message: string, error: unknown): void;
};
export const PERPS_PENDING_PATH = '/api/indexer/v1/perps/pending';
export const PERPS_MARKETS_PATH = '/api/indexer/v1/perps/markets';
export const PERPS_EVENTS_PATH = '/api/indexer/v1/perps/events';
/** A basechain owner as the raw form every evidence answer uses; friendly forms are accepted. */
function ownerAddress(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 80) return null;
  try { const address = Address.parse(value); return address.workChain === 0 ? address.toRawString() : null; } catch { return null; }
}
export function registerPerpsRoutes(app: FastifyInstance, context: PerpsRouteContext) {
  const serve = async <T>(request: FastifyRequest, reply: FastifyReply, what: string, read: (signal: AbortSignal | undefined, client: string) => Promise<T>) => {
    try { return await read(requestDeadline(request, ROUTE_DEADLINE_MS.fresh), context.visitor(request)); }
    catch (error) {
      if (error instanceof EvidenceBusyError) return context.sendBusy(reply, error);
      if (error instanceof ProductEvidenceError) return context.sendError(reply, error.status, error.code, error.message);
      context.warn(`current Perps ${what} unavailable`, error);
      return context.sendError(reply, 503, 'upstream_unavailable', `Current Perps ${what} are unavailable.`);
    }
  };
  const queryOf = (request: FastifyRequest) => request.query && typeof request.query === 'object' ? request.query as Record<string, unknown> : {};
  /** `limit` (1..200) and `cursor` (a previous answer's nextCursor), each at most once; null when either is malformed. */
  const pageOf = (query: Record<string, unknown>): PerpsPageRequest | null => {
    const page: PerpsPageRequest = {};
    if (query.limit !== undefined) { if (typeof query.limit !== 'string' || !/^[1-9][0-9]{0,2}$/.test(query.limit) || Number(query.limit) > 200) return null; page.limit = Number(query.limit); }
    if (query.cursor !== undefined) { if (typeof query.cursor !== 'string' || !/^[A-Za-z0-9_-]{1,60}$/.test(query.cursor)) return null; page.cursor = query.cursor; }
    return page;
  };
  const only = (query: Record<string, unknown>, allowed: string[]) => Object.keys(query).every(key => allowed.includes(key));
  app.get(PERPS_PENDING_PATH, async (request, reply) => {
    reply.header('cache-control', 'no-store'); const pending = context.pending;
    if (!pending) return context.sendError(reply, 503, 'upstream_unavailable', 'Current Perps pending orders are unavailable.');
    const query = queryOf(request), owner = only(query, ['owner', 'limit', 'cursor']) ? ownerAddress(query.owner) : null, page = pageOf(query);
    if (!owner || !page) return context.sendError(reply, 400, 'bad_request', 'Expected owner, a basechain address, and optionally limit (1 to 200) and cursor.');
    return serve(request, reply, 'pending orders', (signal, client) => pending(owner, page, signal, client));
  });
  app.get(PERPS_MARKETS_PATH, async (request, reply) => {
    reply.header('cache-control', 'no-store'); const markets = context.markets;
    if (!markets) return context.sendError(reply, 503, 'upstream_unavailable', 'Current Perps markets are unavailable.');
    if (Object.keys(queryOf(request)).length) return context.sendError(reply, 400, 'bad_request', 'This read takes no query parameters.');
    return serve(request, reply, 'markets', (signal, client) => markets(signal, client));
  });
  app.get(PERPS_EVENTS_PATH, async (request, reply) => {
    reply.header('cache-control', 'no-store'); const events = context.events;
    if (!events) return context.sendError(reply, 503, 'upstream_unavailable', 'Current Perps events are unavailable.');
    const query = queryOf(request), page: (PerpsPageRequest & PerpsFeedFilter) | null = only(query, ['limit', 'cursor', 'owner', 'type']) ? pageOf(query) : null;
    const owner = query.owner === undefined ? undefined : ownerAddress(query.owner), type = PERPS_FEED_TYPES.find(name => name === query.type);
    if (!page || owner === null || query.type !== undefined && !type)
      return context.sendError(reply, 400, 'bad_request', `Expected at most owner (a basechain address), type (${PERPS_FEED_TYPES.join(', ')}), limit (1 to 200) and cursor.`);
    if (owner) page.owner = owner; if (type) page.type = type;
    return serve(request, reply, 'events', (signal, client) => events(page, signal, client));
  });
}
