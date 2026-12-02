import React, { useCallback, useEffect, useState } from 'react';
import { ScrollView, View } from 'react-native';
import { Text, TextInput } from '../text';

import { api } from '../api';
import { ChartSwitch, MultiBarChart, MultiLineChart, CompareBars, CompareLegend } from '../charts';
import { CHART_COLORS, COLORS, MONTHS, compact, npr as nprBase, styles } from '../theme';
import { Banner, Button, Card, OptionModal, SectionTitle, Select } from '../ui';

/*
 * 7.22: Morning vs Day vs Night, flight by flight (number + departure time),
 * passenger segments (by payment currency) and the monthly trend by time band.
 * Target = passengers x the month's RPP target; Variation = actual - target.
 */

const BAND_COLORS = ['#E0A100', '#0B4F8A', '#3D2C8D', '#12805C', '#C2255C', '#0E7490', '#7C7F00'];
const pct = (v) => (v == null ? '—' : `${v > 0 ? '+' : ''}${Number(v).toFixed(1)}%`);
const monthLabel = (ym) => `${MONTHS[Number(ym.slice(5, 7)) - 1]?.slice(0, 3) || ym} ${ym.slice(2, 4)}`;

export function Table({ head, rows, widths, footer }) {
  const w = (i) => ({ flex: widths?.[i] || 1, minWidth: 0 });
  const cell = (v, i, bold, color) => (
    <View key={i} style={[w(i), { paddingHorizontal: 8, paddingVertical: 7, borderRightWidth: i < head.length - 1 ? 1 : 0, borderRightColor: COLORS.border }]}>
      {React.isValidElement(v) ? <View style={{ alignItems: i ? 'flex-end' : 'flex-start' }}>{v}</View>
        : typeof v === 'object' && v !== null && !Array.isArray(v) && v.text !== undefined
        ? (
          <>
            <Text style={{ fontSize: 13.5, color: v.color || COLORS.text, fontWeight: v.bold || bold ? '700' : '400', textAlign: i ? 'right' : 'left' }}>{v.text}</Text>
            {!!v.sub && <Text style={{ fontSize: 11.5, color: COLORS.muted, textAlign: i ? 'right' : 'left' }}>{v.sub}</Text>}
          </>
        )
        : <Text style={{ fontSize: 13.5, color: color || COLORS.text, fontWeight: bold ? '700' : '400', textAlign: i ? 'right' : 'left' }}>{v}</Text>}
    </View>
  );
  return (
    <ScrollView horizontal showsHorizontalScrollIndicator contentContainerStyle={{ flexGrow: 1 }}>
      <View style={{ flexGrow: 1, minWidth: Math.max(560, head.length * 105), borderWidth: 1, borderColor: COLORS.border, borderRadius: 8, overflow: 'hidden' }}>
        <View style={{ flexDirection: 'row', backgroundColor: COLORS.surfaceAlt, borderBottomWidth: 1, borderBottomColor: COLORS.border }}>
          {head.map((h, i) => cell(h, i, true, COLORS.muted))}
        </View>
        {rows.map((r, k) => (
          <View key={k} style={{ flexDirection: 'row', borderBottomWidth: k < rows.length - 1 || footer ? 1 : 0, borderBottomColor: COLORS.border }}>
            {r.map((v, i) => cell(v, i))}
          </View>
        ))}
        {footer && (
          <View style={{ flexDirection: 'row', backgroundColor: COLORS.surfaceAlt }}>
            {footer.map((v, i) => cell(v, i, true))}
          </View>
        )}
      </View>
    </ScrollView>
  );
}

const varCell = (row, money) => ({
  text: row.variation == null ? '—' : `${row.variation > 0 ? '+' : ''}${money(row.variation)}`,
  sub: pct(row.variation_pct),
  color: row.variation_pct == null ? COLORS.muted : row.variation >= 0 ? COLORS.success : COLORS.danger,
});

function total(rows) {
  const t = rows.reduce((a, r) => ({
    flights: a.flights + r.flights, passengers: a.passengers + r.passengers, actual: a.actual + r.actual, target: a.target + r.target,
  }), { flights: 0, passengers: 0, actual: 0, target: 0 });
  t.variation = t.actual - t.target;
  t.variation_pct = t.target ? (t.variation / t.target) * 100 : null;
  t.rpp = t.passengers ? t.actual / t.passengers : 0;
  return t;
}

/** The figures by time band, by flight number and time, and by segment. */
function BandTables({ data, money, view }) {
  const bandRow = (b) => [
    { text: b.label, sub: b.range || (b.key === 'NONE' ? 'no departure time or sale' : '') },
    String(b.flights), b.passengers.toLocaleString('en-US'), money(b.actual), money(b.target), varCell(b, money), money(b.rpp),
  ];
  const t = total(data.bands);
  if (view === 'flight') {
    return (
      <Table
        head={['Flight / time', 'Band', 'Flights', 'Passengers', 'Actual', 'Target', 'Variation', 'Rev / pax']}
        widths={[1.5, 0.9, 0.7, 0.9, 1.1, 1.1, 1.2, 0.9]}
        rows={data.flights.map((f) => [
          { text: `${f.flight_number} · ${f.time || 'no time'}`, sub: f.sector },
          f.label, String(f.flights), f.passengers.toLocaleString('en-US'), money(f.actual), money(f.target), varCell(f, money), money(f.rpp),
        ])}
        footer={['Total', '', String(t.flights), t.passengers.toLocaleString('en-US'), money(t.actual), money(t.target), varCell(t, money).text, money(t.rpp)]}
      />
    );
  }
  return (
    <Table
      head={['Time band', 'Flights', 'Passengers', 'Actual', 'Target', 'Variation', 'Rev / pax']}
      widths={[1.4, 0.7, 0.9, 1.1, 1.1, 1.2, 0.9]}
      rows={data.bands.map(bandRow)}
      footer={['Total', String(t.flights), t.passengers.toLocaleString('en-US'), money(t.actual), money(t.target), varCell(t, money).text, money(t.rpp)]}
    />
  );
}

function SegmentTable({ data, money }) {
  return (
    <Table
      head={['Segment', 'Revenue', 'Share', 'Transactions', 'Avg sale', 'Before', 'Variation']}
      widths={[1.5, 1.1, 0.7, 0.9, 1, 1.1, 1.1]}
      rows={data.segments.map((s) => [
        { text: s.label, sub: (s.seen_currencies.length ? s.seen_currencies : s.currencies).join(', ') },
        money(s.revenue), `${s.share.toFixed(1)}%`, String(s.transactions), money(s.avg_sale), money(s.previous),
        {
          text: s.variation_pct == null ? (s.revenue ? 'new' : '—') : pct(s.variation_pct),
          color: s.variation_pct == null ? COLORS.muted : s.variation_pct >= 0 ? COLORS.success : COLORS.danger,
        },
      ])}
    />
  );
}

function Trend({ data, scale = 1 }) {
  const [mode, setMode] = useState('actual');
  const labels = data.trend.map((t) => monthLabel(t.month));
  const series = data.trend_bands.map((b, i) => ({
    label: b.label,
    color: b.key === 'NONE' ? COLORS.muted : BAND_COLORS[i % BAND_COLORS.length],
    values: data.trend.map((t) => (mode === 'actual'
      ? (t.bands[b.key]?.actual || 0) * scale
      : t.bands[b.key]?.variation_pct ?? null)),
  }));
  return (
    <View>
      <ChartSwitch options={[['actual', 'Actual revenue (line)'], ['variation', 'Variation % (bars)']]} value={mode} onChange={setMode} />
      <View style={{ height: 8 }} />
      {mode === 'actual'
        ? <MultiLineChart labels={labels} series={series} />
        : <MultiBarChart labels={labels} series={series} format={(v) => `${Math.round(v)}%`} fullFormat={(v) => pct(v)} />}
    </View>
  );
}

/** Admin: rename bands and segments, move band start times, set currencies. */
function BandSettings({ settings, onSaved, onClose }) {
  const [bands, setBands] = useState(settings.bands.map((b) => ({ ...b })));
  const [segments, setSegments] = useState(settings.segments.map((s) => ({ ...s, text: s.currencies.join(', ') })));
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);
  const input = { borderWidth: 1, borderColor: COLORS.border, borderRadius: 8, paddingHorizontal: 10, paddingVertical: 7, fontSize: 14, color: COLORS.text, backgroundColor: COLORS.surface };
  async function save() {
    setBusy(true); setError(null);
    try {
      const saved = await api('/time-bands/settings', {
        method: 'PUT',
        body: {
          bands: bands.map(({ key, label, start }) => ({ key, label, start })),
          segments: segments.map(({ key, label, text }) => ({ key, label, currencies: text.split(/[\s,;/]+/).filter(Boolean) })),
        },
      });
      onSaved(saved);
    } catch (e) { setError(e.message); }
    setBusy(false);
  }
  return (
    <View style={{ padding: 12, borderRadius: 10, backgroundColor: COLORS.surfaceAlt, marginBottom: 10 }}>
      <Text style={{ fontWeight: '700', color: COLORS.text, marginBottom: 6 }}>Time bands (start time, HH:MM; each runs to the next one)</Text>
      {bands.map((b, i) => (
        <View key={i} style={[styles.row, { gap: 8, marginBottom: 6 }]}>
          <TextInput value={b.label} onChangeText={(v) => setBands(bands.map((x, j) => (j === i ? { ...x, label: v } : x)))} style={[input, { flex: 1 }]} accessibilityLabel="Band name" />
          <TextInput value={b.start} onChangeText={(v) => setBands(bands.map((x, j) => (j === i ? { ...x, start: v } : x)))} style={[input, { width: 80 }]} accessibilityLabel="Band start time" />
        </View>
      ))}
      <Text style={{ fontWeight: '700', color: COLORS.text, marginVertical: 6 }}>Passenger segments (by the currency the passenger paid in; leave one empty for all others)</Text>
      {segments.map((s, i) => (
        <View key={i} style={[styles.row, { gap: 8, marginBottom: 6 }]}>
          <TextInput value={s.label} onChangeText={(v) => setSegments(segments.map((x, j) => (j === i ? { ...x, label: v } : x)))} style={[input, { flex: 1 }]} accessibilityLabel="Segment name" />
          <TextInput value={s.text} onChangeText={(v) => setSegments(segments.map((x, j) => (j === i ? { ...x, text: v.toUpperCase() } : x)))} style={[input, { flex: 1.4 }]} placeholder="all others" accessibilityLabel="Segment currencies" />
        </View>
      ))}
      {!!error && <Banner tone="danger" message={error} />}
      <View style={[styles.row, { gap: 8, marginTop: 6 }]}>
        <Button title={busy ? 'Saving…' : 'Save names'} small onPress={save} disabled={busy} />
        <Button title="Cancel" small tone="ghost" onPress={onClose} />
      </View>
    </View>
  );
}

/**
 * Dashboard card. `query` is the dashboard filter ("year=2026&month=3…");
 * `money` prints an NPR amount in the dashboard's currency; `scale` converts
 * NPR to it for the chart axis.
 */
export function TimeBandsCard({ query, money = nprBase, scale = 1, isAdmin }) {
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const [flight, setFlight] = useState('');
  const [picker, setPicker] = useState(false);
  const [view, setView] = useState('band');
  const [editing, setEditing] = useState(false);
  const load = useCallback(async () => {
    try {
      setData(await api(`/time-bands?${query}${flight ? `&flight_number=${encodeURIComponent(flight)}` : ''}`));
      setError(null);
    } catch (e) { setError(e.message); }
  }, [query, flight]);
  useEffect(() => { load(); }, [load]);
  if (error) return <Card><Banner tone="danger" message={error} /></Card>;
  if (!data) return null;
  return (
    <>
      <Card>
        <SectionTitle
          title="Morning vs Day vs Night"
          description={`By scheduled departure time: ${data.settings.bands.map((b) => `${b.label} ${b.range}`).join(' · ')}. Target = passengers × the month's RPP target.`}
          right={isAdmin ? <Button title="Rename" small tone="ghost" onPress={() => setEditing((v) => !v)} /> : null}
        />
        {editing && (
          <BandSettings settings={data.settings} onClose={() => setEditing(false)}
            onSaved={() => { setEditing(false); load(); }} />
        )}
        <View style={[styles.row, { gap: 8, flexWrap: 'wrap', alignItems: 'flex-end', marginBottom: 8 }]}>
          <ChartSwitch options={[['band', 'By time band'], ['flight', 'By flight number & time']]} value={view} onChange={setView} />
          <Select label="Flight number" valueLabel={flight || 'All flights'} onPress={() => setPicker(true)} style={{ minWidth: 180, marginBottom: 0 }} />
        </View>
        <BandTables data={data} money={money} view={view} />
        {(data.untimed_flights > 0 || data.first_sale_timed > 0) && (
          <Text style={[styles.mono, { marginTop: 6 }]}>
            {data.first_sale_timed ? `${data.first_sale_timed} flight(s) have no departure time; the time of their first sale is used. ` : ''}
            {data.untimed_flights ? `${data.untimed_flights} flight(s) have neither and are under "No time". ` : ''}
            Inventory can enter the departure time on the Flights tab.
          </Text>
        )}
      </Card>

      <Card>
        <SectionTitle
          title="Variation by passenger segment"
          description={`By the currency each passenger paid in. "Before" is the same number of days just before (${data.segment_previous.from} to ${data.segment_previous.to}).${isAdmin ? ' Tap Rename above to change the names or currencies.' : ''}`}
        />
        <SegmentTable data={data} money={money} />
      </Card>

      <Card>
        <SectionTitle title="Monthly trend by time band" description="Actual revenue per band as lines; variation against target (%) as bars." />
        <Trend data={data} scale={scale} />
      </Card>

      <OptionModal
        visible={picker}
        title="Flight number"
        searchable
        options={[{ value: '', label: 'All flights' }, ...(data.flight_numbers || []).map((f) => ({ value: f, label: f }))]}
        selectedValue={flight}
        onSelect={(v) => { setFlight(v); setPicker(false); }}
        onClose={() => setPicker(false)}
      />
    </>
  );
}

/** Comparison screen: period A against period B, by time band and by segment. */
export function TimeBandsCompare({ a, b, labels = ['A', 'B'] }) {
  const [metric, setMetric] = useState('actual');
  if (!a || !b) return null;
  const keys = [...new Set([...a.bands, ...b.bands].map((x) => x.key))];
  const find = (set, k) => set.find((x) => x.key === k) || { flights: 0, passengers: 0, actual: 0, target: 0, rpp: 0, variation_pct: null, label: k };
  const change = (x, y) => (y ? `${x >= y ? '+' : ''}${(((x - y) / y) * 100).toFixed(1)}%` : '—');
  const metricOf = (r) => (metric === 'actual' ? r.actual : metric === 'rpp' ? r.rpp : metric === 'passengers' ? r.passengers : r.flights);
  const fmt = metric === 'actual' || metric === 'rpp' ? nprBase : (v) => Number(v).toLocaleString('en-US');
  const segKeys = [...new Set([...a.segments, ...b.segments].map((x) => x.key))];
  const seg = (set, k) => set.find((x) => x.key === k) || { revenue: 0, share: 0, label: k };
  const trendA = a.trend || [];
  const trendB = b.trend || [];
  return (
    <>
      <Card>
        <SectionTitle title="Morning vs Day vs Night" description={`${labels[0]} against ${labels[1]}, by scheduled departure time.`} />
        <ChartSwitch options={[['actual', 'Actual'], ['rpp', 'Rev / pax'], ['passengers', 'Passengers'], ['flights', 'Flights']]} value={metric} onChange={setMetric} />
        <View style={{ height: 8 }} />
        <CompareLegend labels={labels} />
        <CompareBars rows={keys.map((k) => ({ label: find(a.bands, k).label || find(b.bands, k).label, a: metricOf(find(a.bands, k)), b: metricOf(find(b.bands, k)) }))}
          labels={['A', 'B']} format={metric === 'actual' || metric === 'rpp' ? compact : (v) => String(v)} />
        <View style={{ height: 10 }} />
        <Table
          head={['Time band', `Actual ${labels[0]}`, `Actual ${labels[1]}`, 'Change', `Var ${labels[0]}`, `Var ${labels[1]}`, `Rev/pax ${labels[0]}`, `Rev/pax ${labels[1]}`]}
          widths={[1.2, 1.1, 1.1, 0.8, 0.8, 0.8, 0.9, 0.9]}
          rows={keys.map((k) => {
            const x = find(a.bands, k); const y = find(b.bands, k);
            return [{ text: x.label || y.label, sub: `${x.flights} / ${y.flights} flights` }, nprBase(x.actual), nprBase(y.actual), change(x.actual, y.actual),
              { text: pct(x.variation_pct), color: x.variation_pct == null ? COLORS.muted : x.variation_pct >= 0 ? COLORS.success : COLORS.danger },
              { text: pct(y.variation_pct), color: y.variation_pct == null ? COLORS.muted : y.variation_pct >= 0 ? COLORS.success : COLORS.danger },
              nprBase(x.rpp), nprBase(y.rpp)];
          })}
        />
        <Text style={[styles.mono, { marginTop: 6 }]}>Showing {fmt === nprBase ? 'NPR' : 'counts'}; Var = actual against target (passengers × RPP target).</Text>
      </Card>

      <Card>
        <SectionTitle title="Flight number & time" description="The same flight number flying at different times is shown on separate rows." />
        <Table
          head={['Flight / time', `Actual ${labels[0]}`, `Actual ${labels[1]}`, 'Change', `Rev/pax ${labels[0]}`, `Rev/pax ${labels[1]}`]}
          widths={[1.5, 1.1, 1.1, 0.8, 0.9, 0.9]}
          rows={(() => {
            const keyOf = (f) => `${f.flight_number}|${f.sector}|${f.time || f.key}`;
            const all = new Map();
            a.flights.forEach((f) => all.set(keyOf(f), { f, x: f }));
            b.flights.forEach((f) => { const e = all.get(keyOf(f)) || { f }; e.y = f; all.set(keyOf(f), e); });
            return [...all.values()].sort((p, q) => String(p.f.time).localeCompare(String(q.f.time))).map(({ f, x, y }) => [
              { text: `${f.flight_number} · ${f.time || 'no time'}`, sub: `${f.sector} · ${f.label}` },
              x ? nprBase(x.actual) : '—', y ? nprBase(y.actual) : '—', x && y ? change(x.actual, y.actual) : '—',
              x ? nprBase(x.rpp) : '—', y ? nprBase(y.rpp) : '—',
            ]);
          })()}
        />
      </Card>

      <Card>
        <SectionTitle title="Variation by passenger segment" description={`${labels[0]} against ${labels[1]}, by the currency each passenger paid in.`} />
        <CompareLegend labels={labels} />
        <CompareBars rows={segKeys.map((k) => ({ label: seg(a.segments, k).label, a: seg(a.segments, k).revenue, b: seg(b.segments, k).revenue }))} labels={['A', 'B']} />
        <View style={{ height: 10 }} />
        <Table
          head={['Segment', `Revenue ${labels[0]}`, `Revenue ${labels[1]}`, 'Change', `Share ${labels[0]}`, `Share ${labels[1]}`]}
          widths={[1.3, 1.1, 1.1, 0.8, 0.8, 0.8]}
          rows={segKeys.map((k) => {
            const x = seg(a.segments, k); const y = seg(b.segments, k);
            return [x.label, nprBase(x.revenue), nprBase(y.revenue), change(x.revenue, y.revenue), `${x.share.toFixed(1)}%`, `${y.share.toFixed(1)}%`];
          })}
        />
      </Card>

      {(trendA.length > 1 || trendB.length > 1) && (
        <Card>
          <SectionTitle title="Monthly trend by time band" description={`Actual revenue per band, month by month: ${labels[0]} solid colours, ${labels[1]} lighter.`} />
          <MultiLineChart
            labels={(trendA.length >= trendB.length ? trendA : trendB).map((t, i) => `${i + 1}`)}
            series={a.trend_bands.flatMap((band, i) => [
              { label: `${band.label} ${labels[0]}`, color: BAND_COLORS[i % BAND_COLORS.length], values: trendA.map((t) => t.bands[band.key]?.actual || 0) },
              { label: `${band.label} ${labels[1]}`, color: `${BAND_COLORS[i % BAND_COLORS.length]}77`, values: trendB.map((t) => t.bands[band.key]?.actual || 0) },
            ])}
          />
          <Text style={styles.mono}>Month 1 is the first month of each period.</Text>
        </Card>
      )}
    </>
  );
}

export { CHART_COLORS };
