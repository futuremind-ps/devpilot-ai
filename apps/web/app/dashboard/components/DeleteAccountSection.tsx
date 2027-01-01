'use client';
import { useState } from 'react';
import { useTranslations } from 'next-intl';
import { ApiError, api } from '../../../lib/api';

/**
 * Account settings: permanent account deletion (Phase 9, DELETE /auth/me).
 * Explicit consequences + password re-entry (+ MFA code when enabled).
 * A 409 sole-owner refusal from the API is shown verbatim so the user knows
 * which workspace blocks deletion. On success the parent clears the session.
 */
export default function DeleteAccountSection({ onDeleted }: { onDeleted: () => void }) {
  const t = useTranslations();
  const [open, setOpen] = useState(false);
  const [password, setPassword] = useState('');
  const [mfaCode, setMfaCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function submit() {
    setBusy(true);
    setError('');
    try {
      await api('/auth/me', {
        method: 'DELETE',
        body: { password, ...(mfaCode.trim() ? { mfaCode: mfaCode.trim() } : {}) },
      });
      onDeleted();
    } catch (err) {
      const detail = err instanceof ApiError ? err.message : '';
      setError(detail ? `${t('dashboard.deleteAccountFailed')}: ${detail}` : t('dashboard.deleteAccountFailed'));
      setBusy(false);
    }
  }

  return (
    <section className="panel" id="delete-account" aria-labelledby="delete-account-title">
      <h2 id="delete-account-title">{t('dashboard.deleteAccountTitle')}</h2>
      {!open ? (
        <button className="btn danger" onClick={() => setOpen(true)}>
          {t('dashboard.deleteAccount')}
        </button>
      ) : (
        <>
          <p className="error" role="alert">{t('dashboard.deleteAccountWarning')}</p>
          <div className="row" style={{ flexWrap: 'wrap', gap: 8 }}>
            <span>
            <label htmlFor="delete-account-password">{t('dashboard.deleteAccountPassword')}</label>
            <input
              id="delete-account-password"
              type="password"
              autoComplete="current-password"
              aria-label={t('dashboard.deleteAccountPassword')}
              placeholder={t('dashboard.deleteAccountPassword')}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
            />
            </span>
            <span>
            <label htmlFor="delete-account-mfa">{t('dashboard.deleteAccountMfa')}</label>
            <input
              id="delete-account-mfa"
              inputMode="numeric"
              autoComplete="one-time-code"
              aria-label={t('dashboard.deleteAccountMfa')}
              placeholder={t('dashboard.deleteAccountMfa')}
              value={mfaCode}
              onChange={(e) => setMfaCode(e.target.value)}
              style={{ maxWidth: 220 }}
            />
            </span>
          </div>
          {error && <p className="error" role="alert">{error}</p>}
          <div className="row" style={{ gap: 8, marginTop: 12 }}>
            <button className="btn danger" disabled={busy || !password} onClick={submit}>
              {busy ? t('dashboard.deleteAccountBusy') : t('dashboard.deleteAccountConfirm')}
            </button>
            <button
              className="btn secondary"
              disabled={busy}
              onClick={() => { setOpen(false); setPassword(''); setMfaCode(''); setError(''); }}
            >
              {t('dashboard.deleteAccountCancel')}
            </button>
          </div>
        </>
      )}
    </section>
  );
}
