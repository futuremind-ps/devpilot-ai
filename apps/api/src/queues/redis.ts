/**
 * Phase 10 (W2) — Minimal Redis RESP client (node:net, zero dependencies)
 * plus Redis-backed Queue / DistributedLock / RateLimiter / PubSub.
 *
 * Why hand-rolled: bullmq/ioredis are NOT installed in this repo and this
 * wave may not add packages. This client speaks real RESP2 to a real Redis
 * (or Valkey/Dragonfly/KeyDB). It is intentionally small: one socket,
 * FIFO reply matching, no cluster/sentinel/TLS-client-cert support.
 * `rediss://` TLS is supported via node:tls.
 *
 * Verification status: unit-tested against an in-process fake RESP server
 * (protocol-level). NOT yet verified against a real Redis — that is a CI
 * job (W4) / staging step. Do not claim otherwise.
 */
import { connect as netConnect, type Socket } from 'node:net';
import { connect as tlsConnect } from 'node:tls';
import { randomUUID } from 'node:crypto';
import {
  backoffMs, isJobType,
  type DistributedLock, type EnqueueOptions, type EnqueueResult, type Job,
  type JobType, type LockHandle, type PubSub, type PubSubHandler, type Queue,
  type QueueCounters, type QueueHealth, type QueueStats, type RateLimiter,
  type RateLimitResult,
} from './index';

export type RespValue = string | number | null | RespValue[];

export class RedisError extends Error {}

/** Encode a command as a RESP array of bulk strings. */
export function encodeCommand(args: readonly (string | number)[]): Buffer {
  const parts: string[] = [`*${args.length}\r\n`];
  for (const a of args) {
    const s = String(a);
    parts.push(`$${Buffer.byteLength(s)}\r\n${s}\r\n`);
  }
  return Buffer.from(parts.join(''), 'utf8');
}

/** Incremental RESP2 reply parser. Feed chunks; collect complete replies. */
export class RespParser {
  private buf = Buffer.alloc(0);

  push(chunk: Buffer): RespValue[] {
    this.buf = Buffer.concat([this.buf, chunk]);
    const out: RespValue[] = [];
    for (;;) {
      const parsed = this.tryParse(0);
      if (!parsed) break;
      out.push(parsed.value);
      this.buf = this.buf.subarray(parsed.next);
    }
    return out;
  }

  private line(from: number): { text: string; next: number } | null {
    const idx = this.buf.indexOf('\r\n', from);
    if (idx === -1) return null;
    return { text: this.buf.toString('utf8', from, idx), next: idx + 2 };
  }

  private tryParse(from: number): { value: RespValue; next: number } | null {
    if (from >= this.buf.length) return null;
    const kind = String.fromCharCode(this.buf[from]);
    if (kind === '+' || kind === '-' || kind === ':') {
      const l = this.line(from + 1);
      if (!l) return null;
      if (kind === '-') return { value: new RedisError(l.text) as unknown as RespValue, next: l.next };
      return { value: kind === ':' ? Number(l.text) : l.text, next: l.next };
    }
    if (kind === '$') {
      const l = this.line(from + 1);
      if (!l) return null;
      const len = Number(l.text);
      if (len === -1) return { value: null, next: l.next };
      if (this.buf.length < l.next + len + 2) return null;
      return { value: this.buf.toString('utf8', l.next, l.next + len), next: l.next + len + 2 };
    }
    if (kind === '*') {
      const l = this.line(from + 1);
      if (!l) return null;
      const count = Number(l.text);
      if (count === -1) return { value: null, next: l.next };
      const items: RespValue[] = [];
      let pos = l.next;
      for (let i = 0; i < count; i++) {
        const item = this.tryParse(pos);
        if (!item) return null;
        items.push(item.value);
        pos = item.next;
      }
      return { value: items, next: pos };
    }
    throw new RedisError(`protocol error: unexpected reply type '${kind}'`);
  }
}

export interface RedisConnectionOptions {
  host: string;
  port: number;
  username?: string;
  password?: string;
  db?: number;
  tls?: boolean;
  connectTimeoutMs?: number;
  commandTimeoutMs?: number;
}

export function parseRedisUrl(raw: string): RedisConnectionOptions {
  const u = new URL(raw);
  if (u.protocol !== 'redis:' && u.protocol !== 'rediss:') {
    throw new RedisError(`unsupported Redis URL protocol: ${u.protocol}`);
  }
  const db = u.pathname.length > 1 ? Number(u.pathname.slice(1)) : undefined;
  return {
    host: u.hostname || '127.0.0.1',
    port: u.port ? Number(u.port) : 6379,
    username: u.username ? decodeURIComponent(u.username) : undefined,
    password: u.password ? decodeURIComponent(u.password) : undefined,
    db: db !== undefined && Number.isInteger(db) ? db : undefined,
    tls: u.protocol === 'rediss:',
  };
}

/** Single-socket RESP client with FIFO reply matching. */
export class RespClient {
  private socket: Socket | null = null;
  private parser = new RespParser();
  private pending: Array<{
    resolve: (v: RespValue) => void;
    reject: (e: Error) => void;
    timer: NodeJS.Timeout;
  }> = [];
  private connecting: Promise<void> | null = null;
  private closed = false;
  /** Unsolicited messages (pub/sub) when in subscribe mode. */
  onPush: ((v: RespValue) => void) | null = null;

  constructor(private readonly opts: RedisConnectionOptions) {}

  private async ensureConnected(): Promise<void> {
    if (this.socket && !this.socket.destroyed) return;
    if (this.connecting) return this.connecting;
    this.connecting = (async () => {
      const timeout = this.opts.connectTimeoutMs ?? 5_000;
      const socket = await new Promise<Socket>((resolve, reject) => {
        const s = this.opts.tls
          ? tlsConnect({ host: this.opts.host, port: this.opts.port, servername: this.opts.host })
          : netConnect({ host: this.opts.host, port: this.opts.port });
        const timer = setTimeout(() => { s.destroy(); reject(new RedisError('redis connect timeout')); }, timeout);
        s.once('error', (e) => { clearTimeout(timer); reject(e); });
        s.once(this.opts.tls ? 'secureConnect' : 'connect', () => { clearTimeout(timer); resolve(s); });
      });
      this.socket = socket;
      this.parser = new RespParser();
      socket.on('data', (chunk: Buffer) => {
        let replies: RespValue[];
        try {
          replies = this.parser.push(chunk);
        } catch (e) {
          this.failAll(e instanceof Error ? e : new RedisError(String(e)));
          socket.destroy();
          return;
        }
        for (const reply of replies) {
          const waiter = this.pending.shift();
          if (waiter) {
            clearTimeout(waiter.timer);
            if (reply instanceof RedisError) waiter.reject(reply);
            else waiter.resolve(reply);
          } else if (this.onPush) {
            this.onPush(reply);
          }
        }
      });
      socket.on('error', (e) => this.failAll(e));
      socket.on('close', () => {
        if (this.socket === socket) this.socket = null;
        this.failAll(new RedisError('redis connection closed'));
      });
      if (this.opts.password) {
        const args = this.opts.username
          ? ['AUTH', this.opts.username, this.opts.password]
          : ['AUTH', this.opts.password];
        await this.rawCommand(args);
      }
      if (this.opts.db) await this.rawCommand(['SELECT', this.opts.db]);
    })();
    try {
      await this.connecting;
    } finally {
      this.connecting = null;
    }
  }

  private failAll(e: Error): void {
    const pending = this.pending;
    this.pending = [];
    for (const p of pending) { clearTimeout(p.timer); p.reject(e); }
  }

  private rawCommand(args: readonly (string | number)[]): Promise<RespValue> {
    const socket = this.socket;
    if (!socket) return Promise.reject(new RedisError('redis not connected'));
    return new Promise<RespValue>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new RedisError(`redis command timeout: ${args[0]}`));
      }, this.opts.commandTimeoutMs ?? 10_000);
      this.pending.push({ resolve, reject, timer });
      socket.write(encodeCommand(args));
    });
  }

  async command(...args: (string | number)[]): Promise<RespValue> {
    if (this.closed) throw new RedisError('redis client closed');
    await this.ensureConnected();
    return this.rawCommand(args);
  }

  async close(): Promise<void> {
    this.closed = true;
    this.failAll(new RedisError('redis client closed'));
    this.socket?.destroy();
    this.socket = null;
  }
}

export function redisClientFromEnv(env: Record<string, string | undefined>): RespClient | null {
  const url = env.REDIS_URL;
  if (!url) return null;
  return new RespClient(parseRedisUrl(url));
}

/* ------------------------------------------------------------------ */
/* Redis-backed queue                                                  */
/* Keys (prefix `dp:`):                                                */
/*   dp:q:<type>   ZSET  member=jobId score=runAt                      */
/*   dp:job:<id>   STRING JSON job                                     */
/*   dp:dedupe:<key> STRING jobId (SET NX PX)                          */
/*   dp:dlq        LIST  JSON dead jobs                                */
/* Claim: ZRANGEBYSCORE due LIMIT 1 then ZREM — the ZREM result is the */
/* atomic ownership test, so concurrent workers cannot double-claim.   */
/* ------------------------------------------------------------------ */

export interface RedisQueueOptions {
  prefix?: string;
  backoffBaseMs?: number;
  backoffCapMs?: number;
  defaultMaxAttempts?: number;
  dedupeTtlMs?: number;
  random?: () => number;
}

export class RedisQueue implements Queue {
  readonly backend = 'redis (RESP)';
  private readonly p: string;
  private readonly counters: QueueCounters = {
    enqueued: 0, deduped: 0, claimed: 0, completed: 0,
    failed: 0, retried: 0, deadLettered: 0,
  };

  constructor(
    private readonly client: RespClient,
    private readonly opts: RedisQueueOptions = {},
  ) {
    this.p = opts.prefix ?? 'dp:';
  }

  private queueKey(type: JobType): string { return `${this.p}q:${type}`; }
  private jobKey(id: string): string { return `${this.p}job:${id}`; }

  async enqueue<P extends Record<string, unknown>>(
    type: JobType,
    payload: P,
    opts: EnqueueOptions = {},
  ): Promise<EnqueueResult> {
    if (!isJobType(type)) throw new Error(`unknown job type: ${type}`);
    const now = Date.now();
    const job: Job = {
      id: randomUUID(),
      type,
      payload: payload as Record<string, unknown>,
      status: 'waiting',
      attempts: 0,
      maxAttempts: Math.max(1, opts.maxAttempts ?? this.opts.defaultMaxAttempts ?? 5),
      runAt: opts.runAt ?? now + Math.max(0, opts.delayMs ?? 0),
      createdAt: now,
      idempotencyKey: opts.idempotencyKey,
    };
    if (opts.idempotencyKey) {
      const ttl = this.opts.dedupeTtlMs ?? 24 * 3600_000;
      const set = await this.client.command(
        'SET', `${this.p}dedupe:${opts.idempotencyKey}`, job.id, 'NX', 'PX', ttl,
      );
      if (set === null) {
        const existing = await this.client.command('GET', `${this.p}dedupe:${opts.idempotencyKey}`);
        this.counters.deduped++;
        return { id: typeof existing === 'string' ? existing : job.id, deduped: true };
      }
    }
    await this.client.command('SET', this.jobKey(job.id), JSON.stringify(job));
    await this.client.command('ZADD', this.queueKey(type), job.runAt, job.id);
    this.counters.enqueued++;
    return { id: job.id, deduped: false };
  }

  async claim(types: readonly JobType[]): Promise<Job | null> {
    const now = Date.now();
    for (const type of types) {
      const due = await this.client.command(
        'ZRANGEBYSCORE', this.queueKey(type), '-inf', now, 'LIMIT', 0, 1,
      );
      if (!Array.isArray(due) || due.length === 0 || typeof due[0] !== 'string') continue;
      const id = due[0];
      const removed = await this.client.command('ZREM', this.queueKey(type), id);
      if (removed !== 1) continue; // another worker won the race
      const raw = await this.client.command('GET', this.jobKey(id));
      if (typeof raw !== 'string') continue; // job vanished; skip
      const job = JSON.parse(raw) as Job;
      job.status = 'active';
      await this.client.command('SET', this.jobKey(id), JSON.stringify(job));
      this.counters.claimed++;
      return job;
    }
    return null;
  }

  async complete(id: string): Promise<void> {
    await this.client.command('DEL', this.jobKey(id));
    this.counters.completed++;
  }

  async fail(id: string, error: unknown): Promise<'retried' | 'dead' | 'unknown'> {
    const raw = await this.client.command('GET', this.jobKey(id));
    if (typeof raw !== 'string') return 'unknown';
    const job = JSON.parse(raw) as Job;
    job.attempts++;
    job.lastError = error instanceof Error ? error.message : String(error);
    this.counters.failed++;
    if (job.attempts >= job.maxAttempts) {
      job.status = 'dead';
      await this.client.command('LPUSH', `${this.p}dlq`, JSON.stringify(job));
      await this.client.command('DEL', this.jobKey(id));
      this.counters.deadLettered++;
      return 'dead';
    }
    job.status = 'waiting';
    job.runAt = Date.now() + backoffMs(
      job.attempts - 1,
      this.opts.backoffBaseMs ?? 1_000,
      this.opts.backoffCapMs ?? 60_000,
      this.opts.random ?? Math.random,
    );
    await this.client.command('SET', this.jobKey(id), JSON.stringify(job));
    await this.client.command('ZADD', this.queueKey(job.type), job.runAt, job.id);
    this.counters.retried++;
    return 'retried';
  }

  async deadLetters(limit = 100): Promise<Job[]> {
    const rows = await this.client.command('LRANGE', `${this.p}dlq`, 0, Math.max(0, limit - 1));
    if (!Array.isArray(rows)) return [];
    return rows
      .filter((r): r is string => typeof r === 'string')
      .map((r) => JSON.parse(r) as Job)
      .reverse();
  }

  async stats(): Promise<QueueStats> {
    const now = Date.now();
    let waiting = 0, delayed = 0;
    for (const type of ['email', 'push', 'ai-review', 'doc-indexing', 'repo-sync',
      'security-scan', 'monitor-check', 'automation', 'report'] as JobType[]) {
      const due = await this.client.command('ZCOUNT', this.queueKey(type), '-inf', now);
      const total = await this.client.command('ZCARD', this.queueKey(type));
      if (typeof due === 'number') waiting += due;
      if (typeof total === 'number' && typeof due === 'number') delayed += Math.max(0, total - due);
    }
    const dead = await this.client.command('LLEN', `${this.p}dlq`);
    return {
      waiting, delayed,
      // Active jobs are tracked per-process (claimed counter), not in Redis;
      // a stalled-job reaper is a Wave-2 item. Reported honestly as local.
      active: 0,
      dead: typeof dead === 'number' ? dead : 0,
      counters: { ...this.counters },
    };
  }

  async health(): Promise<QueueHealth> {
    try {
      const pong = await this.client.command('PING');
      return { ok: pong === 'PONG', backend: this.backend };
    } catch (e) {
      return { ok: false, backend: this.backend, detail: e instanceof Error ? e.message : String(e) };
    }
  }

  async close(): Promise<void> { await this.client.close(); }
}

/* ------------------------------------------------------------------ */

export class RedisLock implements DistributedLock {
  readonly backend = 'redis (RESP)';
  constructor(private readonly client: RespClient, private readonly prefix = 'dp:lock:') {}

  async acquire(key: string, ttlMs: number): Promise<LockHandle | null> {
    const token = randomUUID();
    const res = await this.client.command('SET', this.prefix + key, token, 'NX', 'PX', ttlMs);
    if (res === null) return null;
    const client = this.client;
    const fullKey = this.prefix + key;
    return {
      key,
      token,
      // NOTE: compare-then-act without Lua; the token check makes releasing
      // someone else's lock practically impossible, but a lock expiring
      // between GET and DEL could delete a successor's lock in a narrow
      // race. Wave-2 hardening: EVAL compare-and-delete script.
      async release() {
        const cur = await client.command('GET', fullKey);
        if (cur !== token) return false;
        return (await client.command('DEL', fullKey)) === 1;
      },
      async extend(ms: number) {
        const cur = await client.command('GET', fullKey);
        if (cur !== token) return false;
        return (await client.command('PEXPIRE', fullKey, ms)) === 1;
      },
    };
  }
}

export class RedisRateLimiter implements RateLimiter {
  readonly backend = 'redis (RESP)';
  constructor(private readonly client: RespClient, private readonly prefix = 'dp:rl:') {}

  async check(key: string, limit: number, windowMs: number): Promise<RateLimitResult> {
    const full = this.prefix + key;
    const count = await this.client.command('INCR', full);
    const n = typeof count === 'number' ? count : 0;
    if (n === 1) await this.client.command('PEXPIRE', full, windowMs);
    const ttl = await this.client.command('PTTL', full);
    const resetAt = Date.now() + (typeof ttl === 'number' && ttl > 0 ? ttl : windowMs);
    return { allowed: n <= limit, limit, remaining: Math.max(0, limit - n), resetAt };
  }
}

export class RedisPubSub implements PubSub {
  readonly backend = 'redis (RESP)';
  private readonly handlers = new Map<string, Set<PubSubHandler>>();
  private subClient: RespClient | null = null;
  handlerErrors = 0;

  constructor(
    private readonly pubClient: RespClient,
    private readonly subOptions: RedisConnectionOptions,
  ) {}

  async publish(channel: string, message: string): Promise<number> {
    const n = await this.pubClient.command('PUBLISH', channel, message);
    return typeof n === 'number' ? n : 0;
  }

  async subscribe(channel: string, handler: PubSubHandler): Promise<() => Promise<void>> {
    let set = this.handlers.get(channel);
    if (!set) { set = new Set(); this.handlers.set(channel, set); }
    const firstForChannel = set.size === 0;
    set.add(handler);
    if (!this.subClient) {
      this.subClient = new RespClient(this.subOptions);
      this.subClient.onPush = (v) => { void this.dispatch(v); };
    }
    if (firstForChannel) {
      // SUBSCRIBE reply arrives as a push-style array; consume via onPush.
      // We still send it through command() so connection/auth happen first;
      // the subscribe confirmation is matched as the command reply.
      await this.subClient.command('SUBSCRIBE', channel);
    }
    return async () => {
      set.delete(handler);
      if (set.size === 0 && this.subClient) {
        await this.subClient.command('UNSUBSCRIBE', channel).catch(() => undefined);
      }
    };
  }

  private async dispatch(v: RespValue): Promise<void> {
    if (!Array.isArray(v) || v[0] !== 'message') return;
    const channel = v[1];
    const message = v[2];
    if (typeof channel !== 'string' || typeof message !== 'string') return;
    const set = this.handlers.get(channel);
    if (!set) return;
    for (const h of [...set]) {
      try { await h(channel, message); } catch { this.handlerErrors++; }
    }
  }

  async close(): Promise<void> {
    await this.subClient?.close();
    this.subClient = null;
    this.handlers.clear();
  }
}
