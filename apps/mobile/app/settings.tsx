import React, { useState } from 'react';
import { I18nManager, Switch, Text, View } from 'react-native';
import Constants from 'expo-constants';
import { useApp } from '../lib/store';
import { registerPushDevice } from '../lib/push';
import { Btn, Card, ErrorBox, Field, H2, Muted, Screen, errorText, styles } from '../components/ui';

export default function Settings() {
  const { user, workspace, workspaces, setWorkspace, settings, updateSettings, signOut, api, t, colors } = useApp();
  const [apiUrl, setApiUrl] = useState(settings.apiUrl);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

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

      {notice ? <ErrorBox message={notice} /> : null}
      <Btn title={t('logout')} tone="danger" onPress={() => void signOut()} />
    </Screen>
  );
}
