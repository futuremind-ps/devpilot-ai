'use client';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { Suspense, useEffect, useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import { api } from '../../lib/api';
import { SiteFooter } from './SiteChrome';

/**
 * Phase 9 merge: OAuth landing page. The provider redirects here with
 * ?code&state (provider from the path segment or ?provider=); we exchange
 * them via POST /auth/oauth/:provider/callback, which sets the HttpOnly
 * refresh cookie and returns the in-memory access token (adopted by api()).
 * MFA-required responses hand off to the login page's second step note.
 */
function CallbackInner({ providerFromPath }: { providerFromPath?: string }) {
  const router = useRouter();
  const params = useSearchParams();
  const t = useTranslations();
  const [error, setError] = useState('');
  const started = useRef(false);

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    const provider = providerFromPath ?? params.get('provider') ?? '';
    const code = params.get('code');
    const state = params.get('state');
    if (params.get('error') || !provider || !code || !state) {
      setError(t(params.get('error') ? 'auth.oauthFailed' : 'auth.oauthMissingParams'));
      return;
    }
    (async () => {
      try {
        const r = await api<{ token?: string; mfaRequired?: boolean; linked?: boolean }>(
          `/auth/oauth/${encodeURIComponent(provider)}/callback`,
          { method: 'POST', body: { code, state }, auth: false },
        );
        if (r.mfaRequired) { router.push('/login'); return; }
        router.push('/dashboard');
      } catch {
        setError(t('auth.oauthFailed'));
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <main className="wrap">
      <nav className="nav">
        <Link className="logo" href="/">DevPilot <span>AI</span></Link>
      </nav>
      <section className="auth">
        <h1>{t('auth.oauthCallbackTitle')}</h1>
        {error
          ? (<>
              <p className="error" role="alert">{error}</p>
              <p className="muted"><Link href="/login">{t('common.login')}</Link></p>
            </>)
          : <p className="muted" role="status">{t('auth.oauthWorking')}</p>}
      </section>
      <SiteFooter />
    </main>
  );
}

export default function OAuthCallback({ provider }: { provider?: string }) {
  return (
    <Suspense fallback={null}>
      <CallbackInner providerFromPath={provider} />
    </Suspense>
  );
}
