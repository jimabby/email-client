import { sendChecks } from '../../../shared/sendChecks';
import { queueOffline, offlineUnavailable } from '../offline';
import { ensureBackgroundDelivery } from '../backgroundOutbox';
import UnlockKey from '../components/UnlockKey';
import { hasDeviceKey, isUnlocked, deviceReadiness, buildEncryptedMessage, type PublicKeyEntry } from '../devicePgp';
import * as DocumentPicker from 'expo-document-picker';
import * as FileSystem from 'expo-file-system/legacy';
import * as Crypto from 'expo-crypto';
import { usePreventRemove } from '@react-navigation/native';
import { saveLocalDraft, removeLocalDraft, type DraftAttachment } from '../drafts';
import { useAppStore } from '../store';
import { escapeHtml } from '../../../shared/emailPolicy';
import { useEffect, useLayoutEffect, useMemo, useState, useRef } from 'react';
import {
  View, Text, TextInput, StyleSheet, TouchableOpacity, ActivityIndicator,
  KeyboardAvoidingView, Platform, ScrollView, Alert, AppState,
} from 'react-native';
import type { NativeStackScreenProps } from '@react-navigation/native-stack';
import { api, errorMessage } from '../api';
import { useTheme } from '../ThemeContext';
import { radius, space, type Palette } from '../theme';
import type { Ui } from '../ui';
import { ActionSheet } from '../components/ActionSheet';
import { senderName, stripHtml } from '../utils';
import type { RootStackParamList } from '../navigation';
import type { AiMode } from '../types';
import { useTr, tr as translate } from '../i18n';

type Props = NativeStackScreenProps<RootStackParamList, 'Compose'>;

const AI_MODES: { mode: AiMode; label: string; needsText: boolean }[] = [
  { mode: 'reply', label: 'Draft a reply', needsText: false },
  { mode: 'improve', label: 'Improve writing', needsText: true },
  { mode: 'concise', label: 'Make it shorter', needsText: true },
  { mode: 'grammar', label: 'Fix grammar', needsText: true },
  { mode: 'formal', label: 'More formal', needsText: true },
  { mode: 'friendly', label: 'More friendly', needsText: true },
];

const FOLLOW_UP_CHOICES = [
  { days: 0, label: 'No reminder' },
  { days: 1, label: 'If no reply in 1 day' },
  { days: 3, label: 'If no reply in 3 days' },
  { days: 7, label: 'If no reply in 1 week' },
];

export default function ComposeScreen({ navigation, route }: Props) {
  const { account, replyTo, prefill } = route.params;
  // A reply encrypted here is built here, so it needs the original's
  // Message-ID and References itself; the server fills them in for the rest.
  const [resolvedThread, setResolvedThread] = useState<{ inReplyTo?: string; references?: string }>({});
  const threadHeaders = {
    inReplyTo: route.params.draft?.inReplyTo || resolvedThread.inReplyTo,
    references: route.params.draft?.references || resolvedThread.references,
    replyToEmailId: replyTo?.id || route.params.draft?.replyToEmailId,
    replyToFolder: replyTo?.folder || route.params.draft?.replyToFolder,
  };
  useEffect(() => {
    if (!threadHeaders.replyToEmailId || route.params.draft?.inReplyTo) return;
    let live = true;
    api.threading(account.id, threadHeaders.replyToEmailId, threadHeaders.replyToFolder)
      .then(meta => { if (live) setResolvedThread({ inReplyTo: meta.inReplyTo || undefined, references: meta.references || undefined }); })
      .catch(() => { /* sends unthreaded rather than not at all */ });
    return () => { live = false; };
  }, [account.id, threadHeaders.replyToEmailId, threadHeaders.replyToFolder, route.params.draft?.inReplyTo]);
  const { t, ui } = useTheme();
  const styles = useMemo(() => makeStyles(t, ui), [t, ui]);
  const tr = useTr();

  const [to, setTo] = useState(prefill?.to ?? (replyTo ? replyTo.from : undefined) ?? '');
  const [cc, setCc] = useState(prefill?.cc ?? '');
  const [bcc, setBcc] = useState(prefill?.bcc ?? '');
  const [showCcBcc, setShowCcBcc] = useState(!!(prefill?.cc || prefill?.bcc));
  const [subject, setSubject] = useState(
    prefill?.subject ?? (replyTo ? `Re: ${replyTo.subject.replace(/^re:\s*/i, '')}` : '')
  );
  const [text, setText] = useState(prefill?.body ?? '');
  const draftId = useRef(route.params.draft?.id || Crypto.randomUUID());
  const serverRef = useRef(route.params.draft?.serverRef);
  const [checkRecipients, setCheckRecipients] = useState(false);
  const [knownRecipients, setKnownRecipients] = useState<string[]>([]);
  useEffect(() => { if (checkRecipients) api.contacts().then(list => setKnownRecipients(list.map(c => c.email))).catch(() => {}); }, [checkRecipients]);
  const requestId = useRef(route.params.draft?.requestId || Crypto.randomUUID());
  const [attachments, setAttachments] = useState<DraftAttachment[]>(route.params.draft?.attachments || []);
  const [pgpEncrypt, setPgpEncrypt] = useState(route.params.draft?.pgp?.encrypt === true || route.params.sensitive === true);
  const [pgpSign, setPgpSign] = useState(route.params.draft?.pgp?.sign === true);
  const sensitiveDraft = useRef(!!route.params.sensitive || !!route.params.draft?.sensitive || pgpEncrypt);
  if (pgpEncrypt) sensitiveDraft.current = true;
  const [canLeave, setCanLeave] = useState(false);
  const [draftError, setDraftError] = useState('');
  const persist = () => saveLocalDraft({ pgp: { encrypt: pgpEncrypt, sign: pgpSign || pgpEncrypt }, sensitive: sensitiveDraft.current, id: draftId.current, serverRef: serverRef.current, requestId: requestId.current, serverUrl: useAppStore.getState().serverUrl,
    ...threadHeaders, account, replyTo, to, cc, bcc, subject, body: text, attachments, savedAt: new Date().toISOString() });
  const latestPersist = useRef(persist); latestPersist.current = persist;
  useEffect(() => {
    if (canLeave) return;
    const timer = setTimeout(() => { latestPersist.current().then(() => setDraftError('')).catch(e => setDraftError(errorMessage(e))); }, 600);
    return () => clearTimeout(timer);
  }, [to, cc, bcc, subject, text, attachments, canLeave, pgpEncrypt, pgpSign]);
  useEffect(() => {
    const listener = AppState.addEventListener('change', state => { if (state !== 'active' && !canLeave) latestPersist.current().catch(e => setDraftError(errorMessage(e))); });
    return () => listener.remove();
  }, [canLeave]);
  usePreventRemove(!canLeave, ({ data }) => {
    latestPersist.current().then(() => { setCanLeave(true); setTimeout(() => navigation.dispatch(data.action), 0); })
      .catch(e => Alert.alert(tr('Could not save draft. Keep this screen open and retry.'), errorMessage(e)));
  });
  const attach = async () => {
    try {
      const picked = await DocumentPicker.getDocumentAsync({ multiple: true, copyToCacheDirectory: true });
      if (picked.canceled) return;
      const next = [...attachments];
      for (const file of picked.assets) {
        if (!file.size || file.size > 15 * 1024 * 1024) throw new Error('Choose files smaller than 15 MB');
        const content = await FileSystem.readAsStringAsync(file.uri, { encoding: FileSystem.EncodingType.Base64 });
        next.push({ filename: file.name, contentType: file.mimeType || 'application/octet-stream', content });
        if (next.reduce((sum, a) => sum + a.content.length, 0) > 25 * 1024 * 1024) throw new Error('Attachments exceed the message size limit');
      }
      setAttachments(next);
    } catch (e) { Alert.alert(tr('Could not attach file'), errorMessage(e)); }
  };
  const [sending, setSending] = useState(false);
  const [savingDraft, setSavingDraft] = useState(false);
  const [laterOpen, setLaterOpen] = useState(false);

  const [followUpDays, setFollowUpDays] = useState(0);
  // OpenPGP: the toggle appears once this account's address has a key.

  const [pgpReady, setPgpReady] = useState<{ canSign: boolean; canEncrypt: boolean; missing: string[]; locked?: boolean } | null>(null);
  const [pgpCheck, setPgpCheck] = useState(0);
  const [findingKeys, setFindingKeys] = useState(false);
  const findKeys = async () => {
    const missing = pgpReady?.missing || [];
    if (!missing.length) return;
    setFindingKeys(true);
    try {
      const result = await api.lookupKeys(missing);
      // A key found by the backend is a public key this phone can use too.
      if (deviceMode && result.found.length) setPublicKeys((await api.publicKeys()).keys);
      setPgpCheck(n => n + 1);
      const parts = [
        result.found.length ? tr('Found keys for {emails}', { emails: result.found.map(f => f.email).join(', ') }) : '',
        result.notFound.length ? tr('No published key for {emails}', { emails: result.notFound.join(', ') }) : '',
      ].filter(Boolean);
      if (parts.length) Alert.alert(tr('Find keys'), parts.join('\n\n'));
    } catch (e) {
      Alert.alert(tr('Error'), errorMessage(e));
    } finally {
      setFindingKeys(false);
    }
  };
  const [showUnlock, setShowUnlock] = useState(false);
  // With a key on this phone, the message is encrypted here and the backend
  // never sees it; otherwise the backend's key (if any) does the work.
  const [deviceMode, setDeviceMode] = useState(false);
  const [publicKeys, setPublicKeys] = useState<PublicKeyEntry[]>([]);
  useEffect(() => {
    hasDeviceKey(account.email).then(has => {
      setDeviceMode(has);
      if (has) api.publicKeys().then(r => setPublicKeys(r.keys)).catch(() => setPublicKeys([]));
    }).catch(() => setDeviceMode(false));
  }, [account.email]);
  useEffect(() => {
    const timer = setTimeout(() => {
      if (deviceMode) {
        const ready = deviceReadiness(account.email, { to, cc, bcc }, publicKeys);
        setPgpReady({ canSign: true, canEncrypt: ready.canEncrypt, missing: ready.missing, locked: !isUnlocked(account.email) });
        // Missing keys preserve encryption intent.
        return;
      }
      api.pgpReadiness({ from: account.email, to, cc, bcc })
        .then(ready => { setPgpReady(ready); })
        .catch(() => setPgpReady(null));
    }, 500);
    return () => clearTimeout(timer);
  }, [account.email, to, cc, bcc, pgpCheck, deviceMode, publicKeys]);
  const [followUpOpen, setFollowUpOpen] = useState(false);

  // Draft help. The previous text is kept so one tap puts it back.
  const [aiAvailable, setAiAvailable] = useState(false);
  const [aiOpen, setAiOpen] = useState(false);
  const [aiBusy, setAiBusy] = useState(false);
  const [beforeAi, setBeforeAi] = useState<string | null>(null);

  useEffect(() => {
    api.aiSettings().then(s => setAiAvailable(s.configured)).catch(() => setAiAvailable(false));
  }, []);

  const runAi = async (mode: AiMode) => {
    const allowed = await new Promise<boolean>(resolve => Alert.alert(tr('Text sent to AI'), JSON.stringify({ subject, body: text, replyTo: replyTo ? { from: replyTo.from, subject: replyTo.subject, body: replyTo.snippet || '' } : undefined }, null, 2), [{ text: tr('Cancel'), onPress: () => resolve(false) }, { text: tr('Continue'), onPress: () => resolve(true) }], { cancelable: true, onDismiss: () => resolve(false) }));
    if (!allowed) return;
    setAiBusy(true);
    try {
      const suggestion = await api.suggest({
        mode,
        subject,
        body: text,
        replyTo: replyTo
          ? { from: replyTo.from, subject: replyTo.subject, body: replyTo.snippet || '' }
          : undefined,
      });
      if (suggestion.trim()) {
        setBeforeAi(text);
        setText(suggestion.trim());
      }
    } catch (err) {
      Alert.alert(translate('AI could not help'), errorMessage(err));
    } finally {
      setAiBusy(false);
    }
  };

  const bodyHtml = () => `<p>${escapeHtml(text).replace(/\n/g, '<br>')}</p>`;
  const isEmpty = () => !to.trim() && !cc.trim() && !bcc.trim() && !subject.trim() && !text.trim();

  // The desktop holds a message briefly before it goes, so a misdirected reply
  // can still be caught. The server has always accepted the same parameters;
  // the phone simply never sent them.
  const UNDO_WINDOW_SEC = 10;

  const scheduleChoices = () => {
    const now = new Date();
    const at = (base: Date, hour: number) => {
      const d = new Date(base);
      d.setHours(hour, 0, 0, 0);
      return d;
    };
    const tomorrow = at(new Date(now.getTime() + 86400000), 8);
    const nextWeek = (() => {
      const d = at(now, 8);
      const add = ((1 - d.getDay()) + 7) % 7 || 7;
      d.setDate(d.getDate() + add);
      return d;
    })();
    return [
      { label: tr('In 1 hour'), at: new Date(now.getTime() + 3600 * 1000) },
      { label: tr('Tomorrow morning'), at: tomorrow },
      { label: tr('Monday morning'), at: nextWeek },
    ];
  };

  const dispatch = async (sendAt?: Date, confirmedNoSubject = false, checksConfirmed = false) => {
    if (!to.trim()) {
      Alert.alert(tr('Missing recipient'), tr('Add at least one recipient'));
      return;
    }
    // An empty subject is legal mail, just usually a mistake — ask, don't refuse.
    if (!subject.trim() && !confirmedNoSubject) {
      Alert.alert(tr('Send without a subject?'), tr('This message has no subject line.'), [
        { text: tr('Cancel'), style: 'cancel' },
        { text: tr('Send anyway'), onPress: () => { dispatch(sendAt, true); } },
      ]);
      return;
    }
    if (!checksConfirmed) {
      const warnings = sendChecks({ to, cc, bcc, text, attachmentCount: attachments.length, sender: account.email, checkRecipients, knownRecipients, originalRecipient: replyTo?.to?.join(', ') });
      if (warnings.length) { Alert.alert(tr('Check before sending'), warnings.join('\n\n'), [{ text: tr('Cancel') }, { text: tr('Send anyway'), onPress: () => { dispatch(sendAt, true, true); } }]); return; }
    }
    if ((pgpEncrypt && !pgpReady?.canEncrypt) || (pgpSign && !pgpReady?.canSign)) { Alert.alert(tr('Encryption needs attention'), tr('Find the missing keys before sending this encrypted message.')); return; }
    setSending(true);
    try {
      await persist();
      const deviceEncrypt = pgpEncrypt && deviceMode;
      const payload: Parameters<typeof api.send>[1] = deviceEncrypt ? {
        // Built and encrypted here. Only these bytes leave the phone; even the
        // offline outbox keeps nothing else.
        requestId: requestId.current,
        to: to.trim(), subject: '[...]',
        prebuiltRaw: await buildEncryptedMessage({
          from: { name: account.name, address: account.email },
          to: to.trim(), cc: cc.trim() || undefined, bcc: bcc.trim() || undefined,
          subject: subject.trim(), text, html: bodyHtml(), attachments,
          inReplyTo: threadHeaders.inReplyTo, references: threadHeaders.references,
        }, publicKeys),
        replyToEmailId: threadHeaders.replyToEmailId, replyToFolder: threadHeaders.replyToFolder,
        sendAt: sendAt?.toISOString(),
        undoWindowSec: sendAt ? 0 : UNDO_WINDOW_SEC,
      } : {
        requestId: requestId.current,
        attachments,
        to: to.trim(),
        cc: cc.trim() || undefined,
        bcc: bcc.trim() || undefined,
        subject: subject.trim(),
        text,
        html: bodyHtml(),
        ...threadHeaders,
        sendAt: sendAt?.toISOString(),
        undoWindowSec: sendAt ? 0 : UNDO_WINDOW_SEC,
        followUpDays: followUpDays || undefined,
        pgp: pgpEncrypt || pgpSign ? { encrypt: pgpEncrypt, sign: pgpEncrypt || pgpSign } : undefined,
      };
      let result;
      try { result = await api.send(account.id, payload); }
      catch (error) {
        if (!offlineUnavailable(error)) throw error;
        await queueOffline(account.id, payload);
        // Keep trying with the app closed, not only the next time it opens.
        ensureBackgroundDelivery().catch(() => {});
        setCanLeave(true);
        await removeLocalDraft(draftId.current);
        Alert.alert(tr('Saved on this phone'), tr('Waiting for a connection. The server has not accepted this message yet. Open Outbox to inspect or remove it.'), [{ text: tr('OK'), onPress: () => navigation.goBack() }]);
        return;
      }
      if (serverRef.current) api.deleteDraft(account.id, serverRef.current).catch(() => {});

      setCanLeave(true);
      await removeLocalDraft(draftId.current).catch(err => {
        Alert.alert(tr('Queued, but the local draft could not be removed'), errorMessage(err));
      });
      const when = sendAt
        ? tr('Scheduled for {when}.', { when: sendAt.toLocaleString([], { weekday: 'short', hour: 'numeric', minute: '2-digit' }) })
        : tr('Sending in {seconds} seconds.', { seconds: UNDO_WINDOW_SEC });

      Alert.alert(tr('Queued'), when, [
        {
          text: tr('Undo'),
          style: 'destructive',
          onPress: async () => {
            try {
              await api.cancelSend(account.id, result.jobId);
              requestId.current = Crypto.randomUUID();
              await persist();
              setCanLeave(false);
              Alert.alert(tr('Recalled'), tr('The message was not sent. It is still in your outbox.'));
            } catch (err) {
              Alert.alert(tr('Too late'), errorMessage(err));
            }
          },
        },
        { text: tr('OK'), onPress: () => navigation.goBack() },
      ]);
    } catch (err) {
      Alert.alert(tr('Failed to send email'), errorMessage(err));
    } finally {
      setSending(false);
    }
  };

  const send = () => dispatch();

  const saveDraft = async () => {
    if (isEmpty()) { navigation.goBack(); return; }
    setSavingDraft(true);
    try {
      await persist();
      if (pgpEncrypt && deviceMode) {
        // The provider must not get a readable copy, and the backend cannot
        // encrypt to a key it does not have: the draft stays on this phone,
        // in its encrypted local storage.
        setCanLeave(true);
        Alert.alert(tr('Draft saved'), tr('Kept on this phone only, so the provider never sees it unencrypted.'), [
          { text: tr('OK'), onPress: () => navigation.goBack() },
        ]);
        return;
      }
      const saved = await api.saveDraft(account.id, {
        ...threadHeaders, draftId: draftId.current, replaceRef: serverRef.current,
        attachments,
        to: to.trim(),
        cc: cc.trim(),
        bcc: bcc.trim(),
        subject: subject.trim(),
        text,
        html: bodyHtml(),
        // Going to be encrypted: don't leave it readable in the provider's Drafts.
        pgp: { encrypt: pgpEncrypt, sign: pgpSign || pgpEncrypt }, sensitive: sensitiveDraft.current,
      });
      serverRef.current = saved.ref;
      await persist();
      setCanLeave(true);
      Alert.alert(tr('Draft saved'), tr('Saved to your Drafts folder.'), [
        { text: tr('OK'), onPress: () => navigation.goBack() },
      ]);
    } catch (err) {
      Alert.alert(tr('Failed to save draft'), errorMessage(err));
    } finally {
      setSavingDraft(false);
    }
  };

  useLayoutEffect(() => {
    navigation.setOptions({
      title: replyTo ? tr('Reply') : tr('New message'),
      headerRight: () =>
        sending ? (
          <ActivityIndicator color={t.accent} />
        ) : (
          <View style={styles.headerActions}>
            <TouchableOpacity onPress={() => setLaterOpen(true)} hitSlop={8}>
              <Text style={styles.laterBtn}>{tr('Later')}</Text>
            </TouchableOpacity>
            <TouchableOpacity onPress={send} hitSlop={8}>
              <Text style={styles.sendBtn}>{tr('Send')}</Text>
            </TouchableOpacity>
          </View>
        ),
    });
  }, [navigation, to, cc, bcc, subject, text, sending, followUpDays, pgpEncrypt, pgpSign, deviceMode, publicKeys, styles, t, tr]);

  return (
    <KeyboardAvoidingView
      style={styles.container}
      behavior={Platform.OS === 'ios' ? 'padding' : undefined}
    >
      <ScrollView contentContainerStyle={{ padding: 0 }} keyboardShouldPersistTaps="handled">
        <View style={styles.fieldRow}>
          <Text style={styles.label}>{tr('From')}</Text>
          <Text style={styles.fromValue}>{account.email}</Text>
        </View>
        <View style={styles.fieldRow}>
          <Text style={styles.label}>{tr('To')}</Text>
          <TextInput
            value={to}
            onChangeText={setTo}
            placeholder="recipient@example.com"
            placeholderTextColor={t.textFaint}
            autoCapitalize="none"
            keyboardType="email-address"
            style={styles.input}
          />
          {!showCcBcc && (
            <TouchableOpacity onPress={() => setShowCcBcc(true)} hitSlop={8}>
              <Text style={styles.ccToggle}>{tr('Cc')}/{tr('Bcc')}</Text>
            </TouchableOpacity>
          )}
        </View>
        {showCcBcc && (
          <>
            <View style={styles.fieldRow}>
              <Text style={styles.label}>{tr('Cc')}</Text>
              <TextInput
                value={cc}
                onChangeText={setCc}
                placeholder="cc@example.com"
                placeholderTextColor={t.textFaint}
                autoCapitalize="none"
                keyboardType="email-address"
                style={styles.input}
              />
            </View>
            <View style={styles.fieldRow}>
              <Text style={styles.label}>{tr('Bcc')}</Text>
              <TextInput
                value={bcc}
                onChangeText={setBcc}
                placeholder="bcc@example.com"
                placeholderTextColor={t.textFaint}
                autoCapitalize="none"
                keyboardType="email-address"
                style={styles.input}
              />
            </View>
          </>
        )}
        <View style={styles.fieldRow}>
          <Text style={styles.label}>{tr('Subject')}</Text>
          <TextInput
            value={subject}
            onChangeText={setSubject}
            placeholder={tr('Subject')}
            placeholderTextColor={t.textFaint}
            style={styles.input}
          />
        </View>

        {draftError ? <Text style={{ color: t.danger, padding: 12 }}>{tr('Draft could not be saved')}: {draftError}</Text> : <Text style={{ color: t.textMuted, padding: 12 }}>{tr('Draft saved automatically on this device')}</Text>}
        <TouchableOpacity onPress={attach} style={styles.tool}><Text style={styles.toolText}>{tr('Attach files')}</Text></TouchableOpacity>
        {attachments.map((file, index) => <TouchableOpacity key={index} onPress={() => setAttachments(items => items.filter((_, i) => i !== index))}><Text style={styles.toolText}>{file.filename} · {tr('Remove')}</Text></TouchableOpacity>)}
        <View style={styles.toolRow}>
          {aiAvailable && (
            <TouchableOpacity style={styles.tool} onPress={() => setAiOpen(true)} disabled={aiBusy}>
              {aiBusy
                ? <ActivityIndicator color={t.ai} size="small" />
                : <Text style={styles.toolAi}>✦ {tr('AI help')}</Text>}
            </TouchableOpacity>
          )}
          {beforeAi !== null && !aiBusy && (
            <TouchableOpacity style={styles.tool} onPress={() => { setText(beforeAi); setBeforeAi(null); }}>
              <Text style={styles.toolText}>{tr('Undo AI')}</Text>
            </TouchableOpacity>
          )}
          {(pgpReady?.canSign || pgpEncrypt) && (
            <TouchableOpacity
              style={styles.tool}
              disabled={!pgpEncrypt && !pgpReady?.canEncrypt}
              // A locked key has to be unlocked before Encrypt means anything.
              onPress={() => { if (pgpEncrypt) { Alert.alert(tr('Send without encryption?'), tr('Mail providers will be able to read this message.'), [{ text: tr('Cancel') }, { text: tr('Turn off encryption'), style: 'destructive', onPress: () => setPgpEncrypt(false) }]); return; } if (pgpReady?.locked) { setShowUnlock(true); return; } setPgpEncrypt(true); }}
              accessibilityRole="switch"
              accessibilityState={{ checked: pgpEncrypt, disabled: !pgpReady?.canEncrypt }}
              accessibilityHint={pgpReady?.canEncrypt
                ? tr('Encrypt: only the recipients can read the subject, body, and attachments. Sender and recipients stay visible.')
                : (pgpReady?.missing || []).length ? tr('No encryption key for {emails}', { emails: (pgpReady?.missing || []).join(', ') }) : tr('Add a recipient to encrypt')}
            >
              <Text style={pgpEncrypt ? styles.toolActive : [styles.toolText, !pgpReady?.canEncrypt && { opacity: 0.4 }]}>
                🔒 {tr('Encrypt')}
              </Text>
            </TouchableOpacity>
          )}
          {(pgpReady?.canSign || pgpSign) && !deviceMode && <TouchableOpacity disabled={pgpEncrypt} style={styles.tool} accessibilityRole="switch" accessibilityLabel="Sign message" accessibilityState={{ checked: pgpSign || pgpEncrypt }} onPress={() => setPgpSign(!pgpSign)}><Text style={pgpSign || pgpEncrypt ? styles.toolActive : styles.toolText}>Sign</Text></TouchableOpacity>}
          {pgpReady?.canSign && (pgpReady?.missing || []).length > 0 && (
            <TouchableOpacity
              style={styles.tool}
              disabled={findingKeys}
              onPress={findKeys}
              accessibilityHint={tr("Ask each recipient's mail domain for their public key. The domain learns that someone is looking.")}
            >
              <Text style={styles.toolText}>{findingKeys ? tr('Looking up keys…') : tr('Find keys')}</Text>
            </TouchableOpacity>
          )}
          <TouchableOpacity style={styles.tool} onPress={() => setFollowUpOpen(true)}>
            <Text style={followUpDays ? styles.toolActive : styles.toolText}>
              {followUpDays ? tr('Remind in {days}d if no reply', { days: followUpDays }) : tr('Follow-up reminder')}
            </Text>
          </TouchableOpacity>
        </View>

        {showUnlock && pgpReady?.locked && (
          <View style={{ paddingHorizontal: 12 }}>
            <Text style={{ color: t.textMuted }}>{tr('Your encryption key is locked. Enter its passphrase to encrypt this message.')}</Text>
            <UnlockKey device={deviceMode} email={account.email} onUnlocked={() => { setShowUnlock(false); setPgpEncrypt(true); setPgpCheck(n => n + 1); }} />
          </View>
        )}

        <TextInput
          value={text}
          onChangeText={setText}
          placeholder={tr('Write your email…')}
          placeholderTextColor={t.textFaint}
          multiline
          textAlignVertical="top"
          style={styles.bodyInput}
        />

        {replyTo && (
          <View style={styles.quote}>
            <Text style={styles.quoteHeader}>
              {tr('On {date}, {sender} wrote:', { date: new Date(replyTo.date).toLocaleString(), sender: senderName(replyTo.from) })}
            </Text>
            <Text style={styles.quoteText} numberOfLines={8}>
              {replyTo.snippet || stripHtml(replyTo.subject)}
            </Text>
          </View>
        )}

        <TouchableOpacity onPress={() => setCheckRecipients(v => !v)}><Text style={{ color: t.text }}>{tr('Check recipients')}: {checkRecipients ? tr('On') : tr('Off')}</Text></TouchableOpacity>
          <TouchableOpacity onPress={() => { draftId.current = Crypto.randomUUID(); requestId.current = Crypto.randomUUID(); serverRef.current = undefined; saveDraft(); }}><Text style={{ color: t.accent }}>{tr('Save as new shared draft')}</Text></TouchableOpacity>
          <TouchableOpacity style={styles.draftBtn} onPress={saveDraft} disabled={savingDraft}>
          {savingDraft
            ? <ActivityIndicator color={t.text} />
            : <Text style={styles.draftText}>{tr('Save draft')}</Text>}
        </TouchableOpacity>
      </ScrollView>

      <ActionSheet
        visible={laterOpen}
        title={tr('Send later')}
        onClose={() => setLaterOpen(false)}
        options={scheduleChoices().map((choice) => ({
          label: choice.label,
          detail: choice.at.toLocaleString([], { weekday: 'short', hour: 'numeric', minute: '2-digit' }),
          onPress: () => dispatch(choice.at),
        }))}
      />

      <ActionSheet
        visible={aiOpen}
        title={tr('AI help')}
        onClose={() => setAiOpen(false)}
        options={AI_MODES
          .filter(m => (m.mode === 'reply' ? !!replyTo : true))
          .map((m) => ({
            label: tr(m.label),
            detail: m.needsText && !text.trim() ? tr('write something first') : undefined,
            onPress: () => {
              if (m.needsText && !text.trim()) {
                Alert.alert(tr('Nothing to rewrite'), tr('Write a draft first, then ask AI to improve it.'));
                return;
              }
              runAi(m.mode);
            },
          }))}
      />

      <ActionSheet
        visible={followUpOpen}
        title={tr('Remind me')}
        onClose={() => setFollowUpOpen(false)}
        options={FOLLOW_UP_CHOICES.map((choice) => ({
          label: tr(choice.label),
          detail: choice.days === followUpDays ? '✓' : undefined,
          onPress: () => setFollowUpDays(choice.days),
        }))}
      />
    </KeyboardAvoidingView>
  );
}

function makeStyles(t: Palette, ui: Ui) {
  return StyleSheet.create({
    container: ui.screen,
    headerActions: { flexDirection: 'row', alignItems: 'center', gap: 16 },
    laterBtn: { ...ui.headerAction, color: t.textMuted },
    sendBtn: ui.headerAction,
    fieldRow: {
      flexDirection: 'row',
      alignItems: 'center',
      paddingHorizontal: space.lg,
      paddingVertical: 13,
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderBottomColor: t.border,
      gap: space.md,
    },
    label: { color: t.textFaint, fontSize: 13.5, width: 52 },
    fromValue: { ...ui.body, color: t.textMuted, flex: 1 },
    input: { ...ui.body, flex: 1 },
    ccToggle: { color: t.accent, fontSize: 13.5, fontWeight: '600' },
    draftBtn: {
      ...ui.btnSecondary,
      marginHorizontal: space.lg,
      marginTop: space.md,
      marginBottom: space.xl,
    },
    draftText: ui.btnSecondaryText,
    toolRow: {
      flexDirection: 'row', flexWrap: 'wrap', gap: space.sm,
      paddingHorizontal: space.lg, paddingTop: space.md,
    },
    tool: {
      paddingHorizontal: space.md, paddingVertical: 6, borderRadius: radius.pill,
      backgroundColor: t.bgInput, minHeight: 30, justifyContent: 'center',
    },
    toolText: { color: t.textMuted, fontSize: 13, fontWeight: '600' },
    toolActive: { color: t.accent, fontSize: 13, fontWeight: '600' },
    toolAi: { color: t.ai, fontSize: 13, fontWeight: '600' },
    bodyInput: {
      color: t.text,
      fontSize: 15,
      lineHeight: 23,
      padding: space.lg,
      minHeight: 240,
    },
    quote: {
      marginHorizontal: space.lg,
      paddingLeft: space.md,
      borderLeftWidth: 2,
      borderLeftColor: t.border,
    },
    quoteHeader: { ...ui.caption, marginBottom: 6 },
    quoteText: { color: t.textMuted, fontSize: 13, lineHeight: 20 },
  });
}
