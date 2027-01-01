'use client';
import { useState } from 'react';
import { useTranslations } from 'next-intl';
import type { AppNotification } from '../../../lib/types';
import { useFormatDate } from './shared';

interface Props {
  notifications: AppNotification[];
  unreadCount: number;
  onMarkRead: (notification: AppNotification) => Promise<void>;
  onMarkAllRead: () => Promise<void>;
  onRefresh: () => Promise<void>;
}

export default function NotificationsCenter({ notifications, unreadCount, onMarkRead, onMarkAllRead, onRefresh }: Props) {
  const t = useTranslations();
  const fmt = useFormatDate();
  const [open, setOpen] = useState(false);
  const [error, setError] = useState('');

  const run = async (fn: () => Promise<void>) => {
    setError('');
    try { await fn(); } catch (e) { setError(e instanceof Error ? e.message : t('common.requestFailed')); }
  };

  return (
    <span className="notif-wrap">
      <button
        className="btn secondary"
        aria-label={t('notifications.title')}
        aria-expanded={open}
        onClick={() => { setOpen((o) => !o); if (!open) void run(onRefresh); }}
      >
        {t('notifications.title')}
        {unreadCount > 0 && <span className="notif-badge">{unreadCount}</span>}
      </button>
      {open && (
        <div className="notif-panel" role="region" aria-label={t('notifications.title')}>
          <div className="row" style={{ justifyContent: 'space-between' }}>
            <strong>{t('notifications.title')}</strong>
            <span className="muted">{t('notifications.unreadCount', { count: unreadCount })}</span>
          </div>
          <div className="row" style={{ margin: '10px 0' }}>
            <button className="btn secondary small" disabled={unreadCount === 0} onClick={() => run(onMarkAllRead)}>
              {t('notifications.markAllRead')}
            </button>
            <button className="btn secondary small" onClick={() => run(onRefresh)}>
              {t('common.refresh')}
            </button>
          </div>
          {error && <p className="error" role="alert">{error}</p>}
          {notifications.length === 0 && <p className="muted">{t('notifications.empty')}</p>}
          {notifications.map((n) => (
            <button
              key={n.id}
              className={`notif-item${n.readAt ? '' : ' unread'}`}
              onClick={() => { if (!n.readAt) void run(() => onMarkRead(n)); }}
            >
              <strong>{n.title}</strong>
              {n.body ? <span className="muted" style={{ display: 'block' }}>{n.body}</span> : null}
              <span className="muted" style={{ fontSize: 12 }}>{fmt(n.createdAt)}</span>
            </button>
          ))}
        </div>
      )}
    </span>
  );
}
