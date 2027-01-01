/**
 * Phase 10 (W8) — background worker entrypoint.
 *
 * Contract (docs/phase10-infra.md): `node apps/api/dist/worker.js` runs
 * the job worker, binds no HTTP port, exits non-zero on fatal startup
 * errors, and shuts down gracefully on SIGTERM/SIGINT (stops claiming,
 * drains in-flight jobs, closes the queue + DB pool).
 *
 * Queue: Redis when REDIS_URL is set; labelled in-memory otherwise
 * (dev/test only). In production a missing REDIS_URL (or DATABASE_URL)
 * is a fatal startup error — a worker silently running on process memory
 * would lose every job on restart while looking healthy.
 *
 * Handlers: email, push, monitor-check, automation, report,
 * security-scan. ai-review / doc-indexing / repo-sync jobs are NOT
 * registered yet: they stay waiting (visible in queue stats) instead of
 * being fake-completed. Their producers do not exist yet either.
 */
import { DevPilotService } from './devpilot.service';
import { EmailService, createEmailJobHandler } from './email';
import { ExpoPushSender, createPushJobHandler } from './push-sender';
import { StructuredLogger } from './observability';
import { WorkerRunner, queueFromEnv } from './queues/worker';
import type { Job, Queue } from './queues';
import { runWithSystemContext } from './prisma-store';

const logger = new StructuredLogger({ bindings: { service: 'devpilot-worker' } });

/** Production queue or an explicit fatal error; dev/test in-memory. */
export function resolveWorkerQueue(env: Record<string, string | undefined> = process.env): Queue {
  if (env.NODE_ENV === 'production' && !env.REDIS_URL) {
    throw new Error(
      'REDIS_URL is required in production for the worker (in-memory queue is dev/test only)');
  }
  const queue = queueFromEnv(env);
  if (queue.backend.startsWith('in-memory')) {
    logger.warn('worker_queue_in_memory', {
      detail: 'REDIS_URL not set: using the dev/test in-memory queue; jobs are lost on restart',
    });
  }
  return queue;
}

function payloadString(job: Job, field: string): string {
  const value = (job.payload as Record<string, unknown>)[field];
  if (typeof value !== 'string' || !value) {
    throw new Error(`${job.type} job payload is missing { ${field} }`);
  }
  return value;
}

export interface WorkerDeps {
  svc: DevPilotService;
  email?: EmailService;
  pushSender?: ExpoPushSender;
}

/** Register every handler on a runner. Exported for tests (in-memory
 *  queue + fake providers) — importing this module never starts a worker. */
export function buildWorker(queue: Queue, deps: WorkerDeps): WorkerRunner {
  const { svc } = deps;
  const email = deps.email ?? EmailService.fromEnv(process.env);
  const pushSender = deps.pushSender ?? ExpoPushSender.fromEnv(process.env);
  const runner = new WorkerRunner(queue, {
    concurrency: Math.max(1, Number(process.env.WORKER_CONCURRENCY ?? 4) || 4),
    onError: (job, error, outcome) => logger.error('worker_job_failed', {
      jobId: job.id, type: job.type, outcome,
      error: error instanceof Error ? error.message : String(error),
    }),
  });

  runner.register('email', createEmailJobHandler(email.provider));
  runner.register('push', createPushJobHandler(pushSender, {
    resolveTokens: async (userId) => {
      const devices = await runWithSystemContext(() => svc.store.listPushDevices(userId));
      return devices.map((d) => d.token);
    },
    // The store's device delete is owner-scoped and no by-token delete
    // exists, so the worker logs dead tokens instead of claiming pruning;
    // rows are pruned on the API test-send path / next registration.
    pruneDeadTokens: async (tokens) => {
      logger.warn('worker_push_dead_tokens', { count: tokens.length });
    },
  }));
  runner.register('monitor-check', async (job) => {
    await svc.security.runCheck(payloadString(job, 'monitorId'));
  });
  runner.register('automation', async (job) => {
    const workspaceId = payloadString(job, 'workspaceId');
    const triggerType = payloadString(job, 'triggerType');
    const payload = (job.payload as Record<string, unknown>).payload;
    const depth = (job.payload as Record<string, unknown>).depth;
    await svc.collab.runAutomations(
      workspaceId, triggerType,
      payload && typeof payload === 'object' ? payload as Record<string, unknown> : {},
      typeof depth === 'number' ? depth : 0,
    );
  });
  runner.register('report', async (job) => {
    const workspaceId = payloadString(job, 'workspaceId');
    const userId = payloadString(job, 'userId');
    const user = await runWithSystemContext(() => svc.store.findUserById(userId));
    if (!user) throw new Error(`report job: user ${userId} not found`);
    // Real computation (same summary the reports API serves); the result
    // is logged as counts only — persisting/delivering report artifacts
    // is a follow-up, not claimed here.
    const summary = await svc.business.reportSummary(user!, workspaceId, {});
    logger.info('worker_report_generated', {
      workspaceId, userId,
      keys: Object.keys(summary as Record<string, unknown>),
    });
  });
  runner.register('security-scan', async (job) => {
    const workspaceId = payloadString(job, 'workspaceId');
    const userId = payloadString(job, 'userId');
    const user = await runWithSystemContext(() => svc.store.findUserById(userId));
    if (!user) throw new Error(`security-scan job: user ${userId} not found`);
    const result = await svc.security.runExternalScan(user!, workspaceId, job.payload);
    if (result.status !== 'completed') {
      // Unavailable/failed scanners complete the job with an explicit log
      // (retrying cannot install a binary); the scan row is not faked.
      logger.warn('worker_security_scan_not_completed', {
        workspaceId, tool: result.tool, status: result.status, detail: result.detail,
      });
    }
  });
  return runner;
}

async function main(): Promise<void> {
  if (process.env.NODE_ENV === 'production' && !process.env.DATABASE_URL) {
    throw new Error('DATABASE_URL is required in production for the worker (in-memory store is dev/test only)');
  }
  const queue = resolveWorkerQueue(process.env);
  const svc = new DevPilotService();
  const runner = buildWorker(queue, { svc });
  runner.start();
  logger.info('worker_started', {
    backend: queue.backend, types: runner.health().types, store: svc.store.kind,
  });

  let shuttingDown = false;
  const shutdown = (signal: string) => {
    if (shuttingDown) process.exit(1);
    shuttingDown = true;
    logger.info('worker_shutdown_started', { signal });
    const force = setTimeout(() => {
      logger.error('worker_shutdown_timeout', {});
      process.exit(1);
    }, 35_000);
    force.unref();
    void (async () => {
      try {
        const drained = await runner.stop();
        await queue.close();
        await svc.shutdown();
        logger.info('worker_shutdown_complete', { signal, drained });
        process.exit(drained ? 0 : 1);
      } catch (err) {
        logger.error('worker_shutdown_failed', {
          error: err instanceof Error ? err.message : String(err),
        });
        process.exit(1);
      }
    })();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

if (require.main === module) {
  main().catch((err) => {
    logger.error('worker_startup_failed', {
      error: err instanceof Error ? err.message : String(err),
    });
    process.exit(1);
  });
}
