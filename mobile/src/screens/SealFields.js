import React from 'react';
import { View } from 'react-native';
import { Text, TextInput } from '../text';

import { COLORS, styles } from '../theme';
import { Button } from '../ui';

/*
 * 7.22: seals are kept by place: FWD trolley, AFT trolley, the cash pouch,
 * then any extra seal (one added by the OBS team, another by the crew...).
 * Each place can hold several seal numbers, separated by commas or spaces.
 */
export const PLACES = ['FWD', 'AFT', 'Pouch'];
export const MAX_PLACES = 20;

export function placeLabel(caseNo) {
  return PLACES[caseNo - 1] || `Extra ${caseNo - PLACES.length}`;
}

/** '154636, 154637/154638 157527' -> ['154636', '154637', '154638', '157527'] */
export function sealNumbers(text) {
  const out = [];
  String(text || '').split(/[,/;|\s]+/).forEach((p) => { const v = p.trim(); if (v && !out.includes(v)) out.push(v); });
  return out;
}

/**
 * One row per place: label, what is already there (`known`, optional) and an
 * input. `values` is indexed by place (0 = FWD). `known[i]` = { numbers, by }.
 */
export default function SealFields({ values, onChange, known = [], placeholder = 'Seal no(s).', editable = true, labelPrefix = 'Seal', hide = [] }) {
  const count = Math.max(PLACES.length, values.length, known.length);
  const set = (i, v) => {
    const next = Array.from({ length: Math.max(count, i + 1) }, (_, j) => values[j] || '');
    next[i] = v.slice(0, 400);
    onChange(next);
  };
  const input = {
    borderWidth: 1, borderColor: COLORS.border, borderRadius: 8, paddingHorizontal: 10, paddingVertical: 8,
    fontSize: 14, color: COLORS.text, backgroundColor: COLORS.surface, flex: 1, minWidth: 160,
  };
  return (
    <View>
      {Array.from({ length: count }, (_, i) => {
        if (hide.includes(i)) return null;
        const k = known[i] || [];
        const typed = sealNumbers(values[i]);
        return (
          <View key={i} style={{ paddingVertical: 6, borderBottomWidth: 1, borderBottomColor: COLORS.border }}>
            <View style={[styles.row, { gap: 8, alignItems: 'center', flexWrap: 'wrap' }]}>
              <Text style={{ width: 64, fontSize: 14, fontWeight: '700', color: COLORS.text }}>{placeLabel(i + 1)}</Text>
              <TextInput
                value={values[i] || ''}
                onChangeText={(v) => set(i, v)}
                editable={editable}
                placeholder={placeholder}
                placeholderTextColor={COLORS.faint}
                accessibilityLabel={`${labelPrefix} numbers, ${placeLabel(i + 1)}`}
                style={input}
              />
            </View>
            {(Array.isArray(k) ? k : [k]).filter((x) => (x.numbers || []).length).map((x) => (
              <Text key={x.title} style={[styles.mono, { marginLeft: 72 }]}>{x.title || 'Saved'}: {x.numbers.join(', ')}{x.by ? ` · ${x.by}` : ''}</Text>
            ))}
            {typed.length > 1 && <Text style={[styles.mono, { marginLeft: 72 }]}>{typed.length} seal numbers</Text>}
          </View>
        );
      })}
      {editable && count < MAX_PLACES && (
        <Button title="+ Extra seal" tone="ghost" small style={{ alignSelf: 'flex-start', marginTop: 6 }}
          onPress={() => onChange([...Array.from({ length: count }, (_, j) => values[j] || ''), ''])} />
      )}
      <Text style={[styles.mono, { marginTop: 4 }]}>Several numbers in one place: separate them with a comma or a space.</Text>
    </View>
  );
}
