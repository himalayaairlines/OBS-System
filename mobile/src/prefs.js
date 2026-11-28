/*
 * Display preferences (7.18): language, text size and light / dark theme.
 *
 * Kept on the device (so they apply before sign-in and offline) and copied to
 * the server under the user's settings, so they follow the user to another
 * device. On the web they are read synchronously at start-up, which lets the
 * theme be applied before any style is built.
 */
import { Platform } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';

const KEY = 'obs.display';
const DEFAULTS = { language: 'en', textScale: 1, theme: 'light' };
const SCALES = [1, 1.15, 1.3];

function readWeb() {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return null;
    return JSON.parse(window.localStorage.getItem(KEY) || 'null');
  } catch {
    return null;
  }
}

function clean(p) {
  const out = { ...DEFAULTS, ...(p || {}) };
  if (!['en', 'ne', 'zh'].includes(out.language)) out.language = 'en';
  if (!SCALES.includes(Number(out.textScale))) out.textScale = 1;
  if (!['light', 'dark'].includes(out.theme)) out.theme = 'light';
  out.textScale = Number(out.textScale);
  return out;
}

let state = clean(Platform.OS === 'web' ? readWeb() : null);
const listeners = new Set();

export const TEXT_SCALES = SCALES;
export const THEME_SUPPORTED = Platform.OS === 'web';
export function getPrefs() { return state; }
export function subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); }

/** Native: read the saved settings once at start-up. */
export async function loadPrefs() {
  if (Platform.OS === 'web') return state;
  try {
    const saved = JSON.parse((await AsyncStorage.getItem(KEY)) || 'null');
    if (saved) { state = clean(saved); listeners.forEach((fn) => fn(state)); }
  } catch { /* keep the defaults */ }
  return state;
}

/** Change one or more settings. A theme change reloads the web page, since
 *  every style is built from the palette when the app starts. */
export async function setPrefs(patch, { reloadForTheme = true } = {}) {
  const before = state;
  state = clean({ ...state, ...patch });
  try {
    if (Platform.OS === 'web') window.localStorage.setItem(KEY, JSON.stringify(state));
    else await AsyncStorage.setItem(KEY, JSON.stringify(state));
  } catch { /* private mode: applies for this visit only */ }
  if (Platform.OS === 'web' && reloadForTheme && before.theme !== state.theme) {
    window.location.reload();
    return state;
  }
  listeners.forEach((fn) => fn(state));
  return state;
}

/** Settings saved on the server take over on a device that has none yet. */
export async function adoptServerPrefs(server) {
  if (!server) return;
  const patch = {};
  if (server.language) patch.language = server.language;
  if (server.text_size) patch.textScale = server.text_size;
  if (server.theme) patch.theme = server.theme;
  const next = clean({ ...state, ...patch });
  if (JSON.stringify(next) !== JSON.stringify(state)) await setPrefs(patch);
}
