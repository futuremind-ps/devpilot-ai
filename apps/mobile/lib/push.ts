import { Platform } from 'react-native';
import * as Notifications from 'expo-notifications';
import Constants from 'expo-constants';
import type { ApiClient } from './api-core';

/**
 * Register this device for push: ask permission, get the Expo push token,
 * and store it server-side (POST /devices). Actually SENDING pushes is not
 * implemented server-side yet — it needs an EAS project, APNs/FCM
 * certificates and a sender service. This only registers the device.
 */
export async function registerPushDevice(api: ApiClient): Promise<'registered' | 'denied' | 'unsupported'> {
  if (Platform.OS === 'web') return 'unsupported';
  const current = await Notifications.getPermissionsAsync();
  const status = current.granted ? current.status : (await Notifications.requestPermissionsAsync()).status;
  if (status !== 'granted') return 'denied';
  if (Platform.OS === 'android') {
    await Notifications.setNotificationChannelAsync('default', {
      name: 'DevPilot AI',
      importance: Notifications.AndroidImportance.DEFAULT,
      lightColor: '#7025D9',
    });
  }
  const projectId = (Constants.expoConfig?.extra as { eas?: { projectId?: string } } | undefined)?.eas?.projectId;
  const token = (await Notifications.getExpoPushTokenAsync(projectId ? { projectId } : undefined)).data;
  await api.post('/devices', {
    token,
    platform: Platform.OS === 'ios' ? 'ios' : 'android',
    deviceName: Constants.deviceName ?? undefined,
  });
  return 'registered';
}
