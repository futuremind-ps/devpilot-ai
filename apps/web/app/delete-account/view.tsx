'use client';
import Link from 'next/link';
import { useTranslations } from 'next-intl';
import { MarketingShell } from '../components/SiteChrome';

/**
 * Public /delete-account page (Phase 10, app-store requirement).
 * Explains the in-app deletion flow and links to sign-in, then to the
 * account-settings section of the dashboard. No deletion happens here:
 * it requires an authenticated session + password (+ MFA) confirmation.
 */
export default function View() {
  const t = useTranslations('marketing.deleteAccount');
  const tRoot = useTranslations();
  const steps = t.raw('steps') as string[];
  const what = t.raw('what') as string[];
  return (
    <MarketingShell>
      <article className="prose">
        <h1>{t('title')}</h1>
        <p className="lead">{t('intro')}</p>

        <section>
          <h2>{t('stepsTitle')}</h2>
          <ol>
            {steps.map((step) => (
              <li key={step}>{step}</li>
            ))}
          </ol>
          <p className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
            <Link className="btn" href="/login">{t('loginCta')}</Link>
            <Link className="btn secondary" href="/dashboard#delete-account">
              {t('dashboardCta')}
            </Link>
          </p>
          <p className="muted">{t('exportNote')}</p>
        </section>

        <section>
          <h2>{t('whatTitle')}</h2>
          <ul>
            {what.map((item) => (
              <li key={item}>{item}</li>
            ))}
          </ul>
        </section>

        <section>
          <h2>{t('blockedTitle')}</h2>
          <p>{t('blocked')}</p>
        </section>

        <section>
          <h2>{t('retentionTitle')}</h2>
          <p>{t('retention')}</p>
          <p className="muted">
            {t('privacyNote')}{' '}
            <Link href="/privacy">{tRoot('marketing.footer.privacy')}</Link>
          </p>
        </section>
      </article>
    </MarketingShell>
  );
}
