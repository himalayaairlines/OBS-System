import React, { useCallback, useEffect, useState } from 'react';
import { Platform, Pressable, ScrollView, View, useWindowDimensions } from 'react-native';
import { Text } from '../text';
import * as FileSystem from 'expo-file-system/legacy';
import * as Sharing from 'expo-sharing';

import { api, downloadReport, uploadFile } from '../api';
import { BarChart, DonutChart, LineChartView, ProgressBar, Reveal } from '../charts';
import { TargetsCard } from './CompareScreen';
import Icon from '../icons';
import { COLORS, MONTHS, compact, npr, styles, todayString } from '../theme';
import {
  Banner, Button, CalendarModal, Card, Chip, Field, KeyValue, Metric, Notice, OptionModal, PageHeader, Pill,
  SectionTitle, Select,
} from '../ui';

const BASE_YEARS = Array.from({ length: 6 }, (_, i) => new Date().getFullYear() - i);

export default function DashboardScreen({ user }) {
  const [filter, setFilter] = useState({
    year: new Date().getFullYear(), month: '', day: '', destination: '',
  });
  const [data, setData] = useState(null);
  const [failed, setFailed] = useState(false);
  const [picker, setPicker] = useState(null);
  const [message, setMessage] = useState(null);
  const [exporting, setExporting] = useState(false);
  const [productView, setProductView] = useState('chart');
  // Uploaded sales history for years before OBS (7.16).
  const [history, setHistory] = useState(null);
  const [uploads, setUploads] = useState([]);
  const [uploading, setUploading] = useState(false);
  const [historyView, setHistoryView] = useState('months');
  // Which figures the dashboard shows: live OBS sales, or the uploaded
  // consumption report for the same period (7.17).
  const [source, setSource] = useState('live');
  const [autoPicked, setAutoPicked] = useState('');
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
  // A period with no OBS flights but an uploaded report opens on the report.
  useEffect(() => {
    if (!data || !history) return;
    const key = `${filter.year}-${filter.month}`;
    if (autoPicked === key) return;
    setAutoPicked(key);
    setSource(history.available && data.flight_count === 0 ? 'report' : 'live');
  }, [data, history, filter.year, filter.month, autoPicked]);

  async function uploadHistory(file) {
    if (!file) return;
    setUploading(true);
    try {
      const result = await uploadFile('/sales-history/upload', file);
      setMessage({ tone: 'success', text: `Uploaded ${file.name}: ${result.months.length} month(s) (${result.months[0]} to ${result.months[result.months.length - 1]}), ${result.rows} product line(s), ${npr(result.revenue)}. Choose the year to see it.` });
      loadHistory();
    } catch (error) {
      setMessage({ tone: 'danger', text: `Upload failed: ${error.message}` });
    }
    setUploading(false);
  }

  async function removeUpload(u) {
    try {
      await api(`/sales-history/uploads/${u.id}`, { method: 'DELETE' });
      setMessage({ tone: 'info', text: `${u.filename} removed from the dashboard.` });
      loadHistory();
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
      setData(await api(`/dashboard?${query()}`));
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
        {(history?.available || history?.years?.length > 0) && (
          <View style={[styles.rowBetween, { marginTop: 10, flexWrap: 'wrap', gap: 8 }]}>
            <View style={[styles.row, styles.gap8]}>
              <Chip label="OBS sales (live)" active={source === 'live'} onPress={() => setSource('live')} />
              <Chip label="Uploaded report" active={source === 'report'} onPress={() => setSource('report')} disabled={!history?.available} />
            </View>
            <Text style={styles.mono}>
              {source === 'report' && history?.available
                ? `Report period: ${history.periods[0].period_start} to ${history.periods[history.periods.length - 1].period_end} (from the uploaded Excel)`
                : history?.available ? 'An uploaded report covers this period too.' : 'No uploaded report for this period.'}
            </Text>
          </View>
        )}
      </Card>

      {source === 'report' && history?.available && (
        <>
          <Card>
            <SectionTitle title="Headline numbers" description="From the uploaded consumption report. Passengers and revenue per passenger are not in the report, so the target figures are shown under OBS sales only." right={<Pill label="UPLOADED REPORT" tone="info" />} />
            <View style={styles.wrap}>
              <Metric label="Revenue" value={npr(history.revenue)} tone="primary" />
              <Metric label="Cost of goods" value={npr(history.cost)} />
              <Metric label="Gross margin" value={npr(history.margin)} tone="success" sub={`${history.margin_pct}% of revenue`} />
              <Metric label="Units sold" value={compact(history.units)} />
              <Metric label="Products" value={String(history.products.length)} />
              <Metric label="Report periods" value={String(history.periods.length)} sub={`${history.periods[0].period_start} → ${history.periods[history.periods.length - 1].period_end}`} />
            </View>
          </Card>

          <Card>
            <SectionTitle title={filter.month ? 'Revenue by period' : 'Monthly revenue trend'} description="As reported, in NPR." />
            <BarChart
              data={filter.month
                ? history.periods.map((pd) => ({ label: `${pd.period_start.slice(8)}–${pd.period_end.slice(8)}`, value: pd.revenue }))
                : history.months.map((m) => ({ label: MONTHS[m.month - 1].slice(0, 3), value: m.revenue }))}
              format={compact}
            />
            {history.months.map((m) => (
              <View key={m.month} style={[styles.rowBetween, { paddingVertical: 5 }]}>
                <Text style={{ fontSize: 13, flex: 1 }}>{MONTHS[m.month - 1]} <Text style={styles.mono}>({m.first_day} to {m.last_day})</Text></Text>
                <Text style={[styles.mono, { width: 70, textAlign: 'right' }]}>{compact(m.units)} u</Text>
                <Text style={[styles.mono, { width: 90, textAlign: 'right' }]}>cost {compact(m.cost)}</Text>
                <Text style={{ fontSize: 13, fontWeight: '600', color: COLORS.primary, width: 110, textAlign: 'right' }}>{npr(m.revenue)}</Text>
              </View>
            ))}
          </Card>

          <Card>
            <SectionTitle
              title="Revenue by product"
              right={(
                <View style={[styles.row, styles.gap8]}>
                  <Chip label="Chart" active={historyView !== 'products'} onPress={() => setHistoryView('months')} />
                  <Chip label="Full list" active={historyView === 'products'} onPress={() => setHistoryView('products')} />
                </View>
              )}
            />
            {historyView !== 'products' ? (
              <DonutChart
                data={history.products.filter((p) => p.revenue > 0).slice(0, 8).map((p) => ({ label: p.product_name, value: p.revenue }))}
                format={compact}
              />
            ) : history.products.map((p, index) => (
              <View key={p.product_name} style={styles.listRow}>
                <View style={styles.rowBetween}>
                  <Text style={{ fontSize: 14, fontWeight: '600', flex: 1 }} numberOfLines={1}>{index + 1}. {p.product_name}</Text>
                  <Text style={{ fontSize: 13, fontWeight: '600', color: COLORS.primary }}>{npr(p.revenue)}</Text>
                </View>
                <Text style={styles.mono}>{p.units} units · cost {npr(p.cost)} · margin {npr(p.margin)} · sells at {npr(p.sales_price)}</Text>
              </View>
            ))}
          </Card>
        </>
      )}

      {source === 'live' && (
      <>
      <HeroPanel data={data} achievement={achievement} />

      <Reveal index={1}>
        <Card>
          <SectionTitle title="Headline numbers" />
          <View style={styles.wrap}>
            <KpiTile icon="cash" label="Revenue" value={npr(data.revenue)} tone="primary" />
            <KpiTile icon="users" label="Passengers carried" value={compact(data.passengers)} />
            <KpiTile icon="plane" label="Flights" value={String(data.flight_count)} />
            <KpiTile icon="inventory" label="Units sold" value={compact(data.units)} />
            <KpiTile icon="ledger" label="Transactions" value={compact(data.transactions)} />
            <KpiTile icon="sales" label="Average basket" value={npr(data.basket)} />
          </View>
        </Card>
      </Reveal>

      <Reveal index={2}>
        <Card>
          <SectionTitle
            title="Against target"
            description={`Revenue per passenger is the measure the business is run on. Target for this period: ${npr(data.target_rpp)}${data.target_revenue ? ` and ${npr(data.target_revenue)} revenue` : ''}.`}
          />
          <View style={styles.wrap}>
            <Metric label="Actual RPP" value={npr(data.rpp)} tone={achievement >= 100 ? 'success' : 'primary'} />
            <Metric label="Target RPP" value={npr(data.target_rpp)} />
            <Metric label="Difference per passenger" value={`${data.gap >= 0 ? '+' : ''}${npr(data.gap)}`} tone={data.gap >= 0 ? 'success' : 'danger'} />
            <Metric label="Achievement" value={`${achievement.toFixed(1)}%`} tone={achievement >= 100 ? 'success' : achievement >= 70 ? 'warning' : 'danger'} />
            <Metric label="Revenue at target" value={npr(data.passengers * data.target_rpp)} sub="What the period should have produced" />
            <Metric
              label="Shortfall / surplus"
              value={`${data.revenue - data.passengers * data.target_rpp >= 0 ? '+' : ''}${npr(data.revenue - data.passengers * data.target_rpp)}`}
              tone={data.revenue - data.passengers * data.target_rpp >= 0 ? 'success' : 'danger'}
              sub="Total, not per passenger"
            />
          </View>
        </Card>
      </Reveal>
      {isAdmin && <TargetsCard isAdmin onChanged={load} />}

      <Reveal index={3}>
        <Card>
          <SectionTitle title="Flights against target" description="How many legs cleared the RPP target in this period." />
          <View style={styles.wrap}>
            <Metric label="At or above target" value={String(atTarget)} tone="success" sub={data.flight_count ? `${((atTarget / data.flight_count) * 100).toFixed(0)}% of flights` : undefined} />
            <Metric label="Below target" value={String(belowTarget)} tone="warning" />
            <Metric label="No sales recorded" value={String(noSales)} tone={noSales ? 'danger' : 'default'} />
            <Metric label="Best leg" value={best ? npr(best.rpp) : '\u2014'} sub={best?.flight_number} />
            <Metric label="Weakest leg" value={worst ? npr(worst.rpp) : '\u2014'} sub={worst?.flight_number} />
            <Metric label="Commission" value={npr(data.commission_npr ?? 0)} tone="success" sub={`${((data.commission_rate ?? 0.1) * 100).toFixed(0)}% of qualifying sales`} />
          </View>
        </Card>
      </Reveal>

      <Reveal index={4}>
        <Card>
          <SectionTitle title="Daily revenue trend" description={data.prev_label ? `Tap a day for its figures. The dashed line is ${data.prev_label}, day by day.` : 'Tap a day for its figures.'} />
          <LineChartView
            data={data.trend.map((point) => ({ label: point.day, value: point.revenue }))}
            compare={(data.trend_prev || []).length > 1 ? data.trend_prev.map((p) => ({ label: p.day, value: p.revenue })) : null}
            labels={data.prev_label ? ['This period', data.prev_label] : null}
            format={compact}
            fullFormat={npr}
          />
        </Card>
      </Reveal>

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
                <View key={product.product_id} style={styles.listRow}>
                  <View style={styles.rowBetween}>
                    <Text style={{ fontSize: 14, fontWeight: '600', flex: 1 }} numberOfLines={1}>{index + 1}. {product.product_name}</Text>
                    <Text style={{ fontSize: 13, fontWeight: '600', color: COLORS.primary }}>{npr(product.revenue)}</Text>
                  </View>
                  <Text style={styles.mono}>{product.units} units · margin {npr(product.margin)} · {product.category}</Text>
                </View>
              ))}
              {!data.products.some((p) => p.revenue > 0) && <Text style={styles.empty}>No product sales in this period.</Text>}
            </>
          )}
        </Card>
      </Reveal>

      <Reveal index={6}>
        <RoutesCard data={data} />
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
      </>
      )}

      {isAdmin && (
        <Card>
          <SectionTitle
            title="Uploaded consumption reports"
            description={'Workbooks uploaded with the Upload Excel button above: one sheet per month, blocks headed \u201cSales Report \u2013 Mon dd-dd, yyyy\u201d. A month uploaded again replaces the earlier figures. Switch the dashboard to \u201cUploaded report\u201d to see them.'}
          />
          {uploads.map((u) => (
            <View key={u.id} style={[styles.rowBetween, { paddingVertical: 6 }]}>
              <View style={{ flex: 1 }}>
                <Text style={{ fontSize: 13, fontWeight: '600' }}>{u.filename}</Text>
                <Text style={styles.mono}>{u.first_period} to {u.last_period} · {u.rows} lines · {npr(u.revenue)} · by {u.uploaded_by} {String(u.uploaded_at).replace('T', ' ').slice(0, 16)}</Text>
              </View>
              <Button title="Remove" tone="ghost" small onPress={() => removeUpload(u)} />
            </View>
          ))}
          {!uploads.length && <Text style={styles.empty}>Nothing uploaded yet.</Text>}
        </Card>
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
              {data.flight_count} flight(s) · {compact(data.passengers)} passengers · {compact(data.units)} units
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
function RoutesCard({ data }) {
  const [open, setOpen] = useState(null);
  const { width } = useWindowDimensions();
  const stations = data.stations || [];
  const hub = data.hub || 'KTM';
  return (
    <Card>
      <SectionTitle title="Revenue by route" />
      <Text style={[styles.mono, { marginTop: -6, marginBottom: 8, fontSize: 11 }]}>from {hub} to – and back (both directions together)</Text>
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
            Uploaded reports: <Text style={{ fontWeight: '700' }}>{range(coverage.report_first, coverage.report_last)}</Text>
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
            <Metric label="Revenue" value={npr(preview.revenue)} />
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
