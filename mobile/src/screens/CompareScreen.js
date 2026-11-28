import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Pressable, ScrollView, View, useWindowDimensions } from 'react-native';
import { Text } from '../text';

import { api } from '../api';
import { COMPARE_COLORS, CompareBars, DualLineChart, ProgressBar, Reveal } from '../charts';
import { confirm } from '../dialog';
import { COLORS, MONTHS, compact, npr, styles, todayString } from '../theme';
import {
  Banner, Button, CalendarModal, Card, Chip, Field, Notice, OptionModal, PageHeader, Pill, SectionTitle, Select,
} from '../ui';

/*
 * Sales comparison (7.18): period A against period B — a day against a day,
 * a month against a month, a year against a year, or any two date ranges —
 * with the figures side by side, the change, charts, and the targets the
 * administrator sets.
 */

const MODES = [['day', 'Day vs day'], ['month', 'Month vs month'], ['year', 'Year vs year'], ['custom', 'Custom dates']];
const TOPICS = [
  ['overview', 'Overview'], ['trend', 'Daily trend'], ['target', 'Against target'], ['routes', 'Routes'],
  ['products', 'Products'], ['crew', 'Crew performance'], ['currency', 'Currencies'],
];

const pad = (n) => String(n).padStart(2, '0');
const iso = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const lastDay = (y, m) => new Date(y, m, 0).getDate();
const pct = (a, b) => (b ? ((a - b) / Math.abs(b)) * 100 : (a ? 100 : 0));
const money = (v) => npr(v);

function rangeOf(mode, sel) {
  if (mode === 'day') return { from: sel.day, to: sel.day, label: sel.day };
  if (mode === 'month') {
    const [y, m] = sel.month.split('-').map(Number);
    return { from: `${sel.month}-01`, to: `${sel.month}-${pad(lastDay(y, m))}`, label: `${MONTHS[m - 1]} ${y}` };
  }
  if (mode === 'year') return { from: `${sel.year}-01-01`, to: `${sel.year}-12-31`, label: String(sel.year) };
  return { from: sel.from, to: sel.to, label: sel.from === sel.to ? sel.from : `${sel.from} → ${sel.to}` };
}

function defaults() {
  const now = new Date();
  const yesterday = new Date(now); yesterday.setDate(now.getDate() - 1);
  const lastMonth = new Date(now.getFullYear(), now.getMonth() - 1, 1);
  const firstThis = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-01`;
  const firstLast = iso(lastMonth);
  return {
    a: { day: iso(now), month: firstThis.slice(0, 7), year: now.getFullYear(), from: firstThis, to: iso(now) },
    b: { day: iso(yesterday), month: firstLast.slice(0, 7), year: now.getFullYear() - 1, from: firstLast, to: iso(new Date(now.getFullYear(), now.getMonth(), 0)) },
  };
}

export default function CompareScreen({ user, online }) {
  const isAdmin = (user.permissions || []).includes('users');
  const { width } = useWindowDimensions();
  const wide = width >= 760;
  const [mode, setMode] = useState('month');
  const [sel, setSel] = useState(defaults);
  const [station, setStation] = useState('');
  const [topic, setTopic] = useState('overview');
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const [loading, setLoading] = useState(false);
  const [picker, setPicker] = useState(null);     // { side, field }
  const [crewFocus, setCrewFocus] = useState(null);

  const A = rangeOf(mode, sel.a);
  const B = rangeOf(mode, sel.b);
  const labels = [`A · ${A.label}`, `B · ${B.label}`];

  const load = useCallback(async () => {
    if (!online) return;
    setLoading(true);
    try {
      const q = `a_from=${A.from}&a_to=${A.to}&b_from=${B.from}&b_to=${B.to}${station ? `&station=${station}` : ''}`;
      setData(await api(`/compare?${q}`));
      setError(null);
    } catch (e) {
      setError(e.message);
    }
    setLoading(false);
  }, [online, A.from, A.to, B.from, B.to, station]);
  useEffect(() => { load(); }, [load]);

  const months = useMemo(() => {
    const out = []; const now = new Date();
    for (let i = 0; i < 48; i += 1) {
      const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
      out.push({ value: `${d.getFullYear()}-${pad(d.getMonth() + 1)}`, label: `${MONTHS[d.getMonth()]} ${d.getFullYear()}` });
    }
    return out;
  }, []);
  const years = useMemo(() => Array.from({ length: 8 }, (_, i) => new Date().getFullYear() - i), []);

  const setSide = (side, patch) => setSel((s) => ({ ...s, [side]: { ...s[side], ...patch } }));

  /* ---------------------------- pickers ---------------------------- */
  function PeriodPicker({ side }) {
    const s = sel[side];
    const color = side === 'a' ? COMPARE_COLORS.a : COMPARE_COLORS.b;
    return (
      <View style={{ flex: 1, minWidth: 220, borderLeftWidth: 4, borderLeftColor: color, paddingLeft: 10 }}>
        <Text style={{ fontSize: 13, fontWeight: '800', color, marginBottom: 4 }}>Period {side.toUpperCase()}</Text>
        {mode === 'day' && <Select label="Day" valueLabel={s.day} onPress={() => setPicker({ side, field: 'day' })} />}
        {mode === 'month' && <Select label="Month" valueLabel={rangeOf('month', s).label} onPress={() => setPicker({ side, field: 'month' })} />}
        {mode === 'year' && <Select label="Year" valueLabel={String(s.year)} onPress={() => setPicker({ side, field: 'year' })} />}
        {mode === 'custom' && (
          <View style={[styles.row, styles.gap8]}>
            <View style={styles.flex1}><Select label="From" valueLabel={s.from} onPress={() => setPicker({ side, field: 'from' })} /></View>
            <View style={styles.flex1}><Select label="To" valueLabel={s.to} onPress={() => setPicker({ side, field: 'to' })} /></View>
          </View>
        )}
      </View>
    );
  }

  const a = data?.a;
  const b = data?.b;

  return (
    <ScrollView style={styles.screen} contentContainerStyle={styles.scroll}>
      <PageHeader
        title="Sales comparison"
        description="Compare any two periods side by side: revenue, revenue per passenger (RPP), routes, products, crew and targets."
        right={<Button title={loading ? 'Loading…' : 'Refresh'} tone="ghost" small onPress={load} disabled={loading || !online} />}
      />
      {!online && <Banner tone="warning" message="The comparison needs a connection." />}
      {!!error && <Banner tone="danger" message={error} />}

      <Reveal>
        <Card>
          <View style={[styles.wrap, { marginBottom: 10 }]}>
            {MODES.map(([k, l]) => <Chip key={k} label={l} active={mode === k} onPress={() => setMode(k)} />)}
          </View>
          <View style={[styles.row, { gap: 14, flexWrap: 'wrap' }]}>
            <PeriodPicker side="a" />
            <PeriodPicker side="b" />
          </View>
          <View style={[styles.row, styles.gap8, { flexWrap: 'wrap', alignItems: 'flex-end' }]}>
            <View style={{ flex: 1, minWidth: 200 }}>
              <Select label="Route / station" valueLabel={station ? `${station} (both directions)` : 'All routes'} onPress={() => setPicker({ field: 'station' })} />
            </View>
            <Button title="Swap A and B" tone="ghost" small onPress={() => setSel((s) => ({ a: s.b, b: s.a }))} style={{ marginBottom: 12 }} />
          </View>
          <Text style={[styles.label, { marginTop: 4, marginBottom: 6 }]}>What to compare</Text>
          <View style={styles.wrap}>
            {TOPICS.map(([k, l]) => <Chip key={k} label={l} active={topic === k} onPress={() => setTopic(k)} />)}
          </View>
        </Card>
      </Reveal>

      {a && b && (
        <>
          <HeadlineDuel a={a} b={b} labels={labels} wide={wide} />

          {topic === 'overview' && (
            <Reveal index={1}>
              <Card>
                <SectionTitle title="Every figure, A against B" description="Each row is scaled on its own; the arrow is the change from B to A." />
                <CompareBars perRow labels={['A', 'B']} rows={[
                  { label: 'Revenue', a: a.revenue, b: b.revenue, format: money },
                  { label: 'Revenue per passenger (RPP)', a: a.rpp, b: b.rpp, format: money },
                  { label: 'Passengers', a: a.passengers, b: b.passengers, format: compact },
                  { label: 'Flights', a: a.flights, b: b.flights, format: (v) => String(v) },
                  { label: 'Units sold', a: a.units, b: b.units, format: compact },
                  { label: 'Transactions', a: a.transactions, b: b.transactions, format: compact },
                  { label: 'Average basket', a: a.basket, b: b.basket, format: money },
                  { label: 'Revenue per flight', a: a.revenue_per_flight, b: b.revenue_per_flight, format: money },
                  { label: 'Gross margin', a: a.margin, b: b.margin, format: money },
                  { label: 'Crew commission', a: a.commission, b: b.commission, format: money },
                ]}
                />
              </Card>
            </Reveal>
          )}

          {topic === 'trend' && (
            <Reveal index={1}>
              <Card>
                <SectionTitle title="Revenue day by day" description="Day 1 of A is drawn against day 1 of B, so periods of different dates line up." />
                <DualLineChart labels={labels} a={a.series.map((d) => ({ value: d.revenue }))} b={b.series.map((d) => ({ value: d.revenue }))} format={compact} />
              </Card>
              <Card>
                <SectionTitle title="RPP day by day" />
                <DualLineChart labels={labels} a={a.series.map((d) => ({ value: d.rpp }))} b={b.series.map((d) => ({ value: d.rpp }))} format={compact} />
              </Card>
            </Reveal>
          )}

          {topic === 'target' && (
            <Reveal index={1}>
              <Card>
                <SectionTitle title="Against target" description="Targets are set by the administrator per month; a month without its own target uses the default." />
                <View style={[styles.row, { gap: 14, flexWrap: 'wrap' }]}>
                  {[['A', a, COMPARE_COLORS.a, labels[0]], ['B', b, COMPARE_COLORS.b, labels[1]]].map(([k, p, color, l]) => (
                    <View key={k} style={{ flex: 1, minWidth: 240, padding: 12, borderRadius: 12, backgroundColor: COLORS.surfaceAlt, borderTopWidth: 4, borderTopColor: color }}>
                      <Text style={{ fontSize: 13, fontWeight: '700', color }}>{l}</Text>
                      <Text style={{ fontSize: 26, fontWeight: '800', color: COLORS.text, marginTop: 4 }}>{money(p.rpp)}</Text>
                      <Text style={styles.mono}>RPP · target {money(p.target_rpp)} · {p.achievement}%</Text>
                      <View style={{ marginVertical: 8 }}><ProgressBar value={p.rpp} max={p.target_rpp} /></View>
                      {p.target_revenue != null && (
                        <>
                          <Text style={styles.mono}>Revenue {money(p.revenue)} of target {money(p.target_revenue)} · {p.revenue_achievement}%</Text>
                          <View style={{ marginTop: 6 }}><ProgressBar value={p.revenue} max={p.target_revenue} /></View>
                        </>
                      )}
                      <Text style={[styles.mono, { marginTop: 6 }]}>
                        {p.rpp >= p.target_rpp ? `Ahead by ${money(p.rpp - p.target_rpp)} per passenger` : `Short by ${money(p.target_rpp - p.rpp)} per passenger`}
                      </Text>
                    </View>
                  ))}
                </View>
              </Card>
              <TargetsCard isAdmin={isAdmin} onChanged={load} />
            </Reveal>
          )}

          {topic === 'routes' && (
            <Reveal index={1}>
              <Card>
                <SectionTitle title="Revenue by route" description="Both directions together (KTM-DOH-KTM shows as DOH)." />
                <CompareBars labels={['A', 'B']} rows={union(a.stations, b.stations, (s) => s.station, (s) => s.revenue).map((r) => ({ ...r, format: money }))} />
              </Card>
              <Card>
                <SectionTitle title="RPP by route" />
                <CompareBars perRow labels={['A', 'B']} rows={union(a.stations, b.stations, (s) => s.station, (s) => s.rpp).map((r) => ({ ...r, format: money }))} />
              </Card>
            </Reveal>
          )}

          {topic === 'products' && (
            <Reveal index={1}>
              <Card>
                <SectionTitle title="Products by revenue" />
                <CompareBars labels={['A', 'B']} rows={union(a.products, b.products, (p) => p.name, (p) => p.revenue).slice(0, 15).map((r) => ({ ...r, format: money }))} />
              </Card>
              <Card>
                <SectionTitle title="Products by units" />
                <CompareBars labels={['A', 'B']} rows={union(a.products, b.products, (p) => p.name, (p) => p.units).slice(0, 15)} />
              </Card>
            </Reveal>
          )}

          {topic === 'crew' && (
            <Reveal index={1}>
              <Card>
                <SectionTitle title="Crew performance" description="Sales each crew member recorded on their own login. Tap a name to see them alone." />
                {(() => {
                  const rows = union(a.crew, b.crew, (c) => `${c.name} (${c.crew_code})`, (c) => c.revenue);
                  const shown = crewFocus ? rows.filter((r) => r.label === crewFocus) : rows.slice(0, 20);
                  return (
                    <>
                      {!!crewFocus && <Button title="Show all crew" tone="ghost" small onPress={() => setCrewFocus(null)} style={{ alignSelf: 'flex-start' }} />}
                      <View style={[styles.wrap, { marginBottom: 8 }]}>
                        {rows.slice(0, 20).map((r) => <Chip key={r.label} label={r.label.split(' (')[0]} active={crewFocus === r.label} onPress={() => setCrewFocus(crewFocus === r.label ? null : r.label)} />)}
                      </View>
                      <CompareBars labels={['A', 'B']} rows={shown.map((r) => ({ ...r, format: money }))} />
                      {crewFocus && (() => {
                        const pick = (list) => list.find((c) => `${c.name} (${c.crew_code})` === crewFocus) || { revenue: 0, units: 0, transactions: 0, flights: 0 };
                        const ca = pick(a.crew); const cb = pick(b.crew);
                        return (
                          <View style={{ marginTop: 10 }}>
                            <CompareBars perRow labels={['A', 'B']} rows={[
                              { label: 'Units sold', a: ca.units, b: cb.units },
                              { label: 'Transactions', a: ca.transactions, b: cb.transactions },
                              { label: 'Flights sold on', a: ca.flights, b: cb.flights, format: (v) => String(v) },
                              { label: 'Revenue per flight', a: ca.flights ? ca.revenue / ca.flights : 0, b: cb.flights ? cb.revenue / cb.flights : 0, format: money },
                            ]}
                            />
                          </View>
                        );
                      })()}
                    </>
                  );
                })()}
              </Card>
            </Reveal>
          )}

          {topic === 'currency' && (
            <Reveal index={1}>
              <Card>
                <SectionTitle title="Revenue by payment currency (NPR value)" />
                <CompareBars labels={['A', 'B']} rows={union(a.currencies, b.currencies, (c) => c.currency, (c) => c.revenue).map((r) => ({ ...r, format: money }))} />
              </Card>
            </Reveal>
          )}
        </>
      )}

      <CalendarModal
        visible={!!picker && ['day', 'from', 'to'].includes(picker.field)}
        title={picker ? `Period ${String(picker.side || '').toUpperCase()}: ${picker.field}` : ''}
        value={picker && picker.side ? sel[picker.side][picker.field] : todayString()}
        onSelect={(value) => {
          const { side, field } = picker;
          const patch = { [field]: value };
          if (field === 'from' && value > sel[side].to) patch.to = value;
          if (field === 'to' && value < sel[side].from) patch.from = value;
          setSide(side, patch);
          setPicker(null);
        }}
        onClose={() => setPicker(null)}
      />
      <OptionModal
        visible={picker?.field === 'month'}
        title="Month"
        options={months}
        selectedValue={picker?.side ? sel[picker.side].month : ''}
        onSelect={(value) => { setSide(picker.side, { month: value }); setPicker(null); }}
        onClose={() => setPicker(null)}
      />
      <OptionModal
        visible={picker?.field === 'year'}
        title="Year"
        options={years.map((y) => ({ value: y, label: String(y) }))}
        selectedValue={picker?.side ? sel[picker.side].year : ''}
        onSelect={(value) => { setSide(picker.side, { year: value }); setPicker(null); }}
        onClose={() => setPicker(null)}
      />
      <OptionModal
        visible={picker?.field === 'station'}
        title="Route / station"
        options={[{ value: '', label: 'All routes' }, ...((data?.stations) || []).map((s) => ({ value: s, label: s }))]}
        selectedValue={station}
        onSelect={(value) => { setStation(value); setPicker(null); }}
        onClose={() => setPicker(null)}
      />
    </ScrollView>
  );
}

/** Rows for A and B from two lists, matched by key, largest first. */
function union(listA = [], listB = [], key, value) {
  const map = new Map();
  listA.forEach((x) => map.set(key(x), { label: key(x), a: Number(value(x)) || 0, b: 0 }));
  listB.forEach((x) => {
    const row = map.get(key(x)) || { label: key(x), a: 0, b: 0 };
    row.b = Number(value(x)) || 0;
    map.set(key(x), row);
  });
  return [...map.values()].sort((p, q) => Math.max(q.a, q.b) - Math.max(p.a, p.b));
}

/** The two headline cards: revenue and RPP for A and B, with the change. */
function HeadlineDuel({ a, b, labels, wide }) {
  const items = [
    ['Revenue', a.revenue, b.revenue, npr],
    ['RPP', a.rpp, b.rpp, npr],
    ['Passengers', a.passengers, b.passengers, compact],
    ['Flights', a.flights, b.flights, (v) => String(v)],
  ];
  return (
    <View style={[styles.row, { gap: 12, flexWrap: 'wrap', marginBottom: 12 }]}>
      {items.map(([label, va, vb, fmt], i) => {
        const change = pct(va, vb);
        const up = change > 0.05; const down = change < -0.05;
        return (
          <Reveal key={label} index={i} style={{ flexGrow: 1, flexBasis: wide ? 200 : 120, minWidth: wide ? 160 : 120 }}>
            <View style={{
              backgroundColor: COLORS.primaryDark, borderRadius: 14, padding: 14,
              shadowColor: '#0B2545', shadowOpacity: 0.25, shadowRadius: 12, shadowOffset: { width: 0, height: 6 }, elevation: 4,
            }}
            >
              <Text style={{ fontSize: 12, color: '#B9CCE3', fontWeight: '600', letterSpacing: 0.4 }}>{label.toUpperCase()}</Text>
              <Text style={{ fontSize: wide ? 22 : 17, color: '#FFFFFF', fontWeight: '800', marginTop: 4 }} numberOfLines={1} adjustsFontSizeToFit>{fmt(va)}</Text>
              <Text style={{ fontSize: 12, color: '#D7E3F1', marginTop: 2 }} numberOfLines={1}>B: {fmt(vb)}</Text>
              <View style={{
                alignSelf: 'flex-start', marginTop: 8, paddingHorizontal: 8, paddingVertical: 3, borderRadius: 999,
                backgroundColor: up ? 'rgba(52,199,123,0.22)' : down ? 'rgba(255,107,94,0.22)' : 'rgba(255,255,255,0.12)',
              }}
              >
                <Text style={{ fontSize: 12, fontWeight: '800', color: up ? '#7BE3A8' : down ? '#FFB1A8' : '#E3ECF7' }}>
                  {up ? '▲' : down ? '▼' : '●'} {Math.abs(change).toFixed(1)}%
                </Text>
              </View>
            </View>
          </Reveal>
        );
      })}
      <Text style={[styles.mono, { width: '100%' }]}>{labels[0]}  vs  {labels[1]}</Text>
    </View>
  );
}

/* ------------------------------------------------------------------ */
/* Targets (set and changed by the administrator)                      */
/* ------------------------------------------------------------------ */
export function TargetsCard({ isAdmin, onChanged }) {
  const [data, setData] = useState(null);
  const [form, setForm] = useState({ month: todayString().slice(0, 7), target_rpp: '', target_revenue: '' });
  const [message, setMessage] = useState(null);
  const [busy, setBusy] = useState(false);
  const load = useCallback(() => api('/sales-targets').then(setData).catch((e) => setMessage({ tone: 'danger', text: e.message })), []);
  useEffect(() => { load(); }, [load]);

  async function save(month, rpp, revenue) {
    if (!(Number(rpp) > 0)) return setMessage({ tone: 'danger', text: 'Enter a target RPP above 0.' });
    setBusy(true);
    try {
      setData(await api('/sales-targets', { method: 'PUT', body: { month, target_rpp: Number(rpp), target_revenue: revenue === '' || revenue == null ? null : Number(revenue) } }));
      setMessage({ tone: 'success', text: `Target for ${month === 'DEFAULT' ? 'every other month' : month} saved.` });
      setForm((f) => ({ ...f, target_rpp: '', target_revenue: '' }));
      onChanged?.();
    } catch (e) {
      setMessage({ tone: 'danger', text: e.message });
    }
    setBusy(false);
  }

  async function remove(month) {
    if (!await confirm({ title: `Remove the target for ${month}?`, message: 'That month then uses the default target.', confirmText: 'Remove', tone: 'danger' })) return;
    try {
      setData(await api(`/sales-targets/${month}`, { method: 'DELETE' }));
      onChanged?.();
    } catch (e) {
      setMessage({ tone: 'danger', text: e.message });
    }
  }

  if (!data) return null;
  return (
    <Card>
      <SectionTitle title="Targets" description={isAdmin ? 'Set the RPP target (and, if you like, a revenue target) per month. Months without one use the default.' : 'Set by the administrator.'} />
      {message && <Notice message={message} />}
      <View style={[styles.rowBetween, { paddingVertical: 6 }]}>
        <Text style={{ fontSize: 14, fontWeight: '700', color: COLORS.text }}>Default</Text>
        <Text style={{ fontSize: 14, color: COLORS.text }}>RPP {npr(data.default.target_rpp)}{data.default.target_revenue ? ` · revenue ${npr(data.default.target_revenue)}/month` : ''}</Text>
      </View>
      {data.months.map((t) => (
        <View key={t.month} style={[styles.rowBetween, { paddingVertical: 6, borderTopWidth: 1, borderTopColor: COLORS.border }]}>
          <Text style={{ fontSize: 14, fontWeight: '600', color: COLORS.text }}>{MONTHS[Number(t.month.slice(5)) - 1]} {t.month.slice(0, 4)}</Text>
          <View style={[styles.row, { gap: 8, alignItems: 'center' }]}>
            <Text style={{ fontSize: 13, color: COLORS.text }}>RPP {npr(t.target_rpp)}{t.target_revenue ? ` · ${npr(t.target_revenue)}` : ''}</Text>
            {isAdmin && (
              <Pressable onPress={() => remove(t.month)} accessibilityLabel={`Remove the target for ${t.month}`} hitSlop={8}>
                <Text style={{ color: COLORS.danger, fontSize: 16 }}>×</Text>
              </Pressable>
            )}
          </View>
        </View>
      ))}
      {isAdmin && (
        <View style={{ marginTop: 10, paddingTop: 10, borderTopWidth: 1, borderTopColor: COLORS.border }}>
          <View style={[styles.row, { gap: 8, flexWrap: 'wrap' }]}>
            <View style={{ flex: 1, minWidth: 130 }}>
              <Field label="Month (YYYY-MM) or DEFAULT" value={form.month} onChangeText={(v) => setForm({ ...form, month: v.toUpperCase().slice(0, 7) })} autoCapitalize="characters" />
            </View>
            <View style={{ flex: 1, minWidth: 110 }}>
              <Field label="Target RPP (NPR)" value={form.target_rpp} onChangeText={(v) => setForm({ ...form, target_rpp: v.replace(/[^0-9.]/g, '') })} keyboardType="decimal-pad" />
            </View>
            <View style={{ flex: 1, minWidth: 140 }}>
              <Field label="Revenue target (optional)" value={form.target_revenue} onChangeText={(v) => setForm({ ...form, target_revenue: v.replace(/[^0-9.]/g, '') })} keyboardType="decimal-pad" />
            </View>
          </View>
          <Button title={busy ? 'Saving…' : 'Save target'} onPress={() => save(form.month, form.target_rpp, form.target_revenue)} disabled={busy || !/^(DEFAULT|\d{4}-(0[1-9]|1[0-2]))$/.test(form.month)} style={{ alignSelf: 'flex-start' }} />
        </View>
      )}
    </Card>
  );
}
