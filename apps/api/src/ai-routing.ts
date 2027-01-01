import type { AiFeature, AiFeatureModels, AiProviderKind } from '@devpilot/shared';
import {
  AiCallConfig, AiProviderError, ChatMessage, ChatResult,
  assertSafeBaseUrl, providerChat, providerEmbeddings, redactSecrets, resolveBaseUrl,
} from './ai-core';

/**
 * Phase 9 (P2 AI/RAG) — model routing, provider fallback chain,
 * test-connection and OpenAI-compatible streaming (SSE).
 *
 * Standalone module: it consumes ai-core clients and plain candidate
 * descriptors; the service layer (owned by another worker) maps AiProvider
 * rows to candidates and persists usage. No keys are logged or returned;
 * attempt records carry error codes + redacted messages only.
 *
 * Honest limits: fallback/streaming are only as real as the configured
 * providers. With no candidate configured, calls fail with
 * 'ai_not_configured' (the service maps that to 503) — never fake output.
 * test-connection 'models' probe proves reachability + auth, NOT that a
 * chat completion will succeed; use probe:'chat' for an end-to-end ping
 * (costs a few tokens on the workspace's key).
 */

export interface ProviderCandidate {
  id: string;
  kind: AiProviderKind;
  baseUrl: string | null;
  /** Decrypted key, or null for keyless local providers (ollama). */
  apiKey: string | null;
  models: AiFeatureModels;
  temperature?: number;
  maxTokens?: number;
  /** Lower runs first. Default 100. */
  priority?: number;
  isActive?: boolean;
  /** Monthly token budget; candidate is skipped when exhausted. */
  monthlyTokenLimit?: number | null;
  usedTokensThisMonth?: number;
}

export interface RoutingAttempt {
  providerId: string;
  model: string | null;
  ok: boolean;
  /** AiProviderError code when ok=false. */
  code?: string;
  message?: string;
  latencyMs: number;
}

export class AiRoutingError extends Error {
  constructor(public code: string, message: string, public attempts: RoutingAttempt[] = []) {
    super(message);
  }
}

/**
 * Model for a feature on one candidate. Non-embedding features fall back to
 * the chat model; embeddings NEVER fall back to a chat model (different API
 * and vector space) — a candidate without an embeddings model is ineligible.
 */
export function resolveModelForFeature(candidate: ProviderCandidate, feature: AiFeature): string | null {
  const direct = candidate.models[feature]?.trim();
  if (direct) return direct;
  if (feature !== 'embeddings') return candidate.models.chat?.trim() || null;
  return null;
}

export interface OrderedCandidate { candidate: ProviderCandidate; model: string; skipReason?: string }

/** Eligible candidates for a feature, priority-ordered, with skip reasons. */
export function orderCandidates(candidates: ProviderCandidate[], feature: AiFeature): OrderedCandidate[] {
  return [...candidates]
    .sort((a, b) => (a.priority ?? 100) - (b.priority ?? 100))
    .map((candidate) => {
      const model = resolveModelForFeature(candidate, feature);
      if (candidate.isActive === false) return { candidate, model: model ?? '', skipReason: 'inactive' };
      if (!model) return { candidate, model: '', skipReason: `no_model_for_${feature}` };
      if (candidate.monthlyTokenLimit != null
        && (candidate.usedTokensThisMonth ?? 0) >= candidate.monthlyTokenLimit) {
        return { candidate, model, skipReason: 'monthly_quota_exhausted' };
      }
      return { candidate, model };
    });
}

function toCallConfig(candidate: ProviderCandidate, model: string): AiCallConfig {
  return {
    kind: candidate.kind,
    baseUrl: candidate.baseUrl,
    apiKey: candidate.apiKey,
    model,
    temperature: candidate.temperature ?? 0.2,
    maxTokens: candidate.maxTokens ?? 2048,
  };
}

/** Errors worth trying the next provider for. Validation/config errors are not. */
export function isRetryableProviderError(err: unknown): boolean {
  if (err instanceof AiProviderError) {
    return ['ai_provider_unreachable', 'ai_provider_rate_limited', 'ai_provider_error'].includes(err.code);
  }
  return false;
}

export interface FallbackOptions {
  /** Injectable for tests; defaults to ai-core providerChat. */
  chatFn?: typeof providerChat;
  embeddingsFn?: typeof providerEmbeddings;
  onAttempt?: (attempt: RoutingAttempt) => void;
}

export interface ChatFallbackResult {
  result: ChatResult;
  providerId: string;
  model: string;
  attempts: RoutingAttempt[];
}

export async function chatWithFallback(
  candidates: ProviderCandidate[], feature: Exclude<AiFeature, 'embeddings'>,
  messages: ChatMessage[], opts: FallbackOptions & { json?: boolean } = {},
): Promise<ChatFallbackResult> {
  const chatFn = opts.chatFn ?? providerChat;
  const ordered = orderCandidates(candidates, feature);
  const attempts: RoutingAttempt[] = [];
  let lastError: unknown = null;
  for (const { candidate, model, skipReason } of ordered) {
    if (skipReason) {
      const attempt: RoutingAttempt = { providerId: candidate.id, model: model || null, ok: false, code: skipReason, latencyMs: 0 };
      attempts.push(attempt); opts.onAttempt?.(attempt);
      continue;
    }
    const started = Date.now();
    try {
      const result = await chatFn(toCallConfig(candidate, model), messages, { json: opts.json });
      const attempt: RoutingAttempt = { providerId: candidate.id, model, ok: true, latencyMs: Date.now() - started };
      attempts.push(attempt); opts.onAttempt?.(attempt);
      return { result, providerId: candidate.id, model, attempts };
    } catch (err) {
      lastError = err;
      const attempt: RoutingAttempt = {
        providerId: candidate.id, model, ok: false,
        code: err instanceof AiProviderError ? err.code : 'ai_provider_error',
        message: redactSecrets(String((err as Error)?.message ?? err), candidate.apiKey ? [candidate.apiKey] : []).slice(0, 300),
        latencyMs: Date.now() - started,
      };
      attempts.push(attempt); opts.onAttempt?.(attempt);
      if (!isRetryableProviderError(err)) break;
    }
  }
  if (!attempts.some((a) => a.code && !['inactive', 'monthly_quota_exhausted'].includes(a.code) && !a.code.startsWith('no_model'))) {
    throw new AiRoutingError('ai_not_configured', `no AI provider configured for feature ${feature}`, attempts);
  }
  const code = lastError instanceof AiProviderError ? lastError.code : 'ai_provider_error';
  throw new AiRoutingError(code, `all AI providers failed for feature ${feature}`, attempts);
}

export interface EmbeddingsFallbackResult {
  vectors: number[][];
  inputTokens: number;
  latencyMs: number;
  providerId: string;
  model: string;
  attempts: RoutingAttempt[];
}

export async function embeddingsWithFallback(
  candidates: ProviderCandidate[], inputs: string[], opts: FallbackOptions = {},
): Promise<EmbeddingsFallbackResult> {
  const embeddingsFn = opts.embeddingsFn ?? providerEmbeddings;
  const ordered = orderCandidates(candidates, 'embeddings');
  const attempts: RoutingAttempt[] = [];
  let lastError: unknown = null;
  for (const { candidate, model, skipReason } of ordered) {
    if (skipReason) {
      const attempt: RoutingAttempt = { providerId: candidate.id, model: model || null, ok: false, code: skipReason, latencyMs: 0 };
      attempts.push(attempt); opts.onAttempt?.(attempt);
      continue;
    }
    const started = Date.now();
    try {
      const r = await embeddingsFn(toCallConfig(candidate, model), inputs);
      const attempt: RoutingAttempt = { providerId: candidate.id, model, ok: true, latencyMs: Date.now() - started };
      attempts.push(attempt); opts.onAttempt?.(attempt);
      return { ...r, providerId: candidate.id, model, attempts };
    } catch (err) {
      lastError = err;
      const attempt: RoutingAttempt = {
        providerId: candidate.id, model, ok: false,
        code: err instanceof AiProviderError ? err.code : 'ai_provider_error',
        message: redactSecrets(String((err as Error)?.message ?? err), candidate.apiKey ? [candidate.apiKey] : []).slice(0, 300),
        latencyMs: Date.now() - started,
      };
      attempts.push(attempt); opts.onAttempt?.(attempt);
      // Anthropic has no embeddings API: that candidate can never serve
      // embeddings, but the NEXT candidate might — keep going.
      if (!isRetryableProviderError(err) && attempt.code !== 'ai_embeddings_unsupported') break;
    }
  }
  if (!attempts.some((a) => a.code && !['inactive', 'monthly_quota_exhausted'].includes(a.code) && !a.code.startsWith('no_model'))) {
    throw new AiRoutingError('ai_not_configured', 'no AI provider configured for embeddings', attempts);
  }
  const code = lastError instanceof AiProviderError ? lastError.code : 'ai_provider_error';
  throw new AiRoutingError(code, 'all AI providers failed for embeddings', attempts);
}

// ----------------------------------------------------------- test connection

export interface TestConnectionResult {
  ok: boolean;
  probe: 'models' | 'chat';
  latencyMs: number;
  httpStatus: number | null;
  /** Whether the configured chat model appears in the provider model list. */
  modelAvailable: boolean | null;
  /** Up to 10 model ids from the provider (never credentials). */
  modelsSample: string[];
  errorCode: string | null;
  message: string;
}

export interface TestConnectionOptions {
  probe?: 'models' | 'chat';
  timeoutMs?: number;
  fetchFn?: typeof fetch;
  chatFn?: typeof providerChat;
}

/**
 * Verify a provider candidate. 'models' (default): list-models call per
 * provider kind — proves reachability + auth only. 'chat': one tiny
 * completion through ai-core — proves the configured model answers.
 * Never throws; never includes the API key in the result.
 */
export async function testProviderConnection(
  candidate: ProviderCandidate, opts: TestConnectionOptions = {},
): Promise<TestConnectionResult> {
  const probe = opts.probe ?? 'models';
  const started = Date.now();
  const fail = (errorCode: string, message: string, httpStatus: number | null = null): TestConnectionResult => ({
    ok: false, probe, latencyMs: Date.now() - started, httpStatus,
    modelAvailable: null, modelsSample: [], errorCode,
    message: redactSecrets(message, candidate.apiKey ? [candidate.apiKey] : []).slice(0, 300),
  });

  let base: string;
  try {
    base = resolveBaseUrl(candidate.kind, candidate.baseUrl);
    assertSafeBaseUrl(candidate.kind, base);
  } catch (err) {
    return fail('validation', String((err as Error)?.message ?? err));
  }

  if (probe === 'chat') {
    const model = resolveModelForFeature(candidate, 'chat');
    if (!model) return fail('no_model_for_chat', 'no chat model configured for this provider');
    try {
      const chatFn = opts.chatFn ?? providerChat;
      await chatFn({ ...toCallConfig(candidate, model), maxTokens: 1 },
        [{ role: 'user', content: 'ping' }]);
      return {
        ok: true, probe, latencyMs: Date.now() - started, httpStatus: 200,
        modelAvailable: true, modelsSample: [model], errorCode: null,
        message: 'chat probe succeeded',
      };
    } catch (err) {
      return fail(err instanceof AiProviderError ? err.code : 'ai_provider_error',
        String((err as Error)?.message ?? err));
    }
  }

  const fetchFn = opts.fetchFn ?? fetch;
  const timeoutMs = opts.timeoutMs ?? 10_000;
  let url: string;
  const headers: Record<string, string> = {};
  switch (candidate.kind) {
    case 'anthropic':
      url = `${base}/v1/models`;
      headers['anthropic-version'] = '2023-06-01';
      if (candidate.apiKey) headers['x-api-key'] = candidate.apiKey;
      break;
    case 'gemini':
      url = `${base}/models`;
      if (candidate.apiKey) headers['x-goog-api-key'] = candidate.apiKey;
      break;
    case 'ollama':
      url = `${base}/api/tags`;
      break;
    default: // openai, openai-compatible
      url = `${base}/models`;
      if (candidate.apiKey) headers.authorization = `Bearer ${candidate.apiKey}`;
  }

  let res: Response;
  try {
    res = await fetchFn(url, { method: 'GET', headers, signal: AbortSignal.timeout(timeoutMs) });
  } catch (err) {
    return fail('ai_provider_unreachable', `provider unreachable: ${String((err as Error)?.message ?? err)}`);
  }
  const text = await res.text().catch(() => '');
  if (!res.ok) {
    const code = res.status === 401 || res.status === 403 ? 'ai_provider_auth_failed'
      : res.status === 429 ? 'ai_provider_rate_limited' : 'ai_provider_error';
    return fail(code, `provider returned ${res.status}: ${text.slice(0, 200)}`, res.status);
  }
  let models: string[] = [];
  try {
    const json = JSON.parse(text) as Record<string, unknown>;
    const list = (json.data ?? json.models ?? []) as Array<Record<string, unknown>>;
    models = list.map((m) => String(m.id ?? m.name ?? '')).filter(Boolean)
      .map((id) => id.replace(/^models\//, ''));
  } catch { /* non-JSON 200: reachable, model list unknown */ }
  const chatModel = resolveModelForFeature(candidate, 'chat');
  return {
    ok: true, probe, latencyMs: Date.now() - started, httpStatus: res.status,
    modelAvailable: chatModel && models.length ? models.includes(chatModel) : null,
    modelsSample: models.slice(0, 10),
    errorCode: null,
    message: models.length
      ? `reachable; ${models.length} model(s) listed (auth + reachability only — not a chat guarantee)`
      : 'reachable; model list unavailable',
  };
}

// ----------------------------------------------------------------- streaming

export interface SseEvent { event: string | null; data: string; id: string | null }

/**
 * Incremental Server-Sent Events parser. Feed arbitrary chunk boundaries;
 * returns completed events. Handles CRLF, comments (':'), multi-line data,
 * event/id fields. Pure and synchronous — unit-testable without a network.
 */
export class SseParser {
  private buffer = '';
  private dataLines: string[] = [];
  private eventName: string | null = null;
  private eventId: string | null = null;

  push(chunk: string): SseEvent[] {
    this.buffer += chunk;
    const events: SseEvent[] = [];
    for (;;) {
      const nl = this.buffer.indexOf('\n');
      if (nl < 0) break;
      let line = this.buffer.slice(0, nl);
      this.buffer = this.buffer.slice(nl + 1);
      if (line.endsWith('\r')) line = line.slice(0, -1);
      const done = this.line(line);
      if (done) events.push(done);
    }
    return events;
  }

  /** Flush a trailing event not terminated by a blank line. */
  flush(): SseEvent[] {
    const events: SseEvent[] = [];
    if (this.buffer) {
      const done = this.line(this.buffer.replace(/\r$/, ''));
      this.buffer = '';
      if (done) events.push(done);
    }
    const done = this.dispatch();
    if (done) events.push(done);
    return events;
  }

  private line(line: string): SseEvent | null {
    if (line === '') return this.dispatch();
    if (line.startsWith(':')) return null; // comment / heartbeat
    const colon = line.indexOf(':');
    const field = colon >= 0 ? line.slice(0, colon) : line;
    let value = colon >= 0 ? line.slice(colon + 1) : '';
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'data') this.dataLines.push(value);
    else if (field === 'event') this.eventName = value;
    else if (field === 'id') this.eventId = value;
    return null;
  }

  private dispatch(): SseEvent | null {
    if (!this.dataLines.length && !this.eventName) return null;
    const event: SseEvent = { event: this.eventName, data: this.dataLines.join('\n'), id: this.eventId };
    this.dataLines = []; this.eventName = null;
    return event;
  }
}

export interface StreamDelta { delta: string; finishReason: string | null; done: boolean }

/** Parse one OpenAI-compatible SSE data payload. Returns null for noise. */
export function parseOpenAiStreamData(data: string): StreamDelta | null {
  const trimmed = data.trim();
  if (!trimmed) return null;
  if (trimmed === '[DONE]') return { delta: '', finishReason: null, done: true };
  let json: Record<string, unknown>;
  try { json = JSON.parse(trimmed) as Record<string, unknown>; } catch { return null; }
  const choices = json.choices as Array<Record<string, unknown>> | undefined;
  const first = choices?.[0];
  const deltaObj = (first?.delta ?? first?.message ?? {}) as Record<string, unknown>;
  const delta = typeof deltaObj.content === 'string' ? deltaObj.content : '';
  const finishReason = typeof first?.finish_reason === 'string' ? first.finish_reason : null;
  if (!delta && !finishReason) return null;
  return { delta, finishReason, done: false };
}

export interface StreamOptions {
  fetchFn?: typeof fetch;
  timeoutMs?: number;
  signal?: AbortSignal;
}

/**
 * Stream a chat completion from an OpenAI / OpenAI-compatible endpoint
 * (stream:true). Yields text deltas as they arrive.
 *
 * Redaction caveat: deltas are yielded raw because a secret could be split
 * across deltas and per-delta redaction would miss it. Callers that persist
 * or display the full text MUST run redactSecrets over the accumulated
 * result (collectStreamedChat does). Do not log raw deltas.
 */
export async function* streamOpenAiCompatibleChat(
  cfg: AiCallConfig, messages: ChatMessage[], opts: StreamOptions = {},
): AsyncGenerator<StreamDelta> {
  if (cfg.kind !== 'openai' && cfg.kind !== 'openai-compatible') {
    throw new AiProviderError('ai_streaming_unsupported',
      `streaming is implemented for openai/openai-compatible only, not ${cfg.kind}`);
  }
  const base = resolveBaseUrl(cfg.kind, cfg.baseUrl);
  assertSafeBaseUrl(cfg.kind, base);
  const fetchFn = opts.fetchFn ?? fetch;
  let res: Response;
  try {
    res = await fetchFn(`${base}/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json', accept: 'text/event-stream',
        ...(cfg.apiKey ? { authorization: `Bearer ${cfg.apiKey}` } : {}),
      },
      body: JSON.stringify({
        model: cfg.model, messages, temperature: cfg.temperature,
        max_tokens: cfg.maxTokens, stream: true,
      }),
      signal: opts.signal ?? AbortSignal.timeout(opts.timeoutMs ?? 120_000),
    });
  } catch (err) {
    throw new AiProviderError('ai_provider_unreachable',
      `AI provider unreachable: ${redactSecrets(String((err as Error)?.message ?? err), cfg.apiKey ? [cfg.apiKey] : []).slice(0, 200)}`);
  }
  if (!res.ok || !res.body) {
    const detail = res.body ? await res.text().catch(() => '') : '';
    throw new AiProviderError(res.status === 429 ? 'ai_provider_rate_limited' : 'ai_provider_error',
      `AI provider returned ${res.status}: ${redactSecrets(detail.slice(0, 300), cfg.apiKey ? [cfg.apiKey] : [])}`);
  }
  const parser = new SseParser();
  const decoder = new TextDecoder();
  const reader = res.body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      const text = done ? decoder.decode() : decoder.decode(value, { stream: true });
      const events = done ? [...parser.push(text), ...parser.flush()] : parser.push(text);
      for (const event of events) {
        const parsed = parseOpenAiStreamData(event.data);
        if (parsed) yield parsed;
        if (parsed?.done) return;
      }
      if (done) return;
    }
  } finally {
    reader.releaseLock();
  }
}

/**
 * Streaming with provider fallback: if a candidate fails BEFORE the first
 * delta, the next candidate is tried. Once deltas have been yielded the
 * stream is committed — a mid-stream failure propagates (text already sent
 * to the client cannot be unsent or silently restarted).
 * Only openai/openai-compatible candidates can stream; others are skipped
 * with a recorded attempt.
 */
export async function* streamChatWithFallback(
  candidates: ProviderCandidate[], feature: Exclude<AiFeature, 'embeddings'>,
  messages: ChatMessage[], opts: StreamOptions & { onAttempt?: (a: RoutingAttempt) => void } = {},
): AsyncGenerator<StreamDelta & { providerId: string; model: string }> {
  const ordered = orderCandidates(candidates, feature);
  const attempts: RoutingAttempt[] = [];
  let lastError: unknown = null;
  for (const { candidate, model, skipReason } of ordered) {
    const streamable = candidate.kind === 'openai' || candidate.kind === 'openai-compatible';
    const skip = skipReason ?? (streamable ? undefined : 'streaming_unsupported_for_kind');
    if (skip) {
      const attempt: RoutingAttempt = { providerId: candidate.id, model: model || null, ok: false, code: skip, latencyMs: 0 };
      attempts.push(attempt); opts.onAttempt?.(attempt);
      continue;
    }
    const started = Date.now();
    let yielded = false;
    try {
      for await (const delta of streamOpenAiCompatibleChat(toCallConfig(candidate, model), messages, opts)) {
        yielded = true;
        yield { ...delta, providerId: candidate.id, model };
        if (delta.done) break;
      }
      const attempt: RoutingAttempt = { providerId: candidate.id, model, ok: true, latencyMs: Date.now() - started };
      attempts.push(attempt); opts.onAttempt?.(attempt);
      return;
    } catch (err) {
      lastError = err;
      const attempt: RoutingAttempt = {
        providerId: candidate.id, model, ok: false,
        code: err instanceof AiProviderError ? err.code : 'ai_provider_error',
        message: redactSecrets(String((err as Error)?.message ?? err), candidate.apiKey ? [candidate.apiKey] : []).slice(0, 300),
        latencyMs: Date.now() - started,
      };
      attempts.push(attempt); opts.onAttempt?.(attempt);
      if (yielded) throw err;
      if (!isRetryableProviderError(err)) break;
    }
  }
  if (!attempts.some((a) => a.code && !['inactive', 'monthly_quota_exhausted', 'streaming_unsupported_for_kind'].includes(a.code) && !a.code.startsWith('no_model'))) {
    throw new AiRoutingError('ai_not_configured', `no streamable AI provider configured for feature ${feature}`, attempts);
  }
  const code = lastError instanceof AiProviderError ? lastError.code : 'ai_provider_error';
  throw new AiRoutingError(code, `all streamable AI providers failed for feature ${feature}`, attempts);
}

/** Drain a delta stream into redacted full text (safe to persist/display). */
export async function collectStreamedChat(
  stream: AsyncIterable<StreamDelta>, exactSecrets: string[] = [],
): Promise<{ text: string; finishReason: string | null; deltaCount: number }> {
  let text = '';
  let finishReason: string | null = null;
  let deltaCount = 0;
  for await (const d of stream) {
    if (d.delta) { text += d.delta; deltaCount++; }
    if (d.finishReason) finishReason = d.finishReason;
  }
  return { text: redactSecrets(text, exactSecrets), finishReason, deltaCount };
}
