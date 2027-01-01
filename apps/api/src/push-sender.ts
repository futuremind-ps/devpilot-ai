/**
 * Phase 9 — Expo Push API sender (zero dependencies; global fetch).
 *
 * Standalone module: no imports from devpilot.service/controller/store.
 * Device-token registration already exists (Phase 7, /devices); this is the
 * sending half plus dead-token pruning signals for that table.
 *
 * Configuration: Expo accepts unauthenticated sends, but we require an
 * explicit opt-in so a deploy never pushes by accident:
 *   EXPO_ACCESS_TOKEN   access token from expo.dev (recommended; required
 *                       once "enhanced push security" is enabled), or
 *   EXPO_PUSH_ENABLED=1 allow unauthenticated sends (dev only).
 * Without either, send() returns an explicit { status: 'not_configured' }
 * result and makes no network call — never a fake success.
 *
 * API limits honoured: ≤100 messages per send request, ≤1000 receipt ids
 * per getReceipts request. Docs: https://docs.expo.dev/push-notifications/sending-notifications/
 */

export type FetchFn = typeof fetch;
export type EnvMap = Record<string, string | undefined>;

export const EXPO_SEND_CHUNK = 100;
export const EXPO_RECEIPT_CHUNK = 1000;

export interface ExpoPushMessage {
  to: string;
  title?: string;
  body?: string;
  data?: Record<string, unknown>;
  sound?: 'default' | null;
  badge?: number;
  channelId?: string;
  priority?: 'default' | 'normal' | 'high';
  ttl?: number;
  expiration?: number;
  collapseId?: string;
  categoryId?: string;
  mutableContent?: boolean;
}

export interface ExpoTicket {
  /** Token the ticket belongs to (echoed back for dead-token pruning). */
  to: string;
  status: 'ok' | 'error';
  /** Receipt id when status=ok; poll it later with getReceipts(). */
  id: string | null;
  errorCode: string | null;
  message: string | null;
}

export interface ExpoSendResult {
  status: 'sent' | 'not_configured' | 'partial';
  configured: boolean;
  tickets: ExpoTicket[];
  /** Tokens rejected locally (malformed) — no request was made for them. */
  invalidTokens: string[];
  /** Tokens Expo reported DeviceNotRegistered — delete these device rows. */
  deadTokens: string[];
  /** Chunk-level failures (network/5xx) with the tokens they affected. */
  failures: Array<{ tokens: string[]; error: string }>;
}

export interface ExpoReceipt {
  id: string;
  status: 'ok' | 'error';
  errorCode: string | null;
  message: string | null;
}

export function isExpoPushToken(token: unknown): token is string {
  return typeof token === 'string' && /^Expo(nent)?PushToken\[[A-Za-z0-9_-]+\]$/.test(token);
}

export interface ExpoPushOptions {
  accessToken?: string;
  /** Allow unauthenticated sends (EXPO_PUSH_ENABLED=1). */
  enabledWithoutToken?: boolean;
  /** Override for tests/mocks; default https://exp.host */
  baseUrl?: string;
  fetchFn?: FetchFn;
  /** Called with dead tokens after each send/receipt check (prune devices). */
  onDeadTokens?: (tokens: string[]) => void | Promise<void>;
}

function chunk<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

interface ExpoTicketWire {
  status: 'ok' | 'error';
  id?: string;
  message?: string;
  details?: { error?: string };
}

export class ExpoPushSender {
  private readonly fetchFn: FetchFn;
  constructor(private opts: ExpoPushOptions = {}) {
    this.fetchFn = opts.fetchFn ?? fetch;
  }

  static fromEnv(
    env: EnvMap = process.env,
    opts: Omit<ExpoPushOptions, 'accessToken' | 'enabledWithoutToken' | 'baseUrl'> = {},
  ): ExpoPushSender {
    return new ExpoPushSender({
      ...opts,
      accessToken: env.EXPO_ACCESS_TOKEN || undefined,
      enabledWithoutToken: env.EXPO_PUSH_ENABLED === '1',
      baseUrl: env.EXPO_PUSH_BASE_URL || undefined,
    });
  }

  get configured(): boolean {
    return Boolean(this.opts.accessToken) || this.opts.enabledWithoutToken === true;
  }

  private base(): string {
    return (this.opts.baseUrl ?? 'https://exp.host').replace(/\/$/, '');
  }

  private headers(): Record<string, string> {
    const headers: Record<string, string> = {
      accept: 'application/json',
      'accept-encoding': 'gzip, deflate',
      'content-type': 'application/json',
    };
    if (this.opts.accessToken) headers.authorization = `Bearer ${this.opts.accessToken}`;
    return headers;
  }

  /**
   * Send a batch. Never throws for per-message/chunk failures — inspect
   * tickets/failures/deadTokens. Throws only on programmer error (none
   * currently) so notification code cannot crash a request handler.
   */
  async send(messages: ExpoPushMessage[]): Promise<ExpoSendResult> {
    const invalidTokens = messages.filter((m) => !isExpoPushToken(m.to)).map((m) => String(m.to));
    const valid = messages.filter((m) => isExpoPushToken(m.to));

    if (!this.configured) {
      return { status: 'not_configured', configured: false, tickets: [], invalidTokens, deadTokens: [], failures: [] };
    }

    const tickets: ExpoTicket[] = [];
    const failures: ExpoSendResult['failures'] = [];
    for (const batch of chunk(valid, EXPO_SEND_CHUNK)) {
      try {
        const res = await this.fetchFn(`${this.base()}/--/api/v2/push/send`, {
          method: 'POST',
          headers: this.headers(),
          body: JSON.stringify(batch),
          signal: AbortSignal.timeout(30_000),
        });
        if (!res.ok) {
          const detail = (await res.text().catch(() => '')).slice(0, 300);
          failures.push({ tokens: batch.map((m) => m.to), error: `Expo push HTTP ${res.status}: ${detail}` });
          continue;
        }
        const json = (await res.json()) as { data?: ExpoTicketWire[] };
        const data = json.data ?? [];
        batch.forEach((message, i) => {
          const ticket = data[i];
          if (!ticket) {
            failures.push({ tokens: [message.to], error: 'Expo push returned no ticket for message' });
            return;
          }
          tickets.push({
            to: message.to,
            status: ticket.status,
            id: ticket.id ?? null,
            errorCode: ticket.details?.error ?? null,
            message: ticket.message ?? null,
          });
        });
      } catch (err) {
        failures.push({ tokens: batch.map((m) => m.to), error: `Expo push request failed: ${(err as Error).message}` });
      }
    }

    const deadTokens = tickets
      .filter((t) => t.status === 'error' && t.errorCode === 'DeviceNotRegistered')
      .map((t) => t.to);
    if (deadTokens.length && this.opts.onDeadTokens) {
      await this.opts.onDeadTokens(deadTokens);
    }
    return {
      status: failures.length ? 'partial' : 'sent',
      configured: true,
      tickets,
      invalidTokens,
      deadTokens,
      failures,
    };
  }

  /**
   * Poll delivery receipts (~15 min after send per Expo guidance; receipts
   * are cleared after 24 h). Pass ticketId→token mapping so
   * DeviceNotRegistered receipts can be turned into dead tokens to prune.
   */
  async getReceipts(
    ticketIds: string[],
    tokenByTicketId: Record<string, string> = {},
  ): Promise<{ status: 'ok' | 'not_configured'; receipts: ExpoReceipt[]; deadTokens: string[] }> {
    if (!this.configured) return { status: 'not_configured', receipts: [], deadTokens: [] };
    const receipts: ExpoReceipt[] = [];
    for (const batch of chunk(ticketIds, EXPO_RECEIPT_CHUNK)) {
      const res = await this.fetchFn(`${this.base()}/--/api/v2/push/getReceipts`, {
        method: 'POST',
        headers: this.headers(),
        body: JSON.stringify({ ids: batch }),
        signal: AbortSignal.timeout(30_000),
      });
      if (!res.ok) {
        const detail = (await res.text().catch(() => '')).slice(0, 300);
        throw new Error(`Expo receipts HTTP ${res.status}: ${detail}`);
      }
      const json = (await res.json()) as {
        data?: Record<string, { status: 'ok' | 'error'; message?: string; details?: { error?: string } }>;
      };
      for (const [id, receipt] of Object.entries(json.data ?? {})) {
        receipts.push({
          id,
          status: receipt.status,
          errorCode: receipt.details?.error ?? null,
          message: receipt.message ?? null,
        });
      }
    }
    const deadTokens = receipts
      .filter((r) => r.status === 'error' && r.errorCode === 'DeviceNotRegistered')
      .map((r) => tokenByTicketId[r.id])
      .filter((t): t is string => Boolean(t));
    if (deadTokens.length && this.opts.onDeadTokens) {
      await this.opts.onDeadTokens(deadTokens);
    }
    return { status: 'ok', receipts, deadTokens };
  }
}
