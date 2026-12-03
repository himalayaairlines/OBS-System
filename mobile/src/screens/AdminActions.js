import React, { useState } from 'react';
import { View } from 'react-native';
import { Text } from '../text';

import { api } from '../api';
import { confirm } from '../dialog';
import { COLORS, styles } from '../theme';
import { Button, Field } from '../ui';

/*
 * 7.24: the administrator's corrections. Every edit and removal needs remarks;
 * the server keeps a copy of the database before removing a trip and writes
 * everything to the audit log.
 */

/** A "Delete …" button that asks for remarks, then posts them. */
export function AdminDelete({ title, what, endpoint, onDone, onMessage, extra = {}, small = true }) {
  const [open, setOpen] = useState(false);
  const [remarks, setRemarks] = useState('');
  const [busy, setBusy] = useState(false);
  async function go() {
    const sure = await confirm({
      title: `${title}?`, message: `${what}\n\nRemarks: ${remarks.trim()}\n\nThis is recorded in the audit log.`,
      confirmText: title, tone: 'danger',
    });
    if (!sure) return;
    setBusy(true);
    try {
      const out = await api(endpoint, { method: 'POST', body: { remarks: remarks.trim(), ...extra } });
      setOpen(false);
      setRemarks('');
      onMessage?.({ tone: 'success', text: `${title}: done.${out?.backup ? ` A copy of the database was saved first (${out.backup}).` : ''}` });
      onDone?.(out);
    } catch (e) {
      onMessage?.({ tone: 'danger', text: e.message });
    }
    setBusy(false);
  }
  if (!open) return <Button title={title} small={small} tone="ghost" onPress={() => setOpen(true)} />;
  return (
    <View style={{ padding: 10, borderRadius: 10, borderWidth: 1, borderColor: COLORS.danger, marginTop: 6 }}>
      <Text style={{ fontSize: 13, fontWeight: '700', color: COLORS.danger }}>{title}</Text>
      <Text style={styles.mono}>{what}</Text>
      <Field label="Remarks (required)" value={remarks} onChangeText={setRemarks} multiline placeholder="Why is this being removed?" />
      <View style={[styles.row, styles.gap8]}>
        <Button title={busy ? 'Working…' : title} tone="danger" small onPress={go} disabled={busy || remarks.trim().length < 3} />
        <Button title="Cancel" tone="ghost" small onPress={() => setOpen(false)} />
      </View>
    </View>
  );
}

const FIELDS = [
  ['flight_number', 'Flight number'], ['flight_date', 'Date (YYYY-MM-DD)'], ['origin', 'From'], ['destination', 'To'],
  ['departure_time', 'Departure (HH:MM)'], ['aircraft_type', 'Aircraft type'], ['aircraft', 'Registration'], ['passengers', 'PAX'],
];

/** Edit any field of a sector, with remarks. */
export function AdminEditFlight({ leg, onDone, onMessage }) {
  const start = () => Object.fromEntries([...FIELDS.map(([k]) => [k, leg[k] == null ? '' : String(leg[k])]), ['status', leg.status || 'OPEN']]);
  const [open, setOpen] = useState(false);
  const [form, setForm] = useState(start);
  const [remarks, setRemarks] = useState('');
  const [busy, setBusy] = useState(false);
  async function save() {
    const body = { remarks: remarks.trim() };
    FIELDS.forEach(([k]) => {
      const v = String(form[k] ?? '').trim();
      const was = leg[k] == null ? '' : String(leg[k]);
      if (v !== was) body[k] = k === 'passengers' ? Number(v || 0) : v;
    });
    if (form.status !== leg.status) body.status = form.status;
    setBusy(true);
    try {
      const out = await api(`/admin/flights/${leg.id}`, { method: 'PUT', body });
      onMessage?.({ tone: 'success', text: `${leg.flight_number}: ${Object.keys(out.changed).join(', ')} changed.` });
      setOpen(false);
      setRemarks('');
      onDone?.();
    } catch (e) {
      onMessage?.({ tone: 'danger', text: e.message });
    }
    setBusy(false);
  }
  if (!open) return <Button title="Edit" small tone="ghost" onPress={() => { setForm(start()); setOpen(true); }} />;
  return (
    <View style={{ width: '100%', padding: 10, borderRadius: 10, backgroundColor: COLORS.surfaceAlt, marginTop: 6 }}>
      <Text style={{ fontSize: 13, fontWeight: '700', color: COLORS.text }}>Edit {leg.flight_number} {leg.origin}{'→'}{leg.destination} (administrator)</Text>
      <View style={[styles.row, styles.gap8, { flexWrap: 'wrap' }]}>
        {FIELDS.map(([k, label]) => (
          <Field key={k} label={label} value={form[k]} onChangeText={(v) => setForm({ ...form, [k]: v })}
            autoCapitalize={['flight_number', 'origin', 'destination', 'aircraft_type', 'aircraft'].includes(k) ? 'characters' : 'none'}
            style={{ flex: 1, minWidth: 140 }} />
        ))}
      </View>
      <Text style={styles.label}>Status</Text>
      <View style={[styles.row, styles.gap8, { marginBottom: 8 }]}>
        {['OPEN', 'FLOWN', 'CLOSED'].map((st) => (
          <Button key={st} title={st} small tone={form.status === st ? 'primary' : 'ghost'} onPress={() => setForm({ ...form, status: st })} />
        ))}
      </View>
      <Field label="Remarks (required)" value={remarks} onChangeText={setRemarks} multiline placeholder="Why is this being changed?" />
      <View style={[styles.row, styles.gap8]}>
        <Button title={busy ? 'Saving…' : 'Save changes'} small onPress={save} disabled={busy || remarks.trim().length < 3} />
        <Button title="Cancel" small tone="ghost" onPress={() => setOpen(false)} />
      </View>
    </View>
  );
}
