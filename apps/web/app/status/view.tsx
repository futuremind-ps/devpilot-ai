'use client';
import { useCallback, useEffect, useState } from 'react';
import { useTranslations } from 'next-intl';
import { API_URL } from '../../lib/api';
import { MarketingShell } from '../components/SiteChrome';

interface Health { status: string; service: string; version: string; store: string; timestamp: string; uptimeSeconds: number }
type State = { kind: 'checking' } | { kind: 'ok'; health: Health; at: Date } | { kind: 'unreachable'; at: Date };

const STATUS_SLUG = process.env.NEXT_PUBLIC_STATUS_SLUG?.trim();

/**
 * Live health check from the browser (no server fetch, so the build and
 * page render never depend on the API being up).
 */
export default function StatusView() {
  const t = useTranslations('marketing.status');
  const [state, setState] = useState<State>({ kind: 'checking' });

  const check = useCallback(async () => {
    setState({ kind: 'checking' });
    try {
      const res = await fetch(`${API_URL}/api/v1/health`, { signal: AbortSignal.timeout(8000) });
      if (!res.ok) throw new Error(String(res.status));
      const health = (await res.json()) as Health;
      setState({ kind: 'ok', health, at: new Date() });
    } catch {
      setState({ kind: 'unreachable', at: new Date() });
    }
  }, []);

  useEffect(() => { void check(); }, [check]);

  return (
    <MarketingShell>
      <h1>{t('title')}</h1>
      <p className="lead">{t('intro')}</p>
      <section className="card" aria-live="polite">
        <h2>
          <span className={`status-dot ${state.kind}`} aria-hidden="true" />
          {state.kind === 'checking' ? t('checking') : state.kind === 'ok' ? t('ok') : t('unreachable')}
        </h2>
        {state.kind === 'ok' && (
          <dl className="status-grid">
            <div><dt>{t('service')}</dt><dd>{state.health.service}</dd></div>
            <div><dt>{t('version')}</dt><dd>{state.health.version}</dd></div>
            <div><dt>{t('store')}</dt><dd>{state.health.store}</dd></div>
            <div><dt>{t('uptime')}</dt><dd>{state.health.uptimeSeconds.toLocaleString('en-US')}</dd></div>
            <div><dt>{t('checkedAt')}</dt><dd>{state.at.toLocaleString()}</dd></div>
          </dl>
        )}
        {state.kind === 'unreachable' && (
          <>
            <p>{t('unreachableNote')}</p>
            <p className="muted">{t('checkedAt')}: {state.at.toLocaleString()}</p>
          </>
        )}
        <p className="muted">{t('healthEndpoint')}: <code dir="ltr">{API_URL}/api/v1/health</code></p>
        <button className="btn secondary" type="button" onClick={() => { if (state.kind !== 'checking') void check(); }} aria-disabled={state.kind === 'checking'} aria-busy={state.kind === 'checking'}>
          {t('recheck')}
        </button>
      </section>
      <section className="prose">
        <h2>{t('workspaceTitle')}</h2>
        <p>{t('workspaceBody')}</p>
        {STATUS_SLUG ? (
          <p><a href={`${API_URL}/api/v1/status/${encodeURIComponent(STATUS_SLUG)}`}>{t('publicPage')}</a></p>
        ) : (
          <p className="muted">{t('noSlug')}</p>
        )}
      </section>
    </MarketingShell>
  );
}
