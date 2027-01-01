import React from 'react';
import { Text } from 'react-native';
import { Tabs } from 'expo-router';
import { useApp } from '../../lib/store';

// Text glyphs instead of an icon font dependency; labels carry the meaning.
const icon = (glyph: string) => function TabIcon({ color }: { color: unknown }) {
  return <Text style={{ color: color as string, fontSize: 18 }}>{glyph}</Text>;
};
export default function TabsLayout() {
  const { colors, t } = useApp();
  return (
    <Tabs screenOptions={{
      headerShown: false,
      tabBarStyle: { backgroundColor: colors.surface, borderTopColor: colors.border },
      tabBarActiveTintColor: colors.violet,
      tabBarInactiveTintColor: colors.muted,
    }}>
      <Tabs.Screen name="index" options={{ title: t('dashboard'), tabBarIcon: icon('▦') }} />
      <Tabs.Screen name="projects" options={{ title: t('projects'), tabBarIcon: icon('▤') }} />
      <Tabs.Screen name="board" options={{ title: t('board'), tabBarIcon: icon('▥') }} />
      <Tabs.Screen name="chat" options={{ title: t('chat'), tabBarIcon: icon('✉') }} />
      <Tabs.Screen name="more" options={{ title: t('more'), tabBarIcon: icon('☰') }} />
    </Tabs>
  );
}
