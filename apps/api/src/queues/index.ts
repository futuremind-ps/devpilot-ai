/**
 * Phase 10 (W2) — Queue abstraction + in-memory adapter + coordination
 * primitives (distributed lock, rate limiter, pub/sub).
 *
 * Honesty boundary: `InMemoryQueue` and the in-memory lock/limiter/pub-sub
 * are DEV/TEST ONLY (single process, lost on restart). Production uses
 * `RedisQueue` (see ./redis.ts, RESP over node:net — no new dependency).
 * BullMQ is not installed in this repo; this interface is deliberately
 * BullMQ-shaped (enqueue/claim/complete/fail/DLQ/delayed) so a BullMQ
 * adapter can be dropped in later without changing call sites, but nothing
 * here claims to be BullMQ.
 */
import { randomUUID } from 'node:crypto';

export const JOB_TYPES = [
  'email',
  'push',
  'ai-review',
  'doc-indexing',
  'repo-sync',
  'security-scan',
  'monitor-check',
  'automation',
  'report',
] as const;
export type JobType = (typeof JOB_TYPES)[number];

export function isJobType(v: string): v is JobType {
  return (JOB_TYPES as readonly string[]).includes(v);
}

export type JobStatus = 'waiting' | 'active' | 'completed' | 'dead';

export interface Job<P = Record<string, unknown>> {
  id: string;
  type: JobType;
  payload: P;
  status: JobStatus;
  /** Number of failed attempts so far. */
  attempts: number;
  maxAttempts: number;
  /** Epoch ms; job is not claimable before this (delayed/scheduled jobs). */
  runAt: number;
  createdAt: number;
  idempotencyKey?: string;
  lastError?: string;
}

export interface EnqueueOptions {
  /** Dedupe: a second enqueue with the same key returns the first job. */
  idempotencyKey?: string;
  /** Delay before the job becomes claimable. */
  delayMs?: number;
  /** Absolute schedule time (epoch ms); overrides delayMs. */
  runAt?: number;
  maxAttempts?: number;
}

export interface EnqueueResult {
  id: string;
  deduped: boolean;
}

export interface QueueStats {
  waiting: number;
  delayed: number;
  active: number;
  dead: number;
  counters: QueueCounters;
}

export interface QueueCounters {
  enqueued: number;
  deduped: number;
  claimed: number;
  completed: number;
  failed: number;
  retried: number;
  deadLettered: number;
}

export interface QueueHealth {
  ok: boolean;
  backend: string;
  detail?: string;
}

export interface Queue {
  readonly backend: string;
  enqueue<P extends Record<string, unknown>>(
    type: JobType,
    payload: P,
    opts?: EnqueueOptions,
  ): Promise<EnqueueResult>;
  /** Atomically claim the next due job of one of `types`, or null. */
  claim(types: readonly JobType[]): Promise<Job | null>;
  complete(id: string): Promise<void>;
  /** Record a failure: retry with backoff, or dead-letter when exhausted. */
  fail(id: string, error: unknown): Promise<'retried' | 'dead' | 'unknown'>;
  deadLetters(limit?: number): Promise<Job[]>;
  stats(): Promise<QueueStats>;
  health(): Promise<QueueHealth>;
  close(): Promise<void>;
}

/** Exponential backoff with full jitter: base * 2^attempt, capped. */
export function backoffMs(
  attempt: number,
  baseMs = 1_000,
  capMs = 60_000,
  random: () => number = Math.random,
): number {
  const ceiling = Math.min(capMs, baseMs * 2 ** Math.max(0, attempt));
  return Math.floor(random() * ceiling);
}

export interface QueueClock {
  now(): number;
}
const systemClock: QueueClock = { now: () => Date.now() };

export interface InMemoryQueueOptions {
  clock?: QueueClock;
  random?: () => number;
  backoffBaseMs?: number;
  backoffCapMs?: number;
  defaultMaxAttempts?: number;
  /** How long an idempotency key suppresses duplicates (default 24h). */
  dedupeTtlMs?: number;
}

/**
 * DEV/TEST ONLY queue. Not durable, not shared across processes.
 * Clearly labelled via `backend = 'in-memory (dev/test only)'`.
 */
export class InMemoryQueue implements Queue {
  readonly backend = 'in-memory (dev/test only)';
  private readonly jobs = new Map<string, Job>();
  private readonly dedupe = new Map<string, { id: string; expiresAt: number }>();
  private readonly dead: Job[] = [];
  private readonly counters: QueueCounters = {
    enqueued: 0, deduped: 0, claimed: 0, completed: 0,
    failed: 0, retried: 0, deadLettered: 0,
  };
  private readonly clock: QueueClock;
  private readonly random: () => number;
  private readonly baseMs: number;
  private readonly capMs: number;
  private readonly defaultMaxAttempts: number;
  private readonly dedupeTtlMs: number;

  constructor(opts: InMemoryQueueOptions = {}) {
    this.clock = opts.clock ?? systemClock;
    this.random = opts.random ?? Math.random;
    this.baseMs = opts.backoffBaseMs ?? 1_000;
    this.capMs = opts.backoffCapMs ?? 60_000;
    this.defaultMaxAttempts = opts.defaultMaxAttempts ?? 5;
    this.dedupeTtlMs = opts.dedupeTtlMs ?? 24 * 3600_000;
  }

  async enqueue<P extends Record<string, unknown>>(
    type: JobType,
    payload: P,
    opts: EnqueueOptions = {},
  ): Promise<EnqueueResult> {
    if (!isJobType(type)) throw new Error(`unknown job type: ${type}`);
    const now = this.clock.now();
    if (opts.idempotencyKey) {
      const seen = this.dedupe.get(opts.idempotencyKey);
      if (seen && seen.expiresAt > now) {
        this.counters.deduped++;
        return { id: seen.id, deduped: true };
      }
    }
    const job: Job = {
      id: randomUUID(),
      type,
      payload: payload as Record<string, unknown>,
      status: 'waiting',
      attempts: 0,
      maxAttempts: Math.max(1, opts.maxAttempts ?? this.defaultMaxAttempts),
      runAt: opts.runAt ?? now + Math.max(0, opts.delayMs ?? 0),
      createdAt: now,
      idempotencyKey: opts.idempotencyKey,
    };
    this.jobs.set(job.id, job);
    if (opts.idempotencyKey) {
      this.dedupe.set(opts.idempotencyKey, { id: job.id, expiresAt: now + this.dedupeTtlMs });
    }
    this.counters.enqueued++;
    return { id: job.id, deduped: false };
  }

  async claim(types: readonly JobType[]): Promise<Job | null> {
    const now = this.clock.now();
    let best: Job | null = null;
    for (const job of this.jobs.values()) {
      if (job.status !== 'waiting' || job.runAt > now || !types.includes(job.type)) continue;
      if (!best || job.runAt < best.runAt || (job.runAt === best.runAt && job.createdAt < best.createdAt)) {
        best = job;
      }
    }
    if (!best) return null;
    best.status = 'active';
    this.counters.claimed++;
    return structuredClone(best);
  }

  async complete(id: string): Promise<void> {
    const job = this.jobs.get(id);
    if (!job) return;
    job.status = 'completed';
    this.jobs.delete(id);
    this.counters.completed++;
  }

  async fail(id: string, error: unknown): Promise<'retried' | 'dead' | 'unknown'> {
    const job = this.jobs.get(id);
    if (!job) return 'unknown';
    job.attempts++;
    job.lastError = error instanceof Error ? error.message : String(error);
    this.counters.failed++;
    if (job.attempts >= job.maxAttempts) {
      job.status = 'dead';
      this.jobs.delete(id);
      this.dead.push(structuredClone(job));
      this.counters.deadLettered++;
      return 'dead';
    }
    job.status = 'waiting';
    job.runAt = this.clock.now() + backoffMs(job.attempts - 1, this.baseMs, this.capMs, this.random);
    this.counters.retried++;
    return 'retried';
  }

  async deadLetters(limit = 100): Promise<Job[]> {
    return structuredClone(this.dead.slice(-limit));
  }

  async stats(): Promise<QueueStats> {
    const now = this.clock.now();
    let waiting = 0, delayed = 0, active = 0;
    for (const job of this.jobs.values()) {
      if (job.status === 'active') active++;
      else if (job.runAt > now) delayed++;
      else waiting++;
    }
    return { waiting, delayed, active, dead: this.dead.length, counters: { ...this.counters } };
  }

  async health(): Promise<QueueHealth> {
    return { ok: true, backend: this.backend, detail: 'process-local; not durable' };
  }

  async close(): Promise<void> { /* nothing to release */ }
}

/* ------------------------------------------------------------------ */
/* Distributed lock                                                    */
/* ------------------------------------------------------------------ */

export interface LockHandle {
  key: string;
  token: string;
  release(): Promise<boolean>;
  extend(ttlMs: number): Promise<boolean>;
}

export interface DistributedLock {
  readonly backend: string;
  /** Returns null when the lock is held by someone else. */
  acquire(key: string, ttlMs: number): Promise<LockHandle | null>;
}

/** DEV/TEST ONLY: coordinates within one process. Use RedisLock in prod. */
export class InMemoryLock implements DistributedLock {
  readonly backend = 'in-memory (dev/test only)';
  private readonly held = new Map<string, { token: string; expiresAt: number }>();
  constructor(private readonly clock: QueueClock = systemClock) {}

  async acquire(key: string, ttlMs: number): Promise<LockHandle | null> {
    const now = this.clock.now();
    const cur = this.held.get(key);
    if (cur && cur.expiresAt > now) return null;
    const token = randomUUID();
    this.held.set(key, { token, expiresAt: now + ttlMs });
    const held = this.held;
    const clock = this.clock;
    return {
      key,
      token,
      async release() {
        const c = held.get(key);
        if (!c || c.token !== token) return false;
        held.delete(key);
        return true;
      },
      async extend(ms: number) {
        const c = held.get(key);
        if (!c || c.token !== token || c.expiresAt <= clock.now()) return false;
        c.expiresAt = clock.now() + ms;
        return true;
      },
    };
  }
}

/* ------------------------------------------------------------------ */
/* Rate limiter (fixed window)                                         */
/* ------------------------------------------------------------------ */

export interface RateLimitResult {
  allowed: boolean;
  limit: number;
  remaining: number;
  /** Epoch ms when the current window resets. */
  resetAt: number;
}

export interface RateLimiter {
  readonly backend: string;
  check(key: string, limit: number, windowMs: number): Promise<RateLimitResult>;
}

/** DEV/TEST ONLY fixed-window limiter. Use RedisRateLimiter in prod. */
export class InMemoryRateLimiter implements RateLimiter {
  readonly backend = 'in-memory (dev/test only)';
  private readonly windows = new Map<string, { count: number; resetAt: number }>();
  constructor(private readonly clock: QueueClock = systemClock) {}

  async check(key: string, limit: number, windowMs: number): Promise<RateLimitResult> {
    const now = this.clock.now();
    let w = this.windows.get(key);
    if (!w || w.resetAt <= now) {
      w = { count: 0, resetAt: now + windowMs };
      this.windows.set(key, w);
    }
    w.count++;
    return {
      allowed: w.count <= limit,
      limit,
      remaining: Math.max(0, limit - w.count),
      resetAt: w.resetAt,
    };
  }
}

/* ------------------------------------------------------------------ */
/* Pub/sub fan-out                                                     */
/* ------------------------------------------------------------------ */

export type PubSubHandler = (channel: string, message: string) => void | Promise<void>;

export interface PubSub {
  readonly backend: string;
  publish(channel: string, message: string): Promise<number>;
  subscribe(channel: string, handler: PubSubHandler): Promise<() => Promise<void>>;
  close(): Promise<void>;
}

/** DEV/TEST ONLY pub/sub. Use RedisPubSub in prod. */
export class InMemoryPubSub implements PubSub {
  readonly backend = 'in-memory (dev/test only)';
  private readonly subs = new Map<string, Set<PubSubHandler>>();
  /** Handler errors are isolated and counted here, never thrown to publisher. */
  handlerErrors = 0;

  async publish(channel: string, message: string): Promise<number> {
    const set = this.subs.get(channel);
    if (!set) return 0;
    let delivered = 0;
    for (const h of [...set]) {
      delivered++;
      try {
        await h(channel, message);
      } catch {
        this.handlerErrors++;
      }
    }
    return delivered;
  }

  async subscribe(channel: string, handler: PubSubHandler): Promise<() => Promise<void>> {
    let set = this.subs.get(channel);
    if (!set) { set = new Set(); this.subs.set(channel, set); }
    set.add(handler);
    return async () => { set.delete(handler); };
  }

  async close(): Promise<void> { this.subs.clear(); }
}
