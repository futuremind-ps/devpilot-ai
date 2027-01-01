import { Body, Controller, Delete, Get, Headers, Param, Post, Query } from '@nestjs/common';
import { DevPilotService } from '../devpilot.service';
import { type BodyDto } from './shared';

/** Workspaces, members, invitations, workspace audit log.
 *  Phase 10 split of the former 212-route DevPilotController: routes,
 *  methods and response shapes are preserved verbatim; tenant + RBAC
 *  checks live in the service layer. */
@Controller('api/v1')
export class WorkspacesController {
  constructor(private readonly svc: DevPilotService) {}

  @Get('audit') async audit(@Headers('authorization') auth: string | undefined, @Query('workspaceId') workspaceId?: string) {
    return this.svc.listAudit(await this.svc.requireUser(auth), workspaceId);
  }

  @Post('workspaces') async createWorkspace(@Headers('authorization') auth: string | undefined, @Body() body: BodyDto) {
    return this.svc.createWorkspace((await this.svc.requireUser(auth)), body ?? {});
  }

  @Get('workspaces') async listWorkspaces(@Headers('authorization') auth?: string) {
    return this.svc.listWorkspaces((await this.svc.requireUser(auth)));
  }

  @Get('workspaces/:id') async getWorkspace(@Headers('authorization') auth: string | undefined, @Param('id') id: string) {
    return this.svc.getWorkspace((await this.svc.requireUser(auth)), id);
  }

  @Post('workspaces/:id/invitations') async createInvitation(@Headers('authorization') auth: string | undefined, @Param('id') id: string, @Body() body: BodyDto) {
    return this.svc.createInvitation(await this.svc.requireUser(auth), id, body ?? {});
  }

  @Get('workspaces/:id/invitations') async listInvitations(@Headers('authorization') auth: string | undefined, @Param('id') id: string) {
    return this.svc.listInvitations(await this.svc.requireUser(auth), id);
  }

  @Delete('workspaces/:id/invitations/:invitationId') async revokeInvitation(@Headers('authorization') auth: string | undefined, @Param('id') id: string, @Param('invitationId') invitationId: string) {
    return this.svc.revokeInvitation(await this.svc.requireUser(auth), id, invitationId);
  }

  @Post('workspaces/:id/members') async addMember(@Headers('authorization') auth: string | undefined, @Param('id') id: string, @Body() body: BodyDto) {
    return this.svc.addMember((await this.svc.requireUser(auth)), id, body ?? {});
  }
}
