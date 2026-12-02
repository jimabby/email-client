import { mailboxActions } from './src/mailboxActions';
import { flushLocalSends } from './src/offline';
import DraftsScreen from './src/screens/DraftsScreen';
import { useEffect, useMemo, useRef, useState } from 'react';
import { View, ActivityIndicator, TouchableOpacity, Text, AppState } from 'react-native';
import { StatusBar } from 'expo-status-bar';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import * as Notifications from 'expo-notifications';
import {
  NavigationContainer, DarkTheme, DefaultTheme, type NavigationContainerRef,
} from '@react-navigation/native';
import { createNativeStackNavigator } from '@react-navigation/native-stack';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import { useAppStore } from './src/store';
import { ThemeProvider, useTheme } from './src/ThemeContext';
import { api } from './src/api';
import { registerForPush, targetFromNotification, type PushTarget } from './src/push';
import type { RootStackParamList } from './src/navigation';
import { useLanguageStore, useTr } from './src/i18n';

import SettingsScreen from './src/screens/SettingsScreen';
import AccountsScreen from './src/screens/AccountsScreen';
import FoldersScreen from './src/screens/FoldersScreen';
import InboxScreen from './src/screens/InboxScreen';
import ViewerScreen from './src/screens/ViewerScreen';
import ComposeScreen from './src/screens/ComposeScreen';
import OutboxScreen from './src/screens/OutboxScreen';
import AddAccountScreen from './src/screens/AddAccountScreen';
import RulesScreen from './src/screens/RulesScreen';
import FollowupsScreen from './src/screens/FollowupsScreen';
import ScreenerScreen from './src/screens/ScreenerScreen';
import DigestScreen from './src/screens/DigestScreen';
import { resumeBackgroundDeliveryIfNeeded } from './src/backgroundOutbox';
import { useAppLock } from './src/appLock';
import { LockScreen } from './src/components/LockScreen';

const Stack = createNativeStackNavigator<RootStackParamList>();

function Root() {
  const { serverReady, serverUrl, apiToken, offline, loadServerUrl } = useAppStore();
  const { t, ui, mode } = useTheme();
  const tr = useTr();
  useEffect(() => {
    if (!serverReady || !serverUrl) return;
    const actionsTimer = setInterval(() => { mailboxActions.flush().catch(() => {}); }, 2000);
    const flush = () => { mailboxActions.flush().catch(() => {}); flushLocalSends(api.send).catch(() => {}); };
    flush(); const timer = setInterval(flush, 30000);
    // Anything still waiting keeps the OS background retry scheduled.
    resumeBackgroundDeliveryIfNeeded();
    const listener = AppState.addEventListener('change', state => { if (state === 'active') flush(); });
    return () => { clearInterval(actionsTimer); clearInterval(timer); listener.remove(); };
  }, [serverReady, serverUrl, apiToken]);
  // App lock: load the setting, and track leaving and returning.
  const lockEnabled = useAppLock(s => s.enabled);
  const lockLoaded = useAppLock(s => s.loaded);
  const locked = useAppLock(s => s.locked);
  const [appState, setAppState] = useState(AppState.currentState);
  useEffect(() => {
    useAppLock.getState().load().catch(() => {});
    const sub = AppState.addEventListener('change', state => {
      setAppState(state);
      if (state === 'background') useAppLock.getState().wentAway();
      else if (state === 'active') useAppLock.getState().cameBack();
    });
    return () => sub.remove();
  }, []);
  // Until the setting has loaded, cover the screen rather than flash mail.
  const lockCover = !lockLoaded ? 'cover' : !lockEnabled ? null : locked ? 'locked' : appState !== 'active' ? 'cover' : null;

  const navigationRef = useRef<NavigationContainerRef<RootStackParamList>>(null);
  // A notification can arrive before the navigator is mounted (a cold start
  // from a tapped banner), so the target is held until navigation is ready.
  const pendingTarget = useRef<PushTarget | null>(null);

  useEffect(() => {
    loadServerUrl();
    useLanguageStore.getState().load();
  }, [loadServerUrl]);

  // Register for push once the server address and token are known — the
  // registration call itself is authenticated.
  useEffect(() => {
    if (!serverUrl) return;
    registerForPush().catch(() => { /* push is an enhancement, never fatal */ });
  }, [serverUrl]);

  /**
   * Open the message a notification refers to.
   *
   * The payload names the account, folder and message id. The summary itself is
   * not in the payload (it would not survive a push size limit, and it would be
   * stale by the time it was tapped), so the folder is fetched and the message
   * located in it. Failing that, the account's inbox is still the right place
   * to land.
   */
  const openTarget = async (target: PushTarget) => {
    const nav = navigationRef.current;
    if (!nav?.isReady()) { pendingTarget.current = target; return; }

    // A follow-up reminder is about a sent message, not one in a folder.
    if (target.reason === 'followup') { nav.navigate('Followups'); return; }
    // The daily digest notification is about the digest as a whole.
    if (target.reason === 'digest') { nav.navigate('Digest'); return; }

    try {
      const accounts = await api.listAccounts();
      const account = accounts.find(a => a.id === target.accountId);
      if (!account) return;

      const folder = target.folder || 'INBOX';
      nav.navigate('Inbox', { account, folder });

      if (!target.emailId) return;
      const { emails } = await api.listEmails(account.id, folder, 50);
      const email = emails.find(e => e.id === target.emailId);
      if (email) nav.navigate('Viewer', { account, email });
    } catch {
      // Landing on the inbox is an acceptable outcome for a tapped banner.
    }
  };

  useEffect(() => {
    // Tapped while the app was running, or tapped to launch it.
    const responseSub = Notifications.addNotificationResponseReceivedListener((response) => {
      const target = targetFromNotification(response);
      if (target) openTarget(target);
    });

    Notifications.getLastNotificationResponseAsync()
      .then((response) => {
        const target = targetFromNotification(response);
        if (target) openTarget(target);
      })
      .catch(() => {});

    return () => responseSub.remove();
  }, []);

  const navTheme = useMemo(() => {
    const base = mode === 'dark' ? DarkTheme : DefaultTheme;
    return {
      ...base,
      colors: {
        ...base.colors,
        background: t.bg,
        card: t.bgElevated,
        text: t.text,
        border: t.border,
        primary: t.accent,
      },
    };
  }, [mode, t]);

  const screenOptions = useMemo(() => ({
    // The header sits on the same ground as the content rather than being a
    // separate slab — the same move the desktop chrome makes.
    headerStyle: { backgroundColor: t.bg },
    headerShadowVisible: false,
    headerTitleStyle: { color: t.text, fontSize: 17, fontWeight: '600' as const, letterSpacing: -0.2 },
    headerTintColor: t.accent,
    contentStyle: { backgroundColor: t.bg },
  }), [t]);

  if (!serverReady) {
    return (
      <View style={{ flex: 1, backgroundColor: t.bg, alignItems: 'center', justifyContent: 'center' }}>
        <ActivityIndicator color={t.accent} size="large" />
      </View>
    );
  }

  return (
    <>
      <StatusBar style={mode === 'dark' ? 'light' : 'dark'} />
      {offline && <Text accessibilityRole="alert" style={{ padding: 10, backgroundColor: '#fff4ce', color: '#332800' }}>Offline: showing encrypted saved mail. Changes require a connection.</Text>}
      <NavigationContainer
        ref={navigationRef}
        theme={navTheme}
        onReady={() => {
          const target = pendingTarget.current;
          pendingTarget.current = null;
          if (target) openTarget(target);
        }}
      >
        <Stack.Navigator
          initialRouteName={serverUrl ? 'Accounts' : 'Settings'}
          screenOptions={screenOptions}
        >
          <Stack.Screen
            name="Accounts"
            component={AccountsScreen}
            options={({ navigation }) => ({
              title: 'Hermes',
              headerRight: () => (
                <View style={{ flexDirection: 'row', gap: 16 }}>
                  <TouchableOpacity onPress={() => navigation.navigate('Outbox')}>
                    <Text style={ui.headerAction}>{tr('Outbox')}</Text>
                  </TouchableOpacity>
                  <TouchableOpacity onPress={() => navigation.navigate('Settings')}>
                    <Text style={ui.headerAction}>{tr('Settings')}</Text>
                  </TouchableOpacity>
                </View>
              ),
            })}
          />
          <Stack.Screen
            name="Folders"
            component={FoldersScreen}
            options={({ route }) => ({ title: route.params.account.name || route.params.account.email })}
          />
          {/* The Inbox screen sets its own title: it may be a folder, one
              account's inbox, or the unified list. */}
          <Stack.Screen name="Inbox" component={InboxScreen} />
          <Stack.Screen name="Viewer" component={ViewerScreen} options={{ title: '' }} />
          <Stack.Screen name="Compose" component={ComposeScreen} options={{ title: tr('New message') }} />
          <Stack.Screen name="Drafts" component={DraftsScreen} options={{ title: tr('Local drafts') }} />
          <Stack.Screen name="Settings" component={SettingsScreen} options={{ title: tr('Settings') }} />
          <Stack.Screen name="Outbox" component={OutboxScreen} options={{ title: tr('Outbox') }} />
          <Stack.Screen
            name="AddAccount"
            component={AddAccountScreen}
            options={({ route }) => ({ title: route.params?.reconnect ? tr('Reconnect') : tr('Add account') })}
          />
          <Stack.Screen name="Rules" component={RulesScreen} options={{ title: tr('Rules') }} />
          <Stack.Screen name="Followups" component={FollowupsScreen} options={{ title: tr('Follow-ups') }} />
          <Stack.Screen name="Screener" component={ScreenerScreen} options={{ title: tr('Screener') }} />
          <Stack.Screen name="Digest" component={DigestScreen} options={{ title: tr('Digest') }} />
        </Stack.Navigator>
      </NavigationContainer>
      {lockCover && <LockScreen coverOnly={lockCover === 'cover'} />}
    </>
  );
}

export default function App() {
  return (
    // GestureHandlerRootView has to wrap the whole tree for Swipeable rows in
    // the inbox to receive touches.
    <GestureHandlerRootView style={{ flex: 1 }}>
      <SafeAreaProvider>
        <ThemeProvider>
          <Root />
        </ThemeProvider>
      </SafeAreaProvider>
    </GestureHandlerRootView>
  );
}
