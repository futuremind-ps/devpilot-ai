'use client';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useState, type FormEvent } from 'react';
import { useTranslations } from 'next-intl';
import { api, setTokens } from '../../lib/api';
import { useLocale } from '../../lib/i18n';
import { SiteFooter } from '../components/SiteChrome';
import type { PublicUser } from '@devpilot/shared';

export default function Login() {
  const router = useRouter();
  const t = useTranslations();
  const { toggleLocale } = useLocale();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault(); setBusy(true); setError('');
    try {
      const r = await api<{ user: PublicUser; token: string; refreshToken: string }>('/auth/login', { method: 'POST', body: { email, password }, auth: false });
      setTokens(r.token, r.refreshToken);
      router.push('/dashboard');
    } catch (err) { setError(err instanceof Error ? err.message : t('auth.loginFailed')); setBusy(false); }
  }

  return (
    <main className="wrap">
      <nav className="nav">
        <Link className="logo" href="/">DevPilot <span>AI</span></Link>
        <button className="btn secondary" onClick={toggleLocale}>{t('common.toggleLanguage')}</button>
      </nav>
      <form className="auth" onSubmit={submit}>
        <h1>{t('auth.loginTitle')}</h1>
        <label htmlFor="email">{t('auth.email')}</label>
        <input id="email" type="email" required value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="email" />
        <label htmlFor="password">{t('auth.password')}</label>
        <input id="password" type="password" required value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="current-password" />
        {error && <p className="error" role="alert">{error}</p>}
        <button className="btn" type="submit" disabled={busy}>{busy ? '…' : t('auth.loginBtn')}</button>
        <p className="muted">{t('auth.noAccount')} <Link href="/register">{t('common.register')}</Link></p>
      </form>
      <SiteFooter />
    </main>
  );
}
