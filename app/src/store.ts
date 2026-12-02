import { create } from 'zustand';
import AsyncStorage from '@react-native-async-storage/async-storage';
import * as SecureStore from 'expo-secure-store';

const SERVER_KEY = 'hermes-server-url';
const TOKEN_KEY = 'hermes-api-token';

interface AppState {
  offline: boolean;
  serverUrl: string;
  apiToken: string;
  serverReady: boolean; // hydrated from storage yet?
  setConnection: (url: string, token: string) => Promise<void>;
  setServerUrl: (url: string) => Promise<void>;
  setApiToken: (token: string) => Promise<void>;
  loadServerUrl: () => Promise<void>;
}

function normalizeUrl(url: string): string {
  let u = url.trim().replace(/\/+$/, '');
  // Bare public hostnames should never silently downgrade credentials to HTTP.
  // Local development can still opt into HTTP by entering it explicitly.
  if (u && !/^https?:\/\//i.test(u)) u = `https://${u}`;
  return u;
}

export const useAppStore = create<AppState>((set, get) => ({
  offline: false,
  serverUrl: '',
  apiToken: '',
  serverReady: false,

  setConnection: async (url, token) => {
    const serverUrl = normalizeUrl(url); const apiToken = token.trim();
    await SecureStore.setItemAsync('hermes-connection-v2', JSON.stringify({ serverUrl, apiToken }));
    set({ serverUrl, apiToken });
  },
  setServerUrl: async (url) => get().setConnection(url, get().apiToken),
  setApiToken: async (token) => get().setConnection(get().serverUrl, token),

  loadServerUrl: async () => {
    try {
      const combined = await SecureStore.getItemAsync('hermes-connection-v2');
      if (combined) { const value = JSON.parse(combined); set({ serverUrl: value.serverUrl, apiToken: value.apiToken, serverReady: true }); return; }
      const [savedUrl, savedToken] = await Promise.all([
        AsyncStorage.getItem(SERVER_KEY),
        SecureStore.getItemAsync(TOKEN_KEY),
      ]);
      set({ serverUrl: savedUrl || '', apiToken: savedToken || '', serverReady: true });
    } catch {
      set({ serverReady: true });
    }
  },
}));
