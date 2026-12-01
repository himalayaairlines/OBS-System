import React, { useEffect, useState } from 'react';
import { View } from 'react-native';
import { Text } from '../text';

import { writeCache } from '../api';
import { tripAction } from '../tripLocal';
import { notify } from '../dialog';
import { COLORS, styles } from '../theme';
import { Button, Chip, Notice } from '../ui';

// 7.21: where each crew member works on this sector.
export const STATIONS = ['FWD', 'AFT'];
export const CABIN_SECTIONS = ['L1', 'R1', 'L4', 'R4C', 'R4', 'R4A'];

/** "FWD · L1" for a member, or '' when nothing is set. */
export function placeLabel(m) {
  return [m?.station, m?.cabin_section].filter(Boolean).join(' · ');
}

/**
 * FWD/AFT and the cabin section (L1, R1, L4, R4C, R4, R4A) for each name.
 * Any one crew phone fills it in; the others may leave it empty. Saved on
 * the phone without a signal and uploaded with the other trip steps.
 */
export default function CrewPlaces({ flightId, group, members, onSaved, onSkip }) {
  const saved = (m) => ({ station: m.station || '', section: m.cabin_section || '' });
  const initial = () => Object.fromEntries(members.map((m) => [m.id, saved(m)]));
  const [draft, setDraft] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState(null);
  const key = JSON.stringify(members.map((m) => [m.id, m.station, m.cabin_section]));
  useEffect(() => { setDraft(initial()); }, [key]); // eslint-disable-line react-hooks/exhaustive-deps

  const changed = members.some((m) => {
    const d = draft[m.id] || {};
    return (d.station || '') !== (m.station || '') || (d.section || '') !== (m.cabin_section || '');
  });
  const pick = (id, field, value) => setDraft((cur) => {
    const d = cur[id] || {};
    return { ...cur, [id]: { ...d, [field]: d[field] === value ? '' : value } };
  });
  // The same door picked for two names is allowed, but worth a second look.
  const taken = {};
  members.forEach((m) => { const s = draft[m.id]?.section; if (s) taken[s] = (taken[s] || 0) + 1; });
  const doubled = Object.keys(taken).filter((s) => taken[s] > 1);

  async function save() {
    const stations = {};
    const sections = {};
    members.forEach((m) => {
      const d = draft[m.id] || {};
      if (d.station) stations[m.id] = d.station;
      if (d.section) sections[m.id] = d.section;
    });
    setBusy(true);
    try {
      const { result, queued } = await tripAction({
        method: 'PUT', endpoint: `/flights/${flightId}/duty-group/stations`, body: { stations, sections },
        label: 'Crew FWD/AFT and cabin sections', flightId,
      });
      const next = result || {
        ...group,
        members: (group.members || []).map((m) => {
          const d = draft[m.id] || {};
          return { ...m, station: d.station || m.station || null, cabin_section: d.section || m.cabin_section || null };
        }),
      };
      await writeCache(`dutyGroup.${flightId}`, next);
      onSaved?.(next);
      notify({ title: 'Crew positions saved', message: queued ? 'Saved on this phone. It uploads by itself on Wi-Fi.' : 'Saved. Inventory, Management and Admin can see it.' });
    } catch (error) {
      setNote({ tone: 'danger', text: error.message });
    }
    setBusy(false);
  }

  if (!members.length) return null;
  return (
    <View style={{ marginTop: 4, marginBottom: 10 }}>
      <Text style={[styles.label, { marginBottom: 2 }]}>Where each crew member works</Text>
      <Text style={[styles.mono, { marginBottom: 6 }]}>
        Pick FWD or AFT and the cabin section for each name. One crew member can fill this in for everyone; the others can leave it empty.
      </Text>
      {members.map((m) => {
        const d = draft[m.id] || {};
        return (
          <View key={m.id} style={{ paddingVertical: 6, borderBottomWidth: 1, borderBottomColor: COLORS.border }}>
            <Text style={{ fontSize: 14, fontWeight: '600', color: COLORS.text, marginBottom: 4 }}>{m.name}</Text>
            <View style={[styles.wrap, { gap: 6 }]}>
              {STATIONS.map((s) => (
                <Chip key={s} label={`${d.station === s ? '☑' : '☐'} ${s}`} active={d.station === s} onPress={() => pick(m.id, 'station', s)} />
              ))}
              <View style={{ width: 8 }} />
              {CABIN_SECTIONS.map((s) => (
                <Chip key={s} label={s} active={d.section === s} onPress={() => pick(m.id, 'section', s)} />
              ))}
            </View>
          </View>
        );
      })}
      {!!doubled.length && (
        <Text style={[styles.mono, { color: COLORS.warning, marginTop: 4 }]}>{doubled.join(', ')} is picked for more than one name.</Text>
      )}
      {!!note && <Notice message={note} />}
      <View style={[styles.row, { gap: 8, marginTop: 8, flexWrap: 'wrap' }]}>
        <Button title={busy ? 'Saving…' : 'Save FWD/AFT and sections'} tone="secondary" small
          onPress={save} disabled={busy || !changed} />
        {!!onSkip && <Button title="Leave empty (another crew member fills it in)" tone="ghost" small onPress={onSkip} />}
      </View>
    </View>
  );
}
