import React, { useState } from 'react';
import { Text } from 'react-native';
import { useApp } from '../../lib/store';
import { useLoad } from '../../lib/use-load';
import { Badge, Btn, Card, ErrorBox, Field, H1, Loading, Muted, Screen, errorText } from '../../components/ui';
import type { Project } from '../../lib/types';

export default function Projects() {
  const { api, workspace, t } = useApp();
  const { data, error, cached, loading, reload } = useLoad<{ projects: Project[] }>(
    (id) => `/projects?workspaceId=${id}`,
  );
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [busy, setBusy] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const create = async () => {
    if (!workspace) return;
    setBusy(true); setFormError(null);
    try {
      await api.post('/projects', { workspaceId: workspace.id, name: name.trim(), description: description.trim() || undefined });
      setName(''); setDescription('');
      await reload();
    } catch (err) { setFormError(errorText(err, t('offline'))); }
    finally { setBusy(false); }
  };

  return (
    <Screen refreshing={loading} onRefresh={() => void reload()}>
      <H1>{t('projects')}</H1>
      {cached ? <Badge text={t('cachedData')} /> : null}
      {error ? <ErrorBox message={error} onRetry={() => void reload()} /> : null}
      {loading && !data ? <Loading /> : null}
      {data?.projects.length === 0 ? <Muted>{t('noProjects')}</Muted> : null}
      {data?.projects.map((p) => (
        <Card key={p.id}>
          <Text style={{ fontWeight: '700', fontSize: 16 }}>{p.name}</Text>
          {p.description ? <Muted>{p.description}</Muted> : null}
          <Badge text={p.status} />
        </Card>
      ))}
      <Field label={t('projectName')} value={name} onChangeText={setName} />
      <Field label={t('description')} value={description} onChangeText={setDescription} multiline />
      {formError ? <ErrorBox message={formError} /> : null}
      <Btn title={t('newProject')} onPress={() => void create()} disabled={busy || !name.trim() || !workspace} />
    </Screen>
  );
}
