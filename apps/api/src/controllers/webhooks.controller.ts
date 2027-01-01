import { Controller, Post, Req } from '@nestjs/common';
import { DevPilotService } from '../devpilot.service';

/** Provider webhooks (signature-authenticated, no user JWT).
 *  Phase 10 split of the former 212-route DevPilotController: routes,
 *  methods and response shapes are preserved verbatim; tenant + RBAC
 *  checks live in the service layer. */
@Controller('api/v1')
export class WebhooksController {
  constructor(private readonly svc: DevPilotService) {}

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
