import { useEffect, useState } from 'react';
import { Text, View, TouchableOpacity } from 'react-native';
import { mailboxActions } from '../mailboxActions';
import type { MailboxAction } from '../../../shared/mailboxQueue';
import { useTheme } from '../ThemeContext';
export function MailboxActivity() {
  const { t } = useTheme(); const [items, setItems] = useState<MailboxAction[]>([]); const [error, setError] = useState('');
  useEffect(() => { const refresh = () => { mailboxActions.list().then(setItems).catch(e => setError(String(e))); }; refresh(); return mailboxActions.subscribe(refresh); }, []);
  return <View style={{ padding: 16, gap: 12 }}>
    <Text style={{ color: t.text, fontSize: 18, fontWeight: '600' }}>Mailbox activity</Text>
    <Text style={{ color: t.textMuted }}>Actions sync after ten seconds. Undo while waiting; refresh your mailbox after a conflict.</Text>
    {!!error && <Text style={{ color: t.danger }}>{error}</Text>}
    {items.filter(i => i.status !== 'done').map(i => <View key={i.id} style={{ gap: 8 }}><Text style={{ color: t.text }}>{i.kind} · {i.folder} · {i.status}</Text>{!!i.error && <Text style={{ color: t.danger }}>{i.error}</Text>}{i.status !== 'sending' && <TouchableOpacity style={{ paddingVertical: 10 }} onPress={() => mailboxActions.dismiss(i.id).catch(e => setError(String(e)))}><Text style={{ color: t.accent }}>{i.status === 'pending' ? 'Undo' : 'Dismiss'}</Text></TouchableOpacity>}</View>)}
  </View>;
}
