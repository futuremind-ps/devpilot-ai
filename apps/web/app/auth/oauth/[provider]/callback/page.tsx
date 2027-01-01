'use client';
import { use } from 'react';
import OAuthCallback from '../../../../components/OAuthCallback';

/** Default API redirect target: /auth/oauth/:provider/callback?code&state. */
export default function OAuthProviderCallbackPage({ params }: { params: Promise<{ provider: string }> }) {
  const { provider } = use(params);
  return <OAuthCallback provider={provider} />;
}
