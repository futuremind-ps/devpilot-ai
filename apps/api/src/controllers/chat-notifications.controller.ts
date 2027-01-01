import { Body, Controller, Delete, Get, Headers, Param, Patch, Post, Query, Req, Res } from '@nestjs/common';
import { DevPilotService } from '../devpilot.service';
import { type BodyDto } from './shared';

/** Chat channels/messages/SSE, notifications, push devices.
 *  Phase 10 split of the former 212-route DevPilotController: routes,
 *  methods and response shapes are preserved verbatim; tenant + RBAC
 *  checks live in the service layer. */
@Controller('api/v1')
export class ChatNotificationsController {
  constructor(private readonly svc: DevPilotService) {}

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
}
