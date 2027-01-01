import React, { useEffect, useState } from 'react';
import { AppState as RNAppState, Text, View } from 'react-native';
import { Stack, useRouter, useSegments } from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import * as LocalAuthentication from 'expo-local-authentication';
import { AppProvider, useApp } from '../lib/store';
import { Btn, H1, Loading, Muted } from '../components/ui';

// Deep links: devpilot://board, devpilot://chat, devpilot://notifications …
// map to Expo Router routes via the scheme in app.json.
function Gate() {
  const { ready, user, colors, settings, t } = useApp();
  const segments = useSegments();
  const router = useRouter();
  const [locked, setLocked] = useState(false);

  useEffect(() => {
    if (!ready) return;
    const inAuth = segments[0] === 'login' || segments[0] === 'register';
    if (!user && !inAuth) router.replace('/login');
    if (user && inAuth) router.replace('/(tabs)');
  }, [ready, user, segments, router]);

  // Optional biometric lock: re-lock when the app returns to foreground.
  useEffect(() => {
    if (!settings.biometric || !user) return;
    setLocked(true);
    const sub = RNAppState.addEventListener('change', (s) => { if (s === 'active') setLocked(true); });
    return () => sub.remove();
  }, [settings.biometric, user]);

  const unlock = async () => {
    const res = await LocalAuthentication.authenticateAsync({
      promptMessage: t('biometricPrompt'),
      fallbackLabel: t('unlock'),
    }).catch(() => ({ success: false }));
    if (res.success) setLocked(false);
  };

  if (!ready) {
    return (
      <View style={{ flex: 1, backgroundColor: colors.bg, justifyContent: 'center' }}>
        <Loading />
      </View>
    );
  }
  if (locked && user) {
    return (
      <View style={{ flex: 1, backgroundColor: colors.bg, justifyContent: 'center', padding: 24, gap: 16 }}>
        <H1>{t('appName')}</H1>
        <Muted>{t('biometricPrompt')}</Muted>
        <Btn title={t('unlock')} onPress={() => void unlock()} />
      </View>
    );
  }
  return (
    <>
      <StatusBar style={colors.bg === '#0B0F19' ? 'light' : 'dark'} />
      <Stack screenOptions={{ headerShown: false, contentStyle: { backgroundColor: colors.bg } }}>
        <Stack.Screen name="(tabs)" />
        <Stack.Screen name="login" />
        <Stack.Screen name="register" />
        <Stack.Screen name="notifications" options={{ headerShown: true, title: t('notifications'), headerStyle: { backgroundColor: colors.surface }, headerTintColor: colors.text }} />
        <Stack.Screen name="ai" options={{ headerShown: true, title: t('aiAssistant'), headerStyle: { backgroundColor: colors.surface }, headerTintColor: colors.text }} />
        <Stack.Screen name="repositories" options={{ headerShown: true, title: t('repositories'), headerStyle: { backgroundColor: colors.surface }, headerTintColor: colors.text }} />
        <Stack.Screen name="security" options={{ headerShown: true, title: t('security'), headerStyle: { backgroundColor: colors.surface }, headerTintColor: colors.text }} />
        <Stack.Screen name="monitors" options={{ headerShown: true, title: t('monitors'), headerStyle: { backgroundColor: colors.surface }, headerTintColor: colors.text }} />
        <Stack.Screen name="settings" options={{ headerShown: true, title: t('settings'), headerStyle: { backgroundColor: colors.surface }, headerTintColor: colors.text }} />
      </Stack>
      <Text style={{ display: 'none' }}>{t('tagline')}</Text>
    </>
  );
}

export default function RootLayout() {
  return (
    <AppProvider>
      <Gate />
    </AppProvider>
  );
}
