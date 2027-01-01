import React from 'react';
import { Text } from 'react-native';
import { useApp } from '../lib/store';
import { useLoad } from '../lib/use-load';
import { Badge, Btn, Card, ErrorBox, Loading, Muted, Screen } from '../components/ui';
import type { AppNotification } from '../lib/types';

export default function Notifications() {
  const { api, workspace, t, colors } = useApp();
  const { data, error, loading, reload } = useLoad<{ notifications: AppNotification[]; unreadCount: number }>(
    (id) => `/notifications?workspaceId=${id}`,
  );
  const markRead = async (id: string) => { await api.post(`/notifications/${id}/read`).catch(() => undefined); await reload(); };
  const markAll = async () => {
    if (!workspace) return;
    await api.post('/notifications/read-all', { workspaceId: workspace.id }).catch(() => undefined);
    await reload();
  };
  return (
    <Screen refreshing={loading} onRefresh={() => void reload()}>
      {data && data.unreadCount > 0 ? <Badge text={String(data.unreadCount)} color={colors.warning} /> : null}
      {error ? <ErrorBox message={error} onRetry={() => void reload()} /> : null}
      {loading && !data ? <Loading /> : null}
      {data?.notifications.length === 0 ? <Muted>{t('noNotifications')}</Muted> : null}
      {data?.notifications.map((n) => (
        <Card key={n.id} onPress={n.readAt ? undefined : () => void markRead(n.id)}>
          <Text style={{ color: colors.text, fontWeight: n.readAt ? '400' : '800' }}>{n.title}</Text>
          {n.body ? <Muted>{n.body}</Muted> : null}
          <Muted>{new Date(n.createdAt).toLocaleString()}</Muted>
        </Card>
      ))}
      <Btn title={t('markAllRead')} tone="ghost" onPress={() => void markAll()} />
    </Screen>
  );
}
