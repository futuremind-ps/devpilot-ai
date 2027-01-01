import { Body, Controller, Delete, Get, Headers, Param, Patch, Post, Query } from '@nestjs/common';
import { DevPilotService } from '../devpilot.service';
import { type BodyDto } from './shared';

/** Security center, API monitors, incidents, public status page.
 *  Phase 10 split of the former 212-route DevPilotController: routes,
 *  methods and response shapes are preserved verbatim; tenant + RBAC
 *  checks live in the service layer. */
@Controller('api/v1')
export class SecurityMonitoringController {
  constructor(private readonly svc: DevPilotService) {}

  // Phase 5: security center + API monitoring
  @Get('workspaces/:id/security/summary') async securitySummary(@Headers('authorization') auth: string | undefined, @Param('id') id: string) {
    return this.svc.security.summary(await this.svc.requireUser(auth), id);
  }

  @Post('workspaces/:id/security/scans/dependencies') async scanDependencies(@Headers('authorization') auth: string | undefined, @Param('id') id: string, @Body() body: BodyDto) {
    return this.svc.security.scanDependencies(await this.svc.requireUser(auth), id, body ?? {});
  }

  @Post('workspaces/:id/security/scans/code') async scanCode(@Headers('authorization') auth: string | undefined, @Param('id') id: string, @Body() body: BodyDto) {
    return this.svc.security.scanCode(await this.svc.requireUser(auth), id, body ?? {});
  }

  @Post('workspaces/:id/security/scans/import') async importScanReport(@Headers('authorization') auth: string | undefined, @Param('id') id: string, @Body() body: BodyDto) {
    return this.svc.security.importReport(await this.svc.requireUser(auth), id, body ?? {});
  }

  // Phase 10: execute an external scanner binary when present in PATH;
  // explicit unavailable result otherwise (never a fake clean scan).
  @Post('workspaces/:id/security/scans/external') async runExternalScan(@Headers('authorization') auth: string | undefined, @Param('id') id: string, @Body() body: BodyDto) {
    return this.svc.security.runExternalScan(await this.svc.requireUser(auth), id, body ?? {});
  }

  @Get('workspaces/:id/security/scans') async listScans(@Headers('authorization') auth: string | undefined, @Param('id') id: string) {
    return this.svc.security.listScans(await this.svc.requireUser(auth), id);
  }

  @Get('security/scans/:id') async getScan(@Headers('authorization') auth: string | undefined, @Param('id') id: string) {
    return this.svc.security.getScan(await this.svc.requireUser(auth), id);
  }

  @Get('security/scans/:id/sbom') async getSbom(@Headers('authorization') auth: string | undefined, @Param('id') id: string) {
    return this.svc.security.getSbom(await this.svc.requireUser(auth), id);
  }

  @Get('workspaces/:id/security/findings') async listFindings(@Headers('authorization') auth: string | undefined, @Param('id') id: string, @Query() query: Record<string, string | undefined>) {
    return this.svc.security.listFindings(await this.svc.requireUser(auth), id, query);
  }

  @Patch('security/findings/:id') async updateFinding(@Headers('authorization') auth: string | undefined, @Param('id') id: string, @Body() body: BodyDto) {
    return this.svc.security.updateFinding(await this.svc.requireUser(auth), id, body ?? {});
  }

  @Post('security/findings/:id/task') async findingTask(@Headers('authorization') auth: string | undefined, @Param('id') id: string, @Body() body: BodyDto) {
    return this.svc.security.createTaskFromFinding(await this.svc.requireUser(auth), id, body ?? {});
  }

  @Post('workspaces/:id/monitors') async createMonitor(@Headers('authorization') auth: string | undefined, @Param('id') id: string, @Body() body: BodyDto) {
    return this.svc.security.createMonitor(await this.svc.requireUser(auth), id, body ?? {});
  }

  @Get('workspaces/:id/monitors') async listMonitors(@Headers('authorization') auth: string | undefined, @Param('id') id: string) {
    return this.svc.security.listMonitors(await this.svc.requireUser(auth), id);
  }

  @Patch('monitors/:id') async updateMonitor(@Headers('authorization') auth: string | undefined, @Param('id') id: string, @Body() body: BodyDto) {
    return this.svc.security.updateMonitor(await this.svc.requireUser(auth), id, body ?? {});
  }

  @Delete('monitors/:id') async deleteMonitor(@Headers('authorization') auth: string | undefined, @Param('id') id: string) {
    return this.svc.security.deleteMonitor(await this.svc.requireUser(auth), id);
  }

  @Post('monitors/:id/check') async checkMonitor(@Headers('authorization') auth: string | undefined, @Param('id') id: string) {
    return this.svc.security.checkNow(await this.svc.requireUser(auth), id);
  }

  @Get('monitors/:id/checks') async listMonitorChecks(@Headers('authorization') auth: string | undefined, @Param('id') id: string) {
    return this.svc.security.listChecks(await this.svc.requireUser(auth), id);
  }

  @Get('workspaces/:id/incidents') async listIncidents(@Headers('authorization') auth: string | undefined, @Param('id') id: string) {
    return this.svc.security.listIncidents(await this.svc.requireUser(auth), id);
  }

  // Public status page (no auth): only monitors marked public are exposed.
  @Get('status/:slug') async publicStatus(@Param('slug') slug: string) {
    return this.svc.security.publicStatus(slug);
  }
}
