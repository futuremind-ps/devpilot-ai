import React from 'react';
import { ActivityIndicator, Pressable, RefreshControl, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { useApp } from '../lib/store';
import { isRtl } from '../lib/i18n';
import { ApiError, OfflineError } from '../lib/api-core';

export const errorText = (err: unknown, offlineMsg: string): string =>
  err instanceof OfflineError ? offlineMsg
    : err instanceof ApiError ? err.message
      : err instanceof Error ? err.message : String(err);

export function Screen({ children, refreshing, onRefresh }: {
  children: React.ReactNode; refreshing?: boolean; onRefresh?: () => void;
}) {
  const { colors, lang } = useApp();
  return (
    <ScrollView
      style={{ flex: 1, backgroundColor: colors.bg }}
      contentContainerStyle={[styles.pad, { direction: isRtl(lang) ? 'rtl' : 'ltr' }]}
      refreshControl={onRefresh ? <RefreshControl refreshing={!!refreshing} onRefresh={onRefresh} tintColor={colors.lavender} /> : undefined}
    >
      {children}
    </ScrollView>
  );
}
export function H1({ children }: { children: React.ReactNode }) {
  const { colors } = useApp();
  return <Text style={[styles.h1, { color: colors.text }]}>{children}</Text>;
}
export function H2({ children }: { children: React.ReactNode }) {
  const { colors } = useApp();
  return <Text style={[styles.h2, { color: colors.text }]}>{children}</Text>;
}
export function Muted({ children }: { children: React.ReactNode }) {
  const { colors } = useApp();
  return <Text style={{ color: colors.muted, fontSize: 13 }}>{children}</Text>;
}
export function Card({ children, onPress }: { children: React.ReactNode; onPress?: () => void }) {
  const { colors } = useApp();
  const style = [styles.card, { backgroundColor: colors.surface, borderColor: colors.border }];
  return onPress
    ? <Pressable onPress={onPress} style={style}>{children}</Pressable>
    : <View style={style}>{children}</View>;
}
export function Btn({ title, onPress, disabled, tone }: {
  title: string; onPress: () => void; disabled?: boolean; tone?: 'primary' | 'ghost' | 'danger';
}) {
  const { colors } = useApp();
  const bg = tone === 'ghost' ? colors.surfaceAlt : tone === 'danger' ? colors.error : colors.primary;
  return (
    <Pressable onPress={onPress} disabled={disabled}
      style={[styles.btn, { backgroundColor: bg, opacity: disabled ? 0.5 : 1 }]}>
      <Text style={{ color: tone === 'ghost' ? colors.text : colors.onPrimary, fontWeight: '700' }}>{title}</Text>
    </Pressable>
  );
}
export function Field({ label, ...props }: { label: string } & React.ComponentProps<typeof TextInput>) {
  const { colors, lang } = useApp();
  return (
    <View style={{ gap: 6 }}>
      <Text style={{ color: colors.muted, fontSize: 13, fontWeight: '600' }}>{label}</Text>
      <TextInput
        placeholderTextColor={colors.muted}
        style={[styles.input, {
          backgroundColor: colors.surface, borderColor: colors.border, color: colors.text,
          textAlign: isRtl(lang) ? 'right' : 'left',
        }]}
        {...props}
      />
    </View>
  );
}
export function Badge({ text, color }: { text: string; color?: string }) {
  const { colors } = useApp();
  return (
    <View style={[styles.badge, { backgroundColor: colors.surfaceAlt, borderColor: color ?? colors.border }]}>
      <Text style={{ color: color ?? colors.lavender, fontSize: 11, fontWeight: '700' }}>{text}</Text>
    </View>
  );
}
export function Loading() {
  const { colors, t } = useApp();
  return (
    <View style={{ padding: 32, alignItems: 'center', gap: 10 }}>
      <ActivityIndicator color={colors.violet} />
      <Muted>{t('loading')}</Muted>
    </View>
  );
}
export function ErrorBox({ message, onRetry }: { message: string; onRetry?: () => void }) {
  const { colors, t } = useApp();
  return (
    <Card>
      <Text style={{ color: colors.error, fontWeight: '700' }}>{t('error')}</Text>
      <Muted>{message}</Muted>
      {onRetry ? <Btn title={t('retry')} tone="ghost" onPress={onRetry} /> : null}
    </Card>
  );
}
export function Stat({ label, value, color }: { label: string; value: string | number; color?: string }) {
  const { colors } = useApp();
  return (
    <View style={[styles.stat, { backgroundColor: colors.surface, borderColor: colors.border }]}>
      <Text style={{ color: color ?? colors.text, fontSize: 24, fontWeight: '800' }}>{value}</Text>
      <Text style={{ color: colors.muted, fontSize: 12 }}>{label}</Text>
    </View>
  );
}
export const styles = StyleSheet.create({
  pad: { padding: 16, gap: 14, paddingBottom: 40 },
  h1: { fontSize: 26, fontWeight: '800' },
  h2: { fontSize: 18, fontWeight: '700', marginTop: 8 },
  card: { borderWidth: 1, borderRadius: 16, padding: 14, gap: 8 },
  btn: { borderRadius: 12, paddingVertical: 12, paddingHorizontal: 16, alignItems: 'center' },
  input: { borderWidth: 1, borderRadius: 12, paddingHorizontal: 12, paddingVertical: 11, fontSize: 15 },
  badge: { borderWidth: 1, borderRadius: 999, paddingHorizontal: 8, paddingVertical: 3, alignSelf: 'flex-start' },
  stat: { flex: 1, minWidth: '30%', borderWidth: 1, borderRadius: 16, padding: 14, gap: 2 },
  row: { flexDirection: 'row', gap: 10, flexWrap: 'wrap', alignItems: 'center' },
});
