# Phase 10 (W2) — Platform modules: queues, storage, observability, setup CLI

New files only (Wave 1). Nothing here is wired into the API yet — the
controller split (W1) lands first, then Wave 2 connects these modules.
No new npm dependencies were added (bullmq/ioredis/AWS SDK are **not**
installed; see honesty notes below).

## Files

| Path | Contents |
| --- | --- |
| `apps/api/src/queues/index.ts` | `Queue` interface, job types, `InMemoryQueue` (dev/test), `DistributedLock`/`RateLimiter`/`PubSub` interfaces + in-memory implementations, backoff |
| `apps/api/src/queues/redis.ts` | Minimal RESP2 client (`RespClient`, `node:net`/`node:tls`), `RedisQueue`, `RedisLock`, `RedisRateLimiter`, `RedisPubSub` |
| `apps/api/src/queues/worker.ts` | `WorkerRunner` (concurrency, graceful shutdown, health), `queueFromEnv` |
| `apps/api/src/storage/index.ts` | `StorageProvider` interface, `LocalFsStorage` (dev), tenant keys/traversal/MIME/size validation, `QuotaChecker`, `MalwareScanner` hooks, `StorageService` |
| `apps/api/src/storage/s3.ts` | SigV4 signing + presigned URLs (`node:crypto`), `S3Storage` (AWS S3 / MinIO / R2, same code), `s3FromEnv` |
| `apps/api/src/observability/index.ts` | `MetricsRegistry` (Prometheus text), metrics handler with optional token, `StructuredLogger` with secret redaction, correlation-id context, health aggregation |
| `apps/api/src/observability/adapters.ts` | Env-gated `SentryAdapter` + `OtelAdapter` (OTLP/HTTP) via `fetch` |
| `scripts/setup.mjs` | Setup CLI (`--check`, `--json`, `--write-env`, `--interactive`) |
| `apps/api/test/phase10-platform.test.mjs` | 22 unit tests (see verification) |

## Queues

Job types: `email`, `push`, `ai-review`, `doc-indexing`, `repo-sync`,
`security-scan`, `monitor-check`, `automation`, `report`.

```ts
const queue = queueFromEnv(process.env); // REDIS_URL -> RedisQueue, else in-memory (dev/test)
await queue.enqueue('email', { to, subject }, { idempotencyKey: `email:${id}` });
await queue.enqueue('monitor-check', { monitorId }, { delayMs: 60_000 }); // or runAt

const worker = new WorkerRunner(queue, { concurrency: 4 });
worker.register('email', async (job) => { /* send */ });
worker.start();
// on SIGTERM: await worker.stop(); // stops claiming, drains in-flight
```

Semantics: idempotency-key dedupe (24h default), delayed/scheduled jobs,
exponential backoff with full jitter on failure, dead-letter queue after
`maxAttempts` (default 5), per-backend metrics counters in `stats()`.

Redis key layout (prefix `dp:`): `dp:q:<type>` ZSET (score = runAt),
`dp:job:<id>` JSON, `dp:dedupe:<key>` (SET NX PX), `dp:dlq` LIST.
Claim = `ZRANGEBYSCORE … LIMIT 1` + `ZREM`; the ZREM result is the atomic
ownership test, so concurrent workers cannot double-claim.

**Honesty notes**

- This is **not BullMQ**. BullMQ/ioredis are not installed and this wave
  could not add packages. The interface is BullMQ-shaped so a BullMQ
  adapter can replace `RedisQueue` later without touching call sites.
- `RedisQueue.stats().active` reports `0`: active jobs are not tracked in
  Redis yet; a stalled-job reaper (visibility timeout) is a Wave-2 item.
- `RedisLock` release/extend is compare-then-act without Lua; the token
  check prevents releasing another owner's lock except in a narrow
  expiry race. Wave-2 hardening: EVAL compare-and-delete.
- In-memory implementations are labelled `in-memory (dev/test only)` in
  their `backend` string and must never be presented as production.

## Storage

```ts
const provider = s3FromEnv(process.env) ?? new LocalFsStorage(process.env.STORAGE_LOCAL_DIR ?? '.devpilot-storage');
const storage = new StorageService(provider, {
  quota: new InMemoryQuota(1 << 30),          // prod: DB-backed QuotaChecker
  scanner: process.env.MALWARE_SCANNER_URL
    ? new HttpMalwareScanner(process.env.MALWARE_SCANNER_URL)
    : new UnavailableMalwareScanner(),        // explicit unavailable, never fake "clean"
  requireScan: process.env.NODE_ENV === 'production',
});
const obj = await storage.put(workspaceId, 'docs/report.pdf', buf, { contentType: 'application/pdf' });
// obj.key === 'tenants/<workspaceId>/docs/report.pdf'; obj.scan is the verdict
const url = await storage.presign(workspaceId, obj.key, 'get', 300); // null on local FS
```

Rules enforced for every provider: tenant-prefixed keys, path-traversal
rejection (`..`, absolute, backslash, NUL, empty segments), cross-tenant
key rejection on get/head/delete/list/presign, 25 MiB default size limit,
MIME allowlist. S3 uses path-style addressing when `S3_ENDPOINT` is set
(MinIO), virtual-host style for AWS otherwise; presigned URLs are SigV4
query auth with `UNSIGNED-PAYLOAD`, expiry clamped to 1s–7d.

## Observability

```ts
const metrics = new MetricsRegistry();
const handler = createMetricsHandler(metrics, {
  token: process.env.METRICS_TOKEN,           // unset = open; restrict by network or set token
  collect: async () => { /* refresh queue-depth gauges */ },
});
// Wave 2: GET /metrics -> const r = await handler(req.headers); res.status(r.status)...

const logger = new StructuredLogger({ bindings: { service: 'devpilot-api' } });
withCorrelationId(sanitizeCorrelationId(req.headers['x-correlation-id']), () => {
  logger.info('request', { method, path, authorization }); // authorization redacted
});

const sentry = SentryAdapter.fromEnv(process.env); // disabled + reason without SENTRY_DSN
await sentry.captureException(err, { workspaceId }); // {delivered:false, reason} when disabled
const otel = OtelAdapter.fromEnv(process.env);       // disabled without OTEL_EXPORTER_OTLP_ENDPOINT
```

Logger redacts by key name (`password|secret|token|authorization|api_key|cookie|…`),
`Bearer …` values, and credentials embedded in URLs, recursively and
cycle-safely. Sentry envelopes and OTLP traces are sent with `fetch`
(no SDK); context is redacted before sending.

## Setup CLI

```bash
node scripts/setup.mjs --check          # human table (default action)
node scripts/setup.mjs --check --json   # machine-readable
node scripts/setup.mjs --write-env      # write placeholder .env (refuses overwrite; --force to replace)
node scripts/setup.mjs --interactive    # prompt before writing .env
```

Reports Database, Redis, Storage, Email, AI, Stripe, GitHub, OAuth,
Push, Sentry, OpenTelemetry, Malware scanner as
`Not Configured / Configured / Verified / Failed / Disabled`.
`Verified` = live probe succeeded (Postgres TCP reachability — credentials
**not** tested; Redis PING; local storage dir writable). Partial config
(e.g. Stripe secret without webhook secret) is `Failed`. Exit code 1 when
any row is `Failed`. Secret values are never printed, only variable names.
Note: the env-file flag is `--env-path` because Node itself intercepts
`--env-file`.

## Environment variables

| Variable | Used by |
| --- | --- |
| `REDIS_URL` | queues/locks/rate-limit/pub-sub (`redis://`, `rediss://`) |
| `S3_BUCKET`, `S3_ACCESS_KEY`, `S3_SECRET_KEY`, `S3_REGION`, `S3_ENDPOINT` | object storage |
| `STORAGE_LOCAL_DIR` | local FS fallback (development) |
| `MALWARE_SCANNER_URL` | HTTP malware scanner hook |
| `SENTRY_DSN`, `SENTRY_ENVIRONMENT`, `SENTRY_RELEASE` | Sentry adapter |
| `OTEL_EXPORTER_OTLP_ENDPOINT`, `OTEL_SERVICE_NAME`, `OTEL_EXPORTER_OTLP_HEADERS` | OTel adapter |
| `METRICS_TOKEN` | optional `/metrics` bearer token |

## Wave-2 wiring checklist

1. Nest providers: `queueFromEnv`, `WorkerRunner` with handlers for the 9
   job types (email/push senders, AI review, doc indexing, repo sync,
   security scan, monitor checks, automation, reports); SIGTERM →
   `worker.stop()` + `queue.close()`.
2. Replace direct email/push/indexing calls with `queue.enqueue(...)`
   using idempotency keys; keep explicit 503 when `REDIS_URL` is missing
   in production instead of silently using the in-memory queue.
3. File upload/download endpoints on `StorageService` (DB-backed quota
   checker + file-metadata table from W5); presigned direct upload where
   the provider supports it.
4. `GET /metrics` (token/network-restricted), correlation-id middleware,
   structured logger replacing ad-hoc logging, Sentry capture in the
   exception filter, queue-depth gauges via the handler `collect` hook.
5. Stalled-job reaper + Lua lock release; decide BullMQ adoption (needs
   package approval) vs keeping the RESP adapter.

## Verification (this wave)

- `node --test apps/api/test/phase10-platform.test.mjs` — **22/22 pass**:
  queue dedupe/delay/backoff/DLQ, worker drain, lock/rate-limit/pub-sub,
  RESP parser, Redis queue/lock/limiter/pub-sub against an in-process
  **fake RESP server** (protocol-level), tenant-key/traversal/MIME/quota/
  scan rules, local-FS round-trip, SigV4 canonical-request hash matching
  the **AWS documentation worked example**
  (`f536975d…e1a59`), S3 put/get/list/presign via mock fetch, Prometheus
  rendering + token gate, logger redaction + correlation id,
  Sentry/OTel disabled + mock-fetch delivery, setup CLI statuses /
  no-secret-leakage / overwrite refusal.
- `tsc -p apps/api/tsconfig.json --noEmit` — clean (whole API).

**Not yet verified (needs CI/staging, W4):** real Redis (incl. pub/sub
reconnect), real MinIO/S3/R2 bucket operations and presigned-URL
acceptance, real Sentry/OTel collector delivery, multi-process worker
contention. Mock/fake evidence must not be counted as live integration.
