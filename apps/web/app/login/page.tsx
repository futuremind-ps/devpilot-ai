'use client';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect, useState, type FormEvent } from 'react';
import { useTranslations } from 'next-intl';
import { ApiError, api } from '../../lib/api';
import {
  isPasskeyCancelled, isPasskeyUnsupportedError, passkeysSupported,
  serializeCredential, toRequestOptions,
} from '../../lib/passkeys';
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
  // Phase 9: TOTP second step (strings via auth.mfa* i18n keys).
  const [mfaToken, setMfaToken] = useState('');
  const [mfaCode, setMfaCode] = useState('');
  // Phase 10: passkey sign-in (WebAuthn). Support is probed after mount so
  // SSR/hydration agree; unsupported browsers get an explicit message.
  const [passkeySupported, setPasskeySupported] = useState<boolean | null>(null);
  const [passkeyBusy, setPasskeyBusy] = useState(false);
  useEffect(() => { setPasskeySupported(passkeysSupported()); }, []);

  async function passkeyLogin() {
    if (!passkeySupported) { setError(t('account.passkeyUnsupported')); return; }
    setPasskeyBusy(true); setError('');
    try {
      const optionsPayload = await api<unknown>('/auth/passkeys/login/options', {
        method: 'POST', auth: false,
        body: email.trim() ? { email: email.trim() } : {},
      });
      const credential = await navigator.credentials.get({
        publicKey: toRequestOptions(optionsPayload),
      });
      if (!credential) throw new Error(t('account.passkeyCancelled'));
      // api() adopts token/csrfToken/sessionId from the verify response.
      await api('/auth/passkeys/login/verify', {
        method: 'POST', auth: false,
        body: { credential: serializeCredential(credential as PublicKeyCredential) },
      });
      router.push('/dashboard');
    } catch (err) {
      if (err instanceof ApiError && (err.status === 404 || err.status === 501 || err.status === 503)) {
        setError(t('account.passkeysUnavailable'));
      } else if (isPasskeyCancelled(err)) setError(t('account.passkeyCancelled'));
      else if (isPasskeyUnsupportedError(err)) setError(t('account.passkeyUnsupported'));
      else {
        const detail = err instanceof Error ? err.message : '';
        setError(detail ? `${t('account.passkeyLoginFailed')}: ${detail}` : t('account.passkeyLoginFailed'));
      }
      setPasskeyBusy(false);
    }
  }

  async function submit(e: FormEvent) {
    e.preventDefault(); setBusy(true); setError('');
    try {
      if (mfaToken) {
        await api<{ user: PublicUser; token: string }>('/auth/mfa/verify', { method: 'POST', body: { mfaToken, code: mfaCode }, auth: false });
        router.push('/dashboard');
        return;
      }
      const r = await api<{ user: PublicUser; token?: string; mfaRequired?: boolean; mfaToken?: string }>('/auth/login', { method: 'POST', body: { email, password }, auth: false });
      if (r.mfaRequired && r.mfaToken) { setMfaToken(r.mfaToken); setBusy(false); return; }
      router.push('/dashboard');
    } catch (err) { setError(err instanceof Error ? err.message : t('auth.loginFailed')); setBusy(false); }
  }

  return (
    <main className="wrap" id="main" tabIndex={-1}>
      <a className="skip-link" href="#main">{t('marketing.nav.skip')}</a>
      <nav className="nav" aria-label={t('marketing.nav.label')}>
        <Link className="logo" href="/">DevPilot <span>AI</span></Link>
        <button className="btn secondary" onClick={toggleLocale}>{t('common.toggleLanguage')}</button>
      </nav>
      <form className="auth" onSubmit={submit}>
        <h1>{t('auth.loginTitle')}</h1>
        <label htmlFor="email">{t('auth.email')}</label>
        <input id="email" type="email" required value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="email" />
        <label htmlFor="password">{t('auth.password')}</label>
        <input id="password" type="password" required value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="current-password" />
        {mfaToken && (<>
          <p className="muted">{t('auth.mfaHint')}</p>
          <label htmlFor="mfaCode">{t('auth.mfaCodeLabel')}</label>
          <input id="mfaCode" required value={mfaCode} onChange={(e) => setMfaCode(e.target.value)} autoComplete="one-time-code" inputMode="numeric" />
        </>)}
        {error && <p className="error" role="alert">{error}</p>}
        <button className="btn" type="submit" disabled={busy || passkeyBusy}>{busy ? '…' : t('auth.loginBtn')}</button>
        <p className="muted">{t('account.passkeyLoginHint')}</p>
        <button
          className="btn secondary" type="button"
          disabled={busy || passkeyBusy || passkeySupported === false}
          onClick={() => void passkeyLogin()}
        >
          {passkeyBusy ? t('account.passkeyLoginBusy') : t('account.passkeyLogin')}
        </button>
        {passkeySupported === false && (
          <p className="notice" role="alert">{t('account.passkeyUnsupported')}</p>
        )}
        <p className="muted">{t('auth.noAccount')} <Link href="/register">{t('common.register')}</Link></p>
      </form>
      <SiteFooter />
    </main>
  );
}
