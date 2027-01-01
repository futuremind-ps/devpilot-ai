/**
 * Phase 10 (W2) — Observability core: Prometheus text metrics, structured
 * JSON logger with secret redaction, and correlation-id context.
 * Sentry/OTel adapters live in ./adapters.ts (env-gated, explicit disabled).
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';

/* ------------------------------------------------------------------ */
/* Correlation id                                                      */
/* ------------------------------------------------------------------ */

const correlationStore = new AsyncLocalStorage<string>();

export function generateCorrelationId(): string {
  return randomUUID();
}

/** Run `fn` with a correlation id bound to the async context. */
export function withCorrelationId<T>(id: string, fn: () => T): T {
  return correlationStore.run(id, fn);
}

export function currentCorrelationId(): string | undefined {
  return correlationStore.getStore();
}

/** Accept a client-supplied id only if it is safe to echo into logs/headers. */
export function sanitizeCorrelationId(raw: string | undefined): string {
  if (raw && /^[A-Za-z0-9._-]{8,128}$/.test(raw)) return raw;
  return generateCorrelationId();
}

/* ------------------------------------------------------------------ */
/* Structured logger with redaction                                    */
/* ------------------------------------------------------------------ */

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';
const LEVEL_ORDER: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

const SENSITIVE_KEY = /(pass(word)?|secret|token|authorization|api[_-]?key|cookie|credential|private[_-]?key|dsn)/i;
const BEARER_RE = /\bBearer\s+[A-Za-z0-9._~+/-]+=*/g;
const URL_CREDENTIALS_RE = /(\b[a-z][a-z0-9+.-]*:\/\/)[^/@\s:]+:[^/@\s]+@/gi;

export function redactString(value: string): string {
  return value
    .replace(BEARER_RE, 'Bearer [REDACTED]')
    .replace(URL_CREDENTIALS_RE, '$1[REDACTED]@');
}

/** Deep-redact secrets by key name and by value pattern. Cycle-safe. */
export function redact(value: unknown, seen = new WeakSet<object>()): unknown {
  if (typeof value === 'string') return redactString(value);
  if (value === null || typeof value !== 'object') return value;
  if (value instanceof Error) {
    return { name: value.name, message: redactString(value.message) };
  }
  if (seen.has(value)) return '[Circular]';
  seen.add(value);
  if (Array.isArray(value)) return value.map((v) => redact(v, seen));
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    out[k] = SENSITIVE_KEY.test(k) ? '[REDACTED]' : redact(v, seen);
  }
  return out;
}

export interface LoggerOptions {
  level?: LogLevel;
  bindings?: Record<string, unknown>;
  /** Sink for one JSON line; defaults to process.stdout. Injectable for tests. */
  sink?: (line: string) => void;
  now?: () => Date;
}

export class StructuredLogger {
  private readonly level: LogLevel;
  private readonly bindings: Record<string, unknown>;
  private readonly sink: (line: string) => void;
  private readonly now: () => Date;

  constructor(opts: LoggerOptions = {}) {
    this.level = opts.level ?? 'info';
    this.bindings = opts.bindings ?? {};
    this.sink = opts.sink ?? ((line) => process.stdout.write(`${line}\n`));
    this.now = opts.now ?? (() => new Date());
  }

  child(bindings: Record<string, unknown>): StructuredLogger {
    return new StructuredLogger({
      level: this.level,
      bindings: { ...this.bindings, ...bindings },
      sink: this.sink,
      now: this.now,
    });
  }

  private log(level: LogLevel, msg: string, fields?: Record<string, unknown>): void {
    if (LEVEL_ORDER[level] < LEVEL_ORDER[this.level]) return;
    const entry: Record<string, unknown> = {
      ts: this.now().toISOString(),
      level,
      msg: redactString(msg),
      ...this.bindings,
      ...(fields ?? {}),
    };
    const cid = currentCorrelationId();
    if (cid && entry.correlationId === undefined) entry.correlationId = cid;
    this.sink(JSON.stringify(redact(entry)));
  }

  debug(msg: string, fields?: Record<string, unknown>): void { this.log('debug', msg, fields); }
  info(msg: string, fields?: Record<string, unknown>): void { this.log('info', msg, fields); }
  warn(msg: string, fields?: Record<string, unknown>): void { this.log('warn', msg, fields); }
  error(msg: string, fields?: Record<string, unknown>): void { this.log('error', msg, fields); }
}

/* ------------------------------------------------------------------ */
/* Prometheus metrics                                                  */
/* ------------------------------------------------------------------ */

type Labels = Record<string, string>;

function labelKey(labels: Labels): string {
  return Object.keys(labels).sort().map((k) => `${k}=${labels[k]}`).join(',');
}

function escapeLabelValue(v: string): string {
  return v.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');
}

function renderLabels(labels: Labels): string {
  const keys = Object.keys(labels).sort();
  if (keys.length === 0) return '';
  return `{${keys.map((k) => `${k}="${escapeLabelValue(labels[k])}"`).join(',')}}`;
}

const METRIC_NAME_RE = /^[a-zA-Z_:][a-zA-Z0-9_:]*$/;

interface CounterSeries { labels: Labels; value: number }
interface HistogramSeries {
  labels: Labels;
  buckets: number[];
  counts: number[];
  sum: number;
  count: number;
}

export const DEFAULT_HISTOGRAM_BUCKETS = [
  0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10,
];

export class MetricsRegistry {
  private readonly counters = new Map<string, { help: string; series: Map<string, CounterSeries> }>();
  private readonly gauges = new Map<string, { help: string; series: Map<string, CounterSeries> }>();
  private readonly histograms = new Map<string, { help: string; buckets: number[]; series: Map<string, HistogramSeries> }>();

  private assertName(name: string): void {
    if (!METRIC_NAME_RE.test(name)) throw new Error(`invalid metric name: ${name}`);
  }

  incCounter(name: string, help: string, labels: Labels = {}, by = 1): void {
    this.assertName(name);
    let metric = this.counters.get(name);
    if (!metric) { metric = { help, series: new Map() }; this.counters.set(name, metric); }
    const key = labelKey(labels);
    const series = metric.series.get(key) ?? { labels, value: 0 };
    series.value += by;
    metric.series.set(key, series);
  }

  setGauge(name: string, help: string, labels: Labels, value: number): void {
    this.assertName(name);
    let metric = this.gauges.get(name);
    if (!metric) { metric = { help, series: new Map() }; this.gauges.set(name, metric); }
    metric.series.set(labelKey(labels), { labels, value });
  }

  observeHistogram(
    name: string,
    help: string,
    labels: Labels,
    value: number,
    buckets: number[] = DEFAULT_HISTOGRAM_BUCKETS,
  ): void {
    this.assertName(name);
    let metric = this.histograms.get(name);
    if (!metric) { metric = { help, buckets, series: new Map() }; this.histograms.set(name, metric); }
    const key = labelKey(labels);
    let series = metric.series.get(key);
    if (!series) {
      series = { labels, buckets: metric.buckets, counts: metric.buckets.map(() => 0), sum: 0, count: 0 };
      metric.series.set(key, series);
    }
    series.sum += value;
    series.count++;
    series.buckets.forEach((bound, i) => {
      if (value <= bound) series.counts[i]++;
    });
  }

  /** Convenience: time an async operation into a histogram + counter. */
  async time<T>(name: string, labels: Labels, fn: () => Promise<T>): Promise<T> {
    const start = performance.now();
    try {
      const result = await fn();
      this.incCounter(`${name}_total`, `${name} operations`, { ...labels, status: 'ok' });
      return result;
    } catch (e) {
      this.incCounter(`${name}_total`, `${name} operations`, { ...labels, status: 'error' });
      throw e;
    } finally {
      this.observeHistogram(
        `${name}_duration_seconds`, `${name} duration`, labels,
        (performance.now() - start) / 1000,
      );
    }
  }

  /** Render Prometheus text exposition format (version 0.0.4). */
  render(): string {
    const lines: string[] = [];
    for (const [name, metric] of this.counters) {
      lines.push(`# HELP ${name} ${metric.help}`, `# TYPE ${name} counter`);
      for (const s of metric.series.values()) {
        lines.push(`${name}${renderLabels(s.labels)} ${s.value}`);
      }
    }
    for (const [name, metric] of this.gauges) {
      lines.push(`# HELP ${name} ${metric.help}`, `# TYPE ${name} gauge`);
      for (const s of metric.series.values()) {
        lines.push(`${name}${renderLabels(s.labels)} ${s.value}`);
      }
    }
    for (const [name, metric] of this.histograms) {
      lines.push(`# HELP ${name} ${metric.help}`, `# TYPE ${name} histogram`);
      for (const s of metric.series.values()) {
        s.buckets.forEach((bound, i) => {
          lines.push(`${name}_bucket${renderLabels({ ...s.labels, le: String(bound) })} ${s.counts[i]}`);
        });
        lines.push(`${name}_bucket${renderLabels({ ...s.labels, le: '+Inf' })} ${s.count}`);
        lines.push(`${name}_sum${renderLabels(s.labels)} ${s.sum}`);
        lines.push(`${name}_count${renderLabels(s.labels)} ${s.count}`);
      }
    }
    return `${lines.join('\n')}\n`;
  }
}

/* ------------------------------------------------------------------ */
/* Metrics endpoint handler (framework-agnostic)                       */
/* ------------------------------------------------------------------ */

export interface MetricsHandlerResult {
  status: number;
  contentType: string;
  body: string;
}

export interface MetricsHandlerOptions {
  /**
   * When set (METRICS_TOKEN), requests must present it via
   * `Authorization: Bearer <token>` or `x-metrics-token`. When unset the
   * endpoint is open — the wiring wave must restrict it by network policy
   * or set the token; this is documented, not hidden.
   */
  token?: string;
  /** Extra collectors run at scrape time (e.g. queue depth gauges). */
  collect?: () => void | Promise<void>;
}

export function createMetricsHandler(
  registry: MetricsRegistry,
  opts: MetricsHandlerOptions = {},
): (headers: Record<string, string | undefined>) => Promise<MetricsHandlerResult> {
  return async (headers) => {
    if (opts.token) {
      const auth = headers.authorization ?? headers.Authorization;
      const presented = headers['x-metrics-token']
        ?? (auth?.startsWith('Bearer ') ? auth.slice('Bearer '.length) : undefined);
      if (presented !== opts.token) {
        return { status: 401, contentType: 'text/plain', body: 'unauthorized\n' };
      }
    }
    await opts.collect?.();
    return {
      status: 200,
      contentType: 'text/plain; version=0.0.4; charset=utf-8',
      body: registry.render(),
    };
  };
}

/* ------------------------------------------------------------------ */
/* Health aggregation                                                  */
/* ------------------------------------------------------------------ */

export interface HealthCheckResult {
  name: string;
  ok: boolean;
  detail?: string;
  latencyMs: number;
}

export async function runHealthChecks(
  checks: Array<{ name: string; run: () => Promise<{ ok: boolean; detail?: string }> }>,
): Promise<{ ok: boolean; checks: HealthCheckResult[] }> {
  const results: HealthCheckResult[] = [];
  for (const check of checks) {
    const start = performance.now();
    try {
      const r = await check.run();
      results.push({ name: check.name, ok: r.ok, detail: r.detail, latencyMs: Math.round(performance.now() - start) });
    } catch (e) {
      results.push({
        name: check.name,
        ok: false,
        detail: e instanceof Error ? e.message : String(e),
        latencyMs: Math.round(performance.now() - start),
      });
    }
  }
  return { ok: results.every((r) => r.ok), checks: results };
}
