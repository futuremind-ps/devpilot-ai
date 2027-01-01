import React, { useState } from 'react';
import { Text, View } from 'react-native';
import { useRouter } from 'expo-router';
import { useApp } from '../../lib/store';
import { useLoad } from '../../lib/use-load';
import { Badge, Btn, Card, ErrorBox, Field, H1, H2, Loading, Muted, Screen, Stat, errorText, styles } from '../../components/ui';
import type { Summary } from '../../lib/types';

export default function Dashboard() {
  const { user, workspace, workspaces, setWorkspace, refreshWorkspaces, api, t, colors } = useApp();
  const router = useRouter();
  const { data, error, cached, loading, reload } = useLoad<{ summary: Summary }>(
    (id) => `/dashboard/summary?workspaceId=${id}`,
  );
  const [wsName, setWsName] = useState('');
  const [busy, setBusy] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const createWorkspace = async () => {
    setBusy(true); setFormError(null);
    try {
      await api.post('/workspaces', { name: wsName.trim() });
      setWsName('');
      await refreshWorkspaces();
      await reload();
    } catch (err) { setFormError(errorText(err, t('offline'))); }
    finally { setBusy(false); }
  };

  if (!workspace) {
    return (
      <Screen refreshing={loading} onRefresh={() => void refreshWorkspaces()}>
        <H1>{t('appName')}</H1>
        <Muted>{t('noWorkspace')}</Muted>
        <Field label={t('workspaceName')} value={wsName} onChangeText={setWsName} />
        {formError ? <ErrorBox message={formError} /> : null}
        <Btn title={t('createWorkspace')} onPress={() => void createWorkspace()} disabled={busy || !wsName.trim()} />
      </Screen>
    );
  }
  const s = data?.summary;
  return (
    <Screen refreshing={loading} onRefresh={() => void reload()}>
      <View>
        <H1>{workspace.name}</H1>
        <Muted>{user?.name} · {user?.email}</Muted>
      </View>
      {workspaces.length > 1 ? (
        <View style={styles.row}>
          {workspaces.map((w) => (
            <Btn key={w.id} title={w.name} tone={w.id === workspace.id ? 'primary' : 'ghost'}
              onPress={() => void setWorkspace(w.id)} />
          ))}
        </View>
      ) : null}
      {cached ? <Badge text={t('cachedData')} color={colors.warning} /> : null}
      {error ? <ErrorBox message={error} onRetry={() => void reload()} /> : null}
      {loading && !s ? <Loading /> : null}
      {s ? (
        <>
          <View style={styles.row}>
            <Stat label={t('activeProjects')} value={s.projects.active} />
            <Stat label={t('openTasks')} value={s.tasks.open} />
            <Stat label={t('overdue')} value={s.tasks.overdue} color={s.tasks.overdue ? colors.error : undefined} />
          </View>
          <View style={styles.row}>
            <Stat label={t('done')} value={s.tasks.done} color={colors.success} />
            <Stat label={t('members')} value={s.members} />
            <Stat label={t('tasks')} value={s.tasks.total} />
          </View>
          <H2>{t('progress')}</H2>
          {s.projectProgress.length === 0 ? <Muted>{t('noProjects')}</Muted> : s.projectProgress.map((p) => (
            <Card key={p.projectId}>
              <View style={[styles.row, { justifyContent: 'space-between' }]}>
                <Text style={{ color: colors.text, fontWeight: '700' }}>{p.name}</Text>
                <Badge text={`${p.percent}%`} />
              </View>
              <View style={{ height: 8, borderRadius: 4, backgroundColor: colors.surfaceAlt, overflow: 'hidden' }}>
                <View style={{ height: 8, width: `${Math.min(100, p.percent)}%`, backgroundColor: colors.violet }} />
              </View>
              <Muted>{p.doneTasks}/{p.totalTasks} {t('tasks')}</Muted>
            </Card>
          ))}
          <H2>{t('recentActivity')}</H2>
          {s.recentActivity.slice(0, 8).map((a) => (
            <Card key={a.id}>
              <Text style={{ color: colors.text }}>{a.action}</Text>
              <Muted>{new Date(a.createdAt).toLocaleString()}</Muted>
            </Card>
          ))}
        </>
      ) : null}
      <Btn title={t('notifications')} tone="ghost" onPress={() => router.push('/notifications')} />
    </Screen>
  );
}
