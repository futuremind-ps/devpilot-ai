import type { Metadata } from 'next';
import type { ReactNode } from 'react';
import { pageMetadata } from '../../lib/site';

/** Authenticated app surface: keep out of search indexes. */
export const metadata: Metadata = pageMetadata('dashboard', '/dashboard', { noIndex: true });

export default function Layout({ children }: { children: ReactNode }) {
  return children;
}
