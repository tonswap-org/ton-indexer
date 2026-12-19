import { Worker } from 'node:worker_threads';
import type { RuntimeMetrics } from '../runtimeMetrics';
import type { Logger } from '../utils/logger';
import type { LedgerT3RedemptionBinding } from '../ledger/bindings';
import type { OwnerCycleResult } from '../ledger/service';
import type { LoadedManifest } from '../config/manifestSource';

export type RefreshInputs = {
  manifest: LoadedManifest['runtime'];
  build: string;
  workers: number;
  redemption?: LedgerT3RedemptionBinding;
};
export type RefreshTask = { id: number; kind: 'owner' | 'market'; account: string };
export type RefreshSummary = Pick<OwnerCycleResult, 'status' | 'retry' | 'timings' | 'generation' | 'confirmedRegressions'>;
export type Metric = ['observe' | 'count' | 'gauge', string, number, Record<string, string> | undefined];
export type Reply = { type: 'ready'; build: string; manifestHash: string }
  | { type: 'metrics'; batch: Metric[] }
  | { type: 'done'; id: number; result?: RefreshSummary }
  | { type: 'failed'; id: number };

type Pending = { kind: RefreshTask['kind']; resolve(value?: RefreshSummary): void; reject(error: Error): void };

/** One worker per authenticated runtime. The existing scheduler owns priority,
 * admission, coalescing and retries. Only the small job envelope crosses threads. */
export class RefreshClient {
  private worker?: Worker;
  private nextId = 0;
  private readonly pending = new Map<number, Pending>();
  private ready = false;
  private stopped = false;
  private restart?: NodeJS.Timeout;
  private failures = 0;

  constructor(private inputs: RefreshInputs, private metrics: RuntimeMetrics, private logger: Logger,
    private spawn = (workerData: RefreshInputs) => new Worker(require.resolve('./refreshThread'), { workerData })) {}

  available() { return this.ready && !this.stopped; }

  async start() {
    if (this.stopped || this.worker) throw Error('Ledger refresh worker already started or stopped');
    const worker = this.worker = this.spawn(this.inputs);
    await new Promise<void>((resolve, reject) => {
      let initialized = false;
      const abort = () => { this.ready = false; void worker.terminate(); };
      const startup = setTimeout(abort, 30_000);
      worker.on('message', (msg: Reply) => {
        if (this.worker !== worker || this.stopped) return;
        if (msg.type === 'ready') {
          if (initialized || msg.build !== this.inputs.build || msg.manifestHash !== this.inputs.manifest.manifestHash)
            return abort();
          clearTimeout(startup);
          this.ready = initialized = true;
          this.failures = 0;
          this.logger.info('ledger refresh worker ready', { build: msg.build, manifestHash: msg.manifestHash });
          resolve();
          return;
        }
        if (msg.type === 'metrics') {
          for (const [method,name,value,labels] of msg.batch) this.metrics[method](name,value,labels);
          return;
        }
        const job = this.pending.get(msg.id);
        if (!initialized || !job) return abort();
        this.pending.delete(msg.id);
        if (msg.type === 'failed' || (job.kind === 'owner') !== Boolean(msg.result))
          job.reject(Error('Ledger refresh failed'));
        else job.resolve(msg.result);
      });
      worker.on('messageerror', abort);
      worker.on('error', () => { this.ready = false; });
      worker.once('exit', () => {
        clearTimeout(startup);
        this.ready = false;
        this.worker = undefined;
        const error = Error('Ledger refresh worker unavailable');
        for (const job of this.pending.values()) job.reject(error);
        this.pending.clear();
        if (!initialized) reject(error);
        else if (!this.stopped) this.reconnect();
      });
    });
  }

  private reconnect() {
    if (this.stopped) return;
    this.logger.warn('ledger refresh worker restarting');
    this.restart = setTimeout(() => { void this.start().catch(() => this.reconnect()); },
      Math.min(60_000, 2_000 * 2 ** Math.min(this.failures++, 5)));
    this.restart.unref();
  }

  private run(kind: RefreshTask['kind'], account: string): Promise<RefreshSummary | undefined> {
    return new Promise((resolve, reject) => {
      if (!this.worker || !this.available() || this.pending.size >= this.inputs.workers + 1)
        throw Error('Ledger refresh worker unavailable');
      const id = ++this.nextId;
      this.pending.set(id, { kind, resolve, reject });
      try { this.worker.postMessage({ id, kind, account } satisfies RefreshTask); }
      catch (error) { this.pending.delete(id); reject(error); }
    });
  }
  async owner(account: string) { return (await this.run('owner', account))!; }
  async market(pool: string) { await this.run('market', pool); }

  /** Invoked after draining both schedulers, or to break a stuck drain at shutdown. */
  async stop(force = false) {
    this.stopped = true;
    clearTimeout(this.restart);
    const worker = this.worker;
    if (!worker) return;
    if (force || !this.ready || this.pending.size) { await worker.terminate(); return; }
    const done = new Promise<void>(resolve => worker.once('exit', () => resolve()));
    const limit = setTimeout(() => { void worker.terminate(); }, 3_000);
    try { worker.postMessage({ type: 'stop' }); await done; }
    finally { clearTimeout(limit); }
  }
}
