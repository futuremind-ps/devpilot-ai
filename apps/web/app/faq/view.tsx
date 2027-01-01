'use client';
import { useTranslations } from 'next-intl';
import { MarketingShell } from '../components/SiteChrome';

export default function FaqView() {
  const t = useTranslations('marketing.faq');
  const items = t.raw('items') as [string, string][];
  return (
    <MarketingShell>
      <h1>{t('title')}</h1>
      <p className="lead">{t('intro')}</p>
      <div className="faq-list">
        {items.map(([question, answer]) => (
          <details className="card faq-item" key={question}>
            <summary><h2 className="faq-q">{question}</h2></summary>
            <p>{answer}</p>
          </details>
        ))}
      </div>
    </MarketingShell>
  );
}
