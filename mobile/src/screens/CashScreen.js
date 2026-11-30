import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Platform, Pressable, ScrollView, View } from 'react-native';
import { Text, TextInput } from '../text';

import * as FileSystem from 'expo-file-system/legacy';
import * as Sharing from 'expo-sharing';

import { api, apiText } from '../api';
import { usePaged } from '../paging';
import { confirm, notify } from '../dialog';
import { COLORS, npr, styles, todayString } from '../theme';
import {
  Banner, Button, CalendarModal, Card, Chip, Field, Notice, PageHeader, Pagination, Pill, RemarkLine,
  SectionTitle, Select,
} from '../ui';

/*
 * The cash sheet of a sector (7.18), laid out like the paper form:
 *
 *   Floating cash balance per crew  — opening and closing, by note
 *   Cash sales collection per crew  — NPR by note + foreign currency lines
 *   Totals per crew                 — collected, commission, net cash
 *   Grand total
 *
 * Inventory hands out the floating cash; each crew member fills their own
 * block. A saved part is closed: only the administrator changes it, with
 * remarks. Once every crew member's phone has synced the sector, the sheet is
 * compared with the sales and any difference is shown at the top for
 * everyone. Inventory (or Management) approves; Finance reads.
 */

const DENOMINATIONS = [1000, 500, 100, 50, 20, 10, 5];
const SECTION_TITLES = {
  float_open: 'Opening balance',
  float_close: 'Closing balance',
  collection: 'Cash sales collection',
};
const STATUS_TONE = { NONE: 'muted', OPEN: 'warning', APPROVED: 'success' };
const STATUS_LABEL = { NONE: 'NOT STARTED', OPEN: 'IN PROGRESS', APPROVED: 'APPROVED' };

const money = (v) => Number(v || 0).toLocaleString('en-NP', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const denoTotal = (values) => DENOMINATIONS.reduce((sum, d) => sum + d * (parseInt(values?.[d] ?? values?.[String(d)], 10) || 0), 0);
const when = (iso) => String(iso || '').replace('T', ' ').slice(0, 16);

export default function CashScreen({ user, online, focusFlightId, onFocused, onAlertsChanged }) {
  const [flightId, setFlightId] = useState(focusFlightId || null);
  const [message, setMessage] = useState(null);

  // Filters
  const [filterDate, setFilterDate] = useState('');
  const [filterFlight, setFilterFlight] = useState('');
  const [filterStatus, setFilterStatus] = useState('');
  const [calendar, setCalendar] = useState(false);

  useEffect(() => {
    if (focusFlightId) {
      setFlightId(focusFlightId);
      onFocused?.();
    }
  }, [focusFlightId, onFocused]);

  const parts = [];
  if (filterDate) parts.push(`date=${filterDate}`);
  if (filterFlight.trim()) parts.push(`flight_number=${encodeURIComponent(filterFlight.trim())}`);
  if (filterStatus) parts.push(`status=${filterStatus}`);
  const pager = usePaged(`/cash/sheets${parts.length ? `?${parts.join('&')}` : ''}`, { enabled: !flightId && online !== false });

  if (flightId) {
    return (
      <CashSheet
        flightId={flightId}
        user={user}
        online={online}
        onBack={() => { setFlightId(null); pager.reload(); }}
        onAlertsChanged={onAlertsChanged}
      />
    );
  }

  const rows = pager.items || [];
  return (
    <ScrollView style={styles.screen} contentContainerStyle={styles.scroll}>
      <PageHeader title="Cash" description={(user.permissions || []).includes('cash_float')
        ? 'Select a flight to enter the floating cash of its crew, or to see its cash sales collection.'
        : 'Floating cash and cash sales collection, sector by sector.'} />
      {message && <Notice message={message} />}
      {online === false && <Banner tone="warning" message="The cash sheets need a connection." />}

      <Card>
        <View style={[styles.row, styles.gap8]}>
          <View style={styles.flex1}>
            <Select label="Date" valueLabel={filterDate} placeholder="Any date" onPress={() => setCalendar(true)} />
          </View>
          <View style={styles.flex1}>
            <Field label="Flight number" value={filterFlight} onChangeText={setFilterFlight} autoCapitalize="characters" placeholder="Any flight" />
          </View>
        </View>
        <View style={[styles.wrap, { marginBottom: 6 }]}>
          {[['', 'All'], ['OPEN', 'In progress'], ['MISMATCH', 'With differences'], ['APPROVED', 'Approved'], ['NONE', 'Not started']].map(([value, label]) => (
            <Chip key={label} label={label} active={filterStatus === value} onPress={() => setFilterStatus(value)} />
          ))}
        </View>
        {(!!filterDate || !!filterFlight || !!filterStatus) && (
          <Button title="Clear filters" tone="ghost" small onPress={() => { setFilterDate(''); setFilterFlight(''); setFilterStatus(''); }} />
        )}

        {rows.map((r) => (
          <Pressable key={r.id} onPress={() => setFlightId(r.id)} style={[styles.listRow, { paddingVertical: 12 }]}>
            <View style={styles.rowBetween}>
              <Text style={{ fontSize: 14, fontWeight: '600', color: COLORS.text, flex: 1 }}>
                {r.flight_number} · {r.origin}→{r.destination} · {r.flight_date}
              </Text>
              {!!r.open_alerts && <Pill label={`${r.open_alerts} difference(s)`} tone="danger" />}
              <View style={{ width: 6 }} />
              <Pill label={STATUS_LABEL[r.sheet_status] || r.sheet_status} tone={STATUS_TONE[r.sheet_status] || 'muted'} />
            </View>
            <Text style={styles.mono}>
              {r.direction} · sales {npr(r.sales_npr)} · {r.collections}/{r.blocks} collection(s) saved
              {r.approved_by ? ` · approved by ${r.approved_by}` : ''}
            </Text>
          </Pressable>
        ))}
        {!!pager.error && <Banner tone="danger" message={pager.error} />}
        {!rows.length && !pager.loading && <Text style={styles.empty}>No sector matches.</Text>}
        <Pagination pager={pager} label="sectors" />
      </Card>

      <CalendarModal
        visible={calendar}
        title="Filter by date"
        value={filterDate || todayString()}
        allowClear
        onSelect={(value) => { setFilterDate(value || ''); setCalendar(false); }}
        onClose={() => setCalendar(false)}
      />
    </ScrollView>
  );
}

/* ------------------------------------------------------------------ */
/* One sector's sheet                                                  */
/* ------------------------------------------------------------------ */
function CashSheet({ flightId, user, online, onBack, onAlertsChanged }) {
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState(null);
  const [approveRemarks, setApproveRemarks] = useState('');
  const [fixRemarks, setFixRemarks] = useState({});

  const load = useCallback(async () => {
    try {
      setData(await api(`/cash/flights/${flightId}`));
      setError(null);
    } catch (e) {
      setError(e.message);
    }
  }, [flightId]);
  useEffect(() => { load(); }, [load]);
  // The collection from sales keeps adding up as phones sync: refresh every
  // 30 seconds. What is being typed into a table is kept (see the editors).
  useEffect(() => {
    if (online === false) return undefined;
    const timer = setInterval(load, 30000);
    return () => clearInterval(timer);
  }, [load, online]);

  const isCrew = ['crew', 'crew_supervisor'].includes(user.role);
  // Rostered crew without a block yet: an empty block to start from. Built
  // once per load so the editors below keep what is typed into them.
  const blocks = useMemo(() => {
    if (!data) return [];
    const approvedSheet = data.status === 'APPROVED';
    const pendingBlocks = (data.pending_crew || []).map((p) => {
      const sold = (data.unblocked_sales || []).find((u) => u.crew_account === p.crew_account);
      const mine = !isCrew || p.crew_account === user.employee_id;
      const can = data.may_fill && (mine || data.may_float) && (!approvedSheet || data.is_admin);
      return {
        ...p, id: `new-${p.crew_account}`, isNew: true,
        float_open: {}, float_close: {}, npr_collect: {}, fcy_collect: [],
        float_open_total: 0, float_close_total: 0, npr_total: 0, fcy_npr_total: 0, differences: [],
        auto: p.auto || { lines: [], total_npr: 0, transactions: 0 },
        total_collected: p.total_collected || 0, commission: p.commission || 0, net_cash: p.net_cash || 0,
        saved: { float_open: false, float_close: false, collection: false },
        editable: { float_open: can && !!data.may_float, float_close: can && !!data.may_float, collection: can },
        system: sold || { currencies: {}, npr_value: 0, transactions: 0 },
        system_suggestion: {
          fcy: Object.entries(sold?.currencies || {}).filter(([c]) => c !== 'NPR').map(([c, v]) => ({ currency: c, amount: v.amount, rate: v.rate })),
          npr_total: sold?.currencies?.NPR?.amount || 0,
        },
      };
    });
    return [...data.blocks, ...pendingBlocks];
  }, [data, isCrew, user.employee_id]);

  async function saveBlock(block, section, denominations, fcy, remarks) {
    setBusy(true);
    try {
      const result = await api(`/cash/flights/${flightId}/blocks`, {
        method: 'PUT',
        body: {
          crew_account: block.crew_account, crew_name: block.crew_name, staff_no: block.staff_no, section,
          denominations, fcy: section === 'collection' ? fcy : [], remarks: remarks || null,
        },
      });
      setData(result);
      setMessage({ tone: 'success', text: `${SECTION_TITLES[section]} of ${block.crew_name} saved.` });
      onAlertsChanged?.();
      setBusy(false);
      return true;
    } catch (e) {
      setMessage({ tone: 'danger', text: e.message });
      setBusy(false);
      return false;
    }
  }

  async function approve() {
    const open = (data.alerts || []).filter((a) => !a.closed_at).length;
    if (open && !approveRemarks.trim()) {
      return notify({ title: 'Remarks required', message: 'The cash does not match the sales. Explain the difference in the remarks to approve.' });
    }
    const sure = await confirm({
      title: 'Approve this cash sheet?',
      message: `${data.flight.flight_number} ${data.flight.origin}-${data.flight.destination} ${data.flight.flight_date}: `
        + `net cash ${npr(data.totals.net_cash)}. After approval only the administrator can change it.`,
      confirmText: 'Approve',
    });
    if (!sure) return;
    setBusy(true);
    try {
      setData(await api(`/cash/flights/${flightId}/approve`, { method: 'POST', body: { remarks: approveRemarks.trim() || null } }));
      setApproveRemarks('');
      setMessage({ tone: 'success', text: 'Cash sheet approved.' });
    } catch (e) {
      setMessage({ tone: 'danger', text: e.message });
    }
    setBusy(false);
  }

  async function fixAlert(alert) {
    const remarks = (fixRemarks[alert.id] || '').trim();
    if (remarks.length < 2) {
      return notify({ title: 'Remarks required', message: 'Say why this difference is being cleared. The notice stays in the history.' });
    }
    setBusy(true);
    try {
      await api(`/cash/alerts/${alert.id}/fix`, { method: 'POST', body: { remarks } });
      setFixRemarks((r) => ({ ...r, [alert.id]: '' }));
      await load();
      onAlertsChanged?.();
      setMessage({ tone: 'success', text: 'Notice cleared. It is kept in the history below.' });
    } catch (e) {
      setMessage({ tone: 'danger', text: e.message });
    }
    setBusy(false);
  }

  async function print() {
    try {
      if (Platform.OS === 'web') {
        // Opened first, so the browser does not treat it as an unrequested pop-up.
        const win = window.open('', '_blank');
        const html = await apiText(`/cash/flights/${flightId}/print`);
        if (!win) throw new Error('The browser blocked the print window. Allow pop-ups for this site and try again.');
        win.document.open();
        win.document.write(html);
        win.document.close();
        win.focus();   // the sheet opens its own print dialog when it has loaded
      } else {
        const html = await apiText(`/cash/flights/${flightId}/print`);
        const uri = `${FileSystem.cacheDirectory}cash-sheet-${flightId}-${Date.now()}.html`;
        await FileSystem.writeAsStringAsync(uri, html);
        if (await Sharing.isAvailableAsync()) await Sharing.shareAsync(uri, { mimeType: 'text/html' });
      }
    } catch (e) {
      setMessage({ tone: 'danger', text: e.message });
    }
  }

  if (!data) {
    return (
      <ScrollView style={styles.screen} contentContainerStyle={styles.scroll}>
        <PageHeader title="Cash sheet" right={<Button title="Back" tone="ghost" small onPress={onBack} />} />
        {error ? <Banner tone="danger" message={error} /> : <Text style={styles.empty}>Loading…</Text>}
      </ScrollView>
    );
  }

  const f = data.flight;
  const approved = data.status === 'APPROVED';
  const openAlerts = (data.alerts || []).filter((a) => !a.closed_at);

  return (
    <ScrollView style={styles.screen} contentContainerStyle={styles.scroll}>
      <PageHeader
        title={`Cash · ${f.flight_number} ${f.origin}-${f.destination}`}
        description={`${f.flight_date} · ${f.direction}${data.sn ? ` · S.N. ${data.sn}` : ''}`}
        right={(
          <View style={[styles.row, styles.gap8]}>
            <Button title="Print" tone="secondary" small onPress={print} disabled={!data.sheet_id} />
            <Button title="Back" tone="ghost" small onPress={onBack} />
          </View>
        )}
      />
      {message && <Notice message={message} />}

      <Card>
        <View style={styles.wrap}>
          <Pill label={STATUS_LABEL[data.status] || data.status} tone={STATUS_TONE[data.status] || 'muted'} />
          <Pill label={`Commission ${(data.commission_rate * 100).toFixed(0)}%`} tone="muted" />
          {data.all_uploaded
            ? <Pill label="All phones synced" tone="success" />
            : <Pill label={`Waiting for ${data.waiting_for.length} phone(s)`} tone="info" />}
        </View>
        {!data.all_uploaded && (
          <Text style={[styles.mono, { marginTop: 6 }]}>
            The sheet is compared with the sales once every crew member on the sector has synced
            {data.waiting_for.length ? ` (still: ${data.waiting_for.join(', ')})` : ''}.
          </Text>
        )}
        {approved && (
          <Text style={[styles.mono, { marginTop: 6 }]}>
            Approved by {data.approved_by} · {when(data.approved_at)}. Only the administrator can change it now.
          </Text>
        )}
        {!!data.approval_remarks && <RemarkLine label="Approval remarks" text={data.approval_remarks} />}
        {!data.may_fill && <Text style={[styles.mono, { marginTop: 6 }]}>Read only.</Text>}
      </Card>

      {openAlerts.map((alert) => (
        <Card key={alert.id} style={{ borderColor: COLORS.danger, borderWidth: 1 }}>
          <Banner tone="danger" message={alert.message} />
          {data.is_admin && (
            <View style={{ marginTop: 6 }}>
              <Field label="Remarks to clear this notice" value={fixRemarks[alert.id] || ''}
                onChangeText={(v) => setFixRemarks((r) => ({ ...r, [alert.id]: v }))} placeholder="What was wrong?" />
              <Button title="Fix" tone="secondary" small onPress={() => fixAlert(alert)} disabled={busy} style={{ alignSelf: 'flex-start' }} />
            </View>
          )}
        </Card>
      ))}

      {/* Same order as the paper form: floating cash of every crew side by
          side, then each crew's cash sales collection, then the grand total. */}
      {data.sees_float && (
      <Card>
        <Text style={paper.heading}>FLOATING CASH BALANCE (NPR)</Text>
        <Text style={[styles.mono, { marginBottom: 8 }]}>
          Entered by Inventory (or the administrator): the opening balance before the flight and the closing
          balance after it, each saved on its own. It can be changed until it is saved; after that only the
          administrator can correct it, with remarks.
        </Text>
        <View style={paper.wrapRow}>
          {blocks.map((block, index) => (
            <View key={block.id} style={paper.crewFloat}>
              <Text style={paper.crewTitle}>Crew {index + 1}</Text>
              <View style={paper.wrapRow}>
                <DenoSection block={block} section="float_open" values={block.float_open} busy={busy} isAdmin={data.is_admin} onSave={saveBlock} />
                <DenoSection block={block} section="float_close" values={block.float_close} busy={busy} isAdmin={data.is_admin} onSave={saveBlock} />
              </View>
              <Text style={paper.name}>Name/Staff No. {block.crew_name} ({block.staff_no || block.crew_account})</Text>
            </View>
          ))}
        </View>
        {!blocks.length && <Text style={styles.empty}>No crew is assigned to this sector yet. Assign the crew on the Inventory page first, then enter their floating cash here.</Text>}
      </Card>
      )}

      <Card>
        <Text style={paper.heading}>CASH SALES COLLECTION</Text>
        {blocks.map((block, index) => (
          <View key={block.id} style={[paper.crewCollect, index ? paper.divider : null]}>
            <Text style={paper.crewTitle}>Crew {index + 1}</Text>
            <CollectionSection block={block} busy={busy} isAdmin={data.is_admin} allUploaded={data.all_uploaded} onSave={saveBlock} />
            <Text style={paper.name}>Name/Staff No. {block.crew_name} ({block.staff_no || block.crew_account})</Text>
            {!!block.system?.transactions && (
              <Text style={styles.mono}>Phones recorded {block.system.transactions} sale(s) worth {npr(block.system.npr_value)} under this login.</Text>
            )}
            {(block.differences || []).map((d) => (
              <Banner key={d.currency} tone="danger"
                message={`${d.currency}: entered ${money(d.entered)}, phones recorded ${money(d.system)} (difference ${d.difference > 0 ? '+' : ''}${money(d.difference)}).`} />
            ))}
            {!!block.remarks && <RemarkLine label="Remarks" text={block.remarks} style={{ marginTop: 6 }} />}
          </View>
        ))}
      </Card>

      <CashReconcile blocks={blocks} totals={data.totals?.reconcile} seesFloat={data.sees_float} />

      <Card>
        <Text style={paper.heading}>Grand Total ({blocks.map((_, i) => `Crew ${i + 1}`).join(' + ') || 'all crew'})</Text>
        <TotalRow label="Total Cash Collected (NPR)" value={data.totals.collected} strong />
        <TotalRow label={`Crew Commission (${(data.commission_rate * 100).toFixed(0)}%)`} value={data.totals.commission} />
        <TotalRow label="Net Cash" value={data.totals.net_cash} strong />
        <Text style={[styles.mono, { marginTop: 6 }]}>
          {data.sees_float ? `Floating cash: opening ${money(data.totals.float_open)} · closing ${money(data.totals.float_close)} · ` : ''}Sales recorded by the phones {money(data.totals.system_npr_value)}
        </Text>
      </Card>

      {data.may_approve && (
        <Card>
          <SectionTitle title="Approve" description="Every crew block needs a saved collection. With a difference open, remarks are required." />
          <Field label={openAlerts.length ? 'Remarks (required)' : 'Remarks (optional)'} value={approveRemarks}
            onChangeText={setApproveRemarks} multiline />
          <Button title={busy ? 'Approving…' : 'Approve cash sheet'} onPress={approve} disabled={busy || !data.sheet_id} />
        </Card>
      )}

      {!!data.events?.length && (
        <Card>
          <SectionTitle title="History" description="Every save, correction, difference and approval, newest first." />
          {data.events.map((ev) => (
            <View key={ev.id} style={{ marginBottom: 6 }}>
              <Text style={styles.mono}>
                {when(ev.at)} · {ev.action.toLowerCase()} by {ev.by}{ev.crew_account ? ` · ${ev.crew_account}` : ''}
                {(() => { try { const d = JSON.parse(ev.detail || '{}'); return d.section ? ` · ${SECTION_TITLES[d.section] || d.section}` : ''; } catch (e) { return ''; } })()}
              </Text>
              {!!ev.remarks && <RemarkLine text={ev.remarks} style={{ marginTop: 2 }} />}
            </View>
          ))}
          {(data.alerts || []).filter((a) => a.closed_at).map((a) => (
            <Text key={`a${a.id}`} style={styles.mono}>
              {when(a.closed_at)} · {a.close_reason === 'FIXED' ? `cleared by ${a.closed_by}` : 'matched'}: {a.message}
              {a.close_remarks ? ` (${a.close_remarks})` : ''}
            </Text>
          ))}
        </Card>
      )}
    </ScrollView>
  );
}

function TotalRow({ label, value, strong }) {
  return (
    <View style={[styles.rowBetween, { paddingVertical: 4 }]}>
      <Text style={{ fontSize: 14, color: COLORS.text, fontWeight: strong ? '700' : '400' }}>{label}</Text>
      <Text style={{ fontSize: 14, color: COLORS.text, fontWeight: strong ? '700' : '500' }}>{money(value)}</Text>
    </View>
  );
}

function SavedLine({ by, at }) {
  if (!at) return null;
  return <Text style={styles.mono}>Saved by {by} · {when(at)}</Text>;
}

/* Paper-form tables: bordered cells, the same columns as the printed sheet. */
const paper = {
  heading: { fontSize: 16, fontWeight: '800', color: COLORS.text, marginBottom: 4, letterSpacing: 0.3 },
  crewTitle: { fontSize: 14, fontWeight: '700', color: COLORS.text, marginBottom: 4 },
  name: { fontSize: 13, color: COLORS.text, marginTop: 4 },
  wrapRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 12, alignItems: 'flex-start' },
  crewFloat: { flexGrow: 1, flexShrink: 1, flexBasis: 420, minWidth: 0, marginBottom: 10 },
  crewCollect: { marginBottom: 10, paddingTop: 6 },
  divider: { borderTopWidth: 1, borderTopColor: COLORS.border, marginTop: 6 },
  table: { borderWidth: 1, borderColor: '#555', alignSelf: 'stretch' },
  tr: { flexDirection: 'row', borderBottomWidth: 1, borderBottomColor: '#999', minHeight: 30, alignItems: 'stretch' },
  th: { fontSize: 12, fontWeight: '700', color: COLORS.text, paddingHorizontal: 4, paddingVertical: 5 },
  td: { fontSize: 13, color: COLORS.text, paddingHorizontal: 4, paddingVertical: 5 },
  cell: { borderRightWidth: 1, borderRightColor: '#999', justifyContent: 'center' },
  head: { backgroundColor: '#EEF1F5' },
  input: { borderWidth: 1, borderColor: COLORS.border, borderRadius: 4, paddingVertical: 3, paddingHorizontal: 4, fontSize: 13, margin: 2, color: COLORS.text, backgroundColor: '#FFFFFF' },
};

function Cell({ flex = 1, last, children, align = 'left' }) {
  return (
    <View style={[paper.cell, { flex, alignItems: align === 'right' ? 'flex-end' : align === 'center' ? 'center' : 'flex-start' }, last ? { borderRightWidth: 0 } : null]}>
      {children}
    </View>
  );
}

function DenoGrid({ values, onChange, editable, label = 'Deno' }) {
  return (
    <View style={paper.table}>
      <View style={[paper.tr, paper.head]}>
        <Cell><Text style={paper.th}>{label}</Text></Cell>
        <Cell align="center"><Text style={paper.th}>Qty</Text></Cell>
        <Cell flex={1.4} last align="right"><Text style={paper.th}>Amount</Text></Cell>
      </View>
      {DENOMINATIONS.map((d) => {
        const qty = values[d] ?? values[String(d)] ?? '';
        return (
          <View key={d} style={paper.tr}>
            <Cell><Text style={paper.td}>{d}</Text></Cell>
            <Cell align="center">
              {editable ? (
                <TextInput
                  value={String(qty)}
                  onChangeText={(v) => onChange({ ...values, [d]: v.replace(/[^0-9]/g, '').slice(0, 6) })}
                  keyboardType="number-pad"
                  accessibilityLabel={`Number of ${d} notes`}
                  style={[paper.input, { alignSelf: 'stretch', textAlign: 'center' }]}
                />
              ) : (
                <Text style={paper.td}>{qty || ''}</Text>
              )}
            </Cell>
            <Cell flex={1.4} last align="right">
              <Text style={paper.td}>{qty ? money(d * (parseInt(qty, 10) || 0)) : ''}</Text>
            </Cell>
          </View>
        );
      })}
      <View style={[paper.tr, { borderBottomWidth: 0 }]}>
        <Cell flex={2}><Text style={[paper.td, { fontWeight: '700', alignSelf: 'flex-end' }]}>Total</Text></Cell>
        <Cell flex={1.4} last align="right"><Text style={[paper.td, { fontWeight: '700' }]}>{money(denoTotal(values))}</Text></Cell>
      </View>
    </View>
  );
}

const asCounts = (values) => {
  const out = {};
  DENOMINATIONS.forEach((d) => {
    const n = parseInt(values?.[d] ?? values?.[String(d)], 10);
    if (n > 0) out[String(d)] = n;
  });
  return out;
};

/** A part is entered once. After saving it is closed; only the
 *  administrator can correct it, with remarks. */
function useSectionEdit(block, section, isAdmin) {
  const saved = !!block.saved?.[section];
  const editable = !!block.editable?.[section];
  const [editing, setEditing] = useState(!saved && editable);
  const [remarks, setRemarks] = useState('');
  useEffect(() => { setEditing(!saved && editable); setRemarks(''); }, [saved, editable, block.id]);
  return { saved, editable, editing, setEditing, remarks, setRemarks, correcting: saved && isAdmin };
}

function SectionFooter({ edit, busy, onSave, onCancel, saveTitle = 'Save' }) {
  if (edit.editing) {
    return (
      <View style={{ marginTop: 6 }}>
        {edit.correcting && <Field label="Remarks (mandatory)" value={edit.remarks} onChangeText={edit.setRemarks} multiline />}
        <View style={[styles.row, styles.gap8]}>
          {edit.saved && <Button title="Cancel" tone="ghost" small onPress={onCancel} />}
          <Button title={busy ? 'Saving…' : saveTitle} small onPress={onSave} disabled={busy} />
        </View>
      </View>
    );
  }
  if (edit.saved && edit.correcting && edit.editable) {
    return <Button title="Correct (admin)" tone="ghost" small onPress={() => edit.setEditing(true)} style={{ alignSelf: 'flex-start', marginTop: 4 }} />;
  }
  return null;
}

function DenoSection({ block, section, values, busy, isAdmin, onSave }) {
  const edit = useSectionEdit(block, section, isAdmin);
  const [draft, setDraft] = useState(values || {});
  const valuesKey = JSON.stringify(values || {});
  useEffect(() => { setDraft(values || {}); }, [valuesKey]); // eslint-disable-line react-hooks/exhaustive-deps
  const title = section === 'float_open' ? 'Opening Balance' : 'Closing Balance';

  async function save() {
    if (edit.correcting && !edit.remarks.trim()) {
      return notify({ title: 'Remarks required', message: 'Say why the saved figures are being changed.' });
    }
    const sure = await confirm({
      title: `Save the ${title.toLowerCase()}?`,
      message: `${block.crew_name}: ${npr(denoTotal(draft))}.${edit.correcting ? '' : ' Once saved it cannot be changed.'}`,
      confirmText: 'Save',
    });
    if (!sure) return;
    if (await onSave(block, section, asCounts(draft), [], edit.remarks.trim())) edit.setEditing(false);
  }

  return (
    <View style={{ flexGrow: 1, flexShrink: 1, flexBasis: 200, minWidth: 180 }}>
      <View style={[styles.rowBetween, { marginBottom: 2 }]}>
        <Text style={{ fontSize: 13, fontWeight: '700', color: COLORS.text }}>{title}</Text>
        {edit.saved ? <Pill label="SAVED" tone="success" /> : null}
      </View>
      <DenoGrid values={draft} onChange={setDraft} editable={edit.editing} />
      <SavedLine by={block[`${section}_by`]} at={block[`${section}_at`]} />
      <SectionFooter edit={edit} busy={busy} onSave={save} saveTitle={`Save ${title.toLowerCase()}`}
        onCancel={() => { setDraft(values || {}); edit.setEditing(false); }} />
    </View>
  );
}

const fcyNprOf = (x) => (Number(x.amount) || 0) * (Number(x.rate) || 0);
const BLANK_LINE = { currency: '', deno: '', qty: '', amount: '', rate: '' };

function CollectionSection({ block, busy, isAdmin, allUploaded, onSave }) {
  const edit = useSectionEdit(block, 'collection', isAdmin);
  const suggestion = block.system_suggestion || { fcy: [], npr_total: 0 };
  const initialFcy = () => {
    const lines = (block.saved?.collection ? block.fcy_collect : []).map((x) => ({
      currency: x.currency, deno: x.deno ? String(x.deno) : '', qty: x.qty ? String(x.qty) : '',
      amount: String(x.amount ?? ''), rate: String(x.rate ?? ''),
    }));
    if (block.saved?.collection) return lines;
    // Not counted yet: start from the foreign currency the sales were paid in
    // (e.g. AUD 4 at 106), so the money is counted in the currency it was
    // taken in and not as NPR. The crew corrects a line if the count differs.
    const sold = (suggestion.fcy || []).map((x) => ({
      currency: x.currency, deno: '', qty: '', amount: String(x.amount ?? ''), rate: String(x.rate ?? ''),
    }));
    // Room to write in, as on the paper form.
    return [...sold, { ...BLANK_LINE }];
  };
  const [notes, setNotes] = useState(block.npr_collect || {});
  const [fcy, setFcy] = useState(initialFcy);
  const savedKey = `${block.id}|${!!block.saved?.collection}|${JSON.stringify(block.npr_collect || {})}|${JSON.stringify(block.fcy_collect || [])}`;
  useEffect(() => { setNotes(block.npr_collect || {}); setFcy(initialFcy()); }, [savedKey]); // eslint-disable-line react-hooks/exhaustive-deps

  const used = fcy.filter((x) => x.currency || x.amount || x.qty);
  const fcyNpr = used.reduce((s, x) => s + fcyNprOf(x), 0);
  const nprTotal = denoTotal(notes);
  const collected = nprTotal + fcyNpr;
  const commission = Number(block.commission || 0);
  const changedFromSystem = !block.saved?.collection && allUploaded
    && (Math.abs(nprTotal - (suggestion.npr_total || 0)) > 0.5
      || suggestion.fcy.some((s) => {
        const line = used.find((x) => x.currency === s.currency);
        return !line || Math.abs((Number(line.amount) || 0) - s.amount) > 0.5;
      }));

  function setLine(i, key, value) {
    setFcy((lines) => lines.map((l, j) => {
      if (j !== i) return l;
      const next = { ...l, [key]: key === 'currency' ? value.toUpperCase().replace(/[^A-Z]/g, '').slice(0, 3) : value.replace(/[^0-9.]/g, '') };
      // Deno × Qty fills the amount, as on the paper form.
      if ((key === 'deno' || key === 'qty') && Number(next.deno) > 0 && Number(next.qty) > 0) {
        next.amount = String(Math.round(Number(next.deno) * Number(next.qty) * 100) / 100);
      }
      return next;
    }));
  }

  async function save() {
    const bad = used.find((x) => x.currency.length !== 3 || x.currency === 'NPR' || !(Number(x.rate) > 0) || !(Number(x.amount) > 0));
    if (bad) return notify({ title: 'Check the currency lines', message: 'Each line needs a 3-letter foreign currency, an amount and an exchange rate above 0.' });
    const needRemarks = edit.correcting || changedFromSystem;
    if (needRemarks && !edit.remarks.trim()) {
      return notify({ title: 'Remarks required', message: edit.correcting
        ? 'Say why the saved collection is being changed.'
        : 'The figures differ from what the phones recorded. Explain the difference in the remarks.' });
    }
    const sure = await confirm({
      title: 'Save the cash sales collection?',
      message: `${block.crew_name}: NPR ${money(nprTotal)} + FCY ${money(fcyNpr)} = ${npr(collected)}.`
        + (edit.correcting ? '' : ' Once saved it cannot be changed.'),
      confirmText: 'Save',
    });
    if (!sure) return;
    const lines = used.map((x) => ({
      currency: x.currency, amount: Number(x.amount), rate: Number(x.rate),
      deno: Number(x.deno) > 0 ? Number(x.deno) : null, qty: Number(x.qty) > 0 ? parseInt(x.qty, 10) : null,
    }));
    if (await onSave(block, 'collection', asCounts(notes), lines, edit.remarks.trim())) edit.setEditing(false);
  }

  const shownLines = edit.editing ? fcy : used;
  const input = (i, key, extra) => (
    <TextInput value={fcy[i][key]} onChangeText={(v) => setLine(i, key, v)}
      keyboardType={key === 'currency' ? 'default' : 'decimal-pad'} autoCapitalize={key === 'currency' ? 'characters' : 'none'}
      accessibilityLabel={key} style={[paper.input, { alignSelf: 'stretch' }, extra]} />
  );

  return (
    <View>
      {edit.saved ? <Pill label="SAVED" tone="success" /> : null}
      <AutoCollection auto={block.auto} />
      <Text style={{ fontSize: 13, fontWeight: '700', color: COLORS.text, marginTop: 10, marginBottom: 2 }}>
        Cash counted {edit.saved ? '' : '(enter the notes and foreign currency actually handed in, then save)'}
      </Text>
      <View style={paper.wrapRow}>
        <View style={{ flexGrow: 1, flexShrink: 1, flexBasis: 220, minWidth: 180, maxWidth: 360 }}>
          <Text style={{ fontSize: 13, fontWeight: '700', color: COLORS.text, marginBottom: 2 }}>Currency: NPR</Text>
          <DenoGrid values={notes} onChange={setNotes} editable={edit.editing} />
        </View>

        <View style={{ flexGrow: 2, flexShrink: 1, flexBasis: 420, minWidth: 0 }}>
          <Text style={{ fontSize: 13, fontWeight: '700', color: COLORS.text, marginBottom: 2 }}>Currency (FCY)</Text>
          {/* Six columns: on a phone the table scrolls sideways instead of squeezing. */}
          <ScrollView horizontal showsHorizontalScrollIndicator contentContainerStyle={{ flexGrow: 1 }}>
          <View style={[paper.table, { flexGrow: 1, minWidth: 460 }]}>
            <View style={[paper.tr, paper.head]}>
              <Cell><Text style={paper.th}>Currency</Text></Cell>
              <Cell><Text style={paper.th}>Deno</Text></Cell>
              <Cell flex={0.8}><Text style={paper.th}>Qty</Text></Cell>
              <Cell flex={1.1} align="right"><Text style={paper.th}>Amount</Text></Cell>
              <Cell flex={1.1} align="right"><Text style={paper.th}>Exchange Rate</Text></Cell>
              <Cell flex={1.3} last={!edit.editing} align="right"><Text style={paper.th}>NPR Currency</Text></Cell>
              {edit.editing && <Cell flex={0.35} last><Text style={paper.th}> </Text></Cell>}
            </View>
            {shownLines.map((line, i) => (
              <View key={i} style={paper.tr}>
                {edit.editing ? (
                  <>
                    <Cell>{input(i, 'currency')}</Cell>
                    <Cell>{input(i, 'deno')}</Cell>
                    <Cell flex={0.8}>{input(i, 'qty')}</Cell>
                    <Cell flex={1.1}>{input(i, 'amount', { textAlign: 'right' })}</Cell>
                    <Cell flex={1.1}>{input(i, 'rate', { textAlign: 'right' })}</Cell>
                  </>
                ) : (
                  <>
                    <Cell><Text style={paper.td}>{line.currency}</Text></Cell>
                    <Cell><Text style={paper.td}>{line.deno}</Text></Cell>
                    <Cell flex={0.8}><Text style={paper.td}>{line.qty}</Text></Cell>
                    <Cell flex={1.1} align="right"><Text style={paper.td}>{money(line.amount)}</Text></Cell>
                    <Cell flex={1.1} align="right"><Text style={paper.td}>{line.rate}</Text></Cell>
                  </>
                )}
                <Cell flex={1.3} last={!edit.editing} align="right"><Text style={paper.td}>{(line.amount || line.rate) ? money(fcyNprOf(line)) : ''}</Text></Cell>
                {edit.editing && (
                  <Cell flex={0.35} last align="center">
                    <Pressable onPress={() => setFcy((lines) => lines.filter((_, j) => j !== i))} accessibilityLabel="Remove line" hitSlop={6}>
                      <Text style={{ color: COLORS.danger, fontSize: 16 }}>×</Text>
                    </Pressable>
                  </Cell>
                )}
              </View>
            ))}
            {!shownLines.length && (
              <View style={paper.tr}><Cell last><Text style={[paper.td, { color: COLORS.muted }]}>No foreign currency</Text></Cell></View>
            )}
            <View style={[paper.tr, { borderBottomWidth: 0 }]}>
              <Cell flex={5}><Text style={[paper.td, { fontWeight: '700', alignSelf: 'flex-end' }]}>Total</Text></Cell>
              <Cell flex={1.3 + (edit.editing ? 0.35 : 0)} last align="right"><Text style={[paper.td, { fontWeight: '700' }]}>{money(fcyNpr)}</Text></Cell>
            </View>
          </View>
          </ScrollView>
          {edit.editing && (
            <Button title="+ Add currency line" tone="ghost" small style={{ alignSelf: 'flex-start' }}
              onPress={() => setFcy((lines) => [...lines, { ...BLANK_LINE }])} />
          )}

          <View style={{ marginTop: 8, alignSelf: 'flex-end', minWidth: 260 }}>
            {(() => {
              // Counted once saved (or while being counted); until then, what the sales say.
              const counting = edit.saved || collected > 0;
              const total = counting ? collected : Number(block.auto?.total_npr || 0);
              return (
                <>
                  <TotalRow label={`Total Cash Collected (NPR)${counting ? '' : ' — from sales'}`} value={total} strong />
                  <TotalRow label="Crew Commission (10%)" value={commission} />
                  <TotalRow label="Net Cash" value={total - commission} strong />
                  {counting && Math.abs(collected - Number(block.auto?.total_npr || 0)) > 0.5 && (
                    <Text style={[styles.mono, { color: COLORS.warning, textAlign: 'right' }]}>
                      Sales recorded {money(block.auto?.total_npr)} · counted {money(collected)}
                    </Text>
                  )}
                </>
              );
            })()}
          </View>
        </View>
      </View>
      <SavedLine by={block.collection_by} at={block.collection_at} />
      {edit.editing && changedFromSystem && !edit.correcting && (
        <Field label="Remarks (mandatory: the cash differs from the sales)" value={edit.remarks} onChangeText={edit.setRemarks} multiline />
      )}
      <SectionFooter edit={edit} busy={busy} onSave={save} saveTitle="Save cash sales collection"
        onCancel={() => { setNotes(block.npr_collect || {}); setFcy(initialFcy()); edit.setEditing(false); }} />
    </View>
  );
}

/** What the crew login took, by currency, straight from its sales (7.18). */
function AutoCollection({ auto }) {
  const lines = auto?.lines || [];
  return (
    <View style={{ marginTop: 4 }}>
      <Text style={{ fontSize: 13, fontWeight: '700', color: COLORS.text, marginBottom: 2 }}>
        Recorded from sales (automatic)
      </Text>
      <ScrollView horizontal showsHorizontalScrollIndicator contentContainerStyle={{ flexGrow: 1 }}>
      <View style={[paper.table, { flexGrow: 1, maxWidth: 560, minWidth: 380 }]}>
        <View style={[paper.tr, paper.head]}>
          <Cell><Text style={paper.th}>Currency</Text></Cell>
          <Cell flex={1.2} align="right"><Text style={paper.th}>Amount</Text></Cell>
          <Cell flex={1.1} align="right"><Text style={paper.th}>Exchange Rate</Text></Cell>
          <Cell flex={1.3} align="right"><Text style={paper.th}>NPR Value</Text></Cell>
          <Cell flex={0.8} last align="right"><Text style={paper.th}>Sales</Text></Cell>
        </View>
        {lines.map((l) => (
          <View key={`${l.currency}-${l.rate}`} style={paper.tr}>
            <Cell><Text style={paper.td}>{l.currency}</Text></Cell>
            <Cell flex={1.2} align="right"><Text style={paper.td}>{money(l.amount)}</Text></Cell>
            <Cell flex={1.1} align="right"><Text style={paper.td}>{l.currency === 'NPR' ? '' : l.rate}</Text></Cell>
            <Cell flex={1.3} align="right"><Text style={paper.td}>{money(l.npr)}</Text></Cell>
            <Cell flex={0.8} last align="right"><Text style={paper.td}>{l.transactions}</Text></Cell>
          </View>
        ))}
        {!lines.length && (
          <View style={paper.tr}><Cell last><Text style={[paper.td, { color: COLORS.muted }]}>No sale synced yet</Text></Cell></View>
        )}
        <View style={[paper.tr, { borderBottomWidth: 0 }]}>
          <Cell flex={3.3}><Text style={[paper.td, { fontWeight: '700', alignSelf: 'flex-end' }]}>Total</Text></Cell>
          <Cell flex={2.1} last align="right"><Text style={[paper.td, { fontWeight: '700' }]}>{money(auto?.total_npr)}</Text></Cell>
        </View>
      </View>
      </ScrollView>
      <Text style={styles.mono}>Adds up by itself as each sale syncs from the phone.</Text>
    </View>
  );
}


/* ------------------------------------------------------------------ */
/* 7.19: cash reconcile                                                */
/* ------------------------------------------------------------------ */
// (1) opening - closing floating cash: the float that went out as change.
// (2) the sales, every currency converted to NPR at the finance rate.
// (3) = (1) + (2) must equal the cash sales collection (in NPR).
const FLAG = {
  match: { color: '#0A7D3B', bg: 'rgba(10,125,59,0.10)', label: 'Matches', icon: '\u2714' },
  mismatch: { color: '#B00020', bg: 'rgba(176,0,32,0.10)', label: 'Does not match', icon: '\u2716' },
  pending: { color: '#8A6D00', bg: 'rgba(224,164,34,0.14)', label: 'Waiting', icon: '\u25CF' },
};

function Flag({ status, small }) {
  const f = FLAG[status] || FLAG.pending;
  return (
    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, alignSelf: 'flex-start', paddingHorizontal: small ? 8 : 10, paddingVertical: small ? 3 : 5, borderRadius: 999, backgroundColor: f.bg }}>
      <Text style={{ color: f.color, fontWeight: '800', fontSize: small ? 12 : 13 }}>{f.icon}</Text>
      <Text style={{ color: f.color, fontWeight: '800', fontSize: small ? 12 : 13 }}>{f.label}</Text>
    </View>
  );
}

function CashReconcile({ blocks, totals, seesFloat }) {
  const show = (v) => (v == null ? '\u2014' : money(v));
  return (
    <Card>
      <View style={[styles.rowBetween, { flexWrap: 'wrap', gap: 8 }]}>
        <Text style={paper.heading}>CASH RECONCILE</Text>
        {totals && <Flag status={totals.status} />}
      </View>
      <Text style={[styles.mono, { marginBottom: 8 }]}>
        (1) Opening balance − closing balance of the floating cash  +  (2) sales in any currency, converted to NPR at the finance exchange rate  =  (3), which must equal the Cash Sales Collection in NPR.
        {seesFloat ? '' : ' The floating cash is shown to Inventory and Management only.'}
      </Text>
      <ScrollView horizontal showsHorizontalScrollIndicator contentContainerStyle={{ flexGrow: 1 }}>
        <View style={[paper.table, { flexGrow: 1, minWidth: 760 }]}>
          <View style={[paper.tr, paper.head]}>
            <Cell flex={1.4}><Text style={paper.th}>Crew</Text></Cell>
            <Cell flex={1.2} align="right"><Text style={paper.th}>(1) Opening − Closing</Text></Cell>
            <Cell flex={1.3} align="right"><Text style={paper.th}>(2) Sales in NPR</Text></Cell>
            <Cell flex={1.2} align="right"><Text style={paper.th}>(3) = (1) + (2)</Text></Cell>
            <Cell flex={1.3} align="right"><Text style={paper.th}>Cash Sales Collection</Text></Cell>
            <Cell flex={1.4} last><Text style={paper.th}>Result</Text></Cell>
          </View>
          {blocks.map((b, i) => {
            const r = b.reconcile || {};
            return (
              <View key={b.id} style={[paper.tr, { backgroundColor: r.status === 'match' ? 'rgba(10,125,59,0.04)' : r.status === 'mismatch' ? 'rgba(176,0,32,0.05)' : undefined }]}>
                <Cell flex={1.4}><Text style={[paper.td, { fontWeight: '700' }]}>Crew {i + 1}</Text><Text style={[paper.td, { paddingTop: 0, color: COLORS.muted, fontSize: 12 }]} numberOfLines={1}>{b.crew_name}</Text></Cell>
                <Cell flex={1.2} align="right">
                  <Text style={paper.td}>{show(r.float_difference)}</Text>
                  {r.opening != null && <Text style={[paper.td, { paddingTop: 0, fontSize: 11, color: COLORS.muted }]}>{money(r.opening)} − {money(r.closing)}</Text>}
                </Cell>
                <Cell flex={1.3} align="right"><Text style={paper.td}>{show(r.sales_npr)}</Text></Cell>
                <Cell flex={1.2} align="right"><Text style={[paper.td, { fontWeight: '700' }]}>{show(r.expected)}</Text></Cell>
                <Cell flex={1.3} align="right">
                  <Text style={[paper.td, { fontWeight: '700' }]}>{show(r.collected)}</Text>
                  {!b.saved?.collection && <Text style={[paper.td, { paddingTop: 0, fontSize: 11, color: COLORS.muted }]}>from sales, not counted yet</Text>}
                </Cell>
                <Cell flex={1.4} last>
                  <View style={{ padding: 4 }}><Flag status={r.status} small /></View>
                  {r.status === 'mismatch' && r.difference != null && (
                    <Text style={[paper.td, { paddingTop: 0, color: FLAG.mismatch.color, fontSize: 12 }]}>
                      {r.difference > 0 ? '+' : '−'}{money(Math.abs(r.difference))} {r.difference > 0 ? 'over' : 'short'}
                    </Text>
                  )}
                  {r.status === 'pending' && <Text style={[paper.td, { paddingTop: 0, color: COLORS.muted, fontSize: 11 }]}>{r.reason}</Text>}
                </Cell>
              </View>
            );
          })}
          {!blocks.length && <View style={paper.tr}><Cell last><Text style={[paper.td, { color: COLORS.muted }]}>No crew entered yet.</Text></Cell></View>}
          {!!totals && (
            <View style={[paper.tr, { borderBottomWidth: 0, backgroundColor: '#EEF1F5' }]}>
              <Cell flex={1.4}><Text style={[paper.td, { fontWeight: '800' }]}>Total</Text></Cell>
              <Cell flex={1.2} align="right"><Text style={[paper.td, { fontWeight: '800' }]}>{show(totals.float_difference)}</Text></Cell>
              <Cell flex={1.3} align="right"><Text style={[paper.td, { fontWeight: '800' }]}>{show(totals.sales_npr)}</Text></Cell>
              <Cell flex={1.2} align="right"><Text style={[paper.td, { fontWeight: '800' }]}>{show(totals.expected)}</Text></Cell>
              <Cell flex={1.3} align="right"><Text style={[paper.td, { fontWeight: '800' }]}>{show(totals.collected)}</Text></Cell>
              <Cell flex={1.4} last><View style={{ padding: 4 }}><Flag status={totals.status} small /></View></Cell>
            </View>
          )}
        </View>
      </ScrollView>
    </Card>
  );
}
