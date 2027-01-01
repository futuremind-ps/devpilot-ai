# Performance report — DevPilot AI

Final Phase 9 snapshot, 2027-01-01. **Only measured numbers are reported
as measured; everything else is labelled "not measured".** k6/Artillery
scripts exist but were not run (tools absent here); no Lighthouse, no
Postgres-under-load profiling. Detail: `docs/phase9-infra.md`.

## Phase 9 load run (actual, local)

Tool: `scripts/load/node-load.mjs` (zero-dependency; k6 definitions in
`scripts/load/k6-api.js`, Artillery in `scripts/load/artillery.yml` for
hosts that have them). Closed-loop workers, keep-alive, loopback,
client+server on the same contended box (4 vCPU visible, 8 GB RAM,
~6–6.5 GB used by concurrent Phase 9 workers). API on **in-memory store**
(`store: in-memory-dev`), `RATE_LIMIT_DISABLED=1` (dev only — limiter not
measured), seeded 1 user + workspace + project + 50 tasks, 200-request
warmup, **2,000 requests per scenario, two full runs** (02:38–02:39 UTC).
`mixed` rotates 5 authenticated GETs (dashboard summary, task list,
project list, workspace list, `/auth/me`).

| Run | Scenario | Concurrency | Throughput | p50 | p95 | p99 | Max | Errors |
|---|---|---|---|---|---|---|---|---|
| 1 | health | 50 | 1,817 rps | 8.4ms | 83.4ms | 481.3ms | 598.7ms | 0/2000 |
| 1 | ready | 50 | 2,866 rps | 6.5ms | 69.9ms | 81.0ms | 104.9ms | 0/2000 |
| 1 | mixed | 50 | 2,036 rps | 9.7ms | 74.0ms | 80.7ms | 470.0ms | 0/2000 |
| 1 | health | 100 | 3,215 rps | 14.2ms | 81.5ms | 229.1ms | 231.0ms | 0/2000 |
| 1 | ready | 100 | 2,399 rps | 21.7ms | 88.0ms | 116.4ms | 118.4ms | 0/2000 |
| 1 | mixed | 100 | 1,178 rps | 69.0ms | 187.6ms | 991.5ms | 1,022.5ms | 0/2000 |
| 2 | health | 50 | 1,798 rps | 13.4ms | 81.4ms | 90.0ms | 103.4ms | 0/2000 |
| 2 | ready | 50 | 2,499 rps | 7.9ms | 72.9ms | 90.9ms | 163.0ms | 0/2000 |
| 2 | mixed | 50 | 1,966 rps | 11.3ms | 75.6ms | 116.3ms | 175.5ms | 0/2000 |
| 2 | health | 100 | 5,074 rps | 8.5ms | 62.6ms | 184.2ms | 389.7ms | 0/2000 |
| 2 | ready | 100 | 4,871 rps | 10.6ms | 48.4ms | 197.8ms | 199.1ms | 0/2000 |
| 2 | mixed | 100 | 2,820 rps | 12.0ms | 68.9ms | 675.2ms | 704.9ms | 0/2000 |

Honest reading:

- **0 errors in 24,000 measured requests**; no 429/5xx.
- Mixed p95 **69–188 ms** — inside the 300 ms engineering target even on
  this contended box — but run-to-run variance is large (mixed@100:
  1,178 → 2,820 rps) because other workers shared the CPU.
- These are **regression-smoke numbers, not production capacity**:
  in-memory store (no Postgres), loopback, no TLS/nginx, single process,
  rate limiter off.
- p99 spikes up to ~1 s on mixed@100 suggest GC/event-loop stalls under
  contention; re-measure on a quiet staging host with Postgres + k6
  before quoting any SLO.
- Integration smoke also passed locally (10/10 incl. tenant-isolation
  404s); RLS suite passed on real Postgres (correctness, not load).

## Earlier measurement (Phase 8, for continuity)

300 requests @ concurrency 20, in-memory, 1.5-CPU box: `/health` p95
49.8 ms (~962 rps), `/ready` p95 74.4 ms, dashboard p95 49.5 ms, task
list p95 52.3 ms, 0 errors. Superseded by the 24k run above.

Web: First Load JS ~154 kB marketing / 192 kB dashboard (Phase 8);
`/admin` 6.29 kB / 159 kB First Load (Phase 9 build). Nonce CSP makes
pages dynamic (`ƒ`); only robots/sitemap static — marketing TTFB/cache
behaviour under load **not measured**. Mobile Hermes bundles ~2.7 MB
per platform; cold-start/frame rates **not measured** (no device).

## Targets (engineering goals, not yet validated on staging)

| Metric | Target | Status |
|---|---|---|
| API p95 (CRUD, Postgres, staging) | < 300 ms | Not measured on Postgres under load (in-memory mixed p95 69–188 ms) |
| API p99 | < 800 ms | Not measured on Postgres (in-memory spikes to ~1 s under contention) |
| Error rate under load | < 0.1% | 0/24,000 in-memory local only |
| Web LCP (marketing, mid mobile) | < 2.5 s | Not measured (no Lighthouse) |
| Dashboard First Load JS | < 200 kB | 192 kB measured — close to budget |
| Concurrent workspaces / SSE connections | TBD by owner | Not measured; single-process SSE |

## Known performance risks (by inspection)

1. **Single process everything** — rate limiting, monitor scheduling,
   automation, SSE fan-out, email queue in-process; no Redis/BullMQ →
   no horizontal scaling, head-of-line blocking on slow jobs.
2. **RLS overhead unmeasured** — per-operation transaction + `set_config`
   round-trip in PrismaStore; measure on staging before/after
   `RLS_REQUIRE_CONTEXT=1`.
3. **App-layer cosine** over Json embeddings (hybrid search module also
   in-memory) — O(chunks)/query; pgvector draft unapplied.
4. **No cache layer**; dashboard/report aggregations hit Postgres every
   request; N+1 unknown at real data volumes.
5. **AI/scan endpoints** long-running synchronous requests; no queue.
6. **Pagination** max page sizes / cursor behaviour unaudited for large
   tenants; **chat SSE** connection count/memory unmeasured.
7. **Dynamic marketing pages** under nonce CSP lose static caching
   (`Cache-Control: private, no-store`); revisit with hash CSP/PPR only
   if marketing perf becomes a requirement.

## Still to measure (pre-launch gates)

- [ ] k6 CRUD mix vs **Postgres-backed staging** behind nginx/TLS:
      p50/p95/p99, rps, error rate; SSE many-subscriber scenario;
      AI/KB with mock-provider latency; 30–60 min soak + RSS.
- [ ] `EXPLAIN ANALYZE` dashboard/task-list/search/reports at seeded
      volume (e.g. 100 workspaces × 10k tasks); pool sizing; slow-query
      log; RLS overhead.
- [ ] Lighthouse mobile+desktop (landing/pricing/login/dashboard);
      bundle analysis; font subset audit.
- [ ] Mobile cold-start + list frame rate on real mid-range devices.

## Results log (append only real runs)

| Date | What | Command / tool | Environment | Result |
|---|---|---|---|---|
| 2027-01-01 | API smoke load | scripted, 300 req @ c=20 | dev box, in-memory | p95 49–74 ms, 0 errors (Phase 8) |
| 2027-01-01 | API load, 2 runs × 6 scenarios | `scripts/load/node-load.mjs`, 2,000 req/scenario, c=50/100 | loopback, in-memory, contended box, limiter off | **0/24,000 errors; mixed p95 69–188 ms** (table above) |
| _pending_ | k6 CRUD mix | `scripts/load/k6-api.js` | staging + Postgres + TLS | |
| _pending_ | Lighthouse | | staging URL | |
