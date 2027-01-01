import React, { useMemo, useState } from 'react';
import { Pressable, ScrollView, Text, View } from 'react-native';
import { useApp } from '../../lib/store';
import { useLoad } from '../../lib/use-load';
import { ApiError, TASK_FLOW, groupTasksByStatus, nextStatus } from '../../lib/api-core';
import { statusKey } from '../../lib/i18n';
import { Badge, Btn, Card, ErrorBox, Field, H1, Loading, Muted, Screen, errorText, styles } from '../../components/ui';
import type { Project, Task } from '../../lib/types';

const PRIORITIES = ['low', 'medium', 'high', 'critical'] as const;

export default function Board() {
  const { api, workspace, t, colors, lang } = useApp();
  const projectsQ = useLoad<{ projects: Project[] }>((id) => `/projects?workspaceId=${id}`);
  const [projectId, setProjectId] = useState<string | null>(null);
  const effectiveProject = projectId ?? projectsQ.data?.projects[0]?.id ?? null;
  const tasksQ = useLoad<{ tasks: Task[] }>(
    () => (effectiveProject ? `/tasks?projectId=${effectiveProject}` : null),
    [effectiveProject],
  );
  const [title, setTitle] = useState('');
  const [priority, setPriority] = useState<string>('medium');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const columns = useMemo(() => groupTasksByStatus(tasksQ.data?.tasks ?? []), [tasksQ.data]);

  const createTask = async () => {
    if (!effectiveProject) return;
    setBusy(true); setNotice(null);
    try {
      await api.post('/tasks', { projectId: effectiveProject, title: title.trim(), priority });
      setTitle('');
      await tasksQ.reload();
    } catch (err) { setNotice(errorText(err, t('offline'))); }
    finally { setBusy(false); }
  };

  // Move via the Kanban endpoint with optimistic-concurrency version;
  // a 409 means someone else edited first — reload and say so.
  const move = async (task: Task, dir: 1 | -1) => {
    const status = nextStatus(task.status, dir);
    if (!status) return;
    const siblings = columns[status] ?? [];
    const position = siblings.length ? Math.max(...siblings.map((x) => x.position)) + 1 : 1;
    setNotice(null);
    try {
      await api.post(`/tasks/${task.id}/move`, { status, position, version: task.version });
      await tasksQ.reload();
    } catch (err) {
      setNotice(err instanceof ApiError && err.status === 409 ? t('conflict') : errorText(err, t('offline')));
      await tasksQ.reload();
    }
  };

  return (
    <Screen refreshing={tasksQ.loading} onRefresh={() => { void projectsQ.reload(); void tasksQ.reload(); }}>
      <H1>{t('board')}</H1>
      {!workspace ? <Muted>{t('noWorkspace')}</Muted> : null}
      <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 8 }}>
        {(projectsQ.data?.projects ?? []).map((p) => (
          <Btn key={p.id} title={p.name} tone={p.id === effectiveProject ? 'primary' : 'ghost'}
            onPress={() => setProjectId(p.id)} />
        ))}
      </ScrollView>
      {projectsQ.data?.projects.length === 0 ? <Muted>{t('noProjects')}</Muted> : null}
      {tasksQ.error ? <ErrorBox message={tasksQ.error} onRetry={() => void tasksQ.reload()} /> : null}
      {notice ? <ErrorBox message={notice} /> : null}
      {tasksQ.loading && !tasksQ.data ? <Loading /> : null}
      <ScrollView horizontal showsHorizontalScrollIndicator={false}
        contentContainerStyle={{ gap: 12, flexDirection: lang === 'ar' ? 'row-reverse' : 'row' }}>
        {TASK_FLOW.map((status) => (
          <View key={status} style={{ width: 260, gap: 10 }}>
            <Text style={{ color: colors.text, fontWeight: '800', fontSize: 16 }}>
              {t(statusKey(status))} · {(columns[status] ?? []).length}
            </Text>
            {(columns[status] ?? []).length === 0 ? <Muted>{t('noTasks')}</Muted> : null}
            {(columns[status] ?? []).map((task) => (
              <Card key={task.id}>
                <Text style={{ color: colors.text, fontWeight: '700' }}>{task.title}</Text>
                <View style={styles.row}>
                  <Badge text={t(task.priority as 'low')} color={task.priority === 'critical' ? colors.error : undefined} />
                  {task.dueDate ? <Muted>{t('due')}: {new Date(task.dueDate).toLocaleDateString()}</Muted> : null}
                </View>
                <View style={[styles.row, { justifyContent: 'space-between' }]}>
                  <Pressable onPress={() => void move(task, -1)} disabled={!nextStatus(task.status, -1)}
                    accessibilityLabel={t('moveLeft')} style={{ opacity: nextStatus(task.status, -1) ? 1 : 0.3, padding: 6 }}>
                    <Text style={{ color: colors.lavender, fontSize: 18 }}>{lang === 'ar' ? '→' : '←'}</Text>
                  </Pressable>
                  <Pressable onPress={() => void move(task, 1)} disabled={!nextStatus(task.status, 1)}
                    accessibilityLabel={t('moveRight')} style={{ opacity: nextStatus(task.status, 1) ? 1 : 0.3, padding: 6 }}>
                    <Text style={{ color: colors.lavender, fontSize: 18 }}>{lang === 'ar' ? '←' : '→'}</Text>
                  </Pressable>
                </View>
              </Card>
            ))}
          </View>
        ))}
      </ScrollView>
      <Field label={t('taskTitle')} value={title} onChangeText={setTitle} />
      <View style={styles.row}>
        {PRIORITIES.map((p) => (
          <Btn key={p} title={t(p)} tone={priority === p ? 'primary' : 'ghost'} onPress={() => setPriority(p)} />
        ))}
      </View>
      <Btn title={t('newTask')} onPress={() => void createTask()} disabled={busy || !title.trim() || !effectiveProject} />
    </Screen>
  );
}
