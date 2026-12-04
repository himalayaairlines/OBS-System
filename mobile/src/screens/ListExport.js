import React, { useState } from 'react';
import { Pressable, View } from 'react-native';
import { Text } from '../text';

import { api, exportTable } from '../api';
import { COLORS } from '../theme';

/*
 * 7.24: Excel / PDF of a whole list, not only the page on screen. `endpoint`
 * is a paged list (page / page_size); every page is fetched (up to MAX_ROWS).
 * Or pass `rows` for a list that is already all on screen.
 * columns = [{ label, value: (row) => text or number }]
 */
const MAX_ROWS = 5000;

export default function ListExport({ title, subtitle, endpoint, rows, columns, flatten }) {
  const [busy, setBusy] = useState(null);
  const [error, setError] = useState(null);
  async function all() {
    if (rows) return rows;
    const out = [];
    const join = endpoint.includes('?') ? '&' : '?';
    for (let page = 1; out.length < MAX_ROWS; page += 1) {
      const res = await api(`${endpoint}${join}page=${page}&page_size=200`);
      const items = Array.isArray(res) ? res : res.items || [];
      out.push(...items);
      if (Array.isArray(res) || !res.has_next || !items.length) break;
    }
    return out;
  }
  async function run(format) {
    setBusy(format);
    setError(null);
    try {
      let list = await all();
      if (flatten) list = list.flatMap(flatten);
      if (!list.length) throw new Error('Nothing to export.');
      await exportTable({ title, subtitle, format, columns: columns.map((c) => c.label),
        rows: list.map((r) => columns.map((c) => { const v = c.value(r); return v == null ? '' : v; })) });
    } catch (e) {
      setError(e.message);
    }
    setBusy(null);
  }
  const link = (format, label) => (
    <Pressable onPress={() => run(format)} disabled={!!busy} accessibilityRole="button" accessibilityLabel={`Export ${title} as ${label}`}
      style={({ hovered }) => ({ paddingHorizontal: 9, paddingVertical: 4, borderRadius: 999, borderWidth: 1, borderColor: COLORS.border, backgroundColor: hovered ? COLORS.surfaceAlt : COLORS.surface })}>
      <Text style={{ fontSize: 12, color: COLORS.primary, fontWeight: '600' }}>{busy === format ? '…' : label}</Text>
    </Pressable>
  );
  return (
    <View style={{ flexDirection: 'row', justifyContent: 'flex-end', alignItems: 'center', gap: 6, marginBottom: 6, flexWrap: 'wrap' }}>
      {!!error && <Text style={{ fontSize: 12, color: COLORS.danger, flex: 1 }} numberOfLines={1}>{error}</Text>}
      <Text style={{ fontSize: 12, color: COLORS.muted }}>Export all</Text>
      {link('xlsx', 'Excel')}
      {link('pdf', 'PDF')}
    </View>
  );
}
