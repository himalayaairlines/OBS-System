import React, { useCallback, useEffect, useState } from 'react';
import { ScrollView, View } from 'react-native';
import { Text } from '../text';
import * as FileSystem from 'expo-file-system/legacy';
import * as Sharing from 'expo-sharing';

import { api, downloadReport } from '../api';
import { GroupedColumnChart, MultiLineChart, Reveal } from '../charts';
import { confirm } from '../dialog';
import { COLORS, MONTHS, compact, npr, styles } from '../theme';
import { Banner, Button, Card, Chip, Field, Metric, Notice, PageHeader, Pill, SectionTitle } from '../ui';
import { Table } from './TimeBands';

/*
 * 7.23: Revenue Planning. Grow onboard revenue and revenue per passenger:
 *  - Budget: monthly budget (revenue, RPP, passengers, cost lines) against
 *    actual, with the year summary, year to date and the year-end projection.
 *  - Product strategy: performance, pricing, sell-through and passenger
 *    preference of every product, with suggested actions.
 *  - Performance review: achievement, budget use and the biggest gaps of a
 *    month or the year, with the management's notes and actions.
 */

const pct = (v) => (v == null ? '—' : `${Number(v).toFixed(1)}%`);
const signed = (v) => (v == null ? '—' : `${v >= 0 ? '+' : '−'}${npr(Math.abs(v)).replace('NPR ', 'NPR ')}`);
const tone = (v, good = 100) => (v == null ? 'default' : v >= good ? 'success' : v >= good * 0.9 ? 'warning' : 'danger');
const colorOf = (v) => (v == null ? COLORS.muted : v >= 0 ? COLORS.success : COLORS.danger);
const THIS_YEAR = new Date().getFullYear();

/**
 * 7.24: targets per route and time band. The most specific row wins (route,
 * then time band, then month); with none, the month's RPP target applies.
 * Crew see their sector's target on the Sales page.
 */
const EMPTY_TARGET = { route: '*', band: '*', month: '*', target_rpp: '', target_revenue: '', notes: '' };

function TargetsTab() {
  const [data, setData] = useState(null);
  const [form, setForm] = useState(EMPTY_TARGET);
  const [message, setMessage] = useState(null);
  const [busy, setBusy] = useState(false);
  const load = useCallback(async () => {
    try { setData(await api('/planning/targets')); } catch (e) { setMessage({ tone: 'danger', text: e.message }); }
  }, []);
  useEffect(() => { load(); }, [load]);
  if (!data) return <>{message && <Notice message={message} />}<Text style={styles.empty}>Loading the targets…</Text></>;
  const bandLabel = (k) => (k === '*' ? 'All times' : (data.bands.find((b) => b.key === k)?.label || k));
  async function save() {
    setBusy(true);
    try {
      const body = {
        route: form.route.trim().toUpperCase() || '*', band: form.band, month: form.month.trim() || '*',
        target_rpp: form.target_rpp ? Number(form.target_rpp) : null,
        target_revenue: form.target_revenue ? Number(form.target_revenue) : null,
        notes: form.notes.trim() || null,
      };
      setData(await api('/planning/targets', { method: 'PUT', body }));
      setMessage({ tone: 'success', text: `Target saved: ${body.route === '*' ? 'all routes' : body.route}, ${bandLabel(body.band)}, ${body.month === '*' ? 'every month' : body.month}.` });
      setForm(EMPTY_TARGET);
    } catch (e) {
      setMessage({ tone: 'danger', text: e.message });
    }
    setBusy(false);
  }
  async function remove(t) {
    const sure = await confirm({ title: 'Remove this target?', message: `${t.route} · ${bandLabel(t.band)} · ${t.month}`, confirmText: 'Remove', tone: 'danger' });
    if (!sure) return;
    try { setData(await api(`/planning/targets/${t.id}`, { method: 'DELETE' })); } catch (e) { setMessage({ tone: 'danger', text: e.message }); }
  }
  return (
    <>
      {message && <Notice message={message} />}
      <Card>
        <SectionTitle title="Targets by route and time of day"
          description="The most specific target wins: a route beats all routes, a time band beats all times, a month beats every month. Without one, the month's RPP target from the budget applies." />
        <Table
          head={['Route', 'Time', 'Month', 'RPP target', 'Per flight', 'Notes', '']}
          widths={[1, 0.9, 0.9, 0.9, 1, 1.4, 0.7]}
          rows={data.targets.map((t) => [
            { text: t.route === '*' ? 'All routes' : t.route, bold: t.route !== '*' },
            bandLabel(t.band),
            t.month === '*' ? 'Every month' : t.month,
            t.target_rpp != null ? npr(t.target_rpp) : '—',
            t.target_revenue != null ? npr(t.target_revenue) : '—',
            { text: t.notes || '', sub: t.updated_by ? `by ${t.updated_by}` : '' },
            data.can_edit ? <Button title="Remove" small tone="ghost" onPress={() => remove(t)} /> : '',
          ])}
        />
        {!data.targets.length && <Text style={styles.empty}>No route targets yet: every flight uses the month's RPP target.</Text>}
      </Card>
      {data.can_edit && (
        <Card>
          <SectionTitle title="Add or change a target" description="Saving the same route, time and month again replaces it." />
          <Text style={styles.label}>Route</Text>
          <View style={[styles.wrap, { marginBottom: 8 }]}>
            {['*', ...data.routes.slice(0, 16)].map((r) => (
              <Chip key={r} label={r === '*' ? 'All routes' : r} active={form.route === r} onPress={() => setForm({ ...form, route: r })} />
            ))}
          </View>
          <Field label="Or type a route (e.g. KTM-DXB)" value={form.route === '*' ? '' : form.route}
            onChangeText={(v) => setForm({ ...form, route: v.toUpperCase().replace(/[^A-Z-]/g, '').slice(0, 7) || '*' })} autoCapitalize="characters" />
          <Text style={styles.label}>Time of day</Text>
          <View style={[styles.wrap, { marginBottom: 8 }]}>
            {[{ key: '*', label: 'All times' }, ...data.bands].map((b) => (
              <Chip key={b.key} label={b.label} active={form.band === b.key} onPress={() => setForm({ ...form, band: b.key })} />
            ))}
          </View>
          <View style={[styles.row, styles.gap8, { flexWrap: 'wrap' }]}>
            <Field label="Month (YYYY-MM, empty = every month)" value={form.month === '*' ? '' : form.month}
              onChangeText={(v) => setForm({ ...form, month: v.replace(/[^0-9-]/g, '').slice(0, 7) || '*' })} style={{ flex: 1, minWidth: 180 }} />
            <Field label="RPP target (NPR per passenger)" value={form.target_rpp} keyboardType="decimal-pad"
              onChangeText={(v) => setForm({ ...form, target_rpp: v.replace(/[^0-9.]/g, '') })} style={{ flex: 1, minWidth: 180 }} />
            <Field label="Revenue per flight (optional)" value={form.target_revenue} keyboardType="decimal-pad"
              onChangeText={(v) => setForm({ ...form, target_revenue: v.replace(/[^0-9.]/g, '') })} style={{ flex: 1, minWidth: 180 }} />
          </View>
          <Field label="Notes (optional)" value={form.notes} onChangeText={(v) => setForm({ ...form, notes: v })} placeholder="e.g. Gulf routes sell more drinks at night" />
          <Text style={[styles.mono, { marginBottom: 8 }]}>A revenue-per-flight target, when given, is used instead of passengers × RPP.</Text>
          <Button title={busy ? 'Saving…' : 'Save target'} onPress={save} disabled={busy || (!form.target_rpp && !form.target_revenue)} />
        </Card>
      )}
    </>
  );
}

export default function PlanningScreen({ user }) {
  const perms = user.permissions || [];
  const full = perms.includes('planning');
  const tabs = [
    ...(full ? [['budget', 'Budget']] : []),
    ['products', 'Product strategy'],
    ...(full ? [['review', 'Performance review']] : []),
    ...(full ? [['targets', 'Route & time targets']] : []),
  ];
  const [tab, setTab] = useState(tabs[0][0]);
  const [year, setYear] = useState(THIS_YEAR);
  return (
    <ScrollView style={styles.screen} contentContainerStyle={styles.scroll}>
      <PageHeader
        title="Revenue Planning"
        description="Budget against targets, product strategy and performance reviews, to grow onboard revenue and revenue per passenger."
      />
      <View style={[styles.wrap, { marginBottom: 8 }]}>
        {tabs.map(([k, l]) => <Chip key={k} label={l} active={tab === k} onPress={() => setTab(k)} />)}
      </View>
      {tab !== 'targets' && (
        <View style={[styles.wrap, { marginBottom: 12 }]}>
          {[THIS_YEAR - 2, THIS_YEAR - 1, THIS_YEAR, THIS_YEAR + 1].map((y) => (
            <Chip key={y} label={String(y)} active={year === y} onPress={() => setYear(y)} />
          ))}
        </View>
      )}
      {tab === 'budget' && <BudgetTab year={year} />}
      {tab === 'products' && <ProductsTab year={year} />}
      {tab === 'review' && <ReviewTab year={year} />}
      {tab === 'targets' && <TargetsTab />}
    </ScrollView>
  );
}

/* --------------------------------------------------------------- budget -- */
const EMPTY = { revenue: '', rpp: '', passengers: '', cost_cogs: '', cost_commission: '', cost_other: '', other_actual: '', notes: '' };
const num = (v) => (v === '' || v == null ? null : Number(String(v).replace(/,/g, '')));

/**
 * 7.24: forecast of the whole budget plan to the year end: every line
 * (revenue, passengers, RPP, costs, contribution), by the budget plan (what
 * has happened + the budget of the months to come) and at the current run
 * rate (the closed months' average for every month left).
 */
function BudgetForecast({ year, forecast }) {
  const isPax = (k) => k === 'passengers';
  const fmt = (k, v) => (v == null ? '—' : isPax(k) ? Number(v).toLocaleString('en-NP') : npr(v));
  // Costs: under budget is good; everything else: over budget is good.
  const good = (k, v) => (v == null ? COLORS.muted : (k.startsWith('cost') ? v <= 100 : v >= 100) ? COLORS.success : COLORS.danger);
  const months = forecast.months || [];
  const lineSeries = [
    { label: 'Budget plan forecast', color: '#0B4F8A', values: months.map((m) => m.budget_plan.revenue || 0) },
    ...(forecast.closed_months ? [{ label: 'Run-rate forecast', color: '#E4572E', values: months.map((m) => m.run_rate?.revenue || 0) }] : []),
  ];
  return (
    <Card>
      <SectionTitle title={`Forecast ${year}: budget plan to the year end`}
        description={forecast.closed_months
          ? `Budget plan = the months gone by (actual; the budget where nothing was recorded) + the budget of the months to come. Run rate = the average of the ${forecast.closed_months} closed month(s) for every month left.`
          : 'No month has closed yet, so the forecast is the budget itself. The run-rate forecast appears once a month closes.'} />
      <Table
        head={['Budget line', 'Year budget', 'Forecast (budget plan)', 'vs budget', 'Forecast (run rate)', 'vs budget']}
        widths={[1.5, 1.1, 1.2, 0.7, 1.2, 0.7]}
        rows={forecast.lines.map((l) => [
          { text: l.label, bold: l.key === 'contribution' || l.key === 'revenue' },
          fmt(l.key, l.budget),
          { text: fmt(l.key, l.budget_plan), bold: l.key === 'contribution' },
          { text: pct(l.budget_plan_vs_budget), color: good(l.key, l.budget_plan_vs_budget) },
          fmt(l.key, l.run_rate),
          { text: pct(l.run_rate_vs_budget), color: good(l.key, l.run_rate_vs_budget) },
        ])}
      />
      <Text style={[styles.label, { marginTop: 12 }]}>Revenue forecast, month by month</Text>
      <MultiLineChart labels={months.map((m) => m.label)} series={lineSeries} fullFormat={npr} />
      <Table
        head={['Month', 'Basis', 'Revenue (plan)', 'Cost (plan)', 'Contribution (plan)', 'Revenue (run rate)', 'Contribution (run rate)']}
        widths={[0.7, 0.8, 1.1, 1.1, 1.1, 1.1, 1.1]}
        rows={months.map((m) => [
          { text: m.label, bold: m.basis === 'current' },
          { text: { actual: 'actual', current: 'this month', no_data: 'no sales recorded · budget' }[m.basis] || 'forecast', color: m.basis === 'actual' ? COLORS.muted : COLORS.text },
          npr(m.budget_plan.revenue), npr(m.budget_plan.cost_total),
          { text: npr(m.budget_plan.contribution), color: colorOf(m.budget_plan.contribution) },
          m.run_rate ? npr(m.run_rate.revenue) : '—',
          m.run_rate ? { text: npr(m.run_rate.contribution), color: colorOf(m.run_rate.contribution) } : '—',
        ])}
      />
    </Card>
  );
}

function BudgetTab({ year }) {
  const [data, setData] = useState(null);
  const [message, setMessage] = useState(null);
  const [edit, setEdit] = useState(null);
  const [busy, setBusy] = useState(false);
  const [growth, setGrowth] = useState({ growth_pct: '10', rpp_growth_pct: '5' });
  const load = useCallback(async () => {
    try { setData(await api(`/planning/budget?year=${year}`)); } catch (e) { setMessage({ tone: 'danger', text: e.message }); }
  }, [year]);
  useEffect(() => { setData(null); setEdit(null); load(); }, [load]);

  function open(row) {
    const b = row.budget;
    setEdit({
      month: row.month, label: `${MONTHS[Number(row.month.slice(5)) - 1]} ${year}`,
      values: Object.fromEntries(Object.keys(EMPTY).map((k) => {
        const v = k === 'other_actual' ? row.actual?.cost_other : b[k];
        return [k, v == null ? '' : String(v)];
      })),
      actual: row.actual,
    });
  }

  async function save() {
    setBusy(true);
    try {
      const body = Object.fromEntries(Object.entries(edit.values).map(([k, v]) => [k, k === 'notes' ? (v || null) : num(v)]));
      setData(await api(`/planning/budget/${edit.month}`, { method: 'PUT', body }));
      setMessage({ tone: 'success', text: `Budget for ${edit.label} saved. The revenue and RPP targets of the dashboard use it too.` });
      setEdit(null);
    } catch (e) { setMessage({ tone: 'danger', text: e.message }); }
    setBusy(false);
  }

  async function fill() {
    const sure = await confirm({
      title: `Draft ${year} from ${year - 1}?`,
      message: `Each month without a budget gets ${year - 1}'s actual revenue +${growth.growth_pct}% and RPP +${growth.rpp_growth_pct}%, `
        + 'with cost of goods at the same share of revenue and commission at the commission rate. Months already budgeted are kept.',
      confirmText: 'Draft budget',
    });
    if (!sure) return;
    setBusy(true);
    try {
      const out = await api(`/planning/budget/${year}/fill`, { method: 'POST', body: { growth_pct: num(growth.growth_pct) || 0, rpp_growth_pct: num(growth.rpp_growth_pct) || 0 } });
      setData(out);
      setMessage({ tone: out.filled.length ? 'success' : 'info', text: out.filled.length ? `Drafted ${out.filled.length} month(s). Check and adjust each month.` : `Nothing to draft: no ${year - 1} actuals for the months without a budget.` });
    } catch (e) { setMessage({ tone: 'danger', text: e.message }); }
    setBusy(false);
  }

  async function exportXlsx() {
    try { await downloadReport(`year=${year}`, FileSystem, Sharing, '/planning/budget.xlsx'); } catch (e) { setMessage({ tone: 'danger', text: e.message }); }
  }

  if (!data) return <>{message && <Notice message={message} />}<Text style={styles.empty}>Loading the budget…</Text></>;
  const t = data.total;
  const y = data.ytd;
  const setV = (k, v) => setEdit({ ...edit, values: { ...edit.values, [k]: v } });
  const implied = num(edit?.values.passengers) && num(edit?.values.rpp) ? num(edit.values.passengers) * num(edit.values.rpp) : null;
  return (
    <>
      {message && <Notice message={message} />}
      <Reveal index={0}>
        <Card>
          <SectionTitle title={`OBS budget ${year}: summary`}
            right={<Button title="Excel" small tone="ghost" onPress={exportXlsx} />} />
          <View style={styles.wrap}>
            <Metric label="Year budget (revenue)" value={npr(t.budget.revenue)} sub={t.budget.rpp ? `RPP target ${npr(t.budget.rpp)}` : 'set the months below'} />
            {y && <Metric label={`Actual to ${data.ytd_to ? MONTHS[Number(data.ytd_to.slice(5)) - 1] : 'date'}`} value={npr(y.actual.revenue)}
              sub={y.budget.revenue ? `${pct(y.achievement)} of ${npr(y.budget.revenue)}` : 'no budget yet'} tone={tone(y.achievement)} />}
            {y && y.gap != null && <Metric label="Gap to budget (to date)" value={signed(y.gap)} tone={y.gap >= 0 ? 'success' : 'danger'} />}
            {y && <Metric label="Revenue per passenger" value={y.actual.rpp ? npr(y.actual.rpp) : '—'}
              sub={y.budget.rpp ? `target ${npr(y.budget.rpp)}` : ''} tone={y.rpp_gap == null ? 'default' : y.rpp_gap >= 0 ? 'success' : 'danger'} />}
            <Metric label="Year-end projection" value={npr(data.projection.budget_plan)}
              sub={`actual + budget of the months left${data.projection.vs_budget != null ? ` · ${pct(data.projection.vs_budget)} of budget` : ''}`} />
            {data.projection.run_rate != null && <Metric label="At the current run rate" value={npr(data.projection.run_rate)}
              sub={data.projection.run_rate_vs_budget != null ? `${pct(data.projection.run_rate_vs_budget)} of budget` : 'average of the closed months'}
              tone={tone(data.projection.run_rate_vs_budget)} />}
            {y && y.cost_utilisation != null && <Metric label="Cost budget used (to date)" value={pct(y.cost_utilisation)}
              sub={`${npr(y.actual.cost_total)} of ${npr(y.budget.cost_total)}`} tone={y.cost_utilisation <= 100 ? 'success' : 'danger'} />}
          </View>
        </Card>
      </Reveal>

      <Reveal index={1}>
        <Card>
          <SectionTitle title="Budget against actual, month by month" />
          <GroupedColumnChart labels={['Budget', 'Actual']}
            rows={data.months.map((m) => ({ label: m.label, a: m.budget.revenue || 0, b: m.actual?.revenue || 0 }))}
            format={compact} fullFormat={npr} />
        </Card>
      </Reveal>

      {!!data.forecast && (
        <Reveal index={1}>
          <BudgetForecast year={year} forecast={data.forecast} />
        </Reveal>
      )}

      {!!edit && (
        <Card style={{ borderColor: COLORS.primary, borderWidth: 1 }}>
          <SectionTitle title={`Budget · ${edit.label}`} description="Revenue and RPP become the month's sales targets (dashboard and comparison use them)." />
          <View style={[styles.row, styles.gap8, { flexWrap: 'wrap' }]}>
            {[['revenue', 'Revenue budget (NPR)'], ['rpp', 'RPP target (NPR)'], ['passengers', 'Passengers planned']].map(([k, l]) => (
              <Field key={k} label={l} value={edit.values[k]} onChangeText={(v) => setV(k, v.replace(/[^0-9.]/g, ''))} keyboardType="decimal-pad" style={{ flex: 1, minWidth: 180 }} />
            ))}
          </View>
          {implied != null && Math.abs(implied - (num(edit.values.revenue) || 0)) > 1 && (
            <View style={[styles.row, styles.gap8, { alignItems: 'center', marginBottom: 8, flexWrap: 'wrap' }]}>
              <Text style={styles.mono}>Passengers × RPP = {npr(implied)}</Text>
              <Button title="Use as revenue budget" small tone="ghost" onPress={() => setV('revenue', String(Math.round(implied)))} />
            </View>
          )}
          <View style={[styles.row, styles.gap8, { flexWrap: 'wrap' }]}>
            {[['cost_cogs', 'Cost of goods (NPR)'], ['cost_commission', 'Crew commission (NPR)'], ['cost_other', 'Other costs (NPR)'], ['other_actual', 'Other costs spent (actual)']].map(([k, l]) => (
              <Field key={k} label={l} value={edit.values[k]} onChangeText={(v) => setV(k, v.replace(/[^0-9.]/g, ''))} keyboardType="decimal-pad" style={{ flex: 1, minWidth: 180 }}
                hint={k === 'cost_commission' && num(edit.values.revenue) ? `${(data.commission_rate * 100).toFixed(0)}% of revenue = ${npr(num(edit.values.revenue) * data.commission_rate)}` : undefined} />
            ))}
          </View>
          <Field label="Notes" value={edit.values.notes} onChangeText={(v) => setV('notes', v)} multiline placeholder="e.g. Dashain peak; new route to DMM from the 15th" />
          <View style={[styles.row, styles.gap8]}>
            <Button title={busy ? 'Saving…' : 'Save month'} onPress={save} disabled={busy} />
            <Button title="Cancel" tone="ghost" onPress={() => setEdit(null)} />
          </View>
        </Card>
      )}

      <Reveal index={2}>
        <Card>
          <SectionTitle title="Monthly budget" description={data.can_edit ? 'Tap Edit to set a month. Actual cost = cost of goods sold + commission + other costs spent.' : 'Set by Management and the administrator.'} />
          <Table
            head={['Month', 'Budget', 'Actual', 'Achieved', 'Gap', 'RPP target', 'RPP actual', 'Cost budget', 'Cost actual', 'Used', 'Contribution', '']}
            widths={[0.8, 1.1, 1.1, 0.8, 1.1, 0.8, 0.8, 1, 1, 0.7, 1.1, 0.7]}
            rows={data.months.map((m) => [
              { text: m.label, sub: m.status === 'future' ? 'to come' : m.status === 'current' ? 'this month' : '', bold: m.status === 'current' },
              m.budget.revenue != null ? npr(m.budget.revenue) : '—',
              m.actual ? npr(m.actual.revenue) : '—',
              { text: pct(m.achievement), color: m.achievement == null ? COLORS.muted : m.achievement >= 100 ? COLORS.success : COLORS.danger },
              { text: m.gap != null ? signed(m.gap) : '—', color: colorOf(m.gap) },
              npr(m.budget.rpp),
              { text: m.actual?.passengers ? npr(m.actual.rpp) : '—', color: colorOf(m.rpp_gap) },
              m.budget.cost_total != null ? npr(m.budget.cost_total) : '—',
              m.actual ? npr(m.actual.cost_total) : '—',
              { text: pct(m.cost_utilisation), color: m.cost_utilisation == null ? COLORS.muted : m.cost_utilisation <= 100 ? COLORS.success : COLORS.danger },
              m.actual ? npr(m.actual.contribution) : (m.budget.contribution != null ? `(${npr(m.budget.contribution)})` : '—'),
              data.can_edit ? <Button title="Edit" small tone="ghost" onPress={() => open(m)} /> : '',
            ])}
            footer={['Year', npr(t.budget.revenue), npr(t.actual.revenue), pct(t.achievement), signed(t.gap), t.budget.rpp ? npr(t.budget.rpp) : '', t.actual.rpp ? npr(t.actual.rpp) : '',
              npr(t.budget.cost_total), npr(t.actual.cost_total), pct(t.cost_utilisation), npr(t.actual.contribution), '']}
          />
          <Text style={[styles.mono, { marginTop: 6 }]}>Contribution = revenue − costs; in brackets: budgeted, for months not yet flown.</Text>
        </Card>
      </Reveal>

      {data.can_edit && (
        <Card>
          <SectionTitle title={`Draft ${year} from ${year - 1}`} description="Fills only the months that have no budget yet; adjust each month afterwards." />
          <View style={[styles.row, styles.gap8, { flexWrap: 'wrap', alignItems: 'flex-end' }]}>
            <Field label="Revenue growth %" value={growth.growth_pct} onChangeText={(v) => setGrowth({ ...growth, growth_pct: v.replace(/[^0-9.-]/g, '') })} style={{ width: 160 }} />
            <Field label="RPP growth %" value={growth.rpp_growth_pct} onChangeText={(v) => setGrowth({ ...growth, rpp_growth_pct: v.replace(/[^0-9.-]/g, '') })} style={{ width: 160 }} />
            <Button title="Draft budget" tone="secondary" onPress={fill} disabled={busy} style={{ marginBottom: 12 }} />
          </View>
        </Card>
      )}
    </>
  );
}

/* ------------------------------------------------------ product strategy -- */
const CLASS = {
  star: ['Star', 'success'], rising: ['Rising', 'success'], steady: ['Steady', 'muted'], slow: ['Slow', 'warning'], falling: ['Falling', 'danger'],
};

function MonthChips({ month, setMonth, all = 'Whole year' }) {
  return (
    <View style={[styles.wrap, { marginBottom: 10 }]}>
      <Chip label={all} active={!month} onPress={() => setMonth(null)} />
      {MONTHS.map((m, i) => <Chip key={m} label={m.slice(0, 3)} active={month === i + 1} onPress={() => setMonth(i + 1)} />)}
    </View>
  );
}

function ProductsTab({ year }) {
  const [month, setMonth] = useState(year === THIS_YEAR ? new Date().getMonth() + 1 : null);
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const [show, setShow] = useState('act');
  useEffect(() => {
    let live = true;
    setData(null);
    api(`/planning/products?year=${year}${month ? `&month=${month}` : ''}`)
      .then((d) => live && (setData(d), setError(null))).catch((e) => live && setError(e.message));
    return () => { live = false; };
  }, [year, month]);
  const list = (data?.products || []).filter((p) => (show === 'all' ? true : show === 'star' ? p.class === 'star' : p.actions.length));
  return (
    <>
      <MonthChips month={month} setMonth={setMonth} />
      {error && <Banner tone="danger" message={error} />}
      {!data ? <Text style={styles.empty}>Loading…</Text> : (
        <>
          <Card>
            <SectionTitle title="Product performance" description={`${data.from} to ${data.to}; change against ${data.previous.from} to ${data.previous.to}.`} />
            <View style={styles.wrap}>
              <Metric label="Revenue" value={npr(data.revenue)} />
              <Metric label="Passengers" value={data.passengers.toLocaleString('en-US')} sub={`${data.flights} flights`} />
              <Metric label="Revenue per passenger" value={data.rpp ? npr(data.rpp) : '—'} tone="primary" />
            </View>
            <View style={{ height: 10 }} />
            <Table
              head={['Product', 'Price', 'Margin', 'Units', 'Revenue', 'Share', 'Per 100 pax', 'Sell-through', 'Change', 'Bought most by', '']}
              widths={[1.6, 0.9, 0.7, 0.6, 1.1, 0.6, 0.8, 0.9, 0.8, 1.1, 0.8]}
              rows={data.products.map((p) => [
                { text: p.name, sub: p.category },
                npr(p.price),
                { text: pct(p.margin_pct), color: p.margin_pct == null ? COLORS.muted : p.margin_pct < 20 ? COLORS.danger : COLORS.text },
                String(p.units), npr(p.revenue), pct(p.share),
                p.per_100_pax == null ? '—' : p.per_100_pax.toFixed(1),
                { text: pct(p.sell_through), sub: p.sold_out_trips ? `ran out ${p.sold_out_trips}×` : '', color: p.sell_through == null ? COLORS.muted : p.sell_through < 25 ? COLORS.warning : COLORS.text },
                { text: p.change_pct == null ? (p.revenue ? 'new' : '—') : `${p.change_pct > 0 ? '+' : ''}${p.change_pct.toFixed(0)}%`, color: colorOf(p.change_pct) },
                { text: p.top_segment || '—', sub: p.top_segment_share ? `${p.top_segment_share.toFixed(0)}%` : '' },
                <Pill label={CLASS[p.class]?.[0] || p.class} tone={CLASS[p.class]?.[1] || 'muted'} />,
              ])}
            />
            <Text style={[styles.mono, { marginTop: 6 }]}>
              Per 100 pax = units sold per 100 passengers (how many passengers buy it). Sell-through = sold ÷ loaded. Bought most by = passenger segment by payment currency.
            </Text>
          </Card>

          <Card>
            <SectionTitle title="Suggested actions" description="Worked out from sales, margin, sell-through, run-outs, waste and the trend." />
            <View style={[styles.wrap, { marginBottom: 8 }]}>
              {[['act', 'To act on'], ['star', 'Stars'], ['all', 'All']].map(([k, l]) => <Chip key={k} label={l} active={show === k} onPress={() => setShow(k)} />)}
            </View>
            {list.map((p) => (
              <View key={p.product_id} style={styles.listRow}>
                <View style={styles.rowBetween}>
                  <Text style={{ fontSize: 14, fontWeight: '700', color: COLORS.text, flex: 1 }}>{p.name}</Text>
                  <Pill label={CLASS[p.class]?.[0] || p.class} tone={CLASS[p.class]?.[1] || 'muted'} />
                </View>
                <Text style={styles.mono}>{npr(p.revenue)} · {p.units} sold · margin {pct(p.margin_pct)} · sell-through {pct(p.sell_through)}</Text>
                {p.actions.length ? p.actions.map((a) => <Text key={a} style={{ fontSize: 13, color: COLORS.text, marginTop: 2 }}>{'•'} {a}</Text>)
                  : <Text style={styles.mono}>No action needed.</Text>}
              </View>
            ))}
            {!list.length && <Text style={styles.empty}>Nothing here for this period.</Text>}
          </Card>

          <Card>
            <SectionTitle title="By category" />
            <Table head={['Category', 'Products', 'Units', 'Revenue', 'Share', 'Gross margin']} widths={[1.4, 0.7, 0.7, 1.1, 0.7, 1.1]}
              rows={data.categories.map((c) => [c.category, String(c.products), String(c.units), npr(c.revenue), pct(c.share), npr(c.gross_margin)])} />
          </Card>
        </>
      )}
    </>
  );
}

/* ---------------------------------------------------- performance review -- */
function ReviewTab({ year }) {
  const lastMonth = (() => { const d = new Date(); d.setDate(1); d.setMonth(d.getMonth() - 1); return d; })();
  const [month, setMonth] = useState(year === THIS_YEAR ? new Date().getMonth() + 1 : year === lastMonth.getFullYear() ? 12 : null);
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const [notes, setNotes] = useState({ summary: '', actions: '' });
  const [saved, setSaved] = useState(null);
  useEffect(() => {
    let live = true;
    setData(null);
    api(`/planning/review?year=${year}${month ? `&month=${month}` : ''}`)
      .then((d) => {
        if (!live) return;
        setData(d); setError(null);
        setNotes({ summary: d.notes?.summary || '', actions: d.notes?.actions || '' });
      }).catch((e) => live && setError(e.message));
    return () => { live = false; };
  }, [year, month]);

  async function saveNotes() {
    try {
      const row = await api(`/planning/review/${data.key}`, { method: 'PUT', body: notes });
      setSaved({ tone: 'success', text: `Review saved by ${row.updated_by}.` });
    } catch (e) { setSaved({ tone: 'danger', text: e.message }); }
  }

  const s = data?.summary;
  return (
    <>
      <MonthChips month={month} setMonth={setMonth} all="Year to date" />
      {error && <Banner tone="danger" message={error} />}
      {!data ? <Text style={styles.empty}>Loading…</Text> : (
        <>
          <Card>
            <SectionTitle title={`Review · ${month ? `${MONTHS[month - 1]} ${year}` : `${year} to date`}`} description={`${data.from} to ${data.to}`} />
            <View style={styles.wrap}>
              <Metric label="Revenue" value={npr(data.revenue)} sub={s.budget.revenue ? `${pct(s.achievement)} of ${npr(s.budget.revenue)}` : 'no budget'} tone={tone(s.achievement)} />
              <Metric label="Revenue per passenger" value={data.passengers ? npr(data.rpp) : '—'} sub={`target ${npr(data.target_rpp)}`}
                tone={data.passengers ? (data.rpp >= data.target_rpp ? 'success' : 'danger') : 'default'} />
              <Metric label="Budget utilisation" value={pct(s.cost_utilisation)} sub={s.budget.cost_total ? `${npr(s.actual.cost_total)} of ${npr(s.budget.cost_total)}` : 'no cost budget'}
                tone={s.cost_utilisation == null ? 'default' : s.cost_utilisation <= 100 ? 'success' : 'danger'} />
              <Metric label="Contribution" value={npr(s.actual.contribution)} sub={s.budget.revenue ? `budget ${npr(s.budget.contribution)}` : ''} />
              <Metric label="Flights · passengers" value={String(data.flights)} sub={`${data.passengers.toLocaleString('en-US')} passengers`} />
            </View>
          </Card>

          <Card>
            <SectionTitle title="Findings" description="Worst first; each comes from the figures below." />
            {data.findings.map((f, i) => (
              <View key={i} style={{ flexDirection: 'row', gap: 8, paddingVertical: 5 }}>
                <View style={{ width: 8, height: 8, borderRadius: 4, marginTop: 6, backgroundColor: f.tone === 'good' ? COLORS.success : f.tone === 'bad' ? COLORS.danger : COLORS.primary }} />
                <Text style={{ flex: 1, fontSize: 14, color: COLORS.text }}>{f.text}</Text>
              </View>
            ))}
          </Card>

          <Card>
            <SectionTitle title="Performance gaps by route" description="Gap = revenue − passengers × RPP target: what the route earned above or below target." />
            <Table head={['Route', 'Flights', 'Passengers', 'Revenue', 'RPP', 'RPP gap', 'Revenue gap']} widths={[1.3, 0.7, 0.9, 1.1, 0.9, 0.9, 1.1]}
              rows={data.stations.map((r) => [{ text: r.station, sub: r.route }, String(r.flights), r.passengers.toLocaleString('en-US'), npr(r.revenue),
                r.passengers ? npr(r.rpp) : '—', { text: r.rpp_gap == null ? '—' : signed(r.rpp_gap), color: colorOf(r.rpp_gap) },
                { text: r.gap == null ? '—' : signed(r.gap), color: colorOf(r.gap) }])} />
          </Card>

          <Card>
            <SectionTitle title="Flights furthest below target" description="By flight number and departure time." />
            <Table head={['Flight / time', 'Band', 'Flights', 'Actual', 'Target', 'Variation', 'Rev / pax']} widths={[1.4, 0.8, 0.6, 1.1, 1.1, 1.1, 0.9]}
              rows={data.flight_gaps.map((f) => [{ text: `${f.flight_number} · ${f.time || 'no time'}`, sub: f.sector }, f.label, String(f.flights),
                npr(f.actual), npr(f.target), { text: signed(f.variation), sub: pct(f.variation_pct), color: colorOf(f.variation) }, npr(f.rpp)])} />
          </Card>

          <Card>
            <SectionTitle title="Crew: revenue per flight" description={`Average ${npr(data.crew_average)} per flight. Lowest first: for coaching and recognition.`} />
            <Table head={['Crew member', 'Flights', 'Revenue', 'Per flight', 'Against average']} widths={[1.6, 0.7, 1.1, 1, 1]}
              rows={data.crew.map((c) => [{ text: c.name, sub: c.crew_code }, String(c.flights), npr(c.revenue), npr(c.per_flight),
                { text: c.vs_average == null ? '—' : `${c.vs_average > 0 ? '+' : ''}${c.vs_average.toFixed(0)}%`, color: colorOf(c.vs_average) }])} />
          </Card>

          {!!data.products_to_act.length && (
            <Card>
              <SectionTitle title="Products to act on" />
              {data.products_to_act.map((p) => (
                <View key={p.product_id} style={styles.listRow}>
                  <Text style={{ fontSize: 14, fontWeight: '700', color: COLORS.text }}>{p.name} · {npr(p.revenue)}</Text>
                  {p.actions.map((a) => <Text key={a} style={{ fontSize: 13, color: COLORS.text }}>{'•'} {a}</Text>)}
                </View>
              ))}
            </Card>
          )}

          <Card>
            <SectionTitle title="Review notes and actions" description={data.notes ? `Last saved by ${data.notes.updated_by} on ${String(data.notes.updated_at).slice(0, 16).replace('T', ' ')}` : 'Agreed at the review meeting.'} />
            <Field label="Summary" value={notes.summary} onChangeText={(v) => setNotes({ ...notes, summary: v })} multiline editable={data.can_edit}
              placeholder="What happened this month and why" />
            <Field label="Actions (who, what, by when)" value={notes.actions} onChangeText={(v) => setNotes({ ...notes, actions: v })} multiline editable={data.can_edit}
              placeholder={'1. Load more Pringles on DXB night flights — Inventory, from the 5th\n2. Coaching for crew below average — Cabin services'} />
            {saved && <Notice message={saved} />}
            {data.can_edit && <Button title="Save review" onPress={saveNotes} />}
          </Card>
        </>
      )}
    </>
  );
}
