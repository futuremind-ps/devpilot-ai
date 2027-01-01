'use client';
import Link from 'next/link';
import { useTranslations } from 'next-intl';
import { MarketingShell } from './components/SiteChrome';

export default function Home() {
  const t = useTranslations();
  const features = t.raw('landing.features') as [string, string][];
  const later = t.raw('landing.later') as [string, string][];
  return (
    <MarketingShell>
      <section className="hero">
        <h1>{t('landing.title')}</h1>
        <p>{t('landing.sub')}</p>
        <p className="row">
          <Link className="btn" href="/register">{t('common.register')}</Link>
          <Link className="btn secondary" href="/pricing">{t('marketing.nav.pricing')}</Link>
          <Link className="btn secondary" href="/dashboard">{t('common.dashboard')}</Link>
        </p>
      </section>
      <h2>{t('landing.available')}</h2>
      <section className="grid">
        {features.map(([h, p]) => (<article className="card" key={h}><h3>{h}</h3><p>{p}</p></article>))}
      </section>
      <h2 className="section-gap">{t('landing.roadmap')}</h2>
      <section className="grid">
        {later.map(([h, p]) => (<article className="card" key={h}><h3>{h}</h3><p>{p}</p></article>))}
      </section>
    </MarketingShell>
  );
}
