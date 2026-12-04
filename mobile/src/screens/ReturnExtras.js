import React, { useEffect, useState } from 'react';
import { Image, Platform, Pressable, View } from 'react-native';
import { Text } from '../text';

import { api, fetchBlobUrl, uploadFile } from '../api';
import { COLORS, styles } from '../theme';
import { Banner, Button, Field, Pill } from '../ui';
import SealFields from './SealFields';

/*
 * 7.24: photos on a stock return (a damaged item, a broken seal), and the
 * seal check Inventory makes when the trolley comes back.
 */

function pickPhoto(onFile) {
  if (Platform.OS !== 'web') return false;
  const input = document.createElement('input');
  input.type = 'file';
  input.accept = 'image/*';
  input.setAttribute('capture', 'environment');   // the camera on an iPad or phone
  input.onchange = () => { const f = input.files?.[0]; if (f) onFile(f); };
  input.click();
  return true;
}

function Thumb({ photo, onOpen }) {
  const [src, setSrc] = useState(null);
  useEffect(() => {
    let url = null;
    fetchBlobUrl(`/return-photos/${photo.id}`).then((u) => { url = u; setSrc(u); }).catch(() => {});
    return () => { if (url && Platform.OS === 'web' && url.startsWith('blob:')) URL.revokeObjectURL(url); };
  }, [photo.id]);
  return (
    <Pressable onPress={() => src && onOpen(src)} accessibilityRole="button" accessibilityLabel={photo.caption || 'Return photo'}
      style={{ width: 96, marginRight: 8, marginBottom: 8 }}>
      <View style={{ width: 96, height: 72, borderRadius: 8, overflow: 'hidden', backgroundColor: COLORS.surfaceAlt }}>
        {!!src && <Image source={{ uri: src }} style={{ width: 96, height: 72 }} resizeMode="cover" />}
      </View>
      <Text style={[styles.mono, { fontSize: 11 }]} numberOfLines={2}>{photo.caption || 'Photo'} · {photo.uploaded_by}</Text>
    </Pressable>
  );
}

/** Photos of a trip's stock return; `canAdd` shows the add button (needs a connection). */
export function ReturnPhotos({ flightId, photos: initial, online, canAdd = true }) {
  const [photos, setPhotos] = useState(initial || []);
  const [caption, setCaption] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const [big, setBig] = useState(null);
  useEffect(() => { if (!initial) api(`/returns/${flightId}/photos`).then(setPhotos).catch(() => {}); }, [flightId, initial]);
  useEffect(() => { if (initial) setPhotos(initial); }, [initial]);
  function add() {
    setError(null);
    const ok = pickPhoto(async (file) => {
      setBusy(true);
      try {
        setPhotos(await uploadFile(`/returns/${flightId}/photos`, file, { caption: caption.trim() }));
        setCaption('');
      } catch (e) { setError(e.message); }
      setBusy(false);
    });
    if (!ok) setError('Adding photos works in the browser on the iPad.');
  }
  if (!photos.length && !canAdd) return null;
  return (
    <View style={{ marginTop: 8 }}>
      <Text style={{ fontSize: 13, fontWeight: '700', color: COLORS.text }}>Photos{photos.length ? ` (${photos.length})` : ''}</Text>
      {!!photos.length && (
        <View style={[styles.row, { flexWrap: 'wrap', marginTop: 4 }]}>
          {photos.map((p) => <Thumb key={p.id} photo={p} onOpen={setBig} />)}
        </View>
      )}
      {!!big && (
        <Pressable onPress={() => setBig(null)} accessibilityRole="button" accessibilityLabel="Close photo">
          <Image source={{ uri: big }} style={{ width: '100%', height: 360, borderRadius: 8, backgroundColor: '#000' }} resizeMode="contain" />
          <Text style={[styles.mono, { textAlign: 'center' }]}>Tap to close</Text>
        </Pressable>
      )}
      {canAdd && (
        <View style={[styles.row, { gap: 8, alignItems: 'flex-end', flexWrap: 'wrap', marginTop: 4 }]}>
          <Field label="What does it show? (optional)" value={caption} onChangeText={(v) => setCaption(v.slice(0, 200))}
            placeholder="e.g. 2 cans dented, pouch seal broken" style={{ flex: 1, minWidth: 200 }} />
          <Button title={busy ? 'Uploading…' : online === false ? 'Add photo (needs Wi-Fi)' : '+ Add photo'} small tone="secondary"
            onPress={add} disabled={busy || online === false} style={{ marginBottom: 12 }} />
        </View>
      )}
      {!!error && <Text style={[styles.mono, { color: COLORS.danger }]}>{error}</Text>}
    </View>
  );
}

/** Inventory: the seal numbers found on the returned trolley, compared with the crew's closing seals. */
export function SealCheck({ flightId, seals = [], issues = [], onDone, onMessage }) {
  const count = Math.max(3, ...seals.map((s) => s.case_no));
  const [values, setValues] = useState(Array.from({ length: count }, (_, i) => seals.find((s) => s.case_no === i + 1)?.check_seal || ''));
  const [busy, setBusy] = useState(false);
  const known = Array.from({ length: count }, (_, i) => {
    const s = seals.find((x) => x.case_no === i + 1) || {};
    return [
      { title: 'Warehouse', numbers: s.warehouse_numbers || [] },
      { title: 'Crew closing', numbers: s.crew_numbers || [], by: s.crew_by },
    ];
  });
  async function save() {
    setBusy(true);
    try {
      const body = { seals: Object.fromEntries(values.map((v, i) => [String(i + 1), String(v || '').trim()]).filter(([, v]) => v)) };
      const out = await api(`/seals/${flightId}/check`, { method: 'PUT', body });
      onMessage?.({ tone: out.issues.length ? 'warning' : 'success',
        text: out.issues.length ? `Seal problem: ${out.issues.map((i) => i.message).join('; ')}.` : 'Seals checked: they match the crew\'s closing seals.' });
      onDone?.();
    } catch (e) { onMessage?.({ tone: 'danger', text: e.message }); }
    setBusy(false);
  }
  return (
    <View style={{ marginTop: 10, padding: 10, borderRadius: 10, backgroundColor: COLORS.surfaceAlt }}>
      <View style={styles.rowBetween}>
        <Text style={{ fontSize: 13, fontWeight: '700', color: COLORS.text }}>Seals on the returned trolley</Text>
        {issues.length ? <Pill label={`${issues.length} SEAL PROBLEM(S)`} tone="danger" />
          : seals.some((s) => s.check_seal) ? <Pill label="SEALS MATCH" tone="success" /> : <Pill label="NOT CHECKED" tone="muted" />}
      </View>
      {issues.map((i) => <Banner key={i.case_no} tone="danger" message={i.message} />)}
      <Text style={[styles.mono, { marginBottom: 4 }]}>Type the seal numbers you find on the trolley; they are compared with the crew's closing seals.</Text>
      <SealFields values={values} onChange={setValues} known={known} placeholder="Seal no(s). found" labelPrefix="Seal found" />
      <Button title={busy ? 'Checking…' : 'Check seals'} small onPress={save} disabled={busy || !values.some((v) => String(v || '').trim())}
        style={{ alignSelf: 'flex-start', marginTop: 6 }} />
    </View>
  );
}
