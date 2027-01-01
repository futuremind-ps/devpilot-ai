'use client';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useState, type FormEvent } from 'react';
import { useTranslations } from 'next-intl';
import { api, setTokens } from '../../lib/api';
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

  async function submit(e: FormEvent) {
    e.preventDefault(); setBusy(true); setError('');
    try {
      const r = await api<{ user: PublicUser; token: string; refreshToken: string }>('/auth/register', { method: 'POST', body: { name, email, password }, auth: false });
      setTokens(r.token, r.refreshToken);
      router.push('/dashboard');
    } catch (err) { setError(err instanceof Error ? err.message : t('auth.registerFailed')); setBusy(false); }
  }

  return (
    <main className="wrap">
      <nav className="nav">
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
        {error && <p className="error" role="alert">{error}</p>}
        <button className="btn" type="submit" disabled={busy}>{busy ? '…' : t('auth.registerBtn')}</button>
        <p className="muted">{t('auth.haveAccount')} <Link href="/login">{t('common.login')}</Link></p>
      </form>
      <SiteFooter />
    </main>
  );
}
