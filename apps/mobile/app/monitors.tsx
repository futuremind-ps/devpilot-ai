import React from 'react';
import { Text, View } from 'react-native';
import { useApp } from '../lib/store';
import { useLoad } from '../lib/use-load';
import { Badge, Card, ErrorBox, Loading, Muted, Screen, styles } from '../components/ui';
import type { Monitor } from '../lib/types';

export default function Monitors() {
  const { t, colors } = useApp();
  const { data, error, loading, reload } = useLoad<{ monitors: Monitor[] }>(
    (id) => `/workspaces/${id}/monitors`,
  );
  const label = (s: string) => s === 'up' ? t('up') : s === 'down' ? t('down') : t('unknown');
  const color = (s: string) => s === 'up' ? colors.success : s === 'down' ? colors.error : colors.warning;
  return (
    <Screen refreshing={loading} onRefresh={() => void reload()}>
      {error ? <ErrorBox message={error} onRetry={() => void reload()} /> : null}
      {loading && !data ? <Loading /> : null}
      {data?.monitors.length === 0 ? <Muted>{t('monitors')}: 0</Muted> : null}
      {data?.monitors.map((m) => (
        <Card key={m.id}>
          <View style={[styles.row, { justifyContent: 'space-between' }]}>
            <Text style={{ color: colors.text, fontWeight: '700' }}>{m.name}</Text>
            <Badge text={label(m.status)} color={color(m.status)} />
          </View>
          <Muted>{m.url}</Muted>
          <Muted>
            {t('uptime')}: {m.uptimePercent ?? '—'}%
            {m.avgResponseMs != null ? ` · ${t('responseMs')}: ${Math.round(m.avgResponseMs)}ms` : ''}
          </Muted>
          {m.lastCheckedAt ? <Muted>{new Date(m.lastCheckedAt).toLocaleString()}</Muted> : null}
        </Card>
      ))}
    </Screen>
  );
}
