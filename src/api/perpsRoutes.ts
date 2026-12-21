import { Address } from '@ton/core';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { CurrentPerpsEvents, CurrentPerpsMarkets, CurrentPerpsPending } from '../runtime/perpsPendingEvidence';
import { ProductEvidenceError } from '../runtime/productEvidence';
import { EvidenceBusyError } from '../runtime/operationEvidenceGate';
import { requestDeadline, ROUTE_DEADLINE_MS } from './deadline';

/** Perps-only routes. The evidence endpoints stay in routes.ts beside the other products' evidence; what is specific
 * to the two-step order book is registered here. */
export type PerpsRouteContext = {
  /** Undefined when the current release or its evidence store is not running. */
  pending?: (owner: string, signal?: AbortSignal, client?: string) => Promise<CurrentPerpsPending>;
  markets?: (signal?: AbortSignal, client?: string) => Promise<CurrentPerpsMarkets>;
  events?: (signal?: AbortSignal, client?: string) => Promise<CurrentPerpsEvents>;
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
  app.get(PERPS_PENDING_PATH, async (request, reply) => {
    reply.header('cache-control', 'no-store'); const pending = context.pending;
    if (!pending) return context.sendError(reply, 503, 'upstream_unavailable', 'Current Perps pending orders are unavailable.');
    const query = queryOf(request), owner = Object.keys(query).join() === 'owner' ? ownerAddress(query.owner) : null;
    if (!owner) return context.sendError(reply, 400, 'bad_request', 'Expected exactly one query parameter: owner, a basechain address.');
    return serve(request, reply, 'pending orders', (signal, client) => pending(owner, signal, client));
  });
  for (const [path, what, read] of [[PERPS_MARKETS_PATH, 'markets', context.markets], [PERPS_EVENTS_PATH, 'events', context.events]] as const) app.get(path, async (request, reply) => {
    reply.header('cache-control', 'no-store');
    if (!read) return context.sendError(reply, 503, 'upstream_unavailable', `Current Perps ${what} are unavailable.`);
    if (Object.keys(queryOf(request)).length) return context.sendError(reply, 400, 'bad_request', 'This read takes no query parameters.');
    return serve<unknown>(request, reply, what, (signal, client) => read(signal, client));
  });
}
