// DevPilot identity tokens (DESIGN_SYSTEM.md): purple/navy, dark-first.
export interface Palette {
  bg: string; surface: string; surfaceAlt: string; text: string; muted: string;
  border: string; primary: string; violet: string; lavender: string; navy: string;
  success: string; warning: string; error: string; onPrimary: string;
}
export const dark: Palette = {
  bg: '#0B0F19', surface: '#111827', surfaceAlt: '#101B3D', text: '#FFFFFF', muted: '#9AA4BF',
  border: '#26304D', primary: '#7025D9', violet: '#852CF5', lavender: '#B98AFF', navy: '#101B3D',
  success: '#22C55E', warning: '#F59E0B', error: '#EF4444', onPrimary: '#FFFFFF',
};
export const light: Palette = {
  bg: '#F6F5FB', surface: '#FFFFFF', surfaceAlt: '#ECE7FA', text: '#101B3D', muted: '#5B6480',
  border: '#DCD6F2', primary: '#7025D9', violet: '#852CF5', lavender: '#7025D9', navy: '#101B3D',
  success: '#16A34A', warning: '#D97706', error: '#DC2626', onPrimary: '#FFFFFF',
};
export type ThemePref = 'dark' | 'light' | 'system';
