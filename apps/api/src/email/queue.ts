/**
 * Phase 9 — in-process delivery log + retry queue (pre-BullMQ stage).
 *
 * Deliberate limitations, documented for the BullMQ migration:
 * - State lives in process memory: a restart loses queued mail and the log.
 *   The interfaces below (DeliveryLogStore, queue options) are the seam where
 *   a BullMQ/Redis + Prisma implementation drops in without caller changes.
 * - Single-process, concurrency 1 by default; no cross-instance coordination.
 * - The log stores metadata only (recipients/subject/status), never bodies —
 *   bodies can contain reset/verification links.
 */
import { randomUUID } from 'node:crypto';
import {
  EmailNotConfiguredError,
  EmailProviderError,
  validateEmailMessage,
  type EmailMessage,
  type EmailProvider,
} from './types';
import type { Job, Queue } from '../queues';

export type DeliveryStatus = 'queued' | 'sending' | 'sent' | 'failed' | 'dead';

export interface DeliveryRecord {
  id: string;
  idempotencyKey: string | null;
  provider: string;
  to: string[];
  subject: string;
  status: DeliveryStatus;
  attempts: number;
  messageId: string | null;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
  nextAttemptAt: string | null;
}

/** Persistence seam for the delivery log (Prisma table later). */
export interface DeliveryLogStore {
  put(record: DeliveryRecord): void;
  get(id: string): DeliveryRecord | undefined;
  findByIdempotencyKey(key: string): DeliveryRecord | undefined;
  list(limit?: number): DeliveryRecord[];
}

export class InMemoryDeliveryLogStore implements DeliveryLogStore {
  private records = new Map<string, DeliveryRecord>();
  constructor(private maxRecords = 1000) {}
  put(record: DeliveryRecord): void {
    this.records.set(record.id, record);
    // Evict oldest terminal records first when over capacity.
    while (this.records.size > this.maxRecords) {
      const oldest = [...this.records.values()].find((r) => r.status === 'sent' || r.status === 'dead' || r.status === 'failed')
        ?? this.records.values().next().value;
      if (!oldest) break;
      this.records.delete(oldest.id);
    }
  }
  get(id: string): DeliveryRecord | undefined {
    return this.records.get(id);
  }
  findByIdempotencyKey(key: string): DeliveryRecord | undefined {
    for (const r of this.records.values()) if (r.idempotencyKey === key) return r;
    return undefined;
  }
  list(limit = 100): DeliveryRecord[] {
    return [...this.records.values()].slice(-limit).reverse();
  }
}

export interface EmailQueueOptions {
  maxAttempts?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  store?: DeliveryLogStore;
  /** Injectable for tests. */
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  now?: () => Date;
}

interface PendingJob {
  record: DeliveryRecord;
  message: EmailMessage;
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export class EmailDeliveryQueue {
  private pending: PendingJob[] = [];
  private draining: Promise<void> | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  readonly store: DeliveryLogStore;
  private readonly maxAttempts: number;
  private readonly baseDelayMs: number;
  private readonly maxDelayMs: number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly random: () => number;
  private readonly now: () => Date;

  constructor(private provider: EmailProvider, opts: EmailQueueOptions = {}) {
    this.store = opts.store ?? new InMemoryDeliveryLogStore();
    this.maxAttempts = opts.maxAttempts ?? 5;
    this.baseDelayMs = opts.baseDelayMs ?? 1_000;
    this.maxDelayMs = opts.maxDelayMs ?? 60_000;
    this.sleep = opts.sleep ?? defaultSleep;
    this.random = opts.random ?? Math.random;
    this.now = opts.now ?? (() => new Date());
  }

  get configured(): boolean {
    return this.provider.configured;
  }

  /**
   * Enqueue for delivery. Same idempotencyKey returns the existing record
   * instead of sending twice (within this process / log retention window).
   */
  enqueue(message: EmailMessage): DeliveryRecord {
    if (message.idempotencyKey) {
      const existing = this.store.findByIdempotencyKey(message.idempotencyKey);
      if (existing) return existing;
    }
    const ts = this.now().toISOString();
    const record: DeliveryRecord = {
      id: randomUUID(),
      idempotencyKey: message.idempotencyKey ?? null,
      provider: this.provider.name,
      to: message.to.map((t) => t.email),
      subject: message.subject,
      status: 'queued',
      attempts: 0,
      messageId: null,
      lastError: null,
      createdAt: ts,
      updatedAt: ts,
      nextAttemptAt: null,
    };
    this.store.put(record);
    this.pending.push({ record, message });
    return record;
  }

  /** Exponential backoff with full jitter: delay ∈ [0, min(max, base·2^attempt)]. */
  backoffMs(attempt: number): number {
    const ceiling = Math.min(this.maxDelayMs, this.baseDelayMs * 2 ** attempt);
    return Math.floor(this.random() * ceiling);
  }

  /** Drain the queue sequentially. Safe to call concurrently (single drain). */
  process(): Promise<void> {
    if (!this.draining) {
      this.draining = this.drain().finally(() => {
        this.draining = null;
      });
    }
    return this.draining;
  }

  private async drain(): Promise<void> {
    for (;;) {
      const job = this.pending.shift();
      if (!job) return;
      await this.deliver(job);
    }
  }

  private touch(record: DeliveryRecord): void {
    record.updatedAt = this.now().toISOString();
    this.store.put(record);
  }

  private async deliver(job: PendingJob): Promise<void> {
    const { record, message } = job;
    for (;;) {
      record.status = 'sending';
      record.attempts += 1;
      record.nextAttemptAt = null;
      this.touch(record);
      try {
        const result = await this.provider.send(message);
        record.status = 'sent';
        record.messageId = result.messageId;
        record.lastError = null;
        this.touch(record);
        return;
      } catch (err) {
        const retryable = err instanceof EmailProviderError ? err.retryable : false;
        record.lastError = err instanceof Error ? err.message : String(err);
        if (err instanceof EmailNotConfiguredError || !retryable) {
          // Permanent failure: not-configured or 4xx — retrying cannot help.
          record.status = 'failed';
          this.touch(record);
          return;
        }
        if (record.attempts >= this.maxAttempts) {
          record.status = 'dead';
          this.touch(record);
          return;
        }
        const delay = this.backoffMs(record.attempts - 1);
        record.status = 'queued';
        record.nextAttemptAt = new Date(this.now().getTime() + delay).toISOString();
        this.touch(record);
        await this.sleep(delay);
      }
    }
  }

  /** Poll-drain on an interval (unref'd so it never keeps the process alive). */
  start(intervalMs = 5_000): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.process();
    }, intervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  get pendingCount(): number {
    return this.pending.length;
  }
}

/* ------------------------------------------------------------------ */
/* Phase 10 (W8): distributed-queue wiring (Redis via Queue abstraction) */
/* ------------------------------------------------------------------ */

/**
 * Thrown when a queued send is attempted in production without REDIS_URL:
 * the in-memory queue is dev/test only, so production callers get an
 * explicit failure (map to 503 queue_not_configured) instead of mail that
 * silently lives and dies inside one API process.
 */
export class QueueNotConfiguredError extends Error {
  readonly code = 'queue_not_configured';
  constructor(detail = 'REDIS_URL is required in production for queued email/push delivery') {
    super(detail);
    this.name = 'QueueNotConfiguredError';
  }
}

export function assertQueueUsableInProduction(
  queue: Queue,
  env: Record<string, string | undefined> = process.env,
): void {
  if (env.NODE_ENV === 'production' && queue.backend.startsWith('in-memory')) {
    throw new QueueNotConfiguredError();
  }
}

/** Enqueue one email for the worker process (job type 'email'). */
export async function enqueueEmailJob(
  queue: Queue,
  message: EmailMessage,
  env: Record<string, string | undefined> = process.env,
): Promise<{ jobId: string; deduped: boolean; backend: string; status: 'queued' }> {
  validateEmailMessage(message);
  assertQueueUsableInProduction(queue, env);
  const result = await queue.enqueue(
    'email',
    { message: message as unknown as Record<string, unknown> },
    { idempotencyKey: message.idempotencyKey ? `email:${message.idempotencyKey}` : undefined },
  );
  return { jobId: result.id, deduped: result.deduped, backend: queue.backend, status: 'queued' };
}

/**
 * Worker handler for 'email' jobs. Throws on invalid payloads and on an
 * unconfigured provider so the queue retries/dead-letters visibly instead
 * of completing a job that sent nothing.
 */
export function createEmailJobHandler(provider: EmailProvider): (job: Job) => Promise<void> {
  return async (job) => {
    const message = (job.payload as { message?: EmailMessage }).message;
    if (!message || typeof message !== 'object') {
      throw new Error('email job payload is missing { message }');
    }
    validateEmailMessage(message);
    if (!provider.configured) throw new EmailNotConfiguredError();
    await provider.send(message);
  };
}
