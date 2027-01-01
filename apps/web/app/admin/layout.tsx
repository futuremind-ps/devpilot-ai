import type { Metadata } from 'next';
import type { ReactNode } from 'react';

/** Platform Super Admin surface: authenticated + allowlisted server-side
 *  (non-admins get 404 from the API). Never index it. */
export const metadata: Metadata = {
  title: 'DevPilot AI — Platform Admin',
  description: 'Platform administration (restricted).',
  robots: { index: false, follow: false },
};

export default function Layout({ children }: { children: ReactNode }) {
  return children;
}
