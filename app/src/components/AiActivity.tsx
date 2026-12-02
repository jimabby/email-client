import { useEffect, useState } from 'react';
import { View, Text, TouchableOpacity } from 'react-native';
import { api } from '../api';
import { useTheme } from '../ThemeContext';
export function AiActivity() {
  const { t } = useTheme(); const [items, setItems] = useState<any[]>([]); const [error, setError] = useState('');
  const refresh = () => api.aiActivity().then(setItems).catch(e => setError(String(e)));
  useEffect(() => { refresh(); }, []);
  return <View style={{ marginTop: 24, gap: 12 }}><Text style={{ color: t.text, fontSize: 18, fontWeight: '600' }}>AI activity</Text><Text style={{ color: t.textMuted }}>Provider requests, without email content, prompts, replies, or keys.</Text><TouchableOpacity onPress={refresh}><Text style={{ color: t.accent }}>Refresh history</Text></TouchableOpacity>{!!error && <Text style={{ color: t.danger }}>{error}</Text>}{!items.length && <Text style={{ color: t.textMuted }}>No AI requests recorded.</Text>}{items.slice(0, 30).map(i => <View key={i.id}><Text style={{ color: t.text }}>{i.feature} · {i.status}</Text><Text style={{ color: t.textMuted }}>{i.provider} · {i.model} · {i.characters} characters · {new Date(i.at).toLocaleString()}</Text></View>)}{!!items.length && <TouchableOpacity onPress={() => api.clearAiActivity().then(refresh).catch(e => setError(String(e)))}><Text style={{ color: t.danger }}>Clear history</Text></TouchableOpacity>}</View>;
}
