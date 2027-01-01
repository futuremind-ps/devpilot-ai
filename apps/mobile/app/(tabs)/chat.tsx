import React, { useEffect, useState } from 'react';
import { ScrollView, Text, View } from 'react-native';
import { useApp } from '../../lib/store';
import { useLoad } from '../../lib/use-load';
import { Btn, Card, ErrorBox, Field, H1, Loading, Muted, Screen, errorText, styles } from '../../components/ui';
import type { Channel, ChatMessage } from '../../lib/types';

export default function Chat() {
  const { api, t, colors, user } = useApp();
  const channelsQ = useLoad<{ channels: Channel[] }>((id) => `/workspaces/${id}/channels`);
  const [channelId, setChannelId] = useState<string | null>(null);
  const effective = channelId ?? channelsQ.data?.channels[0]?.id ?? null;
  const messagesQ = useLoad<{ messages: ChatMessage[] }>(
    () => (effective ? `/channels/${effective}/messages` : null),
    [effective],
  );
  const [draft, setDraft] = useState('');
  const [channelName, setChannelName] = useState('');
  const [notice, setNotice] = useState<string | null>(null);

  // Poll while the tab is open (SSE streaming is used on web; polling keeps
  // mobile simple and battery-friendly at this scale).
  useEffect(() => {
    if (!effective) return;
    const id = setInterval(() => { void messagesQ.reload(); }, 15000);
    return () => clearInterval(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [effective]);

  const send = async () => {
    if (!effective || !draft.trim()) return;
    setNotice(null);
    try {
      await api.post(`/channels/${effective}/messages`, { body: draft.trim() });
      setDraft('');
      await messagesQ.reload();
    } catch (err) { setNotice(errorText(err, t('offline'))); }
  };
  const createChannel = async () => {
    const ws = channelsQ.workspaceId;
    if (!ws || !channelName.trim()) return;
    setNotice(null);
    try {
      const { data } = await api.post<{ channel: Channel }>(`/workspaces/${ws}/channels`, { name: channelName.trim() });
      setChannelName('');
      await channelsQ.reload();
      setChannelId(data.channel.id);
    } catch (err) { setNotice(errorText(err, t('offline'))); }
  };

  return (
    <Screen refreshing={channelsQ.loading} onRefresh={() => { void channelsQ.reload(); void messagesQ.reload(); }}>
      <H1>{t('chat')}</H1>
      {channelsQ.error ? <ErrorBox message={channelsQ.error} onRetry={() => void channelsQ.reload()} /> : null}
      <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 8 }}>
        {(channelsQ.data?.channels ?? []).map((c) => (
          <Btn key={c.id} title={`# ${c.name}`} tone={c.id === effective ? 'primary' : 'ghost'}
            onPress={() => setChannelId(c.id)} />
        ))}
      </ScrollView>
      {channelsQ.data?.channels.length === 0 ? <Muted>{t('noChannels')}</Muted> : null}
      {messagesQ.loading && !messagesQ.data ? <Loading /> : null}
      {(messagesQ.data?.messages ?? []).map((m) => (
        <Card key={m.id}>
          <View style={[styles.row, { justifyContent: 'space-between' }]}>
            <Text style={{ color: m.authorId === user?.id ? colors.lavender : colors.text, fontWeight: '700' }}>
              {m.authorName ?? m.authorId.slice(0, 8)}
            </Text>
            <Muted>{new Date(m.createdAt).toLocaleTimeString()}</Muted>
          </View>
          <Text style={{ color: colors.text }}>{m.body}</Text>
        </Card>
      ))}
      {notice ? <ErrorBox message={notice} /> : null}
      <Field label={t('message')} value={draft} onChangeText={setDraft} multiline />
      <Btn title={t('send')} onPress={() => void send()} disabled={!draft.trim() || !effective} />
      <Field label={t('newChannel')} value={channelName} onChangeText={setChannelName} />
      <Btn title={t('create')} tone="ghost" onPress={() => void createChannel()} disabled={!channelName.trim()} />
    </Screen>
  );
}
