'use client';
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { Suspense, useState, type FormEvent } from 'react';
import { useTranslations } from 'next-intl';
import { api } from '../../lib/api';
import { SiteFooter } from '../components/SiteChrome';

/** Landing page for the password-reset email link (?token=…). */
function ResetInner() {
  const params = useSearchParams();
  const t = useTranslations();
  const [password, setPassword] = useState('');
  const [state, setState] = useState<'form' | 'done' | 'failed'>('form');
  const [busy, setBusy] = useState(false);
  async function submit(e: FormEvent) {
    e.preventDefault(); setBusy(true);
    try {
      await api('/auth/password-reset/confirm', {
        method: 'POST', body: { token: params.get('token') ?? '', newPassword: password }, auth: false,
      });
      setState('done');
    } catch { setState('failed'); } finally { setBusy(false); }
  }
  return (
    <main className="wrap">
      <nav className="nav"><Link className="logo" href="/">DevPilot <span>AI</span></Link></nav>
      {state === 'done' ? (
        <section className="auth">
          <h1>{t('auth.resetTitle')}</h1>
          <p className="muted" role="status">{t('auth.resetDone')}</p>
          <p><Link className="btn" href="/login">{t('common.login')}</Link></p>
        </section>
      ) : (
        <form className="auth" onSubmit={submit}>
          <h1>{t('auth.resetTitle')}</h1>
          <label htmlFor="newPassword">{t('auth.resetNewPassword')}</label>
          <input id="newPassword" type="password" required minLength={10} value={password}
            onChange={(e) => setPassword(e.target.value)} autoComplete="new-password" />
          {state === 'failed' && <p className="error" role="alert">{t('auth.resetFailed')}</p>}
          <button className="btn" type="submit" disabled={busy}>{busy ? '…' : t('auth.resetBtn')}</button>
        </form>
      )}
      <SiteFooter />
    </main>
  );
}
export default function ResetPasswordPage() {
  return <Suspense fallback={null}><ResetInner /></Suspense>;
}
