import { Address } from '@ton/core';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { CurrentPerpsPending } from '../runtime/perpsPendingEvidence';
import { ProductEvidenceError } from '../runtime/productEvidence';
import { EvidenceBusyError } from '../runtime/operationEvidenceGate';
import { requestDeadline, ROUTE_DEADLINE_MS } from './deadline';

/** Perps-only routes. The evidence endpoints stay in routes.ts beside the other products' evidence; what is specific
 * to the two-step order book is registered here. */
export type PerpsRouteContext = {
  /** Undefined when the current release or its evidence store is not running. */
  pending?: (owner: string, signal?: AbortSignal, client?: string) => Promise<CurrentPerpsPending>;
  visitor(request: FastifyRequest): string;
  sendError(reply: FastifyReply, status: number, code: string, message: string): unknown;
  sendBusy(reply: FastifyReply, error: EvidenceBusyError): unknown;
  warn(message: string, error: unknown): void;
};
export const PERPS_PENDING_PATH = '/api/indexer/v1/perps/pending';
/** A basechain owner as the raw form every evidence answer uses; friendly forms are accepted. */
function ownerAddress(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 80) return null;
  try { const address = Address.parse(value); return address.workChain === 0 ? address.toRawString() : null; } catch { return null; }
}
export function registerPerpsRoutes(app: FastifyInstance, context: PerpsRouteContext) {
  app.get(PERPS_PENDING_PATH, async (request, reply) => {
    reply.header('cache-control', 'no-store');
    if (!context.pending) return context.sendError(reply, 503, 'upstream_unavailable', 'Current Perps pending orders are unavailable.');
    const query = request.query && typeof request.query === 'object' ? request.query as Record<string, unknown> : {};
    const owner = Object.keys(query).join() === 'owner' ? ownerAddress(query.owner) : null;
    if (!owner) return context.sendError(reply, 400, 'bad_request', 'Expected exactly one query parameter: owner, a basechain address.');
    try { return await context.pending(owner, requestDeadline(request, ROUTE_DEADLINE_MS.fresh), context.visitor(request)); }
    catch (error) {
      if (error instanceof EvidenceBusyError) return context.sendBusy(reply, error);
      if (error instanceof ProductEvidenceError) return context.sendError(reply, error.status, error.code, error.message);
      context.warn('current Perps pending orders unavailable', error);
      return context.sendError(reply, 503, 'upstream_unavailable', 'Current Perps pending orders are unavailable.');
    }
  });
}
