import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import type { INestApplication } from '@nestjs/common';
import { AppModule } from './app.module';
import { DevPilotService } from './devpilot.service';
import { assertValidEnv, loadConfig } from './env';
import { ApiExceptionFilter } from './error-filter';
import { createHardeningMiddleware, errorMetrics, logJson, type HttpRequest, type HttpResponse } from './hardening';
import { runWithRequestContext } from './prisma-store';
import {
  MetricsRegistry, StructuredLogger, createMetricsHandler,
  sanitizeCorrelationId, withCorrelationId,
} from './observability';
import { OtelAdapter, SentryAdapter } from './observability/adapters';

/**
 * App factory shared by main.ts and the HTTP test suites.
 *
 * Phase 8 hardening, in registration order:
 *  1. env validation (fail fast in production; see env.ts)
 *  2. CORS from CORS_ORIGINS with credentials ("*" rejected in production,
 *     reflected in dev only)
 *  3. hardening middleware: request id, security headers, structured access
 *     log, maintenance gate, per-IP rate limiting, path-aware body limits
 *     (Nest's own body parser is disabled so limits can vary by route;
 *     rawBody is still captured for webhook signatures)
 *  4. unified exception filter (error envelope, no stack leakage)
 */
export async function createApp(): Promise<INestApplication> {
  assertValidEnv();
  const config = loadConfig();
  const app = await NestFactory.create(AppModule, {
    logger: ['error', 'warn'],
    bodyParser: false,
  });

  const expressApp = app.getHttpAdapter().getInstance() as {
    disable: (setting: string) => void;
    set: (setting: string, value: unknown) => void;
  };
  expressApp.disable('x-powered-by');
  if (config.trustProxyHops > 0) expressApp.set('trust proxy', config.trustProxyHops);

  app.enableCors({
    origin: config.corsReflectAnyOrigin ? true : config.corsOrigins,
    credentials: true,
  });

  const svc = app.get(DevPilotService);

  // Phase 10 RLS startup guard: when a real database is configured, verify
  // the connecting role is actually constrained by RLS (non-owner,
  // NOBYPASSRLS, NOSUPERUSER — i.e. devpilot_app). Production refuses to
  // boot on an unsafe role or when the check itself fails (fail closed:
  // an unverifiable role must not silently serve traffic); elsewhere it
  // warns loudly so local owner-role dev keeps working, visibly.
  if (svc.store.checkDatabaseRole) {
    try {
      const roleCheck = await svc.store.checkDatabaseRole();
      if (!roleCheck.safe) {
        const detail = roleCheck.reasons.join('; ');
        if (config.isProduction) {
          throw new Error(
            `Refusing to start: DATABASE_URL connects as a role RLS cannot constrain (${detail}). `
            + 'Point the API at the non-owner devpilot_app role (see docs/phase9-rls.md runbook).');
        }
        logJson('warn', { msg: 'db_role_rls_unsafe', role: roleCheck.role, reasons: roleCheck.reasons });
      } else if (config.isProduction) {
        logJson('info', { msg: 'db_role_rls_safe', role: roleCheck.role });
      }
    } catch (err) {
      if (config.isProduction) throw err;
      logJson('warn', {
        msg: 'db_role_check_failed',
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  const hardening = createHardeningMiddleware(config, {
    maintenance: () => svc.platform.maintenanceState(),
  });

  // Phase 10 (W8) observability wiring: Prometheus /metrics (token-gated;
  // production without METRICS_TOKEN is an explicit 503, never an open
  // endpoint), correlation ids, structured logger, env-gated Sentry/OTel.
  const metrics = new MetricsRegistry();
  const logger = new StructuredLogger({ bindings: { service: 'devpilot-api' } });
  const sentry = SentryAdapter.fromEnv(process.env);
  const otel = OtelAdapter.fromEnv(process.env);
  if (config.isProduction && !process.env.REDIS_URL) {
    // Queued email/push + the worker need Redis in production; the API
    // itself still serves, but the gap is loud, not silent.
    logger.warn('redis_not_configured', {
      detail: 'REDIS_URL is not set: queued email/push and the worker are unavailable in production',
    });
  }
  logger.info('observability_configured', {
    metricsToken: Boolean(process.env.METRICS_TOKEN),
    sentry: sentry.status.enabled, otel: otel.status.enabled,
  });
  const metricsHandler = createMetricsHandler(metrics, {
    token: process.env.METRICS_TOKEN || undefined,
    collect: () => {
      metrics.setGauge('devpilot_process_uptime_seconds', 'API process uptime', {}, process.uptime());
      metrics.setGauge('devpilot_process_resident_memory_bytes', 'API resident memory',
        {}, process.memoryUsage().rss);
      metrics.setGauge('devpilot_http_errors_5xx_total', '5xx responses in this process',
        {}, errorMetrics.snapshot().total5xx);
      metrics.setGauge('devpilot_store_info', 'Backing store (1 = active)',
        { store: svc.store.kind }, 1);
    },
  });

  // Phase 10: every request runs inside a mutable RLS tenant-context
  // scope so the service gate's binding (requireUser -> requirePermission)
  // is visible to all later store operations in the request. See
  // runWithRequestContext in prisma-store.ts for why enterWith alone
  // was insufficient. The correlation scope wraps the same request so
  // structured logs / Sentry / OTel share one id (echoed to the client).
  app.use((req: HttpRequest, res: HttpResponse, next: (err?: unknown) => void) => {
    const headerId = req.headers['x-correlation-id'] ?? req.headers['x-request-id'];
    const correlationId = sanitizeCorrelationId(
      Array.isArray(headerId) ? headerId[0] : headerId);
    res.setHeader('X-Correlation-Id', correlationId);
    const path = (req.url ?? '/').split('?')[0].replace(/\/+$/, '') || '/';
    const startedAt = Date.now();
    void withCorrelationId(correlationId, () => runWithRequestContext(async () => {
      if ((req.method ?? 'GET').toUpperCase() === 'GET'
        && (path === '/metrics' || path === '/api/v1/metrics')) {
        if (config.isProduction && !process.env.METRICS_TOKEN) {
          res.statusCode = 503;
          res.setHeader('Content-Type', 'text/plain; charset=utf-8');
          res.end('metrics_not_configured: set METRICS_TOKEN in production\n');
          return;
        }
        const headers: Record<string, string | undefined> = {};
        for (const [k, v] of Object.entries(req.headers)) {
          headers[k] = Array.isArray(v) ? v[0] : v;
        }
        const result = await metricsHandler(headers);
        res.statusCode = result.status;
        res.setHeader('Content-Type', result.contentType);
        res.end(result.body);
        return;
      }
      res.on('finish', () => {
        const status = res.statusCode;
        metrics.incCounter('devpilot_http_requests_total', 'HTTP requests',
          { method: (req.method ?? 'GET').toUpperCase(), status: String(status) });
        metrics.observeHistogram('devpilot_http_request_duration_seconds', 'HTTP request duration',
          { method: (req.method ?? 'GET').toUpperCase() }, (Date.now() - startedAt) / 1000);
        if (status >= 500) {
          logger.error('http_5xx', { method: req.method, path, status });
          void sentry.captureException(
            new Error(`HTTP ${status} ${req.method ?? ''} ${path}`),
            { path, status, correlationId },
          ).catch(() => undefined);
        }
        if (otel.status.enabled) {
          void otel.sendSpan({
            name: `${(req.method ?? 'GET').toUpperCase()} ${path}`,
            startTimeMs: startedAt, endTimeMs: Date.now(),
            attributes: { 'http.status_code': status },
            status: status >= 500 ? 'error' : 'ok',
          }).catch(() => undefined);
        }
      });
      await hardening(req, res, next);
    }));
  });

  app.useGlobalFilters(new ApiExceptionFilter());

  if (config.isProduction) {
    logJson('info', {
      msg: 'api_config', store: svc.store.kind,
      corsOrigins: config.corsOrigins.length,
      trustProxyHops: config.trustProxyHops,
      rateLimit: { max: config.rateLimit.max, windowMs: config.rateLimit.windowMs, authMax: config.rateLimit.authMax },
      platformAdmins: config.platformAdminEmails.length,
      rlsRequireContext: config.rlsRequireContext,
    });
  }
  return app;
}
