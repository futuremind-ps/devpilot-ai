'use client';
import { useCallback, useEffect, useState } from 'react';
import { useTranslations } from 'next-intl';
import { ApiError, api, getSessionId } from '../../../lib/api';
import {
  isPasskeyCancelled, isPasskeyUnsupportedError, passkeysSupported,
  serializeCredential, toCreationOptions,
} from '../../../lib/passkeys';
import { useFormatDate } from './shared';

const enc = encodeURIComponent;

/**
 * Phase 10 — account settings: sessions/devices, data export, passkeys.
 *
 * Contracts (docs/phase10-web-mobile.md):
 *   GET    /auth/sessions                  -> { sessions: SessionRow[] }
 *   DELETE /auth/sessions/:id
 *   POST   /auth/sessions/revoke-others    -> { revoked?: number }
 *   GET    /auth/me/export                 -> JSON document (downloaded)
 *   GET    /auth/passkeys                  -> { passkeys: PasskeyRow[] }
 *   POST   /auth/passkeys/options {name?}  -> { options }
 *   POST   /auth/passkeys/verify {name?, credential}
 *   DELETE /auth/passkeys/:id
 * Sessions exist since Phase 9; export/passkeys land next wave, so
 * 404/501/503 render an explicit not-available state, never fake success.
 * Row parsing is defensive about optional fields (device/ip/timestamps).
 */

interface SessionRow {
  id: string;
  current: boolean;
  device: string | null;
  ip: string | null;
  createdAt: string | null;
  lastSeenAt: string | null;
  expiresAt: string | null;
}

interface PasskeyRow {
  id: string;
  name: string | null;
  createdAt: string | null;
  lastUsedAt: string | null;
}

type LoadState = 'loading' | 'ready' | 'unavailable' | 'error';

const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);

function parseSessions(payload: unknown): SessionRow[] {
  const root = (payload ?? {}) as Record<string, unknown>;
  const list = (Array.isArray(payload) ? payload : root.sessions ?? []) as unknown[];
  if (!Array.isArray(list)) return [];
  const mine = getSessionId();
  return list.flatMap((entry) => {
    const s = (entry ?? {}) as Record<string, unknown>;
    const id = str(s.id) ?? str(s.sessionId);
    if (!id) return [];
    return [{
      id,
      current: s.current === true || s.isCurrent === true || (mine !== null && id === mine),
      device: str(s.device) ?? str(s.deviceName) ?? str(s.userAgent) ?? str(s.client),
      ip: str(s.ip) ?? str(s.ipAddress),
      createdAt: str(s.createdAt),
      lastSeenAt: str(s.lastSeenAt) ?? str(s.lastUsedAt) ?? str(s.lastActiveAt),
      expiresAt: str(s.expiresAt),
    }];
  });
}

function parsePasskeys(payload: unknown): PasskeyRow[] {
  const root = (payload ?? {}) as Record<string, unknown>;
  const list = (Array.isArray(payload) ? payload : root.passkeys ?? root.credentials ?? []) as unknown[];
  if (!Array.isArray(list)) return [];
  return list.flatMap((entry) => {
    const p = (entry ?? {}) as Record<string, unknown>;
    const id = str(p.id) ?? str(p.credentialId);
    if (!id) return [];
    return [{
      id,
      name: str(p.name) ?? str(p.label),
      createdAt: str(p.createdAt),
      lastUsedAt: str(p.lastUsedAt),
    }];
  });
}

const isUnavailable = (err: unknown): boolean =>
  err instanceof ApiError && (err.status === 404 || err.status === 501 || err.status === 503);

export default function AccountSecuritySection({ onCurrentSessionRevoked }: {
  onCurrentSessionRevoked: () => void;
}) {
  const t = useTranslations();
  const fmt = useFormatDate();

  const [sessions, setSessions] = useState<SessionRow[]>([]);
  const [sessionsState, setSessionsState] = useState<LoadState>('loading');
  const [sessionsError, setSessionsError] = useState('');
  const [passkeys, setPasskeys] = useState<PasskeyRow[]>([]);
  const [passkeysState, setPasskeysState] = useState<LoadState>('loading');
  const [passkeysError, setPasskeysError] = useState('');
  const [supported, setSupported] = useState<boolean | null>(null);
  const [passkeyName, setPasskeyName] = useState('');
  const [busy, setBusy] = useState('');
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');

  useEffect(() => { setSupported(passkeysSupported()); }, []);

  const loadSessions = useCallback(async () => {
    setSessionsState('loading');
    setSessionsError('');
    try {
      setSessions(parseSessions(await api<unknown>('/auth/sessions')));
      setSessionsState('ready');
    } catch (err) {
      if (isUnavailable(err)) setSessionsState('unavailable');
      else {
        setSessionsError(err instanceof Error ? err.message : '');
        setSessionsState('error');
      }
    }
  }, []);

  const loadPasskeys = useCallback(async () => {
    setPasskeysState('loading');
    setPasskeysError('');
    try {
      setPasskeys(parsePasskeys(await api<unknown>('/auth/passkeys')));
      setPasskeysState('ready');
    } catch (err) {
      if (isUnavailable(err)) setPasskeysState('unavailable');
      else {
        setPasskeysError(err instanceof Error ? err.message : '');
        setPasskeysState('error');
      }
    }
  }, []);

  useEffect(() => { void loadSessions(); void loadPasskeys(); }, [loadSessions, loadPasskeys]);

  async function revokeSession(session: SessionRow) {
    const confirmText = session.current
      ? t('account.revokeCurrentConfirm') : t('account.revokeSessionConfirm');
    if (!window.confirm(confirmText)) return;
    setBusy(`session-${session.id}`);
    setNotice(''); setError('');
    try {
      await api(`/auth/sessions/${enc(session.id)}`, { method: 'DELETE' });
      if (session.current) { onCurrentSessionRevoked(); return; }
      setNotice(t('account.sessionRevoked'));
      await loadSessions();
    } catch (err) {
      const detail = err instanceof Error ? err.message : '';
      setError(detail ? `${t('account.revokeFailed')}: ${detail}` : t('account.revokeFailed'));
    } finally { setBusy(''); }
  }

  async function revokeOthers() {
    if (!window.confirm(t('account.revokeOthersConfirm'))) return;
    setBusy('revoke-others');
    setNotice(''); setError('');
    try {
      await api('/auth/sessions/revoke-others', { method: 'POST', body: {} });
      setNotice(t('account.sessionsRevokedOthers'));
      await loadSessions();
    } catch (err) {
      const detail = err instanceof Error ? err.message : '';
      setError(detail ? `${t('account.revokeFailed')}: ${detail}` : t('account.revokeFailed'));
    } finally { setBusy(''); }
  }

  async function exportData() {
    setBusy('export');
    setNotice(''); setError('');
    try {
      const data = await api<unknown>('/auth/me/export');
      const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `devpilot-data-export-${new Date().toISOString().slice(0, 10)}.json`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      setNotice(t('account.exportDone'));
    } catch (err) {
      if (isUnavailable(err)) setError(t('account.exportUnavailable'));
      else {
        const detail = err instanceof Error ? err.message : '';
        setError(detail ? `${t('account.exportFailed')}: ${detail}` : t('account.exportFailed'));
      }
    } finally { setBusy(''); }
  }

  async function registerPasskey() {
    if (!supported) { setError(t('account.passkeyUnsupported')); return; }
    setBusy('passkey-register');
    setNotice(''); setError('');
    const name = passkeyName.trim() || undefined;
    try {
      const optionsPayload = await api<unknown>('/auth/passkeys/options', {
        method: 'POST', body: name ? { name } : {},
      });
      const credential = await navigator.credentials.create({
        publicKey: toCreationOptions(optionsPayload),
      });
      if (!credential) throw new Error(t('account.passkeyCancelled'));
      await api('/auth/passkeys/verify', {
        method: 'POST',
        body: { ...(name ? { name } : {}), credential: serializeCredential(credential as PublicKeyCredential) },
      });
      setPasskeyName('');
      setNotice(t('account.passkeyRegistered'));
      await loadPasskeys();
    } catch (err) {
      if (isUnavailable(err)) { setPasskeysState('unavailable'); setError(t('account.passkeysUnavailable')); }
      else if (isPasskeyCancelled(err)) setError(t('account.passkeyCancelled'));
      else if (isPasskeyUnsupportedError(err)) setError(t('account.passkeyUnsupported'));
      else {
        const detail = err instanceof Error ? err.message : '';
        setError(detail ? `${t('account.passkeyRegisterFailed')}: ${detail}` : t('account.passkeyRegisterFailed'));
      }
    } finally { setBusy(''); }
  }

  async function deletePasskey(passkey: PasskeyRow) {
    if (!window.confirm(t('account.passkeyDeleteConfirm'))) return;
    setBusy(`passkey-${passkey.id}`);
    setNotice(''); setError('');
    try {
      await api(`/auth/passkeys/${enc(passkey.id)}`, { method: 'DELETE' });
      setNotice(t('account.passkeyDeleted'));
      await loadPasskeys();
    } catch (err) {
      const detail = err instanceof Error ? err.message : '';
      setError(detail ? `${t('account.passkeyDeleteFailed')}: ${detail}` : t('account.passkeyDeleteFailed'));
    } finally { setBusy(''); }
  }

  const otherSessions = sessions.filter((s) => !s.current).length;

  return (
    <section className="panel" id="account-settings" aria-labelledby="account-settings-title">
      <h2 id="account-settings-title">{t('account.title')}</h2>
      {notice && <p className="notice" role="status">{notice}</p>}
      {error && <p className="error" role="alert">{error}</p>}

      <h3>{t('account.sessionsTitle')}</h3>
      <p className="muted">{t('account.sessionsHint')}</p>
      {sessionsState === 'loading' && (
        <p className="muted" role="status" aria-busy="true">{t('account.sessionsLoading')}</p>
      )}
      {sessionsState === 'unavailable' && (
        <p className="notice" role="alert">{t('account.sessionsUnavailable')}</p>
      )}
      {sessionsState === 'error' && (
        <p className="error" role="alert">
          {t('account.sessionsError')}{sessionsError ? `: ${sessionsError}` : ''}{' '}
          <button className="btn secondary small" type="button" onClick={() => void loadSessions()}>
            {t('account.retry')}
          </button>
        </p>
      )}
      {sessionsState === 'ready' && sessions.length === 0 && (
        <p className="muted">{t('account.sessionsEmpty')}</p>
      )}
      {sessionsState === 'ready' && sessions.length > 0 && (
        <>
          <ul className="clean">
            {sessions.map((session) => (
              <li key={session.id}>
                <span>
                  <strong>{session.device ?? t('account.sessionUnknownDevice')}</strong>{' '}
                  {session.current && <span className="badge">{t('account.sessionCurrent')}</span>}{' '}
                  <span className="muted">
                    {session.createdAt && `${t('account.sessionCreated')}: ${fmt(session.createdAt)}`}
                    {session.lastSeenAt && ` · ${t('account.sessionLastSeen')}: ${fmt(session.lastSeenAt)}`}
                    {session.expiresAt && ` · ${t('account.sessionExpires')}: ${fmt(session.expiresAt)}`}
                    {session.ip && ` · ${t('account.sessionIp')}: `}
                    {session.ip && <span dir="ltr">{session.ip}</span>}
                  </span>
                </span>
                <button
                  className="btn danger small" type="button"
                  disabled={busy !== ''}
                  aria-label={`${t('account.revokeSession')} — ${session.device ?? session.id}`}
                  onClick={() => void revokeSession(session)}
                >
                  {busy === `session-${session.id}` ? t('account.revoking') : t('account.revokeSession')}
                </button>
              </li>
            ))}
          </ul>
          <div className="row" style={{ gap: 8, marginTop: 12 }}>
            <button
              className="btn secondary" type="button"
              disabled={busy !== '' || otherSessions === 0}
              onClick={() => void revokeOthers()}
            >
              {busy === 'revoke-others' ? t('account.revoking') : t('account.revokeOthers')}
            </button>
            <button
              className="btn secondary" type="button" disabled={busy !== ''}
              onClick={() => void loadSessions()}
            >
              {t('account.refresh')}
            </button>
          </div>
        </>
      )}

      <h3>{t('account.passkeysTitle')}</h3>
      <p className="muted">{t('account.passkeysHint')}</p>
      {supported === false && (
        <p className="notice" role="alert">{t('account.passkeyUnsupported')}</p>
      )}
      {passkeysState === 'loading' && (
        <p className="muted" role="status" aria-busy="true">{t('account.passkeysLoading')}</p>
      )}
      {passkeysState === 'unavailable' && (
        <p className="notice" role="alert">{t('account.passkeysUnavailable')}</p>
      )}
      {passkeysState === 'error' && (
        <p className="error" role="alert">
          {t('account.passkeysError')}{passkeysError ? `: ${passkeysError}` : ''}{' '}
          <button className="btn secondary small" type="button" onClick={() => void loadPasskeys()}>
            {t('account.retry')}
          </button>
        </p>
      )}
      {passkeysState === 'ready' && passkeys.length === 0 && (
        <p className="muted">{t('account.passkeysEmpty')}</p>
      )}
      {passkeysState === 'ready' && passkeys.length > 0 && (
        <ul className="clean">
          {passkeys.map((passkey) => (
            <li key={passkey.id}>
              <span>
                <strong>{passkey.name ?? t('account.passkeyUnnamed')}</strong>{' '}
                <span className="muted">
                  {passkey.createdAt && `${t('account.passkeyCreated')}: ${fmt(passkey.createdAt)}`}
                  {passkey.lastUsedAt && ` · ${t('account.passkeyLastUsed')}: ${fmt(passkey.lastUsedAt)}`}
                </span>
              </span>
              <button
                className="btn danger small" type="button" disabled={busy !== ''}
                aria-label={`${t('account.passkeyDelete')} — ${passkey.name ?? passkey.id}`}
                onClick={() => void deletePasskey(passkey)}
              >
                {t('account.passkeyDelete')}
              </button>
            </li>
          ))}
        </ul>
      )}
      <div className="row" style={{ flexWrap: 'wrap', gap: 8, marginTop: 12 }}>
        <span>
          <label htmlFor="passkey-name">{t('account.passkeyName')}</label>
          <input
            id="passkey-name" autoComplete="off" maxLength={80}
            placeholder={t('account.passkeyNamePlaceholder')}
            value={passkeyName} onChange={(e) => setPasskeyName(e.target.value)}
          />
        </span>
        <button
          className="btn" type="button"
          disabled={busy !== '' || supported === false || passkeysState === 'unavailable'}
          onClick={() => void registerPasskey()}
        >
          {busy === 'passkey-register' ? t('account.passkeyRegistering') : t('account.passkeyRegister')}
        </button>
      </div>

      <h3>{t('account.exportTitle')}</h3>
      <p className="muted">{t('account.exportHint')}</p>
      <button
        className="btn secondary" type="button" disabled={busy !== ''}
        onClick={() => void exportData()}
      >
        {busy === 'export' ? t('account.exporting') : t('account.exportBtn')}
      </button>
    </section>
  );
}
