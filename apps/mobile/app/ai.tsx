import React, { useState } from 'react';
import { Text } from 'react-native';
import { useApp } from '../lib/store';
import { ApiError } from '../lib/api-core';
import { Btn, Card, ErrorBox, Field, Loading, Muted, Screen, errorText } from '../components/ui';

interface Msg { id: string; role: string; content: string }

export default function AiAssistant() {
  const { api, workspace, t, colors } = useApp();
  const [conversationId, setConversationId] = useState<string | null>(null);
  const [messages, setMessages] = useState<Msg[]>([]);
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  const send = async () => {
    if (!workspace || !draft.trim()) return;
    setBusy(true); setNotice(null);
    const content = draft.trim();
    setDraft('');
    setMessages((m) => [...m, { id: `local-${Date.now()}`, role: 'user', content }]);
    try {
      let cid = conversationId;
      if (!cid) {
        const { data } = await api.post<{ conversation: { id: string } }>(
          `/workspaces/${workspace.id}/ai/conversations`, { title: content.slice(0, 60) });
        cid = data.conversation.id;
        setConversationId(cid);
      }
      const { data } = await api.post<{ assistantMessage: Msg }>(`/ai/conversations/${cid}/messages`, { content });
      setMessages((m) => [...m, data.assistantMessage]);
    } catch (err) {
      setNotice(err instanceof ApiError && err.code === 'ai_not_configured'
        ? t('aiNotConfigured') : errorText(err, t('offline')));
    } finally { setBusy(false); }
  };

  return (
    <Screen>
      {messages.length === 0 ? <Muted>{t('askAi')}</Muted> : null}
      {messages.map((m) => (
        <Card key={m.id}>
          <Text style={{ color: m.role === 'user' ? colors.lavender : colors.text, fontWeight: '700' }}>
            {m.role === 'user' ? 'You' : 'DevPilot AI'}
          </Text>
          <Text style={{ color: colors.text }}>{m.content}</Text>
        </Card>
      ))}
      {busy ? <Loading /> : null}
      {notice ? <ErrorBox message={notice} /> : null}
      <Field label={t('askAi')} value={draft} onChangeText={setDraft} multiline />
      <Btn title={t('send')} onPress={() => void send()} disabled={busy || !draft.trim() || !workspace} />
    </Screen>
  );
}
