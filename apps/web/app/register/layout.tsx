import type { Metadata } from 'next';
import type { ReactNode } from 'react';
import { pageMetadata } from '../../lib/site';

export const metadata: Metadata = pageMetadata('register', '/register');

export default function Layout({ children }: { children: ReactNode }) {
  return children;
}
