'use client';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import type { ReactNode } from 'react';
import { useTranslations } from 'next-intl';
import { useLocale } from '../../lib/i18n';

const NAV = [
  { href: '/pricing', key: 'marketing.nav.pricing' },
  { href: '/faq', key: 'marketing.nav.faq' },
  { href: '/security', key: 'marketing.nav.security' },
  { href: '/status', key: 'marketing.nav.status' },
] as const;

/** Shared marketing header: skip link, landmark nav, language + auth actions. */
export function SiteHeader() {
  const t = useTranslations();
  const { locale, toggleLocale } = useLocale();
  const pathname = usePathname();
  return (
    <header>
      <a className="skip-link" href="#main">{t('marketing.nav.skip')}</a>
      <nav className="nav" aria-label={t('marketing.nav.label')}>
        <Link className="logo" href="/" aria-label={`DevPilot AI — ${t('marketing.nav.home')}`}>
          DevPilot <span>AI</span>
        </Link>
        <span className="row">
          {NAV.map(({ href, key }) => (
            <Link key={href} href={href} aria-current={pathname === href ? 'page' : undefined}>{t(key)}</Link>
          ))}
          <button className="btn secondary" type="button" onClick={toggleLocale} lang={locale === 'ar' ? 'en' : 'ar'}>{t('common.toggleLanguage')}</button>
          <Link href="/login">{t('common.login')}</Link>
          <Link className="btn" href="/register">{t('common.register')}</Link>
        </span>
      </nav>
    </header>
  );
}

/** Unified footer for landing + marketing + auth pages. */
export function SiteFooter() {
  const t = useTranslations();
  return (
    <footer className="site-footer">
      <div className="footer-cols">
        <div>
          <p className="logo">DevPilot <span>AI</span></p>
          <p className="muted">{t('marketing.footer.tagline')}</p>
        </div>
        <nav aria-label={t('marketing.footer.product')}>
          <h2 className="footer-heading">{t('marketing.footer.product')}</h2>
          <ul className="footer-links">
            {NAV.map(({ href, key }) => (<li key={href}><Link href={href}>{t(key)}</Link></li>))}
            <li><Link href="/dashboard">{t('common.dashboard')}</Link></li>
          </ul>
        </nav>
        <nav aria-label={t('marketing.footer.legal')}>
          <h2 className="footer-heading">{t('marketing.footer.legal')}</h2>
          <ul className="footer-links">
            <li><Link href="/privacy">{t('marketing.footer.privacy')}</Link></li>
            <li><Link href="/terms">{t('marketing.footer.terms')}</Link></li>
            <li><Link href="/security">{t('marketing.nav.security')}</Link></li>
            <li><Link href="/delete-account">{t('marketing.footer.deleteAccount')}</Link></li>
          </ul>
        </nav>
      </div>
      <p className="muted footer-note">{t('marketing.footer.note')}</p>
    </footer>
  );
}

/** Marketing page shell: header, <main id="main"> landmark, footer. */
export function MarketingShell({ children }: { children: ReactNode }) {
  return (
    <div className="wrap">
      <SiteHeader />
      <main id="main" tabIndex={-1}>{children}</main>
      <SiteFooter />
    </div>
  );
}

/**
 * Generic long-form marketing document (privacy/terms/security):
 * title (h1) + intro + [heading, body] sections (h2) from messages.
 */
export function MarketingDoc({ namespace }: { namespace: 'privacy' | 'terms' | 'security' }) {
  const t = useTranslations(`marketing.${namespace}`);
  const sections = t.raw('sections') as [string, string][];
  return (
    <MarketingShell>
      <article className="prose">
        <h1>{t('title')}</h1>
        <p className="lead">{t('intro')}</p>
        {sections.map(([heading, body]) => (
          <section key={heading}>
            <h2>{heading}</h2>
            <p>{body}</p>
          </section>
        ))}
      </article>
    </MarketingShell>
  );
}
