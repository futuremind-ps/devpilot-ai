import { useCallback, useEffect, useState } from 'react';
import { useApp } from './store';
import { errorText } from '../components/ui';

/** Load workspace-scoped data with cache fallback flag + pull-to-refresh. */
export function useLoad<T>(path: (workspaceId: string) => string | null, deps: unknown[] = []) {
  const { api, workspace, t } = useApp();
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [cached, setCached] = useState(false);
  const [loading, setLoading] = useState(true);
  const workspaceId = workspace?.id;

  const reload = useCallback(async () => {
    if (!workspaceId) { setLoading(false); return; }
    const p = path(workspaceId);
    if (!p) { setLoading(false); return; }
    setLoading(true);
    try {
      const res = await api.get<T>(p, true);
      setData(res.data);
      setCached(res.cached);
      setError(null);
    } catch (err) {
      setError(errorText(err, t('offline')));
    } finally {
      setLoading(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api, workspaceId, ...deps]);

  useEffect(() => { void reload(); }, [reload]);
  return { data, error, cached, loading, reload, workspaceId };
}
