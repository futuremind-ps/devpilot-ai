import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import type { INestApplication } from '@nestjs/common';
import { AppModule } from './app.module';
import { DevPilotService } from './devpilot.service';
import { assertValidEnv, loadConfig } from './env';
import { ApiExceptionFilter } from './error-filter';
import { createHardeningMiddleware, logJson, type HttpRequest, type HttpResponse } from './hardening';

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
  const hardening = createHardeningMiddleware(config, {
    maintenance: () => svc.platform.maintenanceState(),
  });
  app.use((req: HttpRequest, res: HttpResponse, next: (err?: unknown) => void) => {
    hardening(req, res, next);
  });

  app.useGlobalFilters(new ApiExceptionFilter());

  if (config.isProduction) {
    logJson('info', {
      msg: 'api_config', store: svc.store.kind,
      corsOrigins: config.corsOrigins.length,
      trustProxyHops: config.trustProxyHops,
      rateLimit: { max: config.rateLimit.max, windowMs: config.rateLimit.windowMs, authMax: config.rateLimit.authMax },
      platformAdmins: config.platformAdminEmails.length,
    });
  }
  return app;
}
