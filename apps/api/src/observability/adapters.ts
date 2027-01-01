/**
 * Phase 10 (W2) — Optional Sentry + OpenTelemetry (OTLP/HTTP) adapters.
 *
 * Env-gated and honest: without SENTRY_DSN / OTEL_EXPORTER_OTLP_ENDPOINT
 * the adapter reports `{ enabled: false, reason }` and capture calls are
 * explicit no-ops returning `{ delivered: false, reason: 'disabled' }` —
 * never a fake success. When configured, events are sent with fetch
 * (no SDK dependency). Tested with a mock fetch; NOT verified against a
 * real Sentry/OTel collector (external credentials pending).
 */
import { randomBytes } from 'node:crypto';
import { currentCorrelationId, redact } from './index';

export interface AdapterStatus {
  enabled: boolean;
  reason?: string;
}

export interface DeliveryResult {
  delivered: boolean;
  reason?: string;
  status?: number;
}

/* ------------------------------------------------------------------ */
/* Sentry                                                              */
/* ------------------------------------------------------------------ */

export interface SentryConfig {
  dsn: string;
  environment?: string;
  release?: string;
  fetchFn?: typeof fetch;
}

interface ParsedDsn {
  envelopeUrl: string;
  publicKey: string;
}

export function parseSentryDsn(dsn: string): ParsedDsn {
  const u = new URL(dsn);
  const publicKey = u.username;
  const projectId = u.pathname.replace(/^\//, '');
  if (!publicKey || !projectId) throw new Error('invalid SENTRY_DSN: missing key or project id');
  return {
    envelopeUrl: `${u.protocol}//${u.host}/api/${projectId}/envelope/`,
    publicKey,
  };
}

export class SentryAdapter {
  readonly status: AdapterStatus;
  private readonly parsed: ParsedDsn | null;
  private readonly fetchFn: typeof fetch;

  constructor(private readonly config: SentryConfig | null) {
    this.fetchFn = config?.fetchFn ?? fetch;
    if (!config?.dsn) {
      this.parsed = null;
      this.status = { enabled: false, reason: 'SENTRY_DSN not configured' };
    } else {
      try {
        this.parsed = parseSentryDsn(config.dsn);
        this.status = { enabled: true };
      } catch (e) {
        this.parsed = null;
        this.status = { enabled: false, reason: e instanceof Error ? e.message : String(e) };
      }
    }
  }

  static fromEnv(
    env: Record<string, string | undefined>,
    fetchFn?: typeof fetch,
  ): SentryAdapter {
    if (!env.SENTRY_DSN) return new SentryAdapter(null);
    return new SentryAdapter({
      dsn: env.SENTRY_DSN,
      environment: env.SENTRY_ENVIRONMENT ?? env.NODE_ENV,
      release: env.SENTRY_RELEASE,
      fetchFn,
    });
  }

  async captureException(
    error: unknown,
    context: Record<string, unknown> = {},
  ): Promise<DeliveryResult> {
    if (!this.status.enabled || !this.parsed || !this.config) {
      return { delivered: false, reason: this.status.reason ?? 'disabled' };
    }
    const err = error instanceof Error ? error : new Error(String(error));
    const eventId = randomBytes(16).toString('hex');
    const event = {
      event_id: eventId,
      timestamp: new Date().toISOString(),
      platform: 'node',
      level: 'error',
      environment: this.config.environment,
      release: this.config.release,
      exception: {
        values: [{ type: err.name, value: err.message, stacktrace: { frames: [] } }],
      },
      tags: { correlationId: currentCorrelationId() ?? 'none' },
      extra: redact(context) as Record<string, unknown>,
    };
    const envelope = [
      JSON.stringify({ event_id: eventId, sent_at: new Date().toISOString(), dsn: this.config.dsn }),
      JSON.stringify({ type: 'event' }),
      JSON.stringify(event),
    ].join('\n');
    try {
      const res = await this.fetchFn(this.parsed.envelopeUrl, {
        method: 'POST',
        headers: {
          'content-type': 'application/x-sentry-envelope',
          'x-sentry-auth': `Sentry sentry_version=7, sentry_key=${this.parsed.publicKey}, sentry_client=devpilot/0.1`,
        },
        body: envelope,
      });
      return { delivered: res.ok, status: res.status, reason: res.ok ? undefined : `sentry HTTP ${res.status}` };
    } catch (e) {
      return { delivered: false, reason: e instanceof Error ? e.message : String(e) };
    }
  }
}

/* ------------------------------------------------------------------ */
/* OpenTelemetry OTLP/HTTP (traces)                                    */
/* ------------------------------------------------------------------ */

export interface OtelConfig {
  /** e.g. http://otel-collector:4318 (traces posted to /v1/traces) */
  endpoint: string;
  serviceName?: string;
  headers?: Record<string, string>;
  fetchFn?: typeof fetch;
}

export interface SpanInput {
  name: string;
  startTimeMs: number;
  endTimeMs: number;
  attributes?: Record<string, string | number | boolean>;
  status?: 'ok' | 'error';
}

function otlpAttributes(attrs: Record<string, string | number | boolean>) {
  return Object.entries(attrs).map(([key, value]) => ({
    key,
    value: typeof value === 'string'
      ? { stringValue: value }
      : typeof value === 'boolean'
        ? { boolValue: value }
        : { doubleValue: value },
  }));
}

export class OtelAdapter {
  readonly status: AdapterStatus;
  private readonly fetchFn: typeof fetch;

  constructor(private readonly config: OtelConfig | null) {
    this.fetchFn = config?.fetchFn ?? fetch;
    this.status = config?.endpoint
      ? { enabled: true }
      : { enabled: false, reason: 'OTEL_EXPORTER_OTLP_ENDPOINT not configured' };
  }

  static fromEnv(
    env: Record<string, string | undefined>,
    fetchFn?: typeof fetch,
  ): OtelAdapter {
    const endpoint = env.OTEL_EXPORTER_OTLP_ENDPOINT;
    if (!endpoint) return new OtelAdapter(null);
    const headers: Record<string, string> = {};
    for (const pair of (env.OTEL_EXPORTER_OTLP_HEADERS ?? '').split(',')) {
      const idx = pair.indexOf('=');
      if (idx > 0) headers[pair.slice(0, idx).trim()] = pair.slice(idx + 1).trim();
    }
    return new OtelAdapter({
      endpoint: endpoint.replace(/\/$/, ''),
      serviceName: env.OTEL_SERVICE_NAME ?? 'devpilot-api',
      headers,
      fetchFn,
    });
  }

  async sendSpan(span: SpanInput): Promise<DeliveryResult> {
    if (!this.status.enabled || !this.config) {
      return { delivered: false, reason: this.status.reason ?? 'disabled' };
    }
    const traceId = randomBytes(16).toString('hex');
    const spanId = randomBytes(8).toString('hex');
    const payload = {
      resourceSpans: [{
        resource: {
          attributes: otlpAttributes({ 'service.name': this.config.serviceName ?? 'devpilot-api' }),
        },
        scopeSpans: [{
          scope: { name: 'devpilot-observability' },
          spans: [{
            traceId,
            spanId,
            name: span.name,
            kind: 2, // SERVER
            startTimeUnixNano: String(Math.round(span.startTimeMs * 1e6)),
            endTimeUnixNano: String(Math.round(span.endTimeMs * 1e6)),
            attributes: otlpAttributes({
              ...(span.attributes ?? {}),
              ...(currentCorrelationId() ? { correlationId: currentCorrelationId() as string } : {}),
            }),
            status: { code: span.status === 'error' ? 2 : 1 },
          }],
        }],
      }],
    };
    try {
      const res = await this.fetchFn(`${this.config.endpoint}/v1/traces`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(this.config.headers ?? {}) },
        body: JSON.stringify(payload),
      });
      return { delivered: res.ok, status: res.status, reason: res.ok ? undefined : `otlp HTTP ${res.status}` };
    } catch (e) {
      return { delivered: false, reason: e instanceof Error ? e.message : String(e) };
    }
  }
}
