'use client';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useState, type FormEvent } from 'react';
import { useTranslations } from 'next-intl';
import { api } from '../../lib/api';
import { useLocale } from '../../lib/i18n';
import { SiteFooter } from '../components/SiteChrome';
import type { PublicUser } from '@devpilot/shared';

export default function Register() {
  const router = useRouter();
  const t = useTranslations();
  const { toggleLocale } = useLocale();
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [verifyToken, setVerifyToken] = useState('');
  const [verifySent, setVerifySent] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault(); setBusy(true); setError('');
    try {
      const r = await api<{ user: PublicUser; token: string; emailVerification?: { token?: string; delivery?: string } }>('/auth/register', { method: 'POST', body: { name, email, password }, auth: false });
      // With an email provider the verification link is emailed; without
      // one the API returns the token once to its owner (explicit temporary
      // delivery mode). Show whichever happened, don't hide it.
      if (r.emailVerification?.token) { setVerifyToken(r.emailVerification.token); setBusy(false); return; }
      if (r.emailVerification?.delivery === 'sent') { setVerifySent(true); setBusy(false); return; }
      router.push('/dashboard');
    } catch (err) { setError(err instanceof Error ? err.message : t('auth.registerFailed')); setBusy(false); }
  }

  return (
    <main className="wrap" id="main" tabIndex={-1}>
      <a className="skip-link" href="#main">{t('marketing.nav.skip')}</a>
      <nav className="nav" aria-label={t('marketing.nav.label')}>
        <Link className="logo" href="/">DevPilot <span>AI</span></Link>
        <button className="btn secondary" onClick={toggleLocale}>{t('common.toggleLanguage')}</button>
      </nav>
      <form className="auth" onSubmit={submit}>
        <h1>{t('auth.registerTitle')}</h1>
        <label htmlFor="name">{t('auth.name')}</label>
        <input id="name" required value={name} onChange={(e) => setName(e.target.value)} autoComplete="name" />
        <label htmlFor="email">{t('auth.email')}</label>
        <input id="email" type="email" required value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="email" />
        <label htmlFor="password">{t('auth.passwordHint')}</label>
        <input id="password" type="password" required minLength={10} value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="new-password" />
        {verifyToken && (
          <p className="muted" role="status">
            {t('auth.verifyTokenOnce')}
            <code dir="ltr">{verifyToken}</code>{' '}
            <button className="btn secondary" type="button" onClick={() => router.push('/dashboard')}>{t('common.dashboard')}</button>
          </p>
        )}
        {verifySent && (
          <p className="muted" role="status">
            {t('auth.verifyEmailSent')}{' '}
            <button className="btn secondary" type="button" onClick={() => router.push('/dashboard')}>{t('common.dashboard')}</button>
          </p>
        )}
        {error && <p className="error" role="alert">{error}</p>}
        <button className="btn" type="submit" disabled={busy}>{busy ? '…' : t('auth.registerBtn')}</button>
        <p className="muted">{t('auth.haveAccount')} <Link href="/login">{t('common.login')}</Link></p>
      </form>
      <SiteFooter />
    </main>
  );
}
