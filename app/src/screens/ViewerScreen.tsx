import { useEffect, useLayoutEffect, useMemo, useState } from 'react';
import {
  View, Text, ScrollView, StyleSheet, ActivityIndicator, TouchableOpacity,
  useWindowDimensions, Alert, Linking,
} from 'react-native';
import { assessLink, describeRisk } from '../../../shared/linkSafety';
import RenderHtml from 'react-native-render-html';
import type { NativeStackScreenProps } from '@react-navigation/native-stack';
import { api, errorMessage, openAttachment, resolveArchiveFolder } from '../api';
import UnlockKey from '../components/UnlockKey';
import { openWithDeviceKey, shareDecryptedAttachment } from '../deviceOpen';
import { indexDecrypted, forgetIndexed } from '../privateIndex';
import type { DecryptedAttachment } from '../devicePgp';
import { sanitizeEmailHtml, totalBlocked, isAllowedImageSource } from '../emailHtml';
import { useTheme } from '../ThemeContext';
import { avatarColor, radius, space, type Palette } from '../theme';
import type { Ui } from '../ui';
import { ActionSheet } from '../components/ActionSheet';
import { initials, senderName, formatFullDate, stripHtml } from '../utils';
import type { EmailBody, EmailSummary, PgpStatus, ThreadSummary } from '../types';
import type { RootStackParamList } from '../navigation';
import { useTr, tr as translate, useLanguageStore } from '../i18n';

// Quick snooze choices (mirrors the desktop viewer).
function snoozeChoices(): { label: string; until: Date }[] {
  const now = new Date();
  const at = (base: Date, h: number) => { const d = new Date(base); d.setHours(h, 0, 0, 0); return d; };
  const tomorrow = at(new Date(now.getTime() + 86400000), 8);
  const nextWeek = (() => { const d = at(now, 8); const add = ((1 - d.getDay()) + 7) % 7 || 7; d.setDate(d.getDate() + add); return d; })();
  return [
    { label: translate('Later today'), until: new Date(now.getTime() + 3 * 3600 * 1000) },
    { label: translate('Tomorrow'), until: tomorrow },
    { label: translate('This weekend'), until: (() => { const d = at(now, 9); const add = ((6 - d.getDay()) + 7) % 7 || 7; d.setDate(d.getDate() + add); return d; })() },
    { label: translate('Next week'), until: nextWeek },
  ];
}

type Props = NativeStackScreenProps<RootStackParamList, 'Viewer'>;

/**
 * The id the server can fetch the whole conversation by: Gmail and Outlook
 * have conversation ids; an IMAP thread is named by its root Message-ID.
 */
function serverThreadId(email: EmailSummary): string | null {
  if (!email.threadId) return null;
  if (email.gmailId || email.outlookId) return email.threadId;
  if (email.uid && /^<[^<>\s]+>$/.test(email.threadId)) return email.threadId;
  return null;
}

export default function ViewerScreen({ navigation, route }: Props) {
  const { account, email: listedEmail } = route.params;
  const { width } = useWindowDimensions();
  const { t, ui } = useTheme();
  const styles = useMemo(() => makeStyles(t, ui), [t, ui]);
  const tr = useTr();

  // Links: open ordinary ones directly; stop before one whose text or address
  // is built to mislead, and say what it really opens. The sanitizer stamps
  // each link with its visible text, which the renderer does not pass here.
  const renderersProps = useMemo(() => ({
    a: {
      onPress: (_event: unknown, href: string, attribs: Record<string, string>) => {
        const open = () => { Linking.openURL(href).catch(() => {}); };
        const assessment = assessLink(href, attribs['data-link-text'] || '');
        if (!assessment.risks.length) return open();
        const reasons = assessment.risks.map(risk => describeRisk(risk, assessment, tr));
        Alert.alert(
          tr('This link may not go where it says'),
          [...reasons, `${tr('It opens:')} ${href}`].join('\n\n'),
          [
            { text: tr('Cancel'), style: 'cancel' },
            { text: tr('Open anyway'), style: 'destructive', onPress: open },
          ],
        );
      },
    },
  }), [tr]);

  const [body, setBody] = useState<EmailBody | null>(null);
  // Bumped after unlocking an OpenPGP key, to open the message again.
  const [reloadKey, setReloadKey] = useState(0);
  // Attachments decrypted on this phone, held in memory only.
  const [deviceAttachments, setDeviceAttachments] = useState<DecryptedAttachment[] | null>(null);
  // An encrypted message's real subject is inside the encrypted part; the
  // list only ever saw "[...]". Everything below (header, reply, forward)
  // reads the subject from here.
  const email = useMemo(
    () => (body?.pgp?.encrypted && typeof body.subject === 'string' ? { ...listedEmail, subject: body.subject } : listedEmail),
    [listedEmail, body],
  );
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [starred, setStarred] = useState(!!email.starred);
  // Remote images stay blocked until the reader asks for them — loading one
  // confirms the address is live and hands the sender an IP and a timestamp.
  const [showRemoteImages, setShowRemoteImages] = useState(false);
  const [openingAttachment, setOpeningAttachment] = useState<number | null>(null);
  const [snoozeOpen, setSnoozeOpen] = useState(false);

  // AI. The desktop reader has had smart replies and thread summary for a
  // while; a phone screen is where they earn the most, because scrolling a long
  // message to find the ask is the expensive part.
  const [aiReady, setAiReady] = useState(false);
  const [replies, setReplies] = useState<string[]>([]);
  const [repliesLoading, setRepliesLoading] = useState(false);
  const [summary, setSummary] = useState<ThreadSummary | null>(null);
  const [summaryLoading, setSummaryLoading] = useState(false);

  // The rest of the conversation, oldest first. The phone showed one message
  // at a time; a reply without what it answers is half a conversation.
  const [thread, setThread] = useState<{ summary: EmailSummary; body: EmailBody }[]>([]);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());

  const sanitized = useMemo(
    () => (body?.html ? sanitizeEmailHtml(body.html, showRemoteImages) : null),
    [body?.html, showRemoteImages],
  );

  useEffect(() => {
    let active = true;
    (async () => {
      try {
        let b = await api.getBody(account.id, email.id, email.folder);
        let decrypted: DecryptedAttachment[] | null = null;
        // The backend could not open it: maybe the key is on this phone.
        if (b.pgp?.encrypted && !b.pgp.decrypted) {
          try {
            const local = await openWithDeviceKey(account.id, email.id, email.folder, b);
            if (local && 'locked' in local) {
              b = { ...b, pgp: { ...b.pgp, encrypted: true, locked: true, onDevice: true, error: tr('Your encryption key on this phone is locked. Enter its passphrase to read this message.') } };
            } else if (local) {
              b = local.body;
              decrypted = local.attachments;
              // So a later search on this phone can find what the server cannot.
              indexDecrypted({ ...email, accountId: email.accountId || account.id }, local.body).catch(() => {});
            }
          } catch (err) {
            b = { ...b, pgp: { ...b.pgp, encrypted: true, error: errorMessage(err) } };
          }
        }
        if (active) { setBody(b); setDeviceAttachments(decrypted); }
        // Online reads are marked by the server; retain an offline read for later.
        if ((b as EmailBody & { offline?: boolean }).offline) api.markRead(account.id, email.id, email.folder).catch(() => {});
      } catch (err) {
        if (active) setError(errorMessage(err));
      } finally {
        if (active) setLoading(false);
      }
    })();
    return () => { active = false; };
  }, [account.id, email.id, email.folder, reloadKey]);

  useEffect(() => {
    const threadId = serverThreadId(email);
    if (!threadId) { setThread([]); return; }
    let active = true;
    api.getThread(account.id, threadId, email.folder)
      .then((items) => { if (active) setThread(items.filter((item) => item.summary.id !== email.id)); })
      .catch(() => { if (active) setThread([]); });
    return () => { active = false; };
  }, [account.id, email.id]);

  useEffect(() => {
    api.aiSettings()
      .then(({ configured }) => setAiReady(configured))
      .catch(() => setAiReady(false));
  }, []);

  const plainBody = () => body?.text || (body?.html ? stripHtml(body.html) : '') || email.snippet || '';

  /**
   * Ask before decrypted text leaves for the AI provider. A message decrypted
   * on this phone was never seen by the server at all; an AI request would
   * send it there, and on to a third party, in plaintext.
   */
  const confirmAi = (action: string, includeThread = false): Promise<boolean> => {
    const threadEncrypted = includeThread && thread.some(item => item.body.pgp?.encrypted);
    if (!body?.pgp?.encrypted && !threadEncrypted) return Promise.resolve(true);
    const message = body?.pgp?.onDevice
      ? tr('This message was decrypted on this phone, so your server has never seen it. {action} sends its text to your server and on to the AI provider.', { action })
      : tr('This conversation includes a message that was sent to you encrypted. {action} sends its decrypted text to the AI provider, outside the encryption.', { action });
    return new Promise(resolve => {
      Alert.alert(tr('Send decrypted mail to the AI provider?'), message, [
        { text: tr('Cancel'), style: 'cancel', onPress: () => resolve(false) },
        { text: tr('Send to AI'), style: 'destructive', onPress: () => resolve(true) },
      ], { cancelable: true, onDismiss: () => resolve(false) });
    });
  };

  const uiLanguage = useLanguageStore(s => s.language);
  const [translation, setTranslation] = useState<{ subject: string; text: string; truncated: boolean } | null>(null);
  const [translating, setTranslating] = useState(false);
  useEffect(() => { setTranslation(null); }, [email.id]);

  const translateMessage = async () => {
    if (translation) { setTranslation(null); return; }
    const text = plainBody();
    if (!text.trim()) return;
    if (!(await confirmAi(tr('Translating')))) return;
    setTranslating(true);
    try {
      setTranslation(await api.translate({ subject: email.subject, text, target: uiLanguage }));
    } catch (err) {
      Alert.alert(tr('Could not translate this message'), errorMessage(err));
    } finally {
      setTranslating(false);
    }
  };

  const loadReplies = async () => {
    if (!(await confirmAi(tr('Suggesting replies')))) return;
    setRepliesLoading(true);
    try {
      setReplies(await api.smartReplies({ from: email.from, subject: email.subject, body: plainBody() }));
    } catch (err) {
      Alert.alert(tr('Could not suggest replies'), errorMessage(err));
    } finally {
      setRepliesLoading(false);
    }
  };

  const loadSummary = async () => {
    if (!(await confirmAi(tr('Summarising this conversation'), true))) return;
    setSummaryLoading(true);
    try {
      // The whole conversation when there is one — "summarise" on a reply
      // used to summarise just the reply.
      const earlier = thread.map((item) => ({
        from: item.body.from || item.summary.from,
        date: item.body.date || item.summary.date,
        body: (item.body.text || (item.body.html ? stripHtml(item.body.html) : '')).slice(0, 4000),
      }));
      setSummary(await api.threadSummary({
        subject: email.subject,
        messages: [...earlier, { from: email.from, date: body?.date || email.date, body: plainBody() }],
      }));
    } catch (err) {
      Alert.alert(tr('Could not summarise'), errorMessage(err));
    } finally {
      setSummaryLoading(false);
    }
  };

  const toggleStar = async () => {
    const next = !starred;
    setStarred(next);
    try {
      await api.star(account.id, email.id, next, email.folder);
    } catch {
      setStarred(!next);
    }
  };

  const remove = () => {
    Alert.alert(tr('Delete email'), tr('Move this email to trash?'), [
      { text: tr('Cancel'), style: 'cancel' },
      {
        text: tr('Delete'),
        style: 'destructive',
        onPress: async () => {
          try {
            await api.delete(account.id, email.id, email.folder);
            forgetIndexed(email.accountId || account.id, email.id);
            navigation.goBack();
          } catch (err) {
            Alert.alert(tr('Error'), errorMessage(err));
          }
        },
      },
    ]);
  };

  const markUnread = async () => {
    try {
      await api.markUnread(account.id, email.id, email.folder);
      navigation.goBack();
    } catch (err) {
      Alert.alert(tr('Error'), errorMessage(err));
    }
  };

  const archive = async () => {
    try {
      const folders = await api.getFolders(account.id);
      await api.move(account.id, email.id, resolveArchiveFolder(folders), email.folder);
      navigation.goBack();
    } catch (err) {
      Alert.alert(tr('Error'), errorMessage(err));
    }
  };

  // Muting sends later replies in this conversation straight to the archive,
  // silently, on the server — so it holds on every device.
  const mute = () => {
    const threadId = email.threadId;
    if (!threadId) return;
    Alert.alert(tr('Mute this conversation?'), tr('New replies will skip the inbox and never notify. Unmute any time from the desktop settings.'), [
      { text: tr('Cancel'), style: 'cancel' },
      {
        text: tr('Mute'),
        onPress: async () => {
          try {
            await api.mute(account.id, threadId, email.subject);
            if ((email.folder || 'INBOX') === 'INBOX') await archive();
            else navigation.goBack();
          } catch (err) {
            Alert.alert(tr('Error'), errorMessage(err));
          }
        },
      },
    ]);
  };

  const applySnooze = async (until: Date) => {
    try {
      await api.snooze(account.id, email.id, until.toISOString(), email, email.folder);
      navigation.goBack();
    } catch (err) {
      Alert.alert(tr('Error'), errorMessage(err));
    }
  };

  const forward = () => {
    navigation.navigate('Compose', { sensitive: !!body?.pgp?.encrypted,
      account,
      prefill: {
        subject: `Fwd: ${email.subject.replace(/^fwd:\s*/i, '')}`,
        body: `\n\n---------- ${tr('Forwarded message')} ----------\n${tr('From')}: ${email.from}\n${tr('Subject')}: ${email.subject}\n\n${plainBody()}`,
      },
    });
  };

  useLayoutEffect(() => {
    navigation.setOptions({
      headerRight: () => (
        <View style={styles.headerActions}>
          <TouchableOpacity onPress={toggleStar} hitSlop={8} accessibilityLabel={starred ? tr('Unstar') : tr('Star')}>
            <Text style={[styles.star, starred && styles.starOn]}>{starred ? '★' : '☆'}</Text>
          </TouchableOpacity>
          <TouchableOpacity onPress={markUnread} hitSlop={8} accessibilityLabel={tr('Mark unread')}>
            <Text style={styles.headerIcon}>✉︎</Text>
          </TouchableOpacity>
          {email.threadId ? (
            <TouchableOpacity onPress={mute} hitSlop={8} accessibilityLabel={tr('Mute conversation')}>
              <Text style={styles.headerIcon}>🔕</Text>
            </TouchableOpacity>
          ) : null}
          <TouchableOpacity onPress={remove} hitSlop={8} accessibilityLabel={tr('Delete')}>
            <Text style={styles.trash}>🗑</Text>
          </TouchableOpacity>
        </View>
      ),
    });
  }, [navigation, starred, body, styles, tr]);

  return (
    <>
      <ScrollView style={styles.container} contentContainerStyle={{ paddingBottom: 40 }}>
        <View style={styles.header}>
          <Text style={styles.subject}>{email.subject || tr('(no subject)')}</Text>
          <View style={styles.fromRow}>
            <View style={[styles.avatar, { backgroundColor: avatarColor(email.from) }]}>
              <Text style={styles.avatarText}>{initials(email.from)}</Text>
            </View>
            <View style={{ flex: 1 }}>
              <Text style={styles.fromName}>{senderName(email.from)}</Text>
              <Text style={styles.date}>{formatFullDate(body?.date || email.date)}</Text>
            </View>
          </View>
        </View>

        {loading ? (
          <ActivityIndicator color={t.accent} style={{ marginTop: 40 }} size="large" />
        ) : error ? (
          <Text style={styles.error}>{error}</Text>
        ) : (
          <>
            {aiReady && (
              <View style={styles.aiBar}>
                <TouchableOpacity
                  style={styles.aiChip}
                  onPress={loadSummary}
                  disabled={summaryLoading}
                >
                  {summaryLoading
                    ? <ActivityIndicator color={t.ai} size="small" />
                    : <Text style={styles.aiChipText}>✦ {tr('Summarise thread')}</Text>}
                </TouchableOpacity>
                <TouchableOpacity
                  style={styles.aiChip}
                  onPress={loadReplies}
                  disabled={repliesLoading}
                >
                  {repliesLoading
                    ? <ActivityIndicator color={t.ai} size="small" />
                    : <Text style={styles.aiChipText}>✦ {tr('Suggest replies')}</Text>}
                </TouchableOpacity>
                <TouchableOpacity
                  style={styles.aiChip}
                  onPress={translateMessage}
                  disabled={translating}
                  accessibilityLabel={translation ? tr('Hide translation') : tr('Translate')}
                >
                  {translating
                    ? <ActivityIndicator color={t.ai} size="small" />
                    : <Text style={styles.aiChipText}>✦ {translation ? tr('Hide translation') : tr('Translate')}</Text>}
                </TouchableOpacity>
              </View>
            )}

            {translation && (
              <View style={styles.aiCard}>
                <Text style={styles.aiCardTitle}>{tr('Translated by AI')}</Text>
                {!!translation.subject && <Text style={[styles.aiCardBody, { fontWeight: '600', marginBottom: space.sm }]}>{translation.subject}</Text>}
                <Text style={styles.aiCardBody} selectable>{translation.text}</Text>
                {translation.truncated && <Text style={[styles.privacyText, { marginTop: space.sm }]}>{tr('Only the first part of this long message was translated.')}</Text>}
              </View>
            )}

            {thread.length > 0 && (
              <View style={styles.thread}>
                <Text style={styles.threadTitle}>{tr('Earlier in this conversation')} ({thread.length})</Text>
                {thread.map(({ summary: item, body: prior }) => {
                  const open = expanded.has(item.id);
                  return (
                    <TouchableOpacity
                      key={item.id}
                      style={styles.threadItem}
                      activeOpacity={0.7}
                      onPress={() => setExpanded((prev) => {
                        const next = new Set(prev);
                        if (next.has(item.id)) next.delete(item.id); else next.add(item.id);
                        return next;
                      })}
                      accessibilityRole="button"
                      accessibilityState={{ expanded: open }}
                    >
                      <View style={styles.threadHead}>
                        <Text style={styles.threadFrom} numberOfLines={1}>{senderName(prior.from || item.from)}</Text>
                        <Text style={styles.threadDate}>{formatFullDate(prior.date || item.date)}</Text>
                      </View>
                      <Text style={styles.threadText} numberOfLines={open ? undefined : 2} selectable={open}>
                        {prior.text || (prior.html ? stripHtml(prior.html) : item.snippet || '')}
                      </Text>
                    </TouchableOpacity>
                  );
                })}
              </View>
            )}

            {summary && (
              <View style={styles.aiCard}>
                <Text style={styles.aiCardTitle}>{tr('AI thread summary')}</Text>
                <Text style={styles.aiCardBody}>{summary.summary}</Text>
                {summary.keyPoints.length > 0 && (
                  <>
                    <Text style={styles.aiCardHeading}>{tr('Key points')}</Text>
                    {summary.keyPoints.map((point, i) => (
                      <Text key={i} style={styles.aiBullet}>• {point}</Text>
                    ))}
                  </>
                )}
                {summary.actionItems.length > 0 && (
                  <>
                    <Text style={styles.aiCardHeading}>{tr('Action items')}</Text>
                    {summary.actionItems.map((item, i) => (
                      <Text key={i} style={styles.aiBullet}>• {item}</Text>
                    ))}
                  </>
                )}
              </View>
            )}

            {replies.length > 0 && (
              <View style={styles.replyRow}>
                {replies.map((reply, i) => (
                  <TouchableOpacity
                    key={i}
                    style={styles.replyChip}
                    onPress={() => navigation.navigate('Compose', { sensitive: !!body?.pgp?.encrypted,
                      account,
                      replyTo: email,
                      prefill: { body: reply },
                    })}
                  >
                    <Text style={styles.replyChipText}>{reply}</Text>
                  </TouchableOpacity>
                ))}
              </View>
            )}

            {!!body?.pgp && (body.pgp.encrypted || body.pgp.signed) && (
              <View style={[styles.privacyNotice, { borderColor: pgpTone(body.pgp) === 'bad' ? t.danger : pgpTone(body.pgp) === 'good' ? t.success : t.border }]}>
                <Text
                  style={[styles.privacyText, { color: pgpTone(body.pgp) === 'bad' ? t.danger : pgpTone(body.pgp) === 'good' ? t.success : t.textMuted }]}
                  accessibilityRole="text"
                >
                  {pgpLine(body.pgp, tr)}
                </Text>
                {body.pgp.locked && <UnlockKey device={!!body.pgp.onDevice} onUnlocked={() => setReloadKey(n => n + 1)} />}
              </View>
            )}

            {body?.pgp?.partial && (
              <View style={[styles.privacyNotice, { borderColor: t.danger, borderWidth: StyleSheet.hairlineWidth }]} accessibilityRole="alert">
                <Text style={[styles.privacyText, { color: t.danger }]}>
                  {body.pgp.encrypted
                    ? tr('Only part of this message was encrypted. What is shown is the encrypted part; the rest is set apart below, and it could have been read or changed on the way.')
                    : tr('Only part of this message is signed. The badge covers what is shown here; the rest is set apart below, and the signature says nothing about it.')}
                </Text>
              </View>
            )}

            {(() => {
              const keyEvent = body?.keyEvent || body?.pgp?.learned;
              if (keyEvent?.changed) {
                return (
                  <View style={[styles.privacyNotice, { borderColor: t.danger, borderWidth: StyleSheet.hairlineWidth }]} accessibilityRole="alert">
                    <Text style={[styles.privacyText, { color: t.danger }]}>
                      {tr('{sender} is now advertising a different encryption key. Hermes kept the one you had. Confirm with them before trusting the new key.', { sender: keyEvent.changed })}
                    </Text>
                  </View>
                );
              }
              if (keyEvent?.learned) {
                return (
                  <View style={styles.privacyNotice}>
                    <Text style={styles.privacyText}>
                      {tr('Hermes saved the encryption key {sender} publishes in their mail, so you can now send them encrypted messages.', { sender: keyEvent.learned })}
                    </Text>
                  </View>
                );
              }
              return null;
            })()}

            {sanitized ? (
              <View style={styles.bodyWrap}>
                {totalBlocked(sanitized.blocked) > 0 && (
                  <View style={styles.privacyNotice}>
                    <Text style={styles.privacyText}>
                      {[
                        sanitized.blocked.pixels
                          ? tr(sanitized.blocked.pixels === 1 ? '{count} tracking pixel removed' : '{count} tracking pixels removed', { count: sanitized.blocked.pixels })
                          : null,
                        sanitized.blocked.images
                          ? tr(sanitized.blocked.images === 1 ? '{count} remote image blocked' : '{count} remote images blocked', { count: sanitized.blocked.images })
                          : null,
                      ].filter(Boolean).join(' · ')}
                    </Text>
                    {sanitized.blocked.images > 0 && (
                      <TouchableOpacity onPress={() => setShowRemoteImages(true)} hitSlop={8}>
                        <Text style={styles.privacyAction}>{tr('Show images')}</Text>
                      </TouchableOpacity>
                    )}
                  </View>
                )}
                <RenderHtml
                  contentWidth={width - 32}
                  source={{ html: sanitized.html }}
                  ignoreDomNode={node => 'name' in node && node.name === 'img' && 'attribs' in node && !isAllowedImageSource((node.attribs as Record<string, string>).src || '', showRemoteImages)}
                  baseStyle={{ color: t.text, fontSize: 15, lineHeight: 22 }}
                  tagsStyles={{
                    a: { color: t.accent },
                    p: { marginVertical: 6 },
                  }}
                  defaultTextProps={{ selectable: true }}
                  renderersProps={renderersProps}
                />
              </View>
            ) : body?.text ? (
              <Text style={styles.plainBody} selectable>{body.text}</Text>
            ) : (
              <Text style={styles.error}>{tr('No content')}</Text>
            )}

            {/* Whatever sat outside a partly protected block, kept apart from
                the protected content the badge vouches for. */}
            {body?.pgp?.partial && !!body.unprotectedText && (
              <View style={[styles.privacyNotice, styles.unprotectedBox, { borderColor: t.danger }]}>
                <Text style={[styles.privacyText, { color: t.danger, fontWeight: '600' }]}>
                  {body.pgp.encrypted ? tr('Text that was not encrypted') : tr('Text that is not covered by the signature')}
                </Text>
                <Text style={[styles.plainBody, { padding: 0, color: t.textMuted }]} selectable>{body.unprotectedText}</Text>
              </View>
            )}
          </>
        )}

        {body?.attachments && body.attachments.length > 0 && (
          <View style={styles.attachments}>
            <Text style={styles.attachTitle}>{tr('Attachments ({count})', { count: body.attachments.length })}</Text>
            {body.attachments.map((a, i) => (
              <TouchableOpacity
                key={i}
                style={styles.attachRow}
                disabled={openingAttachment === i}
                // Opened through a single-use ticket rather than a URL carrying
                // the API token — see openAttachment.
                onPress={async () => {
                  setOpeningAttachment(i);
                  try {
                    // Decrypted on this phone: the bytes are here, never on the server.
                    if (deviceAttachments?.[i]) await shareDecryptedAttachment(deviceAttachments[i]);
                    else await openAttachment(email.accountId, email.id, i, a.filename, email.folder, !!body?.pgp);
                  } catch (err) {
                    Alert.alert(tr('Could not open attachment'), errorMessage(err));
                  } finally {
                    setOpeningAttachment(null);
                  }
                }}
              >
                <Text style={styles.attachName} numberOfLines={1}>📎 {a.filename}</Text>
                <Text style={styles.attachSize}>
                  {openingAttachment === i ? tr('Opening…') : `${Math.round((a.size || 0) / 1024)} KB`}
                </Text>
              </TouchableOpacity>
            ))}
          </View>
        )}

        <View style={styles.actionBar}>
          <TouchableOpacity
            style={styles.replyBtn}
            onPress={() => navigation.navigate('Compose', { sensitive: !!body?.pgp?.encrypted, account, replyTo: email })}
          >
            <Text style={styles.replyText}>{tr('Reply')}</Text>
          </TouchableOpacity>
          <TouchableOpacity style={styles.secondaryBtn} onPress={forward}>
            <Text style={styles.secondaryText}>{tr('Forward')}</Text>
          </TouchableOpacity>
          <TouchableOpacity style={styles.secondaryBtn} onPress={() => setSnoozeOpen(true)}>
            <Text style={styles.secondaryText}>{tr('Snooze')}</Text>
          </TouchableOpacity>
          <TouchableOpacity style={styles.secondaryBtn} onPress={archive}>
            <Text style={styles.secondaryText}>{tr('Archive')}</Text>
          </TouchableOpacity>
        </View>
      </ScrollView>

      {/*
        A sheet, not Alert.alert. Android maps alert buttons onto the three
        native slots (neutral/negative/positive) and silently drops the rest, so
        four snooze choices plus Cancel lost a button on every Android device.
      */}
      <ActionSheet
        visible={snoozeOpen}
        title={tr('Snooze until')}
        onClose={() => setSnoozeOpen(false)}
        options={snoozeChoices().map((choice) => ({
          label: choice.label,
          detail: choice.until.toLocaleString([], { weekday: 'short', hour: 'numeric', minute: '2-digit' }),
          onPress: () => applySnooze(choice.until),
        }))}
      />
    </>
  );
}

function makeStyles(t: Palette, ui: Ui) {
  return StyleSheet.create({
    container: ui.screen,
    headerActions: { flexDirection: 'row', gap: 18, alignItems: 'center' },
    star: { color: t.textMuted, fontSize: 22 },
    starOn: { color: t.accent },
    headerIcon: { color: t.textMuted, fontSize: 18 },
    trash: { fontSize: 18 },

    header: {
      paddingHorizontal: space.lg,
      paddingTop: space.lg,
      paddingBottom: space.lg,
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderBottomColor: t.border,
    },
    subject: { color: t.text, fontSize: 21, fontWeight: '700', letterSpacing: -0.4, marginBottom: space.lg, lineHeight: 27 },
    fromRow: { flexDirection: 'row', alignItems: 'center', gap: space.md },
    avatar: { width: 40, height: 40, borderRadius: radius.pill, alignItems: 'center', justifyContent: 'center' },
    avatarText: { color: '#fff', fontWeight: '600', fontSize: 14 },
    fromName: { ...ui.bodyStrong },
    date: { ...ui.caption, marginTop: 2 },

    thread: { marginHorizontal: space.lg, marginTop: space.md, gap: space.sm },
    threadTitle: { ...ui.overline },
    threadItem: {
      backgroundColor: t.bgInput,
      borderColor: t.border, borderWidth: StyleSheet.hairlineWidth,
      borderRadius: radius.md,
      paddingHorizontal: space.md, paddingVertical: 10,
    },
    threadHead: { flexDirection: 'row', justifyContent: 'space-between', gap: space.sm, marginBottom: 4 },
    threadFrom: { ...ui.bodyStrong, flex: 1, fontSize: 13.5 },
    threadDate: { ...ui.caption },
    threadText: { ...ui.secondary, lineHeight: 19 },

    aiBar: { flexDirection: 'row', gap: space.sm, paddingHorizontal: space.lg, paddingTop: space.md },
    aiChip: {
      flexDirection: 'row', alignItems: 'center', justifyContent: 'center',
      backgroundColor: t.bgInput,
      borderColor: t.border, borderWidth: StyleSheet.hairlineWidth,
      borderRadius: radius.pill,
      paddingHorizontal: space.md, paddingVertical: 7,
      minHeight: 32,
    },
    aiChipText: { color: t.ai, fontSize: 12.5, fontWeight: '600' },

    aiCard: {
      marginHorizontal: space.lg, marginTop: space.md,
      backgroundColor: t.bgElevated,
      borderColor: t.border, borderWidth: StyleSheet.hairlineWidth,
      borderRadius: radius.lg,
      padding: space.lg,
    },
    aiCardTitle: { ...ui.overline, color: t.ai, marginBottom: space.sm },
    aiCardBody: { ...ui.body, lineHeight: 21 },
    aiCardHeading: { ...ui.overline, marginTop: space.md, marginBottom: space.xs },
    aiBullet: { ...ui.secondary, lineHeight: 20 },

    replyRow: { flexDirection: 'row', flexWrap: 'wrap', gap: space.sm, paddingHorizontal: space.lg, paddingTop: space.md },
    replyChip: {
      backgroundColor: t.accentSoft,
      borderRadius: radius.pill,
      paddingHorizontal: space.md, paddingVertical: 8,
    },
    replyChipText: { color: t.text, fontSize: 13 },

    bodyWrap: { paddingHorizontal: space.lg, paddingTop: space.lg },
    privacyNotice: {
      flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between',
      gap: space.sm, marginBottom: space.md,
      backgroundColor: t.bgInput, borderRadius: radius.md,
      paddingHorizontal: space.md, paddingVertical: 9,
    },
    privacyText: { color: t.textMuted, fontSize: 12, flexShrink: 1 },
    unprotectedBox: { flexDirection: 'column', alignItems: 'flex-start', borderWidth: StyleSheet.hairlineWidth, marginHorizontal: space.lg },
    privacyAction: { color: t.accent, fontSize: 12, fontWeight: '600' },
    plainBody: { color: t.text, fontSize: 15, lineHeight: 23, padding: space.lg },
    error: { ...ui.secondary, textAlign: 'center', marginTop: 40 },

    attachments: {
      marginHorizontal: space.lg,
      marginTop: space.xl,
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: t.border,
      paddingTop: space.lg,
    },
    attachTitle: { ...ui.overline, marginBottom: space.md },
    attachRow: {
      flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center',
      backgroundColor: t.bgInput,
      borderColor: t.border,
      borderWidth: StyleSheet.hairlineWidth,
      borderRadius: radius.md,
      paddingHorizontal: space.md, paddingVertical: 11,
      marginBottom: space.sm, gap: space.sm,
    },
    attachName: { color: t.text, fontSize: 13.5, flex: 1 },
    attachSize: { ...ui.caption },

    actionBar: { flexDirection: 'row', flexWrap: 'wrap', gap: space.sm, paddingHorizontal: space.lg, paddingTop: space.lg },
    replyBtn: ui.btnPrimary,
    replyText: ui.btnPrimaryText,
    secondaryBtn: ui.btnSecondary,
    secondaryText: ui.btnSecondaryText,
  });
}

/** good: decrypted or verified. bad: cannot open, or a signature to distrust. */
function pgpTone(pgp: PgpStatus): 'good' | 'bad' | 'neutral' {
  if (pgp.encrypted && !pgp.decrypted) return 'bad';
  if (pgp.status === 'bad' || pgp.status === 'mismatch') return 'bad';
  if (pgp.status === 'verified') return 'good';
  return 'neutral';
}

function pgpLine(pgp: PgpStatus, tr: (key: string, params?: Record<string, string | number>) => string): string {
  if (pgp.encrypted && !pgp.decrypted) return pgp.error || tr('This message is encrypted, and none of your keys can open it.');
  if (pgp.status === 'bad') return tr('The signature on this message does not match its content. It may have been altered.');
  if (pgp.status === 'mismatch') return tr('This message is signed with a key that belongs to {signer}, not the sender. Treat it with suspicion.', { signer: pgp.signer || tr('someone else') });
  const parts = [];
  if (pgp.encrypted) parts.push(tr('Encrypted'));
  if (pgp.status === 'verified') parts.push(tr('Signed by {signer}. Key fingerprint: {fingerprint}', { signer: pgp.signer || '', fingerprint: (pgp.fingerprint || '').replace(/(.{4})/g, '$1 ').trim() }));
  else if (pgp.status === 'unknown-key') parts.push(tr('Unverified signature'));
  return parts.join(' · ');
}
