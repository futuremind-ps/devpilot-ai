'use client';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { Suspense, useState } from 'react';
import { useTranslations } from 'next-intl';
import { api, restoreSession } from '../../../lib/api';
import { SiteFooter } from '../../components/SiteChrome';

/** Landing page for the invitation email link (?token=…). Accepting needs
 *  a session for the invited email; api()/restoreSession() re-derive it
 *  from the refresh cookie after a reload. */
function AcceptInner() {
  const params = useSearchParams();
  const router = useRouter();
  const t = useTranslations();
  const [state, setState] = useState<'form' | 'done' | 'failed'>('form');
  const [busy, setBusy] = useState(false);
  async function accept() {
    setBusy(true);
    try {
      if (!(await restoreSession())) { router.push('/login'); return; }
      await api('/invitations/accept', { method: 'POST', body: { token: params.get('token') ?? '' } });
      setState('done');
      router.push('/dashboard');
    } catch { setState('failed'); } finally { setBusy(false); }
  }
  return (
    <main className="wrap">
      <nav className="nav"><Link className="logo" href="/">DevPilot <span>AI</span></Link></nav>
      <section className="auth">
        <h1>{t('auth.invitationTitle')}</h1>
        <p className="muted">{t('auth.invitationHint')}</p>
        {state === 'done' && <p className="muted" role="status">{t('auth.invitationDone')}</p>}
        {state === 'failed' && <p className="error" role="alert">{t('auth.invitationFailed')}</p>}
        <button className="btn" type="button" disabled={busy} onClick={accept}>
          {busy ? '…' : t('auth.invitationAcceptBtn')}
        </button>
        <p className="muted"><Link href="/login">{t('common.login')}</Link></p>
      </section>
      <SiteFooter />
    </main>
  );
}
export default function AcceptInvitationPage() {
  return <Suspense fallback={null}><AcceptInner /></Suspense>;
}
