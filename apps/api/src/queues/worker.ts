/**
 * Phase 10 (W2) — Worker runner: claims jobs from a Queue, dispatches to
 * per-type handlers with bounded concurrency, graceful shutdown (stops
 * claiming, waits for in-flight jobs up to a timeout), and health stats.
 *
 * Entrypoint wiring (a separate worker process / Nest provider) is Wave 2;
 * `runWorkerFromEnv` below is the ready-made bootstrap for that step.
 */
import type { Job, JobType, Queue } from './index';
import { InMemoryQueue } from './index';
import { RedisQueue, parseRedisUrl, RespClient } from './redis';

export type JobHandler = (job: Job) => Promise<void>;

export interface WorkerOptions {
  concurrency?: number;
  /** Poll interval when no job is available. */
  pollMs?: number;
  /** Max wait for in-flight jobs during stop(). */
  shutdownTimeoutMs?: number;
  onError?: (job: Job, error: unknown, outcome: 'retried' | 'dead' | 'unknown') => void;
}

export interface WorkerHealth {
  running: boolean;
  inFlight: number;
  processed: number;
  failed: number;
  types: JobType[];
  backend: string;
  lastError?: string;
}

export class WorkerRunner {
  private readonly handlers = new Map<JobType, JobHandler>();
  private running = false;
  private loopPromise: Promise<void> | null = null;
  private readonly inFlight = new Set<Promise<void>>();
  private processed = 0;
  private failed = 0;
  private lastError: string | undefined;
  private wake: (() => void) | null = null;

  constructor(
    private readonly queue: Queue,
    private readonly opts: WorkerOptions = {},
  ) {}

  register(type: JobType, handler: JobHandler): this {
    this.handlers.set(type, handler);
    return this;
  }

  /** Process at most one due job. Returns true when a job was handled. */
  async runOnce(): Promise<boolean> {
    const types = [...this.handlers.keys()];
    if (types.length === 0) return false;
    const job = await this.queue.claim(types);
    if (!job) return false;
    await this.execute(job);
    return true;
  }

  private async execute(job: Job): Promise<void> {
    const handler = this.handlers.get(job.type);
    try {
      if (!handler) throw new Error(`no handler registered for job type ${job.type}`);
      await handler(job);
      await this.queue.complete(job.id);
      this.processed++;
    } catch (e) {
      this.failed++;
      this.lastError = e instanceof Error ? e.message : String(e);
      const outcome = await this.queue.fail(job.id, e).catch(() => 'unknown' as const);
      this.opts.onError?.(job, e, outcome);
    }
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.loopPromise = this.loop();
  }

  private async loop(): Promise<void> {
    const concurrency = Math.max(1, this.opts.concurrency ?? 4);
    const pollMs = this.opts.pollMs ?? 250;
    while (this.running) {
      if (this.inFlight.size >= concurrency) {
        await Promise.race(this.inFlight).catch(() => undefined);
        continue;
      }
      let claimed = false;
      try {
        const types = [...this.handlers.keys()];
        const job = types.length ? await this.queue.claim(types) : null;
        if (job) {
          claimed = true;
          const p: Promise<void> = this.execute(job).finally(() => {
            this.inFlight.delete(p);
            this.wake?.();
          });
          this.inFlight.add(p);
        }
      } catch (e) {
        this.lastError = e instanceof Error ? e.message : String(e);
      }
      if (!claimed && this.running) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, pollMs);
          this.wake = () => { clearTimeout(timer); resolve(); };
        });
        this.wake = null;
      }
    }
  }

  /**
   * Graceful shutdown: stop claiming new jobs, then wait for in-flight
   * jobs to finish (up to shutdownTimeoutMs). Returns true when drained.
   */
  async stop(): Promise<boolean> {
    this.running = false;
    this.wake?.();
    const timeoutMs = this.opts.shutdownTimeoutMs ?? 30_000;
    const deadline = Date.now() + timeoutMs;
    while (this.inFlight.size > 0 && Date.now() < deadline) {
      await Promise.race([
        Promise.allSettled([...this.inFlight]),
        new Promise((r) => setTimeout(r, Math.max(0, deadline - Date.now()))),
      ]);
    }
    await this.loopPromise?.catch(() => undefined);
    this.loopPromise = null;
    return this.inFlight.size === 0;
  }

  health(): WorkerHealth {
    return {
      running: this.running,
      inFlight: this.inFlight.size,
      processed: this.processed,
      failed: this.failed,
      types: [...this.handlers.keys()],
      backend: this.queue.backend,
      lastError: this.lastError,
    };
  }
}

/**
 * Build the production queue from env. REDIS_URL set → RedisQueue.
 * Otherwise the dev/test in-memory queue, explicitly labelled — callers in
 * production must treat that as not-configured (setup CLI reports it).
 */
export function queueFromEnv(env: Record<string, string | undefined>): Queue {
  if (env.REDIS_URL) {
    return new RedisQueue(new RespClient(parseRedisUrl(env.REDIS_URL)));
  }
  return new InMemoryQueue();
}
