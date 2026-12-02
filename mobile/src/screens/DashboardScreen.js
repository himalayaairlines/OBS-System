import React, { useCallback, useEffect, useState } from 'react';
import { Platform, Pressable, ScrollView, View, useWindowDimensions } from 'react-native';
import { Text } from '../text';
import * as FileSystem from 'expo-file-system/legacy';
import * as Sharing from 'expo-sharing';

import { api, downloadReport, uploadFile } from '../api';
import { BarChart, DonutChart, GroupedColumnChart, LineChartView, ProgressBar, Reveal } from '../charts';
import { TargetsCard } from './CompareScreen';
import { TimeBandsCard } from './TimeBands';
import Icon from '../icons';
import { COLORS, MONTHS, compact, npr as nprBase, styles, todayString } from '../theme';

/* 7.19: the dashboard can show its money in NPR, USD or CNY, converted at the
   latest exchange rate stored in the system. Every money figure of the
   dashboard response is divided by that rate once (see inCurrency below);
   `npr` then prints the chosen currency. Admin data entry (manual records,
   test data, targets) stays in NPR. */
const VIEW = { code: 'NPR', rate: 1 };
function npr(value) {
  if (VIEW.code === 'NPR') return nprBase(value);
  const amount = Number(value || 0);
  return `${VIEW.code} ${amount.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}
const MONEY_KEYS = new Set(['revenue', 'rpp', 'target_rpp', 'gap', 'basket', 'commission_npr', 'rpp_revenue', 'target_revenue',
  'margin', 'manual_revenue', 'obs_revenue', 'cost', 'manual', 'pax_revenue']);
function inCurrency(value, rate, key) {
  if (rate === 1) return value;
  if (Array.isArray(value)) return value.map((v) => inCurrency(v, rate));
  if (value && typeof value === 'object') {
    const out = {};
    Object.keys(value).forEach((k) => {
      const v = value[k];
      out[k] = MONEY_KEYS.has(k) && typeof v === 'number' ? v / rate : (k === 'coverage' ? v : inCurrency(v, rate, k));
    });
    return out;
  }
  return value;
}
import {
  Banner, Button, CalendarModal, Card, Chip, Field, KeyValue, Metric, Notice, OptionModal, PageHeader, Pill,
  SectionTitle, Select,
} from '../ui';

const BASE_YEARS = Array.from({ length: 6 }, (_, i) => new Date().getFullYear() - i);

export default function DashboardScreen({ user }) {
  const [filter, setFilter] = useState({
    year: new Date().getFullYear(), month: '', day: '', destination: '',
  });
  const [raw, setRaw] = useState(null);
  const [currency, setCurrency] = useState(() => {
    try { return (typeof window !== 'undefined' && window.localStorage?.getItem('obs.dashboardCurrency')) || 'NPR'; } catch { return 'NPR'; }
  });
  const [rates, setRates] = useState({});
  useEffect(() => {
    api('/exchange-rates/active').then((rows) => {
      const map = {};
      (rows || []).forEach((r) => { map[r.currency_code] = { rate: Number(r.per_unit_npr || (r.rate_to_npr / (r.unit || 1))), from: r.effective_from }; });
      setRates(map);
    }).catch(() => {});
  }, []);
  const chosen = currency !== 'NPR' && rates[currency]?.rate ? currency : 'NPR';
  const viewRate = chosen === 'NPR' ? 1 : rates[chosen].rate;
  VIEW.code = chosen; VIEW.rate = viewRate;
  const data = React.useMemo(() => (raw ? inCurrency(raw, viewRate) : null), [raw, viewRate]);
  function pickCurrency(code) {
    setCurrency(code);
    try { window.localStorage?.setItem('obs.dashboardCurrency', code); } catch { /* ignore */ }
  }
  const [failed, setFailed] = useState(false);
  const [picker, setPicker] = useState(null);
  const [message, setMessage] = useState(null);
  const [exporting, setExporting] = useState(false);
  const [productView, setProductView] = useState('chart');
  // 7.19: the manual records (before OBS) are part of the same figures.
  const [history, setHistory] = useState(null);
  const [uploads, setUploads] = useState([]);
  const [uploading, setUploading] = useState(false);
  const [setupVersion, setSetupVersion] = useState(0);
  const fileInput = React.useRef(null);
  const isAdmin = user.permissions?.includes('users');

  const loadHistory = useCallback(async () => {
    try {
      const parts = [`year=${filter.year}`];
      if (filter.month) parts.push(`month=${filter.month}`);
      setHistory(await api(`/sales-history/summary?${parts.join('&')}`));
      if (isAdmin) setUploads(await api('/sales-history/uploads'));
    } catch { setHistory(null); }
  }, [filter.year, filter.month, isAdmin]);
  useEffect(() => { loadHistory(); }, [loadHistory]);
  async function uploadHistory(file) {
    if (!file) return;
    setUploading(true);
    try {
      const result = await uploadFile('/sales-history/upload', file);
      setMessage({ tone: 'success', text: `Uploaded ${file.name}: ${result.months.length} month(s) (${result.months[0]} to ${result.months[result.months.length - 1]}), ${result.rows} product line(s), ${npr(result.revenue)}. These sales are now part of the dashboard and the comparison.` });
      loadHistory(); load(); setSetupVersion((v) => v + 1);
    } catch (error) {
      setMessage({ tone: 'danger', text: `Upload failed: ${error.message}` });
    }
    setUploading(false);
  }

  async function removeUpload(u) {
    try {
      await api(`/sales-history/uploads/${u.id}`, { method: 'DELETE' });
      setMessage({ tone: 'info', text: `${u.filename} removed from the dashboard.` });
      loadHistory(); load(); setSetupVersion((v) => v + 1);
    } catch (error) {
      setMessage({ tone: 'danger', text: error.message });
    }
  }

  const query = useCallback(() => {
    const parts = [`year=${filter.year}`];
    if (filter.month) parts.push(`month=${filter.month}`);
    if (filter.day) parts.push(`day=${filter.day}`);
    if (filter.destination) parts.push(`destination=${filter.destination}`);
    return parts.join('&');
  }, [filter]);

  const load = useCallback(async () => {
    try {
      setRaw(await api(`/dashboard?${query()}`));
      setFailed(false);
      setMessage(null);
    } catch (error) {
      // Without this the screen sat on "Loading…" for ever after one bad
      // response, with no way back except restarting the app.
      setFailed(true);
      setMessage({ tone: 'danger', text: error.message });
    }
  }, [query]);

  useEffect(() => { load(); }, [load]);

  async function exportExcel() {
    setExporting(true);
    try {
      const result = await downloadReport(query(), FileSystem, Sharing);
      setMessage({
        tone: 'success',
        text: result.platform === 'web'
          ? 'The workbook has been downloaded by your browser.'
          : 'The workbook is ready — choose where to save or share it.',
      });
    } catch (error) {
      setMessage({ tone: 'danger', text: `Export failed: ${error.message}` });
    }
    setExporting(false);
  }

  if (!data) {
    return (
      <ScrollView style={styles.screen} contentContainerStyle={styles.scroll}>
        <PageHeader title="Revenue Dashboard" />
        {message && <Notice message={message} />}
        {failed ? (
          <>
            <Text style={styles.empty}>The dashboard could not be loaded.</Text>
            <Button title="Try again" tone="secondary" onPress={load} />
          </>
        ) : (
          <Text style={styles.empty}>Loading…</Text>
        )}
      </ScrollView>
    );
  }

  const YEARS = [...new Set([...BASE_YEARS, ...((history && history.years) || [])])].sort((a, b) => b - a);
  const achievement = Number(data.achievement || 0);
  // 7.19: manual records (before OBS) included in this period?
  const hasManual = Number(data.sources?.manual?.revenue || 0) > 0;
  const obsOnly = hasManual ? ' (OBS)' : '';
  const flown = data.flights.filter((f) => f.passengers > 0);
  const atTarget = flown.filter((f) => f.rpp >= data.target_rpp).length;
  const belowTarget = flown.filter((f) => f.rpp > 0 && f.rpp < data.target_rpp).length;
  const noSales = data.flights.filter((f) => f.revenue === 0).length;
  const ranked = [...flown].filter((f) => f.revenue > 0).sort((a, b) => b.rpp - a.rpp);
  const best = ranked[0];
  const worst = ranked[ranked.length - 1];
  const periodLabel = [
    filter.day || null,
    filter.month ? MONTHS[Number(filter.month) - 1] : null,
    filter.year,
  ].filter(Boolean).reverse().join(' ');

  return (
    <ScrollView style={styles.screen} contentContainerStyle={styles.scroll}>
      <PageHeader
        title="Revenue Dashboard"
        description={`${periodLabel}${filter.destination ? ` · ${filter.destination}` : ' · all destinations'}`}
        right={(
          <View style={[styles.row, styles.gap8]}>
            <CurrencySwitch value={chosen} rates={rates} onChange={pickCurrency} />
            <Pill label={`${data.flight_count} flights`} tone="info" />
            <Button
              title={exporting ? 'Preparing…' : 'Export to Excel'}
              small
              onPress={exportExcel}
              disabled={exporting}
              accessibilityLabel="Export to Excel: summary, sales, flights, products, commission and reconciliation"
            />
            {isAdmin && (
              <Button
                title={uploading ? 'Uploading…' : 'Upload Excel'}
                tone="secondary"
                small
                onPress={() => {
                  if (Platform.OS === 'web') fileInput.current?.click();
                  else setMessage({ tone: 'info', text: 'Open OBS in a browser to upload a workbook.' });
                }}
                disabled={uploading}
                accessibilityLabel="Upload the monthly OBS consumption report workbook"
              />
            )}
            {isAdmin && Platform.OS === 'web' && (
              <input
                ref={fileInput}
                type="file"
                accept=".xlsx,.xlsm"
                style={{ display: 'none' }}
                onChange={(event) => { const f = event.target.files?.[0]; event.target.value = ''; uploadHistory(f); }}
              />
            )}
          </View>
        )}
      />
      {message && <Notice message={message} />}

      <DataCoverage coverage={data.coverage} isAdmin={isAdmin} onRemoved={() => { load(); loadHistory(); }} />

      <Card tight>
        <View style={styles.wrap}>
          <Select label="Year" valueLabel={String(filter.year)} onPress={() => setPicker('year')} style={{ flex: 1, minWidth: 100, marginBottom: 0 }} />
          <Select label="Month" valueLabel={filter.month ? MONTHS[filter.month - 1] : 'All'} onPress={() => setPicker('month')} style={{ flex: 1, minWidth: 100, marginBottom: 0 }} />
          <Select label="Day" valueLabel={filter.day || 'All'} onPress={() => setPicker('day')} style={{ flex: 1, minWidth: 80, marginBottom: 0 }} />
          <Select label="Destination" valueLabel={filter.destination || 'All'} onPress={() => setPicker('destination')} style={{ flex: 1, minWidth: 110, marginBottom: 0 }} />
        </View>
      </Card>

      <SourcesStrip data={data} isAdmin={isAdmin} />

      <HeroPanel data={data} achievement={achievement} />

      <Reveal index={1}>
        <Card>
          <SectionTitle title="Headline numbers" />
          <View style={styles.wrap}>
            <KpiTile icon="cash" label="Revenue" value={npr(data.revenue)} tone="primary" />
            <KpiTile icon="users" label="Passengers carried" value={compact(data.passengers)} />
            <KpiTile icon="plane" label="Flights" value={String(data.flight_count + Number(data.sources?.manual?.flights || 0))} />
            <KpiTile icon="inventory" label="Units sold" value={compact(data.units)} />
            <KpiTile icon="ledger" label={`Transactions${obsOnly}`} value={compact(data.transactions)} />
            <KpiTile icon="sales" label={`Average basket${obsOnly}`} value={npr(data.basket)} />
            {hasManual && <KpiTile icon="cash" label="Gross margin" value={npr((data.products || []).reduce((t, p) => t + Number(p.margin || 0), 0))} />}
          </View>
        </Card>
      </Reveal>

      <Reveal index={2}>
        <Card>
          <SectionTitle
            title="Against target"
            description={`Revenue per passenger is the measure the business is run on. Target for this period: ${npr(data.target_rpp)}${data.target_revenue ? ` and ${npr(data.target_revenue)} revenue` : ''}.${data.rpp_basis === 'partial' ? ' RPP uses the sales whose passenger numbers are known (see the note above).' : ''}`}
          />
          <View style={styles.wrap}>
            <Metric label="Actual RPP" value={npr(data.rpp)} tone={achievement >= 100 ? 'success' : 'primary'} />
            <Metric label="Target RPP" value={npr(data.target_rpp)} />
            <Metric label="Difference per passenger" value={`${data.gap >= 0 ? '+' : ''}${npr(data.gap)}`} tone={data.gap >= 0 ? 'success' : 'danger'} />
            <Metric label="Achievement" value={`${achievement.toFixed(1)}%`} tone={achievement >= 100 ? 'success' : achievement >= 70 ? 'warning' : 'danger'} />
            <Metric label="Revenue at target" value={npr(data.passengers * data.target_rpp)} sub={`${compact(data.passengers)} passengers × target RPP`} />
            <Metric
              label="Shortfall / surplus"
              value={`${(data.rpp_revenue ?? data.revenue) - data.passengers * data.target_rpp >= 0 ? '+' : ''}${npr((data.rpp_revenue ?? data.revenue) - data.passengers * data.target_rpp)}`}
              tone={(data.rpp_revenue ?? data.revenue) - data.passengers * data.target_rpp >= 0 ? 'success' : 'danger'}
              sub="Total, not per passenger"
            />
            {data.target_revenue ? (
              <Metric
                label="Revenue target"
                value={`${((data.revenue / data.target_revenue) * 100).toFixed(1)}%`}
                tone={data.revenue >= data.target_revenue ? 'success' : 'warning'}
                sub={`${npr(data.revenue)} of ${npr(data.target_revenue)}`}
              />
            ) : null}
          </View>
        </Card>
      </Reveal>
      {isAdmin && <TargetsCard isAdmin onChanged={load} />}

      <Reveal index={3}>
        <Card>
          <SectionTitle title="Flights against target" description={hasManual ? 'OBS flights only: the manual records have no flight-by-flight figures.' : 'How many legs cleared the RPP target in this period.'} />
          <View style={styles.wrap}>
            <Metric label="At or above target" value={String(atTarget)} tone="success" sub={data.flight_count ? `${((atTarget / data.flight_count) * 100).toFixed(0)}% of flights` : undefined} />
            <Metric label="Below target" value={String(belowTarget)} tone="warning" />
            <Metric label="No sales recorded" value={String(noSales)} tone={noSales ? 'danger' : 'default'} />
            <Metric label="Best leg" value={best ? npr(best.rpp) : '\u2014'} sub={best?.flight_number} />
            <Metric label="Weakest leg" value={worst ? npr(worst.rpp) : '\u2014'} sub={worst?.flight_number} />
            <Metric label="Commission" value={npr(data.commission_npr ?? 0)} tone="success" sub={`${((data.commission_rate ?? 0.1) * 100).toFixed(0)}% of qualifying OBS sales`} />
          </View>
        </Card>
      </Reveal>

      {data.trend_unit === 'month' && (
        <Reveal index={4}>
          <MonthlyCard data={data} year={filter.year} />
        </Reveal>
      )}
      {data.trend_unit === 'month' && <InsightsCard data={data} year={filter.year} />}

      {data.trend_unit !== 'month' && (
        <Reveal index={4}>
          <Card>
            <SectionTitle
              title="Daily revenue trend"
              description={`${data.prev_label ? `Tap a day for its figures. The dashed line is ${data.prev_label}, day by day.` : 'Tap a day for its figures.'}${data.trend.some((p) => p.manual > 0) ? ' Days from the manual records show the period\'s average per day (the records are kept per month or half-month).' : ''}`}
            />
            <LineChartView
              data={data.trend.map((point) => ({ label: point.day, value: point.revenue }))}
              compare={(data.trend_prev || []).length > 1 ? data.trend_prev.map((p) => ({ label: p.day, value: p.revenue })) : null}
              labels={data.prev_label ? ['This period', data.prev_label] : null}
              format={compact}
              fullFormat={npr}
            />
          </Card>
        </Reveal>
      )}

      <Reveal index={5}>
        <Card>
          <SectionTitle
            title="Revenue by product"
            right={(
              <View style={[styles.row, styles.gap8]}>
                <Chip label="Chart" active={productView === 'chart'} onPress={() => setProductView('chart')} />
                <Chip label="Top list" active={productView === 'list'} onPress={() => setProductView('list')} />
              </View>
            )}
          />
          {productView === 'chart' ? (
            <DonutChart data={data.products.filter((p) => p.revenue > 0).slice(0, 8).map((p) => ({ label: p.product_name, value: p.revenue }))} format={compact} />
          ) : (
            <>
              {data.products.filter((p) => p.revenue > 0).slice(0, 15).map((product, index) => (
                <View key={`${product.product_id}-${product.product_name}`} style={styles.listRow}>
                  <View style={styles.rowBetween}>
                    <Text style={{ fontSize: 14, fontWeight: '600', flex: 1 }} numberOfLines={1}>{index + 1}. {product.product_name}</Text>
                    <Text style={{ fontSize: 13, fontWeight: '600', color: COLORS.primary }}>{npr(product.revenue)}</Text>
                  </View>
                  <Text style={styles.mono}>
                    {compact(product.units)} units · margin {npr(product.margin)} · {product.category}
                    {product.manual_revenue > 0 ? ` · ${npr(product.manual_revenue)} from manual records` : ''}
                  </Text>
                </View>
              ))}
              {!data.products.some((p) => p.revenue > 0) && <Text style={styles.empty}>No product sales in this period.</Text>}
            </>
          )}
        </Card>
      </Reveal>

      <Reveal index={6}>
        <RoutesCard data={data} hasManual={hasManual} />
      </Reveal>

      {!!data.currencies.length && (
        <Reveal index={7}>
          <Card>
            <SectionTitle title="Payment currency mix" description="Converted to NPR at the rate effective when each sale was made." />
            {data.currencies.map((entry) => (
              <KeyValue key={entry.currency} label={`${entry.currency} · ${entry.lines} lines`} value={npr(entry.revenue)} />
            ))}
          </Card>
        </Reveal>
      )}

      <Reveal index={8}>
        <FlightPerformanceCard data={data} />
      </Reveal>

      <Reveal index={9}>
        <TimeBandsCard query={query()} money={(v) => npr(Number(v || 0) / VIEW.rate)} scale={1 / VIEW.rate} isAdmin={isAdmin} />
      </Reveal>

      {isAdmin && (
        <ManualRecordsCard
          key={setupVersion}
          uploads={uploads}
          onRemove={removeUpload}
          onChanged={() => { load(); loadHistory(); }}
        />
      )}

      <OptionModal
        visible={picker === 'year'}
        title="Year"
        options={YEARS.map((y) => ({ value: y, label: String(y) }))}
        selectedValue={filter.year}
        onSelect={(value) => { setFilter({ ...filter, year: value }); setPicker(null); }}
        onClose={() => setPicker(null)}
      />
      <OptionModal
        visible={picker === 'month'}
        title="Month"
        options={[{ value: '', label: 'All months' },
          ...MONTHS.map((m, i) => ({ value: i + 1, label: m }))]}
        selectedValue={filter.month}
        onSelect={(value) => { setFilter({ ...filter, month: value, day: '' }); setPicker(null); }}
        onClose={() => setPicker(null)}
      />
      <OptionModal
        visible={picker === 'day'}
        title="Day"
        options={[{ value: '', label: 'All days' },
          ...Array.from({ length: 31 }, (_, i) => ({ value: i + 1, label: String(i + 1) }))]}
        selectedValue={filter.day}
        onSelect={(value) => { setFilter({ ...filter, day: value }); setPicker(null); }}
        onClose={() => setPicker(null)}
      />
      <OptionModal
        visible={picker === 'destination'}
        title="Destination"
        options={[{ value: '', label: 'All destinations' },
          ...data.destinations.map((d) => ({ value: d, label: d }))]}
        selectedValue={filter.destination}
        onSelect={(value) => { setFilter({ ...filter, destination: value }); setPicker(null); }}
        onClose={() => setPicker(null)}
      />
    </ScrollView>
  );
}


/* ------------------------------------------------------------------ */
/* 7.18: presentation pieces                                           */
/* ------------------------------------------------------------------ */

/** The headline: revenue and RPP against target on a dark panel. */
function HeroPanel({ data, achievement }) {
  const { width } = useWindowDimensions();
  const ok = achievement >= 100;
  const ring = Math.max(0, Math.min(100, achievement));
  return (
    <Reveal>
      <View style={{
        backgroundColor: COLORS.primaryDark, borderRadius: 18, padding: width < 500 ? 16 : 22, marginBottom: 12,
        shadowColor: '#0B2545', shadowOpacity: 0.28, shadowRadius: 18, shadowOffset: { width: 0, height: 10 }, elevation: 6,
        overflow: 'hidden',
      }}
      >
        {/* Soft circles give the panel depth without an image. */}
        <View style={{ position: 'absolute', right: -60, top: -60, width: 220, height: 220, borderRadius: 110, backgroundColor: 'rgba(255,255,255,0.06)' }} />
        <View style={{ position: 'absolute', right: 40, bottom: -90, width: 180, height: 180, borderRadius: 90, backgroundColor: 'rgba(228,87,46,0.14)' }} />
        <View style={{ flexDirection: width < 640 ? 'column' : 'row', gap: 18, alignItems: width < 640 ? 'flex-start' : 'center' }}>
          <View style={{ flex: 1 }}>
            <Text style={{ fontSize: 12, color: '#B9CCE3', fontWeight: '700', letterSpacing: 0.6 }}>REVENUE</Text>
            <Text style={{ fontSize: width < 500 ? 28 : 36, color: '#FFFFFF', fontWeight: '800', marginTop: 2 }}>{npr(data.revenue)}</Text>
            <Text style={{ fontSize: 13, color: '#D7E3F1', marginTop: 4 }}>
              {data.flight_count + Number(data.sources?.manual?.flights || 0)} flight(s) · {compact(data.passengers)} passengers · {compact(data.units)} units
            </Text>
          </View>
          <View style={{ flex: 1, minWidth: 220, alignSelf: 'stretch' }}>
            <View style={[styles.rowBetween, { alignItems: 'flex-end' }]}>
              <View>
                <Text style={{ fontSize: 12, color: '#B9CCE3', fontWeight: '700', letterSpacing: 0.6 }}>REVENUE PER PASSENGER</Text>
                <Text style={{ fontSize: 26, color: ok ? '#7BE3A8' : '#FFFFFF', fontWeight: '800' }}>{npr(data.rpp)}</Text>
              </View>
              <View style={{ paddingHorizontal: 10, paddingVertical: 4, borderRadius: 999, backgroundColor: ok ? 'rgba(52,199,123,0.25)' : achievement >= 70 ? 'rgba(255,193,77,0.25)' : 'rgba(255,107,94,0.25)' }}>
                <Text style={{ fontSize: 13, fontWeight: '800', color: ok ? '#7BE3A8' : achievement >= 70 ? '#FFD98A' : '#FFB1A8' }}>{achievement.toFixed(1)}%</Text>
              </View>
            </View>
            <View style={{ height: 10, borderRadius: 10, backgroundColor: 'rgba(255,255,255,0.15)', marginTop: 10, overflow: 'hidden' }}>
              <View style={{ width: `${ring}%`, height: 10, borderRadius: 10, backgroundColor: ok ? '#34C77B' : achievement >= 70 ? '#FFC14D' : '#FF6B5E' }} />
            </View>
            <Text style={{ fontSize: 12, color: '#D7E3F1', marginTop: 6 }}>
              Target {npr(data.target_rpp)} · {data.gap >= 0 ? `ahead by ${npr(data.gap)}` : `short by ${npr(Math.abs(data.gap))}`} per passenger
            </Text>
          </View>
        </View>
      </View>
    </Reveal>
  );
}

function KpiTile({ icon, label, value, tone = 'default' }) {
  return (
    <View style={{
      flexGrow: 1, minWidth: 150, padding: 14, borderRadius: 14, backgroundColor: COLORS.surface,
      borderWidth: 1, borderColor: COLORS.border, flexDirection: 'row', gap: 12, alignItems: 'center',
      shadowColor: '#0B2545', shadowOpacity: 0.06, shadowRadius: 8, shadowOffset: { width: 0, height: 3 }, elevation: 1,
    }}
    >
      <View style={{ width: 38, height: 38, borderRadius: 12, backgroundColor: COLORS.primarySoft, alignItems: 'center', justifyContent: 'center' }}>
        <Icon name={icon} size={20} color={COLORS.primary} />
      </View>
      <View style={{ flex: 1 }}>
        <Text style={{ fontSize: 12, color: COLORS.muted, fontWeight: '500' }} numberOfLines={1}>{label}</Text>
        <Text style={{ fontSize: 19, fontWeight: '800', color: tone === 'primary' ? COLORS.primary : COLORS.text }} numberOfLines={1}>{value}</Text>
      </View>
    </View>
  );
}

/** Revenue by route: KTM-DOH and DOH-KTM together under "DOH"; open one to see both sides. */
function RoutesCard({ data, hasManual }) {
  const [open, setOpen] = useState(null);
  const { width } = useWindowDimensions();
  const stations = data.stations || [];
  const hub = data.hub || 'KTM';
  return (
    <Card>
      <SectionTitle title="Revenue by route" />
      <Text style={[styles.mono, { marginTop: -6, marginBottom: 8, fontSize: 11 }]}>from {hub} to – and back (both directions together){hasManual ? ' · OBS flights only: the manual records have no route detail' : ''}</Text>
      <BarChart data={stations.slice(0, 8).map((s) => ({ label: s.station, value: s.revenue }))} format={compact} fullFormat={npr}
        onBarPress={(item) => setOpen(item.label)} />
      <Text style={[styles.mono, { fontSize: 11, textAlign: 'center' }]}>Tap a bar for its figure; tap it again to open the route.</Text>
      {stations.map((s) => {
        const isOpen = open === s.station;
        const legs = (data.flights || []).filter((f) => f.station === s.station);
        return (
          <View key={s.station} style={[styles.listRow, isOpen ? { backgroundColor: COLORS.primarySoft, borderRadius: 10, paddingHorizontal: 8 } : null]}>
            <Pressable onPress={() => setOpen(isOpen ? null : s.station)} accessibilityRole="button" accessibilityLabel={`${s.route}, ${npr(s.revenue)}`}>
              <View style={styles.rowBetween}>
                <Text style={{ fontSize: 15, fontWeight: '700', color: COLORS.text }}>{isOpen ? '▾ ' : '▸ '}{s.station}</Text>
                <Text style={{ fontSize: 14, fontWeight: '700', color: COLORS.primary }}>{npr(s.revenue)}</Text>
              </View>
              <Text style={styles.mono}>{s.flights} flight(s) · {s.passengers} pax · RPP {npr(s.rpp)}</Text>
            </Pressable>
            {isOpen && (
              <View style={{ marginTop: 8 }}>
                <Text style={{ fontSize: 13, fontWeight: '700', color: COLORS.text, marginBottom: 6 }}>{s.route} · round trip total {npr(s.revenue)}</Text>
                <View style={{ flexDirection: width < 620 ? 'column' : 'row', gap: 10 }}>
                  {['out', 'back'].map((side) => (
                    <View key={side} style={{ flex: 1, backgroundColor: COLORS.surface, borderRadius: 10, padding: 10, borderWidth: 1, borderColor: COLORS.border }}>
                      <View style={styles.rowBetween}>
                        <Text style={{ fontSize: 14, fontWeight: '700', color: COLORS.text }}>{s[side].label}</Text>
                        <Text style={{ fontSize: 13, fontWeight: '700', color: COLORS.primary }}>{npr(s[side].revenue)}</Text>
                      </View>
                      <Text style={[styles.mono, { marginBottom: 4 }]}>{s[side].flights} flight(s) · {s[side].passengers} pax · RPP {npr(s[side].rpp)}</Text>
                      {legs.filter((f) => f.leg === side).map((f) => (
                        <View key={f.id} style={[styles.rowBetween, { paddingVertical: 3 }]}>
                          <Text style={{ fontSize: 12, color: COLORS.text, flex: 1 }} numberOfLines={1}>{f.flight_date} · {f.flight_number}</Text>
                          <Text style={{ fontSize: 12, color: COLORS.muted, marginRight: 8 }}>{f.passengers} pax</Text>
                          <Text style={{ fontSize: 12, fontWeight: '600', color: COLORS.text }}>{npr(f.revenue)}</Text>
                        </View>
                      ))}
                      {!s[side].flights && <Text style={styles.mono}>No flight this way.</Text>}
                    </View>
                  ))}
                </View>
              </View>
            )}
          </View>
        );
      })}
      {!stations.length && <Text style={styles.empty}>No flights in this period.</Text>}
    </Card>
  );
}

/** Flight performance: one row per flight number and route; open it for every date. */
function FlightPerformanceCard({ data }) {
  const PAGE = 5;
  const [page, setPage] = useState(0);
  const [open, setOpen] = useState(null);
  const groups = React.useMemo(() => {
    const map = new Map();
    (data.flights || []).forEach((f) => {
      const key = `${f.flight_number}|${f.origin}|${f.destination}`;
      const g = map.get(key) || { key, flight_number: f.flight_number, origin: f.origin, destination: f.destination, flights: [], revenue: 0, passengers: 0 };
      g.flights.push(f); g.revenue += f.revenue; g.passengers += f.passengers;
      map.set(key, g);
    });
    return [...map.values()].map((g) => ({ ...g, rpp: g.passengers ? g.revenue / g.passengers : 0 }))
      .sort((p, q) => q.revenue - p.revenue);
  }, [data.flights]);
  const pages = Math.max(1, Math.ceil(groups.length / PAGE));
  const current = Math.min(page, pages - 1);
  const shown = groups.slice(current * PAGE, current * PAGE + PAGE);
  return (
    <Card>
      <SectionTitle title="Flight performance" description="Each flight number and route; tap one to see every date it flew." />
      {shown.map((g) => {
        const isOpen = open === g.key;
        return (
          <View key={g.key} style={[styles.listRow, isOpen ? { backgroundColor: COLORS.primarySoft, borderRadius: 10, paddingHorizontal: 8 } : null]}>
            <Pressable onPress={() => setOpen(isOpen ? null : g.key)} accessibilityRole="button">
              <View style={styles.rowBetween}>
                <Text style={{ fontSize: 14, fontWeight: '700', color: COLORS.text, flex: 1 }}>
                  {isOpen ? '▾ ' : '▸ '}{g.flight_number} · {g.origin}→{g.destination}
                </Text>
                <Pill label={npr(g.rpp)} tone={g.rpp >= data.target_rpp ? 'success' : g.rpp > 0 ? 'warning' : 'muted'} />
              </View>
              <Text style={styles.mono}>{g.flights.length} flight(s) · {g.passengers} pax · {npr(g.revenue)}</Text>
            </Pressable>
            {isOpen && (
              <View style={{ marginTop: 6 }}>
                {[...g.flights].sort((p, q) => String(q.flight_date).localeCompare(String(p.flight_date))).map((f) => (
                  <View key={f.id} style={[styles.rowBetween, { paddingVertical: 5, borderTopWidth: 1, borderTopColor: COLORS.border }]}>
                    <View style={{ flex: 1 }}>
                      <Text style={{ fontSize: 13, fontWeight: '600', color: COLORS.text }}>{f.flight_date}</Text>
                      <Text style={styles.mono}>{f.duty_group_label || 'crew not entered'} · {f.passengers} pax · {npr(f.revenue)}</Text>
                    </View>
                    <Pill label={npr(f.rpp)} tone={f.rpp >= data.target_rpp ? 'success' : f.rpp > 0 ? 'warning' : 'muted'} />
                  </View>
                ))}
              </View>
            )}
          </View>
        );
      })}
      {!groups.length && <Text style={styles.empty}>No flights in this period.</Text>}
      {groups.length > PAGE && (
        <View style={[styles.rowBetween, { marginTop: 10 }]}>
          <Button title="‹ Previous" tone="ghost" small onPress={() => setPage(current - 1)} disabled={current === 0} />
          <Text style={styles.mono}>{current + 1} / {pages}</Text>
          <Button title="Next ›" tone="ghost" small onPress={() => setPage(current + 1)} disabled={current >= pages - 1} />
        </View>
      )}
    </Card>
  );
}


/* ------------------------------------------------------------------ */
/* Which data exists, and removing test data (7.18)                    */
/* ------------------------------------------------------------------ */
function DataCoverage({ coverage, isAdmin, onRemoved }) {
  const [open, setOpen] = useState(false);
  if (!coverage) return null;
  const range = (a, b) => (a ? (a === b ? a : `${a} to ${b}`) : 'none yet');
  return (
    <Reveal>
      <View style={{
        flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 10, marginBottom: 12,
        padding: 12, borderRadius: 12, backgroundColor: COLORS.primarySoft, borderWidth: 1, borderColor: '#CFE0F3',
      }}
      >
        <View style={{ flex: 1, minWidth: 220 }}>
          <Text style={{ fontSize: 12, fontWeight: '700', color: COLORS.primary, letterSpacing: 0.4 }}>DATA IN THE SYSTEM</Text>
          <Text style={{ fontSize: 13, color: COLORS.text, marginTop: 2 }}>
            OBS sales: <Text style={{ fontWeight: '700' }}>{range(coverage.sales_first, coverage.sales_last)}</Text>
            {` · ${coverage.sales || 0} sale line(s) · flights ${range(coverage.first, coverage.last)} (${coverage.flights || 0})`}
          </Text>
          <Text style={{ fontSize: 13, color: COLORS.text }}>
            Manual records (before OBS): <Text style={{ fontWeight: '700' }}>{range(coverage.report_first, coverage.report_last)}</Text>
            {coverage.report_uploads ? ` · ${coverage.report_uploads} upload(s)` : ''}
          </Text>
        </View>
        {isAdmin && <Button title={open ? 'Close' : 'Remove test data'} tone={open ? 'ghost' : 'secondary'} small onPress={() => setOpen(!open)} />}
      </View>
      {isAdmin && open && <TestDataCard onRemoved={() => { setOpen(false); onRemoved?.(); }} />}
    </Reveal>
  );
}

function TestDataCard({ onRemoved }) {
  const [form, setForm] = useState({ date_from: todayString(), date_to: todayString(), flight_number: '', restore_stock: true, confirm: '' });
  const [calendar, setCalendar] = useState(null);
  const [preview, setPreview] = useState(null);
  const [message, setMessage] = useState(null);
  const [busy, setBusy] = useState(false);
  const body = { date_from: form.date_from, date_to: form.date_to, flight_number: form.flight_number.trim() || null, restore_stock: form.restore_stock };

  async function check() {
    setBusy(true);
    try { setPreview(await api('/admin/test-data/preview', { method: 'POST', body })); setMessage(null); } catch (e) { setMessage({ tone: 'danger', text: e.message }); }
    setBusy(false);
  }
  async function remove() {
    setBusy(true);
    try {
      const out = await api('/admin/test-data/delete', { method: 'POST', body: { ...body, confirm: form.confirm.trim() }, timeout: 120000 });
      setMessage({ tone: 'success', text: `Removed ${out.removed.flights || 0} flight(s)${out.restored_units ? ` and put ${out.restored_units} unit(s) back in the warehouse` : ''}. A copy of the database was saved first (${out.backup}).` });
      setPreview(null);
      setForm((f) => ({ ...f, confirm: '' }));
      onRemoved?.();
    } catch (e) { setMessage({ tone: 'danger', text: e.message }); }
    setBusy(false);
  }

  return (
    <Card style={{ borderColor: COLORS.danger, borderWidth: 1 }}>
      <SectionTitle title="Remove test data" description="Removes the flights of a period (both legs of a round trip) with their sales, loads, stock returns, forms and cash sheets. A full copy of the database is saved first and the removal is in the audit log." />
      {message && <Notice message={message} />}
      <View style={[styles.row, { gap: 8, flexWrap: 'wrap' }]}>
        <View style={{ flex: 1, minWidth: 140 }}><Select label="From" valueLabel={form.date_from} onPress={() => setCalendar('date_from')} /></View>
        <View style={{ flex: 1, minWidth: 140 }}><Select label="To" valueLabel={form.date_to} onPress={() => setCalendar('date_to')} /></View>
        <View style={{ flex: 1, minWidth: 140 }}>
          <Field label="Flight number (optional)" value={form.flight_number} onChangeText={(v) => { setForm({ ...form, flight_number: v.toUpperCase() }); setPreview(null); }} autoCapitalize="characters" placeholder="All flights" />
        </View>
      </View>
      <View style={[styles.row, { gap: 8, flexWrap: 'wrap', marginBottom: 8 }]}>
        <Chip label="Put the loaded stock back in the warehouse" active={form.restore_stock} onPress={() => setForm({ ...form, restore_stock: !form.restore_stock })} />
      </View>
      <Button title={busy && !preview ? 'Checking…' : 'Check what would be removed'} tone="secondary" onPress={check} disabled={busy} style={{ alignSelf: 'flex-start' }} />
      {!!preview && (
        <View style={{ marginTop: 10 }}>
          <View style={styles.wrap}>
            <Metric label="Flights" value={String(preview.flights)} tone={preview.flights ? 'danger' : 'default'} />
            <Metric label="Sale lines" value={String(preview.sales)} />
            <Metric label="Revenue" value={nprBase(preview.revenue)} />
            <Metric label="Cash sheets" value={String(preview.cash_sheets)} />
            <Metric label="Forms" value={String(preview.reports)} />
            <Metric label="Units back to warehouse" value={String(form.restore_stock ? preview.loaded_units : 0)} />
          </View>
          {(preview.flight_list || []).slice(0, 30).map((f) => (
            <Text key={f.id} style={styles.mono}>{f.flight_date} · {f.flight_number} · {f.origin}→{f.destination}</Text>
          ))}
          {!!preview.flights && (
            <>
              <Field label='Type DELETE to confirm' value={form.confirm} onChangeText={(v) => setForm({ ...form, confirm: v })} autoCapitalize="characters" />
              <Button title={busy ? 'Removing…' : `Remove ${preview.flights} flight(s) for good`} tone="danger" onPress={remove} disabled={busy || form.confirm.trim() !== 'DELETE'} style={{ alignSelf: 'flex-start' }} />
            </>
          )}
        </View>
      )}
      <CalendarModal
        visible={!!calendar}
        title={calendar === 'date_from' ? 'From' : 'To'}
        value={(calendar && form[calendar]) || todayString()}
        onSelect={(value) => { setForm({ ...form, [calendar]: value }); setPreview(null); setCalendar(null); }}
        onClose={() => setCalendar(null)}
      />
    </Card>
  );
}


/* ------------------------------------------------------------------ */
/* 7.19: manual records (before OBS) and OBS, as one set of figures    */
/* ------------------------------------------------------------------ */
const MANUAL_COLOR = '#B26A00';
const fmtDate = (iso) => {
  if (!iso) return '';
  const [y, m, d] = iso.split('-').map(Number);
  return `${d} ${MONTHS[m - 1].slice(0, 3)} ${y}`;
};
const dayBefore = (iso) => {
  const d = new Date(`${iso}T00:00:00Z`); d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
};
const monthName = (ym) => `${MONTHS[Number(ym.slice(5)) - 1]} ${ym.slice(0, 4)}`;

/** Where this period's figures come from, and what is still missing. */
function SourcesStrip({ data, isAdmin }) {
  const src = data.sources;
  if (!src || !src.cutover?.date) return null;
  const manual = Number(src.manual?.revenue || 0);
  const obs = Number(src.obs?.revenue || 0);
  const total = manual + obs;
  const missing = src.manual?.pax_missing || [];
  return (
    <Reveal>
      <Card>
        <View style={[styles.rowBetween, { flexWrap: 'wrap', gap: 8, marginBottom: 8 }]}>
          <Text style={{ fontSize: 13, fontWeight: '700', color: COLORS.text }}>Where these figures come from</Text>
          <Text style={styles.mono}>
            Manual records {fmtDate(src.cutover.first_manual)} – {fmtDate(dayBefore(src.cutover.date))} · OBS from {fmtDate(src.cutover.date)}
          </Text>
        </View>
        {total > 0 && (
          <View style={{ height: 12, borderRadius: 8, overflow: 'hidden', flexDirection: 'row', backgroundColor: COLORS.surfaceAlt }}>
            {manual > 0 && <View style={{ flex: manual, backgroundColor: MANUAL_COLOR }} />}
            {obs > 0 && <View style={{ flex: obs, backgroundColor: COLORS.primary }} />}
          </View>
        )}
        <View style={[styles.row, { gap: 16, flexWrap: 'wrap', marginTop: 8 }]}>
          <View style={[styles.row, { gap: 6, alignItems: 'center' }]}>
            <View style={{ width: 10, height: 10, borderRadius: 3, backgroundColor: MANUAL_COLOR }} />
            <Text style={{ fontSize: 13, color: COLORS.text }}>
              Manual records <Text style={{ fontWeight: '700' }}>{npr(manual)}</Text>
              {manual > 0 && src.manual.first ? <Text style={styles.mono}>{`  ${fmtDate(src.manual.first)} – ${fmtDate(src.manual.last)}`}</Text> : null}
            </Text>
          </View>
          <View style={[styles.row, { gap: 6, alignItems: 'center' }]}>
            <View style={{ width: 10, height: 10, borderRadius: 3, backgroundColor: COLORS.primary }} />
            <Text style={{ fontSize: 13, color: COLORS.text }}>OBS system <Text style={{ fontWeight: '700' }}>{npr(obs)}</Text></Text>
          </View>
        </View>
        {src.manual?.excluded === 'destination' && (
          <Text style={[styles.mono, { marginTop: 6 }]}>The manual records have no destination, so a destination filter shows OBS sales only.</Text>
        )}
        {src.manual?.estimated && (
          <Text style={[styles.mono, { marginTop: 6 }]}>Part of a manual period falls in this selection; its share is counted by days (an estimate).</Text>
        )}
        {missing.length > 0 && (
          <View style={{ marginTop: 8, padding: 10, borderRadius: 10, backgroundColor: '#FFF6E5', borderWidth: 1, borderColor: '#F3D9A4' }}>
            <Text style={{ fontSize: 13, color: '#7A4D00' }}>
              Passenger numbers are missing for {missing.length} manual period{missing.length > 1 ? 's' : ''}, so RPP and the RPP target use only the sales whose passengers are known.
              {isAdmin ? ' Add them under “Manual records” at the bottom of this page.' : ' The administrator can add them.'}
            </Text>
          </View>
        )}
      </Card>
    </Reveal>
  );
}

/** Month by month: revenue (manual and OBS), passengers, RPP against target. */
function MonthlyCard({ data, year }) {
  const [view, setView] = useState('chart');
  const rows = data.months || [];
  const prev = Object.fromEntries((data.trend_prev || []).map((p) => [Number(p.day.slice(5)), p.revenue]));
  const hasPrev = Object.values(prev).some((v) => v > 0);
  if (!rows.length) return null;
  const best = rows.reduce((a, b) => (b.revenue > a.revenue ? b : a));
  return (
    <Card>
      <View style={[styles.rowBetween, { flexWrap: 'wrap', gap: 8 }]}>
        <View style={{ flex: 1, minWidth: 220 }}>
          <SectionTitle title={`Month by month, ${year}`} description="Manual records and OBS together. Tap a column for its figures." />
        </View>
        <View style={[styles.row, styles.gap8]}>
          <Chip label="Chart" active={view === 'chart'} onPress={() => setView('chart')} />
          <Chip label="Table" active={view === 'table'} onPress={() => setView('table')} />
        </View>
      </View>
      {view === 'chart' && (hasPrev ? (
        <GroupedColumnChart
          labels={[String(year), data.prev_label || String(year - 1)]}
          rows={rows.map((m) => ({ label: MONTHS[Number(m.month.slice(5)) - 1].slice(0, 3), a: m.revenue, b: prev[Number(m.month.slice(5))] || 0 }))}
          format={compact}
          fullFormat={npr}
        />
      ) : (
        <>
          <BarChart
            data={rows.map((m) => ({
              label: MONTHS[Number(m.month.slice(5)) - 1].slice(0, 3),
              value: m.revenue,
              color: m.source === 'manual' ? MANUAL_COLOR : m.source === 'both' ? '#5B7FA6' : COLORS.primary,
            }))}
            format={compact}
            fullFormat={npr}
          />
          <View style={[styles.row, { gap: 14, justifyContent: 'center', flexWrap: 'wrap', marginTop: 4 }]}>
            {[['Manual records', MANUAL_COLOR], ['Manual + OBS', '#5B7FA6'], ['OBS', COLORS.primary]].map(([l, c]) => (
              <View key={l} style={[styles.row, { gap: 6, alignItems: 'center' }]}>
                <View style={{ width: 10, height: 10, borderRadius: 3, backgroundColor: c }} />
                <Text style={{ fontSize: 12, color: COLORS.muted }}>{l}</Text>
              </View>
            ))}
          </View>
        </>
      ))}
      {view === 'table' && (
        <ScrollView horizontal showsHorizontalScrollIndicator contentContainerStyle={{ flexGrow: 1 }}>
          <View style={{ minWidth: 760, flex: 1 }}>
            <View style={[styles.row, { paddingVertical: 8, borderBottomWidth: 2, borderBottomColor: COLORS.border }]}>
              {['Month', 'Source', 'Revenue', 'Change', 'Units', 'PAX', 'RPP', 'Target', 'Achieved'].map((h, i) => (
                <Text key={h} style={[mt.head, i === 0 ? { width: 120, textAlign: 'left' } : i === 1 ? { width: 110, textAlign: 'left' } : null]}>{h}</Text>
              ))}
            </View>
            {rows.map((m, i) => {
              const before = i ? rows[i - 1].revenue : null;
              const running = m.month >= todayString().slice(0, 7);
              const ch = before && !running ? ((m.revenue - before) / before) * 100 : null;
              return (
                <View key={m.month} style={[styles.row, { paddingVertical: 8, alignItems: 'center', backgroundColor: m.month === best.month ? 'rgba(18,128,92,0.08)' : i % 2 ? COLORS.surfaceAlt : 'transparent', borderRadius: 6 }]}>
                  <Text style={[mt.cell, { width: 120, textAlign: 'left', fontWeight: '700' }]}>{monthName(m.month)}</Text>
                  <View style={{ width: 110 }}><Pill label={m.source === 'manual' ? 'Manual' : m.source === 'both' ? 'Manual + OBS' : 'OBS'} tone={m.source === 'obs' ? 'info' : 'warning'} /></View>
                  <Text style={[mt.cell, { fontWeight: '700' }]}>{compact(m.revenue)}</Text>
                  <Text style={[mt.cell, { color: ch == null ? COLORS.muted : ch >= 0 ? COLORS.success : COLORS.danger }]}>{running ? 'so far' : ch == null ? '—' : `${ch >= 0 ? '▲' : '▼'} ${Math.abs(ch).toFixed(1)}%`}</Text>
                  <Text style={mt.cell}>{compact(m.units)}</Text>
                  <Text style={mt.cell}>{m.passengers ? compact(m.passengers) : '—'}{m.passengers && !m.pax_complete ? '*' : ''}</Text>
                  <Text style={mt.cell}>{m.rpp != null ? npr(m.rpp) : '—'}</Text>
                  <Text style={mt.cell}>{npr(m.target_rpp)}</Text>
                  <Text style={[mt.cell, { color: m.achievement == null ? COLORS.muted : m.achievement >= 100 ? COLORS.success : m.achievement >= 70 ? COLORS.warning : COLORS.danger, fontWeight: '700' }]}>
                    {m.achievement == null ? 'needs PAX' : `${m.achievement}%`}
                  </Text>
                </View>
              );
            })}
            <Text style={[styles.mono, { marginTop: 6 }]}>Change is against the month before; a month still running shows “so far”. * Passengers known for only part of the month. “needs PAX”: add the month's passengers to see its RPP.</Text>
          </View>
        </ScrollView>
      )}
    </Card>
  );
}
const mt = {
  head: { flex: 1, fontSize: 11.5, fontWeight: '700', color: COLORS.muted, textAlign: 'right', paddingHorizontal: 4 },
  cell: { flex: 1, fontSize: 13, color: COLORS.text, textAlign: 'right', paddingHorizontal: 4, fontVariant: ['tabular-nums'] },
};

/** A business reading of the year in a few lines. */
function InsightsCard({ data, year }) {
  const rows = (data.months || []).filter((m) => m.revenue > 0);
  if (rows.length < 2) return null;
  const notes = [];
  // Whole months only (a month still running would look weak).
  const today = todayString().slice(0, 7);
  const full = rows.filter((m) => m.month < today);
  const pool = full.length >= 2 ? full : rows;
  const best = pool.reduce((a, b) => (b.revenue > a.revenue ? b : a));
  const low = pool.reduce((a, b) => (b.revenue < a.revenue ? b : a));
  notes.push({ up: true, text: `Best month: ${monthName(best.month)} with ${npr(best.revenue)}.` });
  notes.push({ up: false, text: `Lowest month: ${monthName(low.month)} with ${npr(low.revenue)}${low.revenue < best.revenue / 2 ? ', less than half of the best month' : ''}.` });
  const running = rows.filter((m) => !full.includes(m));
  if (running.length && full.length >= 2) {
    const r = running[running.length - 1];
    notes.push({ up: true, text: `${monthName(r.month)} is not complete yet: ${npr(r.revenue)} so far.` });
  }
  if (full.length >= 2) {
    const last = full[full.length - 1]; const before = full[full.length - 2];
    const ch = ((last.revenue - before.revenue) / before.revenue) * 100;
    notes.push({ up: ch >= 0, text: `${monthName(last.month)} was ${ch >= 0 ? 'up' : 'down'} ${Math.abs(ch).toFixed(1)}% on ${monthName(before.month)}.` });
    const avg = full.reduce((t, m) => t + m.revenue, 0) / full.length;
    notes.push({ up: true, text: `Average month: ${npr(avg)} (${full.length} full months). At that pace a whole year is about ${npr(avg * 12)}.` });
  }
  const products = (data.products || []).filter((p) => p.revenue > 0);
  const total = products.reduce((t, p) => t + p.revenue, 0);
  if (total > 0) {
    const top3 = products.slice(0, 3);
    const share = (top3.reduce((t, p) => t + p.revenue, 0) / total) * 100;
    notes.push({ up: true, text: `${top3.map((p) => p.product_name).join(', ')} bring ${share.toFixed(0)}% of revenue; ${top3[0].product_name} alone ${((top3[0].revenue / total) * 100).toFixed(0)}%.` });
    const margin = products.reduce((t, p) => t + Number(p.margin || 0), 0);
    notes.push({ up: true, text: `Gross margin ${npr(margin)}, ${((margin / total) * 100).toFixed(1)}% of revenue.` });
  }
  const known = rows.filter((m) => m.achievement != null);
  if (known.length) {
    const hit = known.filter((m) => m.achievement >= 100).length;
    notes.push({ up: hit > 0, text: `RPP target met in ${hit} of ${known.length} month(s) with passenger numbers.` });
  }
  return (
    <Reveal index={5}>
      <Card>
        <SectionTitle title={`Key findings, ${year}`} description="Worked out from the figures above, manual records and OBS together." />
        {notes.map((n, i) => (
          <View key={i} style={[styles.row, { gap: 10, alignItems: 'flex-start', paddingVertical: 5 }]}>
            <View style={{ width: 22, height: 22, borderRadius: 11, alignItems: 'center', justifyContent: 'center', backgroundColor: n.up ? 'rgba(18,128,92,0.12)' : 'rgba(194,37,37,0.12)', marginTop: 1 }}>
              <Text style={{ fontSize: 11, fontWeight: '800', color: n.up ? COLORS.success : COLORS.danger }}>{n.up ? '▲' : '▼'}</Text>
            </View>
            <Text style={{ flex: 1, fontSize: 14, lineHeight: 20, color: COLORS.text }}>{n.text}</Text>
          </View>
        ))}
      </Card>
    </Reveal>
  );
}

/** Administrator: the uploaded workbooks, the OBS start date and each manual period's passengers. */
function ManualRecordsCard({ uploads, onRemove, onChanged }) {
  const [setup, setSetup] = useState(null);
  const [edits, setEdits] = useState({});
  const [message, setMessage] = useState(null);
  const [calendar, setCalendar] = useState(false);
  const [busy, setBusy] = useState(false);
  const load = useCallback(() => api('/sales-history/setup').then(setSetup).catch((e) => setMessage({ tone: 'danger', text: e.message })), []);
  useEffect(() => { load(); }, [load]);

  async function savePax(p) {
    const e = edits[p.period_start] || {};
    const num = (v, old) => (v === undefined ? old : v === '' ? null : Number(v));
    setBusy(true);
    try {
      await api('/sales-history/pax', { method: 'PUT', body: { period_start: p.period_start, period_end: p.period_end, passengers: num(e.passengers, p.passengers), flights: num(e.flights, p.flights) } });
      setEdits((x) => ({ ...x, [p.period_start]: undefined }));
      setMessage({ tone: 'success', text: `Saved ${fmtDate(p.period_start)} – ${fmtDate(p.period_end)}.` });
      await load(); onChanged?.();
    } catch (err) { setMessage({ tone: 'danger', text: err.message }); }
    setBusy(false);
  }
  async function setCutover(value) {
    setBusy(true);
    try {
      await api('/sales-history/cutover', { method: 'PUT', body: { date: value } });
      setMessage({ tone: 'success', text: value ? `OBS start date set to ${fmtDate(value)}.` : 'OBS start date is automatic again.' });
      await load(); onChanged?.();
    } catch (err) { setMessage({ tone: 'danger', text: err.message }); }
    setBusy(false);
  }

  const c = setup?.cutover;
  return (
    <Card>
      <SectionTitle
        title="Manual records (before OBS)"
        description="Sales kept by hand in the monthly consumption report before OBS was used. Upload the workbook with “Upload Excel” at the top; its sales then count on the dashboard and in the comparison like any other sales. A period uploaded again replaces the earlier figures."
      />
      {message && <Notice message={message} />}
      {c?.date && (
        <View style={{ padding: 12, borderRadius: 12, backgroundColor: COLORS.surfaceAlt, marginBottom: 12 }}>
          <Text style={{ fontWeight: '700', color: COLORS.text }}>OBS start date: {fmtDate(c.date)}{c.auto ? ' (automatic)' : ''}</Text>
          <Text style={[styles.mono, { marginTop: 2 }]}>
            Days before it come from the manual records, days from it on from OBS, so no sale is counted twice. Automatic = the day after the last manual period ({fmtDate(c.auto_date)}). OBS flights before this date are left out of the figures.
          </Text>
          <View style={[styles.row, { gap: 8, marginTop: 8, flexWrap: 'wrap' }]}>
            <Button small tone="secondary" title="Change date" onPress={() => setCalendar(true)} disabled={busy} />
            {!c.auto && <Button small tone="ghost" title="Back to automatic" onPress={() => setCutover(null)} disabled={busy} />}
          </View>
        </View>
      )}
      {!!setup?.periods?.length && (
        <>
          <Text style={{ fontWeight: '700', color: COLORS.text, marginBottom: 4 }}>Passengers per period (for RPP and the target)</Text>
          <Text style={[styles.mono, { marginBottom: 8 }]}>The consumption report has no passenger numbers. Enter the passengers (and flights, if known) carried in each period.</Text>
          <ScrollView horizontal showsHorizontalScrollIndicator>
            <View style={{ minWidth: 720 }}>
              {setup.periods.map((p) => {
                const e = edits[p.period_start] || {};
                const changed = e.passengers !== undefined || e.flights !== undefined;
                return (
                  <View key={p.period_start + p.period_end} style={[styles.row, { alignItems: 'center', gap: 8, paddingVertical: 6, borderTopWidth: 1, borderTopColor: COLORS.border }]}>
                    <View style={{ width: 190 }}>
                      <Text style={{ fontSize: 13, fontWeight: '700', color: COLORS.text }}>{fmtDate(p.period_start)} – {fmtDate(p.period_end)}</Text>
                      <Text style={styles.mono}>{nprBase(p.revenue)} · {compact(p.units)} units</Text>
                    </View>
                    <View style={{ width: 130 }}>
                      <Field label="Passengers" value={e.passengers !== undefined ? e.passengers : (p.passengers ?? '') === '' ? '' : String(p.passengers ?? '')}
                        onChangeText={(v) => setEdits((x) => ({ ...x, [p.period_start]: { ...e, passengers: v.replace(/[^0-9]/g, '') } }))} keyboardType="number-pad" placeholder="—" />
                    </View>
                    <View style={{ width: 110 }}>
                      <Field label="Flights" value={e.flights !== undefined ? e.flights : String(p.flights ?? '')}
                        onChangeText={(v) => setEdits((x) => ({ ...x, [p.period_start]: { ...e, flights: v.replace(/[^0-9]/g, '') } }))} keyboardType="number-pad" placeholder="—" />
                    </View>
                    <View style={{ width: 110 }}>
                      <Text style={styles.mono}>RPP</Text>
                      <Text style={{ fontSize: 14, fontWeight: '700', color: COLORS.text }}>{p.rpp != null ? nprBase(p.rpp) : '—'}</Text>
                    </View>
                    <Button small title="Save" onPress={() => savePax(p)} disabled={busy || !changed} />
                  </View>
                );
              })}
            </View>
          </ScrollView>
        </>
      )}
      <Text style={{ fontWeight: '700', color: COLORS.text, marginTop: 14, marginBottom: 4 }}>Uploaded workbooks</Text>
      {uploads.map((u) => (
        <View key={u.id} style={[styles.rowBetween, { paddingVertical: 6 }]}>
          <View style={{ flex: 1 }}>
            <Text style={{ fontSize: 13, fontWeight: '600' }}>{u.filename}</Text>
            <Text style={styles.mono}>{u.first_period} to {u.last_period} · {u.rows} lines · {nprBase(u.revenue)} · by {u.uploaded_by} {String(u.uploaded_at).replace('T', ' ').slice(0, 16)}</Text>
          </View>
          <Button title="Remove" tone="ghost" small onPress={() => onRemove(u)} />
        </View>
      ))}
      {!uploads.length && <Text style={styles.empty}>Nothing uploaded yet.</Text>}
      <CalendarModal
        visible={calendar}
        title="OBS start date"
        value={c?.date || todayString()}
        onSelect={(value) => { setCalendar(false); setCutover(value); }}
        onClose={() => setCalendar(false)}
      />
    </Card>
  );
}


/** NPR, USD or CNY: which currency the dashboard shows (latest stored rate). */
function CurrencySwitch({ value, rates, onChange }) {
  const options = ['NPR', 'USD', 'CNY'];
  const note = value !== 'NPR' && rates[value] ? `1 ${value} = NPR ${rates[value].rate}` : '';
  return (
    <View style={{ alignItems: 'flex-end' }}>
      <View style={{ flexDirection: 'row', backgroundColor: COLORS.surfaceAlt, borderRadius: 10, padding: 3 }}>
        {options.map((c) => {
          const on = value === c;
          const available = c === 'NPR' || !!rates[c];
          return (
            <Pressable
              key={c}
              onPress={() => available && onChange(c)}
              disabled={!available}
              accessibilityRole="button"
              accessibilityState={{ selected: on, disabled: !available }}
              accessibilityLabel={available ? `Show the dashboard in ${c}` : `${c}: no exchange rate stored`}
              style={({ hovered }) => ({
                paddingHorizontal: 12, paddingVertical: 6, borderRadius: 8, opacity: available ? 1 : 0.4,
                backgroundColor: on ? COLORS.primary : hovered ? 'rgba(127,127,127,0.1)' : 'transparent',
              })}
            >
              <Text style={{ fontSize: 13, fontWeight: '700', color: on ? '#FFFFFF' : COLORS.text }}>{c}</Text>
            </Pressable>
          );
        })}
      </View>
      {!!note && <Text style={[styles.mono, { fontSize: 11, marginTop: 2 }]}>{note} · latest rate</Text>}
    </View>
  );
}
