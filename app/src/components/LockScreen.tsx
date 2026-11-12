import { useEffect, useRef, useState } from 'react';
import { View, Text, TouchableOpacity, StyleSheet, AppState } from 'react-native';
import { useTheme } from '../ThemeContext';
import { useTr } from '../i18n';
import { useAppLock } from '../appLock';

/**
 * Covers the app while it is locked, and while it is in the background with
 * the lock on, so the app switcher's snapshot never shows mail.
 *
 * Rendered over the navigator rather than instead of it: unlocking returns
 * to exactly the screen, scroll position, and draft that were open.
 */
export function LockScreen({ coverOnly = false }: { coverOnly?: boolean }) {
  const { t } = useTheme();
  const tr = useTr();
  const unlock = useAppLock(s => s.unlock);
  const [failed, setFailed] = useState(false);
  const prompting = useRef(false);

  const attempt = async () => {
    if (prompting.current || coverOnly) return;
    prompting.current = true;
    try {
      const ok = await unlock(tr('Unlock Hermes'));
      setFailed(!ok);
    } finally {
      prompting.current = false;
    }
  };

  // Ask straight away when the app is in front; a prompt raised while the
  // app is still backgrounding is refused by the OS.
  useEffect(() => {
    if (coverOnly) return;
    if (AppState.currentState === 'active') attempt();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [coverOnly]);

  return (
    <View style={[StyleSheet.absoluteFill, styles.root, { backgroundColor: t.bg }]} accessibilityViewIsModal>
      <Text style={[styles.title, { color: t.text }]}>Hermes</Text>
      {!coverOnly && (
        <>
          <Text style={[styles.body, { color: t.textMuted }]}>{tr('Hermes is locked.')}</Text>
          {failed && <Text style={[styles.body, { color: t.danger }]}>{tr('Not unlocked. Try again.')}</Text>}
          <TouchableOpacity onPress={attempt} style={[styles.button, { backgroundColor: t.accent }]} accessibilityRole="button">
            <Text style={[styles.buttonText, { color: t.accentText }]}>{tr('Unlock')}</Text>
          </TouchableOpacity>
        </>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  root: { alignItems: 'center', justifyContent: 'center', padding: 32, zIndex: 1000, elevation: 1000 },
  title: { fontSize: 28, fontWeight: '700', letterSpacing: -0.5, marginBottom: 12 },
  body: { fontSize: 15, textAlign: 'center', marginBottom: 12 },
  button: { marginTop: 12, paddingHorizontal: 28, paddingVertical: 12, borderRadius: 12 },
  buttonText: { fontSize: 16, fontWeight: '600' },
});
