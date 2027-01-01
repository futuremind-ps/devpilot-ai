import { Body, Controller, Delete, Get, Headers, Param, Patch, Post, Put, Query, Req, Res } from '@nestjs/common';
import { DevPilotService, type AuthContext, type AuthHttpResult } from './devpilot.service';
import { runWithSystemContext } from './prisma-store';

type BodyDto = Record<string, unknown>;

interface AuthReq {
  headers: Record<string, string | string[] | undefined>;
  ip?: string;
  socket?: { remoteAddress?: string };
}
interface AuthRes { setHeader: (k: string, v: string | string[]) => void }

const header = (req: AuthReq | undefined, name: string): string | undefined => {
  const v = req?.headers?.[name];
  return Array.isArray(v) ? v[0] : v;
};
/** Phase 9 auth context: client transport + IP/UA for login history.
 *  x-forwarded-for is only trusted via Express trust-proxy (req.ip). */
function authCtx(req?: AuthReq): AuthContext {
  return {
    ipAddress: req?.ip ?? req?.socket?.remoteAddress ?? null,
    userAgent: header(req, 'user-agent') ?? null,
    client: header(req, 'x-devpilot-client') ?? null,
    cookieHeader: header(req, 'cookie'),
    csrfHeader: header(req, 'x-csrf-token'),
  };
}
function sendAuth(res: AuthRes, result: AuthHttpResult) {
  if (result.cookies.length) res.setHeader('Set-Cookie', result.cookies);
  return result.body;
}

/** REST API under /api/v1. Auth: Bearer JWT. Tenant + RBAC checks live in the service layer. */
@Controller('api/v1')
export class DevPilotController {
  constructor(private readonly svc: DevPilotService) {}

  @Get('health') async health() { return this.svc.health(); }

  // Readiness probes the database (503 when it cannot); health above is
  // pure liveness and never touches the store.
  @Get('ready') async ready(@Res({ passthrough: true }) res: { status: (code: number) => void }) {
    const { ready, body } = await this.svc.ready();
    if (!ready) res.status(503);
    return body;
  }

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

  // Phase 9 auth. Web client (x-devpilot-client: web) gets the refresh token
  // only as an HttpOnly cookie + CSRF double-submit; mobile/API clients keep
  // Bearer access + refresh token in the JSON body.
  @Post('auth/register') async register(@Body() body: BodyDto, @Req() req: AuthReq, @Res({ passthrough: true }) res: AuthRes) {
    return sendAuth(res, await this.svc.register(body ?? {}, authCtx(req)));
  }
  @Post('auth/login') async login(@Body() body: BodyDto, @Req() req: AuthReq, @Res({ passthrough: true }) res: AuthRes) {
    return sendAuth(res, await this.svc.login(body ?? {}, authCtx(req)));
  }
  @Get('auth/me') async me(@Headers('authorization') auth?: string) { return this.svc.me((await this.svc.requireUser(auth))); }
  // Account deletion (Phase 9): password re-entry (+MFA when enabled) in the
  // body; sole-owner-with-members workspaces block with 409. See
  // DevPilotService.deleteAccount for the documented policy.
  @Delete('auth/me') async deleteMe(
    @Headers('authorization') auth: string | undefined,
    @Body() body: BodyDto, @Res({ passthrough: true }) res: AuthRes,
  ) {
    const result = await this.svc.deleteAccount(await this.svc.requireUser(auth), body ?? {});
    res.setHeader('Set-Cookie', this.svc.clearAuthCookies());
    return result;
  }
  @Post('auth/refresh') async refresh(@Body() body: BodyDto, @Req() req: AuthReq, @Res({ passthrough: true }) res: AuthRes) {
    return sendAuth(res, await this.svc.refresh(body ?? {}, authCtx(req)));
  }
  @Get('auth/csrf') async csrf(@Req() req: AuthReq) { return this.svc.csrfBootstrap(authCtx(req)); }
  @Post('auth/logout') async logout(@Body() body: BodyDto, @Req() req: AuthReq, @Res({ passthrough: true }) res: AuthRes) {
    const result = await this.svc.logout(body ?? {}, authCtx(req));
    res.setHeader('Set-Cookie', this.svc.clearAuthCookies());
    return result;
  }
  @Post('auth/logout-all') async logoutAll(@Headers('authorization') auth: string | undefined, @Res({ passthrough: true }) res: AuthRes) {
    const result = await this.svc.logoutAll(await this.svc.requireUser(auth));
    res.setHeader('Set-Cookie', this.svc.clearAuthCookies());
    return result;
  }
  @Post('auth/email-verification/request') async requestEmailVerification(
    @Headers('authorization') auth: string | undefined, @Body() body: BodyDto,
  ) {
    return this.svc.requestEmailVerification(await this.svc.requireUser(auth), body ?? {});
  }
  @Post('auth/email-verification/confirm') async confirmEmailVerification(@Body() body: BodyDto) {
    return this.svc.confirmEmailVerification(body ?? {});
  }
  @Post('auth/password-reset/request') async requestPasswordReset(@Body() body: BodyDto) {
    return this.svc.requestPasswordReset(body ?? {});
  }
  @Post('auth/password-reset/confirm') async confirmPasswordReset(@Body() body: BodyDto, @Req() req: AuthReq) {
    return this.svc.confirmPasswordReset(body ?? {}, authCtx(req));
  }
  @Get('auth/mfa/status') async mfaStatus(@Headers('authorization') auth?: string) {
    return this.svc.mfaStatus(await this.svc.requireUser(auth));
  }
  @Post('auth/mfa/totp/setup') async setupTotp(@Headers('authorization') auth?: string) {
    return this.svc.setupTotp(await this.svc.requireUser(auth));
  }
  @Post('auth/mfa/totp/confirm') async confirmTotp(@Headers('authorization') auth: string | undefined, @Body() body: BodyDto) {
    return this.svc.confirmTotp(await this.svc.requireUser(auth), body ?? {});
  }
  @Post('auth/mfa/totp/disable') async disableTotp(@Headers('authorization') auth: string | undefined, @Body() body: BodyDto) {
    return this.svc.disableTotp(await this.svc.requireUser(auth), body ?? {});
  }
  @Post('auth/mfa/verify') async verifyMfa(@Body() body: BodyDto, @Req() req: AuthReq, @Res({ passthrough: true }) res: AuthRes) {
    return sendAuth(res, await this.svc.verifyMfaLogin(body ?? {}, authCtx(req)));
  }
  @Get('auth/sessions') async listSessions(@Headers('authorization') auth: string | undefined, @Headers('x-devpilot-session') sessionId?: string) {
    return this.svc.listSessions(await this.svc.requireUser(auth), sessionId);
  }
  @Delete('auth/sessions/:id') async revokeSession(@Headers('authorization') auth: string | undefined, @Param('id') id: string) {
    return this.svc.revokeSession(await this.svc.requireUser(auth), id);
  }
  @Post('auth/sessions/revoke-others') async revokeOtherSessions(
    @Headers('authorization') auth: string | undefined,
    @Headers('x-devpilot-session') sessionId: string | undefined,
    @Body() body: BodyDto,
  ) {
    return this.svc.revokeOtherSessions(await this.svc.requireUser(auth), body ?? {}, sessionId);
  }
  @Get('auth/login-history') async loginHistory(@Headers('authorization') auth?: string) {
    return this.svc.loginHistory(await this.svc.requireUser(auth));
  }
  @Get('auth/oauth/accounts') async oauthAccounts(@Headers('authorization') auth?: string) {
    return this.svc.listOAuthAccounts(await this.svc.requireUser(auth));
  }
  @Get('auth/oauth/providers') async oauthProviders() { return this.svc.oauthProviders(); }
  @Get('auth/oauth/:provider') async oauthAuthorize(
    @Param('provider') provider: string, @Headers('authorization') auth?: string,
  ) {
    // Optional Bearer = link mode (attach provider to the signed-in account).
    const user = auth ? await this.svc.requireUser(auth) : undefined;
    return this.svc.oauthAuthorize(provider, user);
  }
  @Post('auth/oauth/:provider/callback') async oauthCallback(
    @Param('provider') provider: string, @Body() body: BodyDto,
    @Req() req: AuthReq, @Res({ passthrough: true }) res: AuthRes,
  ) {
    return sendAuth(res, await this.svc.oauthCallback(provider, body ?? {}, authCtx(req)));
  }
  @Get('auth/oauth/:provider/callback') async oauthCallbackGet(
    @Param('provider') provider: string,
    @Query('code') code: string | undefined, @Query('state') state: string | undefined,
    @Req() req: AuthReq, @Res({ passthrough: true }) res: AuthRes,
  ) {
    return sendAuth(res, await this.svc.oauthCallback(provider, { code, state }, authCtx(req)));
  }
  // Passkeys/WebAuthn: partial (data model only) — explicit 501, never faked.
  @Get('auth/passkeys/status') async passkeysStatus() { return this.svc.passkeysStatus(); }
  @Post('auth/passkeys/register/options') async passkeysOptions() { return this.svc.passkeysNotImplemented(); }
  @Post('invitations/accept') async acceptInvitation(@Headers('authorization') auth: string | undefined, @Body() body: BodyDto) {
    return this.svc.acceptInvitation(await this.svc.requireUser(auth), body ?? {});
  }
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

  @Post('projects') async createProject(@Headers('authorization') auth: string | undefined, @Body() body: BodyDto) {
    return this.svc.createProject((await this.svc.requireUser(auth)), body ?? {});
  }
  @Get('projects') async listProjects(@Headers('authorization') auth: string | undefined, @Query('workspaceId') workspaceId?: string) {
    return this.svc.listProjects((await this.svc.requireUser(auth)), workspaceId);
  }
  @Get('projects/:id') async getProject(@Headers('authorization') auth: string | undefined, @Param('id') id: string) {
    return this.svc.getProject((await this.svc.requireUser(auth)), id);
  }
  @Patch('projects/:id') async updateProject(@Headers('authorization') auth: string | undefined, @Param('id') id: string, @Body() body: BodyDto) {
    return this.svc.updateProject((await this.svc.requireUser(auth)), id, body ?? {});
  }
  @Delete('projects/:id') async deleteProject(@Headers('authorization') auth: string | undefined, @Param('id') id: string) {
    return this.svc.deleteProject((await this.svc.requireUser(auth)), id);
  }

  @Post('tasks') async createTask(@Headers('authorization') auth: string | undefined, @Body() body: BodyDto) {
    return this.svc.createTask((await this.svc.requireUser(auth)), body ?? {});
  }
  @Get('tasks') async listTasks(@Headers('authorization') auth: string | undefined, @Query() query: Record<string, string | undefined>) {
    return this.svc.listTasks((await this.svc.requireUser(auth)), query.workspaceId, query.projectId, query);
  }
  @Get('tasks/:id') async getTask(@Headers('authorization') auth: string | undefined, @Param('id') id: string) {
    return this.svc.getTask((await this.svc.requireUser(auth)), id);
  }
  @Post('tasks/:id/move') async moveTask(@Headers('authorization') auth: string | undefined, @Param('id') id: string, @Body() body: BodyDto) {
    return this.svc.moveTask((await this.svc.requireUser(auth)), id, body ?? {});
  }
  @Post('tasks/:id/comments') async createComment(@Headers('authorization') auth: string | undefined, @Param('id') id: string, @Body() body: BodyDto) {
    return this.svc.createComment((await this.svc.requireUser(auth)), id, body ?? {});
  }
  @Get('tasks/:id/comments') async listComments(@Headers('authorization') auth: string | undefined, @Param('id') id: string) {
    return this.svc.listComments((await this.svc.requireUser(auth)), id);
  }
  @Delete('comments/:id') async deleteComment(@Headers('authorization') auth: string | undefined, @Param('id') id: string) {
    return this.svc.deleteComment((await this.svc.requireUser(auth)), id);
  }
  @Post('tasks/:id/dependencies') async createDependency(@Headers('authorization') auth: string | undefined, @Param('id') id: string, @Body() body: BodyDto) {
    return this.svc.createDependency((await this.svc.requireUser(auth)), id, body ?? {});
  }
  @Get('tasks/:id/dependencies') async listDependencies(@Headers('authorization') auth: string | undefined, @Param('id') id: string) {
    return this.svc.listDependencies((await this.svc.requireUser(auth)), id);
  }
  @Delete('tasks/:id/dependencies/:dependencyId') async deleteDependency(@Headers('authorization') auth: string | undefined, @Param('id') id: string, @Param('dependencyId') dependencyId: string) {
    return this.svc.deleteDependency((await this.svc.requireUser(auth)), id, dependencyId);
  }

  @Post('projects/:id/sprints') async createSprint(@Headers('authorization') auth: string | undefined, @Param('id') id: string, @Body() body: BodyDto) {
    return this.svc.createSprint((await this.svc.requireUser(auth)), id, body ?? {});
  }
  @Get('projects/:id/sprints') async listSprints(@Headers('authorization') auth: string | undefined, @Param('id') id: string) {
    return this.svc.listSprints((await this.svc.requireUser(auth)), id);
  }
  @Patch('sprints/:id') async updateSprint(@Headers('authorization') auth: string | undefined, @Param('id') id: string, @Body() body: BodyDto) {
    return this.svc.updateSprint((await this.svc.requireUser(auth)), id, body ?? {});
  }
  @Delete('sprints/:id') async deleteSprint(@Headers('authorization') auth: string | undefined, @Param('id') id: string) {
    return this.svc.deleteSprint((await this.svc.requireUser(auth)), id);
  }
  @Post('projects/:id/milestones') async createMilestone(@Headers('authorization') auth: string | undefined, @Param('id') id: string, @Body() body: BodyDto) {
    return this.svc.createMilestone((await this.svc.requireUser(auth)), id, body ?? {});
  }
  @Get('projects/:id/milestones') async listMilestones(@Headers('authorization') auth: string | undefined, @Param('id') id: string) {
    return this.svc.listMilestones((await this.svc.requireUser(auth)), id);
  }
  @Patch('milestones/:id') async updateMilestone(@Headers('authorization') auth: string | undefined, @Param('id') id: string, @Body() body: BodyDto) {
    return this.svc.updateMilestone((await this.svc.requireUser(auth)), id, body ?? {});
  }
  @Delete('milestones/:id') async deleteMilestone(@Headers('authorization') auth: string | undefined, @Param('id') id: string) {
    return this.svc.deleteMilestone((await this.svc.requireUser(auth)), id);
  }
  @Post('workspaces/:id/labels') async createLabel(@Headers('authorization') auth: string | undefined, @Param('id') id: string, @Body() body: BodyDto) {
    return this.svc.createLabel((await this.svc.requireUser(auth)), id, body ?? {});
  }
  @Get('workspaces/:id/labels') async listLabels(@Headers('authorization') auth: string | undefined, @Param('id') id: string) {
    return this.svc.listLabels((await this.svc.requireUser(auth)), id);
  }
  @Patch('labels/:id') async updateLabel(@Headers('authorization') auth: string | undefined, @Param('id') id: string, @Body() body: BodyDto) {
    return this.svc.updateLabel((await this.svc.requireUser(auth)), id, body ?? {});
  }
  @Delete('labels/:id') async deleteLabel(@Headers('authorization') auth: string | undefined, @Param('id') id: string) {
    return this.svc.deleteLabel((await this.svc.requireUser(auth)), id);
  }
  @Get('notifications') async listNotifications(@Headers('authorization') auth: string | undefined, @Query('workspaceId') workspaceId?: string, @Query('unread') unread?: string) {
    return this.svc.listNotifications((await this.svc.requireUser(auth)), workspaceId, unread === '1' || unread === 'true');
  }
  @Post('notifications/read-all') async markAllNotificationsRead(@Headers('authorization') auth: string | undefined, @Body() body: BodyDto) {
    return this.svc.markAllNotificationsRead((await this.svc.requireUser(auth)), body ?? {});
  }
  @Post('notifications/:id/read') async markNotificationRead(@Headers('authorization') auth: string | undefined, @Param('id') id: string) {
    return this.svc.markNotificationRead((await this.svc.requireUser(auth)), id);
  }
  // Phase 7 (mobile): Expo push device registration (own devices only).
  @Post('devices') async registerDevice(@Headers('authorization') auth: string | undefined, @Body() body: BodyDto) {
    return this.svc.registerPushDevice(await this.svc.requireUser(auth), body ?? {});
  }
  @Get('devices') async listDevices(@Headers('authorization') auth?: string) {
    return this.svc.listPushDevices(await this.svc.requireUser(auth));
  }
  @Delete('devices/:id') async deleteDevice(@Headers('authorization') auth: string | undefined, @Param('id') id: string) {
    return this.svc.deletePushDevice(await this.svc.requireUser(auth), id);
  }
  @Patch('tasks/:id') async updateTask(@Headers('authorization') auth: string | undefined, @Param('id') id: string, @Body() body: BodyDto) {
    return this.svc.updateTask((await this.svc.requireUser(auth)), id, body ?? {});
  }
  @Delete('tasks/:id') async deleteTask(@Headers('authorization') auth: string | undefined, @Param('id') id: string) {
    return this.svc.deleteTask((await this.svc.requireUser(auth)), id);
  }

  @Get('dashboard/summary') async summary(@Headers('authorization') auth: string | undefined, @Query('workspaceId') workspaceId?: string) {
    return this.svc.dashboardSummary((await this.svc.requireUser(auth)), workspaceId);
  }

  @Post('workspaces/:id/integrations/github/import') async importGithub(@Headers('authorization') auth: string | undefined, @Param('id') id: string, @Body() body: BodyDto) {
    return this.svc.importRepositories(await this.svc.requireUser(auth), id, 'github', body ?? {});
  }
  @Post('workspaces/:id/integrations/gitlab/import') async importGitlab(@Headers('authorization') auth: string | undefined, @Param('id') id: string, @Body() body: BodyDto) {
    return this.svc.importRepositories(await this.svc.requireUser(auth), id, 'gitlab', body ?? {});
  }
  @Get('workspaces/:id/integrations') async listIntegrations(@Headers('authorization') auth: string | undefined, @Param('id') id: string) {
    return this.svc.listIntegrations(await this.svc.requireUser(auth), id);
  }
  @Get('repositories') async listRepositories(@Headers('authorization') auth: string | undefined, @Query('workspaceId') workspaceId?: string) {
    return this.svc.listRepositories(await this.svc.requireUser(auth), workspaceId);
  }
  @Get('repositories/:id') async getRepository(@Headers('authorization') auth: string | undefined, @Param('id') id: string) {
    return this.svc.getRepository(await this.svc.requireUser(auth), id);
  }
  @Post('repositories/:id/sync') async syncRepository(@Headers('authorization') auth: string | undefined, @Param('id') id: string) {
    return this.svc.syncRepository(await this.svc.requireUser(auth), id);
  }
  @Patch('repositories/:id') async updateRepository(@Headers('authorization') auth: string | undefined, @Param('id') id: string, @Body() body: BodyDto) {
    return this.svc.updateRepository(await this.svc.requireUser(auth), id, body ?? {});
  }
  @Delete('repositories/:id') async deleteRepository(@Headers('authorization') auth: string | undefined, @Param('id') id: string) {
    return this.svc.deleteRepository(await this.svc.requireUser(auth), id);
  }
  // Phase 4: AI layer (providers, code review, project manager, knowledge, chat)
  @Get('workspaces/:id/ai/providers') async listAiProviders(@Headers('authorization') auth: string | undefined, @Param('id') id: string) {
    return this.svc.ai.listProviders(await this.svc.requireUser(auth), id);
  }
  @Post('workspaces/:id/ai/providers') async createAiProvider(@Headers('authorization') auth: string | undefined, @Param('id') id: string, @Body() body: BodyDto) {
    return this.svc.ai.createProvider(await this.svc.requireUser(auth), id, body ?? {});
  }
  @Patch('ai/providers/:id') async updateAiProvider(@Headers('authorization') auth: string | undefined, @Param('id') id: string, @Body() body: BodyDto) {
    return this.svc.ai.updateProvider(await this.svc.requireUser(auth), id, body ?? {});
  }
  @Delete('ai/providers/:id') async deleteAiProvider(@Headers('authorization') auth: string | undefined, @Param('id') id: string) {
    return this.svc.ai.deleteProvider(await this.svc.requireUser(auth), id);
  }
  @Post('workspaces/:id/ai/code-reviews') async createCodeReview(@Headers('authorization') auth: string | undefined, @Param('id') id: string, @Body() body: BodyDto) {
    return this.svc.ai.createCodeReview(await this.svc.requireUser(auth), id, body ?? {});
  }
  @Get('workspaces/:id/ai/code-reviews') async listCodeReviews(@Headers('authorization') auth: string | undefined, @Param('id') id: string) {
    return this.svc.ai.listCodeReviews(await this.svc.requireUser(auth), id);
  }
  @Get('ai/code-reviews/:id') async getCodeReview(@Headers('authorization') auth: string | undefined, @Param('id') id: string) {
    return this.svc.ai.getCodeReview(await this.svc.requireUser(auth), id);
  }
  @Post('workspaces/:id/ai/project-drafts') async createProjectDraft(@Headers('authorization') auth: string | undefined, @Param('id') id: string, @Body() body: BodyDto) {
    return this.svc.ai.createProjectDraft(await this.svc.requireUser(auth), id, body ?? {});
  }
  @Get('workspaces/:id/ai/project-drafts') async listProjectDrafts(@Headers('authorization') auth: string | undefined, @Param('id') id: string) {
    return this.svc.ai.listProjectDrafts(await this.svc.requireUser(auth), id);
  }
  @Post('ai/project-drafts/:id/approve') async approveProjectDraft(@Headers('authorization') auth: string | undefined, @Param('id') id: string) {
    return this.svc.ai.approveProjectDraft(await this.svc.requireUser(auth), id);
  }
  @Post('ai/project-drafts/:id/discard') async discardProjectDraft(@Headers('authorization') auth: string | undefined, @Param('id') id: string) {
    return this.svc.ai.discardProjectDraft(await this.svc.requireUser(auth), id);
  }
  // Phase 9 merge: wrapper parses PDF/DOCX/CSV/JSON/code uploads (rag
  // parsers) before the existing text ingest; plain text is unchanged.
  @Post('workspaces/:id/ai/documents') async createAiDocument(@Headers('authorization') auth: string | undefined, @Param('id') id: string, @Body() body: BodyDto) {
    return this.svc.createAiDocument(await this.svc.requireUser(auth), id, body ?? {});
  }
  // Phase 9 merge: per-provider AI test-connection (ai:manage).
  @Post('ai/providers/:id/test-connection') async testAiProviderConnection(
    @Headers('authorization') auth: string | undefined, @Param('id') id: string, @Body() body: BodyDto,
  ) {
    return this.svc.testAiProviderConnection(await this.svc.requireUser(auth), id, body ?? {});
  }
  // Phase 9 merge: GitHub App status + installation repositories.
  @Get('workspaces/:id/integrations/github-app/status') async githubAppStatus(
    @Headers('authorization') auth: string | undefined, @Param('id') id: string,
  ) {
    return this.svc.githubAppStatus(await this.svc.requireUser(auth), id);
  }
  @Get('workspaces/:id/integrations/github-app/installations/:installationId/repositories')
  async githubAppInstallationRepos(
    @Headers('authorization') auth: string | undefined, @Param('id') id: string,
    @Param('installationId') installationId: string,
  ) {
    return this.svc.githubAppInstallationRepos(await this.svc.requireUser(auth), id, installationId);
  }
  // Phase 9 merge: Expo push test-send to the admin's own devices.
  @Post('workspaces/:id/integrations/push/test-send') async pushTestSend(
    @Headers('authorization') auth: string | undefined, @Param('id') id: string, @Body() body: BodyDto,
  ) {
    return this.svc.pushTestSend(await this.svc.requireUser(auth), id, body ?? {});
  }
  @Get('workspaces/:id/ai/documents') async listAiDocuments(@Headers('authorization') auth: string | undefined, @Param('id') id: string) {
    return this.svc.ai.listDocuments(await this.svc.requireUser(auth), id);
  }
  @Delete('ai/documents/:id') async deleteAiDocument(@Headers('authorization') auth: string | undefined, @Param('id') id: string) {
    return this.svc.ai.deleteDocument(await this.svc.requireUser(auth), id);
  }
  @Post('workspaces/:id/ai/knowledge/search') async searchKnowledge(@Headers('authorization') auth: string | undefined, @Param('id') id: string, @Body() body: BodyDto) {
    return this.svc.ai.searchKnowledge(await this.svc.requireUser(auth), id, body ?? {});
  }
  @Post('workspaces/:id/ai/knowledge/ask') async askKnowledge(@Headers('authorization') auth: string | undefined, @Param('id') id: string, @Body() body: BodyDto) {
    return this.svc.ai.askKnowledge(await this.svc.requireUser(auth), id, body ?? {});
  }
  @Post('workspaces/:id/ai/conversations') async createAiConversation(@Headers('authorization') auth: string | undefined, @Param('id') id: string, @Body() body: BodyDto) {
    return this.svc.ai.createConversation(await this.svc.requireUser(auth), id, body ?? {});
  }
  @Get('workspaces/:id/ai/conversations') async listAiConversations(@Headers('authorization') auth: string | undefined, @Param('id') id: string) {
    return this.svc.ai.listConversations(await this.svc.requireUser(auth), id);
  }
  @Get('ai/conversations/:id') async getAiConversation(@Headers('authorization') auth: string | undefined, @Param('id') id: string) {
    return this.svc.ai.getConversation(await this.svc.requireUser(auth), id);
  }
  @Post('ai/conversations/:id/messages') async sendAiMessage(@Headers('authorization') auth: string | undefined, @Param('id') id: string, @Body() body: BodyDto) {
    return this.svc.ai.sendMessage(await this.svc.requireUser(auth), id, body ?? {});
  }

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

  // Phase 6: CRM + client portal + billing + reports (business service)
  @Post('workspaces/:id/crm/clients') async createClient(@Headers('authorization') auth: string | undefined, @Param('id') id: string, @Body() body: BodyDto) {
    return this.svc.business.createClient(await this.svc.requireUser(auth), id, body ?? {});
  }
  @Get('workspaces/:id/crm/clients') async listClients(@Headers('authorization') auth: string | undefined, @Param('id') id: string) {
    return this.svc.business.listClients(await this.svc.requireUser(auth), id);
  }
  @Get('crm/clients/:id') async getClient(@Headers('authorization') auth: string | undefined, @Param('id') id: string) {
    return this.svc.business.getClient(await this.svc.requireUser(auth), id);
  }
  @Patch('crm/clients/:id') async updateClient(@Headers('authorization') auth: string | undefined, @Param('id') id: string, @Body() body: BodyDto) {
    return this.svc.business.updateClient(await this.svc.requireUser(auth), id, body ?? {});
  }
  @Delete('crm/clients/:id') async deleteClient(@Headers('authorization') auth: string | undefined, @Param('id') id: string) {
    return this.svc.business.deleteClient(await this.svc.requireUser(auth), id);
  }
  @Post('crm/clients/:id/contacts') async createContact(@Headers('authorization') auth: string | undefined, @Param('id') id: string, @Body() body: BodyDto) {
    return this.svc.business.createContact(await this.svc.requireUser(auth), id, body ?? {});
  }
  @Get('crm/clients/:id/contacts') async listContacts(@Headers('authorization') auth: string | undefined, @Param('id') id: string) {
    return this.svc.business.listContacts(await this.svc.requireUser(auth), id);
  }
  @Delete('crm/contacts/:id') async deleteContact(@Headers('authorization') auth: string | undefined, @Param('id') id: string) {
    return this.svc.business.deleteContact(await this.svc.requireUser(auth), id);
  }
  @Post('workspaces/:id/crm/leads') async createLead(@Headers('authorization') auth: string | undefined, @Param('id') id: string, @Body() body: BodyDto) {
    return this.svc.business.createLead(await this.svc.requireUser(auth), id, body ?? {});
  }
  @Get('workspaces/:id/crm/leads') async listLeads(@Headers('authorization') auth: string | undefined, @Param('id') id: string) {
    return this.svc.business.listLeads(await this.svc.requireUser(auth), id);
  }
  @Patch('crm/leads/:id') async updateLead(@Headers('authorization') auth: string | undefined, @Param('id') id: string, @Body() body: BodyDto) {
    return this.svc.business.updateLead(await this.svc.requireUser(auth), id, body ?? {});
  }
  @Delete('crm/leads/:id') async deleteLead(@Headers('authorization') auth: string | undefined, @Param('id') id: string) {
    return this.svc.business.deleteLead(await this.svc.requireUser(auth), id);
  }
  @Post('workspaces/:id/crm/opportunities') async createOpportunity(@Headers('authorization') auth: string | undefined, @Param('id') id: string, @Body() body: BodyDto) {
    return this.svc.business.createOpportunity(await this.svc.requireUser(auth), id, body ?? {});
  }
  @Get('workspaces/:id/crm/opportunities') async listOpportunities(@Headers('authorization') auth: string | undefined, @Param('id') id: string) {
    return this.svc.business.listOpportunities(await this.svc.requireUser(auth), id);
  }
  @Patch('crm/opportunities/:id') async updateOpportunity(@Headers('authorization') auth: string | undefined, @Param('id') id: string, @Body() body: BodyDto) {
    return this.svc.business.updateOpportunity(await this.svc.requireUser(auth), id, body ?? {});
  }
  @Delete('crm/opportunities/:id') async deleteOpportunity(@Headers('authorization') auth: string | undefined, @Param('id') id: string) {
    return this.svc.business.deleteOpportunity(await this.svc.requireUser(auth), id);
  }
  @Post('workspaces/:id/crm/proposals') async createProposal(@Headers('authorization') auth: string | undefined, @Param('id') id: string, @Body() body: BodyDto) {
    return this.svc.business.createProposal(await this.svc.requireUser(auth), id, body ?? {});
  }
  @Get('workspaces/:id/crm/proposals') async listProposals(@Headers('authorization') auth: string | undefined, @Param('id') id: string) {
    return this.svc.business.listProposals(await this.svc.requireUser(auth), id);
  }
  @Get('crm/proposals/:id') async getProposal(@Headers('authorization') auth: string | undefined, @Param('id') id: string) {
    return this.svc.business.getProposal(await this.svc.requireUser(auth), id);
  }
  @Patch('crm/proposals/:id') async updateProposal(@Headers('authorization') auth: string | undefined, @Param('id') id: string, @Body() body: BodyDto) {
    return this.svc.business.updateProposal(await this.svc.requireUser(auth), id, body ?? {});
  }
  @Delete('crm/proposals/:id') async deleteProposal(@Headers('authorization') auth: string | undefined, @Param('id') id: string) {
    return this.svc.business.deleteProposal(await this.svc.requireUser(auth), id);
  }
  @Post('crm/proposals/:id/accept') async acceptProposal(@Headers('authorization') auth: string | undefined, @Param('id') id: string, @Body() body: BodyDto) {
    return this.svc.business.acceptProposal(await this.svc.requireUser(auth), id, body ?? {});
  }
  @Post('workspaces/:id/crm/follow-ups') async createFollowUp(@Headers('authorization') auth: string | undefined, @Param('id') id: string, @Body() body: BodyDto) {
    return this.svc.business.createFollowUp(await this.svc.requireUser(auth), id, body ?? {});
  }
  @Get('workspaces/:id/crm/follow-ups') async listFollowUps(@Headers('authorization') auth: string | undefined, @Param('id') id: string) {
    return this.svc.business.listFollowUps(await this.svc.requireUser(auth), id);
  }
  @Patch('crm/follow-ups/:id') async updateFollowUp(@Headers('authorization') auth: string | undefined, @Param('id') id: string, @Body() body: BodyDto) {
    return this.svc.business.updateFollowUp(await this.svc.requireUser(auth), id, body ?? {});
  }
  @Delete('crm/follow-ups/:id') async deleteFollowUp(@Headers('authorization') auth: string | undefined, @Param('id') id: string) {
    return this.svc.business.deleteFollowUp(await this.svc.requireUser(auth), id);
  }
  @Get('workspaces/:id/crm/report') async crmReport(@Headers('authorization') auth: string | undefined, @Param('id') id: string) {
    return this.svc.business.crmReport(await this.svc.requireUser(auth), id);
  }
  @Get('workspaces/:id/portal/projects') async portalProjects(@Headers('authorization') auth: string | undefined, @Param('id') id: string, @Query('clientId') clientId?: string) {
    return this.svc.business.portalProjects(await this.svc.requireUser(auth), id, clientId);
  }
  @Get('portal/projects/:id') async portalProject(@Headers('authorization') auth: string | undefined, @Param('id') id: string) {
    return this.svc.business.portalProject(await this.svc.requireUser(auth), id);
  }
  @Post('portal/projects/:id/requests') async portalRequest(@Headers('authorization') auth: string | undefined, @Param('id') id: string, @Body() body: BodyDto) {
    return this.svc.business.portalRequest(await this.svc.requireUser(auth), id, body ?? {});
  }
  @Post('portal/milestones/:id/approve') async portalApproveMilestone(@Headers('authorization') auth: string | undefined, @Param('id') id: string) {
    return this.svc.business.portalApproveMilestone(await this.svc.requireUser(auth), id);
  }
  @Get('workspaces/:id/portal/invoices') async portalInvoices(@Headers('authorization') auth: string | undefined, @Param('id') id: string, @Query('clientId') clientId?: string) {
    return this.svc.business.portalInvoices(await this.svc.requireUser(auth), id, clientId);
  }
  @Get('workspaces/:id/billing/plans') async listPlans(@Headers('authorization') auth: string | undefined, @Param('id') id: string) {
    return this.svc.business.listPlans(await this.svc.requireUser(auth), id);
  }
  @Post('workspaces/:id/billing/plans') async createPlan(@Headers('authorization') auth: string | undefined, @Param('id') id: string, @Body() body: BodyDto) {
    return this.svc.business.createPlan(await this.svc.requireUser(auth), id, body ?? {});
  }
  @Patch('billing/plans/:id') async updatePlan(@Headers('authorization') auth: string | undefined, @Param('id') id: string, @Body() body: BodyDto) {
    return this.svc.business.updatePlan(await this.svc.requireUser(auth), id, body ?? {});
  }
  @Delete('billing/plans/:id') async deletePlan(@Headers('authorization') auth: string | undefined, @Param('id') id: string) {
    return this.svc.business.deletePlan(await this.svc.requireUser(auth), id);
  }
  @Get('workspaces/:id/billing/subscription') async getSubscription(@Headers('authorization') auth: string | undefined, @Param('id') id: string) {
    return this.svc.business.getSubscription(await this.svc.requireUser(auth), id);
  }
  @Post('workspaces/:id/billing/subscribe') async subscribe(@Headers('authorization') auth: string | undefined, @Param('id') id: string, @Body() body: BodyDto) {
    return this.svc.business.subscribe(await this.svc.requireUser(auth), id, body ?? {});
  }
  @Post('workspaces/:id/billing/subscription/change') async changeSubscription(@Headers('authorization') auth: string | undefined, @Param('id') id: string, @Body() body: BodyDto) {
    return this.svc.business.changeSubscription(await this.svc.requireUser(auth), id, body ?? {});
  }
  @Post('workspaces/:id/billing/subscription/cancel') async cancelSubscription(@Headers('authorization') auth: string | undefined, @Param('id') id: string, @Body() body: BodyDto) {
    return this.svc.business.cancelSubscription(await this.svc.requireUser(auth), id, body ?? {});
  }
  @Get('workspaces/:id/billing/coupons') async listCoupons(@Headers('authorization') auth: string | undefined, @Param('id') id: string) {
    return this.svc.business.listCoupons(await this.svc.requireUser(auth), id);
  }
  @Post('workspaces/:id/billing/coupons') async createCoupon(@Headers('authorization') auth: string | undefined, @Param('id') id: string, @Body() body: BodyDto) {
    return this.svc.business.createCoupon(await this.svc.requireUser(auth), id, body ?? {});
  }
  @Delete('billing/coupons/:id') async deleteCoupon(@Headers('authorization') auth: string | undefined, @Param('id') id: string) {
    return this.svc.business.deleteCoupon(await this.svc.requireUser(auth), id);
  }
  @Get('workspaces/:id/billing/invoices') async listInvoices(@Headers('authorization') auth: string | undefined, @Param('id') id: string) {
    return this.svc.business.listInvoices(await this.svc.requireUser(auth), id);
  }
  @Post('workspaces/:id/billing/invoices') async createInvoice(@Headers('authorization') auth: string | undefined, @Param('id') id: string, @Body() body: BodyDto) {
    return this.svc.business.createInvoice(await this.svc.requireUser(auth), id, body ?? {});
  }
  @Get('billing/invoices/:id') async getInvoice(@Headers('authorization') auth: string | undefined, @Param('id') id: string) {
    return this.svc.business.getInvoice(await this.svc.requireUser(auth), id);
  }
  @Patch('billing/invoices/:id') async updateInvoice(@Headers('authorization') auth: string | undefined, @Param('id') id: string, @Body() body: BodyDto) {
    return this.svc.business.updateInvoice(await this.svc.requireUser(auth), id, body ?? {});
  }
  @Post('billing/invoices/:id/payments') async recordPayment(@Headers('authorization') auth: string | undefined, @Param('id') id: string, @Body() body: BodyDto) {
    return this.svc.business.recordPayment(await this.svc.requireUser(auth), id, body ?? {});
  }
  @Get('workspaces/:id/billing/payments') async listPayments(@Headers('authorization') auth: string | undefined, @Param('id') id: string) {
    return this.svc.business.listPayments(await this.svc.requireUser(auth), id);
  }
  @Post('workspaces/:id/billing/checkout') async billingCheckout(@Headers('authorization') auth: string | undefined, @Param('id') id: string, @Body() body: BodyDto) {
    return this.svc.business.checkout(await this.svc.requireUser(auth), id, body ?? {});
  }
  @Get('workspaces/:id/reports/summary') async reportSummary(@Headers('authorization') auth: string | undefined, @Param('id') id: string, @Query() query: Record<string, string | undefined>) {
    return this.svc.business.reportSummary(await this.svc.requireUser(auth), id, query);
  }
  @Get('workspaces/:id/reports/export') async reportExport(@Headers('authorization') auth: string | undefined, @Param('id') id: string, @Query() query: Record<string, string | undefined>) {
    return this.svc.business.reportExport(await this.svc.requireUser(auth), id, query);
  }

  // Phase 6: collaboration chat + automation
  @Post('workspaces/:id/channels') async createChannel(@Headers('authorization') auth: string | undefined, @Param('id') id: string, @Body() body: BodyDto) {
    return this.svc.collab.createChannel(await this.svc.requireUser(auth), id, body ?? {});
  }
  @Get('workspaces/:id/channels') async listChannels(@Headers('authorization') auth: string | undefined, @Param('id') id: string) {
    return this.svc.collab.listChannels(await this.svc.requireUser(auth), id);
  }
  @Post('workspaces/:id/channels/direct') async createDirectChannel(@Headers('authorization') auth: string | undefined, @Param('id') id: string, @Body() body: BodyDto) {
    return this.svc.collab.createDirectChannel(await this.svc.requireUser(auth), id, body ?? {});
  }
  @Get('channels/:id') async getChannel(@Headers('authorization') auth: string | undefined, @Param('id') id: string) {
    return this.svc.collab.getChannel(await this.svc.requireUser(auth), id);
  }
  @Patch('channels/:id') async updateChannel(@Headers('authorization') auth: string | undefined, @Param('id') id: string, @Body() body: BodyDto) {
    return this.svc.collab.updateChannel(await this.svc.requireUser(auth), id, body ?? {});
  }
  @Delete('channels/:id') async deleteChannel(@Headers('authorization') auth: string | undefined, @Param('id') id: string) {
    return this.svc.collab.deleteChannel(await this.svc.requireUser(auth), id);
  }
  @Post('channels/:id/members') async addChannelMember(@Headers('authorization') auth: string | undefined, @Param('id') id: string, @Body() body: BodyDto) {
    return this.svc.collab.addChannelMember(await this.svc.requireUser(auth), id, body ?? {});
  }
  @Get('channels/:id/messages') async listMessages(@Headers('authorization') auth: string | undefined, @Param('id') id: string, @Query() query: Record<string, string | undefined>) {
    return this.svc.collab.listMessages(await this.svc.requireUser(auth), id, query);
  }
  @Post('channels/:id/messages') async createMessage(@Headers('authorization') auth: string | undefined, @Param('id') id: string, @Body() body: BodyDto) {
    return this.svc.collab.createMessage(await this.svc.requireUser(auth), id, body ?? {});
  }
  @Patch('messages/:id') async updateMessage(@Headers('authorization') auth: string | undefined, @Param('id') id: string, @Body() body: BodyDto) {
    return this.svc.collab.updateMessage(await this.svc.requireUser(auth), id, body ?? {});
  }
  @Delete('messages/:id') async deleteMessage(@Headers('authorization') auth: string | undefined, @Param('id') id: string) {
    return this.svc.collab.deleteMessage(await this.svc.requireUser(auth), id);
  }
  @Post('messages/:id/reactions') async toggleReaction(@Headers('authorization') auth: string | undefined, @Param('id') id: string, @Body() body: BodyDto) {
    return this.svc.collab.toggleReaction(await this.svc.requireUser(auth), id, body ?? {});
  }
  @Post('messages/:id/pin') async pinMessage(@Headers('authorization') auth: string | undefined, @Param('id') id: string) {
    return this.svc.collab.pinMessage(await this.svc.requireUser(auth), id);
  }
  @Get('workspaces/:id/chat/search') async searchMessages(@Headers('authorization') auth: string | undefined, @Param('id') id: string, @Query() query: Record<string, string | undefined>) {
    return this.svc.collab.searchMessages(await this.svc.requireUser(auth), id, query);
  }
  @Get('workspaces/:id/chat/stream') async chatStream(
    @Headers('authorization') auth: string | undefined, @Param('id') id: string,
    @Req() req: { on: (event: string, cb: () => void) => void },
    @Res() res: { setHeader: (k: string, v: string) => void; write: (chunk: string) => void; end: () => void; flushHeaders?: () => void },
  ) {
    const user = await this.svc.requireUser(auth);
    await this.svc.collab.authorizeStream(user, id);
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();
    const send = (event: string, data: unknown) => {
      try { res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); } catch { /* client gone */ }
    };
    send('ready', { workspaceId: id });
    const unsubscribe = this.svc.collab.subscribe(id, user.id, send);
    const heartbeat = setInterval(() => { try { res.write(': heartbeat\n\n'); } catch { /* client gone */ } }, 25_000);
    req.on('close', () => { clearInterval(heartbeat); unsubscribe(); });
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


  // Webhooks are authenticated by provider signature/secret, not by user JWT.
  @Post('webhooks/github') async githubWebhook(@Req() req: { rawBody?: Buffer; headers: Record<string, string | undefined> }) {
    return this.svc.handleGithubWebhook(req.rawBody ?? Buffer.alloc(0), req.headers);
  }
  @Post('webhooks/gitlab') async gitlabWebhook(@Req() req: { rawBody?: Buffer; headers: Record<string, string | undefined> }) {
    return this.svc.handleGitlabWebhook(req.rawBody ?? Buffer.alloc(0), req.headers);
  }
  @Post('webhooks/stripe') async stripeWebhook(@Req() req: { rawBody?: Buffer; headers: Record<string, string | undefined> }) {
    return this.svc.business.stripeWebhook(req.rawBody ?? Buffer.alloc(0), req.headers);
  }
}
