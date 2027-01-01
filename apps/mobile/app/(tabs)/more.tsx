import React from 'react';
import { Text } from 'react-native';
import { useRouter } from 'expo-router';
import { useApp } from '../../lib/store';
import { Card, H1, Muted, Screen } from '../../components/ui';

export default function More() {
  const { t, user, workspace } = useApp();
  const router = useRouter();
  const items = [
    { label: t('notifications'), href: '/notifications' as const },
    { label: t('aiAssistant'), href: '/ai' as const },
    { label: t('repositories'), href: '/repositories' as const },
    { label: t('security'), href: '/security' as const },
    { label: t('monitors'), href: '/monitors' as const },
    { label: t('settings'), href: '/settings' as const },
  ];
  return (
    <Screen>
      <H1>{t('more')}</H1>
      <Muted>{user?.name} · {workspace?.name ?? t('noWorkspace')}</Muted>
      {items.map((item) => (
        <Card key={item.href} onPress={() => router.push(item.href)}>
          <Text style={{ fontSize: 16, fontWeight: '700' }}>{item.label}</Text>
        </Card>
      ))}
    </Screen>
  );
}
