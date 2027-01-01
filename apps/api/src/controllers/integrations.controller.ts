import { Body, Controller, Delete, Get, Headers, HttpException, Param, Patch, Post, Query, Req } from '@nestjs/common';
import { DevPilotService } from '../devpilot.service';
import { GithubInstallationService } from '../github-installations';
import { runWithSystemContext } from '../prisma-store';
import { type BodyDto } from './shared';

/** GitHub/GitLab import + repositories, GitHub App status, push test-send.
 *  Phase 10 split of the former 212-route DevPilotController: routes,
 *  methods and response shapes are preserved verbatim; tenant + RBAC
 *  checks live in the service layer. */
@Controller('api/v1')
export class IntegrationsController {
  /** Phase 10 (W7): installation mapping service; shares the store and
   *  the tenant/RBAC gate + audit via AiService passthroughs. One
   *  instance per controller so the GitHub token cache persists. */
  private readonly githubInstallations: GithubInstallationService;

  constructor(private readonly svc: DevPilotService) {
    this.githubInstallations = new GithubInstallationService(
      svc.store,
      (userId, workspaceId, permission) => svc.ai.requireWorkspacePermission(userId, workspaceId, permission),
      (workspaceId, actorId, action, entityType, entityId, metadata) =>
        svc.ai.writeAudit(workspaceId, actorId, action, entityType, entityId, metadata),
    );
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

  // Phase 9 merge: GitHub App status + installation repositories.
  @Get('workspaces/:id/integrations/github-app/status') async githubAppStatus(
    @Headers('authorization') auth: string | undefined, @Param('id') id: string,
  ) {
    const status = await this.svc.githubAppStatus(await this.svc.requireUser(auth), id);
    // Phase 10 (W7): installation->workspace binding is persisted
    // (GithubInstallation); the pre-Phase-10 'not_persisted_yet' marker
    // from the service is superseded here.
    return { ...status, installationBinding: 'persisted' };
  }

  // Phase 10 (W7): GitHub App installation mapping (owner/admin only).
  @Get('workspaces/:id/integrations/github-app/installations') async listGithubInstallations(
    @Headers('authorization') auth: string | undefined, @Param('id') id: string,
  ) {
    return this.githubInstallations.listInstallations(await this.svc.requireUser(auth), id);
  }

  @Post('workspaces/:id/integrations/github-app/installations') async linkGithubInstallation(
    @Headers('authorization') auth: string | undefined, @Param('id') id: string, @Body() body: BodyDto,
  ) {
    return this.githubInstallations.linkInstallation(await this.svc.requireUser(auth), id, body ?? {});
  }

  @Delete('workspaces/:id/integrations/github-app/installations/:installationId')
  async unlinkGithubInstallation(
    @Headers('authorization') auth: string | undefined, @Param('id') id: string,
    @Param('installationId') installationId: string,
  ) {
    return this.githubInstallations.unlinkInstallation(await this.svc.requireUser(auth), id, installationId);
  }

  @Patch('workspaces/:id/integrations/github-app/installations/:installationId')
  async updateGithubInstallationSelection(
    @Headers('authorization') auth: string | undefined, @Param('id') id: string,
    @Param('installationId') installationId: string, @Body() body: BodyDto,
  ) {
    return this.githubInstallations.updateSelection(
      await this.svc.requireUser(auth), id, installationId, body ?? {});
  }

  @Post('workspaces/:id/integrations/github-app/installations/:installationId/sync')
  async syncGithubInstallation(
    @Headers('authorization') auth: string | undefined, @Param('id') id: string,
    @Param('installationId') installationId: string, @Body() body: BodyDto,
  ) {
    return this.githubInstallations.syncInstallation(
      await this.svc.requireUser(auth), id, installationId, body ?? {});
  }

  // GitHub App webhook: signature-authenticated, no user JWT. Point the
  // GitHub App webhook URL at /api/v1/github/webhook (the legacy repo
  // webhook stays at /api/v1/webhooks/github).
  @Post('github/webhook') async githubAppWebhook(
    @Req() req: { rawBody?: Buffer; headers: Record<string, string | undefined> },
  ) {
    return this.githubInstallations.handleWebhook(req.rawBody ?? Buffer.alloc(0), req.headers);
  }

  @Get('workspaces/:id/integrations/github-app/installations/:installationId/repositories')
  async githubAppInstallationRepos(
    @Headers('authorization') auth: string | undefined, @Param('id') id: string,
    @Param('installationId') installationId: string,
  ) {
    const user = await this.svc.requireUser(auth);
    // Phase 10 (W7): an installation bound to ANOTHER workspace is
    // invisible here (404, no leak). Unbound or own-workspace
    // installations keep the pre-existing listing behaviour.
    const bound = await runWithSystemContext(() =>
      this.svc.store.findGithubInstallationByInstallationId(installationId));
    if (bound && bound.workspaceId !== id) {
      throw new HttpException({ error: { code: 'not_found', message: 'installation not found' } }, 404);
    }
    return this.svc.githubAppInstallationRepos(user, id, installationId);
  }

  // Phase 9 merge: Expo push test-send to the admin's own devices.
  @Post('workspaces/:id/integrations/push/test-send') async pushTestSend(
    @Headers('authorization') auth: string | undefined, @Param('id') id: string, @Body() body: BodyDto,
  ) {
    return this.svc.pushTestSend(await this.svc.requireUser(auth), id, body ?? {});
  }
}
