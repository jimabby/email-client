import { create } from 'zustand';
import * as SecureStore from 'expo-secure-store';
import * as LocalAuthentication from 'expo-local-authentication';

/**
 * App lock: Face ID, fingerprint, or the device passcode before mail shows.
 *
 * This phone can hold OpenPGP private keys, an encrypted offline copy of
 * mail, and a token for the whole backend. A phone that is unlocked and
 * handed over (or picked up from a desk) otherwise shows all of it.
 *
 * The setting lives in SecureStore rather than AsyncStorage, so turning the
 * lock off is not a matter of editing a plain preferences file. Turning it
 * off also requires authenticating.
 *
 * What it does not do: protect against someone who can unlock the phone
 * itself with its passcode — the OS fallback accepts that by design — or
 * encrypt anything further. The data at rest is already encrypted; this
 * controls who sees it on screen.
 */

const SETTINGS_KEY = 'hermes-app-lock';

export const GRACE_OPTIONS = [0, 60, 300] as const;
export type GraceSeconds = (typeof GRACE_OPTIONS)[number];

interface LockSettings { enabled: boolean; graceSeconds: GraceSeconds }

/** Should returning to the app after `awayMs` in the background lock it? */
export function shouldLockAfter(awayMs: number, graceSeconds: number): boolean {
  return awayMs >= graceSeconds * 1000;
}

async function readSettings(): Promise<LockSettings> {
  try {
    const raw = JSON.parse((await SecureStore.getItemAsync(SETTINGS_KEY)) || '{}');
    return {
      enabled: raw.enabled === true,
      graceSeconds: (GRACE_OPTIONS as readonly number[]).includes(raw.graceSeconds) ? raw.graceSeconds : 0,
    };
  } catch {
    return { enabled: false, graceSeconds: 0 };
  }
}

async function writeSettings(settings: LockSettings) {
  await SecureStore.setItemAsync(SETTINGS_KEY, JSON.stringify(settings));
}

/**
 * Whether the lock is switched on, read straight from storage without touching
 * the lock's state (calling load() again would re-lock an unlocked app). Push
 * registration uses it: a locked phone should not show mail on its lock screen.
 */
export async function appLockEnabled(): Promise<boolean> {
  return (await readSettings()).enabled;
}

/** Can this device authenticate at all (biometrics or a passcode)? */
export async function lockAvailable(): Promise<boolean> {
  try {
    return (await LocalAuthentication.getEnrolledLevelAsync()) !== LocalAuthentication.SecurityLevel.NONE;
  } catch {
    return false;
  }
}

// The system prompt itself moves the app out of 'active' on iOS. Transitions
// while it is up must not count as leaving the app.
let authenticating = false;

export async function authenticate(prompt: string): Promise<boolean> {
  authenticating = true;
  try {
    const result = await LocalAuthentication.authenticateAsync({ promptMessage: prompt, disableDeviceFallback: false });
    return result.success;
  } catch {
    return false;
  } finally {
    authenticating = false;
  }
}

interface AppLockState extends LockSettings {
  loaded: boolean;
  locked: boolean;
  backgroundAt: number | null;
  load: () => Promise<void>;
  /** Turn the lock on or off; both require authenticating first. */
  setEnabled: (enabled: boolean, prompt: string) => Promise<boolean>;
  setGrace: (graceSeconds: GraceSeconds) => Promise<void>;
  /** AppState went to 'background' (not merely 'inactive': pulling down the
   *  notification shade or the Face ID sheet itself is not leaving the app). */
  wentAway: (now?: number) => void;
  /** AppState became active again. */
  cameBack: (now?: number) => void;
  unlock: (prompt: string) => Promise<boolean>;
}

export const useAppLock = create<AppLockState>((set, get) => ({
  enabled: false,
  graceSeconds: 0,
  loaded: false,
  locked: false,
  backgroundAt: null,

  load: async () => {
    const settings = await readSettings();
    // A cold start is always locked when the lock is on.
    set({ ...settings, loaded: true, locked: settings.enabled });
  },

  setEnabled: async (enabled, prompt) => {
    if (enabled && !(await lockAvailable())) return false;
    if (!(await authenticate(prompt))) return false;
    const settings = { enabled, graceSeconds: get().graceSeconds };
    await writeSettings(settings);
    set({ ...settings, locked: false });
    return true;
  },

  setGrace: async (graceSeconds) => {
    const settings = { enabled: get().enabled, graceSeconds };
    await writeSettings(settings);
    set(settings);
  },

  wentAway: (now = Date.now()) => {
    if (authenticating) return;
    if (get().backgroundAt == null) set({ backgroundAt: now });
  },

  cameBack: (now = Date.now()) => {
    const { enabled, backgroundAt, graceSeconds, locked } = get();
    set({ backgroundAt: null });
    if (enabled && !locked && backgroundAt != null && shouldLockAfter(now - backgroundAt, graceSeconds)) {
      set({ locked: true });
    }
  },

  unlock: async (prompt) => {
    if (!(await authenticate(prompt))) return false;
    set({ locked: false });
    return true;
  },
}));
