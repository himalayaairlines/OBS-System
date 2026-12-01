import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Modal, Platform, Pressable, ScrollView, View } from 'react-native';
import Svg, { Circle, G, Line, Polyline, Rect, Text as SvgText } from 'react-native-svg';
import * as FileSystem from 'expo-file-system/legacy';
import * as Sharing from 'expo-sharing';
import { Text, TextInput } from '../text';

import { api, downloadReport, uploadFile } from '../api';
import { confirm } from '../dialog';
import { COLORS, MONTHS, SPACE, styles } from '../theme';
import {
  Banner, Button, Card, Chip, Field, Notice, OptionModal, PageHeader, Pill, SearchBar, Select,
} from '../ui';

/*
 * 7.20: Detailed report (Sales section, Management and the administrator).
 * The monthly OBS P&L pack in the layout of the finance workbook
 * "OBS_PL_REPORT_<Mon>_<yyyy>": VC report, PL Report, FC to OBS, Sales Per
 * Pax, Comparison and Graph. The figures come from the system; a month kept
 * by hand can be loaded from that workbook. Every typed-in cell can be
 * edited; each save needs remarks. All totals use the workbook's formulas
 * (worked out on the server, the same as in the Excel download).
 */
const SHEETS = [
  { key: 'vc', label: 'VC report' },
  { key: 'pl', label: 'PL Report' },
  { key: 'fc', label: 'FC to OBS' },
  { key: 'spp', label: 'Sales Per Pax' },
  { key: 'comparison', label: 'Comparison' },
  { key: 'graph', label: 'Graph' },
];
const SHORT = MONTHS.map((m) => m.slice(0, 3));
const fmt = (v, d = 2) => (v === null || v === undefined || v === '' || Number.isNaN(Number(v)) ? ''
  : Number(v).toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d }));
const int = (v) => fmt(v, 0);
const pct = (v) => (v === null || v === undefined ? '' : `${(Number(v) * 100).toFixed(2)}%`);
const clone = (x) => JSON.parse(JSON.stringify(x));
const nonZero = (...vals) => vals.some((v) => Math.abs(Number(v) || 0) > 1e-9);

/* Numbers typed into cells are kept as text while typing; saved as numbers. */
const toNum = (v) => (v === '' || v === null || v === undefined ? 0 : Number(String(v).replace(/,/g, '')) || 0);
const toOpt = (v) => (v === '' || v === null || v === undefined ? null : Number(String(v).replace(/,/g, '')) || 0);
function cleanData(d) {
  const out = clone(d);
  ['vc', 'pl', 'fc', 'spp'].forEach((k) => { out.rates[k] = toNum(out.rates[k]); });
  out.vc = out.vc.map((r) => ({ ...r, item: String(r.item || '').trim(), cost_price: toNum(r.cost_price), qty: toNum(r.qty), sales_price: toNum(r.sales_price) }));
  ['on_board_sales', 'raw_materials', 'rent', 'salary'].forEach((k) => { out.pl[k] = toOpt(out.pl[k]); });
  ['electricity', 'fuel_burn'].forEach((k) => { out.pl[k] = toNum(out.pl[k]); });
  out.fc.items = out.fc.items.map((r) => ({ ...r, npr: toNum(r.npr), formula: String(r.formula || '').trim() || null }));
  out.spp.sectors = out.spp.sectors.map((r) => {
    const row = { ...r, net_sales: toOpt(r.net_sales), pax: toNum(r.pax), flights: toNum(r.flights) };
    if (toOpt(r.rate)) row.rate = toOpt(r.rate); else delete row.rate;     // empty = the sheet's rate
    return row;
  });
  out.spp.pivot = out.spp.pivot.map((r) => ({ ...r, total_sales: toNum(r.total_sales), cc: toNum(r.cc) }));
  out.spp.case_amount = toNum(out.spp.case_amount);
  out.spp.no_of_case = toNum(out.spp.no_of_case);
  out.spp.frequency = (out.spp.frequency || []).map((r) => ({ ...r, frequency: toNum(r.frequency), uplift_pax: toNum(r.uplift_pax) }));
  out.spp.fleet = (out.spp.fleet || []).map((r) => ({ ...r, a320: toNum(r.a320), a319: toNum(r.a319) }));
  out.comparison.previous = (out.comparison.previous || []).map((r) => ({ ...r, usd: toNum(r.usd), pax: toNum(r.pax), flights: toNum(r.flights) }));
  return out;
}

export default function DetailedReportScreen({ user, online }) {
  const today = new Date();
  // A month's report is made after the month: the previous month by default.
  const [period, setPeriod] = useState(() => (today.getMonth() === 0
    ? { year: today.getFullYear() - 1, month: 12 } : { year: today.getFullYear(), month: today.getMonth() }));
  const [rep, setRep] = useState(null);
  const [draft, setDraft] = useState(null);         // the data being edited (null = not editing)
  const [calc, setCalc] = useState(null);
  const [sheet, setSheet] = useState('vc');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState(null);
  const [error, setError] = useState(null);
  const [picker, setPicker] = useState(null);
  const [saving, setSaving] = useState(false);
  const [remarks, setRemarks] = useState('');
  const [saved, setSaved] = useState([]);
  const fileInput = useRef(null);
  const previewTimer = useRef(null);
  const editing = !!draft;
  const data = draft || rep?.data;

  const load = useCallback(async () => {
    setError(null);
    setRep(null);
    try {
      const r = await api(`/detailed-reports/${period.year}/${period.month}`);
      setRep(r);
      setCalc(r.computed);
      setDraft(null);
    } catch (e) {
      setError(e.message);
    }
    api('/detailed-reports').then(setSaved).catch(() => {});
  }, [period]);
  useEffect(() => { load(); }, [load]);

  // Every change while editing is worked out again on the server (debounced).
  function change(mutate) {
    setDraft((current) => {
      const next = clone(current);
      mutate(next);
      clearTimeout(previewTimer.current);
      previewTimer.current = setTimeout(() => {
        api(`/detailed-reports/${period.year}/${period.month}/preview`, { method: 'POST', body: { data: cleanData(next) } })
          .then(setCalc).catch(() => {});
      }, 350);
      return next;
    });
  }

  async function startEdit() {
    setDraft(clone(rep.data));
    setMessage(null);
  }

  async function cancelEdit() {
    if (!(await confirm({ title: 'Discard the changes?', message: 'What was typed since the last save is lost.', confirmText: 'Discard', tone: 'danger' }))) return;
    setDraft(null);
    setCalc(rep.computed);
  }

  async function refreshFromSystem() {
    const sure = await confirm({
      title: 'Take the figures from the system again?',
      message: 'Sold quantities, prices, sales by sector, pax, flights, aircraft and last month are filled in again from the system. '
        + 'Electricity, fuel, fixed cost, case amount, notes, rates and the cells you typed over are kept. Nothing is saved until you press Save.',
      confirmText: 'Refresh',
    });
    if (!sure) return;
    setBusy(true);
    try {
      const r = await api(`/detailed-reports/${period.year}/${period.month}/refresh`, { method: 'POST' });
      setDraft(r.data);
      setCalc(r.computed);
      setMessage({ tone: 'info', text: 'The system figures are filled in. Check them and press Save with remarks.' });
    } catch (e) {
      setMessage({ tone: 'danger', text: e.message });
    }
    setBusy(false);
  }

  async function save() {
    if (remarks.trim().length < 3) {
      setMessage({ tone: 'danger', text: 'Remarks are required: say what was changed and why.' });
      return;
    }
    setBusy(true);
    try {
      const r = await api(`/detailed-reports/${period.year}/${period.month}`, {
        method: 'PUT', body: { data: cleanData(draft), remarks: remarks.trim() },
      });
      setRep(r);
      setCalc(r.computed);
      setDraft(null);
      setSaving(false);
      setRemarks('');
      setMessage({ tone: 'success', text: `Detailed report ${MONTHS[period.month - 1]} ${period.year} saved.` });
      api('/detailed-reports').then(setSaved).catch(() => {});
    } catch (e) {
      setMessage({ tone: 'danger', text: e.message });
    }
    setBusy(false);
  }

  async function upload(file) {
    if (!file) return;
    const sure = await confirm({
      title: `Load ${file.name} into ${MONTHS[period.month - 1]} ${period.year}?`,
      message: 'The workbook replaces what is saved for this month. The change is kept in the history.',
      confirmText: 'Upload',
    });
    if (!sure) return;
    setBusy(true);
    try {
      const r = await uploadFile('/detailed-reports/upload', file, { year: period.year, month: period.month });
      setRep(r);
      setCalc(r.computed);
      setDraft(null);
      setMessage({ tone: 'success', text: `${file.name} loaded: ${r.data.vc.length} item(s), ${r.data.spp.sectors.length} sector(s).` });
      api('/detailed-reports').then(setSaved).catch(() => {});
    } catch (e) {
      setMessage({ tone: 'danger', text: `Upload failed: ${e.message}` });
    }
    setBusy(false);
  }

  async function download() {
    try {
      if (editing) {
        setMessage({ tone: 'warning', text: 'Save (or discard) your changes first: the download is the saved report.' });
        return;
      }
      await downloadReport('', FileSystem, Sharing, `/detailed-reports/${period.year}/${period.month}/xlsx`);
    } catch (e) {
      setMessage({ tone: 'danger', text: e.message });
    }
  }

  const years = useMemo(() => {
    const ys = new Set([today.getFullYear(), today.getFullYear() - 1, today.getFullYear() - 2, ...saved.map((s) => s.year)]);
    return [...ys].sort((a, b) => b - a);
  }, [saved]); // eslint-disable-line react-hooks/exhaustive-deps
  const savedSet = new Set(saved.map((s) => `${s.year}-${s.month}`));

  return (
    <ScrollView style={styles.screen} contentContainerStyle={styles.scroll}>
      <PageHeader
        title="Detailed report"
        description="The monthly OBS P&L report: VC report, PL report, fixed cost, sales per pax, comparison and graph, with the workbook's formulas."
      />
      {message && <Notice message={message} />}
      {error && <Banner tone="danger" message={error} />}
      {online === false && <Banner tone="warning" message="No connection: the detailed report needs the server." />}

      <Card>
        <View style={[styles.wrap, { alignItems: 'flex-end' }]}>
          <Select label="Year" valueLabel={String(period.year)} onPress={() => setPicker('year')} style={{ minWidth: 110 }} disabled={editing} />
          <Select label="Month" valueLabel={MONTHS[period.month - 1]} onPress={() => setPicker('month')} style={{ minWidth: 150 }} disabled={editing} />
          <View style={{ flex: 1 }} />
          {!editing && <Button title="Edit" onPress={startEdit} disabled={!rep || busy} />}
          {!editing && <Button title="Refresh from system" tone="secondary" onPress={async () => { await startEdit(); refreshFromSystem(); }} disabled={!rep || busy} />}
          {editing && <Button title="Save…" onPress={() => setSaving(true)} disabled={busy} />}
          {editing && <Button title="Refresh from system" tone="secondary" onPress={refreshFromSystem} disabled={busy} />}
          {editing && <Button title="Cancel" tone="ghost" onPress={cancelEdit} disabled={busy} />}
          <Button title="Upload Excel" tone="secondary" disabled={busy || editing}
            onPress={() => (Platform.OS === 'web' ? fileInput.current?.click()
              : setMessage({ tone: 'info', text: 'Open OBS in a browser to upload a workbook.' }))} />
          <Button title="Download Excel" tone="secondary" onPress={download} disabled={!rep || busy} />
          {Platform.OS === 'web' && (
            <input ref={fileInput} type="file" accept=".xlsx,.xlsm" style={{ display: 'none' }}
              onChange={(event) => { const f = event.target.files?.[0]; event.target.value = ''; upload(f); }} />
          )}
        </View>
        {rep && (
          <View style={[styles.wrap, { marginTop: 10, alignItems: 'center' }]}>
            {rep.saved
              ? <Pill label={rep.source === 'upload' ? `Saved · from ${rep.filename || 'workbook'}` : 'Saved'} tone="success" />
              : <Pill label="Not saved yet · live from the system" tone="info" />}
            {rep.updated_by && <Text style={styles.mono}>Last saved by {rep.updated_by} · {String(rep.updated_at || '').replace('T', ' ').slice(0, 16)}</Text>}
            {editing && <Pill label="Editing · not saved" tone="warning" />}
          </View>
        )}
        {!!saved.length && (
          <Text style={[styles.mono, { marginTop: 8 }]}>
            Saved months: {saved.slice(0, 18).map((s) => `${SHORT[s.month - 1]} ${s.year}${s.source === 'upload' ? ' (file)' : ''}`).join(' · ')}
          </Text>
        )}
        {data && (
          <RatesRow rates={data.rates} editing={editing} onChange={(k, v) => change((d) => { d.rates[k] = v; })} />
        )}
        {rep && !rep.saved && !rep.data?.system?.live && (
          <Banner tone="warning" message={`The system has no OBS sales in ${MONTHS[period.month - 1]} ${period.year}. Upload the month's P&L workbook, or enter the figures with Edit.`} />
        )}
        {rep && rep.data?.system && rep.data.system.rate_from_finance === false && (
          <Banner tone="warning" message="No USD rate is set by Finance for this month: the last report's rate is used. Check the rates above." />
        )}
      </Card>

      <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6, marginBottom: SPACE.md }}>
        {SHEETS.map((s) => <Chip key={s.key} label={s.label} active={sheet === s.key} onPress={() => setSheet(s.key)} />)}
      </View>

      {!rep && !error && <Text style={styles.empty}>Loading…</Text>}
      {rep && calc && data && (
        <>
          {sheet === 'vc' && <VcSheet data={data} calc={calc} editing={editing} change={change} period={period} />}
          {sheet === 'pl' && <PlSheet data={data} calc={calc} editing={editing} change={change} period={period} />}
          {sheet === 'fc' && <FcSheet data={data} calc={calc} editing={editing} change={change} />}
          {sheet === 'spp' && <SppSheet data={data} calc={calc} editing={editing} change={change} period={period} />}
          {sheet === 'comparison' && <ComparisonSheet data={data} calc={calc} editing={editing} change={change} period={period} />}
          {sheet === 'graph' && <GraphSheet calc={calc} period={period} />}
          <HistoryCard history={rep.history || []} />
        </>
      )}

      <OptionModal visible={picker === 'year'} title="Year" options={years.map((y) => ({ value: y, label: String(y) }))}
        selectedValue={period.year} onSelect={(y) => { setPeriod((p) => ({ ...p, year: y })); setPicker(null); }} onClose={() => setPicker(null)} />
      <OptionModal visible={picker === 'month'} title="Month"
        options={MONTHS.map((m, i) => ({ value: i + 1, label: m, sub: savedSet.has(`${period.year}-${i + 1}`) ? 'saved' : undefined }))}
        selectedValue={period.month} onSelect={(m) => { setPeriod((p) => ({ ...p, month: m })); setPicker(null); }} onClose={() => setPicker(null)} />

      <Modal visible={saving} transparent animationType="fade" onRequestClose={() => setSaving(false)}>
        <View style={{ flex: 1, backgroundColor: COLORS.overlay, justifyContent: 'center', padding: SPACE.xl }}>
          <View style={{ backgroundColor: COLORS.surface, borderRadius: 12, padding: SPACE.lg, maxWidth: 520, width: '100%', alignSelf: 'center' }}>
            <Text style={styles.sectionTitle}>Save the detailed report of {MONTHS[period.month - 1]} {period.year}</Text>
            <Text style={[styles.mono, { marginVertical: 8 }]}>Remarks are kept in the report's history with every changed figure.</Text>
            <Field label="Remarks (required)" value={remarks} onChangeText={setRemarks} multiline placeholder="What was changed and why" />
            <View style={[styles.row, styles.gap8, { justifyContent: 'flex-end' }]}>
              <Button title="Back" tone="ghost" onPress={() => setSaving(false)} />
              <Button title={busy ? 'Saving…' : 'Save'} onPress={save} disabled={busy || remarks.trim().length < 3} />
            </View>
          </View>
        </View>
      </Modal>
    </ScrollView>
  );
}

/* ------------------------------------------------------------------ */
/* Table pieces                                                        */
/* ------------------------------------------------------------------ */
const head = { fontSize: 12, fontWeight: '700', color: COLORS.text };
const cellText = { fontSize: 13, color: COLORS.text };

function Cell({ w, children, align = 'right', bg, bold, last }) {
  return (
    <View style={{
      width: w, minHeight: 34, paddingHorizontal: 6, paddingVertical: 4, justifyContent: 'center',
      borderRightWidth: last ? 0 : 1, borderRightColor: COLORS.border, backgroundColor: bg,
    }}>
      {typeof children === 'string' || typeof children === 'number'
        ? <Text style={[cellText, { textAlign: align, fontWeight: bold ? '700' : '400' }]}>{children}</Text>
        : children}
    </View>
  );
}

function Input({ value, onChange, align = 'right', placeholder, width, numeric = true }) {
  return (
    <TextInput
      value={value === null || value === undefined ? '' : String(value)}
      onChangeText={onChange}
      placeholder={placeholder}
      placeholderTextColor={COLORS.faint}
      keyboardType={numeric ? 'decimal-pad' : 'default'}
      style={{
        fontSize: 13, color: COLORS.text, textAlign: align, borderWidth: 1, borderColor: COLORS.borderStrong,
        borderRadius: 4, paddingHorizontal: 4, paddingVertical: 3, backgroundColor: '#FFFDF2', width: width || '100%',
      }}
    />
  );
}

/** A spreadsheet-like table: header, rows and a total row, scrolling sideways. */
function Sheet({ columns, rows, total, title, subtitle }) {
  const width = columns.reduce((a, c) => a + c.w, 0);
  return (
    <Card>
      {!!title && <Text style={[styles.sectionTitle, { textAlign: 'center' }]}>{title}</Text>}
      {!!subtitle && <Text style={[styles.mono, { textAlign: 'center', marginBottom: 6 }]}>{subtitle}</Text>}
      <ScrollView horizontal>
        <View style={{ width, borderWidth: 1, borderColor: COLORS.borderStrong }}>
          <View style={{ flexDirection: 'row', backgroundColor: '#DDEBF7', borderBottomWidth: 1, borderBottomColor: COLORS.borderStrong }}>
            {columns.map((c, i) => (
              <Cell key={c.key} w={c.w} last={i === columns.length - 1}>
                <Text style={[head, { textAlign: c.align === 'left' ? 'left' : 'center' }]}>{c.label}</Text>
              </Cell>
            ))}
          </View>
          {rows.map((r, ri) => (
            <View key={r.key ?? ri} style={{ flexDirection: 'row', borderBottomWidth: 1, borderBottomColor: COLORS.border, backgroundColor: r.bg }}>
              {columns.map((c, i) => <Cell key={c.key} w={c.w} align={c.align} last={i === columns.length - 1} bold={r.bold}>{r.cells[c.key] ?? ''}</Cell>)}
            </View>
          ))}
          {!rows.length && <Text style={[styles.empty, { width }]}>Nothing to show.</Text>}
          {total && (
            <View style={{ flexDirection: 'row', backgroundColor: COLORS.surfaceAlt }}>
              {columns.map((c, i) => <Cell key={c.key} w={c.w} align={c.align} bold last={i === columns.length - 1}>{total[c.key] ?? ''}</Cell>)}
            </View>
          )}
        </View>
      </ScrollView>
    </Card>
  );
}

function RatesRow({ rates, editing, onChange }) {
  const items = [['vc', 'VC report'], ['pl', 'PL report'], ['fc', 'FC to OBS'], ['spp', 'Sales per pax']];
  return (
    <View style={[styles.wrap, { marginTop: 10, alignItems: 'center' }]}>
      <Text style={[styles.mono, { fontWeight: '700' }]}>USD rate (NPR per USD):</Text>
      {items.map(([k, label]) => (
        <View key={k} style={[styles.row, { gap: 4 }]}>
          <Text style={styles.mono}>{label}</Text>
          {editing ? <Input value={rates[k]} onChange={(v) => onChange(k, v)} width={80} /> : <Text style={[cellText, { fontWeight: '700' }]}>{fmt(rates[k], 2)}</Text>}
        </View>
      ))}
    </View>
  );
}

/* ------------------------------------------------------------------ */
/* 1. VC report                                                        */
/* ------------------------------------------------------------------ */
const VC_SORTS = [
  { value: 'file', label: 'As in the report' },
  { value: 'cm', label: 'Margin USD, high to low' },
  { value: 'qty', label: 'Sold qty, high to low' },
  { value: 'sales', label: 'Sales amount, high to low' },
  { value: 'pct', label: 'Margin %, high to low' },
];

function VcSheet({ data, calc, editing, change, period }) {
  const [search, setSearch] = useState('');
  const [onlySold, setOnlySold] = useState(false);
  const [sort, setSort] = useState('file');
  const [sortPicker, setSortPicker] = useState(false);
  const last = new Date(period.year, period.month, 0).getDate();
  let rows = calc.vc.rows.map((r, i) => ({ ...r, index: i }));
  const needle = search.trim().toLowerCase();
  if (needle) rows = rows.filter((r) => r.item.toLowerCase().includes(needle));
  if (onlySold) rows = rows.filter((r) => r.qty > 0);
  const by = { cm: 'cm_usd', qty: 'qty', sales: 'total_sales', pct: 'cm_pct' }[sort];
  if (by) rows = [...rows].sort((a, b) => b[by] - a[by]);
  const set = (i, key, v) => change((d) => { d.vc[i][key] = v; if (key !== 'item') d.vc[i].edited = true; });
  const columns = [
    { key: 'sl', label: 'SL.No', w: 52 },
    { key: 'item', label: 'Items Name', w: 200, align: 'left' },
    { key: 'cost_price', label: 'Cost Price Inclusive Vat', w: 110 },
    { key: 'qty', label: 'Total Sold Qty (in pcs.)', w: 100 },
    { key: 'total_cost', label: 'Total Cost Price (CP)', w: 120 },
    { key: 'total_cost_usd', label: 'Total Cost Price (CP USD)', w: 110 },
    { key: 'sales_price', label: 'Sales Price', w: 100 },
    { key: 'total_sales', label: 'Total Sales Amount(SP)', w: 125 },
    { key: 'total_sales_usd', label: 'Total Sales Amount (SP USD)', w: 115 },
    { key: 'cm_usd', label: 'Item Wise Contribution Margin in USD', w: 130 },
    { key: 'cm_pct', label: 'contribution margin %', w: 100 },
    ...(editing ? [{ key: 'x', label: '', w: 44 }] : []),
  ];
  const t = calc.vc.total;
  return (
    <>
      <Card>
        <View style={[styles.wrap, { alignItems: 'center' }]}>
          <View style={{ flex: 1, minWidth: 200 }}><SearchBar value={search} onChangeText={setSearch} placeholder="Find an item…" /></View>
          <Chip label="Sold items only" active={onlySold} onPress={() => setOnlySold((v) => !v)} />
          <Select label="Sort" valueLabel={VC_SORTS.find((s) => s.value === sort).label} onPress={() => setSortPicker(true)} style={{ minWidth: 200, marginBottom: 0 }} />
          {editing && <Button title="Add item" small tone="secondary" onPress={() => change((d) => { d.vc.push({ item: 'New item', cost_price: 0, qty: 0, sales_price: 0, product_id: null, edited: true }); })} />}
        </View>
        <Text style={[styles.mono, { marginTop: 6 }]}>
          E = Cost × Qty · F = E ÷ rate · H = Sales price × Qty · I = H ÷ rate · J = I − F · K = (I − F) ÷ I
        </Text>
      </Card>
      <Sheet
        title={`Sales Report — ${MONTHS[period.month - 1].slice(0, 3)} 1-${last}, ${period.year}`}
        columns={columns}
        rows={rows.map((r) => ({
          key: r.index,
          bg: data.vc[r.index]?.edited && editing ? '#FFF8E1' : undefined,
          cells: {
            sl: String(r.sl),
            item: editing ? <Input value={data.vc[r.index].item} onChange={(v) => set(r.index, 'item', v)} align="left" numeric={false} /> : r.item,
            cost_price: editing ? <Input value={data.vc[r.index].cost_price} onChange={(v) => set(r.index, 'cost_price', v)} /> : fmt(r.cost_price),
            qty: editing ? <Input value={data.vc[r.index].qty} onChange={(v) => set(r.index, 'qty', v)} /> : int(r.qty),
            total_cost: fmt(r.total_cost), total_cost_usd: fmt(r.total_cost_usd),
            sales_price: editing ? <Input value={data.vc[r.index].sales_price} onChange={(v) => set(r.index, 'sales_price', v)} /> : fmt(r.sales_price),
            total_sales: fmt(r.total_sales), total_sales_usd: fmt(r.total_sales_usd),
            cm_usd: fmt(r.cm_usd), cm_pct: pct(r.cm_pct),
            x: editing ? <Pressable onPress={() => change((d) => { d.vc.splice(r.index, 1); })} accessibilityLabel={`Remove ${r.item}`}><Text style={{ color: COLORS.danger, fontWeight: '700', textAlign: 'center' }}>✕</Text></Pressable> : '',
          },
        }))}
        total={{ item: 'Total', qty: int(t.qty), total_cost: fmt(t.total_cost), total_cost_usd: fmt(t.total_cost_usd),
          total_sales: fmt(t.total_sales), total_sales_usd: fmt(t.total_sales_usd), cm_usd: fmt(t.cm_usd), cm_pct: pct(t.cm_pct) }}
      />
      <OptionModal visible={sortPicker} title="Sort" options={VC_SORTS} selectedValue={sort}
        onSelect={(v) => { setSort(v); setSortPicker(false); }} onClose={() => setSortPicker(false)} />
    </>
  );
}

/* ------------------------------------------------------------------ */
/* 2. PL Report                                                        */
/* ------------------------------------------------------------------ */
const PL_LINES = [
  { key: 'on_board_sales', label: 'On Board Sales', bold: true, linked: 'Net Sales + Case amount (Sales Per Pax)' },
  { key: 'variable_cost', label: 'Variable Cost ( Goods cost)', bold: true, formula: 'Raw Materials + Electricity + Fuel burn' },
  { key: 'raw_materials', label: 'Raw Materials', linked: 'Total Cost Price (VC report)' },
  { key: 'electricity', label: 'ELECTRICITY', typed: true },
  { key: 'fuel_burn', label: 'Fuel burn by extra two carts(50kg)', typed: true },
  { key: 'contribution_margin', label: 'Contribution Margin', bold: true, formula: 'On Board Sales − Variable Cost' },
  { key: 'fixed_cost', label: 'Fixed Cost:', bold: true, formula: 'Rent + Salary' },
  { key: 'rent', label: 'Rent', linked: 'Rent (FC to OBS)' },
  { key: 'salary', label: 'SALARY for 2 OBS coordinator', linked: 'SALARY (FC to OBS)' },
  { key: 'profit', label: 'Profit', bold: true, formula: 'Contribution Margin − Fixed Cost' },
];

function PlSheet({ data, calc, editing, change, period }) {
  const columns = [
    { key: 'item', label: 'Item', w: 260, align: 'left' },
    { key: 'npr', label: 'Amount in NPR', w: 170 },
    { key: 'usd', label: 'Amount in USD', w: 140 },
    { key: 'how', label: 'How it is worked out', w: 290, align: 'left' },
  ];
  const profit = calc.pl.profit.npr;
  return (
    <>
      <Sheet
        title={`OBS PL Report of ${MONTHS[period.month - 1].slice(0, 3)} ${period.year}`}
        columns={columns}
        rows={PL_LINES.map((l) => {
          const v = calc.pl[l.key];
          const isLinked = l.linked && calc.pl.linked?.[l.key];
          let npr = fmt(v.npr);
          if (editing && (l.linked || l.typed)) {
            npr = <Input value={data.pl[l.key]} onChange={(x) => change((d) => { d.pl[l.key] = x; })}
              placeholder={l.linked ? `linked: ${fmt(v.npr)}` : '0'} />;
          }
          return {
            key: l.key, bold: l.bold,
            bg: l.key === 'profit' ? (profit >= 0 ? COLORS.successSoft : COLORS.dangerSoft) : undefined,
            cells: {
              item: l.label, npr, usd: fmt(v.usd),
              how: l.formula ? `= ${l.formula}` : l.linked ? (isLinked ? `= ${l.linked}` : 'Typed in (empty it to link again)') : 'Typed in',
            },
          };
        })}
      />
      {editing && <Text style={[styles.mono, { marginBottom: 12 }]}>Linked lines follow their source. Type a figure to override one; empty the cell to link it again.</Text>}
    </>
  );
}

/* ------------------------------------------------------------------ */
/* 3. FC to OBS                                                        */
/* ------------------------------------------------------------------ */
function FcSheet({ data, calc, editing, change }) {
  const columns = [
    { key: 'sn', label: 'SN', w: 50 },
    { key: 'item', label: '项目ITEM', w: 200, align: 'left' },
    { key: 'npr', label: 'NPR', w: 170 },
    { key: 'usd', label: 'USD', w: 120 },
    { key: 'remark', label: '备注Remark', w: 220, align: 'left' },
    ...(editing ? [{ key: 'x', label: '', w: 44 }] : []),
  ];
  const set = (i, k, v) => change((d) => { d.fc.items[i][k] = v; });
  return (
    <>
      <Sheet
        title="Estimated Fixed Cost"
        columns={columns}
        rows={calc.fc.rows.map((r, i) => ({
          key: i,
          cells: {
            sn: String(r.sn),
            item: editing ? <Input value={data.fc.items[i].item} onChange={(v) => set(i, 'item', v)} align="left" numeric={false} /> : r.item,
            npr: editing ? (
              <View>
                <Input value={data.fc.items[i].formula || data.fc.items[i].npr}
                  onChange={(v) => change((d) => {
                    if (/[*/+()]/.test(String(v).replace(/^-/, ''))) { d.fc.items[i].formula = v; } else { d.fc.items[i].formula = null; d.fc.items[i].npr = v; }
                  })} />
                {!!data.fc.items[i].formula && <Text style={[styles.mono, { fontSize: 11 }]}>= {fmt(r.npr)}</Text>}
              </View>
            ) : (r.formula ? `${fmt(r.npr)}  (=${r.formula})` : fmt(r.npr)),
            usd: fmt(r.usd),
            remark: editing ? <Input value={data.fc.items[i].remark} onChange={(v) => set(i, 'remark', v)} align="left" numeric={false} /> : r.remark,
            x: editing ? <Pressable onPress={() => change((d) => { d.fc.items.splice(i, 1); })}><Text style={{ color: COLORS.danger, fontWeight: '700', textAlign: 'center' }}>✕</Text></Pressable> : '',
          },
        }))}
        total={{ item: 'TOTAL合计', npr: fmt(calc.fc.total.npr), usd: fmt(calc.fc.total.usd) }}
      />
      <Card>
        {editing ? (
          <>
            <Button title="Add a fixed cost line" small tone="secondary" style={{ alignSelf: 'flex-start', marginBottom: 8 }}
              onPress={() => change((d) => { d.fc.items.push({ item: 'New cost', npr: 0, formula: null, remark: '' }); })} />
            <Text style={[styles.mono, { marginBottom: 6 }]}>NPR may be a figure or a sum such as 30000*2*13/12.</Text>
            <Field label="Notes" value={data.fc.notes || ''} onChangeText={(v) => change((d) => { d.fc.notes = v; })} multiline />
          </>
        ) : (!!data.fc.notes && <Text style={cellText}>{data.fc.notes}</Text>)}
      </Card>
    </>
  );
}

/* ------------------------------------------------------------------ */
/* 4. Sales Per Pax                                                    */
/* ------------------------------------------------------------------ */
function useRegionFilter(rows) {
  const regions = [...new Set(rows.map((r) => r.region))];
  const [region, setRegion] = useState('');
  const [hideZero, setHideZero] = useState(false);
  const bar = (
    <Card>
      <View style={[styles.wrap, { alignItems: 'center' }]}>
        <Chip label="All regions" active={!region} onPress={() => setRegion('')} />
        {regions.map((r) => <Chip key={r} label={r} active={region === r} onPress={() => setRegion(r)} />)}
        <Chip label="Hide empty sectors" active={hideZero} onPress={() => setHideZero((v) => !v)} />
      </View>
    </Card>
  );
  return { region, hideZero, bar };
}

function SppSheet({ data, calc, editing, change, period }) {
  const s = calc.spp;
  const { region, hideZero, bar } = useRegionFilter(s.sectors);
  const mon = MONTHS[period.month - 1].slice(0, 3);
  const rows = s.sectors.map((r, i) => ({ ...r, i }))
    .filter((r) => (!region || r.region === region) && (!hideZero || nonZero(r.net_sales, r.pax, r.flights)));
  const setS = (i, k, v) => change((d) => { d.spp.sectors[i][k] = v; });
  return (
    <>
      {bar}
      <Sheet
        title={`Pax Detail for ${mon} ${period.year}`}
        subtitle="Amount in NPR = Net Sales of the sector (Total Sales − CC 10%) · USD = NPR ÷ Rate · Sales per Pax = USD ÷ Pax"
        columns={[
          { key: 'region', label: 'Region', w: 120, align: 'left' },
          { key: 'sector', label: 'Sector', w: 130, align: 'left' },
          { key: 'net_sales', label: 'Amount in NPR', w: 150 },
          { key: 'rate', label: 'Rate', w: 80 },
          { key: 'usd', label: 'Amount in USD', w: 120 },
          { key: 'pax', label: 'No. Of Pax', w: 100 },
          { key: 'spp', label: 'Sales per Pax', w: 100 },
          { key: 'flights', label: 'No. Of Flights', w: 100 },
        ]}
        rows={rows.map((r) => ({
          key: r.sector,
          cells: {
            region: r.region, sector: r.sector,
            net_sales: editing ? <Input value={data.spp.sectors[r.i].net_sales} onChange={(v) => setS(r.i, 'net_sales', v)} placeholder={`linked: ${fmt(r.net_sales)}`} /> : fmt(r.net_sales),
            rate: editing ? <Input value={data.spp.sectors[r.i].rate ?? ''} onChange={(v) => setS(r.i, 'rate', v)} placeholder={fmt(data.rates.spp)} />
              : fmt(data.spp.sectors[r.i]?.rate || data.rates.spp),
            usd: fmt(r.usd),
            pax: editing ? <Input value={data.spp.sectors[r.i].pax} onChange={(v) => setS(r.i, 'pax', v)} /> : int(r.pax),
            spp: fmt(r.spp),
            flights: editing ? <Input value={data.spp.sectors[r.i].flights} onChange={(v) => setS(r.i, 'flights', v)} /> : int(r.flights),
          },
        }))}
        total={{ region: 'Grand Total', net_sales: fmt(s.total.net_sales), usd: fmt(s.total.usd), pax: int(s.total.pax), spp: fmt(s.total.spp), flights: int(s.total.flights) }}
      />
      {editing && (
        <Card>
          <Button title="Add a sector" small tone="secondary" style={{ alignSelf: 'flex-start' }}
            onPress={() => change((d) => { d.spp.sectors.push({ region: 'Other', sector: 'KTM-XXX-KTM', net_sales: null, pax: 0, flights: 0 }); })} />
          <Text style={[styles.mono, { marginTop: 6 }]}>Amount in NPR follows the sales summary below; type a figure to override it.</Text>
        </Card>
      )}

      <Sheet
        title={`Sales summary by sector — ${mon}'${String(period.year).slice(2)}`}
        columns={[
          { key: 'sector', label: 'Row Labels', w: 150, align: 'left' },
          { key: 'total', label: 'Sum of Total Sales', w: 150 },
          { key: 'cc', label: 'Sum of CC(10%)', w: 130 },
          { key: 'net', label: 'Sum of Net Sales', w: 150 },
          ...(editing ? [{ key: 'x', label: '', w: 44 }] : []),
        ]}
        rows={s.pivot.map((p, i) => ({
          key: i,
          cells: {
            sector: editing ? <Input value={data.spp.pivot[i].sector} onChange={(v) => change((d) => { d.spp.pivot[i].sector = v; })} align="left" numeric={false} /> : p.sector,
            total: editing ? <Input value={data.spp.pivot[i].total_sales} onChange={(v) => change((d) => { d.spp.pivot[i].total_sales = v; })} /> : fmt(p.total_sales),
            cc: editing ? <Input value={data.spp.pivot[i].cc} onChange={(v) => change((d) => { d.spp.pivot[i].cc = v; })} /> : fmt(p.cc),
            net: fmt(p.net_sales),
            x: editing ? <Pressable onPress={() => change((d) => { d.spp.pivot.splice(i, 1); })}><Text style={{ color: COLORS.danger, fontWeight: '700', textAlign: 'center' }}>✕</Text></Pressable> : '',
          },
        }))}
        total={{ sector: 'Grand Total', total: fmt(s.pivot_total.total_sales), cc: fmt(s.pivot_total.cc), net: fmt(s.pivot_total.net_sales) }}
      />
      {editing && (
        <Card>
          <Button title="Add a sector line" small tone="secondary" style={{ alignSelf: 'flex-start' }}
            onPress={() => change((d) => { d.spp.pivot.push({ sector: 'KTM-XXX-KTM', total_sales: 0, cc: 0 }); })} />
        </Card>
      )}

      <Sheet
        title={`${mon}'${String(period.year).slice(2)}`}
        columns={[{ key: 'k', label: 'Item', w: 200, align: 'left' }, { key: 'v', label: 'Amount', w: 170 }, { key: 'how', label: '', w: 260, align: 'left' }]}
        rows={[
          { key: 't', cells: { k: 'Total Sales', v: fmt(s.summary.total_sales), how: 'Sum of Total Sales' } },
          { key: 'c', cells: { k: 'CC(10%)', v: fmt(s.summary.cc), how: 'Crew commission, 10%' } },
          { key: 'n', cells: { k: 'Net Sales', v: fmt(s.summary.net_sales), how: 'Total Sales − CC' } },
          { key: 'a', cells: { k: 'Case amount', v: editing ? <Input value={data.spp.case_amount} onChange={(v) => change((d) => { d.spp.case_amount = v; })} /> : fmt(s.summary.case_amount), how: 'Typed in' } },
          { key: 'nc', cells: { k: 'No. of Case', v: editing ? <Input value={data.spp.no_of_case} onChange={(v) => change((d) => { d.spp.no_of_case = v; })} /> : int(s.summary.no_of_case), how: 'Typed in' } },
          { key: 'o', bold: true, bg: COLORS.primarySoft, cells: { k: 'On Board Sales', v: fmt(s.summary.on_board_sales), how: 'Net Sales + Case amount (→ PL Report)' } },
        ]}
      />

      <Sheet
        title={`Month: ${mon} ${period.year} — frequency and uplift pax`}
        columns={[{ key: 'sector', label: 'Sector', w: 150, align: 'left' }, { key: 'f', label: 'Frequency', w: 110 }, { key: 'p', label: 'Uplift Pax', w: 120 }]}
        rows={s.frequency.map((f, i) => ({
          key: i,
          cells: {
            sector: editing ? <Input value={data.spp.frequency[i].sector} onChange={(v) => change((d) => { d.spp.frequency[i].sector = v; })} align="left" numeric={false} /> : f.sector,
            f: editing ? <Input value={data.spp.frequency[i].frequency} onChange={(v) => change((d) => { d.spp.frequency[i].frequency = v; })} /> : int(f.frequency),
            p: editing ? <Input value={data.spp.frequency[i].uplift_pax} onChange={(v) => change((d) => { d.spp.frequency[i].uplift_pax = v; })} /> : int(f.uplift_pax),
          },
        }))}
        total={{ sector: 'Total', f: int(s.frequency_total.frequency), p: int(s.frequency_total.uplift_pax) }}
      />

      {(!!s.fleet.length || editing) && (
        <Sheet
          title="Flights by aircraft"
          columns={[
            { key: 'sector', label: 'Sector', w: 150, align: 'left' }, { key: 'perm', label: 'Flight Permission', w: 130, align: 'left' },
            { key: 'total', label: 'Total', w: 80 }, { key: 'a320', label: 'A320', w: 80 }, { key: 'a319', label: 'A319', w: 80 },
            { key: 'type', label: 'Flight Type', w: 120, align: 'left' },
          ]}
          rows={s.fleet.map((f, i) => ({
            key: i,
            cells: {
              sector: f.sector, perm: f.permission, total: int(f.total),
              a320: editing ? <Input value={data.spp.fleet[i].a320} onChange={(v) => change((d) => { d.spp.fleet[i].a320 = v; })} /> : int(f.a320),
              a319: editing ? <Input value={data.spp.fleet[i].a319} onChange={(v) => change((d) => { d.spp.fleet[i].a319 = v; })} /> : int(f.a319),
              type: f.type,
            },
          }))}
          total={{ sector: 'Total', total: int(s.fleet_total.total), a320: int(s.fleet_total.a320), a319: int(s.fleet_total.a319) }}
        />
      )}
      <Card>
        {editing
          ? <Field label="Note" value={data.spp.note || ''} onChangeText={(v) => change((d) => { d.spp.note = v; })} multiline />
          : (!!data.spp.note && <Text style={cellText}>{data.spp.note}</Text>)}
      </Card>
    </>
  );
}

/* ------------------------------------------------------------------ */
/* 5. Comparison                                                       */
/* ------------------------------------------------------------------ */
function ComparisonSheet({ data, calc, editing, change, period }) {
  const rowsAll = calc.comparison.rows;
  const { region, hideZero, bar } = useRegionFilter(rowsAll);
  const prevLabel = data.comparison.previous_label || '';
  const rows = rowsAll.filter((r) => (!region || r.region === region)
    && (!hideZero || nonZero(r.prev_usd, r.prev_pax, r.usd, r.pax, r.flights, r.prev_flights)));
  const prevIndex = (sector) => (data.comparison.previous || []).findIndex((p) => p.sector === sector);
  const setPrev = (sector, k, v) => change((d) => {
    d.comparison.previous = d.comparison.previous || [];
    let i = d.comparison.previous.findIndex((p) => p.sector === sector);
    if (i < 0) { d.comparison.previous.push({ sector, usd: 0, pax: 0, flights: 0 }); i = d.comparison.previous.length - 1; }
    d.comparison.previous[i][k] = v;
  });
  const prevValue = (sector, k, fallback) => {
    const i = prevIndex(sector);
    return i >= 0 ? data.comparison.previous[i][k] : fallback;
  };
  const tone = (v) => (v > 1e-9 ? COLORS.success : v < -1e-9 ? COLORS.danger : COLORS.muted);
  const colored = (v, text) => <Text style={[cellText, { textAlign: 'right', color: tone(v), fontWeight: '600' }]}>{text}</Text>;
  const t = calc.comparison.total;
  const mon = MONTHS[period.month - 1].toUpperCase().slice(0, 3);
  return (
    <>
      {bar}
      {editing && (
        <Card>
          <Field label="Previous month label" value={prevLabel} onChangeText={(v) => change((d) => { d.comparison.previous_label = v; })} />
        </Card>
      )}
      <Sheet
        title={`Pax Detail for ${prevLabel} → ${mon} ${period.year}`}
        subtitle="Sales per Pax = USD ÷ Pax · Change in flights = (this − previous) ÷ this · Change in pax = (this − previous) ÷ this · Change in sales per pax = this − previous"
        columns={[
          { key: 'region', label: 'Region', w: 110, align: 'left' },
          { key: 'sector', label: 'Sector', w: 120, align: 'left' },
          { key: 'pu', label: `${prevLabel} Amount in USD`, w: 120 },
          { key: 'pp', label: 'No. Of Pax', w: 90 },
          { key: 'ps', label: 'Sales per Pax', w: 90 },
          { key: 'pf', label: 'No. of Flight', w: 80 },
          { key: 'u', label: `${mon} ${period.year} Amount in USD`, w: 120 },
          { key: 'p', label: 'No. Of Pax', w: 90 },
          { key: 's', label: 'Sales per Pax', w: 90 },
          { key: 'f', label: 'No. of Flight', w: 80 },
          { key: 'cf', label: 'Change in No. of Flight', w: 100 },
          { key: 'cp', label: 'Change in No. of Pax', w: 100 },
          { key: 'cs', label: 'Change in Sales per pax', w: 100 },
        ]}
        rows={rows.map((r) => ({
          key: r.sector,
          cells: {
            region: r.region, sector: r.sector,
            pu: editing ? <Input value={prevValue(r.sector, 'usd', r.prev_usd)} onChange={(v) => setPrev(r.sector, 'usd', v)} /> : fmt(r.prev_usd),
            pp: editing ? <Input value={prevValue(r.sector, 'pax', r.prev_pax)} onChange={(v) => setPrev(r.sector, 'pax', v)} /> : int(r.prev_pax),
            ps: fmt(r.prev_spp),
            pf: editing ? <Input value={prevValue(r.sector, 'flights', r.prev_flights)} onChange={(v) => setPrev(r.sector, 'flights', v)} /> : int(r.prev_flights),
            u: fmt(r.usd), p: int(r.pax), s: fmt(r.spp), f: int(r.flights),
            cf: colored(r.change_flights, pct(r.change_flights)),
            cp: colored(r.change_pax, pct(r.change_pax)),
            cs: colored(r.change_spp, fmt(r.change_spp)),
          },
        }))}
        total={{ region: 'Grand Total', pu: fmt(t.prev_usd), pp: int(t.prev_pax), ps: fmt(t.prev_spp), pf: int(t.prev_flights),
          u: fmt(t.usd), p: int(t.pax), s: fmt(t.spp), f: int(t.flights) }}
      />
    </>
  );
}

/* ------------------------------------------------------------------ */
/* 6. Graph: item-wise contribution margin (Pareto)                    */
/* ------------------------------------------------------------------ */
function GraphSheet({ calc, period }) {
  const [width, setWidth] = useState(700);
  const data = calc.graph.pareto.filter((p) => Math.abs(p.cm_usd) > 1e-9);
  const h = 340; const left = 56; const right = 48; const bottom = 110; const top = 20;
  const plotW = Math.max(200, width - left - right);
  const plotH = h - top - bottom;
  const max = Math.max(1, ...data.map((d) => d.cm_usd));
  const step = data.length ? plotW / data.length : plotW;
  const y = (v) => top + plotH - (Math.max(0, v) / max) * plotH;
  const ticks = [0, 0.25, 0.5, 0.75, 1];
  return (
    <>
      <Card>
        <Text style={[styles.sectionTitle, { textAlign: 'center' }]}>Item Wise Contribution Margin in USD — {MONTHS[period.month - 1]} {period.year}</Text>
        <Text style={[styles.mono, { textAlign: 'center', marginBottom: 8 }]}>Pareto: items by margin, largest first; the line is the cumulative share.</Text>
        <View onLayout={(e) => setWidth(e.nativeEvent.layout.width)}>
          {data.length ? (
            <Svg width="100%" height={h} viewBox={`0 0 ${width} ${h}`}>
              {ticks.map((t) => (
                <G key={t}>
                  <Line x1={left} x2={left + plotW} y1={top + plotH * (1 - t)} y2={top + plotH * (1 - t)} stroke={COLORS.border} strokeWidth={1} />
                  <SvgText x={left - 6} y={top + plotH * (1 - t) + 4} fontSize="10" fill={COLORS.muted} textAnchor="end">{Math.round(max * t).toLocaleString()}</SvgText>
                  <SvgText x={left + plotW + 6} y={top + plotH * (1 - t) + 4} fontSize="10" fill={COLORS.muted}>{`${t * 100}%`}</SvgText>
                </G>
              ))}
              {data.map((d, i) => (
                <G key={d.item}>
                  <Rect x={left + i * step + step * 0.12} y={y(d.cm_usd)} width={step * 0.76} height={top + plotH - y(d.cm_usd)} fill={COLORS.primary} rx={2} />
                  {step > 26 && <SvgText x={left + i * step + step / 2} y={y(d.cm_usd) - 3} fontSize="9" fill={COLORS.text} textAnchor="middle">{Math.round(d.cm_usd).toLocaleString()}</SvgText>}
                  <SvgText x={left + i * step + step / 2} y={top + plotH + 10} fontSize="10" fill={COLORS.text} textAnchor="end"
                    transform={`rotate(-50 ${left + i * step + step / 2} ${top + plotH + 10})`}>{d.item.slice(0, 22)}</SvgText>
                </G>
              ))}
              <Polyline points={data.map((d, i) => `${left + i * step + step / 2},${top + plotH * (1 - d.cumulative_pct)}`).join(' ')}
                fill="none" stroke={COLORS.accent} strokeWidth={2} />
              {data.map((d, i) => <Circle key={`c${d.item}`} cx={left + i * step + step / 2} cy={top + plotH * (1 - d.cumulative_pct)} r={2.5} fill={COLORS.accent} />)}
            </Svg>
          ) : <Text style={styles.empty}>No margin to chart for this month.</Text>}
        </View>
      </Card>
      <Sheet
        columns={[{ key: 'sl', label: 'SL.No', w: 60 }, { key: 'item', label: 'Items Name', w: 230, align: 'left' }, { key: 'cm', label: 'Item Wise Contribution Margin in USD', w: 200 }]}
        rows={calc.graph.items.map((g, i) => ({ key: i, cells: { sl: String(i + 1), item: g.item, cm: fmt(g.cm_usd) } }))}
      />
    </>
  );
}

/* ------------------------------------------------------------------ */
/* History                                                             */
/* ------------------------------------------------------------------ */
const showValue = (v) => (v === null || v === undefined ? '—' : typeof v === 'number' ? fmt(v, Number.isInteger(v) ? 0 : 2) : String(v));

function HistoryCard({ history }) {
  const [open, setOpen] = useState({});
  if (!history.length) return null;
  return (
    <Card>
      <Text style={styles.sectionTitle}>History</Text>
      <Text style={[styles.mono, { marginBottom: 8 }]}>Every save and upload, newest first, with its remarks and the figures it changed.</Text>
      {history.map((h) => (
        <View key={h.id} style={{ borderTopWidth: 1, borderTopColor: COLORS.border, paddingVertical: 8 }}>
          <View style={[styles.rowBetween, { flexWrap: 'wrap', gap: 6 }]}>
            <Text style={[cellText, { fontWeight: '700' }]}>{h.action.toLowerCase()} by {h.by} · {String(h.at).replace('T', ' ').slice(0, 16)}</Text>
            {!!h.changes?.length && (
              <Button title={open[h.id] ? 'Hide changes' : `${h.changes.length} change(s)`} tone="ghost" small
                onPress={() => setOpen((o) => ({ ...o, [h.id]: !o[h.id] }))} />
            )}
          </View>
          {!!h.remarks && <Text style={styles.mono}>Remarks: {h.remarks}</Text>}
          {open[h.id] && h.changes.slice(0, 80).map((c, i) => (
            <Text key={i} style={[styles.mono, { fontSize: 11 }]}>{c.field}: {showValue(c.old)} → {showValue(c.new)}</Text>
          ))}
        </View>
      ))}
    </Card>
  );
}
