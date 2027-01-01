import { randomUUID } from 'node:crypto';
import type {
  AiCodeReview, AiConversation, AiDocument, AiFeature, AiFeatureModels, AiMessage,
  AiProjectDraft, AiProvider, AiProviderKind, AiUsageSummary, CodeReviewFinding,
  FindingSeverity, KnowledgeCitation, Project, ProjectPlan, Task, TaskPriority, WorkspaceRole,
} from '@devpilot/shared';
import {
  UNTRUSTED_SYSTEM_RULE, aiEncryptionConfigured, assertSafeBaseUrl,
  chunkText, cosineSimilarity, decryptApiKey, encryptApiKey, localEmbedding, parseJsonLoose,
  redactSecrets, resolveBaseUrl, staticCodeReview, wrapUntrusted,
  type AiCallConfig, type ChatMessage,
} from './ai-core';
import type { AiChunkRecord, AiProviderRecord, Store, UserRecord } from './store';
import { runWithSystemContext } from './prisma-store';
import {
  AiRoutingError, chatWithFallback, embeddingsWithFallback, orderCandidates,
  streamChatWithFallback, type ProviderCandidate, type RoutingAttempt,
} from './ai-routing';
import { RAG_SYSTEM_RULE, bm25Scores, buildRagContext } from './rag/search';
import { isSupportedEmbeddingDimension } from './rag/pgvector';
import type { RagChunk } from './rag/types';
import { HttpException } from '@nestjs/common';

// Same error envelope as DevPilotService.fail (kept local to avoid a cycle).
function fail(status: number, code: string, message: string): never {
  throw new HttpException({ error: { code, message } }, status);
}

const now = () => new Date().toISOString();
const KINDS: AiProviderKind[] = ['openai', 'anthropic', 'gemini', 'ollama', 'openai-compatible'];
const FEATURES: AiFeature[] = ['chat', 'code_review', 'project_manager', 'embeddings'];
const SEVERITIES: FindingSeverity[] = ['critical', 'high', 'medium', 'low', 'info'];

type Gate = (userId: string, workspaceId: string, permission: string) => Promise<WorkspaceRole>;
type Audit = (workspaceId: string | null, actorId: string | null, action: string, entityType: string, entityId: string | null, metadata?: Record<string, unknown>) => Promise<void>;

const str = (v: unknown, field: string, max: number): string => {
  if (typeof v !== 'string' || !v.trim() || v.length > max) fail(400, 'validation', `${field} is required (max ${max} chars)`);
  return (v as string).trim();
};
const optNum = (v: unknown, field: string, min: number, max: number): number | undefined => {
  if (v === undefined) return undefined;
  if (typeof v !== 'number' || !Number.isFinite(v) || v < min || v > max) fail(400, 'validation', `${field} must be a number between ${min} and ${max}`);
  return v as number;
};
const optNullableNum = (v: unknown, field: string, min: number, max: number): number | null | undefined => {
  if (v === undefined) return undefined;
  if (v === null) return null;
  return optNum(v, field, min, max);
};

function publicProvider(p: AiProviderRecord): AiProvider {
  const { apiKeyEnc, ...rest } = p;
  return { ...rest, hasKey: Boolean(apiKeyEnc) };
}

interface ResolvedProvider { record: AiProviderRecord; cfg: AiCallConfig }

/**
 * Phase 4 AI service. Honest-by-design: features that need a model return
 * 503 ai_not_configured when no usable provider exists; deterministic parts
 * (static code review, local-hash knowledge search, extractive answers)
 * work without a key and are labelled as such. Nothing is auto-applied.
 */
export class AiService {
  constructor(
    private readonly store: Store,
    private readonly gate: Gate,
    private readonly audit: Audit,
  ) {}

  /** Phase 10 RLS lane: initial by-id lookup to discover an entity's
   *  workspace before the membership gate can bind a tenant context.
   *  Explicit system lane; every caller gates on the discovered
   *  workspaceId immediately after (404 for non-members) before exposing
   *  anything — same pattern as DevPilotService.byId. */
  private async byId<T>(fn: () => Promise<T>): Promise<T> {
    return runWithSystemContext(fn);
  }

  /** Phase 10 (W7): shared tenant/RBAC gate + audit for the GitHub
   *  installation service, which lives outside DevPilotService. Same
   *  semantics as every AiService method: non-members 404, members
   *  without the permission 403, tenant context bound after the gate. */
  async requireWorkspacePermission(userId: string, workspaceId: string, permission: string) {
    return this.gate(userId, workspaceId, permission);
  }
  async writeAudit(workspaceId: string | null, actorId: string | null, action: string,
    entityType: string, entityId: string | null, metadata?: Record<string, unknown>) {
    return this.audit(workspaceId, actorId, action, entityType, entityId, metadata);
  }

  // ------------------------------------------------------------ providers

  private parseModels(v: unknown, existing: AiFeatureModels = {}): AiFeatureModels {
    if (v === undefined) return existing;
    if (!v || typeof v !== 'object' || Array.isArray(v)) fail(400, 'validation', 'models must be an object');
    const out: AiFeatureModels = { ...existing };
    for (const f of FEATURES) {
      const val = (v as Record<string, unknown>)[f];
      if (val === undefined) continue;
      if (val === null || val === '') { delete out[f]; continue; }
      if (typeof val !== 'string' || val.length > 200) fail(400, 'validation', `models.${f} must be a string (max 200 chars)`);
      out[f] = val.trim();
    }
    return out;
  }

  private encryptKeyOrFail(apiKey: string): { apiKeyEnc: string; keyLast4: string } {
    if (!aiEncryptionConfigured()) {
      fail(400, 'ai_encryption_not_configured',
        'AI_ENCRYPTION_KEY is not configured on the server; refusing to store an API key without encryption at rest');
    }
    return { apiKeyEnc: encryptApiKey(apiKey), keyLast4: apiKey.slice(-4) };
  }

  async listProviders(user: UserRecord, workspaceId: string) {
    await this.gate(user.id, workspaceId, 'ai:read');
    const providers = await this.store.listAiProviders(workspaceId);
    return {
      providers: providers.map(publicProvider),
      encryptionConfigured: aiEncryptionConfigured(),
      usage: await this.usageSummary(workspaceId),
    };
  }

  async createProvider(user: UserRecord, workspaceId: string, body: Record<string, unknown>) {
    await this.gate(user.id, workspaceId, 'ai:manage');
    const kind = KINDS.includes(body?.kind as AiProviderKind) ? body.kind as AiProviderKind
      : fail(400, 'validation', `kind must be one of: ${KINDS.join(', ')}`);
    const baseUrl = typeof body?.baseUrl === 'string' && body.baseUrl.trim() ? body.baseUrl.trim() : null;
    if (baseUrl) { try { assertSafeBaseUrl(kind as AiProviderKind, baseUrl); } catch (e) { fail(400, 'validation', (e as Error).message); } }
    let apiKeyEnc: string | null = null; let keyLast4: string | null = null;
    if (typeof body?.apiKey === 'string' && body.apiKey.trim()) {
      ({ apiKeyEnc, keyLast4 } = this.encryptKeyOrFail(body.apiKey.trim()));
    }
    const record: AiProviderRecord = {
      id: randomUUID(), workspaceId,
      name: str(body?.name, 'name', 120),
      kind: kind as AiProviderKind, baseUrl,
      models: this.parseModels(body?.models),
      temperature: optNum(body?.temperature, 'temperature', 0, 2) ?? 0.2,
      maxTokens: Math.round(optNum(body?.maxTokens, 'maxTokens', 64, 200_000) ?? 2048),
      monthlyTokenLimit: optNullableNum(body?.monthlyTokenLimit, 'monthlyTokenLimit', 1, 1e12) ?? null,
      monthlyCostLimitUsd: optNullableNum(body?.monthlyCostLimitUsd, 'monthlyCostLimitUsd', 0, 1e9) ?? null,
      inputCostPer1k: optNum(body?.inputCostPer1k, 'inputCostPer1k', 0, 10_000) ?? 0,
      outputCostPer1k: optNum(body?.outputCostPer1k, 'outputCostPer1k', 0, 10_000) ?? 0,
      isActive: body?.isActive !== false,
      apiKeyEnc, keyLast4, createdAt: now(), updatedAt: now(),
    };
    await this.store.createAiProvider(record);
    await this.audit(workspaceId, user.id, 'ai.provider.create', 'ai_provider', record.id, { name: record.name, kind: record.kind, hasKey: Boolean(apiKeyEnc) });
    return { provider: publicProvider(record) };
  }

  private async providerFor(user: UserRecord, id: string, permission: string): Promise<AiProviderRecord> {
    const record = await this.byId(() => this.store.findAiProvider(id));
    if (!record) fail(404, 'not_found', 'AI provider not found');
    await this.gate(user.id, record!.workspaceId, permission);
    return record!;
  }

  async updateProvider(user: UserRecord, id: string, body: Record<string, unknown>) {
    const record = await this.providerFor(user, id, 'ai:manage');
    if (body?.name !== undefined) record.name = str(body.name, 'name', 120);
    if (body?.kind !== undefined) {
      if (!KINDS.includes(body.kind as AiProviderKind)) fail(400, 'validation', `kind must be one of: ${KINDS.join(', ')}`);
      record.kind = body.kind as AiProviderKind;
    }
    if (body?.baseUrl !== undefined) {
      record.baseUrl = typeof body.baseUrl === 'string' && body.baseUrl.trim() ? body.baseUrl.trim() : null;
      if (record.baseUrl) { try { assertSafeBaseUrl(record.kind, record.baseUrl); } catch (e) { fail(400, 'validation', (e as Error).message); } }
    }
    record.models = this.parseModels(body?.models, record.models);
    record.temperature = optNum(body?.temperature, 'temperature', 0, 2) ?? record.temperature;
    const mt = optNum(body?.maxTokens, 'maxTokens', 64, 200_000);
    if (mt !== undefined) record.maxTokens = Math.round(mt);
    const tl = optNullableNum(body?.monthlyTokenLimit, 'monthlyTokenLimit', 1, 1e12);
    if (tl !== undefined) record.monthlyTokenLimit = tl;
    const cl = optNullableNum(body?.monthlyCostLimitUsd, 'monthlyCostLimitUsd', 0, 1e9);
    if (cl !== undefined) record.monthlyCostLimitUsd = cl;
    record.inputCostPer1k = optNum(body?.inputCostPer1k, 'inputCostPer1k', 0, 10_000) ?? record.inputCostPer1k;
    record.outputCostPer1k = optNum(body?.outputCostPer1k, 'outputCostPer1k', 0, 10_000) ?? record.outputCostPer1k;
    if (typeof body?.isActive === 'boolean') record.isActive = body.isActive;
    if (typeof body?.apiKey === 'string' && body.apiKey.trim()) {
      const enc = this.encryptKeyOrFail(body.apiKey.trim());
      record.apiKeyEnc = enc.apiKeyEnc; record.keyLast4 = enc.keyLast4;
    } else if (body?.apiKey === null) {
      record.apiKeyEnc = null; record.keyLast4 = null;
    }
    record.updatedAt = now();
    await this.store.updateAiProvider(record);
    await this.audit(record.workspaceId, user.id, 'ai.provider.update', 'ai_provider', record.id, { name: record.name });
    return { provider: publicProvider(record) };
  }

  async deleteProvider(user: UserRecord, id: string) {
    const record = await this.providerFor(user, id, 'ai:manage');
    await this.store.deleteAiProvider(id);
    await this.audit(record.workspaceId, user.id, 'ai.provider.delete', 'ai_provider', id, { name: record.name });
    return { deleted: true };
  }

  // ------------------------------------------------------- usage / quotas

  private monthStart(): string {
    const d = new Date();
    return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1)).toISOString();
  }

  async usageSummary(workspaceId: string): Promise<AiUsageSummary> {
    const rows = await this.store.listAiUsage(workspaceId, this.monthStart());
    const byFeature: AiUsageSummary['byFeature'] = {};
    let monthTokens = 0; let monthCostUsd = 0;
    for (const r of rows) {
      const tokens = r.inputTokens + r.outputTokens;
      monthTokens += tokens; monthCostUsd += r.costUsd;
      const f = byFeature[r.feature] ?? { tokens: 0, costUsd: 0, calls: 0 };
      f.tokens += tokens; f.costUsd += r.costUsd; f.calls += 1;
      byFeature[r.feature] = f;
    }
    return { monthTokens, monthCostUsd: Math.round(monthCostUsd * 1e6) / 1e6, byFeature };
  }

  // ------------------------------------------------- provider routing (W7)
  // Phase 10: every chat/embeddings path goes through ai-routing
  // (priority order = provider creation order, per-feature model,
  // quota-aware skips, retry + fallback on retryable errors, timeout,
  // cancellation). Usage/cost is recorded for the WINNING provider only;
  // failed attempts are audited (codes only, never keys/prompts).

  private aiTimeoutMs(): number {
    const v = Number(process.env.AI_PROVIDER_TIMEOUT_MS);
    return Number.isFinite(v) && v > 0 ? Math.min(v, 600_000) : 60_000;
  }
  private aiMaxRetries(): number {
    const v = Number(process.env.AI_PROVIDER_MAX_RETRIES);
    return Number.isFinite(v) && v >= 0 ? Math.min(Math.floor(v), 5) : 1;
  }

  private async providerCandidates(workspaceId: string, feature: AiFeature): Promise<{
    candidates: ProviderCandidate[]; records: Map<string, AiProviderRecord>;
  }> {
    const providers = await this.store.listAiProviders(workspaceId);
    const needsUsage = providers.some((r) => r.monthlyTokenLimit !== null || r.monthlyCostLimitUsd !== null);
    const usage = needsUsage ? await this.usageSummary(workspaceId) : null;
    const records = new Map<string, AiProviderRecord>();
    const candidates: ProviderCandidate[] = providers.map((record, index) => {
      records.set(record.id, record);
      let apiKey: string | null = null;
      let skipReason: string | undefined;
      if (record.apiKeyEnc) {
        try { apiKey = decryptApiKey(record.apiKeyEnc); }
        catch { skipReason = 'ai_key_decrypt_failed'; }
      } else if (record.kind !== 'ollama') {
        skipReason = 'no_api_key';
      }
      if (!skipReason && usage && record.monthlyCostLimitUsd !== null
        && usage.monthCostUsd >= record.monthlyCostLimitUsd) {
        skipReason = 'monthly_cost_quota_exhausted';
      }
      return {
        id: record.id, kind: record.kind, baseUrl: record.baseUrl, apiKey,
        models: record.models, temperature: record.temperature,
        maxTokens: record.maxTokens, priority: index, isActive: record.isActive,
        monthlyTokenLimit: record.monthlyTokenLimit,
        usedTokensThisMonth: usage?.monthTokens ?? 0,
        ...(skipReason ? { skipReason } : {}),
      };
    });
    return { candidates, records };
  }

  /** Eligible (non-skipped) candidates for a feature, routing-ordered. */
  private eligible(candidates: ProviderCandidate[], feature: AiFeature) {
    return orderCandidates(candidates, feature).filter((o) => !o.skipReason);
  }

  /**
   * Pre-flight for paths that must fail before doing work (chat, stream):
   * distinguishes not-configured (503) from quota-exhausted (429) and
   * undecryptable keys (503), preserving the pre-Phase-10 error codes.
   */
  private assertEligible(candidates: ProviderCandidate[], feature: AiFeature): void {
    const ordered = orderCandidates(candidates, feature);
    if (ordered.some((o) => !o.skipReason)) return;
    const skips = ordered.map((o) => o.skipReason ?? '');
    if (skips.some((c) => c === 'monthly_quota_exhausted' || c === 'monthly_cost_quota_exhausted')) {
      fail(429, 'ai_quota_exceeded', 'Monthly AI token/cost limit reached for every configured provider');
    }
    if (skips.length && skips.every((c) => c === 'ai_key_decrypt_failed')) {
      fail(503, 'ai_key_decrypt_failed', 'Stored AI API key cannot be decrypted (check AI_ENCRYPTION_KEY)');
    }
    fail(503, 'ai_not_configured',
      `No active AI provider with a model for "${feature}" (and an API key, unless ollama) is configured for this workspace`);
  }

  private mapRoutingError(e: unknown): never {
    if (e instanceof AiRoutingError) {
      if (e.code === 'ai_not_configured') {
        const quota = e.attempts.some((a) => a.code === 'monthly_quota_exhausted'
          || a.code === 'monthly_cost_quota_exhausted');
        if (quota) fail(429, 'ai_quota_exceeded', 'Monthly AI token/cost limit reached for every configured provider');
        fail(503, 'ai_not_configured', e.message);
      }
      if (e.code === 'ai_streaming_unsupported') fail(503, e.code, e.message);
      if (e.code === 'ai_cancelled') fail(499, e.code, 'AI request cancelled');
      fail(e.code === 'ai_provider_rate_limited' ? 429 : 502, e.code, e.message);
    }
    throw e;
  }

  private async auditAttempts(workspaceId: string, userId: string, feature: AiFeature,
    attempts: RoutingAttempt[]): Promise<void> {
    const failed = attempts.filter((a) => !a.ok && a.code
      && !a.code.startsWith('no_model') && a.code !== 'inactive' && a.code !== 'no_api_key');
    if (!failed.length) return;
    await this.audit(workspaceId, userId, 'ai.provider_fallback', 'ai_provider', null, {
      feature,
      attempts: attempts.map((a) => ({ providerId: a.providerId, model: a.model, ok: a.ok, code: a.code ?? null })),
    });
  }

  private resolvedFor(records: Map<string, AiProviderRecord>, providerId: string, model: string,
    candidates: ProviderCandidate[]): ResolvedProvider {
    const record = records.get(providerId)!;
    const candidate = candidates.find((c) => c.id === providerId);
    return {
      record,
      cfg: {
        kind: record.kind, baseUrl: record.baseUrl, apiKey: candidate?.apiKey ?? null,
        model, temperature: record.temperature, maxTokens: record.maxTokens,
      },
    };
  }

  private async recordUsage(user: UserRecord, workspaceId: string, feature: AiFeature,
    resolved: ResolvedProvider, inputTokens: number, outputTokens: number, latencyMs: number): Promise<void> {
    const costUsd = (inputTokens / 1000) * resolved.record.inputCostPer1k
      + (outputTokens / 1000) * resolved.record.outputCostPer1k;
    await this.store.createAiUsage({
      id: randomUUID(), workspaceId, userId: user.id, providerId: resolved.record.id,
      providerKind: resolved.record.kind, modelName: resolved.cfg.model, feature,
      inputTokens, outputTokens, costUsd: Math.round(costUsd * 1e6) / 1e6, latencyMs, createdAt: now(),
    });
  }

  /** Chat with provider fallback/routing, quota skips, usage recording.
   *  Used by chat, code review, project manager and knowledge ask. */
  private async chat(user: UserRecord, workspaceId: string, feature: AiFeature,
    messages: ChatMessage[], opts: { json?: boolean; signal?: AbortSignal } = {},
  ): Promise<{ text: string; resolved: ResolvedProvider; attempts: RoutingAttempt[] }> {
    const { candidates, records } = await this.providerCandidates(workspaceId, feature);
    this.assertEligible(candidates, feature);
    try {
      const { result, providerId, model, attempts } = await chatWithFallback(
        candidates, feature as Exclude<AiFeature, 'embeddings'>, messages,
        { json: opts.json, signal: opts.signal, timeoutMs: this.aiTimeoutMs(), maxRetries: this.aiMaxRetries() });
      const resolved = this.resolvedFor(records, providerId, model, candidates);
      await this.recordUsage(user, workspaceId, feature, resolved,
        result.inputTokens, result.outputTokens, result.latencyMs);
      await this.auditAttempts(workspaceId, user.id, feature, attempts);
      return { text: result.text, resolved, attempts };
    } catch (e) {
      if (e instanceof AiRoutingError) await this.auditAttempts(workspaceId, user.id, feature, e.attempts);
      return this.mapRoutingError(e);
    }
  }

  /** Embeddings with provider fallback/routing + usage recording. */
  private async embeddings(user: UserRecord, workspaceId: string, inputs: string[]): Promise<{
    vectors: number[][]; model: string; resolved: ResolvedProvider; attempts: RoutingAttempt[];
  }> {
    const { candidates, records } = await this.providerCandidates(workspaceId, 'embeddings');
    this.assertEligible(candidates, 'embeddings');
    try {
      const r = await embeddingsWithFallback(candidates, inputs,
        { timeoutMs: this.aiTimeoutMs(), maxRetries: this.aiMaxRetries() });
      const resolved = this.resolvedFor(records, r.providerId, r.model, candidates);
      await this.recordUsage(user, workspaceId, 'embeddings', resolved, r.inputTokens, 0, r.latencyMs);
      await this.auditAttempts(workspaceId, user.id, 'embeddings', r.attempts);
      return { vectors: r.vectors, model: r.model, resolved, attempts: r.attempts };
    } catch (e) {
      if (e instanceof AiRoutingError) await this.auditAttempts(workspaceId, user.id, 'embeddings', e.attempts);
      return this.mapRoutingError(e);
    }
  }

  /** True when at least one provider could serve the feature right now. */
  private async hasEligibleProvider(workspaceId: string, feature: AiFeature): Promise<boolean> {
    const { candidates } = await this.providerCandidates(workspaceId, feature);
    return this.eligible(candidates, feature).length > 0;
  }

  /**
   * Structured output: strict JSON + caller validation, with exactly one
   * repair retry that feeds the validation error back to the model.
   */
  private async structured<T>(user: UserRecord, workspaceId: string, feature: AiFeature,
    messages: ChatMessage[], validate: (v: unknown) => { ok: true; value: T } | { ok: false; error: string }): Promise<T> {
    const first = await this.chat(user, workspaceId, feature, messages, { json: true });
    const attempt = (text: string) => {
      try { return validate(parseJsonLoose(text)); }
      catch (e) { return { ok: false as const, error: String((e as Error).message) }; }
    };
    const r1 = attempt(first.text);
    if (r1.ok) return r1.value;
    const repair: ChatMessage[] = [
      ...messages,
      { role: 'assistant', content: first.text.slice(0, 4000) },
      { role: 'user', content: `Your previous response failed validation: ${r1.error}. Reply with ONLY corrected JSON matching the requested schema. No prose, no code fences.` },
    ];
    const second = await this.chat(user, workspaceId, feature, repair, { json: true });
    const r2 = attempt(second.text);
    if (r2.ok) return r2.value;
    return fail(502, 'ai_invalid_output', `AI model did not return valid structured output: ${r2.error}`);
  }

  // ----------------------------------------------------------- code review

  async createCodeReview(user: UserRecord, workspaceId: string, body: Record<string, unknown>) {
    await this.gate(user.id, workspaceId, 'ai:write');
    if (typeof body?.repositoryId === 'string' && body.repositoryId) {
      const repo = await this.store.findRepository(body.repositoryId);
      if (!repo || repo.workspaceId !== workspaceId) fail(404, 'not_found', 'repository not found');
    }
    const code = typeof body?.code === 'string' ? body.code : '';
    if (!code.trim()) {
      fail(400, 'validation', 'code (diff or source) is required — PR diffs are not stored by sync, paste the diff to review it');
    }
    if (code.length > 200_000) fail(400, 'validation', 'code exceeds 200000 chars');
    const title = typeof body?.title === 'string' && body.title.trim() ? body.title.trim().slice(0, 200) : 'Code review';
    const findings: CodeReviewFinding[] = staticCodeReview(code, () => randomUUID());
    let aiUsed = false; let aiError: string | null = null; let summary = '';

    const wantAi = body?.useAi !== false;
    const aiAvailable = wantAi ? await this.hasEligibleProvider(workspaceId, 'code_review') : false;
    if (wantAi && !aiAvailable) {
      aiError = 'ai_not_configured: static findings only';
    } else if (aiAvailable) {
      try {
        const result = await this.structured<{ summary: string; findings: CodeReviewFinding[] }>(
          user, workspaceId, 'code_review',
          [
            { role: 'system', content: `${UNTRUSTED_SYSTEM_RULE}\nYou are a senior code reviewer. Reply with ONLY JSON: {"summary": string, "findings": [{"severity":"critical|high|medium|low|info","category":string,"filePath":string|null,"line":number|null,"evidence":string,"explanation":string,"suggestion":string,"confidence":number 0..1}]}. Report only issues you can evidence from the code. Never propose applying changes automatically.` },
            { role: 'user', content: `Review this code/diff:\n${wrapUntrusted('code', code, 60_000)}` },
          ],
          (v) => {
            const o = v as Record<string, unknown>;
            if (!o || typeof o.summary !== 'string' || !Array.isArray(o.findings)) return { ok: false, error: 'expected {summary, findings[]}' };
            const out: CodeReviewFinding[] = [];
            for (const f of o.findings.slice(0, 100)) {
              const x = f as Record<string, unknown>;
              if (!SEVERITIES.includes(x.severity as FindingSeverity) || typeof x.explanation !== 'string') {
                return { ok: false, error: 'each finding needs a valid severity and explanation' };
              }
              out.push({
                id: randomUUID(), source: 'ai', severity: x.severity as FindingSeverity,
                category: typeof x.category === 'string' ? x.category.slice(0, 80) : 'general',
                filePath: typeof x.filePath === 'string' ? x.filePath.slice(0, 300) : null,
                line: typeof x.line === 'number' ? Math.round(x.line) : null,
                evidence: redactSecrets(typeof x.evidence === 'string' ? x.evidence : '').slice(0, 300),
                explanation: redactSecrets(x.explanation).slice(0, 2000),
                suggestion: redactSecrets(typeof x.suggestion === 'string' ? x.suggestion : '').slice(0, 2000),
                confidence: typeof x.confidence === 'number' ? Math.min(1, Math.max(0, x.confidence)) : 0.5,
              });
            }
            return { ok: true, value: { summary: redactSecrets(o.summary).slice(0, 2000), findings: out } };
          },
        );
        findings.push(...result.findings);
        summary = result.summary;
        aiUsed = true;
      } catch (e) {
        // Static findings still stand; the AI failure is reported, not hidden.
        aiError = redactSecrets(String((e as { response?: { error?: { message?: string } } })?.response?.error?.message ?? (e as Error).message)).slice(0, 300);
      }
    }
    const order = { critical: 0, high: 1, medium: 2, low: 3, info: 4 } as const;
    findings.sort((a, b) => order[a.severity] - order[b.severity]);
    if (!summary) {
      const counts = SEVERITIES.map((s) => `${findings.filter((f) => f.severity === s).length} ${s}`).join(', ');
      summary = aiUsed ? summary : `Deterministic static scan: ${findings.length} finding(s) (${counts}). No AI model was used.`;
    }
    const review: AiCodeReview = {
      id: randomUUID(), workspaceId, title, status: 'completed', summary,
      aiUsed, aiError, findings, createdAt: now(), updatedAt: now(),
    };
    await this.store.createCodeReview(review);
    await this.audit(workspaceId, user.id, 'ai.code_review', 'ai_code_review', review.id,
      { findings: findings.length, aiUsed });
    return { review };
  }

  async listCodeReviews(user: UserRecord, workspaceId: string) {
    await this.gate(user.id, workspaceId, 'ai:read');
    return { reviews: await this.store.listCodeReviews(workspaceId) };
  }

  async getCodeReview(user: UserRecord, id: string) {
    const review = await this.byId(() => this.store.findCodeReview(id));
    if (!review) fail(404, 'not_found', 'code review not found');
    await this.gate(user.id, review!.workspaceId, 'ai:read');
    return { review };
  }

  // -------------------------------------------------------- project manager

  async createProjectDraft(user: UserRecord, workspaceId: string, body: Record<string, unknown>) {
    await this.gate(user.id, workspaceId, 'ai:write');
    const description = str(body?.description, 'description', 10_000);
    const plan = await this.structured<ProjectPlan>(
      user, workspaceId, 'project_manager',
      [
        { role: 'system', content: `${UNTRUSTED_SYSTEM_RULE}\nYou are an AI project manager. Reply with ONLY JSON: {"title":string,"summary":string,"functionalRequirements":[string],"nonFunctionalRequirements":[string],"phases":[{"name":string,"description":string,"tasks":[{"title":string,"description":string,"priority":"low|medium|high|critical","estimateDaysMin":number,"estimateDaysMax":number}]}],"risks":[{"title":string,"mitigation":string}],"assumptions":[string],"estimate":{"daysMin":number,"daysMax":number,"currencyNote":string}}. Estimates are ranges based on stated assumptions, never guarantees. 2-5 phases, 2-8 tasks per phase.` },
        { role: 'user', content: `Draft a project plan for:\n${wrapUntrusted('project_description', description, 10_000)}` },
      ],
      (v) => validatePlan(v),
    );
    const draft: AiProjectDraft & { createdById: string } = {
      id: randomUUID(), workspaceId, createdById: user.id, description,
      status: 'draft', plan, projectId: null, createdAt: now(), updatedAt: now(),
    };
    await this.store.createProjectDraft(draft);
    await this.audit(workspaceId, user.id, 'ai.project_draft.create', 'ai_project_draft', draft.id, { title: plan.title });
    const { createdById: _omit, ...pub } = draft;
    return { draft: pub };
  }

  async listProjectDrafts(user: UserRecord, workspaceId: string) {
    await this.gate(user.id, workspaceId, 'ai:read');
    const drafts = await this.store.listProjectDrafts(workspaceId);
    return { drafts: drafts.map(({ createdById: _o, ...d }) => d) };
  }

  private async draftFor(user: UserRecord, id: string, permission: string) {
    const draft = await this.byId(() => this.store.findProjectDraft(id));
    if (!draft) fail(404, 'not_found', 'project draft not found');
    await this.gate(user.id, draft!.workspaceId, permission);
    return draft!;
  }

  async approveProjectDraft(user: UserRecord, id: string) {
    const draft = await this.draftFor(user, id, 'ai:write');
    if (draft.status !== 'draft') fail(409, 'draft_not_pending', `draft is already ${draft.status}`);
    const project: Project = {
      id: randomUUID(), workspaceId: draft.workspaceId, clientId: null, name: draft.plan.title.slice(0, 200),
      description: draft.plan.summary.slice(0, 2000), status: 'active', createdBy: user.id,
      createdAt: now(), updatedAt: now(),
    };
    await this.store.createProject(project);
    const tasks: Task[] = [];
    let position = 1000;
    for (const phase of draft.plan.phases) {
      for (const t of phase.tasks) {
        const task: Task = {
          id: randomUUID(), workspaceId: draft.workspaceId, projectId: project.id,
          title: t.title.slice(0, 240),
          description: `[${phase.name}] ${t.description} (estimate ${t.estimateDaysMin}-${t.estimateDaysMax} days)`.slice(0, 2000),
          status: 'todo', priority: t.priority, assigneeId: null, createdBy: user.id,
          sprintId: null, milestoneId: null, dueDate: null, position, version: 1,
          labelIds: [], clientVisible: false, createdAt: now(), updatedAt: now(),
        };
        position += 1000;
        await this.store.createTask(task);
        tasks.push(task);
      }
    }
    draft.status = 'approved'; draft.projectId = project.id; draft.updatedAt = now();
    await this.store.updateProjectDraft(draft);
    await this.audit(draft.workspaceId, user.id, 'ai.project_draft.approve', 'ai_project_draft', draft.id,
      { projectId: project.id, tasks: tasks.length });
    const { createdById: _omit, ...pub } = draft;
    return { draft: pub, project, tasks };
  }

  async discardProjectDraft(user: UserRecord, id: string) {
    const draft = await this.draftFor(user, id, 'ai:write');
    if (draft.status !== 'draft') fail(409, 'draft_not_pending', `draft is already ${draft.status}`);
    draft.status = 'discarded'; draft.updatedAt = now();
    await this.store.updateProjectDraft(draft);
    const { createdById: _omit, ...pub } = draft;
    return { draft: pub };
  }

  // --------------------------------------------------------- knowledge base

  async createDocument(user: UserRecord, workspaceId: string, body: Record<string, unknown>) {
    await this.gate(user.id, workspaceId, 'ai:write');
    const title = str(body?.title, 'title', 300);
    const content = typeof body?.content === 'string' ? body.content : '';
    if (!content.trim()) fail(400, 'validation', 'content (plain text or markdown) is required');
    if (content.length > 500_000) fail(400, 'validation', 'content exceeds 500000 chars');
    if (content.startsWith('%PDF')) {
      fail(415, 'unsupported_media', 'PDF binary upload is not supported yet; paste extracted text or markdown');
    }
    const parts = chunkText(content);
    if (!parts.length) fail(400, 'validation', 'content produced no chunks');

    let method: 'provider' | 'local-hash' = 'local-hash';
    let vectors: number[][] | null = null;
    let embeddingModel = 'local-hash-256';
    let embeddingNote: string | null = null;
    if (await this.hasEligibleProvider(workspaceId, 'embeddings')) {
      try {
        const result = await this.embeddings(user, workspaceId, parts);
        vectors = result.vectors; method = 'provider'; embeddingModel = result.model;
      } catch (e) {
        embeddingNote = `provider embeddings failed (${redactSecrets(String((e as Error).message)).slice(0, 160)}); local-hash fallback used`;
      }
    }
    if (!vectors) { vectors = parts.map((part) => localEmbedding(part)); embeddingModel = 'local-hash-256'; }

    const document: AiDocument = {
      id: randomUUID(), workspaceId, title, chunkCount: parts.length,
      embeddingMethod: method, createdAt: now(), updatedAt: now(),
    };
    const chunks: AiChunkRecord[] = parts.map((part, i) => ({
      id: randomUUID(), workspaceId, documentId: document.id, documentTitle: title,
      chunkIndex: i, content: part, embeddingMethod: method, embedding: vectors![i],
      embeddingModel, embeddingDimension: vectors![i].length,
    }));
    await this.store.createAiDocument(document, chunks);

    // Phase 10 (W7) pgvector path: mirror vectors into ChunkEmbedding
    // when the backend supports it. Failure/absence never breaks ingest:
    // the Json embedding stays as the labelled fallback.
    const backend = await this.store.chunkEmbeddingBackend().catch(() => 'unavailable' as const);
    let storedVectors = 0;
    const dimension = vectors[0]?.length ?? 0;
    if (isSupportedEmbeddingDimension(dimension)) {
      for (const chunk of chunks) {
        try {
          const ok = await this.store.upsertChunkEmbedding({
            id: randomUUID(), workspaceId, chunkId: chunk.id,
            embeddingModel, embeddingMethod: method, dimension,
            embedding: chunk.embedding, createdAt: now(), updatedAt: now(),
          });
          if (ok) storedVectors += 1;
        } catch { /* counted below; fallback note covers it */ }
      }
    }
    if (storedVectors < chunks.length) {
      const reason = !isSupportedEmbeddingDimension(dimension)
        ? `unsupported embedding dimension ${dimension} for pgvector columns`
        : backend === 'unavailable'
          ? 'pgvector extension/table unavailable'
          : `only ${storedVectors}/${chunks.length} vectors stored`;
      const note = `chunk embeddings kept in Json fallback (${reason}); ANN retrieval not active for this document`;
      embeddingNote = embeddingNote ? `${embeddingNote}; ${note}` : note;
    }
    await this.audit(workspaceId, user.id, 'ai.document.create', 'ai_document', document.id,
      { title, chunks: parts.length, embeddingMethod: method, embeddingModel, embeddingBackend: backend, storedVectors });
    return { document, embeddingNote, embeddingBackend: backend, embeddingModel };
  }

  async listDocuments(user: UserRecord, workspaceId: string) {
    await this.gate(user.id, workspaceId, 'ai:read');
    return { documents: await this.store.listAiDocuments(workspaceId) };
  }

  async deleteDocument(user: UserRecord, id: string) {
    const document = await this.byId(() => this.store.findAiDocument(id));
    if (!document) fail(404, 'not_found', 'document not found');
    await this.gate(user.id, document!.workspaceId, 'ai:write');
    await this.store.deleteAiDocument(id); // chunks deleted with the document
    await this.audit(document!.workspaceId, user.id, 'ai.document.delete', 'ai_document', id, { title: document!.title });
    return { deleted: true };
  }

  /**
   * Hybrid retrieval (Phase 10 W7): BM25 (rag/search, tenant-filtered
   * corpus only) fused with cosine. Cosine comes from the ANN backend
   * (pgvector when available, in-memory mirror in dev/test) when it can
   * answer for the query model; otherwise it is computed in memory over
   * the stored Json vectors and the retrieval label says so explicitly.
   * Tenant isolation: chunks are loaded for this workspace only, BM25
   * statistics cover that subset only, and the ANN query carries the
   * workspaceId predicate (plus RLS on Postgres).
   */
  private async searchChunks(user: UserRecord, workspaceId: string, query: string, limit: number): Promise<{
    citations: Array<KnowledgeCitation & { bm25: number; cosine: number | null; embeddingMethod: string }>;
    retrieval: string;
  }> {
    const chunks = await this.store.listAiChunks(workspaceId);
    if (!chunks.length) return { citations: [], retrieval: 'empty-knowledge-base' };
    const ragChunks: RagChunk[] = chunks.map((c) => ({
      id: c.id, workspaceId: c.workspaceId, documentId: c.documentId,
      chunkIndex: c.chunkIndex, content: c.content,
      tokenEstimate: Math.ceil(c.content.length / 4),
      embedding: c.embedding, embeddingMethod: c.embeddingMethod,
      metadata: { heading: null, locator: null, format: 'text', title: c.documentTitle },
    }));
    const bm25 = bm25Scores(ragChunks, query);
    const maxBm25 = Math.max(0, ...bm25.values());

    // Query vectors: local-hash always; provider when the corpus has
    // provider chunks (fallback chain + usage inside embeddings()).
    const localVector = localEmbedding(query);
    let providerVector: number[] | null = null;
    let providerModel: string | null = null;
    if (chunks.some((c) => c.embeddingMethod === 'provider')
      && await this.hasEligibleProvider(workspaceId, 'embeddings')) {
      try {
        const result = await this.embeddings(user, workspaceId, [query]);
        providerVector = result.vectors[0]; providerModel = result.model;
      } catch { providerVector = null; providerModel = null; }
    }

    // ANN cosine when the backend can answer for the primary query model.
    const backend = await this.store.chunkEmbeddingBackend().catch(() => 'unavailable' as const);
    const annModel = providerVector && providerModel ? providerModel : 'local-hash-256';
    const annVector = providerVector ?? localVector;
    let annCosine: Map<string, number> | null = null;
    if (isSupportedEmbeddingDimension(annVector.length)) {
      const hits = await this.store.searchChunkEmbeddingsAnn({
        workspaceId, embeddingModel: annModel, vector: annVector, limit: Math.max(limit * 4, 20),
      }).catch(() => null);
      if (hits) annCosine = new Map(hits.map((h) => [h.chunkId, h.cosine]));
    }
    const retrieval = annCosine
      ? `${backend}-ann+bm25`
      : `in-memory-hybrid-fallback (chunk embedding backend: ${backend})`;

    const citations = chunks
      .map((c) => {
        const bm25Raw = bm25.get(c.id) ?? 0;
        const bm25Norm = maxBm25 > 0 ? bm25Raw / maxBm25 : 0;
        let cosine: number | null = annCosine?.get(c.id) ?? null;
        if (cosine === null && !annCosine) {
          const qv = c.embeddingMethod === 'provider' ? providerVector : localVector;
          cosine = qv && qv.length === c.embedding.length
            ? cosineSimilarity(qv, c.embedding) : null;
        }
        const score = 0.4 * bm25Norm + 0.6 * Math.max(0, cosine ?? 0);
        return {
          documentId: c.documentId, documentTitle: c.documentTitle, chunkId: c.id,
          chunkIndex: c.chunkIndex, content: c.content,
          score: Math.round(score * 10000) / 10000,
          bm25: Math.round(bm25Raw * 10000) / 10000,
          cosine: cosine === null ? null : Math.round(cosine * 10000) / 10000,
          embeddingMethod: c.embeddingMethod,
        };
      })
      .filter((c) => c.score > 0 && (c.bm25 > 0 || (c.cosine ?? 0) > 0.05))
      .sort((a, b) => b.score - a.score)
      .slice(0, limit);
    return { citations, retrieval };
  }

  async searchKnowledge(user: UserRecord, workspaceId: string, body: Record<string, unknown>) {
    await this.gate(user.id, workspaceId, 'ai:read');
    const query = str(body?.query, 'query', 2000);
    const limit = Math.min(20, Math.max(1, Math.round(optNum(body?.limit, 'limit', 1, 20) ?? 5)));
    const { citations, retrieval } = await this.searchChunks(user, workspaceId, query, limit);
    const chunks = await this.store.listAiChunks(workspaceId);
    const methods = [...new Set(chunks.map((c) => c.embeddingMethod))];
    return { results: citations, method: methods.length ? methods.join('+') : 'local-hash', retrieval };
  }

  async askKnowledge(user: UserRecord, workspaceId: string, body: Record<string, unknown>) {
    await this.gate(user.id, workspaceId, 'ai:write');
    const query = str(body?.query, 'query', 2000);
    const { citations, retrieval } = await this.searchChunks(user, workspaceId, query, 5);
    if (!citations.length) {
      return { answer: '', mode: 'extractive' as const, citations, retrieval, note: 'no matching chunks in this workspace knowledge base' };
    }
    if (!(await this.hasEligibleProvider(workspaceId, 'chat'))) {
      // Extractive answer: verbatim excerpts, clearly labelled, no invention.
      const answer = citations.map((c, i) => `[${i + 1}] (${c.documentTitle}) ${c.content.slice(0, 600)}`).join('\n\n');
      return { answer, mode: 'extractive' as const, citations, retrieval };
    }
    const hits = citations.map((c) => ({
      chunk: {
        id: c.chunkId, workspaceId, documentId: c.documentId, chunkIndex: c.chunkIndex,
        content: c.content, tokenEstimate: Math.ceil(c.content.length / 4),
        metadata: { heading: null, locator: null, format: 'text' as const, title: c.documentTitle },
      },
      score: c.score, bm25: c.bm25, cosine: c.cosine,
      embeddingMethod: c.embeddingMethod === 'provider' ? 'provider' as const : 'local-hash' as const,
    }));
    const { context } = buildRagContext(hits, { maxCharsPerChunk: 6000, maxTotalChars: 30_000 });
    const { text } = await this.chat(user, workspaceId, 'chat', [
      { role: 'system', content: `${RAG_SYSTEM_RULE}\nAnswer ONLY from the provided excerpts. Cite sources as [n]. If the excerpts do not answer the question, say so plainly.` },
      { role: 'user', content: `Question: ${query}\n\nExcerpts:\n${context}` },
    ]);
    return { answer: text, mode: 'ai' as const, citations, retrieval };
  }

  // ------------------------------------------------------------------- chat

  async createConversation(user: UserRecord, workspaceId: string, body: Record<string, unknown>) {
    await this.gate(user.id, workspaceId, 'ai:write');
    const conversation: AiConversation = {
      id: randomUUID(), workspaceId, userId: user.id,
      title: typeof body?.title === 'string' && body.title.trim() ? body.title.trim().slice(0, 200) : 'New conversation',
      createdAt: now(), updatedAt: now(),
    };
    await this.store.createAiConversation(conversation);
    return { conversation };
  }

  async listConversations(user: UserRecord, workspaceId: string) {
    await this.gate(user.id, workspaceId, 'ai:read');
    return { conversations: await this.store.listAiConversations(workspaceId, user.id) };
  }

  private async conversationFor(user: UserRecord, id: string, permission: string): Promise<AiConversation> {
    const conversation = await this.byId(() => this.store.findAiConversation(id));
    // Conversations are private to their owner, even inside a workspace.
    if (!conversation || conversation.userId !== user.id) fail(404, 'not_found', 'conversation not found');
    await this.gate(user.id, conversation!.workspaceId, permission);
    return conversation!;
  }

  async getConversation(user: UserRecord, id: string) {
    const conversation = await this.conversationFor(user, id, 'ai:read');
    return { conversation, messages: await this.store.listAiMessages(id) };
  }

  async sendMessage(user: UserRecord, id: string, body: Record<string, unknown>) {
    const conversation = await this.conversationFor(user, id, 'ai:write');
    const content = str(body?.content, 'content', 8000);
    const history = (await this.store.listAiMessages(id)).slice(-20);
    const userMessage: AiMessage = {
      id: randomUUID(), workspaceId: conversation.workspaceId, conversationId: id,
      role: 'user', content, createdAt: now(),
    };
    // Require an eligible provider before persisting anything, so a
    // 503/429 leaves no half-written conversation behind.
    const { candidates } = await this.providerCandidates(conversation.workspaceId, 'chat');
    this.assertEligible(candidates, 'chat');
    const { text } = await this.chat(user, conversation.workspaceId, 'chat', [
      { role: 'system', content: `${UNTRUSTED_SYSTEM_RULE}\nYou are the DevPilot AI assistant for a software team. Be concise and practical. You cannot execute code, merge, push, or change data — say so if asked.` },
      ...history.map((m) => ({ role: m.role === 'assistant' ? 'assistant' as const : 'user' as const, content: m.content })),
      { role: 'user', content },
    ]);
    const assistantMessage: AiMessage = {
      id: randomUUID(), workspaceId: conversation.workspaceId, conversationId: id,
      role: 'assistant', content: text, createdAt: now(),
    };
    await this.store.createAiMessage(userMessage);
    await this.store.createAiMessage(assistantMessage);
    conversation.updatedAt = now();
    if (conversation.title === 'New conversation') conversation.title = content.slice(0, 80);
    await this.store.updateAiConversation(conversation);
    return { conversation, userMessage, assistantMessage };
  }

  // ------------------------------------------------------- streaming (W7)
  /**
   * SSE chat stream, split in two phases so the controller can return a
   * normal JSON error envelope BEFORE any SSE header is sent:
   *  1. prepareChatStream — gate, conversation ownership, validation and
   *     provider pre-flight (ai_not_configured / quota / streaming
   *     unsupported are explicit HTTP errors here, never mid-stream).
   *  2. runChatStream — emits {delta} events, then exactly one terminal
   *     {done} or {error} event via the emit callback. Provider fallback
   *     happens only before the first delta (ai-routing guarantee).
   * Messages are persisted server-side: the user message once the first
   * delta arrives, the assistant message (redacted accumulated text) on
   * completion — and the partial assistant text if the stream fails or
   * the client disconnects after deltas, so a reload matches what the
   * user actually saw. Usage/cost recorded for the winning provider;
   * token counts are provider-reported when the stream includes usage,
   * otherwise estimated from text length (same honesty rule as ai-core).
   */
  async prepareChatStream(user: UserRecord, workspaceId: string, body: Record<string, unknown>) {
    await this.gate(user.id, workspaceId, 'ai:write');
    const conversationId = str(body?.conversationId, 'conversationId', 200);
    const content = str(body?.content, 'content', 8000);
    const conversation = await this.byId(() => this.store.findAiConversation(conversationId));
    // Private to its owner AND bound to the path workspace: 404 otherwise.
    if (!conversation || conversation.userId !== user.id || conversation.workspaceId !== workspaceId) {
      fail(404, 'not_found', 'conversation not found');
    }
    const { candidates, records } = await this.providerCandidates(workspaceId, 'chat');
    this.assertEligible(candidates, 'chat');
    const streamable = this.eligible(candidates, 'chat')
      .some((o) => o.candidate.kind === 'openai' || o.candidate.kind === 'openai-compatible');
    if (!streamable) {
      fail(503, 'ai_streaming_unsupported',
        'configured AI providers do not support streaming (openai/openai-compatible only); use the regular chat endpoint');
    }
    const history = (await this.store.listAiMessages(conversationId)).slice(-20);
    return { conversation: conversation!, content, history, candidates, records };
  }

  async runChatStream(
    user: UserRecord,
    prepared: Awaited<ReturnType<AiService['prepareChatStream']>>,
    emit: (event: Record<string, unknown>) => void,
    signal?: AbortSignal,
  ): Promise<void> {
    const { conversation, content, history, candidates, records } = prepared;
    const workspaceId = conversation.workspaceId;
    const started = Date.now();
    const userMessage: AiMessage = {
      id: randomUUID(), workspaceId, conversationId: conversation.id,
      role: 'user', content, createdAt: now(),
    };
    let userPersisted = false;
    let accumulated = '';
    let providerId: string | null = null;
    let model: string | null = null;
    let usage: { inputTokens: number; outputTokens: number } | null = null;
    const exactSecrets = candidates.map((c) => c.apiKey).filter((k): k is string => Boolean(k));
    const persistPartial = async (): Promise<boolean> => {
      if (!userPersisted) return false;
      const text = redactSecrets(accumulated, exactSecrets);
      if (!text) return false;
      await this.store.createAiMessage({
        id: randomUUID(), workspaceId, conversationId: conversation.id,
        role: 'assistant', content: text, createdAt: now(),
      });
      conversation.updatedAt = now();
      await this.store.updateAiConversation(conversation);
      return true;
    };
    try {
      const messages: ChatMessage[] = [
        { role: 'system', content: `${UNTRUSTED_SYSTEM_RULE}\nYou are the DevPilot AI assistant for a software team. Be concise and practical. You cannot execute code, merge, push, or change data — say so if asked.` },
        ...history.map((m) => ({ role: m.role === 'assistant' ? 'assistant' as const : 'user' as const, content: m.content })),
        { role: 'user', content },
      ];
      for await (const delta of streamChatWithFallback(candidates, 'chat', messages, {
        signal, timeoutMs: Math.max(this.aiTimeoutMs(), 120_000),
      })) {
        if (delta.usage && delta.providerId === providerId) usage = delta.usage;
        if (!delta.delta) continue;
        if (!userPersisted) {
          await this.store.createAiMessage(userMessage);
          userPersisted = true;
          providerId = delta.providerId; model = delta.model;
        }
        accumulated += delta.delta;
        // Per-delta redaction of exact provider keys; a secret split
        // across deltas can still slip through live display, which is
        // why the persisted text is redacted over the full accumulation.
        emit({ delta: redactSecrets(delta.delta, exactSecrets) });
      }
      const text = redactSecrets(accumulated, exactSecrets);
      const assistantMessage: AiMessage = {
        id: randomUUID(), workspaceId, conversationId: conversation.id,
        role: 'assistant', content: text, createdAt: now(),
      };
      await this.store.createAiMessage(assistantMessage);
      conversation.updatedAt = now();
      if (conversation.title === 'New conversation') conversation.title = content.slice(0, 80);
      await this.store.updateAiConversation(conversation);
      if (providerId && model) {
        const resolved = this.resolvedFor(records, providerId, model, candidates);
        const inputTokens = usage?.inputTokens
          || Math.ceil(messages.reduce((a, m) => a + m.content.length, 0) / 4);
        const outputTokens = usage?.outputTokens || Math.ceil(text.length / 4);
        await this.recordUsage(user, workspaceId, 'chat', resolved,
          inputTokens, outputTokens, Date.now() - started);
      }
      emit({
        done: true, conversationId: conversation.id,
        userMessageId: userMessage.id, assistantMessageId: assistantMessage.id,
        providerId, model, usageEstimated: !usage,
      });
    } catch (e) {
      const persistedPartial = await persistPartial().catch(() => false);
      if (signal?.aborted) return; // client gone: nothing to emit to
      const code = e instanceof AiRoutingError ? e.code
        : (e as { code?: string })?.code ?? 'ai_provider_error';
      if (e instanceof AiRoutingError) {
        await this.auditAttempts(workspaceId, user.id, 'chat', e.attempts).catch(() => undefined);
      }
      emit({
        error: {
          code,
          message: redactSecrets(String((e as Error)?.message ?? e), exactSecrets).slice(0, 300),
        },
        persistedPartial,
      });
    }
  }
}

function validatePlan(v: unknown): { ok: true; value: ProjectPlan } | { ok: false; error: string } {
  const o = v as Record<string, unknown>;
  const strArr = (x: unknown): string[] | null =>
    Array.isArray(x) && x.every((i) => typeof i === 'string') ? (x as string[]).slice(0, 50).map((s) => s.slice(0, 500)) : null;
  if (!o || typeof o.title !== 'string' || typeof o.summary !== 'string') return { ok: false, error: 'title and summary are required strings' };
  const functional = strArr(o.functionalRequirements);
  const nonFunctional = strArr(o.nonFunctionalRequirements);
  const assumptions = strArr(o.assumptions);
  if (!functional || !nonFunctional || !assumptions) return { ok: false, error: 'requirements and assumptions must be string arrays' };
  if (!Array.isArray(o.phases) || !o.phases.length || o.phases.length > 10) return { ok: false, error: 'phases must be an array of 1..10' };
  const phases: ProjectPlan['phases'] = [];
  for (const p of o.phases) {
    const ph = p as Record<string, unknown>;
    if (typeof ph.name !== 'string' || !Array.isArray(ph.tasks) || !ph.tasks.length || ph.tasks.length > 30) {
      return { ok: false, error: 'each phase needs a name and 1..30 tasks' };
    }
    const tasks: ProjectPlan['phases'][number]['tasks'] = [];
    for (const t of ph.tasks) {
      const tk = t as Record<string, unknown>;
      const priorities: TaskPriority[] = ['low', 'medium', 'high', 'critical'];
      if (typeof tk.title !== 'string' || !priorities.includes(tk.priority as TaskPriority)
        || typeof tk.estimateDaysMin !== 'number' || typeof tk.estimateDaysMax !== 'number'
        || tk.estimateDaysMin < 0 || tk.estimateDaysMax < tk.estimateDaysMin) {
        return { ok: false, error: 'each task needs title, valid priority, and estimateDaysMin <= estimateDaysMax' };
      }
      tasks.push({
        title: tk.title.slice(0, 240),
        description: typeof tk.description === 'string' ? tk.description.slice(0, 1000) : '',
        priority: tk.priority as TaskPriority,
        estimateDaysMin: tk.estimateDaysMin, estimateDaysMax: tk.estimateDaysMax,
      });
    }
    phases.push({ name: ph.name.slice(0, 200), description: typeof ph.description === 'string' ? ph.description.slice(0, 1000) : '', tasks });
  }
  if (!Array.isArray(o.risks)) return { ok: false, error: 'risks must be an array' };
  const risks = (o.risks as Array<Record<string, unknown>>).slice(0, 30).map((r) => ({
    title: typeof r.title === 'string' ? r.title.slice(0, 300) : 'Risk',
    mitigation: typeof r.mitigation === 'string' ? r.mitigation.slice(0, 1000) : '',
  }));
  const est = o.estimate as Record<string, unknown> | undefined;
  if (!est || typeof est.daysMin !== 'number' || typeof est.daysMax !== 'number' || est.daysMax < est.daysMin) {
    return { ok: false, error: 'estimate.daysMin/daysMax range is required' };
  }
  return {
    ok: true,
    value: {
      title: redactSecrets(o.title).slice(0, 200), summary: redactSecrets(o.summary).slice(0, 2000),
      functionalRequirements: functional, nonFunctionalRequirements: nonFunctional,
      phases, risks, assumptions,
      estimate: {
        daysMin: est.daysMin, daysMax: est.daysMax,
        currencyNote: typeof est.currencyNote === 'string' ? est.currencyNote.slice(0, 500)
          : 'Range estimate based on the stated assumptions; not a guarantee or a price quote.',
      },
    },
  };
}

export { resolveBaseUrl };
