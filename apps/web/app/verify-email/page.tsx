'use client';
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { Suspense, useEffect, useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import { api } from '../../lib/api';
import { SiteFooter } from '../components/SiteChrome';

/** Landing page for the verification email link (?token=…). */
function VerifyInner() {
  const params = useSearchParams();
  const t = useTranslations();
  const [state, setState] = useState<'working' | 'done' | 'failed'>('working');
  const started = useRef(false);
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    const token = params.get('token');
    if (!token) { setState('failed'); return; }
    api('/auth/email-verification/confirm', { method: 'POST', body: { token }, auth: false })
      .then(() => setState('done'))
      .catch(() => setState('failed'));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return (
    <main className="wrap">
      <nav className="nav"><Link className="logo" href="/">DevPilot <span>AI</span></Link></nav>
      <section className="auth">
        <h1>{t('auth.verifyTitle')}</h1>
        {state === 'working' && <p className="muted" role="status">{t('auth.verifyWorking')}</p>}
        {state === 'done' && (<>
          <p className="muted" role="status">{t('auth.verifyDone')}</p>
          <p><Link className="btn" href="/dashboard">{t('common.dashboard')}</Link></p>
        </>)}
        {state === 'failed' && (<>
          <p className="error" role="alert">{t('auth.verifyFailed')}</p>
          <p className="muted"><Link href="/login">{t('common.login')}</Link></p>
        </>)}
      </section>
      <SiteFooter />
    </main>
  );
}
export default function VerifyEmailPage() {
  return <Suspense fallback={null}><VerifyInner /></Suspense>;
}
