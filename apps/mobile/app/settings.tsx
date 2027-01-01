import React, { useCallback, useEffect, useState } from 'react';
import { Alert, I18nManager, Share, Switch, Text, View } from 'react-native';
import Constants from 'expo-constants';
import { useApp } from '../lib/store';
import { registerPushDevice } from '../lib/push';
import { ApiError } from '../lib/api-core';
import { Badge, Btn, Card, ErrorBox, Field, H2, Loading, Muted, Screen, errorText, styles } from '../components/ui';

// Phase 10 — sessions/devices + data export contracts (see
// docs/phase10-web-mobile.md): GET /auth/sessions, DELETE /auth/sessions/:id,
// POST /auth/sessions/revoke-others, GET /auth/me/export (JSON, shared via
// the system share sheet; no file-system dependency). 404/501/503 render an
// explicit not-available message, never a fake success.
interface SessionRow {
  id: string; current: boolean; device: string | null;
  createdAt: string | null; lastSeenAt: string | null;
}
const strOrNull = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);
function parseSessions(payload: unknown): SessionRow[] {
  const root = (payload ?? {}) as Record<string, unknown>;
  const list = (Array.isArray(payload) ? payload : root.sessions ?? []) as unknown[];
  if (!Array.isArray(list)) return [];
  return list.flatMap((entry) => {
    const row = (entry ?? {}) as Record<string, unknown>;
    const id = strOrNull(row.id) ?? strOrNull(row.sessionId);
    if (!id) return [];
    return [{
      id,
      current: row.current === true || row.isCurrent === true,
      device: strOrNull(row.device) ?? strOrNull(row.deviceName) ?? strOrNull(row.userAgent) ?? strOrNull(row.client),
      createdAt: strOrNull(row.createdAt),
      lastSeenAt: strOrNull(row.lastSeenAt) ?? strOrNull(row.lastUsedAt) ?? strOrNull(row.lastActiveAt),
    }];
  });
}
const isUnavailable = (err: unknown): boolean =>
  err instanceof ApiError && (err.status === 404 || err.status === 501 || err.status === 503);

export default function Settings() {
  const { user, workspace, workspaces, setWorkspace, settings, updateSettings, signOut, api, t, colors } = useApp();
  const [apiUrl, setApiUrl] = useState(settings.apiUrl);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [deletePassword, setDeletePassword] = useState('');
  const [deleteMfa, setDeleteMfa] = useState('');
  const [sessions, setSessions] = useState<SessionRow[]>([]);
  const [sessionsState, setSessionsState] = useState<'loading' | 'ready' | 'unavailable' | 'error'>('loading');
  const [sessionsError, setSessionsError] = useState<string | null>(null);
  const [exporting, setExporting] = useState(false);

  const loadSessions = useCallback(async () => {
    setSessionsState('loading');
    setSessionsError(null);
    try {
      const { data } = await api.get<unknown>('/auth/sessions');
      setSessions(parseSessions(data));
      setSessionsState('ready');
    } catch (err) {
      if (isUnavailable(err)) setSessionsState('unavailable');
      else {
        setSessionsError(errorText(err, t('offline')));
        setSessionsState('error');
      }
    }
  }, [api, t]);

  useEffect(() => { void loadSessions(); }, [loadSessions]);

  const confirm = (message: string, action: () => void) => {
    Alert.alert(t('sessions'), message, [
      { text: t('cancel'), style: 'cancel' },
      { text: t('revokeSession'), style: 'destructive', onPress: action },
    ]);
  };

  const revokeSession = (session: SessionRow) => {
    confirm(session.current ? t('revokeCurrentConfirm') : t('revokeConfirm'), () => {
      void (async () => {
        setBusy(true); setNotice(null);
        try {
          await api.del(`/auth/sessions/${encodeURIComponent(session.id)}`);
          if (session.current) { await signOut(); return; }
          setNotice(t('sessionRevoked'));
          await loadSessions();
        } catch (err) { setNotice(errorText(err, t('offline'))); }
        finally { setBusy(false); }
      })();
    });
  };

  const revokeOthers = () => {
    confirm(t('revokeOthersConfirm'), () => {
      void (async () => {
        setBusy(true); setNotice(null);
        try {
          await api.post('/auth/sessions/revoke-others', {});
          setNotice(t('sessionsRevokedOthers'));
          await loadSessions();
        } catch (err) { setNotice(errorText(err, t('offline'))); }
        finally { setBusy(false); }
      })();
    });
  };

  const exportData = async () => {
    setExporting(true); setNotice(null);
    try {
      const { data } = await api.get<unknown>('/auth/me/export');
      await Share.share({
        title: 'devpilot-data-export.json',
        message: JSON.stringify(data, null, 2),
      });
    } catch (err) {
      setNotice(isUnavailable(err) ? t('exportUnavailable')
        : `${t('exportFailed')}: ${errorText(err, t('offline'))}`);
    } finally { setExporting(false); }
  };

  const setLang = async (lang: 'ar' | 'en') => {
    await updateSettings({ lang });
    // Full RTL flip needs an app reload on native; layout direction is also
    // applied per-screen so the change is visible immediately.
    I18nManager.forceRTL(lang === 'ar');
  };
  const enablePush = async () => {
    setBusy(true); setNotice(null);
    try {
      const res = await registerPushDevice(api);
      setNotice(res === 'registered' ? t('pushRegistered') : res === 'denied' ? t('pushDenied') : t('error'));
    } catch (err) { setNotice(errorText(err, t('offline'))); }
    finally { setBusy(false); }
  };

  const deleteAccount = async () => {
    setBusy(true); setNotice(null);
    try {
      await api.request('/auth/me', {
        method: 'DELETE',
        body: JSON.stringify({
          password: deletePassword,
          ...(deleteMfa.trim() ? { mfaCode: deleteMfa.trim() } : {}),
        }),
      });
      // Account is gone server-side (sessions/devices revoked); clear the
      // local session and return to the signed-out state.
      await signOut();
    } catch (err) { setNotice(errorText(err, t('offline'))); }
    finally { setBusy(false); }
  };

  return (
    <Screen>
      <Card>
        <Text style={{ color: colors.text, fontWeight: '800', fontSize: 17 }}>{user?.name}</Text>
        <Muted>{user?.email}</Muted>
        <Muted>{t('version')} {Constants.expoConfig?.version ?? '0.1.0'}</Muted>
      </Card>

      <H2>{t('workspace')}</H2>
      <View style={styles.row}>
        {workspaces.map((w) => (
          <Btn key={w.id} title={w.name} tone={w.id === workspace?.id ? 'primary' : 'ghost'}
            onPress={() => void setWorkspace(w.id)} />
        ))}
      </View>

      <H2>{t('language')}</H2>
      <View style={styles.row}>
        <Btn title="العربية" tone={settings.lang === 'ar' ? 'primary' : 'ghost'} onPress={() => void setLang('ar')} />
        <Btn title="English" tone={settings.lang === 'en' ? 'primary' : 'ghost'} onPress={() => void setLang('en')} />
      </View>

      <H2>{t('theme')}</H2>
      <View style={styles.row}>
        {(['dark', 'light', 'system'] as const).map((th) => (
          <Btn key={th} title={t(th)} tone={settings.theme === th ? 'primary' : 'ghost'}
            onPress={() => void updateSettings({ theme: th })} />
        ))}
      </View>

      <H2>{t('apiUrl')}</H2>
      <Field label={t('apiUrl')} value={apiUrl} onChangeText={setApiUrl} autoCapitalize="none"
        keyboardType="url" placeholder="http://192.168.1.10:4000/api/v1" />
      <Btn title={t('save')} tone="ghost" onPress={() => void updateSettings({ apiUrl })} />

      <H2>{t('pushNotifications')}</H2>
      <Muted>{t('pushNote')}</Muted>
      <Btn title={t('enablePush')} tone="ghost" onPress={() => void enablePush()} disabled={busy} />

      <View style={[styles.row, { justifyContent: 'space-between' }]}>
        <Text style={{ color: colors.text, fontWeight: '700' }}>{t('biometricLock')}</Text>
        <Switch value={settings.biometric} onValueChange={(v) => void updateSettings({ biometric: v })}
          trackColor={{ true: colors.primary }} />
      </View>

      <H2>{t('sessions')}</H2>
      <Muted>{t('sessionsHint')}</Muted>
      {sessionsState === 'loading' ? <Loading /> : null}
      {sessionsState === 'unavailable' ? <Muted>{t('sessionsUnavailable')}</Muted> : null}
      {sessionsState === 'error' ? (
        <ErrorBox message={sessionsError ?? t('error')} onRetry={() => void loadSessions()} />
      ) : null}
      {sessionsState === 'ready' && sessions.length === 0 ? <Muted>{t('sessionsEmpty')}</Muted> : null}
      {sessionsState === 'ready' ? sessions.map((session) => (
        <Card key={session.id}>
          <View style={styles.row}>
            <Text style={{ color: colors.text, fontWeight: '700' }}>
              {session.device ?? t('sessionUnknownDevice')}
            </Text>
            {session.current ? <Badge text={t('sessionCurrent')} /> : null}
          </View>
          {session.createdAt ? (
            <Muted>{t('sessionStarted')}: {new Date(session.createdAt).toLocaleString()}</Muted>
          ) : null}
          {session.lastSeenAt ? (
            <Muted>{t('sessionLastActive')}: {new Date(session.lastSeenAt).toLocaleString()}</Muted>
          ) : null}
          <Btn title={t('revokeSession')} tone="danger" disabled={busy}
            onPress={() => revokeSession(session)} />
        </Card>
      )) : null}
      {sessionsState === 'ready' && sessions.some((x) => !x.current) ? (
        <Btn title={t('revokeOthers')} tone="ghost" disabled={busy} onPress={revokeOthers} />
      ) : null}
      <Btn title={t('refresh')} tone="ghost" disabled={busy} onPress={() => void loadSessions()} />

      <H2>{t('exportData')}</H2>
      <Muted>{t('exportHint')}</Muted>
      <Btn title={exporting ? t('exporting') : t('exportBtn')} tone="ghost"
        disabled={busy || exporting} onPress={() => void exportData()} />

      <H2>{t('deleteAccount')}</H2>
      {!deleteOpen ? (
        <Btn title={t('deleteAccount')} tone="danger" onPress={() => setDeleteOpen(true)} />
      ) : (
        <>
          <Muted>{t('deleteAccountWarning')}</Muted>
          <Field label={t('deleteAccountPassword')} value={deletePassword}
            onChangeText={setDeletePassword} secureTextEntry autoCapitalize="none" />
          <Field label={t('deleteAccountMfa')} value={deleteMfa}
            onChangeText={setDeleteMfa} keyboardType="number-pad" autoCapitalize="none" />
          <Btn title={t('deleteAccountConfirm')} tone="danger"
            disabled={busy || !deletePassword} onPress={() => void deleteAccount()} />
          <Btn title={t('cancel')} tone="ghost" disabled={busy}
            onPress={() => { setDeleteOpen(false); setDeletePassword(''); setDeleteMfa(''); }} />
        </>
      )}

      {notice ? <ErrorBox message={notice} /> : null}
      <Btn title={t('logout')} tone="danger" onPress={() => void signOut()} />
    </Screen>
  );
}
