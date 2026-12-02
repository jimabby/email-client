import axios from 'axios';
import { RecoverySettings } from '../components/RecoverySettings';
import { DeviceKeySettings } from '../components/DeviceKeySettings';
import { useEffect, useMemo, useState } from 'react';
import {
  View, Text, TextInput, TouchableOpacity, StyleSheet, ActivityIndicator, ScrollView, Switch, Alert,
} from 'react-native';
import type { NativeStackScreenProps } from '@react-navigation/native-stack';
import { useAppStore } from '../store';
import { api, errorMessage } from '../api';
import { useTheme, type ThemePreference } from '../ThemeContext';
import { radius, space, type Palette } from '../theme';
import type { Ui } from '../ui';
import { registerForPush, unregisterPush, pushHideChoice, setPushContentHidden, refreshPushRegistration } from '../push';
import type { RootStackParamList } from '../navigation';
import { useTr, useLanguageStore, LANGUAGE_NAMES, type LanguagePreference } from '../i18n';
import { useAppLock, lockAvailable, GRACE_OPTIONS, type GraceSeconds } from '../appLock';

type Props = NativeStackScreenProps<RootStackParamList, 'Settings'>;

const THEME_OPTIONS: { value: ThemePreference; label: string }[] = [
  { value: 'system', label: 'System' },
  { value: 'light', label: 'Light' },
  { value: 'dark', label: 'Dark' },
];

const LANGUAGE_OPTIONS: { value: LanguagePreference; label: string }[] = [
  { value: 'system', label: 'System' },
  { value: 'en', label: LANGUAGE_NAMES.en },
  { value: 'zh', label: LANGUAGE_NAMES.zh },
];

export default function SettingsScreen({ navigation }: Props) {
  const { serverUrl, apiToken, setConnection } = useAppStore();
  const { t, ui, preference, setPreference } = useTheme();
  const styles = useMemo(() => makeStyles(t, ui), [t, ui]);
  const tr = useTr();
  const languagePreference = useLanguageStore((s) => s.preference);
  const setLanguagePreference = useLanguageStore((s) => s.setPreference);
  const lockEnabled = useAppLock((s) => s.enabled);
  const lockGrace = useAppLock((s) => s.graceSeconds);
  const [lockBusy, setLockBusy] = useState(false);
  const toggleLock = async (enabled: boolean) => {
    setLockBusy(true);
    try {
      if (enabled && !(await lockAvailable())) {
        Alert.alert(tr('App lock'), tr('Set up Face ID, a fingerprint, or a screen lock passcode on this phone first.'));
        return;
      }
      await useAppLock.getState().setEnabled(enabled, enabled ? tr('Turn on app lock') : tr('Turn off app lock'));
      // With the lock on, notifications stop naming senders and subjects.
      await refreshPushRegistration();
    } finally {
      setLockBusy(false);
    }
  };
  const [hideContent, setHideContent] = useState(false);
  useEffect(() => { pushHideChoice().then(setHideContent).catch(() => {}); }, []);
  const toggleHideContent = async (hidden: boolean) => {
    setHideContent(hidden);
    await setPushContentHidden(hidden).catch(() => {});
  };
  const graceLabel = (seconds: GraceSeconds) => seconds === 0 ? tr('Immediately') : seconds === 60 ? tr('After 1 minute') : tr('After 5 minutes');

  const [url, setUrl] = useState(serverUrl);
  const [pairCode, setPairCode] = useState('');
  const [pairBusy, setPairBusy] = useState(false);
  const [token, setToken] = useState(apiToken);
  const [testing, setTesting] = useState(false);
  const [status, setStatus] = useState<{ ok: boolean; msg: string } | null>(null);

  const [pushEnabled, setPushEnabled] = useState(false);
  const [pushBusy, setPushBusy] = useState(false);
  const [aiConfigured, setAiConfigured] = useState<boolean | null>(null);

  useEffect(() => {
    if (!serverUrl) return;
    api.aiSettings()
      .then(({ configured }) => setAiConfigured(configured))
      .catch(() => setAiConfigured(null));
  }, [serverUrl]);

  const pairDevice = async () => {
    setPairBusy(true); setStatus(null);
    try {
      const origin = new URL(/^https?:\/\//i.test(url.trim()) ? url.trim() : 'https://' + url.trim());
      if (origin.protocol !== 'https:' && !(origin.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(origin.hostname))) throw new Error('Pairing requires HTTPS.');
      if (origin.username || origin.password || origin.search || origin.hash || origin.pathname !== '/') throw new Error('Enter the server origin only.');
      const { data } = await axios.post(origin.origin + '/api/pair/redeem', { code: pairCode }, { timeout: 15000 });
      if (!/^hermes_[a-f0-9]{64}$/.test(data.token)) throw new Error('Invalid pairing response.');
      await setConnection(origin.origin, data.token); setToken(data.token); setUrl(origin.origin); setPairCode('');
      setStatus({ ok: true, msg: 'Device paired. Open Accounts to load this server.' });
    } catch (e) { setStatus({ ok: false, msg: errorMessage(e) }); } finally { setPairBusy(false); }
  };

  const save = async () => {
    await setConnection(url, token);
    setStatus({ ok: true, msg: tr('Saved') });
  };

  const test = async () => {
    await setConnection(url, token);
    setTesting(true);
    setStatus(null);
    try {
      const health = await api.health();
      const access = health.scope === 'read' ? tr('Read only') : health.scope === 'mail' ? tr('Mail only') : health.scope === 'full' ? tr('Full access') : null;
      setStatus({ ok: true, msg: access
        ? `${tr('Connected — backend is reachable.')} ${tr('This device token has {access} access.', { access })}`
        : tr('Connected — backend is reachable.') });
    } catch (err) {
      setStatus({ ok: false, msg: errorMessage(err) });
    } finally {
      setTesting(false);
    }
  };

  const togglePush = async (next: boolean) => {
    setPushBusy(true);
    try {
      if (next) {
        const registered = await registerForPush();
        setPushEnabled(!!registered);
        if (!registered) {
          setStatus({
            ok: false,
            msg: tr('Could not enable notifications. Check that this is a physical device and that permission was granted.'),
          });
        }
      } else {
        await unregisterPush();
        setPushEnabled(false);
      }
    } finally {
      setPushBusy(false);
    }
  };

  return (
    <ScrollView style={styles.container} contentContainerStyle={{ padding: 20 }}>
      <TouchableOpacity onPress={() => navigation.navigate('Drafts')}><Text style={styles.label}>{tr('Local drafts')}</Text></TouchableOpacity>
      <Text style={styles.label}>{tr('Backend server URL')}</Text>
      <Text style={styles.help}>
        {tr('Enter the public HTTPS address of your Hermes backend.')}
      </Text>
      <TextInput
        value={url}
        onChangeText={setUrl}
        placeholder="https://mail.example.com"
        placeholderTextColor={t.textFaint}
        autoCapitalize="none"
        autoCorrect={false}
        keyboardType="url"
        style={styles.input}
      />

      <Text style={[styles.label, { marginTop: 20 }]}>One-use pairing code</Text>
      <TextInput accessibilityLabel="Pairing code" style={styles.input} value={pairCode} onChangeText={setPairCode} autoCapitalize="none" autoCorrect={false} placeholder="Code from server settings" placeholderTextColor={t.textFaint} />
      <TouchableOpacity disabled={pairBusy || !pairCode || !url} onPress={pairDevice} style={{ paddingVertical: 14 }}><Text style={{ color: t.accent }}>{pairBusy ? 'Pairing?' : 'Pair this device'}</Text></TouchableOpacity>
      <Text style={[styles.label, { marginTop: 20 }]}>{tr('API token')}</Text>
      <Text style={styles.help}>
        {tr("Use a device token created in desktop Settings → Privacy & Appearance → Device access. It is kept in the phone's encrypted credential storage.")}
      </Text>
      <TextInput
        value={token}
        onChangeText={setToken}
        placeholder={tr('Paste your private API token')}
        placeholderTextColor={t.textFaint}
        autoCapitalize="none"
        autoCorrect={false}
        secureTextEntry
        style={styles.input}
      />

      <View style={styles.row}>
        <TouchableOpacity style={[styles.btn, styles.btnGhost]} onPress={test} disabled={testing}>
          {testing ? (
            <ActivityIndicator color={t.text} />
          ) : (
            <Text style={styles.btnGhostText}>{tr('Test connection')}</Text>
          )}
        </TouchableOpacity>
        <TouchableOpacity style={[styles.btn, styles.btnPrimary]} onPress={save}>
          <Text style={styles.btnPrimaryText}>{tr('Save')}</Text>
        </TouchableOpacity>
      </View>

      {status && (
        <Text style={[styles.status, { color: status.ok ? t.success : t.danger }]}>
          {status.msg}
        </Text>
      )}

      {/* ─── Notifications ───────────────────────────────────────────────── */}
      <Text style={[styles.label, { marginTop: 28 }]}>{tr('Notifications')}</Text>
      <Text style={styles.help}>
        {tr('The backend watches every mailbox continuously. Turn this on and it will notify this device the moment mail arrives, even with the app closed.')}
      </Text>
      <View style={styles.switchRow}>
        <Text style={styles.switchLabel}>{tr('New mail notifications')}</Text>
        {pushBusy
          ? <ActivityIndicator color={t.accent} />
          : (
            <Switch
              value={pushEnabled}
              onValueChange={togglePush}
              trackColor={{ true: t.accent, false: t.bgInput }}
              thumbColor={t.bgElevated}
            />
          )}
      </View>
      <View style={styles.switchRow}>
        <Text style={styles.switchLabel}>{tr('Hide sender and subject')}</Text>
        <Switch
          value={hideContent || lockEnabled}
          disabled={lockEnabled}
          onValueChange={toggleHideContent}
          accessibilityLabel={tr('Hide sender and subject')}
          trackColor={{ true: t.accent, false: t.bgInput }}
          thumbColor={t.bgElevated}
        />
      </View>
      <Text style={styles.help}>
        {lockEnabled
          ? tr('On while the app lock is on: notifications say only “New message”, so nothing from your mail shows on the lock screen or passes through Apple’s or Google’s push service.')
          : tr('Notifications say only “New message”. Their text passes through Expo and Apple’s or Google’s push service and shows on the lock screen; with this on, none of it comes from your mail.')}
      </Text>

      {/* ─── App lock ────────────────────────────────────────────────────── */}
      <Text style={[styles.label, { marginTop: 28 }]}>{tr('App lock')}</Text>
      <Text style={styles.help}>
        {tr('Ask for Face ID, a fingerprint, or your phone passcode before showing mail. The app switcher shows a blank screen while it is locked.')}
      </Text>
      <View style={styles.switchRow}>
        <Text style={styles.switchLabel}>{tr('Require unlock')}</Text>
        {lockBusy
          ? <ActivityIndicator color={t.accent} />
          : (
            <Switch
              value={lockEnabled}
              onValueChange={toggleLock}
              trackColor={{ true: t.accent, false: t.bgInput }}
              thumbColor={t.bgElevated}
            />
          )}
      </View>
      {lockEnabled && (
        <View style={styles.segment}>
          {GRACE_OPTIONS.map((seconds) => {
            const active = lockGrace === seconds;
            return (
              <TouchableOpacity
                key={seconds}
                style={[styles.segmentItem, active && styles.segmentItemActive]}
                onPress={() => useAppLock.getState().setGrace(seconds)}
                accessibilityRole="button"
                accessibilityState={{ selected: active }}
              >
                <Text style={[styles.segmentText, active && styles.segmentTextActive]}>{graceLabel(seconds)}</Text>
              </TouchableOpacity>
            );
          })}
        </View>
      )}

      {/* ─── Appearance ──────────────────────────────────────────────────── */}
      <Text style={[styles.label, { marginTop: 28 }]}>{tr('Appearance')}</Text>
      <Text style={styles.help}>
        {tr('Matches the desktop client. "System" follows your device setting.')}
      </Text>
      <View style={styles.segment}>
        {THEME_OPTIONS.map((option) => {
          const active = preference === option.value;
          return (
            <TouchableOpacity
              key={option.value}
              style={[styles.segmentItem, active && styles.segmentItemActive]}
              onPress={() => setPreference(option.value)}
              accessibilityRole="button"
              accessibilityState={{ selected: active }}
            >
              <Text style={[styles.segmentText, active && styles.segmentTextActive]}>
                {tr(option.label)}
              </Text>
            </TouchableOpacity>
          );
        })}
      </View>

      {/* ─── Language ────────────────────────────────────────────────────── */}
      <Text style={[styles.label, { marginTop: 28 }]}>{tr('Language')}</Text>
      <Text style={styles.help}>
        {tr('The language of Hermes itself. Your mail is never translated.')}
      </Text>
      <View style={styles.segment}>
        {LANGUAGE_OPTIONS.map((option) => {
          const active = languagePreference === option.value;
          return (
            <TouchableOpacity
              key={option.value}
              style={[styles.segmentItem, active && styles.segmentItemActive]}
              onPress={() => {
                setLanguagePreference(option.value);
                // Hidden-content notifications are worded on the server.
                refreshPushRegistration();
              }}
              accessibilityRole="button"
              accessibilityState={{ selected: active }}
            >
              <Text style={[styles.segmentText, active && styles.segmentTextActive]}>
                {option.value === 'system' ? tr(option.label) : option.label}
              </Text>
            </TouchableOpacity>
          );
        })}
      </View>

      {aiConfigured !== null && (
        <Text style={styles.note}>
          {aiConfigured
            ? tr('AI is configured on the server — summaries, smart replies, and draft help in Compose are available.')
            : tr('No AI key is configured on the server, so summaries, smart replies, and draft help are hidden. Add one in the desktop app under Settings → AI.')}
        </Text>
      )}

      {serverUrl ? (
        <TouchableOpacity
          style={[styles.btn, styles.btnPrimary, { marginTop: 28 }]}
          onPress={() => navigation.navigate('Accounts')}
        >
          <Text style={styles.btnPrimaryText}>{tr('Go to accounts')}</Text>
        </TouchableOpacity>
      ) : null}

      <Text style={styles.note}>
        {tr('The cloud backend stays online independently of your PC. For internet use, always use HTTPS and a long random API token.')}
      </Text>
      <DeviceKeySettings />
      <RecoverySettings />
    </ScrollView>
  );
}

function makeStyles(t: Palette, ui: Ui) {
  return StyleSheet.create({
    container: ui.screen,
    label: { ...ui.bodyStrong, marginBottom: 6 },
    help: { ...ui.secondary, marginBottom: space.md, lineHeight: 19 },
    input: ui.field,
    row: { flexDirection: 'row', gap: space.md, marginTop: space.lg },
    btn: { flex: 1, borderRadius: radius.md, paddingVertical: 13, alignItems: 'center', justifyContent: 'center' },
    btnPrimary: { backgroundColor: t.accent },
    btnPrimaryText: ui.btnPrimaryText,
    btnGhost: { backgroundColor: t.bgInput, borderColor: t.border, borderWidth: StyleSheet.hairlineWidth },
    btnGhostText: { color: t.text, fontWeight: '600', fontSize: 15 },
    status: { marginTop: space.lg, fontSize: 14 },

    switchRow: {
      flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between',
      backgroundColor: t.bgElevated,
      borderColor: t.border, borderWidth: StyleSheet.hairlineWidth,
      borderRadius: radius.md,
      paddingHorizontal: space.lg, paddingVertical: space.md,
      minHeight: 52,
    },
    switchLabel: { ...ui.body },

    segment: {
      flexDirection: 'row',
      backgroundColor: t.bgInput,
      borderRadius: radius.md,
      padding: 3,
      gap: 3,
    },
    segmentItem: { flex: 1, paddingVertical: 9, borderRadius: radius.sm, alignItems: 'center' },
    segmentItemActive: { backgroundColor: t.bgElevated },
    segmentText: { color: t.textMuted, fontSize: 14, fontWeight: '600' },
    segmentTextActive: { color: t.text },

    note: { ...ui.caption, marginTop: space.xl, lineHeight: 18 },
  });
}
