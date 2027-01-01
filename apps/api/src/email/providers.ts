/**
 * Phase 9 — HTTP email providers via global fetch (zero dependencies):
 * Resend, SendGrid, Amazon SES (v2 SendEmail, SigV4-signed with node:crypto),
 * plus a dev-only log provider. Base URLs are overridable for tests/mocks;
 * production defaults are the providers' public endpoints.
 */
import { createHash, createHmac } from 'node:crypto';
import {
  EmailProviderError,
  formatAddress,
  validateEmailMessage,
  type EmailAddress,
  type EmailMessage,
  type EmailProvider,
  type EmailSendResult,
  type FetchFn,
} from './types';

async function readErrorBody(res: Response): Promise<string> {
  const text = await res.text().catch(() => '');
  return text.slice(0, 500);
}

function networkError(provider: string, err: unknown): EmailProviderError {
  return new EmailProviderError(provider, `${provider} request failed: ${(err as Error).message}`, { retryable: true });
}

// ---------------------------------------------------------------- Resend
export interface ResendOptions {
  apiKey: string;
  from: EmailAddress;
  baseUrl?: string;
  fetchFn?: FetchFn;
}

export class ResendEmailProvider implements EmailProvider {
  readonly name = 'resend';
  readonly configured = true;
  constructor(private opts: ResendOptions) {}

  async send(message: EmailMessage): Promise<EmailSendResult> {
    validateEmailMessage(message);
    const fetchFn = this.opts.fetchFn ?? fetch;
    const headers: Record<string, string> = {
      authorization: `Bearer ${this.opts.apiKey}`,
      'content-type': 'application/json',
    };
    if (message.idempotencyKey) headers['idempotency-key'] = message.idempotencyKey;
    let res: Response;
    try {
      res = await fetchFn(`${(this.opts.baseUrl ?? 'https://api.resend.com').replace(/\/$/, '')}/emails`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          from: formatAddress(this.opts.from),
          to: message.to.map(formatAddress),
          cc: message.cc?.map(formatAddress),
          reply_to: message.replyTo ? formatAddress(message.replyTo) : undefined,
          subject: message.subject,
          text: message.text,
          html: message.html,
          headers: message.headers,
          tags: message.tags?.map((name) => ({ name, value: '1' })),
        }),
        signal: AbortSignal.timeout(30_000),
      });
    } catch (err) {
      throw networkError(this.name, err);
    }
    if (!res.ok) {
      throw new EmailProviderError(this.name, `Resend error ${res.status}: ${await readErrorBody(res)}`, { status: res.status });
    }
    const json = (await res.json().catch(() => ({}))) as { id?: string };
    return { provider: this.name, messageId: json.id ?? null, accepted: message.to.map((t) => t.email) };
  }
}

// ---------------------------------------------------------------- SendGrid
export interface SendGridOptions {
  apiKey: string;
  from: EmailAddress;
  baseUrl?: string;
  fetchFn?: FetchFn;
}

export class SendGridEmailProvider implements EmailProvider {
  readonly name = 'sendgrid';
  readonly configured = true;
  constructor(private opts: SendGridOptions) {}

  async send(message: EmailMessage): Promise<EmailSendResult> {
    validateEmailMessage(message);
    const fetchFn = this.opts.fetchFn ?? fetch;
    const content: Array<{ type: string; value: string }> = [{ type: 'text/plain', value: message.text }];
    if (message.html) content.push({ type: 'text/html', value: message.html });
    let res: Response;
    try {
      res = await fetchFn(`${(this.opts.baseUrl ?? 'https://api.sendgrid.com').replace(/\/$/, '')}/v3/mail/send`, {
        method: 'POST',
        headers: { authorization: `Bearer ${this.opts.apiKey}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          personalizations: [{
            to: message.to.map((t) => ({ email: t.email, name: t.name })),
            cc: message.cc?.map((t) => ({ email: t.email, name: t.name })),
            subject: message.subject,
          }],
          from: { email: this.opts.from.email, name: this.opts.from.name },
          reply_to: message.replyTo ? { email: message.replyTo.email, name: message.replyTo.name } : undefined,
          content,
          headers: message.headers,
          categories: message.tags,
          custom_args: message.idempotencyKey ? { idempotency_key: message.idempotencyKey } : undefined,
        }),
        signal: AbortSignal.timeout(30_000),
      });
    } catch (err) {
      throw networkError(this.name, err);
    }
    if (!res.ok) {
      throw new EmailProviderError(this.name, `SendGrid error ${res.status}: ${await readErrorBody(res)}`, { status: res.status });
    }
    // SendGrid returns 202 with the message id in X-Message-Id.
    return {
      provider: this.name,
      messageId: res.headers.get('x-message-id'),
      accepted: message.to.map((t) => t.email),
    };
  }
}

// ---------------------------------------------------------------- Amazon SES
export interface SesOptions {
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
  from: EmailAddress;
  /** Override for tests/mocks; default https://email.{region}.amazonaws.com */
  baseUrl?: string;
  fetchFn?: FetchFn;
  /** Injectable clock for deterministic SigV4 tests. */
  now?: () => Date;
}

function sha256Hex(data: string): string {
  return createHash('sha256').update(data, 'utf8').digest('hex');
}
function hmac(key: Buffer | string, data: string): Buffer {
  return createHmac('sha256', key).update(data, 'utf8').digest();
}

/**
 * AWS Signature Version 4 signing (service `ses`). Exported for tests.
 * Returns headers to merge into the request; never logs the secret.
 */
export function signAwsV4(opts: {
  method: string;
  url: URL;
  body: string;
  region: string;
  service: string;
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
  now: Date;
}): Record<string, string> {
  const amzDate = opts.now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const dateStamp = amzDate.slice(0, 8);
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    host: opts.url.host,
    'x-amz-date': amzDate,
  };
  if (opts.sessionToken) headers['x-amz-security-token'] = opts.sessionToken;
  const signedHeaderNames = Object.keys(headers).sort();
  const canonicalHeaders = signedHeaderNames.map((n) => `${n}:${headers[n].trim()}\n`).join('');
  const canonicalRequest = [
    opts.method.toUpperCase(),
    opts.url.pathname,
    opts.url.searchParams.toString(),
    canonicalHeaders,
    signedHeaderNames.join(';'),
    sha256Hex(opts.body),
  ].join('\n');
  const scope = `${dateStamp}/${opts.region}/${opts.service}/aws4_request`;
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256Hex(canonicalRequest)].join('\n');
  const kDate = hmac(`AWS4${opts.secretAccessKey}`, dateStamp);
  const kRegion = hmac(kDate, opts.region);
  const kService = hmac(kRegion, opts.service);
  const kSigning = hmac(kService, 'aws4_request');
  const signature = createHmac('sha256', kSigning).update(stringToSign, 'utf8').digest('hex');
  return {
    ...headers,
    authorization:
      `AWS4-HMAC-SHA256 Credential=${opts.accessKeyId}/${scope}, ` +
      `SignedHeaders=${signedHeaderNames.join(';')}, Signature=${signature}`,
  };
}

export class SesEmailProvider implements EmailProvider {
  readonly name = 'ses';
  readonly configured = true;
  constructor(private opts: SesOptions) {}

  async send(message: EmailMessage): Promise<EmailSendResult> {
    validateEmailMessage(message);
    const fetchFn = this.opts.fetchFn ?? fetch;
    const base = (this.opts.baseUrl ?? `https://email.${this.opts.region}.amazonaws.com`).replace(/\/$/, '');
    const url = new URL(`${base}/v2/email/outbound-emails`);
    const body = JSON.stringify({
      FromEmailAddress: formatAddress(this.opts.from),
      Destination: {
        ToAddresses: message.to.map(formatAddress),
        CcAddresses: message.cc?.map(formatAddress),
      },
      ReplyToAddresses: message.replyTo ? [formatAddress(message.replyTo)] : undefined,
      Content: {
        Simple: {
          Subject: { Data: message.subject, Charset: 'UTF-8' },
          Body: {
            Text: { Data: message.text, Charset: 'UTF-8' },
            Html: message.html ? { Data: message.html, Charset: 'UTF-8' } : undefined,
          },
          Headers: Object.entries(message.headers ?? {}).map(([Name, Value]) => ({ Name, Value })),
        },
      },
      EmailTags: message.tags?.map((Name) => ({ Name, Value: '1' })),
    });
    const headers = signAwsV4({
      method: 'POST',
      url,
      body,
      region: this.opts.region,
      service: 'ses',
      accessKeyId: this.opts.accessKeyId,
      secretAccessKey: this.opts.secretAccessKey,
      sessionToken: this.opts.sessionToken,
      now: this.opts.now?.() ?? new Date(),
    });
    let res: Response;
    try {
      res = await fetchFn(url.toString(), { method: 'POST', headers, body, signal: AbortSignal.timeout(30_000) });
    } catch (err) {
      throw networkError(this.name, err);
    }
    if (!res.ok) {
      throw new EmailProviderError(this.name, `SES error ${res.status}: ${await readErrorBody(res)}`, { status: res.status });
    }
    const json = (await res.json().catch(() => ({}))) as { MessageId?: string };
    return { provider: this.name, messageId: json.MessageId ?? null, accepted: message.to.map((t) => t.email) };
  }
}

// ---------------------------------------------------------------- Dev log
/**
 * Development-only provider: records messages in memory instead of sending.
 * Selected explicitly with EMAIL_PROVIDER=log; the factory refuses it when
 * NODE_ENV=production so it can never silently swallow production mail.
 */
export class LogEmailProvider implements EmailProvider {
  readonly name = 'log';
  readonly configured = true;
  readonly sent: EmailMessage[] = [];
  async send(message: EmailMessage): Promise<EmailSendResult> {
    validateEmailMessage(message);
    this.sent.push(message);
    return { provider: this.name, messageId: `log-${this.sent.length}`, accepted: message.to.map((t) => t.email) };
  }
}
