import type { Metadata } from 'next';
import { headers } from 'next/headers';
import type { ReactNode } from 'react';
import { LocaleProvider } from '../lib/i18n';
import { pageMetadata, siteUrl, structuredData } from '../lib/site';
import './globals.css';

export const metadata: Metadata = {
  ...pageMetadata('home', '/'),
  metadataBase: new URL(siteUrl()),
  applicationName: 'DevPilot AI',
  authors: [{ name: 'FutureMind.ps' }],
};

export default async function RootLayout({ children }: { children: ReactNode }) {
  // Per-request CSP nonce from middleware.ts. Reading headers() opts every
  // route into dynamic rendering — required so Next.js can stamp this
  // nonce on its inline scripts instead of relying on 'unsafe-inline'.
  const nonce = (await headers()).get('x-nonce') ?? undefined;
  return (
    <html lang="ar" dir="rtl">
      <body>
        {/* JSON-LD: organization/product only, no ratings or claims. */}
        <script
          type="application/ld+json"
          nonce={nonce}
          dangerouslySetInnerHTML={{ __html: JSON.stringify(structuredData()) }}
        />
        <LocaleProvider>{children}</LocaleProvider>
      </body>
    </html>
  );
}
