import React from 'react';
import { Text, View } from 'react-native';
import { useApp } from '../lib/store';
import { useLoad } from '../lib/use-load';
import { Badge, Card, ErrorBox, Loading, Muted, Screen, styles } from '../components/ui';
import type { Repository } from '../lib/types';

export default function Repositories() {
  const { t, colors } = useApp();
  const { data, error, loading, reload } = useLoad<{ repositories: Repository[] }>(
    (id) => `/repositories?workspaceId=${id}`,
  );
  const ciColor = (s: string) => s === 'success' ? colors.success : s === 'failure' ? colors.error : colors.warning;
  return (
    <Screen refreshing={loading} onRefresh={() => void reload()}>
      {error ? <ErrorBox message={error} onRetry={() => void reload()} /> : null}
      {loading && !data ? <Loading /> : null}
      {data?.repositories.length === 0 ? <Muted>{t('repositories')}: 0</Muted> : null}
      {data?.repositories.map((r) => (
        <Card key={r.id}>
          <Text style={{ color: colors.text, fontWeight: '700' }}>{r.fullName}</Text>
          {r.description ? <Muted>{r.description}</Muted> : null}
          <View style={styles.row}>
            <Badge text={`${t('ci')}: ${r.ciStatus}`} color={ciColor(r.ciStatus)} />
            {r.language ? <Badge text={r.language} /> : null}
            <Muted>★ {r.stars} · {r.openIssues} {t('openIssues')}</Muted>
          </View>
          {r.lastSyncedAt ? <Muted>{t('lastSync')}: {new Date(r.lastSyncedAt).toLocaleString()}</Muted> : null}
        </Card>
      ))}
    </Screen>
  );
}
