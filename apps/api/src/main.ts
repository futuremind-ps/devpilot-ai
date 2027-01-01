import { createApp } from './create-app';
import { DevPilotService } from './devpilot.service';
import { logJson } from './hardening';

async function bootstrap() {
  const app = await createApp();
  const port = Number(process.env.API_PORT ?? 4000);
  await app.listen(port);
  logJson('info', { msg: 'api_listening', port, health: `/api/v1/health` });

  // Graceful shutdown: stop accepting connections, let in-flight requests
  // finish (app.close), then release the database pool. A second signal or
  // a 10s overrun forces exit so orchestrators are never stuck.
  const svc = app.get(DevPilotService);
  let shuttingDown = false;
  const shutdown = (signal: string) => {
    if (shuttingDown) process.exit(1);
    shuttingDown = true;
    logJson('info', { msg: 'api_shutdown_started', signal });
    const force = setTimeout(() => {
      logJson('error', { msg: 'api_shutdown_timeout' });
      process.exit(1);
    }, 10_000);
    force.unref();
    void (async () => {
      try {
        await app.close();
        await svc.shutdown();
        logJson('info', { msg: 'api_shutdown_complete', signal });
        process.exit(0);
      } catch (err) {
        logJson('error', {
          msg: 'api_shutdown_failed',
          error: err instanceof Error ? err.message : String(err),
        });
        process.exit(1);
      }
    })();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}
void bootstrap();
