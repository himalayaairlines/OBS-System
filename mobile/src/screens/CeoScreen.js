import React, { useCallback, useEffect, useState } from 'react';
import { Pressable, ScrollView, View } from 'react-native';
import { Text } from '../text';

import * as FileSystem from 'expo-file-system/legacy';
import * as Sharing from 'expo-sharing';

import { api, downloadReport } from '../api';
import { BarChart, ProgressBar, Reveal } from '../charts';
import { COLORS, compact, npr, styles } from '../theme';
import { Banner, Button, Card, Field, Metric, Notice, PageHeader, SectionTitle } from '../ui';

/*
 * 7.24: the CEO view — one page, read in a minute. Today, the month and the
 * year against budget, the year-end forecast, the last 14 days and the top
 * three problems, each opening the page that fixes it.
 */
const pct = (v) => (v == null ? '—' : `${Number(v).toFixed(1)}%`);
const tone = (v) => (v == null ? 'default' : v >= 100 ? 'success' : v >= 90 ? 'warning' : 'danger');
const PAGE_LABEL = { cash: 'Open Cash', warehouse: 'Open Main Inventory', planning: 'Open Revenue Planning', inventory: 'Open Inventory' };

export default function CeoScreen({ online, goTo, openCash }) {
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const load = useCallback(async () => {
    try {
      setData(await api('/executive/summary'));
      setError(null);
    } catch (e) {
      setError(e.message);
    }
  }, []);
  useEffect(() => { load(); }, [load]);
  // Refreshes by itself every 5 minutes while open.
  useEffect(() => {
    if (online === false) return undefined;
    const t = setInterval(load, 300000);
    return () => clearInterval(t);
  }, [load, online]);

  const open = (p) => {
    if (p.page === 'cash' && openCash && p.focus) return openCash(p.focus);
    return goTo?.(p.page);
  };

  return (
    <ScrollView style={styles.screen} contentContainerStyle={styles.scroll}>
      <PageHeader title="CEO view" description="Today, the month and the year against budget, the forecast and the problems to act on."
        right={<Button title="Refresh" small tone="ghost" onPress={load} />} />
      {!!error && <Banner tone="danger" message={error} />}
      {!data && !error && <Text style={styles.empty}>Loading…</Text>}
      {!!data && (
        <>
          <Reveal index={0}>
            <Card>
              <SectionTitle title="Problems to act on"
                description={data.problem_count > 3 ? `The 3 that matter most, of ${data.problem_count}.` : undefined} />
              {!data.problems.length && <Banner tone="success" message="Nothing needs your attention right now." />}
              {data.problems.map((p, i) => (
                <Pressable key={p.key} onPress={() => open(p)} accessibilityRole="button"
                  style={({ hovered }) => ({
                    flexDirection: 'row', gap: 12, padding: 12, borderRadius: 10, marginBottom: 8,
                    borderWidth: 1, borderColor: p.severity >= 2 ? COLORS.danger : COLORS.warning,
                    backgroundColor: hovered ? COLORS.surfaceAlt : COLORS.surface,
                  })}>
                  <Text style={{ fontSize: 20, fontWeight: '800', color: p.severity >= 2 ? COLORS.danger : COLORS.warning, width: 22 }}>{i + 1}</Text>
                  <View style={{ flex: 1 }}>
                    <Text style={{ fontSize: 15, fontWeight: '700', color: COLORS.text }}>{p.title}</Text>
                    <Text style={[styles.mono, { marginTop: 2 }]}>{p.detail}</Text>
                    <Text style={{ fontSize: 13, color: COLORS.primary, marginTop: 4, fontWeight: '600' }}>{PAGE_LABEL[p.page] || 'Open'} ›</Text>
                  </View>
                </Pressable>
              ))}
            </Card>
          </Reveal>

          <Reveal index={1}>
            <Card>
              <SectionTitle title={`Today · ${data.today.date}`} />
              <View style={styles.wrap}>
                <Metric label="Revenue today" value={npr(data.today.revenue)} sub={`${data.today.transactions} sale(s)`} />
                <Metric label="Flights" value={String(data.today.flights)} sub={`${data.today.passengers} passengers`} />
                <Metric label="Revenue per passenger" value={data.today.passengers ? npr(data.today.rpp) : '—'} />
              </View>
            </Card>
          </Reveal>

          <Reveal index={2}>
            <Card>
              <SectionTitle title={`Month to date · ${data.month.month}`}
                description={data.month.budget ? `Budget for the month ${npr(data.month.budget)}; budget so far is that spread over the days.` : 'No budget set for this month (Revenue Planning > Budget).'} />
              <View style={styles.wrap}>
                <Metric label="Revenue" value={npr(data.month.revenue)}
                  sub={data.month.budget_to_date ? `${pct(data.month.pace_achievement)} of ${npr(data.month.budget_to_date)} so far` : `${data.month.flights} flight(s)`}
                  tone={tone(data.month.pace_achievement)} />
                {data.month.gap != null && (
                  <Metric label="Against budget so far" value={`${data.month.gap >= 0 ? '+' : '−'}${npr(Math.abs(data.month.gap))}`}
                    tone={data.month.gap >= 0 ? 'success' : 'danger'} />
                )}
                <Metric label="Revenue per passenger" value={data.month.passengers ? npr(data.month.rpp) : '—'}
                  sub={data.month.target_rpp ? `target ${npr(data.month.target_rpp)}` : ''} tone={tone(data.month.rpp_achievement)} />
                <Metric label="Gross margin" value={npr(data.month.margin)} sub="revenue less cost of goods" />
              </View>
              {!!data.month.budget && (
                <View style={{ marginTop: 10 }}>
                  <Text style={styles.mono}>Month budget used: {pct(data.month.budget ? data.month.revenue / data.month.budget * 100 : null)}</Text>
                  <ProgressBar value={data.month.revenue} max={data.month.budget} />
                </View>
              )}
            </Card>
          </Reveal>

          <Reveal index={3}>
            <Card>
              <SectionTitle title={`Year ${data.year.year}`} description="The forecast is the Revenue Planning forecast: actual so far + the budget of the months to come." />
              <View style={styles.wrap}>
                <Metric label="Revenue year to date" value={npr(data.year.revenue)}
                  sub={data.year.budget_to_date ? `${pct(data.year.achievement)} of ${npr(data.year.budget_to_date)}` : 'no budget yet'}
                  tone={tone(data.year.achievement)} />
                <Metric label="Year-end forecast" value={npr(data.year.forecast)}
                  sub={data.year.budget ? `${pct(data.year.forecast_vs_budget)} of the ${npr(data.year.budget)} budget` : ''}
                  tone={tone(data.year.forecast_vs_budget)} />
                {data.year.forecast_run_rate != null && (
                  <Metric label="At the current run rate" value={npr(data.year.forecast_run_rate)}
                    sub={data.year.run_rate_vs_budget != null ? `${pct(data.year.run_rate_vs_budget)} of budget` : ''}
                    tone={tone(data.year.run_rate_vs_budget)} />
                )}
                {data.year.contribution_forecast != null && (
                  <Metric label="Net contribution forecast" value={npr(data.year.contribution_forecast)} sub="revenue less budgeted costs" />
                )}
              </View>
            </Card>
          </Reveal>

          <Reveal index={4}>
            <Card>
              <SectionTitle title="Last 14 days" description="Revenue per day." />
              <BarChart data={data.last_14_days.map((d) => ({ label: d.date.slice(8), value: d.revenue }))} format={compact} fullFormat={npr} />
              {!!data.top_products.length && (
                <Text style={[styles.mono, { marginTop: 8 }]}>
                  Best sellers: {data.top_products.map((p) => `${p.name} ${npr(p.revenue)}`).join(' · ')}
                </Text>
              )}
            </Card>
          </Reveal>
          <MonthlyReport />
          <Text style={[styles.mono, { textAlign: 'center' }]}>As of {String(data.as_of).replace('T', ' ')} · refreshes every 5 minutes</Text>
        </>
      )}
    </ScrollView>
  );
}


/** 7.24: the monthly management report (PDF), e-mailed to Management and the administrators on the 1st. */
function MonthlyReport() {
  const [info, setInfo] = useState(null);
  const [month, setMonth] = useState('');
  const [message, setMessage] = useState(null);
  const [busy, setBusy] = useState(false);
  const load = useCallback(() => api('/executive/monthly-report').then((d) => { setInfo(d); setMonth((m) => m || d.previous_month); }).catch(() => {}), []);
  useEffect(() => { load(); }, [load]);
  if (!info) return null;
  const valid = /^\d{4}-(0[1-9]|1[0-2])$/.test(month);
  async function send() {
    setBusy(true);
    try {
      const out = await api(`/executive/monthly-report/send?month=${month}`, { method: 'POST' });
      setMessage({ tone: 'success', text: `Report ${out.month} queued to ${out.to.join(', ')}.` });
      load();
    } catch (e) { setMessage({ tone: 'danger', text: e.message }); }
    setBusy(false);
  }
  const last = info.sent[0];
  return (
    <Card>
      <SectionTitle title="Monthly management report"
        description="A PDF of the month: revenue against budget, routes, products, cash, stock, returns and suppliers. Sent by e-mail on the 1st of each month to Management and the administrators." />
      {message && <Notice message={message} />}
      <Text style={[styles.mono, { marginBottom: 6 }]}>
        {info.recipients.length ? `Goes to: ${info.recipients.map((r) => `${r.name} (${r.email})`).join(', ')}` : 'No Management or administrator account has an e-mail address yet (My Account).'}
        {last ? ` · Last sent: ${last.month} on ${String(last.sent_at).slice(0, 10)}` : ''}
      </Text>
      <View style={[styles.row, { gap: 8, alignItems: 'flex-end', flexWrap: 'wrap' }]}>
        <Field label="Month (YYYY-MM)" value={month} onChangeText={(v) => setMonth(v.replace(/[^0-9-]/g, '').slice(0, 7))} style={{ width: 160, marginBottom: 0 }} />
        <Button title="Download PDF" tone="secondary" small disabled={!valid}
          onPress={() => downloadReport(`month=${month}`, FileSystem, Sharing, '/executive/monthly-report.pdf').catch((e) => setMessage({ tone: 'danger', text: e.message }))} />
        <Button title={busy ? 'Sending…' : 'E-mail it now'} tone="ghost" small disabled={!valid || busy || !info.recipients.length} onPress={send} />
      </View>
    </Card>
  );
}
