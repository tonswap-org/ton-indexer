import { errorDiagnostic, type Logger } from './utils/logger';

type FaultSource = { on(event: 'unhandledRejection' | 'uncaughtException', listener: (reason: unknown) => void): unknown };

/** What the process does with a fault nothing else handled.
 * A rejection nobody awaited is one failed operation: it is recorded and the process keeps serving,
 * so a visitor who finds such a path cannot use it to restart the service.
 * An exception nobody caught leaves the process in an unknown state: it is recorded, the process
 * drains and exits non-zero, and its supervisor starts a clean one. A second one while draining
 * exits at once. Without these handlers either fault ended the process immediately, with a stack
 * trace on standard error, open requests dropped and no drain. */
export function installFaultHandlers(options: {
  logger: Pick<Logger, 'error'>;
  /** Starts the graceful drain that ends in a non-zero exit; called once. */
  shutdown: () => unknown;
  exit?: (code: number) => void;
  source?: FaultSource;
}): void {
  const source = options.source ?? process;
  let draining = false;
  source.on('unhandledRejection', reason => {
    options.logger.error('unhandled promise rejection', { error: errorDiagnostic(reason) });
  });
  source.on('uncaughtException', error => {
    options.logger.error(draining ? 'uncaught exception while draining' : 'uncaught exception', { error: errorDiagnostic(error) });
    if (draining) return (options.exit ?? (code => process.exit(code)))(1);
    draining = true;
    try { options.shutdown(); } catch { (options.exit ?? (code => process.exit(code)))(1); }
  });
}
