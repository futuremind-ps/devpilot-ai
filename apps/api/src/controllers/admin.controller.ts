import { Body, Controller, Delete, Get, Headers, Param, Patch, Post, Put, Query } from '@nestjs/common';
import { DevPilotService } from '../devpilot.service';
import { runWithSystemContext } from '../prisma-store';
import { type BodyDto } from './shared';

/** Phase 8 platform / Super Admin (allowlist; non-allowlisted get 404).
 *  Phase 10 split of the former 212-route DevPilotController: routes,
 *  methods and response shapes are preserved verbatim; tenant + RBAC
 *  checks live in the service layer. */
@Controller('api/v1')
export class AdminController {
  constructor(private readonly svc: DevPilotService) {}

  // Phase 8 platform / Super Admin. Authenticated non-allowlisted users get
  // 404 (surface not disclosed); see platform-service.ts.
  @Get('admin/summary') async adminSummary(@Headers('authorization') auth?: string) {
    const user = await this.svc.requireUser(auth);
    return runWithSystemContext(() => this.svc.platform.summary(user));
  }

  @Get('admin/workspaces') async adminWorkspaces(
    @Headers('authorization') auth: string | undefined,
    @Query('limit') limit?: string, @Query('offset') offset?: string,
  ) {
    const user = await this.svc.requireUser(auth);
    return runWithSystemContext(() => this.svc.platform.listWorkspaces(user, limit, offset));
  }

  @Get('admin/feature-flags') async adminListFlags(@Headers('authorization') auth?: string) {
    const user = await this.svc.requireUser(auth);
    return runWithSystemContext(() => this.svc.platform.listFeatureFlags(user));
  }

  @Put('admin/feature-flags/:key') async adminUpsertFlag(
    @Headers('authorization') auth: string | undefined,
    @Param('key') key: string, @Body() body: BodyDto,
  ) {
    const user = await this.svc.requireUser(auth);
    return runWithSystemContext(() => this.svc.platform.upsertFeatureFlag(user, key, body ?? {}));
  }

  @Delete('admin/feature-flags/:key') async adminDeleteFlag(
    @Headers('authorization') auth: string | undefined, @Param('key') key: string,
  ) {
    const user = await this.svc.requireUser(auth);
    return runWithSystemContext(() => this.svc.platform.deleteFeatureFlag(user, key));
  }

  @Get('admin/maintenance') async adminGetMaintenance(@Headers('authorization') auth?: string) {
    const user = await this.svc.requireUser(auth);
    return runWithSystemContext(() => this.svc.platform.getMaintenance(user));
  }

  @Put('admin/maintenance') async adminSetMaintenance(
    @Headers('authorization') auth: string | undefined, @Body() body: BodyDto,
  ) {
    const user = await this.svc.requireUser(auth);
    return runWithSystemContext(() => this.svc.platform.setMaintenance(user, body ?? {}));
  }

  // Phase 9 merge: email delivery log (platform admin, metadata only).
  @Get('admin/email/deliveries') async adminEmailDeliveries(
    @Headers('authorization') auth: string | undefined, @Query('limit') limit?: string,
  ) {
    return this.svc.emailDeliveries(await this.svc.requireUser(auth), limit);
  }

  @Get('admin/audit') async adminAudit(
    @Headers('authorization') auth: string | undefined, @Query('limit') limit?: string,
  ) {
    const user = await this.svc.requireUser(auth);
    return runWithSystemContext(() => this.svc.platform.listAudit(user, limit));
  }

  // Phase 10 (W8): support tickets + system health (W3 UI contract,
  // docs/phase10-web-mobile.md). Allowlist + audit in platform-service.
  @Get('admin/tickets') async adminTickets(
    @Headers('authorization') auth: string | undefined,
    @Query('status') status?: string, @Query('limit') limit?: string,
  ) {
    const user = await this.svc.requireUser(auth);
    return runWithSystemContext(() => this.svc.platform.listAdminTickets(user, status, limit));
  }

  @Patch('admin/tickets/:id') async adminUpdateTicket(
    @Headers('authorization') auth: string | undefined,
    @Param('id') id: string, @Body() body: BodyDto,
  ) {
    const user = await this.svc.requireUser(auth);
    return runWithSystemContext(() => this.svc.platform.updateAdminTicket(user, id, body ?? {}));
  }

  @Get('admin/system') async adminSystem(@Headers('authorization') auth?: string) {
    const user = await this.svc.requireUser(auth);
    return runWithSystemContext(() => this.svc.platform.system(user));
  }

  // Support tickets for any authenticated workspace member (not admin):
  // create in a workspace they belong to (404 for non-members), list own.
  @Post('support/tickets') async createSupportTicket(
    @Headers('authorization') auth: string | undefined, @Body() body: BodyDto,
  ) {
    const user = await this.svc.requireUser(auth);
    return this.svc.platform.createSupportTicket(user, body ?? {});
  }

  @Get('support/tickets') async listOwnSupportTickets(@Headers('authorization') auth?: string) {
    const user = await this.svc.requireUser(auth);
    return this.svc.platform.listOwnSupportTickets(user);
  }
}
