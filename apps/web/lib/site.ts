import type { Metadata } from 'next';
import ar from '../messages/ar.json';

/** Canonical site origin: NEXT_PUBLIC_SITE_URL, falling back to local dev. */
export function siteUrl(): string {
  const raw = process.env.NEXT_PUBLIC_SITE_URL?.trim();
  return (raw && raw.length > 0 ? raw : 'http://localhost:3000').replace(/\/+$/, '');
}

type MetaKey = keyof typeof ar.marketing.meta;

/**
 * Per-page metadata (title/description/OpenGraph/Twitter/canonical).
 * Copy comes from messages (marketing.meta.*); Arabic is primary because it
 * is the default locale rendered server-side — the client toggle switches
 * the visible UI, not the indexed metadata.
 */
export function pageMetadata(key: MetaKey, path: string, opts: { noIndex?: boolean } = {}): Metadata {
  const meta = ar.marketing.meta[key];
  const url = `${siteUrl()}${path === '/' ? '' : path}`;
  return {
    title: meta.title,
    description: meta.description,
    alternates: { canonical: url },
    openGraph: {
      type: 'website',
      siteName: 'DevPilot AI',
      title: meta.title,
      description: meta.description,
      url,
      locale: 'ar',
      alternateLocale: ['en'],
    },
    twitter: { card: 'summary', title: meta.title, description: meta.description },
    ...(opts.noIndex ? { robots: { index: false, follow: false } } : {}),
  };
}

/** Honest structured data: no ratings, reviews, user counts or price claims. */
export function structuredData(): Record<string, unknown> {
  const url = siteUrl();
  return {
    '@context': 'https://schema.org',
    '@graph': [
      {
        '@type': 'Organization',
        name: 'FutureMind.ps',
        url,
        brand: { '@type': 'Brand', name: 'DevPilot AI' },
      },
      {
        '@type': 'SoftwareApplication',
        name: 'DevPilot AI',
        applicationCategory: 'BusinessApplication',
        operatingSystem: 'Web',
        url,
        description: ar.marketing.meta.home.description,
        inLanguage: ['ar', 'en'],
        author: { '@type': 'Organization', name: 'FutureMind.ps' },
      },
    ],
  };
}
