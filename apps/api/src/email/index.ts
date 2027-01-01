/**
 * Phase 9 — email entry point: env-driven provider factory + facade service.
 *
 * Env (see docs/phase9-integrations.md for the full table + SPF/DKIM/DMARC):
 *   EMAIL_PROVIDER   resend | sendgrid | ses | smtp | log (dev only) | (unset = not configured)
 *   EMAIL_FROM       sender address, e.g. no-reply@futuremind.ps
 *   EMAIL_FROM_NAME  display name (default "DevPilot AI")
 *   RESEND_API_KEY / SENDGRID_API_KEY
 *   AWS_SES_REGION + AWS_ACCESS_KEY_ID + AWS_SECRET_ACCESS_KEY (+ AWS_SESSION_TOKEN)
 *   SMTP_HOST / SMTP_PORT / SMTP_SECURITY (implicit|starttls|none) / SMTP_USER / SMTP_PASS
 *
 * Unconfigured is explicit: the provider reports configured=false and send()
 * throws EmailNotConfiguredError (map to 503 email_not_configured). Nothing
 * is ever silently dropped or faked as sent.
 */
import {
  EmailNotConfiguredError,
  NotConfiguredEmailProvider,
  isValidEmail,
  type EmailAddress,
  type EmailLocale,
  type EmailMessage,
  type EmailProvider,
  type EmailSendResult,
  type FetchFn,
} from './types';
import { LogEmailProvider, ResendEmailProvider, SendGridEmailProvider, SesEmailProvider } from './providers';
import { SmtpEmailProvider } from './smtp';
import { EmailDeliveryQueue, enqueueEmailJob, type DeliveryRecord, type EmailQueueOptions } from './queue';
import type { Queue } from '../queues';
import { queueFromEnv } from '../queues/worker';
import { renderEmailTemplate, type EmailTemplateData, type EmailTemplateKind } from './templates';

export * from './types';
export * from './templates';
export * from './providers';
export * from './smtp';
export * from './queue';

export type EnvMap = Record<string, string | undefined>;

export interface EmailFactoryResult {
  provider: EmailProvider;
  from: EmailAddress | null;
  /** Missing env var names when not configured (names only, never values). */
  missing: string[];
}

export function createEmailProviderFromEnv(
  env: EnvMap = process.env,
  opts: { fetchFn?: FetchFn } = {},
): EmailFactoryResult {
  const kind = (env.EMAIL_PROVIDER ?? '').trim().toLowerCase();
  const fromEmail = env.EMAIL_FROM?.trim();
  const from: EmailAddress | null = fromEmail && isValidEmail(fromEmail)
    ? { email: fromEmail, name: env.EMAIL_FROM_NAME?.trim() || 'DevPilot AI' }
    : null;

  const notConfigured = (missing: string[]): EmailFactoryResult => ({
    provider: new NotConfiguredEmailProvider(missing),
    from,
    missing,
  });

  if (!kind) return notConfigured(['EMAIL_PROVIDER']);
  if (kind === 'log') {
    if (env.NODE_ENV === 'production') {
      return notConfigured(['EMAIL_PROVIDER (log provider is dev-only; set a real provider)']);
    }
    return { provider: new LogEmailProvider(), from: from ?? { email: 'dev@localhost', name: 'DevPilot AI' }, missing: [] };
  }
  if (!from) return notConfigured(['EMAIL_FROM']);

  switch (kind) {
    case 'resend': {
      if (!env.RESEND_API_KEY) return notConfigured(['RESEND_API_KEY']);
      return { provider: new ResendEmailProvider({ apiKey: env.RESEND_API_KEY, from, baseUrl: env.RESEND_BASE_URL, fetchFn: opts.fetchFn }), from, missing: [] };
    }
    case 'sendgrid': {
      if (!env.SENDGRID_API_KEY) return notConfigured(['SENDGRID_API_KEY']);
      return { provider: new SendGridEmailProvider({ apiKey: env.SENDGRID_API_KEY, from, baseUrl: env.SENDGRID_BASE_URL, fetchFn: opts.fetchFn }), from, missing: [] };
    }
    case 'ses': {
      const missing = ['AWS_SES_REGION', 'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY'].filter((k) => !env[k]);
      if (missing.length) return notConfigured(missing);
      return {
        provider: new SesEmailProvider({
          region: env.AWS_SES_REGION as string,
          accessKeyId: env.AWS_ACCESS_KEY_ID as string,
          secretAccessKey: env.AWS_SECRET_ACCESS_KEY as string,
          sessionToken: env.AWS_SESSION_TOKEN,
          from,
          baseUrl: env.AWS_SES_BASE_URL,
          fetchFn: opts.fetchFn,
        }),
        from,
        missing: [],
      };
    }
    case 'smtp': {
      if (!env.SMTP_HOST) return notConfigured(['SMTP_HOST']);
      const security = (env.SMTP_SECURITY ?? '').toLowerCase();
      return {
        provider: new SmtpEmailProvider({
          host: env.SMTP_HOST,
          port: env.SMTP_PORT ? Number(env.SMTP_PORT) : undefined,
          security: security === 'implicit' || security === 'starttls' || security === 'none' ? security : undefined,
          username: env.SMTP_USER,
          password: env.SMTP_PASS,
          from,
        }),
        from,
        missing: [],
      };
    }
    default:
      return notConfigured([`EMAIL_PROVIDER (unknown value "${kind}"; expected resend|sendgrid|ses|smtp|log)`]);
  }
}

/**
 * Facade the controller/service layer will call. Construct once at boot:
 *   const email = EmailService.fromEnv();
 *   await email.sendTemplate('verification', 'ar', { email }, { name, actionUrl, code });
 * For non-urgent mail prefer enqueueTemplate() + queue.start() so request
 * latency never depends on the provider; check `configured` to return 503.
 */
export class EmailService {
  readonly queue: EmailDeliveryQueue;
  constructor(
    readonly provider: EmailProvider,
    readonly from: EmailAddress | null,
    readonly missing: string[] = [],
    queueOpts: EmailQueueOptions = {},
  ) {
    this.queue = new EmailDeliveryQueue(provider, queueOpts);
  }

  static fromEnv(env: EnvMap = process.env, opts: { fetchFn?: FetchFn; queue?: EmailQueueOptions } = {}): EmailService {
    const { provider, from, missing } = createEmailProviderFromEnv(env, { fetchFn: opts.fetchFn });
    return new EmailService(provider, from, missing, opts.queue);
  }

  get configured(): boolean {
    return this.provider.configured;
  }

  async send(message: EmailMessage): Promise<EmailSendResult> {
    if (!this.configured) throw new EmailNotConfiguredError(this.missing);
    return this.provider.send(message);
  }

  buildTemplateMessage(
    kind: EmailTemplateKind,
    locale: EmailLocale,
    to: EmailAddress | EmailAddress[],
    data: EmailTemplateData = {},
    extra: Partial<EmailMessage> = {},
  ): EmailMessage {
    const rendered = renderEmailTemplate(kind, locale, data);
    return {
      to: Array.isArray(to) ? to : [to],
      subject: rendered.subject,
      text: rendered.text,
      html: rendered.html,
      tags: [kind],
      ...extra,
    };
  }

  async sendTemplate(
    kind: EmailTemplateKind,
    locale: EmailLocale,
    to: EmailAddress | EmailAddress[],
    data: EmailTemplateData = {},
    extra: Partial<EmailMessage> = {},
  ): Promise<EmailSendResult> {
    return this.send(this.buildTemplateMessage(kind, locale, to, data, extra));
  }

  /** Queue a templated email; returns the delivery-log record immediately. */
  enqueueTemplate(
    kind: EmailTemplateKind,
    locale: EmailLocale,
    to: EmailAddress | EmailAddress[],
    data: EmailTemplateData = {},
    extra: Partial<EmailMessage> = {},
  ): DeliveryRecord {
    return this.queue.enqueue(this.buildTemplateMessage(kind, locale, to, data, extra));
  }

  private distributedQueue: Queue | null = null;

  /** Attach the shared job queue (tests / explicit wiring). Without this,
   *  enqueueTemplateQueued builds one from env on first use: Redis when
   *  REDIS_URL is set, labelled in-memory otherwise (dev/test only). */
  attachDistributedQueue(queue: Queue): void {
    this.distributedQueue = queue;
  }

  /**
   * Phase 10 (W8): queue a templated email for the worker process instead
   * of the in-process delivery queue above. Auth mail keeps the synchronous
   * in-process path (callers need the real outcome before withholding a
   * token); non-urgent mail should use this. In production without
   * REDIS_URL this throws QueueNotConfiguredError (503) — never a silent
   * in-memory fallback. Returns 'queued', not 'sent': delivery happens in
   * the worker and is not claimed here.
   */
  async enqueueTemplateQueued(
    kind: EmailTemplateKind,
    locale: EmailLocale,
    to: EmailAddress | EmailAddress[],
    data: EmailTemplateData = {},
    extra: Partial<EmailMessage> = {},
  ): Promise<{ jobId: string; deduped: boolean; backend: string; status: 'queued' }> {
    if (!this.configured) throw new EmailNotConfiguredError(this.missing);
    this.distributedQueue ??= queueFromEnv(process.env);
    return enqueueEmailJob(
      this.distributedQueue,
      this.buildTemplateMessage(kind, locale, to, data, extra),
    );
  }
}
