'use client';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import { API_URL, api, getToken } from '../../../lib/api';
import { useLocale } from '../../../lib/i18n';
import type { Member, Project } from '../../../lib/types';

const enc = encodeURIComponent;

/* Local mirrors of the Phase 6 chat shapes in packages/shared. */
interface Channel {
  id: string; projectId: string | null; name: string;
  type: 'public' | 'private' | 'direct'; topic: string | null; memberIds: string[];
}
interface ChatMessage {
  id: string; channelId: string; authorId: string; authorName: string;
  parentId: string | null; body: string; mentions: string[];
  pinnedAt: string | null; editedAt: string | null; createdAt: string;
  reactions?: Array<{ emoji: string; userIds: string[] }>;
}

const REACTION_EMOJI = ['👍', '❤️', '🎉'];
type StreamState = 'connecting' | 'live' | 'offline';

function pick<T>(payload: unknown, keys: string[]): T[] {
  const root = (payload ?? {}) as Record<string, unknown>;
  for (const k of keys) if (Array.isArray(root[k])) return root[k] as T[];
  return Array.isArray(payload) ? (payload as T[]) : [];
}

interface Props {
  workspaceId: string; canWrite: boolean;
  members: Member[]; projects: Project[]; currentUserId: string;
}

/**
 * Phase 6 chat: channels + direct messages, composer with replies, edit /
 * delete own messages, reactions, pin, and search. Live updates come from
 * the SSE endpoint read via fetch streaming (EventSource cannot send the
 * Authorization header); on failure it reconnects with backoff and shows an
 * honest offline note with polling + manual refresh fallback.
 * Mount with key={workspaceId}.
 */
export default function ChatSection({ workspaceId, canWrite, members, projects, currentUserId }: Props) {
  const t = useTranslations();
  const { locale } = useLocale();
  const [channels, setChannels] = useState<Channel[]>([]);
  const [channelId, setChannelId] = useState('');
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [stream, setStream] = useState<StreamState>('connecting');

  const [channelForm, setChannelForm] = useState({ name: '', type: 'public', projectId: '' });
  const [directUserId, setDirectUserId] = useState('');
  const [addMemberId, setAddMemberId] = useState('');
  const [composer, setComposer] = useState('');
  const [replyTo, setReplyTo] = useState<ChatMessage | null>(null);
  const [editing, setEditing] = useState<{ id: string; body: string } | null>(null);
  const [searchQ, setSearchQ] = useState('');
  const [searchResults, setSearchResults] = useState<ChatMessage[] | null>(null);

  const channelIdRef = useRef('');
  channelIdRef.current = channelId;

  const fail = useCallback((e: unknown) => {
    setError(e instanceof Error ? e.message : t('common.requestFailed'));
  }, [t]);

  const fmtTime = useCallback((iso: string) => {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return iso;
    return new Intl.DateTimeFormat(locale === 'ar' ? 'ar' : 'en', {
      dateStyle: 'medium', timeStyle: 'short',
    }).format(d);
  }, [locale]);

  const loadChannels = useCallback(async () => {
    const r = await api<unknown>(`/workspaces/${enc(workspaceId)}/channels`);
    const list = pick<Channel>(r, ['channels']);
    setChannels(list);
    setChannelId((cur) => (list.some((c) => c.id === cur) ? cur : list[0]?.id ?? ''));
    return list;
  }, [workspaceId]);

  const loadMessages = useCallback(async (id: string) => {
    if (!id) { setMessages([]); return; }
    const r = await api<unknown>(`/channels/${enc(id)}/messages`);
    setMessages(pick<ChatMessage>(r, ['messages']));
  }, []);

  useEffect(() => {
    setLoading(true);
    loadChannels().catch(fail).finally(() => setLoading(false));
  }, [loadChannels, fail]);

  useEffect(() => {
    setReplyTo(null); setEditing(null);
    if (channelId) loadMessages(channelId).catch(fail);
    else setMessages([]);
  }, [channelId, loadMessages, fail]);

  const refresh = useCallback(async () => {
    setError('');
    try {
      await loadChannels();
      if (channelIdRef.current) await loadMessages(channelIdRef.current);
    } catch (e) { fail(e); }
  }, [loadChannels, loadMessages, fail]);

  /* SSE via fetch streaming with Authorization; backoff reconnect; the
     effect cleanup aborts on unmount / workspace change. */
  useEffect(() => {
    let cancelled = false;
    let controller: AbortController | null = null;
    let timer: number | undefined;
    let attempt = 0;

    const handleEvent = (event: string, data: string) => {
      if (event !== 'message.created' && event !== 'message') return;
      try {
        const parsed = JSON.parse(data) as { message?: ChatMessage } & Partial<ChatMessage>;
        const msg = (parsed.message ?? parsed) as ChatMessage;
        if (!msg?.id || msg.channelId !== channelIdRef.current) return;
        setMessages((ms) => (ms.some((m) => m.id === msg.id) ? ms : [...ms, msg]));
      } catch { /* ignore malformed frames / heartbeats */ }
    };

    const connect = async () => {
      if (cancelled) return;
      setStream(attempt === 0 ? 'connecting' : 'offline');
      controller = new AbortController();
      try {
        let res = await fetch(`${API_URL}/api/v1/workspaces/${enc(workspaceId)}/chat/stream`, {
          headers: {
            accept: 'text/event-stream',
            ...(getToken() ? { authorization: `Bearer ${getToken()}` } : {}),
          },
          signal: controller.signal,
        });
        if (res.status === 401 && !cancelled) {
          // Let the api client rotate the refresh token, then retry once.
          await api('/auth/me').catch(() => {});
          res = await fetch(`${API_URL}/api/v1/workspaces/${enc(workspaceId)}/chat/stream`, {
            headers: {
              accept: 'text/event-stream',
              ...(getToken() ? { authorization: `Bearer ${getToken()}` } : {}),
            },
            signal: controller.signal,
          });
        }
        if (!res.ok || !res.body) throw new Error(`stream ${res.status}`);
        attempt = 0;
        if (!cancelled) setStream('live');
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        for (;;) {
          const { done, value } = await reader.read();
          if (done || cancelled) break;
          buffer += decoder.decode(value, { stream: true });
          let idx = buffer.indexOf('\n\n');
          while (idx >= 0) {
            const frame = buffer.slice(0, idx);
            buffer = buffer.slice(idx + 2);
            let event = 'message';
            const dataLines: string[] = [];
            for (const line of frame.split('\n')) {
              if (line.startsWith('event:')) event = line.slice(6).trim();
              else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
            }
            if (dataLines.length > 0) handleEvent(event, dataLines.join('\n'));
            idx = buffer.indexOf('\n\n');
          }
        }
        throw new Error('stream closed');
      } catch {
        if (cancelled) return;
        setStream('offline');
        attempt += 1;
        const delay = Math.min(30_000, 1_000 * 2 ** Math.min(attempt, 5));
        timer = window.setTimeout(() => { void connect(); }, delay);
      }
    };

    void connect();
    return () => {
      cancelled = true;
      if (timer !== undefined) window.clearTimeout(timer);
      controller?.abort();
    };
  }, [workspaceId]);

  /* Polling fallback while the stream is offline (the note says so). */
  useEffect(() => {
    if (stream !== 'offline') return;
    const id = window.setInterval(() => {
      if (channelIdRef.current) loadMessages(channelIdRef.current).catch(() => {});
    }, 15_000);
    return () => window.clearInterval(id);
  }, [stream, loadMessages]);

  async function act(fn: () => Promise<void>) {
    setError(''); setBusy(true);
    try { await fn(); } catch (e) { fail(e); } finally { setBusy(false); }
  }

  const channel = channels.find((c) => c.id === channelId) ?? null;
  const memberName = (id: string) => members.find((m) => m.id === id)?.name ?? id;

  function messageRow(m: ChatMessage) {
    const own = m.authorId === currentUserId;
    return (
      <li key={m.id}>
        <span style={{ flex: 1 }}>
          <strong>{m.authorName || memberName(m.authorId)}</strong>{' '}
          <span className="muted">{fmtTime(m.createdAt)}</span>
          {m.pinnedAt && <span className="badge" style={{ marginInlineStart: 6 }}>{t('chat.pinned')}</span>}
          {m.editedAt && <span className="muted"> · {t('chat.edited')}</span>}
          {m.parentId && <span className="muted"> · {t('chat.reply')}</span>}
          {editing?.id === m.id ? (
            <span className="row" style={{ marginTop: 6 }}>
              <input aria-label={t('common.edit')} value={editing.body}
                onChange={(e) => setEditing({ id: m.id, body: e.target.value })} />
              <button className="btn small" disabled={busy || !editing.body.trim()} onClick={() => act(async () => {
                await api(`/messages/${enc(m.id)}`, { method: 'PATCH', body: { body: editing.body.trim() } });
                setEditing(null);
                await loadMessages(channelId);
              })}>{t('common.save')}</button>
              <button className="btn secondary small" onClick={() => setEditing(null)}>{t('common.cancel')}</button>
            </span>
          ) : (
            <div style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{m.body}</div>
          )}
          {(m.reactions ?? []).length > 0 && (
            <span className="row" style={{ gap: 6, marginTop: 4 }}>
              {(m.reactions ?? []).map((r) => (
                <span className="chip" key={r.emoji}>{r.emoji} {r.userIds.length}</span>
              ))}
            </span>
          )}
        </span>
        {canWrite && (
          <span className="row">
            {REACTION_EMOJI.map((emoji) => (
              <button key={emoji} className="btn secondary small" disabled={busy} aria-label={emoji}
                onClick={() => act(async () => {
                  await api(`/messages/${enc(m.id)}/reactions`, { method: 'POST', body: { emoji } });
                  await loadMessages(channelId);
                })}>{emoji}</button>
            ))}
            <button className="btn secondary small" disabled={busy} onClick={() => setReplyTo(m)}>
              {t('chat.reply')}
            </button>
            <button className="btn secondary small" disabled={busy} onClick={() => act(async () => {
              await api(`/messages/${enc(m.id)}/pin`, { method: 'POST', body: {} });
              await loadMessages(channelId);
            })}>{t('chat.pin')}</button>
            {own && (
              <button className="btn secondary small" disabled={busy}
                onClick={() => setEditing({ id: m.id, body: m.body })}>{t('common.edit')}</button>
            )}
            {own && (
              <button className="btn secondary small" disabled={busy} onClick={() => {
                if (!window.confirm(t('common.confirmDelete'))) return;
                void act(async () => {
                  await api(`/messages/${enc(m.id)}`, { method: 'DELETE' });
                  await loadMessages(channelId);
                });
              }}>{t('common.delete')}</button>
            )}
          </span>
        )}
      </li>
    );
  }

  return (
    <section className="panel">
      <div className="row" style={{ justifyContent: 'space-between' }}>
        <h2 style={{ margin: 0 }}>{t('chat.title')}</h2>
        <span className="row">
          <span className="badge">
            {stream === 'live' ? t('chat.streamLive')
              : stream === 'connecting' ? t('chat.streamConnecting') : t('chat.streamOffline')}
          </span>
          <button className="btn secondary small" onClick={() => void refresh()}>
            {t('chat.refreshMessages')}
          </button>
        </span>
      </div>
      <p className="muted">{t('chat.subtitle')}</p>
      {!canWrite && <p className="muted">{t('chat.viewerReadOnly')}</p>}
      {stream === 'offline' && <p className="notice" role="status">{t('chat.streamOffline')}</p>}
      {error && <p className="error" role="alert">{error}</p>}
      {loading && <p className="muted">{t('common.loading')}</p>}

      <div className="row">
        <input type="search" aria-label={t('chat.searchPlaceholder')} placeholder={t('chat.searchPlaceholder')}
          value={searchQ} onChange={(e) => setSearchQ(e.target.value)} />
        <button className="btn secondary small" disabled={!searchQ.trim()} onClick={() => act(async () => {
          const r = await api<unknown>(
            `/workspaces/${enc(workspaceId)}/chat/search?q=${enc(searchQ.trim())}`);
          setSearchResults(pick<ChatMessage>(r, ['messages', 'results']));
        })}>{t('chat.search')}</button>
        {searchResults !== null && (
          <button className="btn secondary small" onClick={() => setSearchResults(null)}>
            {t('common.close')}
          </button>
        )}
      </div>
      {searchResults !== null && (
        <>
          <h3>{t('chat.searchResults')}</h3>
          <ul className="clean">
            {searchResults.map((m) => (
              <li key={m.id}>
                <span>
                  <button className="btn secondary small" onClick={() => {
                    setChannelId(m.channelId); setSearchResults(null);
                  }}>{channels.find((c) => c.id === m.channelId)?.name ?? m.channelId}</button>{' '}
                  <strong>{m.authorName || memberName(m.authorId)}</strong>
                  <span className="muted"> · {fmtTime(m.createdAt)}</span>
                  <div style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{m.body}</div>
                </span>
              </li>
            ))}
            {searchResults.length === 0 && <li className="muted">{t('chat.noResults')}</li>}
          </ul>
        </>
      )}

      <h3>{t('chat.channels')}</h3>
      <div className="tabs" style={{ marginTop: 0 }}>
        {channels.map((c) => (
          <button key={c.id} className="btn secondary small" aria-pressed={c.id === channelId}
            onClick={() => setChannelId(c.id)}>
            {c.type === 'direct' ? '@' : '#'}{c.name}
          </button>
        ))}
        {channels.length === 0 && !loading && <span className="muted">{t('chat.noChannels')}</span>}
      </div>

      {canWrite && (
        <>
          <div className="row" style={{ marginTop: 12 }}>
            <input aria-label={t('chat.channelName')} placeholder={t('chat.channelName')} value={channelForm.name}
              onChange={(e) => setChannelForm({ ...channelForm, name: e.target.value })} />
            <select aria-label={t('chat.type')} style={{ width: 'auto' }} value={channelForm.type}
              onChange={(e) => setChannelForm({ ...channelForm, type: e.target.value })}>
              <option value="public">{t('chat.channelType.public')}</option>
              <option value="private">{t('chat.channelType.private')}</option>
            </select>
            <select aria-label={t('chat.project')} style={{ width: 'auto' }} value={channelForm.projectId}
              onChange={(e) => setChannelForm({ ...channelForm, projectId: e.target.value })}>
              <option value="">{t('chat.project')}</option>
              {projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
            </select>
            <button className="btn small" disabled={busy || !channelForm.name.trim()} onClick={() => act(async () => {
              const body: Record<string, unknown> = { name: channelForm.name.trim(), type: channelForm.type };
              if (channelForm.projectId) body.projectId = channelForm.projectId;
              const r = await api<{ channel?: Channel }>(`/workspaces/${enc(workspaceId)}/channels`,
                { method: 'POST', body });
              setChannelForm({ name: '', type: 'public', projectId: '' });
              await loadChannels();
              if (r.channel?.id) setChannelId(r.channel.id);
            })}>{t('chat.createChannel')}</button>
          </div>
          <div className="row" style={{ marginTop: 8 }}>
            <select aria-label={t('chat.directMessage')} style={{ width: 'auto' }} value={directUserId}
              onChange={(e) => setDirectUserId(e.target.value)}>
              <option value="">{t('chat.selectMember')}</option>
              {members.filter((m) => m.id !== currentUserId)
                .map((m) => <option key={m.id} value={m.id}>{m.name}</option>)}
            </select>
            <button className="btn secondary small" disabled={busy || !directUserId} onClick={() => act(async () => {
              const r = await api<{ channel?: Channel }>(
                `/workspaces/${enc(workspaceId)}/channels/direct`,
                { method: 'POST', body: { userId: directUserId } });
              setDirectUserId('');
              await loadChannels();
              if (r.channel?.id) setChannelId(r.channel.id);
            })}>{t('chat.startDirect')}</button>
          </div>
        </>
      )}

      {channel ? (
        <>
          <div className="row" style={{ justifyContent: 'space-between', marginTop: 16 }}>
            <h3 style={{ margin: 0 }}>
              {channel.type === 'direct' ? '@' : '#'}{channel.name}{' '}
              <span className="badge">{t(`chat.channelType.${channel.type}`)}</span>{' '}
              <span className="muted">{t('chat.membersCount', { count: channel.memberIds?.length ?? 0 })}</span>
            </h3>
            {canWrite && (
              <span className="row">
                <select aria-label={t('chat.addMember')} style={{ width: 'auto' }} value={addMemberId}
                  onChange={(e) => setAddMemberId(e.target.value)}>
                  <option value="">{t('chat.selectMember')}</option>
                  {members.filter((m) => !(channel.memberIds ?? []).includes(m.id))
                    .map((m) => <option key={m.id} value={m.id}>{m.name}</option>)}
                </select>
                <button className="btn secondary small" disabled={busy || !addMemberId} onClick={() => act(async () => {
                  await api(`/channels/${enc(channel.id)}/members`,
                    { method: 'POST', body: { userId: addMemberId } });
                  setAddMemberId('');
                  await loadChannels();
                })}>{t('chat.addMember')}</button>
                <button className="btn secondary small" disabled={busy} onClick={() => {
                  if (!window.confirm(t('common.confirmDelete'))) return;
                  void act(async () => {
                    await api(`/channels/${enc(channel.id)}`, { method: 'DELETE' });
                    setChannelId('');
                    await loadChannels();
                  });
                }}>{t('chat.deleteChannel')}</button>
              </span>
            )}
          </div>
          {channel.topic && <p className="muted">{channel.topic}</p>}

          <h4>{t('chat.messages')}</h4>
          <ul className="clean">
            {messages.map(messageRow)}
            {messages.length === 0 && !loading && <li className="muted">{t('chat.noMessages')}</li>}
          </ul>

          {canWrite && (
            <>
              {replyTo && (
                <p className="muted">
                  {t('chat.replyingTo', { name: replyTo.authorName || memberName(replyTo.authorId) })}{' '}
                  <button className="btn secondary small" onClick={() => setReplyTo(null)}>
                    {t('chat.cancelReply')}
                  </button>
                </p>
              )}
              <div className="row" style={{ marginTop: 10 }}>
                <input aria-label={t('chat.composerPlaceholder')} placeholder={t('chat.composerPlaceholder')}
                  value={composer} onChange={(e) => setComposer(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && composer.trim() && !busy) {
                      e.preventDefault();
                      (e.currentTarget.nextElementSibling as HTMLButtonElement | null)?.click();
                    }
                  }} />
                <button className="btn small" disabled={busy || !composer.trim()} onClick={() => act(async () => {
                  const body: Record<string, unknown> = { body: composer.trim() };
                  if (replyTo) body.parentId = replyTo.id;
                  const mentions = members
                    .filter((m) => m.id !== currentUserId && composer.includes(`@${m.name}`))
                    .map((m) => m.id);
                  if (mentions.length > 0) body.mentions = mentions;
                  await api(`/channels/${enc(channel.id)}/messages`, { method: 'POST', body });
                  setComposer(''); setReplyTo(null);
                  await loadMessages(channel.id);
                })}>{t('chat.send')}</button>
              </div>
            </>
          )}
        </>
      ) : (
        !loading && <p className="muted">{t('chat.selectChannelHint')}</p>
      )}
    </section>
  );
}
