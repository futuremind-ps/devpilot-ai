'use client';
import OAuthCallback from '../../components/OAuthCallback';

/** /auth/callback?provider=google&code=…&state=… (Phase 9 merge). */
export default function AuthCallbackPage() {
  return <OAuthCallback />;
}
