import { Controller, Get, Res } from '@nestjs/common';
import { DevPilotService } from '../devpilot.service';

/** Liveness/readiness probes.
 *  Phase 10 split of the former 212-route DevPilotController: routes,
 *  methods and response shapes are preserved verbatim; tenant + RBAC
 *  checks live in the service layer. */
@Controller('api/v1')
export class HealthController {
  constructor(private readonly svc: DevPilotService) {}

  @Get('health') async health() { return this.svc.health(); }

  // Readiness probes the database (503 when it cannot); health above is
  // pure liveness and never touches the store.
  @Get('ready') async ready(@Res({ passthrough: true }) res: { status: (code: number) => void }) {
    const { ready, body } = await this.svc.ready();
    if (!ready) res.status(503);
    return body;
  }
}
