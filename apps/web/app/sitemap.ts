import type { MetadataRoute } from 'next';
import { siteUrl } from '../lib/site';

/** Public, indexable pages only (dashboard is authenticated + noindex). */
export default function sitemap(): MetadataRoute.Sitemap {
  const base = siteUrl();
  const pages: Array<[string, number]> = [
    ['', 1],
    ['/pricing', 0.9],
    ['/faq', 0.7],
    ['/security', 0.7],
    ['/status', 0.6],
    ['/privacy', 0.4],
    ['/terms', 0.4],
    ['/delete-account', 0.4],
    ['/login', 0.5],
    ['/register', 0.8],
  ];
  return pages.map(([path, priority]) => ({
    url: `${base}${path}`,
    changeFrequency: 'monthly',
    priority,
  }));
}
