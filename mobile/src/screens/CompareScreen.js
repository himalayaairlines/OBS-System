import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Pressable, ScrollView, View, useWindowDimensions } from 'react-native';
import { Text } from '../text';

import { TimeBandsCompare } from './TimeBands';
import { api } from '../api';
import {
  COMPARE_COLORS, ChangeChart, ChartSwitch, CompareBars, GroupedColumnChart, ProgressBar, Reveal, ShareCompare, TrendCompare,
} from '../charts';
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
  ['overview', 'Overview'], ['trend', 'Trend'], ['target', 'Against target'], ['routes', 'Routes'],
  ['products', 'Products'], ['crew', 'Crew performance'], ['currency', 'Currencies'], ['timebands', 'Time of day & segments'],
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
          <SourcesNote a={a} b={b} labels={labels} />

          {topic === 'overview' && (
            <>
              <Reveal index={1}><Findings a={a} b={b} /></Reveal>
              <Reveal index={2}>
                <ChartCard
                  title="A against B, every figure"
                  description="Switch between the change in each figure, a scorecard, and the two side by side."
                  views={[['change', '% change'], ['score', 'Scorecard'], ['side', 'Side by side']]}
                  render={(view) => {
                    const rows = kpiRows(a, b);
                    const both = rows.filter((r) => r.a != null && r.b != null);
                    const skipped = rows.length - both.length;
                    const note = skipped ? <Text style={[styles.mono, { marginTop: 8 }]}>{skipped} figure(s) are not known for one period (shown as — in the scorecard), so they are left out here.</Text> : null;
                    if (view === 'score') return <Scorecard rows={rows} />;
                    if (view === 'side') return <>{<CompareBars perRow labels={['A', 'B']} rows={both} />}{note}</>;
                    return <>{<ChangeChart rows={both} percent limit={20} />}{note}</>;
                  }}
                />
              </Reveal>
              <Reveal index={3}>
                <Card>
                  <SectionTitle title="Revenue building up over the period" description="Running total: where the lines part is where A pulled ahead or fell behind." />
                  <TrendFor a={a} b={b} mode={mode} labels={labels} metric="revenue" shape="cumulative" view="line" />
                </Card>
              </Reveal>
            </>
          )}

          {topic === 'trend' && (
            <Reveal index={1}>
              <TrendCard a={a} b={b} mode={mode} labels={labels} />
              <ChartCard
                title="By day of the week"
                description={hasManual(a, b) ? 'Which weekdays sell best, A beside B. OBS days only: the manual records are kept per month, not per day.' : 'Which weekdays sell best, A beside B.'}
                views={[['revenue', 'Revenue'], ['rpp', 'RPP'], ['flights', 'Flights']]}
                render={(view) => (
                  <GroupedColumnChart
                    labels={labels}
                    rows={(a.weekdays || []).map((d, i) => ({ label: d.day, a: d[view], b: (b.weekdays || [])[i]?.[view] || 0 }))}
                    format={view === 'flights' ? (v) => String(Math.round(v)) : compact}
                    fullFormat={view === 'flights' ? (v) => String(v) : money}
                  />
                )}
              />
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
                      <Text style={{ fontSize: 26, fontWeight: '800', color: COLORS.text, marginTop: 4 }}>{known(p, 'rpp') ? money(p.rpp) : 'Passengers not recorded'}</Text>
                      <Text style={styles.mono}>RPP · target {money(p.target_rpp)}{known(p, 'rpp') ? ` · ${p.achievement}%` : ''}</Text>
                      {known(p, 'rpp') && <View style={{ marginVertical: 8 }}><ProgressBar value={p.rpp} max={p.target_rpp} /></View>}
                      {p.target_revenue != null && (
                        <>
                          <Text style={styles.mono}>Revenue {money(p.revenue)} of target {money(p.target_revenue)} · {p.revenue_achievement}%</Text>
                          <View style={{ marginTop: 6 }}><ProgressBar value={p.revenue} max={p.target_revenue} /></View>
                        </>
                      )}
                      <Text style={[styles.mono, { marginTop: 6 }]}>
                        {!known(p, 'rpp') ? 'Add the passengers of the manual months to see RPP against target.' : p.rpp >= p.target_rpp ? `Ahead by ${money(p.rpp - p.target_rpp)} per passenger` : `Short by ${money(p.target_rpp - p.rpp)} per passenger`}
                      </Text>
                    </View>
                  ))}
                </View>
              </Card>
              <Card>
                <SectionTitle title="RPP and target, A beside B" />
                <GroupedColumnChart
                  labels={labels}
                  rows={[
                    { label: 'RPP achieved', a: kv(a, 'rpp') || 0, b: kv(b, 'rpp') || 0 },
                    { label: 'RPP target', a: a.target_rpp, b: b.target_rpp },
                  ]}
                  format={compact}
                  fullFormat={money}
                  height={220}
                />
              </Card>
              <TargetsCard isAdmin={isAdmin} onChanged={load} />
            </Reveal>
          )}

          {topic === 'routes' && (
            <Reveal index={1}>
              <CategoryCard
                title="Routes"
                description={`Both directions together (KTM-DOH-KTM shows as DOH).${hasManual(a, b) ? ' OBS flights only: the manual records have no routes.' : ''}`}
                labels={labels}
                metrics={[['revenue', 'Revenue', money], ['rpp', 'RPP', money], ['passengers', 'Passengers', compact], ['flights', 'Flights', (v) => String(v)]]}
                rowsFor={(m) => union(a.stations, b.stations, (x) => x.station, (x) => x[m])}
                shareFor={['revenue', 'passengers', 'flights']}
              />
            </Reveal>
          )}

          {topic === 'products' && (
            <Reveal index={1}>
              <CategoryCard
                title="Products"
                description="The best sellers of both periods (top 15)."
                labels={labels}
                metrics={[['revenue', 'Revenue', money], ['units', 'Units', compact]]}
                rowsFor={(m) => union(a.products, b.products, (x) => x.name, (x) => x[m]).slice(0, 15)}
                shareFor={['revenue', 'units']}
              />
            </Reveal>
          )}

          {topic === 'crew' && (
            <Reveal index={1}>
              <CategoryCard
                title="Crew performance"
                description={`Sales each crew member recorded on their own login (top 15).${hasManual(a, b) ? ' OBS only: the manual records have no crew detail.' : ''}`}
                labels={labels}
                metrics={[['revenue', 'Revenue', money], ['units', 'Units', compact], ['transactions', 'Transactions', compact], ['flights', 'Flights', (v) => String(v)]]}
                rowsFor={(m) => union(a.crew, b.crew, (c) => `${c.name} (${c.crew_code})`, (c) => c[m]).slice(0, 15)}
                shareFor={['revenue', 'units']}
              />
              <Card>
                <SectionTitle title="One crew member, A against B" description="Pick a name to see their own figures." />
                {(() => {
                  const rows = union(a.crew, b.crew, (c) => `${c.name} (${c.crew_code})`, (c) => c.revenue);
                  return (
                    <>
                      <View style={[styles.wrap, { marginBottom: 8 }]}>
                        {rows.slice(0, 20).map((r) => <Chip key={r.label} label={r.label.split(' (')[0]} active={crewFocus === r.label} onPress={() => setCrewFocus(crewFocus === r.label ? null : r.label)} />)}
                      </View>
                      {crewFocus ? (() => {
                        const pick = (list) => list.find((c) => `${c.name} (${c.crew_code})` === crewFocus) || { revenue: 0, units: 0, transactions: 0, flights: 0 };
                        const ca = pick(a.crew); const cb = pick(b.crew);
                        return (
                          <CompareBars perRow labels={['A', 'B']} rows={[
                            { label: 'Revenue', a: ca.revenue, b: cb.revenue, format: money },
                            { label: 'Units sold', a: ca.units, b: cb.units },
                            { label: 'Transactions', a: ca.transactions, b: cb.transactions },
                            { label: 'Flights sold on', a: ca.flights, b: cb.flights, format: (v) => String(v) },
                            { label: 'Revenue per flight', a: ca.flights ? ca.revenue / ca.flights : 0, b: cb.flights ? cb.revenue / cb.flights : 0, format: money },
                          ]}
                          />
                        );
                      })() : <Text style={styles.empty}>Choose a crew member above.</Text>}
                    </>
                  );
                })()}
              </Card>
            </Reveal>
          )}

          {topic === 'timebands' && (
            <Reveal index={1}>
              <TimeBandsCompare a={a.time_bands} b={b.time_bands} labels={labels} />
            </Reveal>
          )}

          {topic === 'currency' && (
            <Reveal index={1}>
              <CategoryCard
                title="Payment currencies"
                description={`What passengers paid in, as NPR value.${hasManual(a, b) ? ' OBS only: the manual records have no currency detail.' : ''}`}
                labels={labels}
                metrics={[['revenue', 'NPR value', money], ['transactions', 'Transactions', compact]]}
                rowsFor={(m) => union(a.currencies, b.currencies, (c) => c.currency, (c) => c[m])}
                shareFor={['revenue', 'transactions']}
              />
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


/* ------------------------------------------------------------------ */
/* 7.19: chart cards                                                   */
/* ------------------------------------------------------------------ */
function kpiRows(a, b) {
  const m = hasManual(a, b);
  const obs = m ? ' (OBS only)' : '';
  const row = (label, key, format) => ({ label, a: kv(a, key), b: kv(b, key), format });
  return [
    row('Revenue', 'revenue', money),
    row('Revenue per passenger (RPP)', 'rpp', money),
    row('Passengers', 'passengers', compact),
    row(m ? 'Flights (where known)' : 'Flights', 'flights', (v) => String(Math.round(v))),
    row('Units sold', 'units', compact),
    row(`Transactions${obs}`, 'transactions', compact),
    row(`Average basket${obs}`, 'basket', money),
    row('Revenue per flight', 'revenue_per_flight', money),
    row('Gross margin', 'margin', money),
    row(`Crew commission${obs}`, 'commission', money),
  ];
}

/** A card with a title and a switch between views of the same figures. */
function ChartCard({ title, description, views, render, right }) {
  const [view, setView] = useState(views[0][0]);
  return (
    <Card>
      <View style={[styles.rowBetween, { flexWrap: 'wrap', gap: 10, marginBottom: 8 }]}>
        <View style={{ flex: 1, minWidth: 200 }}>
          <SectionTitle title={title} description={description} />
        </View>
        <View style={{ gap: 6, alignItems: 'flex-end' }}>
          {right}
          {views.length > 1 && <ChartSwitch options={views} value={view} onChange={setView} />}
        </View>
      </View>
      {render(view)}
    </Card>
  );
}

/** Routes, products, crew, currencies: one metric at a time, four ways to look. */
function CategoryCard({ title, description, labels, metrics, rowsFor, shareFor = [] }) {
  const [metric, setMetric] = useState(metrics[0][0]);
  const [view, setView] = useState('columns');
  const [, metricLabel, fmt] = metrics.find((m) => m[0] === metric) || metrics[0];
  const rows = rowsFor(metric);
  const views = [['columns', 'Columns'], ['bars', 'Bars'], ['change', 'Change'], ...(shareFor.includes(metric) ? [['share', 'Share']] : [])];
  const current = views.some((v) => v[0] === view) ? view : 'columns';
  return (
    <Card>
      <SectionTitle title={`${title} · ${metricLabel}`} description={description} />
      <View style={[styles.rowBetween, { flexWrap: 'wrap', gap: 8, marginBottom: 12 }]}>
        {metrics.length > 1
          ? <ChartSwitch options={metrics.map(([k, l]) => [k, l])} value={metric} onChange={setMetric} />
          : <View />}
        <ChartSwitch options={views} value={current} onChange={setView} />
      </View>
      {current === 'columns' && <GroupedColumnChart labels={labels} rows={rows} format={compact} fullFormat={fmt} />}
      {current === 'bars' && <CompareBars labels={['A', 'B']} rows={rows.map((r) => ({ ...r, format: fmt }))} />}
      {current === 'change' && <ChangeChart rows={rows.map((r) => ({ ...r, format: fmt }))} format={fmt} />}
      {current === 'share' && <ShareCompare rows={rows} labels={labels} format={compact} />}
    </Card>
  );
}

/** Day by day (or month by month for a year) series for one metric. */
function trendSeries(p, mode, metric) {
  if (mode === 'year') {
    const byMonth = Object.fromEntries((p.monthly || []).map((m) => [Number(m.month.slice(5)), m]));
    const year = p.from.slice(0, 4);
    return Array.from({ length: 12 }, (_, i) => {
      const m = byMonth[i + 1];
      return { label: MONTHS[i], value: m ? Number(m[metric]) || 0 : 0, key: `${year}-${pad(i + 1)}` };
    });
  }
  return (p.series || []).map((d) => ({ label: d.date.slice(5), value: Number(d[metric]) || 0 }));
}

function TrendFor({ a, b, mode, labels, metric, shape, view }) {
  const sa = trendSeries(a, mode, metric);
  const sb = trendSeries(b, mode, metric);
  const cum = (list) => { let t = 0; return list.map((d) => { t += d.value; return t; }); };
  const va = shape === 'cumulative' ? cum(sa) : sa.map((d) => d.value);
  const vb = shape === 'cumulative' ? cum(sb) : sb.map((d) => d.value);
  const xLabels = mode === 'year' ? sa.map((d) => d.label) : (mode === 'custom' && sa.length !== sb.length ? null : sa.map((d, i) => (mode === 'month' ? String(i + 1) : d.label)));
  const fmt = metric === 'passengers' ? (v) => Math.round(v).toLocaleString('en-US') : money;
  if (view === 'columns') {
    const n = Math.max(va.length, vb.length);
    const rows = Array.from({ length: n }, (_, i) => ({ label: xLabels ? xLabels[i] : String(i + 1), a: va[i] || 0, b: vb[i] || 0 }));
    return <GroupedColumnChart labels={labels} rows={rows} format={compact} fullFormat={fmt} />;
  }
  return <TrendCompare labels={labels} a={va} b={vb} xLabels={xLabels} format={compact} fullFormat={fmt} />;
}

function TrendCard({ a, b, mode, labels }) {
  const [metric, setMetric] = useState('revenue');
  const [shape, setShape] = useState('daily');
  const [view, setView] = useState('line');
  const unit = mode === 'year' ? 'month' : 'day';
  return (
    <Card>
      <SectionTitle
        title={`${metric === 'rpp' ? 'RPP' : metric === 'passengers' ? 'Passengers' : 'Revenue'} ${unit} by ${unit}`}
        description={mode === 'year' ? 'January against January, and so on.' : `${unit === 'day' ? 'Day 1' : 'Month 1'} of A is drawn against day 1 of B, so periods of different dates line up. Hover or tap for the figures.`}
      />
      <View style={[styles.row, { gap: 8, flexWrap: 'wrap', marginBottom: 12 }]}>
        <ChartSwitch options={[['revenue', 'Revenue'], ['rpp', 'RPP'], ['passengers', 'Passengers']]} value={metric} onChange={setMetric} />
        {metric !== 'rpp' && <ChartSwitch options={[['daily', mode === 'year' ? 'Monthly' : 'Daily'], ['cumulative', 'Running total']]} value={shape} onChange={setShape} />}
        <ChartSwitch options={[['line', 'Line'], ['columns', 'Columns']]} value={view} onChange={setView} />
      </View>
      <TrendFor a={a} b={b} mode={mode} labels={labels} metric={metric} shape={metric === 'rpp' ? 'daily' : shape} view={view} />
    </Card>
  );
}

/** A table of every figure: A, B, the difference and the change. */
function Scorecard({ rows }) {
  return (
    <View>
      <View style={[styles.row, { paddingVertical: 8, borderBottomWidth: 2, borderBottomColor: COLORS.border }]}>
        <Text style={[score.head, { flex: 1.6, textAlign: 'left' }]}>Figure</Text>
        <Text style={[score.head, { color: COMPARE_COLORS.a }]}>A</Text>
        <Text style={[score.head, { color: COMPARE_COLORS.b }]}>B</Text>
        <Text style={score.head}>Difference</Text>
        <Text style={[score.head, { flex: 0.8 }]}>Change</Text>
      </View>
      {rows.map((r, i) => {
        const unknown = r.a == null || r.b == null;
        const av = Number(r.a) || 0; const bv = Number(r.b) || 0;
        const ch = unknown ? 0 : pct(av, bv);
        const tone = unknown ? COLORS.muted : ch > 0.05 ? COLORS.success : ch < -0.05 ? COLORS.danger : COLORS.muted;
        const f0 = r.format || compact;
        const f = (v, side) => (side == null ? '—' : f0(v));
        return (
          <View key={r.label} style={[styles.row, { paddingVertical: 9, alignItems: 'center', backgroundColor: i % 2 ? COLORS.surfaceAlt : 'transparent', borderRadius: 6, paddingHorizontal: 4 }]}>
            <Text style={[score.cell, { flex: 1.6, textAlign: 'left', fontWeight: '600' }]} numberOfLines={1}>{r.label}</Text>
            <Text style={[score.cell, { fontWeight: '700' }]} numberOfLines={1}>{f(av, r.a)}</Text>
            <Text style={score.cell} numberOfLines={1}>{f(bv, r.b)}</Text>
            <Text style={[score.cell, { color: tone }]} numberOfLines={1}>{unknown ? '—' : `${av - bv >= 0 ? '+' : '−'}${f0(Math.abs(av - bv))}`}</Text>
            <View style={{ flex: 0.8, alignItems: 'flex-end' }}>
              <View style={{ paddingHorizontal: 7, paddingVertical: 2, borderRadius: 999, backgroundColor: ch > 0.05 ? 'rgba(18,128,92,0.12)' : ch < -0.05 ? 'rgba(194,37,37,0.12)' : COLORS.surfaceAlt }}>
                <Text style={{ fontSize: 12, fontWeight: '700', color: tone }}>{unknown ? 'n/a' : `${ch > 0.05 ? '▲' : ch < -0.05 ? '▼' : '●'} ${Math.abs(ch).toFixed(1)}%`}</Text>
              </View>
            </View>
          </View>
        );
      })}
    </View>
  );
}
const score = {
  head: { flex: 1, fontSize: 11.5, fontWeight: '700', color: COLORS.muted, textAlign: 'right', letterSpacing: 0.3 },
  cell: { flex: 1, fontSize: 13, color: COLORS.text, textAlign: 'right', fontVariant: ['tabular-nums'] },
};

/** Plain-language highlights of the comparison. */
function Findings({ a, b }) {
  const notes = [];
  const say = (label, va, vb, fmt) => {
    const ch = pct(va, vb);
    if (Math.abs(ch) < 0.05) return `${label} is the same in both periods (${fmt(va)}).`;
    return `${label} is ${ch > 0 ? 'up' : 'down'} ${Math.abs(ch).toFixed(1)}%: ${fmt(va)} against ${fmt(vb)}.`;
  };
  notes.push({ up: a.revenue >= b.revenue, text: say('Revenue', a.revenue, b.revenue, money) });
  if (known(a, 'rpp') && known(b, 'rpp')) notes.push({ up: a.rpp >= b.rpp, text: say('Revenue per passenger', a.rpp, b.rpp, money) });
  else notes.push({ up: false, text: 'Revenue per passenger cannot be compared: passenger numbers are missing for a manual period. The administrator can add them on the Revenue Dashboard (Manual records).' });
  const movers = (listA, listB, key, label) => {
    const rows = union(listA, listB, key, (x) => x.revenue).map((r) => ({ ...r, d: r.a - r.b })).filter((r) => Math.abs(r.d) > 0.5);
    if (!rows.length) return;
    const best = rows.reduce((p, q) => (q.d > p.d ? q : p));
    const worst = rows.reduce((p, q) => (q.d < p.d ? q : p));
    if (best.d > 0) notes.push({ up: true, text: `Biggest gain in ${label}: ${best.label}, +${money(best.d)}.` });
    if (worst.d < 0) notes.push({ up: false, text: `Biggest drop in ${label}: ${worst.label}, −${money(Math.abs(worst.d))}.` });
  };
  movers(a.stations, b.stations, (x) => x.station, 'routes');
  movers(a.products, b.products, (x) => x.name, 'products');
  if (a.target_rpp && known(a, 'rpp')) notes.push({ up: a.rpp >= a.target_rpp, text: `A is at ${a.achievement}% of its RPP target (${money(a.target_rpp)}).` });
  return (
    <Card>
      <SectionTitle title="Key findings" description="What changed from B to A, in short." />
      {notes.map((n, i) => (
        <View key={i} style={[styles.row, { gap: 10, alignItems: 'flex-start', paddingVertical: 5 }]}>
          <View style={{ width: 22, height: 22, borderRadius: 11, alignItems: 'center', justifyContent: 'center', backgroundColor: n.up ? 'rgba(18,128,92,0.12)' : 'rgba(194,37,37,0.12)', marginTop: 1 }}>
            <Text style={{ fontSize: 11, fontWeight: '800', color: n.up ? COLORS.success : COLORS.danger }}>{n.up ? '▲' : '▼'}</Text>
          </View>
          <Text style={{ flex: 1, fontSize: 14, lineHeight: 20, color: COLORS.text }}>{n.text}</Text>
        </View>
      ))}
    </Card>
  );
}

/* 7.19: a figure the period does not have (no passengers recorded for the
   manual months, no transactions before OBS) is unknown, not zero, so it is
   shown as "—" and left out of the changes. */
const manualOnly = (p) => Number(p?.sources?.manual_revenue || 0) > 0 && !Number(p?.sources?.obs_revenue || 0);
function known(p, key) {
  if (!p) return false;
  if (key === 'passengers' || key === 'rpp' || key === 'achievement') return Number(p.passengers || 0) > 0;
  if (key === 'flights' || key === 'revenue_per_flight') return Number(p.flights || 0) > 0 || !Number(p?.sources?.manual_revenue || 0);
  if (key === 'transactions' || key === 'basket' || key === 'commission') return !manualOnly(p);
  return true;
}
const kv = (p, key) => (known(p, key) ? p[key] : null);
const hasManual = (a, b) => Number(a?.sources?.manual_revenue || 0) > 0 || Number(b?.sources?.manual_revenue || 0) > 0;

/** 7.19: which part of each period comes from the manual records (before OBS). */
function SourcesNote({ a, b, labels }) {
  if (!hasManual(a, b)) return null;
  const line = (p, label, color) => {
    const s = p.sources || {};
    const manual = Number(s.manual_revenue || 0);
    return (
      <View style={[styles.row, { gap: 8, alignItems: 'flex-start', paddingVertical: 3 }]}>
        <View style={{ width: 10, height: 10, borderRadius: 3, backgroundColor: color, marginTop: 4 }} />
        <Text style={{ flex: 1, fontSize: 13, color: COLORS.text }}>
          <Text style={{ fontWeight: '700' }}>{label}: </Text>
          {manual > 0 ? `${money(manual)} from the manual records (${s.manual_from} to ${s.manual_to})${s.obs_revenue ? ` + ${money(s.obs_revenue)} from OBS` : ''}` : 'OBS only'}
          {s.estimated ? ' · part of a manual period, counted by days' : ''}
          {(s.pax_missing || []).length ? ` · passengers missing for ${s.pax_missing.length} manual period(s), so RPP uses only the sales with known passengers` : ''}
        </Text>
      </View>
    );
  };
  return (
    <Card>
      <SectionTitle title="Where the figures come from" description={`Sales before ${a.sources?.cutover || b.sources?.cutover} come from the manual consumption report; from then on from OBS. Daily lines show a manual period's average per day.`} />
      {line(a, labels[0], COMPARE_COLORS.a)}
      {line(b, labels[1], COMPARE_COLORS.b)}
    </Card>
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
    ['RPP', kv(a, 'rpp'), kv(b, 'rpp'), npr],
    ['Passengers', kv(a, 'passengers'), kv(b, 'passengers'), compact],
    ['Flights', kv(a, 'flights'), kv(b, 'flights'), (v) => String(v)],
  ];
  return (
    <View style={[styles.row, { gap: 12, flexWrap: 'wrap', marginBottom: 12 }]}>
      {items.map(([label, va0, vb0, fmt0], i) => {
        const unknown = va0 == null || vb0 == null;
        const va = Number(va0) || 0; const vb = Number(vb0) || 0;
        const fmt = (v, raw) => (raw == null ? 'not recorded' : fmt0(v));
        const change = unknown ? 0 : pct(va, vb);
        const up = !unknown && change > 0.05; const down = !unknown && change < -0.05;
        return (
          <Reveal key={label} index={i} style={{ flexGrow: 1, flexBasis: wide ? 200 : 120, minWidth: wide ? 160 : 120 }}>
            <View style={{
              backgroundColor: COLORS.primaryDark, borderRadius: 14, padding: 14,
              shadowColor: '#0B2545', shadowOpacity: 0.25, shadowRadius: 12, shadowOffset: { width: 0, height: 6 }, elevation: 4,
            }}
            >
              <Text style={{ fontSize: 12, color: '#B9CCE3', fontWeight: '600', letterSpacing: 0.4 }}>{label.toUpperCase()}</Text>
              <Text style={{ fontSize: wide ? 22 : 17, color: '#FFFFFF', fontWeight: '800', marginTop: 4 }} numberOfLines={1} adjustsFontSizeToFit>{fmt(va, va0)}</Text>
              <Text style={{ fontSize: 12, color: '#D7E3F1', marginTop: 2 }} numberOfLines={1}>B: {fmt(vb, vb0)}</Text>
              <View style={{
                alignSelf: 'flex-start', marginTop: 8, paddingHorizontal: 8, paddingVertical: 3, borderRadius: 999,
                backgroundColor: up ? 'rgba(52,199,123,0.22)' : down ? 'rgba(255,107,94,0.22)' : 'rgba(255,255,255,0.12)',
              }}
              >
                <Text style={{ fontSize: 12, fontWeight: '800', color: up ? '#7BE3A8' : down ? '#FFB1A8' : '#E3ECF7' }}>
                  {unknown ? 'n/a' : `${up ? '▲' : down ? '▼' : '●'} ${Math.abs(change).toFixed(1)}%`}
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
