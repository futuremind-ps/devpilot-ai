import { Body, Controller, Delete, Get, Headers, Param, Post, Query, Req, Res } from '@nestjs/common';
import { DevPilotService } from '../devpilot.service';
import { type BodyDto, type AuthReq, type AuthRes, authCtx, sendAuth } from './shared';

/** Authentication, sessions, MFA, OAuth, passkeys status, invitation accept.
 *  Phase 10 split of the former 212-route DevPilotController: routes,
 *  methods and response shapes are preserved verbatim; tenant + RBAC
 *  checks live in the service layer. */
@Controller('api/v1')
export class AuthController {
  constructor(private readonly svc: DevPilotService) {}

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

  // Personal data export (Phase 10): authenticated JSON download of the
  // caller's own data only; see DevPilotService.exportMyData.
  @Get('auth/me/export') async exportMe(@Headers('authorization') auth?: string) {
    return this.svc.exportMyData(await this.svc.requireUser(auth));
  }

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

  // Passkeys/WebAuthn (Phase 10): real registration/assertion verification
  // (docs/phase10-passkeys.md). Contract: docs/phase10-web-mobile.md.
  @Get('auth/passkeys/status') async passkeysStatus() { return this.svc.passkeysStatus(); }

  @Post('auth/passkeys/options') async passkeyRegisterOptions(
    @Headers('authorization') auth: string | undefined, @Body() body: BodyDto,
  ) {
    return this.svc.passkeyRegisterOptions(await this.svc.requireUser(auth), body ?? {});
  }

  // Legacy Phase 9 path kept as an alias of the registration options call.
  @Post('auth/passkeys/register/options') async passkeysOptionsLegacy(
    @Headers('authorization') auth: string | undefined, @Body() body: BodyDto,
  ) {
    return this.svc.passkeyRegisterOptions(await this.svc.requireUser(auth), body ?? {});
  }

  @Post('auth/passkeys/verify') async passkeyRegisterVerify(
    @Headers('authorization') auth: string | undefined, @Body() body: BodyDto,
  ) {
    return this.svc.passkeyRegisterVerify(await this.svc.requireUser(auth), body ?? {});
  }

  @Get('auth/passkeys') async passkeyList(@Headers('authorization') auth?: string) {
    return this.svc.passkeyList(await this.svc.requireUser(auth));
  }

  @Delete('auth/passkeys/:id') async passkeyDelete(
    @Headers('authorization') auth: string | undefined, @Param('id') id: string,
  ) {
    return this.svc.passkeyDelete(await this.svc.requireUser(auth), id);
  }

  @Post('auth/passkeys/login/options') async passkeyLoginOptions(@Body() body: BodyDto) {
    return this.svc.passkeyLoginOptions(body ?? {});
  }

  @Post('auth/passkeys/login/verify') async passkeyLoginVerify(
    @Body() body: BodyDto, @Req() req: AuthReq, @Res({ passthrough: true }) res: AuthRes,
  ) {
    return sendAuth(res, await this.svc.passkeyLoginVerify(body ?? {}, authCtx(req)));
  }

  @Post('invitations/accept') async acceptInvitation(@Headers('authorization') auth: string | undefined, @Body() body: BodyDto) {
    return this.svc.acceptInvitation(await this.svc.requireUser(auth), body ?? {});
  }
}
