/*
 * 7.18: small tools used across the app — display & language settings,
 * the search box, the save status badge and page transitions.
 */
import React, { useEffect, useRef, useState } from 'react';
import { Animated, Easing, Modal, Platform, Pressable, ScrollView, Vibration, View } from 'react-native';

import { api } from '../api';
import { LANGUAGES } from '../i18n/app';
import Icon from '../icons';
import { THEME_SUPPORTED, TEXT_SCALES, getPrefs, setPrefs } from '../prefs';
import { COLORS, styles } from '../theme';
import { Text, TextInput } from '../text';
import { Chip, SectionTitle, Select, OptionModal } from '../ui';

/** Language, text size, theme and start page. Saved on the device and for the user. */
export function DisplaySettings({ pages = [], compact = false }) {
  const prefs = getPrefs();
  const [start, setStart] = useState(null);
  const [picker, setPicker] = useState(false);
  useEffect(() => {
    api('/me/prefs').then((p) => setStart(p.start_page || null)).catch(() => {});
  }, []);

  function save(key, value, patch) {
    api('/me/prefs', { method: 'PUT', body: { key, value } }).catch(() => {});
    if (patch) setPrefs(patch);
  }

  const label = { textAlign: 'left', fontSize: 13, fontWeight: '600', color: COLORS.text, marginTop: 8, marginBottom: 6 };
  return (
    <View>
      {!compact && <SectionTitle title="Display & language" />}
      <Text style={label}>Language</Text>
      <View style={styles.wrap}>
        {LANGUAGES.map(([code, name]) => (
          <Chip key={code} label={name} active={prefs.language === code} onPress={() => save('language', code, { language: code })} />
        ))}
      </View>
      <Text style={label}>Text size</Text>
      <View style={styles.wrap}>
        {TEXT_SCALES.map((s, i) => (
          <Chip key={s} label={['A', 'A+', 'A++'][i]} active={prefs.textScale === s} onPress={() => save('text_size', s, { textScale: s })} />
        ))}
      </View>
      {THEME_SUPPORTED && (
        <>
          <Text style={label}>Theme</Text>
          <View style={styles.wrap}>
            <Chip label="Light" active={prefs.theme === 'light'} onPress={() => save('theme', 'light', { theme: 'light' })} />
            <Chip label="Dark" active={prefs.theme === 'dark'} onPress={() => save('theme', 'dark', { theme: 'dark' })} />
          </View>
        </>
      )}
      {!!pages.length && (
        <>
          <Select
            label="Start page"
            valueLabel={(pages.find((p) => p.key === start) || {}).label || 'First page of my menu'}
            onPress={() => setPicker(true)}
            style={{ marginTop: 10 }}
          />
          <OptionModal
            visible={picker}
            title="Start page"
            options={[{ value: '', label: 'First page of my menu' }, ...pages.map((p) => ({ value: p.key, label: p.label }))]}
            selectedValue={start || ''}
            onSelect={(value) => { setStart(value || null); save('start_page', value || null); setPicker(false); }}
            onClose={() => setPicker(false)}
          />
        </>
      )}
    </View>
  );
}

/** "All saved" / "3 waiting" / "Offline": one badge everyone understands. */
export function SaveStatus({ online, queueCount, onDark = false, compact = false }) {
  const waiting = queueCount > 0;
  const tone = !online ? (waiting ? 'warn' : 'off') : waiting ? 'busy' : 'ok';
  const palette = {
    ok: ['#E4F4EC', '#0F7552', compact ? '✓ Saved' : '✓ All saved'],
    busy: ['#FCF1DE', '#9A5B00', compact ? `${queueCount} sending` : `↻ ${queueCount} sending…`],
    warn: ['#FCF1DE', '#9A5B00', compact ? `${queueCount} on phone` : `${queueCount} saved on this phone · sends on Wi-Fi`],
    off: ['#FCE9E7', '#B3261E', compact ? 'Offline' : 'Offline · sales are saved on this phone'],
  }[tone];
  return (
    <View
      accessibilityRole="text"
      accessibilityLabel={palette[2]}
      style={{
        flexDirection: 'row', alignItems: 'center', gap: 6, paddingHorizontal: 10, height: 28, borderRadius: 999,
        backgroundColor: palette[0], borderWidth: onDark ? 0 : 1, borderColor: palette[0], maxWidth: 260,
      }}
    >
      <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: online ? (waiting ? '#E3A541' : '#12A06A') : '#D93025' }} />
      <Text style={{ fontSize: 12, fontWeight: '700', color: palette[1] }} numberOfLines={1}>{palette[2]}</Text>
    </View>
  );
}

/** A short buzz (and on the web a soft tick) when a sale is saved. */
export function confirmFeedback() {
  try { Vibration.vibrate(Platform.OS === 'web' ? 40 : 30); } catch { /* not supported */ }
  if (Platform.OS === 'web' && typeof window !== 'undefined') {
    try {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) return;
      const ctx = new Ctx();
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.frequency.value = 880;
      gain.gain.setValueAtTime(0.06, ctx.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + 0.15);
      osc.connect(gain); gain.connect(ctx.destination);
      osc.start(); osc.stop(ctx.currentTime + 0.16);
      setTimeout(() => ctx.close().catch(() => {}), 400);
    } catch { /* no sound */ }
  }
}

/** Soft brand-coloured shapes drifting slowly behind the pages. */
function Bubble({ size, color, opacity, style, drift = 14, duration = 9000 }) {
  const value = useRef(new Animated.Value(0)).current;
  useEffect(() => {
    const loop = Animated.loop(Animated.sequence([
      Animated.timing(value, { toValue: 1, duration, easing: Easing.inOut(Easing.sin), useNativeDriver: false }),
      Animated.timing(value, { toValue: 0, duration, easing: Easing.inOut(Easing.sin), useNativeDriver: false }),
    ]));
    loop.start();
    return () => loop.stop();
  }, [value, duration]);
  return (
    <Animated.View pointerEvents="none" style={[{
      position: 'absolute', width: size, height: size, borderRadius: size / 2, backgroundColor: color, opacity,
      transform: [{ translateY: value.interpolate({ inputRange: [0, 1], outputRange: [0, drift] }) },
        { translateX: value.interpolate({ inputRange: [0, 1], outputRange: [0, -drift / 2] }) }],
    }, style]} />
  );
}

export function Backdrop() {
  const dark = COLORS.background !== '#F4F6F9';
  return (
    <View pointerEvents="none" style={{ position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, overflow: 'hidden' }}>
      <Bubble size={520} color={COLORS.primary} opacity={dark ? 0.08 : 0.05} style={{ top: -220, right: -180 }} duration={11000} />
      <Bubble size={380} color={COLORS.accent} opacity={dark ? 0.06 : 0.04} style={{ bottom: -160, left: -140 }} drift={18} duration={13000} />
      <Bubble size={180} color={COLORS.primary} opacity={dark ? 0.06 : 0.035} style={{ top: '42%', right: -60 }} drift={10} duration={8000} />
    </View>
  );
}

/** The page fades and lifts in when it opens, over the soft backdrop. */
export function PageFade({ children }) {
  const value = useRef(new Animated.Value(0)).current;
  useEffect(() => {
    Animated.timing(value, { toValue: 1, duration: 260, easing: Easing.out(Easing.cubic), useNativeDriver: false }).start();
  }, [value]);
  return (
    <View style={{ flex: 1 }}>
      <Backdrop />
      <Animated.View style={{
        flex: 1, opacity: value,
        transform: [{ translateY: value.interpolate({ inputRange: [0, 1], outputRange: [10, 0] }) }],
      }}
      >
        {children}
      </Animated.View>
    </View>
  );
}

/** Search flights, crew, products and users from anywhere. */
export function SearchButton({ onOpen, color = COLORS.muted }) {
  return (
    <Pressable onPress={onOpen} accessibilityRole="button" accessibilityLabel="Search"
      style={({ hovered }) => ({ width: 40, height: 40, borderRadius: 20, alignItems: 'center', justifyContent: 'center', backgroundColor: hovered ? COLORS.surfaceAlt : 'transparent' })}
    >
      <Icon name="search" size={20} color={color} />
    </Pressable>
  );
}

const TYPE_LABEL = { flight: 'Flight', crew: 'Crew', product: 'Product', user: 'User' };
const TYPE_ICON = { flight: 'plane', crew: 'users', product: 'inventory', user: 'account' };

export function SearchModal({ visible, onClose, onPick }) {
  const [q, setQ] = useState('');
  const [results, setResults] = useState([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const seq = useRef(0);
  useEffect(() => { if (!visible) { setQ(''); setResults([]); setError(null); } }, [visible]);
  useEffect(() => {
    const text = q.trim();
    if (text.length < 2) { setResults([]); return undefined; }
    const mine = ++seq.current;
    const timer = setTimeout(async () => {
      setBusy(true);
      try {
        const out = await api(`/search?q=${encodeURIComponent(text)}`);
        if (mine === seq.current) { setResults(out.results || []); setError(null); }
      } catch (e) {
        if (mine === seq.current) setError(e.message);
      }
      if (mine === seq.current) setBusy(false);
    }, 250);
    return () => clearTimeout(timer);
  }, [q]);

  return (
    <Modal visible={visible} transparent animationType="fade" onRequestClose={onClose}>
      <Pressable onPress={onClose} style={{ flex: 1, backgroundColor: COLORS.overlay, alignItems: 'center', paddingTop: 70, paddingHorizontal: 16 }}>
        <Pressable onPress={(e) => e.stopPropagation()} style={{ width: '100%', maxWidth: 560, backgroundColor: COLORS.surface, borderRadius: 14, overflow: 'hidden', maxHeight: '80%' }}>
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, paddingHorizontal: 14, borderBottomWidth: 1, borderBottomColor: COLORS.border }}>
            <Icon name="search" size={20} color={COLORS.muted} />
            <TextInput
              autoFocus
              value={q}
              onChangeText={setQ}
              placeholder="Search flights, crew, products…"
              placeholderTextColor={COLORS.faint}
              style={{ flex: 1, height: 52, fontSize: 16, color: COLORS.text, outlineStyle: 'none' }}
              accessibilityLabel="Search"
            />
            {busy && <Text style={styles.mono}>…</Text>}
          </View>
          <ScrollView keyboardShouldPersistTaps="handled">
            {!!error && <Text style={[styles.mono, { padding: 14, color: COLORS.danger }]}>{error}</Text>}
            {results.map((r) => (
              <Pressable key={`${r.type}-${r.id}`} onPress={() => onPick(r)}
                style={({ hovered, pressed }) => ({ flexDirection: 'row', alignItems: 'center', gap: 12, paddingHorizontal: 14, paddingVertical: 11, backgroundColor: hovered || pressed ? COLORS.surfaceAlt : 'transparent' })}
              >
                <View style={{ width: 34, height: 34, borderRadius: 9, backgroundColor: COLORS.primarySoft, alignItems: 'center', justifyContent: 'center' }}>
                  <Icon name={TYPE_ICON[r.type] || 'dashboard'} size={18} color={COLORS.primary} />
                </View>
                <View style={{ flex: 1 }}>
                  <Text style={{ fontSize: 14, fontWeight: '600', color: COLORS.text }} numberOfLines={1}>{r.title}</Text>
                  <Text style={{ fontSize: 12, color: COLORS.muted }} numberOfLines={1}>{TYPE_LABEL[r.type]} · {r.sub}</Text>
                </View>
              </Pressable>
            ))}
            {q.trim().length >= 2 && !busy && !results.length && !error && (
              <Text style={[styles.empty, { padding: 14 }]}>Nothing found.</Text>
            )}
            {q.trim().length < 2 && (
              <Text style={[styles.mono, { padding: 14 }]}>Type a flight number (H9-124), a date (2026-11-28), an airport (DOH), a crew name or code, or a product.</Text>
            )}
          </ScrollView>
        </Pressable>
      </Pressable>
    </Modal>
  );
}
