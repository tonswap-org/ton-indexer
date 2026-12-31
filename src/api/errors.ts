import { FastifyReply } from 'fastify';

export type ErrorCode =
  | 'admin_disabled'
  | 'unauthorized'
  | 'invalid_address'
  | 'invalid_cursor'
  | 'cursor_mismatch'
  | 'invalid_method'
  | 'invalid_stack'
  | 'rate_limited'
  | 'metrics_disabled'
  | 'snapshot_disabled'
  | 'debug_disabled'
  | 'not_available'
  | 'bad_request';

export const sendError = (reply: FastifyReply, status: number, code: ErrorCode, message: string) => {
  return reply.status(status).send({ error: message, code });
};

export const publicErrorMessage = (error: unknown, fallback: string) => {
  if (error instanceof Error && error.message === 'timeout') {
    return 'request timed out';
  }
  return fallback;
};
