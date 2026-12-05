import type { FastifyInstance, FastifyReply } from 'fastify';

const NAME = /^[a-z][a-z0-9-]{0,31}$/;
/** Add one `Server-Timing` entry (milliseconds). Entries accumulate on the reply. */
export function serverTiming(reply: FastifyReply, name: string, ms: number): void {
  if (!NAME.test(name) || !Number.isFinite(ms) || ms < 0) return;
  const entry = `${name};dur=${ms.toFixed(1)}`, current = reply.getHeader('server-timing');
  reply.header('server-timing', typeof current === 'string' && current ? `${current}, ${entry}` : entry);
}
/** Every response carries `app`: the time from request arrival to reply inside this process. A client
 * subtracts it from its own timing to separate this service from the CDN, tunnel and response transfer. */
export function registerServerTiming(app: FastifyInstance): void {
  app.addHook('onSend', async (_request, reply, payload) => { serverTiming(reply, 'app', reply.elapsedTime); return payload; });
}
