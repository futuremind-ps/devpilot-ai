/**
 * Phase 9 — minimal SMTP client (zero dependencies; nodemailer is not
 * installed in this repo and adding it was out of scope for this worker).
 *
 * Supports: implicit TLS (port 465), STARTTLS upgrade (port 587), AUTH LOGIN
 * and AUTH PLAIN, multipart/alternative MIME with UTF-8 encoded-word headers
 * (Arabic subjects/names), dot-stuffing, per-command timeouts.
 * Not supported (use Resend/SendGrid/SES or add nodemailer later if needed):
 * attachments, DSN, SMTPUTF8 envelope addresses, connection pooling.
 */
import { connect as netConnect, type Socket } from 'node:net';
import { connect as tlsConnect } from 'node:tls';
import { randomUUID } from 'node:crypto';
import {
  EmailProviderError,
  formatAddress,
  validateEmailMessage,
  type EmailAddress,
  type EmailMessage,
  type EmailProvider,
  type EmailSendResult,
} from './types';

export interface SmtpOptions {
  host: string;
  port?: number;
  /** 'implicit' = TLS from connect (465); 'starttls' = upgrade (587); 'none' = plain (dev/local only). */
  security?: 'implicit' | 'starttls' | 'none';
  username?: string;
  password?: string;
  from: EmailAddress;
  /** EHLO hostname. */
  clientName?: string;
  timeoutMs?: number;
  /** Reject invalid certs (default true). Never disable in production. */
  rejectUnauthorized?: boolean;
}

function encodeWord(value: string): string {
  // RFC 2047 encoded-word for non-ASCII header values.
  return /^[\x20-\x7e]*$/.test(value) ? value : `=?UTF-8?B?${Buffer.from(value, 'utf8').toString('base64')}?=`;
}

function formatHeaderAddress(addr: EmailAddress): string {
  return addr.name ? `${encodeWord(addr.name)} <${addr.email}>` : addr.email;
}

function base64Block(text: string): string {
  return Buffer.from(text, 'utf8').toString('base64').replace(/(.{76})/g, '$1\r\n');
}

/** Build the RFC 5322 message. Exported for tests/inspection. */
export function buildMimeMessage(message: EmailMessage, from: EmailAddress, date = new Date()): string {
  const boundary = `devpilot-${randomUUID()}`;
  const domain = from.email.split('@')[1] ?? 'localhost';
  const headers: string[] = [
    `From: ${formatHeaderAddress(from)}`,
    `To: ${message.to.map(formatHeaderAddress).join(', ')}`,
  ];
  if (message.cc?.length) headers.push(`Cc: ${message.cc.map(formatHeaderAddress).join(', ')}`);
  if (message.replyTo) headers.push(`Reply-To: ${formatHeaderAddress(message.replyTo)}`);
  headers.push(
    `Subject: ${encodeWord(message.subject)}`,
    `Date: ${date.toUTCString()}`,
    `Message-ID: <${randomUUID()}@${domain}>`,
    'MIME-Version: 1.0',
  );
  for (const [name, value] of Object.entries(message.headers ?? {})) {
    headers.push(`${name}: ${encodeWord(value)}`);
  }

  if (!message.html) {
    headers.push('Content-Type: text/plain; charset=utf-8', 'Content-Transfer-Encoding: base64');
    return `${headers.join('\r\n')}\r\n\r\n${base64Block(message.text)}\r\n`;
  }
  headers.push(`Content-Type: multipart/alternative; boundary="${boundary}"`);
  return [
    headers.join('\r\n'),
    '',
    `--${boundary}`,
    'Content-Type: text/plain; charset=utf-8',
    'Content-Transfer-Encoding: base64',
    '',
    base64Block(message.text),
    `--${boundary}`,
    'Content-Type: text/html; charset=utf-8',
    'Content-Transfer-Encoding: base64',
    '',
    base64Block(message.html),
    `--${boundary}--`,
    '',
  ].join('\r\n');
}

/** Dot-stuffing per RFC 5321 §4.5.2 so a lone "." line cannot end DATA early. */
export function dotStuff(data: string): string {
  return data.replace(/\r\n/g, '\n').replace(/\n/g, '\r\n').replace(/^\./gm, '..');
}

interface SmtpReply {
  code: number;
  lines: string[];
}

class SmtpConnection {
  private buffer = '';
  private waiters: Array<{ resolve: (r: SmtpReply) => void; reject: (e: Error) => void }> = [];
  private failure: Error | null = null;

  constructor(private socket: Socket, private timeoutMs: number) {
    this.attach(socket);
  }

  private attach(socket: Socket): void {
    socket.setEncoding('utf8');
    socket.setTimeout(this.timeoutMs);
    socket.on('data', (chunk: string) => {
      this.buffer += chunk;
      this.drain();
    });
    socket.on('timeout', () => this.fail(new Error('SMTP timeout')));
    socket.on('error', (err) => this.fail(err));
    socket.on('close', () => {
      if (this.waiters.length) this.fail(new Error('SMTP connection closed'));
    });
  }

  private fail(err: Error): void {
    if (this.failure) return;
    this.failure = err;
    for (const w of this.waiters.splice(0)) w.reject(err);
  }

  private drain(): void {
    // A reply ends with "NNN " (space) line; "NNN-" lines continue it.
    for (;;) {
      const lines = this.buffer.split('\r\n');
      let consumed = 0;
      let reply: SmtpReply | null = null;
      const acc: string[] = [];
      for (const line of lines) {
        if (line.length < 4 || !/^\d{3}[ -]/.test(line)) break;
        consumed += line.length + 2;
        acc.push(line.slice(4));
        if (line[3] === ' ') {
          reply = { code: Number(line.slice(0, 3)), lines: acc };
          break;
        }
      }
      if (!reply) return;
      this.buffer = this.buffer.slice(consumed);
      const waiter = this.waiters.shift();
      if (waiter) waiter.resolve(reply);
      else return; // unsolicited reply; keep buffered state simple by dropping
    }
  }

  readReply(): Promise<SmtpReply> {
    if (this.failure) return Promise.reject(this.failure);
    return new Promise((resolve, reject) => {
      this.waiters.push({ resolve, reject });
      this.drain();
    });
  }

  async command(line: string): Promise<SmtpReply> {
    if (this.failure) throw this.failure;
    this.socket.write(`${line}\r\n`);
    return this.readReply();
  }

  writeRaw(data: string): void {
    this.socket.write(data);
  }

  /** Replace the plain socket with a TLS socket after STARTTLS is accepted. */
  upgradeToTls(host: string, rejectUnauthorized: boolean): Promise<void> {
    const plain = this.socket;
    plain.removeAllListeners('data');
    plain.removeAllListeners('timeout');
    plain.removeAllListeners('error');
    plain.removeAllListeners('close');
    this.buffer = '';
    return new Promise((resolve, reject) => {
      const secure = tlsConnect(
        { socket: plain, servername: host, rejectUnauthorized },
        () => {
          this.socket = secure;
          this.attach(secure);
          resolve();
        },
      );
      secure.once('error', reject);
    });
  }

  close(): void {
    this.socket.destroy();
  }
}

function expect(reply: SmtpReply, codes: number[], step: string): void {
  if (!codes.includes(reply.code)) {
    throw new EmailProviderError('smtp', `SMTP ${step} failed (${reply.code}): ${reply.lines.join(' ')}`, {
      status: reply.code,
      // 4xx SMTP replies are transient; 5xx permanent.
      retryable: reply.code >= 400 && reply.code < 500,
    });
  }
}

export class SmtpEmailProvider implements EmailProvider {
  readonly name = 'smtp';
  readonly configured = true;
  constructor(private opts: SmtpOptions) {}

  async send(message: EmailMessage): Promise<EmailSendResult> {
    validateEmailMessage(message);
    const security = this.opts.security ?? (this.opts.port === 465 ? 'implicit' : 'starttls');
    const port = this.opts.port ?? (security === 'implicit' ? 465 : 587);
    const timeoutMs = this.opts.timeoutMs ?? 30_000;
    const rejectUnauthorized = this.opts.rejectUnauthorized ?? true;

    const socket: Socket = security === 'implicit'
      ? tlsConnect({ host: this.opts.host, port, servername: this.opts.host, rejectUnauthorized })
      : netConnect({ host: this.opts.host, port });
    const conn = new SmtpConnection(socket, timeoutMs);
    try {
      expect(await conn.readReply(), [220], 'greeting');
      const ehloName = this.opts.clientName ?? 'devpilot.local';
      let ehlo = await conn.command(`EHLO ${ehloName}`);
      expect(ehlo, [250], 'EHLO');

      if (security === 'starttls') {
        if (!ehlo.lines.some((l) => /STARTTLS/i.test(l))) {
          throw new EmailProviderError('smtp', 'SMTP server does not advertise STARTTLS', { retryable: false });
        }
        expect(await conn.command('STARTTLS'), [220], 'STARTTLS');
        await conn.upgradeToTls(this.opts.host, rejectUnauthorized);
        ehlo = await conn.command(`EHLO ${ehloName}`);
        expect(ehlo, [250], 'EHLO after STARTTLS');
      }

      if (this.opts.username) {
        const password = this.opts.password ?? '';
        const mechanisms = ehlo.lines.join(' ').toUpperCase();
        if (mechanisms.includes('AUTH') && mechanisms.includes('PLAIN')) {
          const token = Buffer.from(`\0${this.opts.username}\0${password}`, 'utf8').toString('base64');
          expect(await conn.command(`AUTH PLAIN ${token}`), [235], 'AUTH PLAIN');
        } else {
          expect(await conn.command('AUTH LOGIN'), [334], 'AUTH LOGIN');
          expect(await conn.command(Buffer.from(this.opts.username, 'utf8').toString('base64')), [334], 'AUTH username');
          expect(await conn.command(Buffer.from(password, 'utf8').toString('base64')), [235], 'AUTH password');
        }
      }

      expect(await conn.command(`MAIL FROM:<${this.opts.from.email}>`), [250], 'MAIL FROM');
      const recipients = [...message.to, ...(message.cc ?? [])];
      for (const rcpt of recipients) {
        expect(await conn.command(`RCPT TO:<${rcpt.email}>`), [250, 251], 'RCPT TO');
      }
      expect(await conn.command('DATA'), [354], 'DATA');
      conn.writeRaw(`${dotStuff(buildMimeMessage(message, this.opts.from))}\r\n.\r\n`);
      const queued = await conn.readReply();
      expect(queued, [250], 'message body');
      await conn.command('QUIT').catch(() => undefined);
      return {
        provider: this.name,
        messageId: queued.lines.join(' ').trim() || null,
        accepted: recipients.map((r) => r.email),
      };
    } catch (err) {
      if (err instanceof EmailProviderError) throw err;
      // Network/timeout failures are transient.
      throw new EmailProviderError('smtp', `SMTP send failed: ${(err as Error).message}`, { retryable: true });
    } finally {
      conn.close();
    }
  }
}

export { formatAddress };
