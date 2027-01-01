import React from 'react';
import { View } from 'react-native';
import { useApp } from '../lib/store';
import { useLoad } from '../lib/use-load';
import { Card, ErrorBox, H2, Loading, Screen, Stat, styles } from '../components/ui';

interface SecSummary { openBySeverity: Record<string, number>; byStatus: Record<string, number>; totalScans: number; criticalOpen: number }

export default function Security() {
  const { t, colors } = useApp();
  const { data, error, loading, reload } = useLoad<SecSummary>((id) => `/workspaces/${id}/security/summary`);
  const open = data ? Object.values(data.openBySeverity).reduce((a, b) => a + b, 0) : 0;
  return (
    <Screen refreshing={loading} onRefresh={() => void reload()}>
      {error ? <ErrorBox message={error} onRetry={() => void reload()} /> : null}
      {loading && !data ? <Loading /> : null}
      {data ? (
        <>
          <View style={styles.row}>
            <Stat label={t('openFindings')} value={open} />
            <Stat label={t('criticalFindings')} value={data.openBySeverity.critical ?? 0} color={colors.error} />
            <Stat label={t('highFindings')} value={data.openBySeverity.high ?? 0} color={colors.warning} />
          </View>
          <View style={styles.row}>
            <Stat label={t('scans')} value={data.totalScans} />
            <Stat label="medium" value={data.openBySeverity.medium ?? 0} />
            <Stat label="low" value={data.openBySeverity.low ?? 0} />
          </View>
          <H2>{t('security')}</H2>
          <Card>
            {Object.entries(data.byStatus).map(([k, v]) => (
              <Stat key={k} label={k} value={v} />
            ))}
          </Card>
        </>
      ) : null}
    </Screen>
  );
}
