import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { I18nManager, Platform, useColorScheme } from 'react-native';
import * as SecureStore from 'expo-secure-store';
import Constants from 'expo-constants';
import { ApiClient, normalizeApiUrl, type KVStorage } from './api-core';
import { t as translate, type Lang, type TKey } from './i18n';
import { dark, light, type Palette, type ThemePref } from './theme';
import type { User, Workspace } from './types';

// Secure storage on device; web (expo export preview) falls back to memory
// because expo-secure-store has no web implementation.
const memory = new Map<string, string>();
export const storage: KVStorage = Platform.OS === 'web'
  ? {
      get: async (k) => memory.get(k) ?? null,
      set: async (k, v) => { memory.set(k, v); },
      remove: async (k) => { memory.delete(k); },
    }
  : {
      get: (k) => SecureStore.getItemAsync(k),
      set: (k, v) => SecureStore.setItemAsync(k, v),
      remove: (k) => SecureStore.deleteItemAsync(k),
    };

const SETTINGS_KEY = 'devpilot.settings';
interface Settings { apiUrl: string; lang: Lang; theme: ThemePref; workspaceId: string | null; biometric: boolean }
const defaultApiUrl = (): string => {
  // EAS build profiles inject EXPO_PUBLIC_API_URL (inlined by Metro at
  // bundle time) so preview/production builds point at staging/prod without
  // editing app.json; it wins over extra.apiUrl. Preview/production
  // profiles deliberately set no value in eas.json — the owner must supply
  // the real HTTPS API URL (eas env / profile env) before building, and a
  // build without it falls back to the localhost dev default below, which
  // must never ship. Note: a previously persisted Settings API URL still
  // overrides this default on existing installs.
  const fromEnv = process.env.EXPO_PUBLIC_API_URL;
  const extra = (Constants.expoConfig?.extra as { apiUrl?: string } | undefined)?.apiUrl;
  // Android emulator reaches the host via 10.0.2.2; a physical device needs
  // the LAN address — both are editable in Settings.
  const base = fromEnv ?? extra ?? 'http://localhost:4000/api/v1';
  return Platform.OS === 'android' ? base.replace('localhost', '10.0.2.2') : base;
};
const defaults: Settings = { apiUrl: defaultApiUrl(), lang: 'ar', theme: 'dark', workspaceId: null, biometric: false };

interface AppState {
  ready: boolean;
  user: User | null;
  workspaces: Workspace[];
  workspace: Workspace | null;
  settings: Settings;
  colors: Palette;
  lang: Lang;
  api: ApiClient;
  t: (key: TKey) => string;
  updateSettings: (patch: Partial<Settings>) => Promise<void>;
  setWorkspace: (id: string) => Promise<void>;
  refreshWorkspaces: () => Promise<Workspace[]>;
  signIn: (email: string, password: string) => Promise<void>;
  signUp: (name: string, email: string, password: string) => Promise<void>;
  signOut: () => Promise<void>;
}
const Ctx = createContext<AppState | null>(null);
export const useApp = (): AppState => {
  const ctx = useContext(Ctx);
  if (!ctx) throw new Error('useApp outside provider');
  return ctx;
};

export function AppProvider({ children }: { children: React.ReactNode }) {
  const scheme = useColorScheme();
  const [ready, setReady] = useState(false);
  const [user, setUser] = useState<User | null>(null);
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const [settings, setSettings] = useState<Settings>(defaults);
  const settingsRef = useRef(settings);
  settingsRef.current = settings;

  const api = useMemo(() => new ApiClient(() => settingsRef.current.apiUrl, storage), []);

  const persist = useCallback(async (next: Settings) => {
    setSettings(next);
    settingsRef.current = next;
    await storage.set(SETTINGS_KEY, JSON.stringify(next)).catch(() => undefined);
  }, []);
  const updateSettings = useCallback(async (patch: Partial<Settings>) => {
    const next = { ...settingsRef.current, ...patch };
    if (patch.apiUrl) next.apiUrl = normalizeApiUrl(patch.apiUrl);
    await persist(next);
  }, [persist]);

  const refreshWorkspaces = useCallback(async (): Promise<Workspace[]> => {
    const { data } = await api.get<{ workspaces: Array<{ workspace: Workspace; role: string } | Workspace> }>('/workspaces', true);
    const list = (data.workspaces ?? []).map((w) => ('workspace' in w ? w.workspace : w));
    setWorkspaces(list);
    const current = settingsRef.current.workspaceId;
    if (!current || !list.some((w) => w.id === current)) {
      if (list[0]) await persist({ ...settingsRef.current, workspaceId: list[0].id });
    }
    return list;
  }, [api, persist]);

  useEffect(() => {
    (async () => {
      try {
        const raw = await storage.get(SETTINGS_KEY);
        if (raw) {
          const parsed = { ...defaults, ...(JSON.parse(raw) as Partial<Settings>) };
          setSettings(parsed);
          settingsRef.current = parsed;
        }
        I18nManager.allowRTL(true);
        const session = await api.session();
        if (session) {
          setUser(session.user);
          await refreshWorkspaces().catch(() => undefined);
        }
      } finally {
        setReady(true);
      }
    })();
  }, [api, refreshWorkspaces]);

  const afterAuth = useCallback(async (u: User) => {
    setUser(u);
    await refreshWorkspaces().catch(() => undefined);
  }, [refreshWorkspaces]);

  const value: AppState = {
    ready,
    user,
    workspaces,
    workspace: workspaces.find((w) => w.id === settings.workspaceId) ?? workspaces[0] ?? null,
    settings,
    colors: settings.theme === 'system' ? (scheme === 'light' ? light : dark) : settings.theme === 'light' ? light : dark,
    lang: settings.lang,
    api,
    t: (key) => translate(settings.lang, key),
    updateSettings,
    setWorkspace: async (id) => persist({ ...settingsRef.current, workspaceId: id }),
    refreshWorkspaces,
    signIn: async (email, password) => afterAuth((await api.login(email.trim(), password)).user),
    signUp: async (name, email, password) => afterAuth((await api.register(name.trim(), email.trim(), password)).user),
    signOut: async () => { await api.logout(); setUser(null); setWorkspaces([]); },
  };
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}
