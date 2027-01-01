/**
 * Phase 9 — transactional email: provider-agnostic types.
 *
 * Standalone module (no imports from devpilot.service/controller/store) so it
 * can be wired into the controller later without a refactor. Zero new
 * dependencies: HTTP providers use global fetch, SMTP is implemented in
 * ./smtp.ts over node:net/node:tls (nodemailer is not installed; see
 * docs/phase9-integrations.md for the trade-off).
 */

export type EmailLocale = 'ar' | 'en';

export interface EmailAddress {
  email: string;
  name?: string;
}

export interface EmailMessage {
  to: EmailAddress[];
  cc?: EmailAddress[];
  replyTo?: EmailAddress;
  subject: string;
  text: string;
  html?: string;
  /** Extra headers. Names/values are validated against header injection. */
  headers?: Record<string, string>;
  /** Provider tags/categories where supported (Resend tags, SendGrid categories). */
  tags?: string[];
  /**
   * Caller-supplied deduplication key. Forwarded to providers that support it
   * (Resend `Idempotency-Key`) and used by the delivery queue to dedupe.
   */
  idempotencyKey?: string;
}

export interface EmailSendResult {
  provider: string;
  /** Provider message id when the provider returns one, else null. */
  messageId: string | null;
  accepted: string[];
}

export interface EmailProvider {
  readonly name: string;
  readonly configured: boolean;
  send(message: EmailMessage): Promise<EmailSendResult>;
}

/** Injectable fetch so tests never touch the network. */
export type FetchFn = typeof fetch;

/**
 * Thrown when no provider is configured (or the selected provider is missing
 * env keys). Callers map this to `503 email_not_configured`, mirroring the
 * existing `ai_not_configured` convention — never fake a successful send.
 */
export class EmailNotConfiguredError extends Error {
  readonly code = 'email_not_configured';
  /** Names of missing env vars (names only, never values). */
  readonly missing: string[];
  constructor(missing: string[] = [], detail?: string) {
    super(detail ?? `Email is not configured${missing.length ? ` (missing: ${missing.join(', ')})` : ''}`);
    this.name = 'EmailNotConfiguredError';
    this.missing = missing;
  }
}

export class EmailProviderError extends Error {
  readonly code = 'email_provider_error';
  readonly provider: string;
  readonly status: number | null;
  /** True for 429/5xx/network failures — safe for the queue to retry. */
  readonly retryable: boolean;
  constructor(provider: string, message: string, opts: { status?: number | null; retryable?: boolean } = {}) {
    super(message);
    this.name = 'EmailProviderError';
    this.provider = provider;
    this.status = opts.status ?? null;
    this.retryable = opts.retryable ?? (this.status === 429 || (this.status !== null && this.status >= 500));
  }
}

export class EmailValidationError extends Error {
  readonly code = 'email_validation_error';
  constructor(message: string) {
    super(message);
    this.name = 'EmailValidationError';
  }
}

const EMAIL_RE = /^[^\s@<>()[\]\\.,;:"']+@[^\s@<>()[\]\\.,;:"']+\.[^\s@<>()[\]\\.,;:"']+$/;
export const MAX_RECIPIENTS = 50;

export function isValidEmail(email: string): boolean {
  return email.length <= 254 && EMAIL_RE.test(email);
}

function assertNoHeaderInjection(value: string, field: string): void {
  if (/[\r\n]/.test(value)) throw new EmailValidationError(`${field} must not contain CR/LF`);
}

/** Validate at the boundary; throws EmailValidationError. */
export function validateEmailMessage(message: EmailMessage): void {
  if (!Array.isArray(message.to) || message.to.length === 0) {
    throw new EmailValidationError('at least one recipient is required');
  }
  const all = [...message.to, ...(message.cc ?? [])];
  if (all.length > MAX_RECIPIENTS) throw new EmailValidationError(`too many recipients (max ${MAX_RECIPIENTS})`);
  for (const addr of all) {
    if (!isValidEmail(addr.email)) throw new EmailValidationError(`invalid recipient email: ${addr.email}`);
    if (addr.name) assertNoHeaderInjection(addr.name, 'recipient name');
  }
  if (message.replyTo && !isValidEmail(message.replyTo.email)) {
    throw new EmailValidationError(`invalid replyTo email: ${message.replyTo.email}`);
  }
  if (!message.subject.trim()) throw new EmailValidationError('subject is required');
  assertNoHeaderInjection(message.subject, 'subject');
  if (!message.text.trim() && !message.html?.trim()) throw new EmailValidationError('text or html body is required');
  for (const [name, value] of Object.entries(message.headers ?? {})) {
    if (!/^[A-Za-z0-9-]+$/.test(name)) throw new EmailValidationError(`invalid header name: ${name}`);
    assertNoHeaderInjection(value, `header ${name}`);
  }
}

export function formatAddress(addr: EmailAddress): string {
  return addr.name ? `${addr.name} <${addr.email}>` : addr.email;
}

/** Provider used when email is not configured: explicit failure, never fake success. */
export class NotConfiguredEmailProvider implements EmailProvider {
  readonly name = 'not-configured';
  readonly configured = false;
  constructor(private readonly missing: string[] = []) {}
  async send(): Promise<EmailSendResult> {
    throw new EmailNotConfiguredError(this.missing);
  }
}
