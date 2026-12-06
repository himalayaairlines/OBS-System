import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Platform, Pressable, ScrollView, View } from 'react-native';
import { Text, TextInput } from '../text';

import * as FileSystem from 'expo-file-system/legacy';
import * as Sharing from 'expo-sharing';

import { api, apiText, readCacheEntry, writeCache } from '../api';
import { readOutbox, rootOf, tripAction } from '../tripLocal';
import { fetchCashTrip } from '../crewPrefetch';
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
const STATUS_TONE = { NONE: 'muted', OPEN: 'warning', APPROVED: 'success', PARTLY_APPROVED: 'info' };
const STATUS_LABEL = { NONE: 'NOT STARTED', OPEN: 'IN PROGRESS', APPROVED: 'APPROVED', PARTLY_APPROVED: 'ONE SECTOR APPROVED' };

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

  // 7.19: hooks stay above the early return below (React needs the same hooks every render).
  // 7.19: without a connection the list is the last one seen on this device.
  const [savedRows, setSavedRows] = useState(null);
  useEffect(() => {
    if (online !== false && pager.items?.length && !parts.length) writeCache('cashSheets', pager.items).catch(() => {});
  }, [pager.items, online]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (online === false) readCacheEntry('cashSheets').then((e) => setSavedRows(e?.data || [])).catch(() => setSavedRows([]));
  }, [online]);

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

  const rows = online === false ? (savedRows || []) : (pager.items || []);
  return (
    <ScrollView style={styles.screen} contentContainerStyle={styles.scroll}>
      <PageHeader title="Cash" description={(user.permissions || []).includes('cash_float')
        ? 'Select a flight to enter the floating cash of its crew, or to see its cash sales collection.'
        : 'Floating cash and cash sales collection, sector by sector.'} />
      {message && <Notice message={message} />}
      {online === false && <Banner tone="warning" message="No connection: showing the sheets last opened on this device. You can still open them and enter your cash; it uploads by itself when the connection is back." />}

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
  // 7.19: a return trip is one cash sheet: Crew 1 = the outbound leg, Crew 2 =
  // the return leg. Each leg keeps its own record; the screen shows them together.
  const [sheets, setSheets] = useState(null);
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState(null);
  const [approveRemarks, setApproveRemarks] = useState('');
  const [fixRemarks, setFixRemarks] = useState({});

  // The sheet is kept on the device, so it opens without a connection (the
  // last copy, with what was entered here while offline on top).
  const [stale, setStale] = useState(null);
  const cacheKey = `cashTrip.${flightId}`;
  const load = useCallback(async () => {
    try {
      const got = await fetchCashTrip(flightId);
      const outbox = await readOutbox().catch(() => []);
      let waitingAny = false;
      const fresh = got.filter(Boolean).map((sheet) => {
        // Entries still waiting on this device are shown on top until they upload.
        const waiting = outbox.filter((e) => e.endpoint === `/cash/flights/${sheet.flight.id}/blocks`);
        if (waiting.length) waitingAny = true;
        return waiting.reduce((acc, e) => {
          const blk = acc.blocks.find((x) => x.crew_account === e.body.crew_account)
            || (acc.pending_crew || []).find((x) => x.crew_account === e.body.crew_account) || { crew_account: e.body.crew_account };
          return applyLocally(acc, blk, e.body.section, e.body.denominations, e.body.fcy, user, e.body.used, e.body.cart, e.body.remarks);
        }, sheet);
      });
      setSheets(fresh);
      setStale(null);
      setError(null);
      if (!waitingAny) writeCache(cacheKey, fresh).catch(() => {});
    } catch (e) {
      const saved = await readCacheEntry(cacheKey).catch(() => null);
      if (saved?.data && !e.permanent) {
        setSheets(saved.data);
        setStale(saved.at || Date.now());
        setError(null);
      } else {
        setError(e.status === 0 || !e.status
          ? 'No connection, and this cash sheet has not been opened on this device before. Open it once while connected; after that it also works offline.'
          : e.message);
      }
    }
  }, [flightId, cacheKey, user]);
  useEffect(() => { load(); }, [load]);
  // The collection from sales keeps adding up as phones sync: refresh every
  // 30 seconds. What is being typed into a table is kept (see the editors).
  useEffect(() => {
    if (online === false) return undefined;
    const timer = setInterval(load, 30000);
    return () => clearInterval(timer);
  }, [load, online]);

  // One view of the whole trip, for the parts of the page shown together.
  const data = useMemo(() => (sheets?.length ? combineSheets(sheets) : null), [sheets]);
  // 7.24: the cart this phone sells from (chosen on the Crew page), so a crew
  // member enters only their own cart's float even before their first sale.
  const [phoneCart, setPhoneCart] = useState(null);
  const tripRoot = data?.flight ? rootOf(data.flight) : null;
  useEffect(() => {
    let live = true;
    setPhoneCart(null);
    if (tripRoot && ['crew', 'crew_supervisor'].includes(user?.role)) {
      readCacheEntry(`trolley.${tripRoot}`).then((e) => { if (live && e?.data) setPhoneCart(Number(e.data)); }).catch(() => {});
    }
    return () => { live = false; };
  }, [tripRoot, user?.role]);

  // One block per leg; a leg with nothing saved yet gets an empty block to
  // start from. Built once per load so the editors keep what is typed.
  const blocks = useMemo(() => {
    if (!sheets) return [];
    return sheets.flatMap((sheet, legIndex) => {
      const approvedSheet = sheet.status === 'APPROVED';
      const pendingBlocks = (sheet.pending_crew || []).map((p) => {
        const can = sheet.may_fill && (!approvedSheet || sheet.is_admin);
        return {
          ...p, id: `new-${sheet.flight.id}-${p.crew_account}`, isNew: true,
          float_open: {}, float_close: {}, npr_collect: {}, fcy_collect: [],
          float_open_total: 0, float_close_total: 0, npr_total: 0, fcy_npr_total: 0, differences: [],
          auto: p.auto || { lines: [], total_npr: 0, transactions: 0 },
          total_collected: p.total_collected || 0, commission: p.commission || 0, net_cash: p.net_cash || 0,
          saved: { float_open: false, float_close: false, collection: false },
          remarks_editable: p.remarks_editable || {
            float_open: can && !!(sheet.may_section ? sheet.may_section.float_open : sheet.may_float),
            float_close: can && !!(sheet.may_section ? sheet.may_section.float_close : sheet.may_float),
          },
          editable: {
            float_open: can && !!(sheet.may_section ? sheet.may_section.float_open : sheet.may_float),
            float_close: can && !!(sheet.may_section ? sheet.may_section.float_close : sheet.may_float),
            collection: can && (sheet.may_section ? !!sheet.may_section.collection : true),
          },
          system: { currencies: {}, npr_value: 0, transactions: 0 },
          system_suggestion: {
            fcy: (p.auto?.lines || []).filter((l) => l.currency && l.currency !== 'NPR')
              .map((l) => ({ currency: l.currency, amount: l.amount, rate: l.rate })),
            npr_total: 0,
          },
        };
      });
      // The return sector opens with what was left after the first one:
      // Crew 1's closing balance (this phone's copy when offline).
      let suggestOpen = null;
      let prevTotals = {};
      let prev = null;
      if (sheet.flight.direction === 'RETURN') {
        prev = sheets.slice(0, legIndex).reverse().find((x) => x.flight.direction !== 'RETURN');
        const prevBlock = prev?.blocks?.find((x) => x.saved?.float_close);
        suggestOpen = prevBlock ? prevBlock.float_close : (sheet.opening_from_previous || null);
        // This phone's copy of Crew 1's floats, until the server's figures arrive.
        const p1 = (prev?.blocks || []).concat(prev?.pending_crew || []).find((x) => x.saved?.float_open);
        if (p1) prevTotals = { previous_opening_total: p1.float_open_total, previous_closing_total: p1.saved?.float_close ? p1.float_close_total : null };
      }
      return [...sheet.blocks.map((b) => ({ ...b, id: `${sheet.flight.id}-${b.id}` })), ...pendingBlocks].map((b) => ({
        ...b,
        previous_opening_total: b.previous_opening_total ?? prevTotals.previous_opening_total ?? null,
        previous_closing_total: b.previous_closing_total ?? prevTotals.previous_closing_total ?? null,
        flightId: sheet.flight.id, legIndex, legTitle: legTitle(sheet.flight, legIndex), legSheet: sheet, suggestOpen,
        prevSector: prev ? (prev.blocks || []).concat(prev.pending_crew || []).find((x) => x.crew_account === 'SECTOR') || null : null,
      }));
    });
  }, [sheets]);

  async function saveBlock(block, section, denominations, fcy, remarks, used) {
    setBusy(true);
    const legId = block.flightId;
    const leg = sheets.find((x) => x.flight.id === legId);
    try {
      const body = {
        crew_account: block.crew_account, section,
        denominations, fcy: fcy || [], remarks: remarks || null,
        ...(section === 'float_close' && used && Object.keys(used).length ? { used } : {}),
        // 7.24: each cart has its own float.
        ...(block.cart ? { cart: block.cart } : {}),
      };
      // Without a connection the entry is kept on this device and uploads
      // with the sales when the connection is back.
      const { result, queued } = await tripAction({
        method: 'PUT', endpoint: `/cash/flights/${legId}/blocks`, body,
        label: `Cash sheet ${leg.flight.flight_number} ${leg.flight.origin}-${leg.flight.destination}: ${block.cart ? `Cart ${block.cart} ` : ''}${SECTION_TITLES[section]}`, flightId: legId,
      });
      const nextLeg = queued ? applyLocally(leg, block.parent || block, section, denominations, fcy, user, used, block.cart, remarks) : result;
      const next = sheets.map((x) => (x.flight.id === legId ? nextLeg : x));
      setSheets(next);
      if (queued) {
        setStale((s0) => s0 || Date.now());
        writeCache(cacheKey, next).catch(() => {});
        setMessage({ tone: 'warning', text: `${block.legTitle}: ${SECTION_TITLES[section]} is saved on this device. It uploads by itself when the connection is back (see Sync & Return Stock).` });
      } else {
        writeCache(cacheKey, next).catch(() => {});
        setMessage({ tone: 'success', text: `${block.legTitle}: ${SECTION_TITLES[section]} saved.` });
        onAlertsChanged?.();
      }
      setBusy(false);
      return true;
    } catch (e) {
      setMessage({ tone: 'danger', text: e.message });
      setBusy(false);
      return false;
    }
  }

  // 7.25: a remark on its own under an opening or closing balance (kept on the phone when offline).
  async function saveRemarks(block, section, remarks) {
    setBusy(true);
    const legId = block.flightId;
    const leg = sheets.find((x) => x.flight.id === legId);
    try {
      const { result, queued } = await tripAction({
        method: 'PUT', endpoint: `/cash/flights/${legId}/remarks`,
        body: { section, remarks: remarks || null, ...(block.cart ? { cart: block.cart } : {}) },
        label: `Cash sheet ${leg.flight.flight_number}: remarks on the ${SECTION_TITLES[section].toLowerCase()}`, flightId: legId,
      });
      let nextLeg = result;
      if (queued) {
        // Show it here until it uploads.
        nextLeg = { ...leg, blocks: leg.blocks.map((b) => {
          if (b.crew_account !== 'SECTOR') return b;
          if (!block.cart) return { ...b, [`${section}_remarks`]: remarks || null };
          const cf = { ...(b.cart_floats || {}) };
          const per = { ...(cf[String(block.cart)] || {}) };
          per[section] = { ...(per[section] || {}), remarks: remarks || null };
          cf[String(block.cart)] = per;
          return { ...b, cart_floats: cf };
        }) };
      }
      const next = sheets.map((x) => (x.flight.id === legId ? nextLeg : x));
      setSheets(next);
      writeCache(cacheKey, next).catch(() => {});
      setMessage({ tone: queued ? 'warning' : 'success', text: queued ? 'Remarks saved on this device; they upload when the connection is back.' : 'Remarks saved.' });
    } catch (e) {
      setMessage({ tone: 'danger', text: e.message });
    }
    setBusy(false);
  }

  async function approve() {
    const open = (data.alerts || []).filter((a) => !a.closed_at).length;
    if (open && !approveRemarks.trim()) {
      return notify({ title: 'Remarks required', message: 'The cash does not match the sales. Explain the difference in the remarks to approve.' });
    }
    const legs = sheets.filter((x) => x.may_approve && x.sheet_id);
    const sure = await confirm({
      title: 'Approve this cash sheet?',
      message: `${legs.map((x) => `${x.flight.flight_number} ${x.flight.origin}-${x.flight.destination}`).join(' + ')} ${data.flight.flight_date}: `
        + `net cash ${npr(data.totals.net_cash)}. After approval only the administrator can change it.`,
      confirmText: 'Approve',
    });
    if (!sure) return;
    setBusy(true);
    try {
      let next = sheets;
      for (const leg of legs) {
        const done = await api(`/cash/flights/${leg.flight.id}/approve`, { method: 'POST', body: { remarks: approveRemarks.trim() || null } });
        next = next.map((x) => (x.flight.id === leg.flight.id ? done : x));
        setSheets(next);
      }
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

  async function print(legId) {
    try {
      if (Platform.OS === 'web') {
        // Opened first, so the browser does not treat it as an unrequested pop-up.
        const win = window.open('', '_blank');
        const html = await apiText(`/cash/flights/${legId}/print`);
        if (!win) throw new Error('The browser blocked the print window. Allow pop-ups for this site and try again.');
        win.document.open();
        win.document.write(html);
        win.document.close();
        win.focus();   // the sheet opens its own print dialog when it has loaded
      } else {
        const html = await apiText(`/cash/flights/${legId}/print`);
        const uri = `${FileSystem.cacheDirectory}cash-sheet-${legId}-${Date.now()}.html`;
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
  // 7.25: each cart's sales, commission and net over the whole trip.
  const tripByCart = (() => {
    const byCart = {};
    (sheets || []).forEach((sh) => (sh.by_cart || []).forEach((r) => {
      const c = byCart[r.cart] || { cart: r.cart, sales_npr: 0, commission: 0, net: 0, transactions: 0 };
      c.sales_npr += Number(r.sales_npr || 0); c.commission += Number(r.commission || 0);
      c.net += Number(r.net || 0); c.transactions += Number(r.transactions || 0);
      byCart[r.cart] = c;
    }));
    return Object.values(byCart).sort((a, b) => a.cart - b.cart);
  })();
  const tripRoute = (sheets || []).length
    ? [sheets[0].flight.origin, ...sheets.map((x) => x.flight.destination)].join('-')
    : `${f.origin}-${f.destination}`;
  const tripCounted = blocks.length > 0 && blocks.every((b) => !!b.saved?.collection);
  const approved = data.status === 'APPROVED';
  const openAlerts = (data.alerts || []).filter((a) => !a.closed_at);

  return (
    <ScrollView style={styles.screen} contentContainerStyle={styles.scroll}>
      <PageHeader
        title={`Cash · ${sheets.map((x) => `${x.flight.flight_number} ${x.flight.origin}-${x.flight.destination}`).join(' / ')}`}
        description={`${f.flight_date}${sheets.length > 1 ? ' · return trip' : ` · ${f.direction}`}${data.sn ? ` · S.N. ${data.sn}` : ''}`}
        right={(
          <View style={[styles.row, styles.gap8]}>
            {sheets.map((x, i) => (
              <Button key={x.flight.id} title={sheets.length > 1 ? `Print Crew ${i + 1}` : 'Print'} tone="secondary" small
                onPress={() => print(x.flight.id)} disabled={!x.sheet_id} />
            ))}
            <Button title="Back" tone="ghost" small onPress={onBack} />
          </View>
        )}
      />
      {message && <Notice message={message} />}
      {!!stale && (
        <Banner tone="warning" message={`No connection: this is the copy saved on this device (${new Date(stale).toLocaleString()}). What you enter now is kept here and uploads by itself when the connection is back; the figures refresh then.`} />
      )}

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
          Crew 1 opening balance: entered by Inventory before departure. Crew 2 opening balance: entered by the
          crew, the cash left after the first sector. Closing balances: entered by the crew after each sector. Each is saved on its own and can be changed until it is saved; after that only the
          administrator can correct it, with remarks.
        </Text>
        <View style={paper.wrapRow}>
          {blocks.map((block) => (block.carts || []).length ? (
            <View key={block.id} style={[paper.crewFloat, { flexBasis: '100%' }]}>
              <Text style={paper.crewTitle}>{block.legTitle}</Text>
              <View style={paper.wrapRow}>
                {block.carts.map((c) => <CartFloat key={c} block={block} cart={c} busy={busy} isAdmin={data.is_admin} onSave={saveBlock} onRemarks={saveRemarks}
                  myCarts={['crew', 'crew_supervisor'].includes(user.role) ? (block.my_carts?.length ? block.my_carts : (phoneCart ? [phoneCart] : [])) : []} />)}
              </View>
              <Text style={[styles.mono, { marginTop: 4 }]}>
                Sector float (carts together): opening {block.saved?.float_open ? npr(block.float_open_total) : 'not complete'} · closing {block.saved?.float_close ? npr(block.float_close_total) : 'not complete'}
              </Text>
              <Text style={paper.name}>Name/Staff No. {block.crew_text || 'crew not entered yet'}</Text>
            </View>
          ) : (
            <View key={block.id} style={paper.crewFloat}>
              <Text style={paper.crewTitle}>{block.legTitle}</Text>
              <View style={paper.wrapRow}>
                <DenoSection block={block} section="float_open"
                  values={!block.saved?.float_open && block.suggestOpen ? block.suggestOpen : block.float_open}
                  hint={!block.saved?.float_open && block.legSheet?.flight?.direction === 'RETURN'
                    ? (block.suggestOpen ? 'Started from Crew 1\'s closing notes: add the notes taken from the sales cash, then save.' : 'Entered by the crew: Crew 1\'s remaining float plus sales cash.')
                    : null}
                  busy={busy} isAdmin={data.is_admin} onSave={saveBlock} onRemarks={saveRemarks} />
                <DenoSection block={block} section="float_close" values={block.float_close} busy={busy} isAdmin={data.is_admin} onSave={saveBlock} onRemarks={saveRemarks} />
              </View>
              <Text style={paper.name}>Name/Staff No. {block.crew_text || 'crew not entered yet'}</Text>
            </View>
          ))}
        </View>
        <Text style={[styles.mono, { marginTop: 6 }]}>
          {blocks.some((b) => (b.carts || []).length)
            ? 'Each cart keeps its own float: Cart 2\'s opening on the return sector starts from Cart 2\'s closing, never from Cart 1\'s. The sector float is the carts added together.'
            : 'One opening and one closing balance per sector, for the whole crew on it.'}
          {' '}Foreign currency kept in a float needs remarks.
        </Text>
      </Card>
      )}

      <Card>
        <Text style={paper.heading}>CASH SALES COLLECTION</Text>
        {blocks.map((block, index) => (
          <View key={block.id} style={[paper.crewCollect, index ? paper.divider : null]}>
            <View style={[styles.row, { gap: 8, alignItems: 'center' }]}>
              <Text style={paper.crewTitle}>{block.legTitle}</Text>
              {!!block.pending_upload && <Pill label="Saved on this device · waiting to upload" tone="warning" />}
            </View>
            {!!block.has_next_leg && (
              <Text style={styles.mono}>Make up Crew 2's opening float from the remaining float and sales cash first, then count and hand in the rest of the sales cash here.</Text>
            )}
            <CartSales rows={block.legSheet?.by_cart} title={`${block.legTitle}: sales, crew commission and net by cart`} />
            <CrewCounts block={block} user={user} busy={busy} isAdmin={data.is_admin} allUploaded={data.all_uploaded} onSave={saveBlock} />
            <Text style={paper.name}>Name/Staff No. {block.crew_text || 'crew not entered yet'}</Text>
            {!!block.auto?.transactions && (
              <Text style={styles.mono}>The phones recorded {block.auto.transactions} sale(s) on this sector, worth {npr(block.auto.total_npr)} (every crew login together).</Text>
            )}
            {(block.differences || []).map((d) => (
              <Banner key={d.currency} tone="danger"
                message={`${d.currency}: entered ${money(d.entered)}, phones recorded ${money(d.system)} (difference ${d.difference > 0 ? '+' : ''}${money(d.difference)}).`} />
            ))}
            {!!block.remarks && <RemarkLine label="Remarks" text={block.remarks} style={{ marginTop: 6 }} />}
          </View>
        ))}
        {/* 7.25: the whole trip (e.g. KTM-DOH-KTM), net sales of each cart, both sectors together. */}
        {tripByCart.length > 0 && (
          <View style={[paper.crewCollect, paper.divider]}>
            <Text style={paper.crewTitle}>NET SALES AMOUNT · {tripRoute}{tripCounted ? ' (trip complete)' : ''}</Text>
            {!tripCounted && (
              <Text style={styles.mono}>So far: not every sector's cash collection is saved yet. The figures are final once they are.</Text>
            )}
            <CartSales rows={tripByCart} title={`${tripRoute}: net sales of Cart 1 and Cart 2, every sector together`} />
          </View>
        )}
      </Card>

      <CashReconcile blocks={blocks} totals={data.totals?.reconcile} seesFloat={data.sees_float} />

      <Card>
        <Text style={paper.heading}>Grand Total ({blocks.map((b) => `Crew ${b.legIndex + 1}`).join(' + ') || 'all crew'})</Text>
        {/* 7.25: the cash handed in is the net cash; commission is not taken off here. */}
        <TotalRow label="Total Cash Collected (Net Cash, NPR)" value={data.totals.collected} strong />
        {tripByCart.length ? <CartSales rows={tripByCart} title="By cart (every sector)" cashOnly /> : null}
        <Text style={[styles.mono, { marginTop: 6 }]}>
          {data.sees_float ? `Floating cash: opening ${money(data.totals.float_open)} · closing ${money(data.totals.float_close)} · ` : ''}Sales recorded by the phones {money(data.totals.system_npr_value)}
        </Text>
      </Card>

      {data.may_approve && (
        <Card>
          <SectionTitle title="Approve" description="Every sector needs a saved collection. With a difference open, remarks are required." />
          <Field label={openAlerts.length ? 'Remarks (required)' : 'Remarks (optional)'} value={approveRemarks}
            onChangeText={setApproveRemarks} multiline />
          <Button title={busy ? 'Approving…' : stale ? 'Approve (needs a connection)' : 'Approve cash sheet'} onPress={approve} disabled={busy || !data.sheet_id || !!stale} />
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

function DenoGrid({ values, onChange, editable, label = 'Deno', used, onUsed, opening }) {
  // 7.21: on the closing balance, "Used Qty" (notes given out as change) comes
  // before Qty; typing it makes Qty = opening − used. Qty can still be typed.
  const showUsed = !!onUsed || (used && Object.keys(used).length > 0);
  const openQty = (d) => parseInt(opening?.[d] ?? opening?.[String(d)] ?? '', 10);
  return (
    <View style={paper.table}>
      <View style={[paper.tr, paper.head]}>
        <Cell><Text style={paper.th}>{label}</Text></Cell>
        {showUsed && <Cell align="center"><Text style={paper.th}>Used Qty</Text></Cell>}
        <Cell align="center"><Text style={paper.th}>Qty</Text></Cell>
        <Cell flex={1.4} last align="right"><Text style={paper.th}>Amount</Text></Cell>
      </View>
      {DENOMINATIONS.map((d) => {
        const qty = values[d] ?? values[String(d)] ?? '';
        const u = used?.[d] ?? used?.[String(d)] ?? '';
        return (
          <View key={d} style={paper.tr}>
            <Cell><Text style={paper.td}>{d}</Text></Cell>
            {showUsed && (
              <Cell align="center">
                {editable && onUsed ? (
                  <TextInput
                    value={String(u)}
                    onChangeText={(v) => {
                      const clean = v.replace(/[^0-9]/g, '').slice(0, 6);
                      onUsed({ ...(used || {}), [d]: clean });
                      const open = openQty(d);
                      if (!Number.isNaN(open) && clean !== '') onChange({ ...values, [d]: String(Math.max(0, open - parseInt(clean, 10))) });
                      else if (!Number.isNaN(open) && clean === '') onChange({ ...values, [d]: String(open) });
                    }}
                    keyboardType="number-pad"
                    placeholder="0"
                    placeholderTextColor={COLORS.faint}
                    accessibilityLabel={`Number of ${d} notes used as change`}
                    style={[paper.input, { alignSelf: 'stretch', textAlign: 'center' }]}
                  />
                ) : (
                  <Text style={paper.td}>{u || ''}</Text>
                )}
              </Cell>
            )}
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
        <Cell flex={showUsed ? 3 : 2}><Text style={[paper.td, { fontWeight: '700', alignSelf: 'flex-end' }]}>Total</Text></Cell>
        <Cell flex={1.4} last align="right"><Text style={[paper.td, { fontWeight: '700' }]}>{money(denoTotal(values))}</Text></Cell>
      </View>
      {showUsed && denoTotal(used || {}) > 0 && (
        <View style={[paper.tr, { borderBottomWidth: 0 }]}>
          <Cell flex={3}><Text style={[paper.td, { color: COLORS.muted, alignSelf: 'flex-end' }]}>Used as change</Text></Cell>
          <Cell flex={1.4} last align="right"><Text style={[paper.td, { color: COLORS.muted }]}>{money(denoTotal(used || {}))}</Text></Cell>
        </View>
      )}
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

/** 7.24: the finance exchange rates kept on the phone (also offline): currency -> NPR per unit. */
function useRates(extra = []) {
  const [rates, setRates] = useState([]);
  useEffect(() => { readCacheEntry('rates').then((e) => setRates(e?.data || [])).catch(() => {}); }, []);
  return (cur) => {
    const sold = extra.find((x) => x.currency === cur);
    if (sold?.rate) return sold.rate;
    const r = rates.find((x) => x.currency_code === cur);
    return r ? Number(r.per_unit_npr || (Number(r.rate_to_npr) / Number(r.unit || 1)) || 0) : null;
  };
}

/** 7.24: foreign currency kept in a float, line by line, at the finance rate. */
function FloatFcy({ lines, editable, rateFor, onChange, total }) {
  if (!editable && !lines.length) return null;
  const set = (i, key, value) => onChange(lines.map((l, j) => {
    if (j !== i) return l;
    const next = { ...l, [key]: key === 'currency' ? value.toUpperCase().replace(/[^A-Z]/g, '').slice(0, 3) : value.replace(/[^0-9.]/g, '') };
    if (key === 'currency' && next.currency.length === 3 && !l.rate) {
      const r = rateFor(next.currency);
      if (r) next.rate = String(Math.round(r * 10000) / 10000);
    }
    return next;
  }));
  const box = (i, key, extra) => (
    <TextInput value={lines[i][key]} onChangeText={(v) => set(i, key, v)} placeholder={key === 'currency' ? 'USD' : ''}
      placeholderTextColor={COLORS.faint} keyboardType={key === 'currency' ? 'default' : 'decimal-pad'}
      autoCapitalize={key === 'currency' ? 'characters' : 'none'} accessibilityLabel={`Float ${key}`}
      style={[paper.input, { alignSelf: 'stretch' }, extra]} />
  );
  return (
    <View style={{ marginTop: 6 }}>
      <Text style={{ fontSize: 12, fontWeight: '700', color: COLORS.text }}>Foreign currency in the float{editable ? ' (only if any)' : ''}</Text>
      {!!lines.length && (
        <View style={paper.table}>
          <View style={[paper.tr, paper.head]}>
            <Cell><Text style={paper.th}>Currency</Text></Cell>
            <Cell align="right"><Text style={paper.th}>Amount</Text></Cell>
            <Cell align="right"><Text style={paper.th}>Rate</Text></Cell>
            <Cell flex={1.2} last={!editable} align="right"><Text style={paper.th}>NPR</Text></Cell>
            {editable && <Cell flex={0.35} last><Text style={paper.th}> </Text></Cell>}
          </View>
          {lines.map((l, i) => (
            <View key={i} style={paper.tr}>
              {editable ? (
                <>
                  <Cell>{box(i, 'currency')}</Cell>
                  <Cell>{box(i, 'amount', { textAlign: 'right' })}</Cell>
                  <Cell>{box(i, 'rate', { textAlign: 'right' })}</Cell>
                </>
              ) : (
                <>
                  <Cell><Text style={paper.td}>{l.currency}</Text></Cell>
                  <Cell align="right"><Text style={paper.td}>{money(l.amount)}</Text></Cell>
                  <Cell align="right"><Text style={paper.td}>{l.rate}</Text></Cell>
                </>
              )}
              <Cell flex={1.2} last={!editable} align="right"><Text style={paper.td}>{money(fcyNprOf(l))}</Text></Cell>
              {editable && (
                <Cell flex={0.35} last align="center">
                  <Pressable onPress={() => onChange(lines.filter((_, j) => j !== i))} accessibilityLabel="Remove currency line" hitSlop={6}>
                    <Text style={{ color: COLORS.danger, fontSize: 16 }}>×</Text>
                  </Pressable>
                </Cell>
              )}
            </View>
          ))}
          <View style={[paper.tr, { borderBottomWidth: 0 }]}>
            <Cell flex={3}><Text style={[paper.td, { fontWeight: '700', alignSelf: 'flex-end' }]}>FCY total</Text></Cell>
            <Cell flex={1.2 + (editable ? 0.35 : 0)} last align="right"><Text style={[paper.td, { fontWeight: '700' }]}>{money(total)}</Text></Cell>
          </View>
        </View>
      )}
      {editable && (
        <Button title="+ Foreign currency" tone="ghost" small style={{ alignSelf: 'flex-start' }}
          onPress={() => onChange([...lines, { currency: '', amount: '', rate: '' }])} />
      )}
    </View>
  );
}

/**
 * 7.24: one cart's float on one sector. The figures come from
 * block.cart_floats[cart]; saving sends the cart, and the server adds the
 * carts up into the sector float.
 */
function CartFloat({ block, cart, busy, isAdmin, onSave, onRemarks, myCarts = [] }) {
  const f = block.cart_floats?.[String(cart)] || {};
  // A crew member enters only the cart they sell from; the other cart is the other crew member's.
  const otherCrew = !!(myCarts.length && !myCarts.includes(cart)) || !!f.float_open?.other_crew || !!f.float_close?.other_crew;
  const lock = (x) => (otherCrew ? { ...x, editable: false, remarks_editable: false } : x);
  const o = lock(f.float_open || {});
  const cl = lock(f.float_close || {});
  // The return opening starts from this cart's own closing on the way out
  // (the server's copy, or this phone's while offline).
  const prevClose = block.prevSector?.cart_floats?.[String(cart)]?.float_close;
  const prevOpen = block.prevSector?.cart_floats?.[String(cart)]?.float_open;
  const suggest = f.suggest_open || (prevClose?.saved ? prevClose.denominations : null);
  const view = {
    ...block, parent: block, cart, id: `${block.id}-cart${cart}`, legTitle: `${block.legTitle} · Cart ${cart}`,
    float_open: o.denominations || {}, float_close: cl.denominations || {},
    float_open_fcy: o.fcy || [], float_close_fcy: cl.fcy || [], float_close_used: cl.used || {},
    float_open_total: o.total || 0, float_close_total: cl.total || 0,
    float_open_by: o.by, float_open_at: o.at, float_close_by: cl.by, float_close_at: cl.at,
    float_open_remarks: o.remarks, float_close_remarks: cl.remarks,
    saved: { ...(block.saved || {}), float_open: !!o.saved, float_close: !!cl.saved },
    editable: { ...(block.editable || {}), float_open: !!o.editable, float_close: !!cl.editable },
    remarks_editable: { float_open: !!o.remarks_editable, float_close: !!cl.remarks_editable },
    previous_opening_total: f.previous_opening_total ?? (prevOpen?.saved ? prevOpen.total : null),
    previous_closing_total: f.previous_closing_total ?? (prevClose?.saved ? prevClose.total : null),
  };
  const isReturn = block.legSheet?.flight?.direction === 'RETURN';
  return (
    <View style={{ flexGrow: 1, flexShrink: 1, flexBasis: 420, minWidth: 260, padding: 8, borderRadius: 8, borderWidth: 1, borderColor: COLORS.border }}>
      <Text style={{ fontSize: 14, fontWeight: '800', color: COLORS.primary, marginBottom: 4 }}>Cart {cart}</Text>
      {otherCrew && (
        <Text style={[styles.mono, { marginBottom: 4 }]}>
          View only: Cart {cart} is entered by the crew member using it{myCarts.length ? ` (you sell from Cart ${myCarts.join(' and ')})` : ''}.
        </Text>
      )}
      <View style={paper.wrapRow}>
        <DenoSection block={view} section="float_open"
          values={!o.saved && suggest ? suggest : view.float_open}
          hint={!o.saved && isReturn
            ? (suggest ? `Started from Cart ${cart}'s closing notes: add the notes taken from the sales cash, then save.` : `Entered by the crew: Cart ${cart}'s remaining float plus sales cash.`)
            : (!o.saved && !o.editable && !isReturn && !otherCrew ? 'Entered by Inventory before departure.' : null)}
          busy={busy} isAdmin={isAdmin} onSave={onSave} onRemarks={onRemarks} />
        <DenoSection block={view} section="float_close" values={view.float_close} busy={busy} isAdmin={isAdmin} onSave={onSave} onRemarks={onRemarks} />
      </View>
    </View>
  );
}

/** 7.24: sales, crew commission and net cash of each cart on a sector. */
function CartSales({ rows, title, cashOnly = false }) {
  if (!rows?.length) return null;
  const sum = (k) => rows.reduce((t, r) => t + Number(r[k] || 0), 0);
  return (
    <View style={{ marginTop: 8 }}>
    {!!title && <Text style={{ fontSize: 13, fontWeight: '700', color: COLORS.text, marginBottom: 4 }}>{title}</Text>}
    <View style={paper.table}>
      <View style={[paper.tr, paper.head]}>
        <Cell><Text style={paper.th}>Cart</Text></Cell>
        <Cell align="right" last={cashOnly}><Text style={paper.th}>Sales (NPR)</Text></Cell>
        {!cashOnly && <Cell align="right"><Text style={paper.th}>Crew commission</Text></Cell>}
        {!cashOnly && <Cell align="right" last><Text style={paper.th}>Net sales</Text></Cell>}
      </View>
      {rows.map((r) => (
        <View key={r.cart} style={paper.tr}>
          <Cell><Text style={paper.td}>Cart {r.cart}{r.transactions ? ` · ${r.transactions} sale(s)` : ''}</Text></Cell>
          <Cell align="right" last={cashOnly}><Text style={[paper.td, cashOnly && { fontWeight: '700' }]}>{money(r.sales_npr)}</Text></Cell>
          {!cashOnly && <Cell align="right"><Text style={paper.td}>{money(r.commission)}</Text></Cell>}
          {!cashOnly && <Cell align="right" last><Text style={[paper.td, { fontWeight: '700' }]}>{money(r.net)}</Text></Cell>}
        </View>
      ))}
      <View style={[paper.tr, { borderBottomWidth: 0, backgroundColor: COLORS.surfaceAlt }]}>
        <Cell><Text style={[paper.td, { fontWeight: '700' }]}>Both carts</Text></Cell>
        <Cell align="right" last={cashOnly}><Text style={[paper.td, { fontWeight: '700' }]}>{money(sum('sales_npr'))}</Text></Cell>
        {!cashOnly && <Cell align="right"><Text style={[paper.td, { fontWeight: '700' }]}>{money(sum('commission'))}</Text></Cell>}
        {!cashOnly && <Cell align="right" last><Text style={[paper.td, { fontWeight: '700' }]}>{money(sum('net'))}</Text></Cell>}
      </View>
    </View>
    </View>
  );
}

function DenoSection({ block, section, values, busy, isAdmin, onSave, onRemarks, hint }) {
  const edit = useSectionEdit(block, section, isAdmin);
  // 7.25: an optional remark under every balance; it can also be added once the balance is saved.
  const savedRemark = block[`${section}_remarks`] || '';
  const [note, setNote] = useState(savedRemark);
  useEffect(() => { setNote(savedRemark); }, [savedRemark]);
  useEffect(() => { if (edit.editing && !edit.correcting && savedRemark) edit.setRemarks(savedRemark); }, [edit.editing, savedRemark]); // eslint-disable-line react-hooks/exhaustive-deps
  const mayRemark = !!block.remarks_editable?.[section] && !!onRemarks;
  const closing = section === 'float_close';
  const opening = closing && block.saved?.float_open ? (block.float_open || {}) : null;
  // A new closing starts from the opening notes, so Used Qty only has to be typed (7.21).
  const startFrom = () => (closing && !block.saved?.float_close && block.editable?.float_close && opening && !denoTotal(values || {})
    ? Object.fromEntries(Object.entries(opening).map(([d, q]) => [d, String(q)])) : (values || {}));
  const [draft, setDraft] = useState(startFrom);
  const [used, setUsed] = useState(block.float_close_used || {});
  // 7.24: foreign currency kept in the float (e.g. USD given back as change).
  const savedFcy = block[`${section}_fcy`] || [];
  const openFcy = closing && block.saved?.float_open ? (block.float_open_fcy || []) : [];
  const startFcy = () => (block.saved?.[section] ? savedFcy : (closing && block.editable?.float_close && !savedFcy.length ? openFcy : savedFcy))
    .map((x) => ({ currency: x.currency, amount: String(x.amount ?? ''), rate: String(x.rate ?? '') }));
  const [fcy, setFcy] = useState(startFcy);
  const rateFor = useRates();
  const valuesKey = JSON.stringify([values || {}, opening || {}, savedFcy, openFcy]);
  useEffect(() => { setDraft(startFrom()); setUsed(block.float_close_used || {}); setFcy(startFcy()); }, [valuesKey]); // eslint-disable-line react-hooks/exhaustive-deps
  const fcyLines = fcy.filter((x) => x.currency || x.amount);
  const fcyNpr = fcyLines.reduce((t, x) => t + fcyNprOf(x), 0);
  // The return crew makes the float up to what Crew 1 started with (7.21).
  const target = section === 'float_open' ? block.previous_opening_total : null;
  const prevClose = section === 'float_open' ? block.previous_closing_total : null;
  const title = section === 'float_open' ? 'Opening Balance' : 'Closing Balance';

  async function save() {
    const bad = fcyLines.find((x) => x.currency.length !== 3 || x.currency === 'NPR' || !(Number(x.rate) > 0) || !(Number(x.amount) > 0));
    if (bad) return notify({ title: 'Check the currency lines', message: 'Each foreign currency line needs a 3-letter currency, an amount and an exchange rate above 0.' });
    if ((edit.correcting || fcyLines.length) && !edit.remarks.trim()) {
      return notify({ title: 'Remarks required', message: fcyLines.length
        ? 'The float holds foreign currency. Say why (e.g. change given in USD).'
        : 'Say why the saved figures are being changed.' });
    }
    const sure = await confirm({
      title: `Save the ${title.toLowerCase()}?`,
      message: `${block.legTitle || block.crew_name}: ${npr(denoTotal(draft) + fcyNpr)}${fcyLines.length ? ` (NPR notes ${money(denoTotal(draft))} + FCY ${money(fcyNpr)})` : ''}.${edit.correcting ? '' : ' Once saved it cannot be changed.'}`,
      confirmText: 'Save',
    });
    if (!sure) return;
    const lines = fcyLines.map((x) => ({ currency: x.currency, amount: Number(x.amount), rate: Number(x.rate) }));
    if (await onSave(block, section, asCounts(draft), lines, edit.remarks.trim(), closing ? asCounts(used) : undefined)) edit.setEditing(false);
  }
  const entered = denoTotal(draft) + fcyNpr;

  return (
    <View style={{ flexGrow: 1, flexShrink: 1, flexBasis: 200, minWidth: 180 }}>
      <View style={[styles.rowBetween, { marginBottom: 2 }]}>
        <Text style={{ fontSize: 13, fontWeight: '700', color: COLORS.text }}>{title}</Text>
        {edit.saved ? <Pill label="SAVED" tone="success" /> : null}
      </View>
      <DenoGrid values={draft} onChange={setDraft} editable={edit.editing}
        used={closing ? used : undefined} onUsed={closing && edit.editing ? setUsed : undefined} opening={opening} />
      <FloatFcy lines={edit.editing ? fcy : fcyLines} editable={edit.editing} rateFor={rateFor} onChange={setFcy} total={fcyNpr} />
      {(edit.editing || edit.saved) && fcyNpr > 0 && (
        <Text style={[styles.mono, { fontWeight: '700' }]}>Float total {npr(entered)} (NPR notes {money(denoTotal(draft))} + FCY {money(fcyNpr)})</Text>
      )}
      {closing && edit.editing && !!opening && (
        <Text style={[styles.mono, { marginTop: 4 }]}>Qty starts from the opening balance. Used Qty is optional: type the notes given out as change and Qty becomes opening − used, or type Qty directly. Check every row before saving.</Text>
      )}
      {target != null && (
        <View style={{ marginTop: 4 }}>
          <Text style={styles.mono}>
            Crew 1 opened with {npr(target)}{prevClose != null ? ` and handed over ${npr(prevClose)}` : ''}.
            {prevClose != null && target > prevClose ? ` Make the float up to ${npr(target)}: add ${npr(target - prevClose)} from Crew 1's sales cash.` : ''}
          </Text>
          {(edit.editing || edit.saved) && entered > 0 && Math.abs(entered - target) > 0.5 && (
            <Text style={[styles.mono, { color: COLORS.warning }]}>
              Entered {npr(entered)} · {entered > target ? 'more' : 'less'} than Crew 1's opening by {npr(Math.abs(entered - target))}.
            </Text>
          )}
          {entered > 0 && Math.abs(entered - target) <= 0.5 && <Text style={[styles.mono, { color: COLORS.success }]}>Same as Crew 1's opening.</Text>}
        </View>
      )}
      {!!hint && <Text style={[styles.mono, { marginTop: 4 }]}>{hint}</Text>}
      {!edit.editing && !mayRemark && !!savedRemark && <RemarkLine label="Remarks" text={savedRemark} style={{ marginTop: 4 }} />}
      <SavedLine by={block[`${section}_by`]} at={block[`${section}_at`]} />
      {edit.editing && !edit.correcting && (
        <Field label={fcyLines.length > 0 ? 'Remarks (mandatory: foreign currency in the float)' : 'Remarks (optional)'}
          value={edit.remarks} onChangeText={edit.setRemarks} multiline
          placeholder={fcyLines.length > 0 ? 'e.g. USD 2 given back as change' : 'Anything to note about this balance'} style={{ marginTop: 6 }} />
      )}
      {!edit.editing && mayRemark && (
        <View style={{ marginTop: 6 }}>
          <Field label="Remarks (optional)" value={note} onChangeText={(v) => setNote(v.slice(0, 500))} multiline
            placeholder="Anything to note about this balance" style={{ marginBottom: 4 }} />
          {note.trim() !== savedRemark.trim() && (
            <Button title={busy ? 'Saving…' : 'Save remarks'} small tone="secondary" style={{ alignSelf: 'flex-start' }} disabled={busy}
              onPress={() => onRemarks(block, section, note.trim())} />
          )}
        </View>
      )}
      <SectionFooter edit={edit} busy={busy} onSave={save} saveTitle={`Save ${title.toLowerCase()}`}
        onCancel={() => { setDraft(values || {}); setFcy(startFcy()); edit.setEditing(false); }} />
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
  // 7.24: the finance exchange rates on the phone, so a currency typed in
  // gets its rate by itself (also offline).
  const rateFor = useRates(suggestion.fcy || []);
  const soldIn = (cur) => (block.auto?.lines || []).filter((l) => l.currency === cur).reduce((t, l) => t + Number(l.amount || 0), 0);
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
      if (key === 'currency' && next.currency.length === 3 && !l.rate) {
        const r = rateFor(next.currency);
        if (r) next.rate = String(Math.round(r * 10000) / 10000);
      }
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
      message: `${block.legTitle || block.crew_name}: NPR ${money(nprTotal)} + FCY ${money(fcyNpr)} = ${npr(collected)}.`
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
          {edit.editing && (
            <Text style={[styles.mono, { marginTop: 4, color: nprTotal + 0.5 < soldIn('NPR') ? COLORS.warning : COLORS.success }]}>
              NPR sales {money(soldIn('NPR'))} · counted {money(nprTotal)}
              {Math.abs(nprTotal - soldIn('NPR')) > 0.5 ? ` · ${nprTotal > soldIn('NPR') ? '+' : '\u2212'}${money(Math.abs(nprTotal - soldIn('NPR')))}` : ' \u2713'}
              {nprTotal > soldIn('NPR') + 0.5 ? ' (the extra should be the float you gave out as change)' : ''}
            </Text>
          )}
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
          {edit.editing && (() => {
            // 7.24: each currency against what was sold in it.
            const curs = [...new Set([...(block.auto?.lines || []).map((l) => l.currency).filter((c) => c !== 'NPR'),
              ...used.map((x) => x.currency).filter((c) => c && c.length === 3)])];
            return curs.map((c) => {
              const sold = soldIn(c);
              const got = used.filter((x) => x.currency === c).reduce((t, x) => t + (Number(x.amount) || 0), 0);
              const off = Math.abs(got - sold) > 0.5;
              return (
                <Text key={c} style={[styles.mono, { color: off ? COLORS.warning : COLORS.success }]}>
                  {c} sold {money(sold)} · counted {money(got)}{off ? ` · ${got > sold ? '+' : '\u2212'}${money(Math.abs(got - sold))}` : ' \u2713'}
                </Text>
              );
            });
          })()}

          <View style={{ marginTop: 8, alignSelf: 'flex-end', minWidth: 260 }}>
            {(() => {
              // Counted once saved (or while being counted); until then, what the sales say.
              const counting = edit.saved || collected > 0;
              const total = counting ? collected : Number(block.auto?.total_npr || 0);
              return (
                <>
                  <TotalRow label={`${block.countFor ? 'Cash counted (NPR)' : 'Total Cash Collected (NPR)'}${counting ? '' : ' — from sales'}`} value={total} strong />
                  <TotalRow label={block.countFor ? 'Crew commission (share of the sector)' : 'Crew Commission (10%)'} value={commission} />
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

/*
 * 7.21: every crew member counts the cash of their own sales on their own
 * phone (also with no signal). When the phones are back online the counts
 * upload by themselves and the sector's collection is their sum, which is
 * what Management and the administrator see and approve.
 */
function CrewCounts({ block, user, busy, isAdmin, allUploaded, onSave }) {
  const [open, setOpen] = useState(null);
  const isCrew = ['crew', 'crew_supervisor'].includes(user.role);
  const counts = block.contributions || [];
  const expected = block.expected_counts || [];
  const countOf = (a) => counts.find((c) => c.crew_account === a);
  const pseudo = (account, name, auto) => {
    const c = countOf(account);
    const lines = auto?.lines || [];
    return {
      id: `${block.id}-count-${account}`, crew_account: account, countFor: account, crew_name: name,
      legTitle: `${block.legTitle} · ${name}`, flightId: block.flightId, legIndex: block.legIndex, legSheet: block.legSheet,
      npr_collect: c?.npr_collect || {}, fcy_collect: c?.fcy_collect || [],
      saved: { collection: !!c }, editable: { collection: !!block.may_count && (!c || isAdmin) },
      auto: auto || { lines: [], total_npr: 0, transactions: 0 },
      system_suggestion: {
        fcy: lines.filter((l) => l.currency !== 'NPR').map((l) => ({ currency: l.currency, amount: l.amount, rate: l.rate })),
        npr_total: lines.filter((l) => l.currency === 'NPR').reduce((t, l) => t + Number(l.amount || 0), 0),
      },
      // 7.24: this crew member's share of the sector commission, by their sales.
      commission: totalSales > 0 ? Math.round(Number(block.commission || 0) * Number(auto?.total_npr || 0) / totalSales * 100) / 100 : 0,
      collection_by: c?.saved_by, collection_at: c?.saved_at, pending_upload: c?.pending_upload,
    };
  };
  const totalSales = expected.reduce((t, e) => t + Number(e.auto?.total_npr || 0), 0);
  const shareOf = (e) => (totalSales > 0 ? Math.round(Number(block.commission || 0) * Number(e.auto?.total_npr || 0) / totalSales * 100) / 100 : 0);
  const totalCounted = counts.reduce((t, c) => t + Number(c.total || 0), 0);
  const me = isCrew ? expected.find((e) => e.crew_account === user.employee_id) || { crew_account: user.employee_id, crew_name: user.name, auto: null } : null;
  return (
    <View>
      <View style={[paper.table, { marginTop: 6 }]}>
        <View style={[paper.tr, paper.head]}>
          <Cell flex={2}><Text style={paper.th}>Crew member</Text></Cell>
          <Cell align="right"><Text style={paper.th}>Sales (phones)</Text></Cell>
          <Cell align="right"><Text style={paper.th}>Cash counted</Text></Cell>
          <Cell align="right"><Text style={paper.th}>Difference</Text></Cell>
          <Cell align="right"><Text style={paper.th}>Commission</Text></Cell>
          <Cell align="right" last><Text style={paper.th}>Net</Text></Cell>
        </View>
        {expected.map((e) => {
          const c = countOf(e.crew_account);
          return (
            <View key={e.crew_account} style={paper.tr}>
              <Cell flex={2}>
                <Text style={paper.td}>{e.crew_name}{e.crew_name !== e.crew_account ? ` (${e.crew_account})` : ''}</Text>
                {!!c?.pending_upload && <Text style={[styles.mono, { color: COLORS.warning }]}>saved on this phone · waiting to upload</Text>}
              </Cell>
              <Cell align="right"><Text style={paper.td}>{money(e.auto?.total_npr)}</Text></Cell>
              <Cell align="right"><Text style={[paper.td, !c && { color: COLORS.muted }]}>{c ? money(c.total) : 'not counted yet'}</Text></Cell>
              <Cell align="right">
                <Text style={[paper.td, c && Math.abs(c.difference) > 0.5 && { color: COLORS.danger, fontWeight: '700' }]}>
                  {c ? `${c.difference > 0 ? '+' : ''}${money(c.difference)}` : ''}
                </Text>
              </Cell>
              <Cell align="right"><Text style={paper.td}>{money(shareOf(e))}</Text></Cell>
              <Cell align="right" last><Text style={[paper.td, { fontWeight: '700' }]}>{money((c ? Number(c.total || 0) : Number(e.auto?.total_npr || 0)) - shareOf(e))}</Text></Cell>
            </View>
          );
        })}
        {!expected.length && <View style={paper.tr}><Cell last><Text style={[paper.td, { color: COLORS.muted }]}>No sales on this sector yet.</Text></Cell></View>}
        <View style={[paper.tr, { borderBottomWidth: 0, backgroundColor: COLORS.surfaceAlt }]}>
          <Cell flex={2}><Text style={[paper.td, { fontWeight: '700' }]}>Sector total</Text></Cell>
          <Cell align="right"><Text style={[paper.td, { fontWeight: '700' }]}>{money(totalSales)}</Text></Cell>
          <Cell align="right"><Text style={[paper.td, { fontWeight: '700' }]}>{money(totalCounted)}</Text></Cell>
          <Cell align="right"><Text style={[paper.td, { fontWeight: '700' }]}>{counts.length ? money(totalCounted - totalSales) : ''}</Text></Cell>
          <Cell align="right"><Text style={[paper.td, { fontWeight: '700' }]}>{money(block.commission)}</Text></Cell>
          <Cell align="right" last><Text style={[paper.td, { fontWeight: '700' }]}>{money(block.net_cash)}</Text></Cell>
        </View>
      </View>
      {block.collection_complete
        ? <Pill label="Every crew member has counted · the sector total is the sum" tone="success" />
        : !!(block.waiting_count_from || []).length && (
          <Text style={[styles.mono, { marginTop: 4 }]}>Waiting for the cash count of: {(block.waiting_count_from || []).map((w) => w.crew_name).join(', ')}. Each count uploads by itself when that phone is online.</Text>
        )}

      {isCrew && block.may_count && (
        <View style={{ marginTop: 10 }}>
          <Text style={{ fontSize: 13, fontWeight: '700', color: COLORS.text }}>Your cash count · your own sales</Text>
          <CollectionSection block={pseudo(me.crew_account, me.crew_name || user.name, me.auto)} busy={busy} isAdmin={isAdmin} allUploaded={allUploaded} onSave={onSave} />
        </View>
      )}
      {/* 7.25: the office sees the paper form of every crew member not counted yet,
          ready to fill in (foreign currency started from the sales); no button to press first. */}
      {!isCrew && block.may_count && expected.filter((e) => !countOf(e.crew_account)).map((e) => (
        <View key={e.crew_account} style={[paper.crewCollect, { marginTop: 12, padding: 10, borderWidth: 1, borderColor: COLORS.warning, borderRadius: 8 }]}>
          <Text style={paper.crewTitle}>
            Crew {(block.legIndex ?? 0) + 1}{block.sector ? ` \u2014 ${block.sector.origin}\u2192${block.sector.destination}` : ''} · {e.crew_name} · not counted yet
          </Text>
          <CollectionSection block={pseudo(e.crew_account, e.crew_name, e.auto)} busy={busy} isAdmin={isAdmin} allUploaded={allUploaded} onSave={onSave} />
          <Text style={paper.name}>Name/Staff No. {e.crew_name}{e.crew_name !== e.crew_account ? ` (${e.crew_account})` : ''}</Text>
        </View>
      ))}
      {!isCrew && block.may_count && isAdmin && !!counts.length && (
        <View style={[styles.wrap, { marginTop: 8 }]}>
          {expected.filter((e) => countOf(e.crew_account)).map((e) => (
            <Button key={e.crew_account} small tone={open === e.crew_account ? 'secondary' : 'ghost'}
              title={`Correct the count of ${e.crew_name}`}
              onPress={() => setOpen((o) => (o === e.crew_account ? null : e.crew_account))} />
          ))}
        </View>
      )}
      {!isCrew && !!open && (() => {
        const e = expected.find((x) => x.crew_account === open);
        return e ? (
          <View style={{ marginTop: 8 }}>
            <CollectionSection block={pseudo(e.crew_account, e.crew_name, e.auto)} busy={busy} isAdmin={isAdmin} allUploaded={allUploaded}
              onSave={async (...args) => { const ok = await onSave(...args); if (ok) setOpen(null); return ok; }} />
          </View>
        ) : null;
      })()}
      {counts.filter((c) => !(isCrew && c.crew_account === user.employee_id)).map((c) => {
        const e = expected.find((x) => x.crew_account === c.crew_account);
        return <PaperCount key={c.crew_account} block={block} count={c} commission={e ? shareOf(e) : 0} />;
      })}
      <View style={{ marginTop: 8, alignSelf: 'flex-end', minWidth: 260 }}>
        <TotalRow label={`Total Cash Collected (NPR)${block.collection_complete ? '' : ' — from sales until every count is in'}`} value={block.total_collected} strong />
        <TotalRow label="Crew Commission (10%)" value={block.commission} />
        <TotalRow label="Net Cash" value={block.net_cash} strong />
      </View>
    </View>
  );
}

/**
 * 7.25: each crew member's saved cash count in the paper form's layout:
 * NPR notes (Deno, Qty, Amount) on the left, foreign currency on the right,
 * then Total Cash Collected, Crew Commission (10%), Net Cash and Name/Staff No.
 */
function PaperCount({ block, count, commission }) {
  const lines = (count.fcy_collect || []).filter((x) => Number(x.amount));
  const nprTotal = denoTotal(count.npr_collect || {});
  const fcyNpr = lines.reduce((t, x) => t + fcyNprOf(x), 0);
  const total = nprTotal + fcyNpr;
  const name = count.crew_name || count.crew_account;
  return (
    <View style={[paper.crewCollect, { marginTop: 12, padding: 10, borderWidth: 1, borderColor: COLORS.border, borderRadius: 8 }]}>
      <Text style={paper.crewTitle}>Crew {(block.legIndex ?? 0) + 1}{block.sector ? ` \u2014 ${block.sector.origin}\u2192${block.sector.destination}` : ''} · {name}</Text>
      {!!count.pending_upload && <Pill label="Saved on this device · waiting to upload" tone="warning" />}
      <View style={paper.wrapRow}>
        <View style={{ flexGrow: 1, flexShrink: 1, flexBasis: 220, minWidth: 180, maxWidth: 360 }}>
          <Text style={{ fontSize: 13, fontWeight: '700', color: COLORS.text, marginBottom: 2 }}>Currency: NPR</Text>
          <DenoGrid values={count.npr_collect || {}} onChange={() => {}} editable={false} />
        </View>
        <View style={{ flexGrow: 2, flexShrink: 1, flexBasis: 420, minWidth: 0 }}>
          <Text style={{ fontSize: 13, fontWeight: '700', color: COLORS.text, marginBottom: 2 }}>Currency (FCY)</Text>
          <ScrollView horizontal showsHorizontalScrollIndicator contentContainerStyle={{ flexGrow: 1 }}>
            <View style={[paper.table, { flexGrow: 1, minWidth: 460 }]}>
              <View style={[paper.tr, paper.head]}>
                <Cell><Text style={paper.th}>Currency</Text></Cell>
                <Cell><Text style={paper.th}>Deno</Text></Cell>
                <Cell flex={0.8}><Text style={paper.th}>Qty</Text></Cell>
                <Cell flex={1.1} align="right"><Text style={paper.th}>Amount</Text></Cell>
                <Cell flex={1.1} align="right"><Text style={paper.th}>Exchange Rate</Text></Cell>
                <Cell flex={1.3} last align="right"><Text style={paper.th}>NPR Currency</Text></Cell>
              </View>
              {lines.map((x, i) => (
                <View key={i} style={paper.tr}>
                  <Cell><Text style={paper.td}>{x.currency}</Text></Cell>
                  <Cell><Text style={paper.td}>{x.deno || ''}</Text></Cell>
                  <Cell flex={0.8}><Text style={paper.td}>{x.qty || ''}</Text></Cell>
                  <Cell flex={1.1} align="right"><Text style={paper.td}>{money(x.amount)}</Text></Cell>
                  <Cell flex={1.1} align="right"><Text style={paper.td}>{x.rate}</Text></Cell>
                  <Cell flex={1.3} last align="right"><Text style={paper.td}>{money(fcyNprOf(x))}</Text></Cell>
                </View>
              ))}
              {!lines.length && (
                <View style={paper.tr}><Cell last><Text style={[paper.td, { color: COLORS.muted }]}>No foreign currency</Text></Cell></View>
              )}
              <View style={[paper.tr, { borderBottomWidth: 0 }]}>
                <Cell flex={5}><Text style={[paper.td, { fontWeight: '700', alignSelf: 'flex-end' }]}>Total</Text></Cell>
                <Cell flex={1.3} last align="right"><Text style={[paper.td, { fontWeight: '700' }]}>{money(fcyNpr)}</Text></Cell>
              </View>
            </View>
          </ScrollView>
          <View style={{ marginTop: 8, alignSelf: 'flex-end', minWidth: 260 }}>
            <TotalRow label="Total Cash Collected (NPR)" value={total} strong />
            <TotalRow label="Crew Commission (10%)" value={commission} />
            <TotalRow label="Net Cash" value={total - commission} strong />
          </View>
        </View>
      </View>
      <Text style={paper.name}>Name/Staff No. {name}{count.crew_account && count.crew_account !== name ? ` (${count.crew_account})` : ''}</Text>
      <SavedLine by={count.saved_by} at={count.saved_at} />
      {!!count.remarks && <RemarkLine label="Remarks" text={count.remarks} style={{ marginTop: 4 }} />}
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
  // 7.21: an accountant's cash statement, one column per sector.
  //   Expected cash = (Opening − Closing float) + Sales − Moved to next sector's float
  //   Difference    = Counted − Expected   (+ over, − short)
  // Over the whole trip the moved amount cancels out:
  //   Float issued by Inventory − float returned + all sales = all cash collected.
  const show = (v) => (v == null ? '\u2014' : money(v));
  const signed = (v) => (v == null ? '\u2014' : `${v > 0 ? '+' : v < 0 ? '−' : ''}${money(Math.abs(v))}`);
  const rs = blocks.map((b) => b.reconcile || {});
  const lines = [
    { key: 'opening', label: 'A  Opening float', float: true },
    { key: 'closing', label: 'B  Closing float (left in the bag)', float: true },
    { key: 'float_difference', label: 'C  Float paid out as change (A − B)', float: true, strong: true },
    { key: 'sales_npr', label: 'D  Sales, all currencies in NPR' },
    { key: 'transfer_out', label: 'E  Sales cash moved into the next sector\'s float', float: true, neg: true },
    { key: 'expected', label: 'F  Cash that should be handed in (C + D − E)', strong: true },
    { key: 'collected', label: 'G  Cash counted and handed in', strong: true },
    { key: 'difference', label: 'H  Over (+) / Short (−)  (G − F)', diff: true },
  ];
  const visible = lines.filter((l) => seesFloat || !l.float);
  const first = blocks[0];
  const last = blocks[blocks.length - 1];
  const tripOpen = first?.reconcile?.opening;
  const tripClose = last?.reconcile?.closing;
  const allSales = rs.reduce((t, r) => t + Number(r.sales_npr || 0), 0);
  const allCounted = rs.reduce((t, r) => t + Number(r.collected || 0), 0);
  const tripReady = seesFloat && blocks.length > 0 && rs.every((r) => r.status !== 'pending') && tripOpen != null && tripClose != null;
  const tripExpected = tripReady ? Number(tripOpen) - Number(tripClose) + allSales : null;
  const tripDiff = tripReady ? Math.round((allCounted - tripExpected) * 100) / 100 : null;
  return (
    <Card>
      <View style={[styles.rowBetween, { flexWrap: 'wrap', gap: 8 }]}>
        <Text style={paper.heading}>CASH RECONCILE</Text>
        {totals && <Flag status={totals.status} />}
      </View>
      <Text style={[styles.mono, { marginBottom: 8 }]}>
        Cash that should be handed in = float paid out as change + sales − sales cash used to make up the next sector's float.
        The difference is what was counted minus that figure.
        {seesFloat ? '' : ' The floating cash is shown to Inventory and Management only.'}
      </Text>
      <ScrollView horizontal showsHorizontalScrollIndicator contentContainerStyle={{ flexGrow: 1 }}>
        <View style={[paper.table, { flexGrow: 1, minWidth: 360 + blocks.length * 150 }]}>
          <View style={[paper.tr, paper.head]}>
            <Cell flex={2.6}><Text style={paper.th}>NPR</Text></Cell>
            {blocks.map((b, i) => (
              <Cell key={b.id} flex={1.2} align="right">
                <Text style={paper.th}>Crew {(b.legIndex ?? i) + 1}</Text>
                <Text style={[paper.th, { fontWeight: '400' }]} numberOfLines={1}>{b.sector ? `${b.sector.origin}-${b.sector.destination}` : ''}</Text>
              </Cell>
            ))}
            {blocks.length > 1 && <Cell flex={1.2} last align="right"><Text style={paper.th}>Trip total</Text></Cell>}
          </View>
          {visible.map((l) => (
            <View key={l.key} style={[paper.tr, l.strong && { backgroundColor: COLORS.surfaceAlt }]}>
              <Cell flex={2.6}><Text style={[paper.td, l.strong && { fontWeight: '700' }]}>{l.label}</Text></Cell>
              {rs.map((r, i) => {
                let v = r[l.key];
                if (l.key === 'transfer_out' && v == null && !blocks[i].has_next_leg && r.status !== undefined) v = 0;
                if (l.key === 'difference' && r.status === 'pending') v = null;
                const bad = l.diff && r.status === 'mismatch';
                return (
                  <Cell key={blocks[i].id} flex={1.2} align="right">
                    <Text style={[paper.td, l.strong && { fontWeight: '700' }, bad && { color: FLAG.mismatch.color, fontWeight: '800' }]}>
                      {l.diff ? signed(v) : l.neg && v ? `(${money(v)})` : show(v)}
                    </Text>
                  </Cell>
                );
              })}
              {blocks.length > 1 && (
                <Cell flex={1.2} last align="right">
                  <Text style={[paper.td, { fontWeight: '700' }]}>
                    {l.key === 'difference' ? signed(totals?.status === 'pending' ? null : totals?.difference)
                      : l.neg ? (totals?.transfer_out ? `(${money(totals.transfer_out)})` : show(totals?.transfer_out))
                        : show(totals?.[l.key])}
                  </Text>
                </Cell>
              )}
            </View>
          ))}
          <View style={[paper.tr, { borderBottomWidth: 0 }]}>
            <Cell flex={2.6}><Text style={[paper.td, { fontWeight: '700' }]}>Result</Text></Cell>
            {rs.map((r, i) => (
              <Cell key={blocks[i].id} flex={1.2}>
                <View style={{ padding: 4, alignSelf: 'flex-end' }}><Flag status={r.status} small /></View>
                {r.status === 'pending' && <Text style={[paper.td, { paddingTop: 0, color: COLORS.muted, fontSize: 11 }]}>{r.reason}</Text>}
              </Cell>
            ))}
            {blocks.length > 1 && <Cell flex={1.2} last><View style={{ padding: 4, alignSelf: 'flex-end' }}>{totals && <Flag status={totals.status} small />}</View></Cell>}
          </View>
        </View>
      </ScrollView>
      {blocks.some((b) => (b.reconcile?.by_currency || []).length) && (
        <View style={{ marginTop: 12 }}>
          <Text style={{ fontSize: 14, fontWeight: '800', color: COLORS.text, marginBottom: 2 }}>By currency: what should be handed in</Text>
          <Text style={[styles.mono, { marginBottom: 6 }]}>
            Each foreign currency comes back as it was taken (AED 100 sold = AED 100 handed in), whatever its NPR value. NPR also carries the float paid out as change.
          </Text>
          {blocks.map((b, i) => (b.reconcile?.by_currency || []).length ? (
            <View key={b.id} style={{ marginBottom: 10 }}>
              <Text style={{ fontSize: 13, fontWeight: '700', color: COLORS.text }}>
                Crew {(b.legIndex ?? i) + 1}{b.sector ? ` \u00b7 ${b.sector.origin}-${b.sector.destination}` : ''}
              </Text>
              <ScrollView horizontal showsHorizontalScrollIndicator contentContainerStyle={{ flexGrow: 1 }}>
                <View style={[paper.table, { flexGrow: 1, minWidth: 560 }]}>
                  <View style={[paper.tr, paper.head]}>
                    <Cell><Text style={paper.th}>Currency</Text></Cell>
                    <Cell align="right"><Text style={paper.th}>Sold</Text></Cell>
                    <Cell flex={1.2} align="right"><Text style={paper.th}>Should hand in</Text></Cell>
                    <Cell align="right"><Text style={paper.th}>Counted</Text></Cell>
                    <Cell align="right"><Text style={paper.th}>Over / short</Text></Cell>
                    <Cell flex={0.8} align="right"><Text style={paper.th}>Rate</Text></Cell>
                    <Cell flex={1.1} last align="right"><Text style={paper.th}>In NPR</Text></Cell>
                  </View>
                  {b.reconcile.by_currency.map((c) => {
                    const bad = c.difference != null && Math.abs(c.difference) > 0.5;
                    return (
                      <View key={c.currency} style={[paper.tr, bad && { backgroundColor: 'rgba(176,0,32,0.05)' }]}>
                        <Cell><Text style={[paper.td, { fontWeight: '700' }]}>{c.currency}</Text></Cell>
                        <Cell align="right"><Text style={paper.td}>{money(c.sold)}</Text></Cell>
                        <Cell flex={1.2} align="right">
                          <Text style={[paper.td, { fontWeight: '700' }]}>{seesFloat || c.currency !== 'NPR' ? money(c.expected) : '\u2014'}</Text>
                          {c.currency === 'NPR' && seesFloat && Math.abs(c.expected - c.sold) > 0.5 && (
                            <Text style={[paper.td, { paddingTop: 0, fontSize: 11, color: COLORS.muted }]}>sales {money(c.sold)} {c.expected > c.sold ? '+' : '\u2212'} float {money(Math.abs(c.expected - c.sold))}</Text>
                          )}
                        </Cell>
                        <Cell align="right"><Text style={paper.td}>{c.counted == null ? 'not counted' : money(c.counted)}</Text></Cell>
                        <Cell align="right">
                          <Text style={[paper.td, bad && { color: FLAG.mismatch.color, fontWeight: '800' }]}>
                            {c.difference == null || (c.currency === 'NPR' && !seesFloat) ? '\u2014' : `${c.difference > 0 ? '+' : c.difference < 0 ? '\u2212' : ''}${money(Math.abs(c.difference))}`}
                          </Text>
                        </Cell>
                        <Cell flex={0.8} align="right"><Text style={paper.td}>{c.currency === 'NPR' ? '' : c.rate}</Text></Cell>
                        <Cell flex={1.1} last align="right">
                          <Text style={[paper.td, bad && { color: FLAG.mismatch.color }]}>
                            {c.difference_npr == null || (c.currency === 'NPR' && !seesFloat) ? '\u2014' : `${c.difference_npr > 0 ? '+' : c.difference_npr < 0 ? '\u2212' : ''}${money(Math.abs(c.difference_npr))}`}
                          </Text>
                        </Cell>
                      </View>
                    );
                  })}
                </View>
              </ScrollView>
            </View>
          ) : null)}
        </View>
      )}
      {seesFloat && blocks.length > 0 && (
        <View style={[paper.table, { marginTop: 10 }]}>
          <View style={[paper.tr, paper.head]}><Cell last><Text style={paper.th}>Trip check (whole round trip)</Text></Cell></View>
          {[
            ['Float issued by Inventory (Crew 1 opening)', show(tripOpen)],
            ['less float returned to Inventory (last closing)', tripClose == null ? '\u2014' : `(${money(tripClose)})`],
            ['plus all sales, in NPR', money(allSales)],
            ['= Cash that should be handed in', show(tripExpected)],
            ['Cash counted and handed in, all sectors', money(allCounted)],
            ['Over (+) / Short (−)', signed(tripDiff)],
          ].map(([k, v], i) => (
            <View key={k} style={[paper.tr, i === 5 && { borderBottomWidth: 0 }]}>
              <Cell flex={3}><Text style={[paper.td, i >= 3 && { fontWeight: '700' }]}>{k}</Text></Cell>
              <Cell flex={1.2} last align="right">
                <Text style={[paper.td, i >= 3 && { fontWeight: '700' }, i === 5 && tripDiff != null && Math.abs(tripDiff) > 0.5 && { color: FLAG.mismatch.color }]}>{v}</Text>
              </Cell>
            </View>
          ))}
          {!tripReady && <Text style={[styles.mono, { padding: 6 }]}>Shown once every sector has its floats and cash counts saved.</Text>}
        </View>
      )}
    </Card>
  );
}


/* ------------------------------------------------------------------ */
/* 7.19: an entry made without a connection, shown on this device      */
/* ------------------------------------------------------------------ */
const DENO_SUM = (counts) => Object.entries(counts || {}).reduce((t, [d, q]) => t + (Number(d) || 0) * (Number(q) || 0), 0);

function localReconcile(b) {
  const opening = Number(b.float_open_total || 0);
  const closing = Number(b.float_close_total || 0);
  const floatDiff = opening - closing;
  const sales = Number(b.auto?.total_npr || 0);
  const transfer = b.transfer_out ?? b.reconcile?.transfer_out ?? null;
  const expected = floatDiff + sales - Number(transfer || 0);
  const collected = Number(b.total_collected || 0);
  const difference = Math.round((collected - expected) * 100) / 100;
  const counted = !!b.saved?.collection;
  const floats = !!b.saved?.float_open && !!b.saved?.float_close;
  const waitNext = !!b.has_next_leg && transfer == null;
  const status = !counted || !floats || waitNext ? 'pending' : Math.abs(difference) <= 0.5 ? 'match' : 'mismatch';
  // 7.24: the same statement by currency, as on the server.
  const sold = {}; const rates = {};
  (b.auto?.lines || []).forEach((l) => { sold[l.currency] = (sold[l.currency] || 0) + Number(l.amount || 0); rates[l.currency] = rates[l.currency] || Number(l.rate || 1); });
  const got = counted ? { NPR: DENO_SUM(b.npr_collect || {}) } : {};
  if (counted) (b.fcy_collect || []).forEach((x) => { got[x.currency] = (got[x.currency] || 0) + Number(x.amount || 0); rates[x.currency] = rates[x.currency] || Number(x.rate || 0); });
  const curs = ['NPR', ...[...new Set([...Object.keys(sold), ...Object.keys(got)])].filter((c) => c !== 'NPR').sort()];
  const byCurrency = curs.map((c) => {
    const exp = c === 'NPR' ? floatDiff + (sold.NPR || 0) - Number(transfer || 0) : (sold[c] || 0);
    const cnt = counted ? (got[c] || 0) : null;
    const diff = cnt == null ? null : Math.round((cnt - exp) * 100) / 100;
    const rate = c === 'NPR' ? 1 : (rates[c] || 0);
    return { currency: c, sold: sold[c] || 0, expected: exp, counted: cnt, difference: diff, rate, difference_npr: diff == null ? null : Math.round(diff * rate * 100) / 100 };
  });
  return {
    by_currency: byCurrency,
    opening, closing, float_difference: floatDiff, sales_npr: sales, transfer_out: transfer, expected, collected, difference, status,
    reason: !counted ? 'The cash sales collection has not been counted and saved yet.'
      : !floats ? 'The opening and closing floating cash are not both saved yet.'
        : waitNext ? "Waiting for Crew 2's opening balance (the float handed over for the return sector)."
          : status === 'match' ? 'Matches.' : 'Does not match.',
  };
}

function applyLocally(data, block, section, denominations, fcy, user, used, cart, remarks) {
  if (!data) return data;
  const now = new Date().toISOString();
  // One block per sector; a crew member's own count is part of it (7.21).
  const existing = data.blocks.find((b) => b.crew_account === 'SECTOR');
  const pending = (data.pending_crew || []).find((p) => p.crew_account === 'SECTOR');
  const base = existing || { ...(pending || block), crew_account: 'SECTOR', id: 'local-SECTOR' };
  const b = { ...base, saved: { ...(base.saved || {}) }, editable: { ...(base.editable || {}) }, pending_upload: true };
  const fcyNprOfLines = (lines) => Math.round((lines || []).reduce((t, x) => t + Number(x.amount || 0) * Number(x.rate || 0), 0) * 100) / 100;
  if ((section === 'float_open' || section === 'float_close') && cart) {
    // 7.24: this cart's float; the sector float is the carts added up once all are in.
    const cf = { ...(b.cart_floats || block.cart_floats || {}) };
    const per = { ...(cf[String(cart)] || {}) };
    per[section] = {
      ...(per[section] || {}), denominations, fcy: fcy || [], used: section === 'float_close' ? used || {} : {},
      npr_total: DENO_SUM(denominations), fcy_npr: fcyNprOfLines(fcy), total: DENO_SUM(denominations) + fcyNprOfLines(fcy),
      saved: true, editable: false, by: user.employee_id, at: now, remarks: remarks || null,
    };
    cf[String(cart)] = per;
    b.cart_floats = cf;
    const carts = b.carts || block.carts || [];
    if (carts.length && carts.every((c) => cf[String(c)]?.[section]?.saved)) {
      const notes = {};
      carts.forEach((c) => Object.entries(cf[String(c)][section].denominations || {}).forEach(([d, q]) => { notes[d] = (notes[d] || 0) + Number(q || 0); }));
      b[section] = notes;
      b[`${section}_fcy`] = carts.flatMap((c) => cf[String(c)][section].fcy || []);
      b[`${section}_total`] = carts.reduce((t, c) => t + Number(cf[String(c)][section].total || 0), 0);
      b[`${section}_by`] = user.employee_id;
      b[`${section}_at`] = now;
      b.saved[section] = true;
    }
  } else if (section === 'float_open' || section === 'float_close') {
    b[section] = denominations;
    b[`${section}_fcy`] = fcy || [];
    b[`${section}_total`] = DENO_SUM(denominations) + fcyNprOfLines(fcy);
    if (section === 'float_close') b.float_close_used = used || {};
    b[`${section}_by`] = user.employee_id;
    b[`${section}_at`] = now;
    b.saved[section] = true;
    b.editable[section] = false;
  } else {
    const who = ['crew', 'crew_supervisor'].includes(user.role) ? user.employee_id : (block.countFor || block.crew_account || 'OFFICE');
    const nprTotal = DENO_SUM(denominations);
    const fcyNpr = Math.round((fcy || []).reduce((t, x) => t + Number(x.amount || 0) * Number(x.rate || 0), 0) * 100) / 100;
    const expected = [...(b.expected_counts || [])];
    if (!expected.some((e) => e.crew_account === who)) expected.push({ crew_account: who, crew_name: block.crew_name || who, auto: null });
    const auto = expected.find((e) => e.crew_account === who)?.auto || { lines: [], total_npr: 0, transactions: 0 };
    const total = Math.round((nprTotal + fcyNpr) * 100) / 100;
    const mine = {
      crew_account: who, crew_name: block.crew_name || who, npr_collect: denominations, npr_total: nprTotal,
      fcy_collect: fcy || [], fcy_npr_total: fcyNpr, total, auto, difference: Math.round((total - Number(auto.total_npr || 0)) * 100) / 100,
      saved_by: user.employee_id, saved_at: now, pending_upload: true,
    };
    const counts = [...(b.contributions || []).filter((c) => c.crew_account !== who), mine];
    b.contributions = counts;
    b.expected_counts = expected.map((e) => ({ ...e, counted: counts.some((c) => c.crew_account === e.crew_account) }));
    b.waiting_count_from = b.expected_counts.filter((e) => !e.counted && Number(e.auto?.total_npr || 0) > 0)
      .map((e) => ({ crew_account: e.crew_account, crew_name: e.crew_name }));
    b.collection_complete = !b.waiting_count_from.length;
    if (who === user.employee_id) b.my_count = mine;
    // The sector's collection is the sum of the counts.
    const notes = {};
    counts.forEach((c) => Object.entries(c.npr_collect || {}).forEach(([d, q]) => { notes[d] = (notes[d] || 0) + Number(q || 0); }));
    b.npr_collect = notes;
    b.npr_total = DENO_SUM(notes);
    b.fcy_collect = counts.flatMap((c) => c.fcy_collect || []);
    b.fcy_npr_total = Math.round(counts.reduce((t, c) => t + Number(c.fcy_npr_total || 0), 0) * 100) / 100;
    if (b.collection_complete) {
      b.total_collected = Math.round((b.npr_total + b.fcy_npr_total) * 100) / 100;
      b.collected_from = 'counted';
      b.saved.collection = true;
    }
    b.net_cash = Math.round((Number(b.total_collected || 0) - Number(b.commission || 0)) * 100) / 100;
    b.collection_by = counts.map((c) => c.crew_account).join(', ');
    b.collection_at = now;
  }
  b.reconcile = localReconcile(b);
  const blocks = existing ? data.blocks.map((x) => (x.crew_account === b.crew_account ? b : x)) : [...data.blocks, b];
  const pendingCrew = (data.pending_crew || []).filter((p) => p !== pending);
  const all = blocks.concat(pendingCrew);
  const sum = (k) => Math.round(all.reduce((t, x) => t + Number(x[k] || 0), 0) * 100) / 100;
  const recs = all.map((x) => x.reconcile || localReconcile(x));
  const rt = {
    float_difference: recs.reduce((t, r) => t + Number(r.float_difference || 0), 0),
    sales_npr: recs.reduce((t, r) => t + Number(r.sales_npr || 0), 0),
    expected: recs.reduce((t, r) => t + Number(r.expected || 0), 0),
    collected: recs.reduce((t, r) => t + Number(r.collected || 0), 0),
  };
  rt.difference = Math.round((rt.collected - rt.expected) * 100) / 100;
  rt.status = recs.some((r) => r.status === 'pending') ? 'pending' : recs.every((r) => r.status === 'match') ? 'match' : 'mismatch';
  if (!data.sees_float) {
    Object.assign(rt, { float_difference: null, expected: null, difference: null });
    b.reconcile = { ...b.reconcile, opening: null, closing: null, float_difference: null, expected: null, difference: null };
  }
  return {
    ...data, blocks, pending_crew: pendingCrew,
    totals: { ...data.totals, collected: sum('total_collected'), net_cash: sum('net_cash'), reconcile: rt,
      float_open: data.sees_float ? sum('float_open_total') : 0, float_close: data.sees_float ? sum('float_close_total') : 0 },
  };
}


/* 7.19: Crew 1 = outbound leg, Crew 2 = return leg. */
function legTitle(flight, index) {
  const way = flight.direction === 'RETURN' ? 'return' : 'outbound';
  return `Crew ${index + 1} \u2014 ${flight.origin}\u2192${flight.destination} (${way})`;
}

function combineSheets(sheets) {
  const first = sheets[0];
  if (sheets.length === 1) return first;
  const add = (k) => Math.round(sheets.reduce((t, x) => t + Number(x.totals?.[k] || 0), 0) * 100) / 100;
  const recs = sheets.map((x) => x.totals?.reconcile || {});
  const rsum = (k) => (recs.some((r) => r[k] == null) ? null : Math.round(recs.reduce((t, r) => t + Number(r[k] || 0), 0) * 100) / 100);
  const reconcile = {
    float_difference: rsum('float_difference'), sales_npr: rsum('sales_npr'), expected: rsum('expected'),
    collected: rsum('collected'), difference: rsum('difference'),
    transfer_out: recs.some((r) => r.transfer_out != null) ? Math.round(recs.reduce((t, r) => t + Number(r.transfer_out || 0), 0) * 100) / 100 : null,
    status: recs.some((r) => r.status === 'pending') ? 'pending' : recs.every((r) => r.status === 'match') ? 'match' : 'mismatch',
  };
  const status = sheets.every((x) => x.status === 'APPROVED') ? 'APPROVED' : sheets.some((x) => x.status === 'APPROVED') ? 'PARTLY_APPROVED' : first.status;
  return {
    ...first,
    status,
    sheet_id: sheets.find((x) => x.sheet_id)?.sheet_id || null,
    sn: sheets.map((x) => x.sn).filter(Boolean).join(' / ') || null,
    approved_by: sheets.map((x) => x.approved_by).filter(Boolean).join(' / ') || null,
    approved_at: sheets.map((x) => x.approved_at).filter(Boolean).sort().pop() || null,
    approval_remarks: sheets.map((x) => x.approval_remarks).filter(Boolean).join(' / ') || null,
    all_uploaded: sheets.every((x) => x.all_uploaded),
    waiting_for: [...new Set(sheets.flatMap((x) => x.waiting_for || []))],
    alerts: sheets.flatMap((x) => x.alerts || []),
    events: sheets.flatMap((x) => x.events || []).sort((a, b) => String(b.at).localeCompare(String(a.at))),
    may_fill: sheets.some((x) => x.may_fill),
    may_approve: sheets.some((x) => x.may_approve),
    totals: {
      ...first.totals, reconcile,
      float_open: add('float_open'), float_close: add('float_close'), collected: add('collected'),
      commission: add('commission'), net_cash: add('net_cash'), system_npr_value: add('system_npr_value'),
    },
  };
}
