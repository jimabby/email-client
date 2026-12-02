import { useState } from 'react';
import { View, Text, TextInput, TouchableOpacity, Switch } from 'react-native';
import * as DocumentPicker from 'expo-document-picker';
import * as FileSystem from 'expo-file-system/legacy';
import * as Sharing from 'expo-sharing';
import * as Crypto from 'expo-crypto';
import { useTheme } from '../ThemeContext';
import { api } from '../api';
import { useAppStore } from '../store';
import { localDrafts, saveLocalDraft } from '../drafts';
import { exportRecoveryKeys, restoreRecoveryKeys } from '../devicePgp';
import { recoveryCrypto } from '../recoveryCrypto';
import { openRecovery, sealRecovery, type RecoveryData } from '../../../shared/recoveryBundle';
import { stripHtml } from '../utils';
export function RecoveryBundle() {
  const { t } = useTheme(); const [password, setPassword] = useState(''); const [includeServer, setIncludeServer] = useState(false);
  const [busy, setBusy] = useState(false); const [message, setMessage] = useState(''); const [preview, setPreview] = useState<{ data: RecoveryData; server: any; matching: number; identity: string } | null>(null);
  const identity = () => JSON.stringify([useAppStore.getState().serverUrl, useAppStore.getState().apiToken]);
  const run = async (fn: () => Promise<void>) => { setBusy(true); setMessage(''); try { await fn(); } catch (e) { setMessage(String(e)); } finally { setBusy(false); } };
  const backup = () => run(async () => {
    const backend = includeServer ? await api.recoverySnapshot() : null;
    const drafts = (await localDrafts()).map(d => ({ ...d, account: undefined, text: d.body, accountEmail: d.account.email }));
    const data: RecoveryData = { version: 1, id: Crypto.randomUUID(), createdAt: new Date().toISOString(), backend, drafts: [...drafts, ...(backend?.drafts || [])], deviceKeys: await exportRecoveryKeys() };
    const encrypted = await sealRecovery(data, password, recoveryCrypto);
    const path = FileSystem.cacheDirectory + `hermes-recovery-${Date.now()}.json`;
    await FileSystem.writeAsStringAsync(path, encrypted);
    try { await Sharing.shareAsync(path, { mimeType: 'application/json', dialogTitle: 'Save encrypted Hermes recovery file' }); }
    finally { await FileSystem.deleteAsync(path, { idempotent: true }); }
    setPassword(''); setMessage('Recovery file prepared. Keep its passphrase separately. Phone keys never leave the device unencrypted.');
  });
  const inspect = () => run(async () => {
    const origin = identity(); setPreview(null); const file = await DocumentPicker.getDocumentAsync({ type: 'application/json', copyToCacheDirectory: true }); if (file.canceled) return;
    if (!file.assets[0].size || file.assets[0].size > 61 * 1024 * 1024) throw new Error('Recovery file is empty or too large.');
    const data = await openRecovery(await FileSystem.readAsStringAsync(file.assets[0].uri), password, recoveryCrypto);
    await restoreRecoveryKeys(data.deviceKeys, true);
    if (origin !== identity()) throw new Error('Connection changed. Open this recovery file again.');
    const server = data.backend ? await api.recoveryPreview(data.backend) : null;
    const accounts = await api.listAccounts();
    if (origin !== identity()) throw new Error('Connection changed. Open this recovery file again.');
    setPreview({ data, server, identity: origin, matching: data.drafts.filter(d => accounts.some(a => a.email.toLowerCase() === d.accountEmail.toLowerCase())).length }); setPassword('');
  });
  const restore = () => run(async () => {
    if (!preview) return;
    const checkConnection = () => { if (preview.identity !== identity()) throw new Error('Connection changed. Preview this recovery file again before restoring.'); };
    checkConnection();
    if (preview.data.backend) await api.recoveryRestore(preview.data.backend, preview.server.digest);
    checkConnection();
    const accounts = await api.listAccounts(); const existing = await localDrafts();
    for (const [i, d] of preview.data.drafts.entries()) {
      checkConnection();
      const account = accounts.find(a => a.email.toLowerCase() === d.accountEmail.toLowerCase()); if (!account) continue;
      const id = `recovery-${preview.data.id}-${i}`; if (existing.some(d => d.id === id)) continue;
      await saveLocalDraft({ id, requestId: Crypto.randomUUID(), account, serverUrl: useAppStore.getState().serverUrl, to: d.to || '', cc: d.cc || '', bcc: d.bcc || '', subject: d.subject || '', body: d.text || stripHtml(d.html || ''), inReplyTo: d.inReplyTo || d.replyTo?.messageId, references: d.references || d.replyTo?.references, attachments: d.attachments || [], pgp: d.pgp, sensitive: d.sensitive, savedAt: new Date().toISOString() });
    }
    checkConnection();
    await restoreRecoveryKeys(preview.data.deviceKeys); setPreview(null); setMessage('Recovery complete. Existing keys were kept. Review restored settings before enabling automation.');
  });
  const button = (label: string, fn: () => void, disabled = false) => <TouchableOpacity disabled={busy || disabled} onPress={fn} style={{ paddingVertical: 12, opacity: busy || disabled ? 0.45 : 1 }}><Text style={{ color: t.accent, fontWeight: '600' }}>{label}</Text></TouchableOpacity>;
  return <View style={{ marginTop: 24, gap: 12 }}><Text style={{ color: t.text, fontSize: 18, fontWeight: '600' }}>Encrypted recovery bundle</Text><Text style={{ color: t.textMuted }}>Protect drafts and phone keys with a separate passphrase. Reconnect matching accounts before restore. Account credentials and queued sends are excluded.</Text><View style={{ flexDirection: 'row', alignItems: 'center', gap: 12 }}><Switch value={includeServer} onValueChange={setIncludeServer} /><Text style={{ flex: 1, color: t.text }}>Include server settings and keys (full access required)</Text></View><TextInput accessibilityLabel="Recovery passphrase" secureTextEntry value={password} onChangeText={setPassword} placeholder="Recovery passphrase, at least 12 characters" placeholderTextColor={t.textFaint} style={{ backgroundColor: t.bgInput, color: t.text, borderRadius: 12, padding: 14 }} />{button('Create recovery file', backup, password.length < 12)}{button('Open recovery file', inspect, !password)}{busy && <Text style={{ color: t.textMuted }}>Protecting and checking recovery data…</Text>}{!!message && <Text accessibilityLiveRegion="polite" style={{ color: t.text }}>{message}</Text>}{preview && <View style={{ gap: 10 }}><Text style={{ color: t.text, fontWeight: '600' }}>Review before restoring</Text><Text style={{ color: t.text }}>{preview.matching} matching drafts; {preview.data.drafts.length - preview.matching} need accounts reconnected. {preview.data.deviceKeys.length} phone keys. Existing keys will be kept.</Text>{preview.server && <Text style={{ color: t.text }}>Rules and templates will be replaced. Restored automation starts disabled.</Text>}{button('Restore reviewed data', restore)}{button('Cancel restore', () => setPreview(null))}</View>}</View>;
}
