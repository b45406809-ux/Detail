import AsyncStorage from '@react-native-async-storage/async-storage';
import * as Notifications from 'expo-notifications';
import { supabase } from './supabase';
import { getExpoPushToken } from './notifications';

const PUSH_DISABLED_KEY = 'detail.push-disabled';
const PUSH_TOKEN_STORAGE_KEY = 'detail.push-token';

export async function registerCurrentPushDevice(explicit = false): Promise<boolean> {
  if (!explicit && await AsyncStorage.getItem(PUSH_DISABLED_KEY) === 'true') return false;
  const permission = await Notifications.getPermissionsAsync();
  if (!permission.granted) return false;
  const token = await getExpoPushToken();
  if (!token) return false;
  const { error } = await supabase.functions.invoke('marketplace-api', {
    body: { name: 'registerPushDevice', data: { token } },
  });
  if (error) throw error;
  await AsyncStorage.setItem(PUSH_TOKEN_STORAGE_KEY, token);
  if (explicit) await AsyncStorage.removeItem(PUSH_DISABLED_KEY);
  return true;
}

export async function hasCurrentPushDevice(): Promise<boolean> {
  const permission = await Notifications.getPermissionsAsync();
  return permission.granted && await AsyncStorage.getItem(PUSH_DISABLED_KEY) !== 'true'
    && !!(await AsyncStorage.getItem(PUSH_TOKEN_STORAGE_KEY));
}

export async function unregisterCurrentPushDevice(explicit = false): Promise<void> {
  const token = await AsyncStorage.getItem(PUSH_TOKEN_STORAGE_KEY) ?? await getExpoPushToken();
  if (!token) {
    if (explicit) await AsyncStorage.setItem(PUSH_DISABLED_KEY, 'true');
    return;
  }
  const { error } = await supabase.functions.invoke('marketplace-api', {
    body: { name: 'unregisterPushDevice', data: { token } },
  });
  if (error) throw error;
  await AsyncStorage.removeItem(PUSH_TOKEN_STORAGE_KEY);
  if (explicit) await AsyncStorage.setItem(PUSH_DISABLED_KEY, 'true');
}
