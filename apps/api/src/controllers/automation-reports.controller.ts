import { Body, Controller, Delete, Get, Headers, Param, Patch, Post, Query } from '@nestjs/common';
import { DevPilotService } from '../devpilot.service';
import { type BodyDto } from './shared';

/** Automation rules/executions and workspace reports.
 *  Phase 10 split of the former 212-route DevPilotController: routes,
 *  methods and response shapes are preserved verbatim; tenant + RBAC
 *  checks live in the service layer. */
@Controller('api/v1')
export class AutomationReportsController {
  constructor(private readonly svc: DevPilotService) {}

  @Get('workspaces/:id/reports/summary') async reportSummary(@Headers('authorization') auth: string | undefined, @Param('id') id: string, @Query() query: Record<string, string | undefined>) {
    return this.svc.business.reportSummary(await this.svc.requireUser(auth), id, query);
  }

  @Get('workspaces/:id/reports/export') async reportExport(@Headers('authorization') auth: string | undefined, @Param('id') id: string, @Query() query: Record<string, string | undefined>) {
    return this.svc.business.reportExport(await this.svc.requireUser(auth), id, query);
  }

  @Get('workspaces/:id/automations') async listAutomations(@Headers('authorization') auth: string | undefined, @Param('id') id: string) {
    return this.svc.collab.listAutomations(await this.svc.requireUser(auth), id);
  }

  @Post('workspaces/:id/automations') async createAutomation(@Headers('authorization') auth: string | undefined, @Param('id') id: string, @Body() body: BodyDto) {
    return this.svc.collab.createAutomation(await this.svc.requireUser(auth), id, body ?? {});
  }

  @Get('workspaces/:id/automations/templates') async automationTemplates(@Headers('authorization') auth: string | undefined, @Param('id') id: string) {
    await this.svc.collab.listAutomations(await this.svc.requireUser(auth), id); // automation:read gate
    return this.svc.collab.automationTemplates();
  }

  @Post('workspaces/:id/automations/run-overdue') async runOverdue(@Headers('authorization') auth: string | undefined, @Param('id') id: string) {
    return this.svc.collab.runOverdueSweep(await this.svc.requireUser(auth), id);
  }

  @Get('automations/:id') async getAutomation(@Headers('authorization') auth: string | undefined, @Param('id') id: string) {
    return this.svc.collab.getAutomation(await this.svc.requireUser(auth), id);
  }

  @Patch('automations/:id') async updateAutomation(@Headers('authorization') auth: string | undefined, @Param('id') id: string, @Body() body: BodyDto) {
    return this.svc.collab.updateAutomation(await this.svc.requireUser(auth), id, body ?? {});
  }

  @Delete('automations/:id') async deleteAutomation(@Headers('authorization') auth: string | undefined, @Param('id') id: string) {
    return this.svc.collab.deleteAutomation(await this.svc.requireUser(auth), id);
  }

  @Get('automations/:id/executions') async listExecutions(@Headers('authorization') auth: string | undefined, @Param('id') id: string) {
    return this.svc.collab.listExecutions(await this.svc.requireUser(auth), id);
  }
}
