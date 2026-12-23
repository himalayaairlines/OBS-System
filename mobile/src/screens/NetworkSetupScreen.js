import React, { useState } from 'react';
import { Image, Pressable, ScrollView, StatusBar, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { Text, TextInput } from '../text';
import { saveServer, serverProblem, serverSettings } from '../api';
import { ws } from '../fonts';
import { Banner } from '../ui';

/*
 * 7.26: Network setup. The phone and tablet apps talk to no server until the
 * OBS server's IP address and port are entered here and the server answers.
 * Opened from the pencil on the sign-in page (and shown by itself the first
 * time the app is opened).
 */
const C = {
  navy: '#0A1A3F', page: '#F5F7FB', card: '#FFFFFF', border: '#E4E9F1', text: '#16202B',
  muted: '#5B6778', faint: '#8A96A8', input: '#EAF1FB', focus: '#2F6FED', button: '#2468E0', link: '#1F5FCC',
};
const APP_ICON = require('../../assets/app-icon.png');

function Field({ label, hint, ...props }) {
  const [focused, setFocused] = useState(false);
  return (
    <View style={{ marginBottom: 18 }}>
      <Text style={[ws(600), { fontSize: 14, color: C.text, marginBottom: 8 }]}>{label}</Text>
      <TextInput
        placeholderTextColor={C.faint}
        onFocus={() => setFocused(true)}
        onBlur={() => setFocused(false)}
        accessibilityLabel={label}
        autoCapitalize="none"
        autoCorrect={false}
        {...props}
        style={[ws(500), {
          fontSize: 17, color: C.text, backgroundColor: C.input, borderRadius: 10, paddingHorizontal: 16, paddingVertical: 14,
          borderWidth: 1.5, borderColor: focused ? C.focus : 'transparent',
        }]}
      />
      {!!hint && <Text style={[ws(400), { fontSize: 12.5, color: C.faint, marginTop: 6 }]}>{hint}</Text>}
    </View>
  );
}

export default function NetworkSetupScreen({ onSaved, onCancel }) {
  const insets = useSafeAreaInsets();
  const current = serverSettings();
  // 7.26: the real server address is never shown (not pre-filled, not in the hints).
  const [host, setHost] = useState('');
  const [port, setPort] = useState('');
  const [error, setError] = useState('');
  const [detail, setDetail] = useState('');
  const [busy, setBusy] = useState(false);

  async function save() {
    setError('');
    setDetail('');
    const problem = serverProblem(host, port);
    if (problem) return setError(problem);
    setBusy(true);
    try {
      const saved = await saveServer(host, port);
      onSaved?.(saved);
    } catch (e) {
      setError(e.message);
      setDetail(e.detail || '');
    }
    setBusy(false);
  }

  return (
    <View style={{ flex: 1, backgroundColor: C.page }}>
      <StatusBar barStyle="light-content" backgroundColor="transparent" translucent />
      <ScrollView contentContainerStyle={{ flexGrow: 1 }} keyboardShouldPersistTaps="handled">
        <View style={{ backgroundColor: C.navy, paddingTop: insets.top + 22, paddingBottom: 22, paddingHorizontal: 24 }}>
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 14 }}>
            <Image source={APP_ICON} style={{ width: 44, height: 44, borderRadius: 11 }} resizeMode="contain" />
            <View style={{ flexShrink: 1 }}>
              <Text style={[ws(700), { color: '#FFFFFF', fontSize: 16, letterSpacing: 0.4 }]}>HIMALAYA AIRLINES</Text>
              <Text style={[ws(400), { color: 'rgba(255,255,255,0.78)', fontSize: 12.5, marginTop: 2 }]}>Onboard Sales Revenue System</Text>
            </View>
          </View>
        </View>

        <View style={{ flexGrow: 1, alignItems: 'center', justifyContent: 'center', padding: 16, paddingBottom: 32 + insets.bottom }}>
          <View style={{
            width: '100%', maxWidth: 480, backgroundColor: C.card, borderRadius: 18, borderWidth: 1, borderColor: C.border, padding: 24,
          }}>
            <Text accessibilityRole="header" style={[ws(700), { fontSize: 26, color: C.text, textAlign: 'center' }]}>Network setup</Text>
            <Text style={[ws(400), { fontSize: 15, color: C.muted, lineHeight: 22, marginTop: 8, marginBottom: 22, textAlign: 'center' }]}>
              Enter the OBS server address given by IT. The app connects only after the server answers.
            </Text>
            {!!error && <Banner tone="danger" message={error} />}
            {!!detail && (
              <Text selectable style={[ws(400), { fontSize: 11.5, color: C.faint, marginTop: -6, marginBottom: 14 }]}>
                Details for IT: {detail}
              </Text>
            )}
            <Field label="Server IP address" value={host} onChangeText={(v) => setHost(v.replace(/\s/g, ''))}
              placeholder="e.g. 192.168.1.10" keyboardType="url" returnKeyType="next" />
            <Field label="Port" value={port} onChangeText={(v) => setPort(v.replace(/[^0-9]/g, '').slice(0, 5))}
              placeholder="e.g. 8080" keyboardType="number-pad" maxLength={5} returnKeyType="done" onSubmitEditing={save} />
            <Pressable onPress={save} disabled={busy} accessibilityRole="button"
              style={({ pressed }) => ({
                backgroundColor: C.button, borderRadius: 12, paddingVertical: 15, alignItems: 'center',
                opacity: busy ? 0.6 : pressed ? 0.88 : 1,
              })}>
              <Text style={[ws(600), { color: '#FFFFFF', fontSize: 16 }]}>{busy ? 'Checking the server…' : 'OK'}</Text>
            </Pressable>
            {!!onCancel && (
              <Pressable onPress={onCancel} accessibilityRole="button" hitSlop={8} style={{ alignSelf: 'center', marginTop: 18 }}>
                <Text style={[ws(600), { color: C.link, fontSize: 14.5 }]}>Cancel</Text>
              </Pressable>
            )}
            {!!current && (
              <Text style={[ws(400), { fontSize: 12.5, color: C.faint, textAlign: 'center', marginTop: 16 }]}>
                A server is already set up on this device. Enter it again to change it.
              </Text>
            )}
          </View>
        </View>
      </ScrollView>
    </View>
  );
}
