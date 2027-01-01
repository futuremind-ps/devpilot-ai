import React, { useState } from 'react';
import { Pressable, Text, View } from 'react-native';
import { Link } from 'expo-router';
import { useApp } from '../lib/store';
import { Btn, ErrorBox, Field, H1, Muted, Screen, errorText } from '../components/ui';

export default function Login() {
  const { signIn, t, colors } = useApp();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submit = async () => {
    setBusy(true); setError(null);
    try { await signIn(email, password); }
    catch (err) { setError(errorText(err, t('offline'))); }
    finally { setBusy(false); }
  };
  return (
    <Screen>
      <View style={{ marginTop: 48, gap: 6 }}>
        <H1>{t('appName')}</H1>
        <Muted>{t('tagline')}</Muted>
      </View>
      <Field label={t('email')} value={email} onChangeText={setEmail} autoCapitalize="none"
        keyboardType="email-address" autoComplete="email" placeholder="you@company.ps" />
      <Field label={t('password')} value={password} onChangeText={setPassword} secureTextEntry autoComplete="password" />
      {error ? <ErrorBox message={error} /> : null}
      <Btn title={t('login')} onPress={() => void submit()} disabled={busy || !email || !password} />
      <Link href="/register" asChild>
        <Pressable><Text style={{ color: colors.lavender, textAlign: 'center' }}>{t('noAccount')}</Text></Pressable>
      </Link>
    </Screen>
  );
}
