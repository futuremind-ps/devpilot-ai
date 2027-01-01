import { Body, Controller, Delete, Get, Headers, Param, Patch, Post, Req, Res } from '@nestjs/common';
import { DevPilotService } from '../devpilot.service';
import { type BodyDto } from './shared';

/** AI providers, code reviews, project drafts, documents/RAG, conversations.
 *  Phase 10 split of the former 212-route DevPilotController: routes,
 *  methods and response shapes are preserved verbatim; tenant + RBAC
 *  checks live in the service layer. */
@Controller('api/v1')
export class AiController {
  constructor(private readonly svc: DevPilotService) {}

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

  // Phase 10 (W7): SSE chat stream. Contract (W3 web client):
  // POST {conversationId, content} -> `data: {"delta": "..."}` chunks,
  // then `data: {"done": true, ...}` or `data: {"error": {code, message}}`.
  // Pre-flight failures (auth, tenant, ai_not_configured, quota) return
  // the normal JSON error envelope before any SSE header is sent, so the
  // client can fall back to the regular messages endpoint. User+assistant
  // messages are persisted server-side; client disconnect aborts the
  // provider stream via AbortSignal.
  @Post('workspaces/:id/ai/chat/stream') async streamAiChat(
    @Headers('authorization') auth: string | undefined, @Param('id') id: string,
    @Body() body: BodyDto,
    @Req() req: { on: (event: string, cb: () => void) => void },
    @Res() res: {
      setHeader: (k: string, v: string) => void; write: (chunk: string) => void;
      end: () => void; flushHeaders?: () => void; headersSent?: boolean; statusCode?: number;
      on?: (event: string, cb: () => void) => void; writableEnded?: boolean;
    },
  ) {
    const user = await this.svc.requireUser(auth);
    const prepared = await this.svc.ai.prepareChatStream(user, id, body ?? {});
    res.statusCode = 200;
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();
    const abort = new AbortController();
    // Client disconnect: res 'close' is the reliable signal for a POST
    // whose body was already consumed (req 'close' may not fire again).
    req.on('close', () => { if (!res.writableEnded) abort.abort(); });
    res.on?.('close', () => { if (!res.writableEnded) abort.abort(); });
    const heartbeat = setInterval(() => {
      try { res.write(': heartbeat\n\n'); } catch { abort.abort(); }
    }, 15_000);
    try {
      await this.svc.ai.runChatStream(user, prepared, (event) => {
        try { res.write(`data: ${JSON.stringify(event)}\n\n`); } catch { abort.abort(); }
      }, abort.signal);
    } finally {
      clearInterval(heartbeat);
      try { res.end(); } catch { /* client already gone */ }
    }
  }
}
