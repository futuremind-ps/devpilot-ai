'use client';
import Link from 'next/link';
import { useTranslations } from 'next-intl';
import { MarketingShell } from '../components/SiteChrome';

interface PlanCopy { name: string; price: string; blurb: string; features: string[] }

/** Seeded default limits (Phase 6 DEFAULT_PLANS in the API); -1 = unlimited. */
const LIMITS = [
  { members: 5, projects: 10, repositories: 5, aiTokensPerMonth: 100_000, monitors: 3 },
  { members: 25, projects: 100, repositories: 50, aiTokensPerMonth: 2_000_000, monitors: 20 },
  { members: 100, projects: 500, repositories: 200, aiTokensPerMonth: 10_000_000, monitors: 100 },
  { members: -1, projects: -1, repositories: -1, aiTokensPerMonth: -1, monitors: -1 },
] as const;

export default function PricingView() {
  const t = useTranslations('marketing.pricing');
  const plans = t.raw('plans') as PlanCopy[];
  const notes = t.raw('notes') as [string, string][];
  const fmt = (n: number) => (n < 0 ? t('unlimited') : n.toLocaleString('en-US'));
  return (
    <MarketingShell>
      <h1>{t('title')}</h1>
      <p className="lead">{t('intro')}</p>
      <section className="grid" aria-label={t('title')}>
        {plans.map((plan, i) => {
          const limits = LIMITS[i];
          return (
            <article className="card price-card" key={plan.name}>
              <h2>{plan.name}</h2>
              <p className="price">{plan.price}<span className="muted"> {t('perMonth')}</span></p>
              <p>{plan.blurb}</p>
              <ul className="plan-features">
                {plan.features.map((f) => (<li key={f}>{f}</li>))}
                <li>{fmt(limits.repositories)} {t('limits.repositories')}</li>
                <li>{fmt(limits.aiTokensPerMonth)} {t('limits.aiTokens')}</li>
                <li>{fmt(limits.monitors)} {t('limits.monitors')}</li>
              </ul>
              <Link className="btn" href="/register" aria-label={`${t('cta')} — ${plan.name}`}>{t('cta')}</Link>
            </article>
          );
        })}
      </section>
      <section className="prose">
        <h2>{t('notesTitle')}</h2>
        {notes.map(([heading, body]) => (
          <section key={heading}><h3>{heading}</h3><p>{body}</p></section>
        ))}
      </section>
    </MarketingShell>
  );
}
