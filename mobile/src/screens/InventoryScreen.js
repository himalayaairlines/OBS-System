import React, { useCallback, useEffect, useState } from 'react';
import { Platform, Pressable, ScrollView, View } from 'react-native';
import { Text, TextInput } from '../text';

import * as FileSystem from 'expo-file-system/legacy';
import * as Sharing from 'expo-sharing';

import { api, downloadReport, uploadFile } from '../api';
import { usePaged } from '../paging';
import { confirm } from '../dialog';
import { COLORS, MONTHS, npr, styles, todayString } from '../theme';
import SealFields, { placeLabel } from './SealFields';
import ListExport from './ListExport';
import { AdminDelete, AdminEditFlight } from './AdminActions';
import {
  Banner, Button, CalendarModal, Card, Chip, Field, FrozenTable, KeyValue, Notice, OptionModal,
  PageHeader, Pagination, Pill, SearchBar, SectionTitle, Select,
  RemarkLine,
} from '../ui';

const TABS = [
  { key: 'flights', label: 'Flights' },
  { key: 'products', label: 'Products' },
  { key: 'load', label: 'Load' },
  { key: 'groups', label: 'Crew assignment' },
  { key: 'bundles', label: 'Bundles' },
  { key: 'register', label: 'Daily register' },
  { key: 'seals', label: 'Seal detail' },
];

export default function InventoryScreen({ user }) {
  const canBundle = user.permissions?.includes('bundles');
  const [tab, setTab] = useState('flights');
  const [message, setMessage] = useState(null);

  const tabs = TABS.filter((t) => t.key !== 'bundles' || canBundle);

  return (
    <ScrollView style={styles.screen} contentContainerStyle={styles.scroll}>
      <PageHeader
        title="Inventory Operations"
        description="Create flights, load the trolley from main inventory, and assign the crew to each sector."
      />
      <View style={[styles.wrap, { marginBottom: 14 }]}>
        {tabs.map((item) => (
          <Chip key={item.key} label={item.label} active={tab === item.key} onPress={() => setTab(item.key)} />
        ))}
      </View>
      {message && <Notice message={message} />}

      {tab === 'flights' && <FlightsTab notify={setMessage} user={user} />}
      {tab === 'products' && <ProductsTab notify={setMessage} user={user} />}
      {tab === 'load' && <LoadTab notify={setMessage} />}
      {tab === 'groups' && <GroupsTab notify={setMessage} user={user} />}
      {tab === 'bundles' && canBundle && <BundlesTab notify={setMessage} user={user} />}
      {tab === 'register' && <RegisterTab notify={setMessage} user={user} />}
      {tab === 'seals' && <SealTab />}
    </ScrollView>
  );
}

/* ------------------------------- flights ------------------------------- */
function FlightsTab({ notify, user }) {
  // 7.24: the administrator edits or removes any flight, with remarks.
  const isAdmin = (user?.permissions || []).includes('users');
  // Trips accumulate every day, so the list is paged on the server.
  const [tripStatus, setTripStatus] = useState('');
  // 7.24: the same period filter as the Sales page; opens on today.
  const now = new Date();
  const [tf, setTf] = useState({ year: now.getFullYear(), month: now.getMonth() + 1, day: now.getDate(), destination: '', flight: '' });
  const [tfPicker, setTfPicker] = useState(null);
  const [tfCalendar, setTfCalendar] = useState(false);
  const [stations, setStations] = useState([]);
  const tripQuery = [
    tripStatus && `status=${tripStatus}`, tf.year && `year=${tf.year}`, tf.month && `month=${tf.month}`, tf.day && `day=${tf.day}`,
    tf.destination && `destination=${tf.destination}`, tf.flight.trim() && `flight_number=${encodeURIComponent(tf.flight.trim())}`,
  ].filter(Boolean).join('&');
  const trips = usePaged(`/trips${tripQuery ? `?${tripQuery}` : ''}`);
  useEffect(() => {
    api('/trips').then((list) => setStations([...new Set((list || []).flatMap((t) => t.legs.flatMap((l) => [l.origin, l.destination])))].sort()))
      .catch(() => {});
  }, []);
  const isoOf = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const setTfDay = (d) => setTf((f) => ({ ...f, year: d.getFullYear(), month: d.getMonth() + 1, day: d.getDate() }));
  const shiftTf = (n) => {
    const base = tf.day && tf.month ? new Date(tf.year, tf.month - 1, tf.day) : new Date();
    base.setDate(base.getDate() + n);
    setTfDay(base);
  };
  const [form, setForm] = useState({
    flight_number: '', flight_date: todayString(), origin: '', destination: '',
    trip_type: 'ONE_WAY', return_flight_number: '', return_flight_date: '',
    departure_time: '', return_departure_time: '',
  });
  // 7.22: the scheduled departure time of a leg, set or corrected from the list.
  const [timeEdit, setTimeEdit] = useState(null);

  async function saveTime(leg, value) {
    try {
      await api(`/flights/${leg.id}/departure-time`, { method: 'PUT', body: { departure_time: value.trim() || null } });
      setTimeEdit(null);
      trips.reload();
    } catch (error) {
      notify({ tone: 'danger', text: error.message });
    }
  }
  const [calendar, setCalendar] = useState(null);

  const load = trips.reload;

  async function create() {
    try {
      // 7.18: the same flight number may fly twice on one day. Ask, so a
      // double tap does not create a second flight by mistake.
      const number = form.flight_number.trim().toUpperCase();
      const same = (await api('/flights')).filter((f) => f.flight_number === number && f.flight_date === form.flight_date);
      if (same.length) {
        const sure = await confirm({
          title: `${number} already flies on ${form.flight_date}`,
          message: `There ${same.length === 1 ? 'is already 1 flight' : `are already ${same.length} flights`} ${number} on this date `
            + `(${same.map((f) => `${f.origin}\u2192${f.destination}`).join(', ')}). Create another one?`,
          confirmText: 'Create another flight',
        });
        if (!sure) return;
      }
      await api('/flights', {
        method: 'POST',
        body: {
          ...form,
          return_flight_number: form.trip_type === 'ROUND_TRIP' ? form.return_flight_number || form.flight_number : null,
          return_flight_date: form.trip_type === 'ROUND_TRIP' ? form.return_flight_date || form.flight_date : null,
        },
      });
      notify({
        tone: 'success',
        text: form.trip_type === 'ROUND_TRIP'
          ? 'Round trip created as two sectors. Assign the iPad, then the crew enter their own names on board.'
          : 'Flight created.',
      });
      setForm({ ...form, flight_number: '', origin: '', destination: '', return_flight_number: '', departure_time: '', return_departure_time: '' });
      setTfDay(new Date(`${form.flight_date}T00:00:00`));   // show the day of the new flight
      load();
    } catch (error) {
      notify({ tone: 'danger', text: error.message });
    }
  }

  return (
    <>
      <Card>
        <SectionTitle
          title="New flight"
          description="Aircraft registration and PAX load are entered later by the crew."
        />
        <Field
          label="Flight number"
          value={form.flight_number}
          onChangeText={(v) => setForm({ ...form, flight_number: v })}
          autoCapitalize="characters"
          placeholder="H9-123"
        />
        <Select label="Flight date" valueLabel={form.flight_date} onPress={() => setCalendar('flight_date')} />
        <Field
          label="Departure time (HH:MM)"
          value={form.departure_time}
          onChangeText={(v) => setForm({ ...form, departure_time: v.replace(/[^0-9:]/g, '').slice(0, 5) })}
          placeholder="07:30"
          hint="Scheduled departure. Used for Morning / Day / Night on the dashboard."
        />
        <View style={[styles.row, styles.gap8]}>
          <Field
            label="Origin"
            value={form.origin}
            onChangeText={(v) => setForm({ ...form, origin: v })}
            autoCapitalize="characters"
            placeholder="KTM"
            style={{ flex: 1 }}
          />
          <Field
            label="Destination"
            value={form.destination}
            onChangeText={(v) => setForm({ ...form, destination: v })}
            autoCapitalize="characters"
            placeholder="DXB"
            style={{ flex: 1 }}
          />
        </View>

        <Text style={styles.label}>Trip type</Text>
        <View style={[styles.wrap, { marginBottom: 12 }]}>
          <Chip label="One way" active={form.trip_type === 'ONE_WAY'} onPress={() => setForm({ ...form, trip_type: 'ONE_WAY' })} />
          <Chip label="Round trip" active={form.trip_type === 'ROUND_TRIP'} onPress={() => setForm({ ...form, trip_type: 'ROUND_TRIP' })} />
        </View>

        {form.trip_type === 'ROUND_TRIP' && (
          <>
            <Field
              label="Return flight number"
              value={form.return_flight_number}
              onChangeText={(v) => setForm({ ...form, return_flight_number: v })}
              autoCapitalize="characters"
              placeholder="H9-124"
              hint="Leave blank to reuse the outbound number."
            />
            <Select
              label="Return date"
              valueLabel={form.return_flight_date || form.flight_date}
              onPress={() => setCalendar('return_flight_date')}
            />
            <Field
              label="Return departure time (HH:MM)"
              value={form.return_departure_time}
              onChangeText={(v) => setForm({ ...form, return_departure_time: v.replace(/[^0-9:]/g, '').slice(0, 5) })}
              placeholder="14:10"
            />
            <Banner
              tone="info"
              message={`The return sector is created automatically as ${form.destination || 'DEST'}→${form.origin || 'ORIGIN'}. The same iPad works both sectors, and the crew working the way back enter their own names.`}
            />
          </>
        )}

        <Button
          title="Create flight"
          onPress={create}
          disabled={!form.flight_number || !form.origin || !form.destination}
        />
      </Card>

      <Card>
        <SectionTitle
          title="Scheduled trips"
          description="A round trip is one trip with two legs, loaded once and reconciled once."
        />
        <View style={[styles.wrap, styles.gap8, { marginBottom: 10, alignItems: 'center' }]}>
          <Button title={'\u2039 Previous day'} small tone="ghost" onPress={() => shiftTf(-1)} />
          <Button title={tf.day ? `${tf.day} ${MONTHS[tf.month - 1]?.slice(0, 3)} ${tf.year}` : 'Pick a date'} small tone="secondary" onPress={() => setTfCalendar(true)} />
          <Button title={'Next day \u203a'} small tone="ghost" onPress={() => shiftTf(1)} />
          <Button title="Today" small tone="ghost" onPress={() => setTfDay(new Date())} />
          {!!tf.day && <Button title="Whole month" small tone="ghost" onPress={() => setTf({ ...tf, day: '' })} />}
        </View>
        <View style={[styles.wrap, styles.gap8, { marginBottom: 10 }]}>
          <Select label="Year" valueLabel={tf.year ? String(tf.year) : 'All'} onPress={() => setTfPicker('year')} style={{ flex: 1, minWidth: 100, marginBottom: 0 }} />
          <Select label="Month" valueLabel={tf.month ? MONTHS[tf.month - 1] : 'All'} onPress={() => setTfPicker('month')} style={{ flex: 1, minWidth: 100, marginBottom: 0 }} />
          <Select label="Day" valueLabel={tf.day ? String(tf.day) : 'All'} onPress={() => setTfPicker('day')} style={{ flex: 1, minWidth: 80, marginBottom: 0 }} />
          <Select label="Destination" valueLabel={tf.destination || 'All'} onPress={() => setTfPicker('destination')} style={{ flex: 1, minWidth: 110, marginBottom: 0 }} />
          <View style={{ flex: 1, minWidth: 120 }}>
            <Field label="Flight no." value={tf.flight} onChangeText={(v) => setTf({ ...tf, flight: v })} placeholder="H9" autoCapitalize="characters" style={{ marginBottom: 0 }} />
          </View>
        </View>
        <View style={[styles.wrap, { marginBottom: 8 }]}>
          {[['', 'All'], ['OPEN', 'Open'], ['FLOWN', 'Flown'], ['CLOSED', 'Closed']].map(([value, label]) => (
            <Chip key={label} label={label} active={tripStatus === value} onPress={() => setTripStatus(value)} />
          ))}
        </View>
        {!!trips.error && <Banner tone="danger" message={trips.error} />}
        <ListExport title="Scheduled trips" endpoint={`/trips${tripQuery ? `?${tripQuery}` : ''}`} columns={[
          { label: 'Date', value: (t) => t.flight_date }, { label: 'Route', value: (t) => t.route },
          { label: 'Flights', value: (t) => t.flight_numbers }, { label: 'Round trip', value: (t) => (t.round_trip ? 'Yes' : 'No') },
          { label: 'Status', value: (t) => t.status },
        ]} />
        {trips.items.map((trip) => (
          <View key={trip.root_id} style={styles.listRow}>
            <View style={styles.rowBetween}>
              <Text style={{ fontSize: 14, fontWeight: '600' }}>{trip.route}</Text>
              <View style={[styles.row, styles.gap8]}>
                {trip.round_trip && <Pill label="ROUND TRIP" tone="info" />}
                <Pill
                  label={trip.status}
                  tone={trip.status === 'OPEN' ? 'success' : trip.status === 'CLOSED' ? 'muted' : 'warning'}
                />
              </View>
            </View>
            <Text style={styles.mono}>{trip.flight_date} · {trip.flight_numbers}</Text>
            {!!trip.device_status && !!Object.keys(trip.device_status).length && (
              <View style={[styles.wrap, { marginTop: 4 }]}>
                {Object.entries(trip.device_status).map(([device, state]) => (
                  <Pill key={device} label={`${device}: ${state}`} tone={state === 'FINISHED WHOLE FLIGHT' ? 'success' : 'muted'} />
                ))}
              </View>
            )}
            {trip.legs.map((leg) => (
              <View key={leg.id} style={[styles.row, { gap: 8, alignItems: 'center', flexWrap: 'wrap', marginTop: 2 }]}>
                <Text style={styles.mono}>
                  {'   '}{leg.direction === 'OUTBOUND' ? 'Going  ' : 'Return '}
                  {leg.flight_number} {leg.origin}→{leg.destination} · dep {leg.departure_time || '—'} ·
                  {' '}{leg.duty_group_size ? `${leg.duty_group_size} crew on board` : 'crew not entered yet'} ·
                  {' '}{leg.aircraft_type || 'aircraft pending'} · PAX {leg.passengers || '—'}
                </Text>
                {isAdmin && <AdminEditFlight leg={leg} onMessage={notify} onDone={() => trips.reload()} />}
                {timeEdit?.id === leg.id ? (
                  <>
                    <TextInput
                      value={timeEdit.value}
                      onChangeText={(v) => setTimeEdit({ id: leg.id, value: v.replace(/[^0-9:]/g, '').slice(0, 5) })}
                      placeholder="HH:MM"
                      placeholderTextColor={COLORS.faint}
                      accessibilityLabel={`Departure time of ${leg.flight_number} ${leg.origin}-${leg.destination}`}
                      style={[styles.input, { width: 80, paddingVertical: 4, marginBottom: 0 }]}
                    />
                    <Button title="Save" small onPress={() => saveTime(leg, timeEdit.value)} />
                    <Button title="Cancel" small tone="ghost" onPress={() => setTimeEdit(null)} />
                  </>
                ) : (
                  <Button title={leg.departure_time ? 'Change time' : 'Set time'} small tone="ghost"
                    onPress={() => setTimeEdit({ id: leg.id, value: leg.departure_time || '' })} />
                )}
              </View>
            ))}
            {isAdmin && (
              <AdminDelete
                title={trip.round_trip ? 'Delete trip' : 'Delete flight'}
                what={`${trip.route} · ${trip.flight_numbers} · ${trip.flight_date}: the ${trip.round_trip ? 'two sectors' : 'flight'} with every sale, load, stock return, form and cash sheet on ${trip.round_trip ? 'them' : 'it'}. What the trolley still holds goes back to the warehouse.`}
                endpoint={`/admin/flights/${trip.root_id}/delete`}
                onMessage={notify}
                onDone={() => trips.reload()}
              />
            )}
          </View>
        ))}
        {!trips.items.length && !trips.loading && <Text style={styles.empty}>No trips in this period.</Text>}
        <Pagination pager={trips} label="trips" />
      </Card>

      <CalendarModal
        visible={tfCalendar}
        title="Trips of the day"
        value={tf.day && tf.month ? isoOf(new Date(tf.year, tf.month - 1, tf.day)) : isoOf(new Date())}
        onSelect={(v) => { if (v) setTfDay(new Date(`${v}T00:00:00`)); setTfCalendar(false); }}
        onClose={() => setTfCalendar(false)}
      />
      <OptionModal
        visible={!!tfPicker}
        title={{ year: 'Year', month: 'Month', day: 'Day', destination: 'Destination' }[tfPicker] || ''}
        options={tfPicker === 'year'
          ? [{ value: '', label: 'All years' }, ...Array.from({ length: 4 }, (_, i) => now.getFullYear() + 1 - i).map((y) => ({ value: y, label: String(y) }))]
          : tfPicker === 'month'
            ? [{ value: '', label: 'All months' }, ...MONTHS.map((m, i) => ({ value: i + 1, label: m }))]
            : tfPicker === 'day'
              ? [{ value: '', label: 'All days' }, ...Array.from({ length: 31 }, (_, i) => ({ value: i + 1, label: String(i + 1) }))]
              : [{ value: '', label: 'All destinations' }, ...stations.map((c) => ({ value: c, label: c }))]}
        selectedValue={tf[tfPicker]}
        onSelect={(v) => {
          if (tfPicker === 'year') setTf({ ...tf, year: v, ...(v ? {} : { month: '', day: '' }) });
          else if (tfPicker === 'month') setTf({ ...tf, month: v, ...(v ? {} : { day: '' }) });
          else setTf({ ...tf, [tfPicker]: v });
          setTfPicker(null);
        }}
        onClose={() => setTfPicker(null)}
      />

      <CalendarModal
        visible={!!calendar}
        title="Select date"
        value={form[calendar] || todayString()}
        onSelect={(value) => setForm({ ...form, [calendar]: value })}
        onClose={() => setCalendar(null)}
      />
    </>
  );
}

/* --------------------------------- load -------------------------------- */
function LoadTab({ notify }) {
  const [trips, setTrips] = useState([]);
  const [stock, setStock] = useState([]);
  const [flightId, setFlightId] = useState(null);
  const [picker, setPicker] = useState(false);
  const [lines, setLines] = useState({});
  const [inventory, setInventory] = useState([]);
  const [search, setSearch] = useState('');
  // 7.18: what to load, from earlier trips to the same station (editable).
  const [plan, setPlan] = useState(null);
  // 7.21: the warehouse seal number of each case on the trolley, case 1 first.
  const [seals, setSeals] = useState(['', '', '']);
  // 7.24: the trip has two carts, loaded separately.
  const [cartNo, setCartNo] = useState(1);
  const cartLoaded = (row, n) => (row ? (row.carts ? Number(row.carts[String(n)]?.loaded || 0) : (n === 1 ? Number(row.loaded_quantity || 0) : 0)) : 0);
  const fillLines = (rows, n) => {
    const initial = {};
    rows.forEach((row) => { initial[row.product_id] = String(cartLoaded(row, n)); });
    setLines(initial);
  };

  useEffect(() => {
    (async () => {
      try {
        const [t, m] = await Promise.all([api('/trips'), api('/main-inventory')]);
        const open = t.filter((x) => x.status === 'OPEN');
        setTrips(open);
        setStock(m);
        // A round trip is loaded once, against its outbound leg.
        setFlightId((current) => current ?? open[0]?.root_id ?? null);
      } catch (error) {
        notify({ tone: 'danger', text: error.message });
      }
    })();
  }, [notify]);

  useEffect(() => {
    if (!flightId) return;
    (async () => {
      const rows = await api(`/inventory/${flightId}`);
      setInventory(rows);
      setCartNo(1);
      fillLines(rows, 1);
      try { setPlan(await api(`/stock-plan/${flightId}`)); } catch { setPlan(null); }
      try {
        const sealed = await api(`/seals/${flightId}`);
        const byCase = sealed.seals || [];
        const n = Math.max(1, ...byCase.map((x) => x.case_no));
        setSeals(Array.from({ length: Math.max(3, n) }, (_, i) => byCase.find((x) => x.case_no === i + 1)?.warehouse_seal || ''));
      } catch { setSeals(['', '', '']); }
    })();
  }, [flightId]);

  const planFor = (id) => plan?.lines?.find((l) => l.product_id === id);
  // 7.24: standard load plans per route / aircraft, per cart.
  const [planForm, setPlanForm] = useState(null);

  function applyPlan(p) {
    const next = {};
    stock.forEach((item) => { next[item.product_id] = '0'; });
    p.lines.filter((l) => l.cart === cartNo).forEach((l) => { next[l.product_id] = String(l.quantity); });
    setLines(next);
    notify({ tone: 'info', text: `"${p.name}" filled in for Cart ${cartNo}. Check the quantities, then press Save load.` });
  }

  async function savePlan() {
    const other = cartNo === 1 ? 2 : 1;
    const planLines = [];
    stock.forEach((item) => {
      const mine = Number(lines[item.product_id] || 0);
      const theirs = cartLoaded(inventory.find((i) => i.product_id === item.product_id), other);
      if (mine > 0) planLines.push({ product_id: item.product_id, cart: cartNo, quantity: mine });
      if (theirs > 0) planLines.push({ product_id: item.product_id, cart: other, quantity: theirs });
    });
    try {
      await api('/load-plans', { method: 'PUT', body: { name: planForm.name.trim(), route: planForm.route || '*', aircraft_type: planForm.aircraft || '*', lines: planLines } });
      setPlan(await api(`/stock-plan/${flightId}`));
      setPlanForm(null);
      notify({ tone: 'success', text: 'Load plan saved. It is offered on every trip of that route and aircraft.' });
    } catch (error) {
      notify({ tone: 'danger', text: error.message });
    }
  }

  async function deletePlan(p) {
    const sure = await confirm({ title: `Remove the load plan "${p.name}"?`, message: 'Loads already saved are not changed.', confirmText: 'Remove', tone: 'danger' });
    if (!sure) return;
    try { await api(`/load-plans/${p.id}`, { method: 'DELETE' }); setPlan(await api(`/stock-plan/${flightId}`)); } catch (error) { notify({ tone: 'danger', text: error.message }); }
  }

  function applySuggestion() {
    if (!plan) return;
    const next = { ...lines };
    plan.lines.forEach((l) => { if (l.recommended > 0) next[l.product_id] = String(Math.min(l.recommended, l.warehouse + Number(inventory.find((i) => i.product_id === l.product_id)?.loaded_quantity || 0))); });
    setLines(next);
    notify({ tone: 'info', text: 'The suggested quantities are filled in. Change any of them, then press Save load.' });
  }

  async function saveStandard() {
    if (!plan) return;
    const sure = await confirm({
      title: `Save as the standard load for ${plan.station}?`,
      message: `Next time a trip to ${plan.station} is loaded, these quantities are suggested instead of the average. Products left at 0 are not part of it.`,
      confirmText: 'Save standard load',
    });
    if (!sure) return;
    try {
      await api(`/stock-plan/station/${encodeURIComponent(plan.station)}`, {
        method: 'PUT',
        body: { lines: plan.lines.map((l) => ({ product_id: l.product_id, quantity: Number(lines[l.product_id] || 0) > 0 ? Number(lines[l.product_id]) : null })) },
      });
      setPlan(await api(`/stock-plan/${flightId}`));
      notify({ tone: 'success', text: `Standard load for ${plan.station} saved.` });
    } catch (error) {
      notify({ tone: 'danger', text: error.message });
    }
  }

  async function save() {
    try {
      const rows = await api('/inventory/load', {
        method: 'POST',
        body: {
          flight_id: flightId,
          cart: cartNo,
          lines: stock.map((item) => ({
            product_id: item.product_id,
            loaded_quantity: Number(lines[item.product_id] || 0),
          })).filter((line) => line.loaded_quantity > 0
            || inventory.some((i) => i.product_id === line.product_id)),
          // FWD and AFT are entered on the Seal detail tab: null leaves them as they are.
          seals: seals.map((x, i) => (i < 2 ? null : x.trim())),
        },
      });
      setInventory(rows);
      fillLines(rows, cartNo);
      setStock(await api('/main-inventory'));
      const sealText = seals.map((x, i) => (i >= 2 && x.trim() ? `${placeLabel(i + 1)} ${x.trim()}` : '')).filter(Boolean);
      notify({ tone: 'success', text: `Cart ${cartNo} loaded. Main inventory has been adjusted automatically.${sealText.length ? ` Warehouse seals saved with ${trip ? trip.route : 'the trip'}: ${sealText.join(' · ')}.` : ''}` });
    } catch (error) {
      notify({ tone: 'danger', text: error.message });
    }
  }

  const trip = trips.find((t) => t.root_id === flightId);

  return (
    <>
      <Card>
        <SectionTitle
          title="Load the trolley"
          description="Quantities are drawn from main inventory as soon as you save."
          right={<Button title="Save load" onPress={save} disabled={!flightId} />}
        />
        <Select
          label="Trip"
          valueLabel={trip ? `${trip.route} · ${trip.flight_numbers} · ${trip.flight_date}` : null}
          placeholder="Select the trip to load"
          onPress={() => setPicker(true)}
        />
        {!!flightId && (
          <View style={{ padding: 12, borderRadius: 10, backgroundColor: COLORS.surfaceAlt, marginBottom: 10 }}>
            <Text style={{ fontSize: 14, fontWeight: '700', color: COLORS.text }}>Warehouse seal (OBS team)</Text>
            <Text style={[styles.mono, { marginBottom: 4 }]}>The pouch seal is saved with the load. FWD and AFT seals are entered separately on the Seal detail tab.</Text>
            <SealFields values={seals} onChange={setSeals} placeholder="e.g. 157527" labelPrefix="Warehouse seal" hide={[0, 1]} />
          </View>
        )}
        {!!flightId && (
          <View style={{ padding: 12, borderRadius: 10, borderWidth: 2, borderColor: COLORS.primary, marginBottom: 10 }}>
            <Text style={{ fontSize: 14, fontWeight: '700', color: COLORS.text, marginBottom: 6 }}>Which cart are you loading?</Text>
            <View style={styles.wrap}>
              {[1, 2].map((n) => {
                const units = inventory.reduce((t, r) => t + cartLoaded(r, n), 0);
                return <Chip key={n} label={`Cart ${n}${units ? ` · ${units} units` : ''}`} active={cartNo === n} onPress={() => { setCartNo(n); fillLines(inventory, n); }} />;
              })}
            </View>
            <Text style={[styles.mono, { marginTop: 4 }]}>
              The quantities below are for Cart {cartNo} only. Save, then choose the other cart and load it. The crew pick the cart they sell from on their phone.
            </Text>
            {inventory.some((r) => !r.carts && Number(r.loaded_quantity) > 0) && (
              <Text style={[styles.mono, { color: COLORS.warning, marginTop: 4 }]}>
                This trip was loaded as one trolley before carts were used. Its quantities are shown as Cart 1; saving each cart replaces it.
              </Text>
            )}
          </View>
        )}
        {trip?.round_trip && (
          <Banner
            tone="info"
            message={`${trip.route} is a round trip. Load it once — the return leg carries on with `
              + 'whatever the outbound leg leaves, and the stock return covers both.'}
          />
        )}
        {!!plan && (
          <View style={{ padding: 12, borderRadius: 10, backgroundColor: COLORS.primarySoft, marginBottom: 10 }}>
            <Text style={{ fontSize: 14, fontWeight: '700', color: COLORS.primary }}>Suggested load for {plan.station}</Text>
            <Text style={styles.mono}>
              {plan.trips_used
                ? `From ${plan.basis || `the last ${plan.trips_used} trip(s) to ${plan.station}`}: ${plan.per_passenger ? `sold per passenger × this trip's ${plan.passengers} passengers` : 'average sold'} + ${plan.margin_pct}%. A saved standard load replaces it.`
                : `No earlier trip to ${plan.station} yet; save a standard load to have one suggested.`}
            </Text>
            {!!(plan.load_plans || []).length && (
              <View style={{ marginTop: 8 }}>
                <Text style={{ fontSize: 13, fontWeight: '700', color: COLORS.text }}>Standard load plans for {plan.route}{plan.aircraft_type ? ` · ${plan.aircraft_type}` : ''}</Text>
                {plan.load_plans.map((p) => (
                  <View key={p.id} style={[styles.row, { gap: 8, alignItems: 'center', flexWrap: 'wrap', marginTop: 4 }]}>
                    <Button title={`Use "${p.name}" for Cart ${cartNo}`} tone="secondary" small onPress={() => applyPlan(p)} />
                    <Text style={styles.mono}>{p.route === '*' ? 'all routes' : p.route} · {p.aircraft_type === '*' ? 'any aircraft' : p.aircraft_type} · Cart 1 {p.units['1']} · Cart 2 {p.units['2']} units</Text>
                    <Button title="Remove" tone="ghost" small onPress={() => deletePlan(p)} />
                  </View>
                ))}
              </View>
            )}
            <View style={[styles.row, { gap: 8, flexWrap: 'wrap', marginTop: 8 }]}>
              <Button title="Fill with the suggestion" tone="secondary" small onPress={applySuggestion} disabled={!plan.lines.some((l) => l.recommended > 0)} />
              <Button title={`Save these as the standard for ${plan.station}`} tone="ghost" small onPress={saveStandard} />
              <Button title="Save both carts as a load plan" tone="ghost" small
                onPress={() => setPlanForm({ name: `${plan.route} standard`, route: plan.route, aircraft: plan.aircraft_type || '*' })} />
            </View>
            {!!planForm && (
              <View style={{ marginTop: 8, padding: 10, borderRadius: 8, backgroundColor: COLORS.surface }}>
                <Text style={[styles.mono, { marginBottom: 4 }]}>Saves Cart {cartNo} as typed below and the other cart as loaded now.</Text>
                <View style={[styles.row, { gap: 8, flexWrap: 'wrap' }]}>
                  <Field label="Plan name" value={planForm.name} onChangeText={(v) => setPlanForm({ ...planForm, name: v.slice(0, 60) })} style={{ flex: 2, minWidth: 180 }} />
                  <Field label="Route (* = all)" value={planForm.route} autoCapitalize="characters"
                    onChangeText={(v) => setPlanForm({ ...planForm, route: v.toUpperCase().replace(/[^A-Z*-]/g, '').slice(0, 7) })} style={{ flex: 1, minWidth: 120 }} />
                  <Field label="Aircraft (* = any)" value={planForm.aircraft} autoCapitalize="characters"
                    onChangeText={(v) => setPlanForm({ ...planForm, aircraft: v.toUpperCase().slice(0, 20) })} style={{ flex: 1, minWidth: 120 }} />
                </View>
                <View style={[styles.row, { gap: 8 }]}>
                  <Button title="Save load plan" small onPress={savePlan} disabled={!planForm.name.trim()} />
                  <Button title="Cancel" small tone="ghost" onPress={() => setPlanForm(null)} />
                </View>
              </View>
            )}
          </View>
        )}
        <SearchBar value={search} onChangeText={setSearch} placeholder="Search product name…" />
        {stock
          .filter((item) => item.product_name.toLowerCase().includes(search.trim().toLowerCase()))
          .map((item) => {
          const onBoard = inventory.find((i) => i.product_id === item.product_id);
          const value = lines[item.product_id] ?? '0';
          const delta = Number(value || 0) - cartLoaded(onBoard, cartNo);
          return (
            <View key={item.product_id} style={styles.listRow}>
              <View style={styles.rowBetween}>
                <Text style={{ fontSize: 14, fontWeight: '600', flex: 1 }}>{item.product_name}</Text>
                <TextInput
                  value={String(value)}
                  onChangeText={(text) =>
                    setLines((previous) => ({ ...previous, [item.product_id]: text.replace(/[^0-9]/g, '') }))}
                  keyboardType="number-pad"
                  style={[styles.input, { width: 82, textAlign: 'center', paddingVertical: 7 }]}
                />
              </View>
              <Text style={styles.mono}>
                Warehouse {item.quantity} {item.unit} · {npr(item.selling_price)}
                {onBoard?.carts ? ` · Cart 1 ${cartLoaded(onBoard, 1)} · Cart 2 ${cartLoaded(onBoard, 2)}` : ''}
                {onBoard ? ` · sold ${onBoard.sold_quantity}` : ''}
              </Text>
              {!!planFor(item.product_id)?.recommended && (
                <Text style={{ fontSize: 12, color: COLORS.primary, marginTop: 2 }}>
                  Suggested {planFor(item.product_id).recommended}
                  {planFor(item.product_id).standard != null ? ' (standard load)'
                    : planFor(item.product_id).per_100_pax != null
                      ? ` (${planFor(item.product_id).per_100_pax} sold per 100 passengers, most ${planFor(item.product_id).max_sold} on a trip)`
                      : ` (avg sold ${planFor(item.product_id).avg_sold}, most ${planFor(item.product_id).max_sold})`}
                </Text>
              )}
              {delta > 0 && (item.batches || []).length > 0 && (
                <Text style={{ fontSize: 12, color: (item.batches[0].status !== 'OK') ? COLORS.danger : COLORS.muted, marginTop: 2 }}>
                  {item.untracked_qty > 0 ? `Take the ${item.untracked_qty} pcs without a batch first, then ` : 'Take '}
                  batch {item.batches[0].batch_no || '(no number)'}{item.batches[0].expiry_date ? `, expires ${item.batches[0].expiry_date}` : ''} ({item.batches[0].remaining_qty} pcs)
                  {item.batches[0].status === 'EXPIRED' ? ' — EXPIRED, do not load' : ''}
                </Text>
              )}
              {delta !== 0 && (
                <Text style={{ fontSize: 12, color: delta > 0 ? COLORS.warning : COLORS.info, marginTop: 2 }}>
                  {delta > 0 ? `Will take ${delta} from the warehouse` : `Will return ${-delta} to the warehouse`}
                  {delta > item.quantity ? ' — not enough stock' : ''}
                </Text>
              )}
            </View>
          );
        })}
        {!stock.filter((i) => i.product_name.toLowerCase().includes(search.trim().toLowerCase())).length && (
          <Text style={styles.empty}>No product matches “{search}”.</Text>
        )}
      </Card>

      <OptionModal
        visible={picker}
        title="Select trip"
        options={trips.map((t) => ({
          value: t.root_id,
          label: t.route,
          sub: `${t.flight_date} · ${t.flight_numbers}`
            + (t.round_trip ? ' · round trip, loaded once' : ''),
        }))}
        selectedValue={flightId}
        onSelect={(value) => { setFlightId(value); setPicker(false); }}
        onClose={() => setPicker(false)}
      />
    </>
  );
}

/* --------------------------- crew & devices ---------------------------- */
function GroupsTab({ notify, user }) {
  const MAX_CREW = 10;
  const [trips, setTrips] = useState([]);
  const [accounts, setAccounts] = useState([]);
  const [dutyGroups, setDutyGroups] = useState([]);
  // 7.21: each sector has its own crew: { root_id, legs: { legId: [logins] }, sector: legId }.
  const [assign, setAssign] = useState({ root_id: null, legs: {}, sector: null });
  const [search, setSearch] = useState('');
  const [picker, setPicker] = useState(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      const [t, a, d] = await Promise.all([
        api('/trips'), api('/crew-accounts'), api('/duty-groups'),
      ]);
      setTrips(t.filter((x) => x.status === 'OPEN'));
      setAccounts(a);
      setDutyGroups(d);
    } catch (error) {
      notify({ tone: 'danger', text: error.message });
    }
  }, [notify]);

  useEffect(() => { load(); }, [load]);

  const crewOf = (leg) => String(leg?.crew_account || '').split(',').filter(Boolean);
  const pickTrip = (trip) => setAssign({
    root_id: trip.root_id,
    legs: Object.fromEntries(trip.legs.map((l) => [l.id, crewOf(l)])),
    sector: trip.legs.find((l) => l.status === 'OPEN')?.id ?? trip.legs[0].id,
  });
  const current = assign.legs[assign.sector] || [];

  function toggleCrew(id) {
    const next = current.includes(id) ? current.filter((c) => c !== id) : [...current, id];
    if (next.length > MAX_CREW) {
      return notify({ tone: 'warning', text: `At most ${MAX_CREW} crew can be assigned to one sector.` });
    }
    setAssign({ ...assign, legs: { ...assign.legs, [assign.sector]: next } });
  }

  async function saveAssignment() {
    const trip = trips.find((t) => t.root_id === assign.root_id);
    const removed = trip.legs.flatMap((l) => crewOf(l).filter((c) => !(assign.legs[l.id] || []).includes(c))
      .map((c) => `${c} ${nameOf(c)} from ${l.origin}\u2192${l.destination}`.replace('  ', ' ')));
    if (removed.length) {
      const sure = await confirm({
        title: 'Remove crew from the sector?',
        message: `${removed.join(', ')} will lose access to that sector. Someone who has already sold on it cannot be removed.`,
        confirmText: 'Save and remove',
      });
      if (!sure) return;
    }
    setBusy(true);
    try {
      const legs = Object.fromEntries(trip.legs.filter((l) => l.status === 'OPEN')
        .map((l) => [String(l.id), assign.legs[l.id] || []]));
      const result = await api(`/trips/${assign.root_id}/assign`, { method: 'POST', body: { legs } });
      notify({
        tone: 'success',
        text: result.legs.map((l) => `${l.origin}\u2192${l.destination}: ${crewOf(l).join(', ') || 'nobody'}`).join(' · ')
          + '. Each crew member logs in on their own phone with their crew code; the stock comes with the trip.',
      });
      await load();
      pickTrip(result);
    } catch (error) {
      notify({ tone: 'danger', text: error.message });
    }
    setBusy(false);
  }

  const assignTrip = trips.find((t) => t.root_id === assign.root_id);
  const sectorLeg = assignTrip?.legs.find((l) => l.id === assign.sector);
  const onBoard = (leg) => String(leg?.crew_on_board || '').split(',').filter(Boolean);
  const dirty = !!assignTrip && assignTrip.legs.some((l) => [...crewOf(l)].sort().join() !== [...(assign.legs[l.id] || [])].sort().join());
  const needle = search.trim().toLowerCase();
  const listed = accounts.filter((a) => !needle || `${a.employee_id} ${a.name} ${a.position || ''}`.toLowerCase().includes(needle));
  const nameOf = (id) => accounts.find((a) => a.employee_id === id)?.name || '';

  return (
    <>
      <Card>
        <SectionTitle
          title="Assign crew to a sector"
          description="Choose the trip (date and sector), then the crew who fly it. Each crew member sells on their own phone, offline; it syncs on landing."
        />
        <Select
          label="Trip"
          valueLabel={assignTrip
            ? `${assignTrip.route} · ${assignTrip.flight_numbers} · ${assignTrip.flight_date}`
            : null}
          placeholder="Select a trip"
          onPress={() => setPicker('trip')}
        />

        {assignTrip && (
          <>
            <View style={[styles.listRow, { paddingVertical: 10 }]}>
              <Text style={{ fontSize: 14, fontWeight: '600', color: COLORS.text }}>
                {assignTrip.route}
              </Text>
              <Text style={styles.mono}>{assignTrip.flight_date} · {assignTrip.flight_numbers}</Text>
              {!!assignTrip.device_status && !!Object.keys(assignTrip.device_status).length && (
                <View style={[styles.wrap, { marginTop: 6 }]}>
                  {Object.entries(assignTrip.device_status).map(([device, state]) => (
                    <Pill key={device} label={`${device}: ${state}`} tone="muted" />
                  ))}
                </View>
              )}
            </View>

            <Button
              title={busy ? 'Saving…' : 'Save crew for every sector'}
              onPress={saveAssignment}
              disabled={busy || !dirty}
              style={{ marginTop: 4, marginBottom: 10 }}
            />
            {assignTrip.legs.map((l, i) => (
              <View key={l.id} style={{ marginBottom: 6 }}>
                <Text style={{ fontSize: 13, fontWeight: '700', color: COLORS.text }}>
                  Sector {i + 1} · {l.flight_number} {l.origin}{'\u2192'}{l.destination}{l.status !== 'OPEN' ? ` · ${l.status}` : ''}
                </Text>
                <Text style={styles.mono}>
                  {(assign.legs[l.id] || []).length
                    ? (assign.legs[l.id] || []).map((c) => `${c} ${nameOf(c)}${onBoard(l).includes(c) ? ' (added on board)' : ''}`.trim()).join(', ')
                    : 'nobody yet'}
                </Text>
              </View>
            ))}
            {assignTrip.legs.length > 1 && (
              <View style={[styles.wrap, { marginBottom: 8 }]}>
                {assignTrip.legs.map((l, i) => (
                  <Chip key={l.id} label={`Sector ${i + 1}: ${l.origin}\u2192${l.destination}`}
                    active={assign.sector === l.id} onPress={() => setAssign({ ...assign, sector: l.id })} />
                ))}
              </View>
            )}
            {sectorLeg && sectorLeg.status !== 'OPEN' && (
              <Banner tone="info" message="This sector has been flown, so its crew can no longer be changed." />
            )}
            {sectorLeg && assignTrip.legs.length > 1 && sectorLeg.id !== assignTrip.legs[0].id && sectorLeg.status === 'OPEN' && (
              <Button small tone="ghost" title="Same crew as sector 1" style={{ alignSelf: 'flex-start', marginBottom: 8 }}
                onPress={() => setAssign({ ...assign, legs: { ...assign.legs, [sectorLeg.id]: [...(assign.legs[assignTrip.legs[0].id] || [])] } })} />
            )}
            <Text style={[styles.mono, { marginBottom: 4 }]}>
              Tick the crew for {sectorLeg ? `${sectorLeg.origin}\u2192${sectorLeg.destination}` : 'this sector'} ({current.length}/{MAX_CREW}). Untick to take someone off.
            </Text>
            <Field label="Find crew" value={search} onChangeText={setSearch} placeholder="Crew code or name" />
            {listed.map((a) => {
              const on = current.includes(a.employee_id);
              return (
                <Pressable key={a.employee_id} onPress={() => sectorLeg?.status === 'OPEN' && toggleCrew(a.employee_id)}
                  style={[styles.listRow, styles.rowBetween, { paddingVertical: 8 }]}>
                  <View style={{ flex: 1 }}>
                    <Text style={{ fontSize: 14, fontWeight: on ? '700' : '500', color: COLORS.text }}>
                      {on ? '\u2611 ' : '\u2610 '}{a.employee_id} · {a.name}
                    </Text>
                    <Text style={styles.mono}>{a.position || (a.role === 'crew_supervisor' ? 'Shared OBS iPad' : 'Crew')}</Text>
                  </View>
                  {on && <Pill label="ASSIGNED" tone="success" />}
                </Pressable>
              );
            })}
            {!listed.length && <Text style={styles.empty}>No crew login matches. Crew logins are created from the crew list in Admin.</Text>}

            <Text style={[styles.mono, { marginTop: 6 }]}>
              Each sector has its own crew: the same people or different ones. A name the crew add to their list on board gets the sector too. A crew member may be rostered on more than one trip on a day.
            </Text>
          </>
        )}
      </Card>

      <Card>
        <SectionTitle
          title="Duty groups formed on board"
          description="Read-only. This is who the crew recorded as working each sector."
        />
        {dutyGroups.map((group) => (
          <View key={group.id} style={[styles.listRow, { paddingVertical: 10 }]}>
            <View style={styles.rowBetween}>
              <Text style={{ fontSize: 14, fontWeight: '600', color: COLORS.text }}>
                {group.label}
              </Text>
              <Pill
                label={group.locked ? 'SELLING STARTED' : 'NOT YET SELLING'}
                tone={group.locked ? 'success' : 'muted'}
              />
            </View>
            <Text style={styles.mono}>
              {group.origin}→{group.destination} · entered by {group.created_by} at{' '}
              {String(group.created_at || '').replace('T', ' ').slice(0, 16)}
            </Text>
            <View style={[styles.wrap, { marginTop: 6 }]}>
              {(group.members || []).map((m) => (
                <Pill key={m.id} label={`${m.name} · ${m.position}${m.station ? ` · ${m.station}` : ''}${m.cabin_section ? ` · ${m.cabin_section}` : ''}`} tone={m.station || m.cabin_section ? 'info' : 'muted'} />
              ))}
            </View>
            {!!group.amend_remarks && (
              <RemarkLine label={`Changed by ${group.amended_by}`} text={group.amend_remarks} />
            )}
          </View>
        ))}
        {!dutyGroups.length && (
          <Text style={styles.empty}>
            No duty groups yet. One appears here as soon as a crew enter their names on the iPad.
          </Text>
        )}
      </Card>

      <OptionModal
        visible={picker === 'trip'}
        title="Select trip"
        options={trips.map((t) => ({
          value: t.root_id,
          label: t.route,
          sub: `${t.flight_date} · ${t.flight_numbers}`
            + (t.devices?.length ? ` · ${t.devices.join(', ')}` : ''),
        }))}
        selectedValue={assign.root_id}
        onSelect={(value) => {
          const trip = trips.find((t) => t.root_id === value);
          if (trip) pickTrip(trip);
          setSearch('');
          setPicker(null);
        }}
        onClose={() => setPicker(null)}
      />
    </>
  );
}

/* ------------------------------- bundles ------------------------------- */
function BundlesTab({ notify, user }) {
  const canDelete = user.permissions?.includes('bundles');
  const [products, setProducts] = useState([]);
  const [bundles, setBundles] = useState([]);
  const [form, setForm] = useState({ bundle_code: '', bundle_name: '', bundle_price: '' });
  const [items, setItems] = useState({});
  const [editingId, setEditingId] = useState(null);
  const [picker, setPicker] = useState(false);

  const load = useCallback(async () => {
    try {
      setProducts(await api('/products'));
      setBundles(await api('/bundles?include_inactive=true'));
    } catch (error) {
      notify({ tone: 'danger', text: error.message });
    }
  }, [notify]);

  useEffect(() => { load(); }, [load]);

  const selected = Object.entries(items).filter(([, q]) => Number(q) > 0);
  const listValue = selected.reduce((sum, [id, quantity]) => {
    const product = products.find((p) => p.id === Number(id));
    return sum + Number(product?.selling_price || 0) * Number(quantity);
  }, 0);
  const price = Number(form.bundle_price || 0);

  async function restoreBundle(bundle) {
    try {
      await api(`/bundles/${bundle.id}`, {
        method: 'PUT',
        body: {
          bundle_code: bundle.bundle_code,
          bundle_name: bundle.bundle_name,
          bundle_price: bundle.bundle_price,
          active: true,
          items: bundle.items.map((i) => ({ product_id: i.product_id, quantity: i.quantity })),
        },
      });
      notify({ tone: 'success', text: `${bundle.bundle_name} is on sale again.` });
      load();
    } catch (error) {
      notify({ tone: 'danger', text: error.message });
    }
  }

  async function removeBundle(bundle) {
    const sure = await confirm({
      title: 'Delete bundle',
      message: `Remove ${bundle.bundle_name} from sale? Past sales keep it; you can restore `
        + 'it later.',
      confirmText: 'Delete',
      tone: 'danger',
    });
    if (!sure) return;
    try {
      await api(`/bundles/${bundle.id}`, { method: 'DELETE' });
      notify({ tone: 'info', text: `${bundle.bundle_name} withdrawn from sale.` });
      load();
    } catch (error) {
      notify({ tone: 'danger', text: error.message });
    }
  }

  async function save() {
    try {
      const body = {
        bundle_code: form.bundle_code,
        bundle_name: form.bundle_name,
        bundle_price: price,
        active: true,
        items: selected.map(([id, quantity]) => ({ product_id: Number(id), quantity: Number(quantity) })),
      };
      if (editingId) await api(`/bundles/${editingId}`, { method: 'PUT', body });
      else await api('/bundles', { method: 'POST', body });
      notify({ tone: 'success', text: `Bundle ${form.bundle_code} saved.` });
      setForm({ bundle_code: '', bundle_name: '', bundle_price: '' });
      setItems({}); setEditingId(null);
      load();
    } catch (error) {
      notify({ tone: 'danger', text: error.message });
    }
  }

  return (
    <>
      <Card>
        <SectionTitle
          title={editingId ? 'Edit bundle' : 'Create a bundle'}
          description="Pick several products and set one special price for the set."
        />
        <View style={[styles.row, styles.gap8]}>
          <Field
            label="Code"
            value={form.bundle_code}
            onChangeText={(v) => setForm({ ...form, bundle_code: v })}
            autoCapitalize="characters"
            placeholder="COMBO1"
            style={{ flex: 1 }}
          />
          <Field
            label="Bundle price (NPR)"
            value={form.bundle_price}
            onChangeText={(v) => setForm({ ...form, bundle_price: v.replace(/[^0-9.]/g, '') })}
            keyboardType="decimal-pad"
            placeholder="850"
            style={{ flex: 1 }}
          />
        </View>
        <Field
          label="Bundle name"
          value={form.bundle_name}
          onChangeText={(v) => setForm({ ...form, bundle_name: v })}
          placeholder="Snack & Drink Combo"
        />
        <Select
          label={`Products in the bundle (${selected.length})`}
          valueLabel={selected.length
            ? selected.map(([id, q]) => `${q}× ${products.find((p) => p.id === Number(id))?.product_name}`).join(', ')
            : null}
          placeholder="Choose products"
          onPress={() => setPicker(true)}
        />

        {selected.map(([id, quantity]) => {
          const product = products.find((p) => p.id === Number(id));
          return (
            <View key={id} style={[styles.rowBetween, styles.listRow]}>
              <Text style={{ flex: 1, fontSize: 14 }}>{product?.product_name}</Text>
              <TextInput
                value={String(quantity)}
                onChangeText={(text) =>
                  setItems((previous) => ({ ...previous, [id]: text.replace(/[^0-9]/g, '') }))}
                keyboardType="number-pad"
                style={[styles.input, { width: 64, textAlign: 'center', paddingVertical: 6 }]}
              />
            </View>
          );
        })}

        {selected.length > 0 && (
          <View style={{ marginTop: 10 }}>
            <KeyValue label="Sold separately" value={npr(listValue)} />
            <KeyValue label="Bundle price" value={npr(price)} />
            <KeyValue
              label="Passenger saves"
              value={npr(listValue - price)}
              tone={listValue - price > 0 ? COLORS.success : COLORS.danger}
            />
            {listValue - price <= 0 && (
              <Banner tone="warning" message="The bundle costs the passenger more than buying the items separately." />
            )}
          </View>
        )}

        <Button
          title={editingId ? 'Save bundle' : 'Create bundle'}
          style={{ marginTop: 12 }}
          onPress={save}
          disabled={!form.bundle_code || !form.bundle_name || !price || !selected.length}
        />
      </Card>

      <Card>
        <SectionTitle
          title="Existing bundles"
          description={canDelete
            ? 'Edit or delete any bundle. A deleted bundle stops being offered but past sales keep it.'
            : 'Only the Inventory can change these.'}
        />
        {bundles.map((bundle) => (
          <View key={bundle.id} style={styles.listRow}>
            <View style={styles.rowBetween}>
              <Text style={{ fontSize: 14, fontWeight: '600', flex: 1 }}>
                {bundle.bundle_name} <Text style={styles.mono}>({bundle.bundle_code})</Text>
              </Text>
              <View style={[styles.row, styles.gap8]}>
                <Button
                  title="Edit"
                  tone="ghost"
                  small
                  onPress={() => {
                    setEditingId(bundle.id);
                    setForm({
                      bundle_code: bundle.bundle_code,
                      bundle_name: bundle.bundle_name,
                      bundle_price: String(bundle.bundle_price),
                    });
                    const next = {};
                    bundle.items.forEach((item) => { next[item.product_id] = String(item.quantity); });
                    setItems(next);
                  }}
                />
                {canDelete && (bundle.active
                  ? <Button title="Delete" tone="ghost" small onPress={() => removeBundle(bundle)} />
                  : (
                    <Button
                      title="Restore"
                      tone="ghost"
                      small
                      onPress={() => restoreBundle(bundle)}
                    />
                  ))}
              </View>
            </View>
            <Text style={styles.mono}>
              {bundle.items.map((i) => `${i.quantity}× ${i.product_name}`).join(' + ')}
            </Text>
            <Text style={styles.mono}>
              {npr(bundle.bundle_price)} · saves {npr(bundle.saving)} · {bundle.active ? 'active' : 'inactive'}
            </Text>
          </View>
        ))}
        {!bundles.length && <Text style={styles.empty}>No bundles yet.</Text>}
      </Card>

      <OptionModal
        visible={picker}
        multi
        title="Select products"
        options={products.map((p) => ({
          value: p.id, label: p.product_name, sub: `${p.category} · ${npr(p.selling_price)}`,
        }))}
        selectedValue={selected.map(([id]) => Number(id))}
        onSelect={(value) => setItems((previous) => {
          const next = { ...previous };
          if (Number(next[value] || 0) > 0) delete next[value];
          else next[value] = '1';
          return next;
        })}
        onClose={() => setPicker(false)}
      />
    </>
  );
}

/* ------------------------------- products ------------------------------ */
/**
 * Read-only view of the catalogue. Products are not created here — they come
 * from the warehouse, either as an existing item or via a new-product line on
 * a purchase order, which creates the product once the order is approved.
 */
function ProductsTab({ notify, user }) {
  const canEditPrice = user?.permissions?.includes('price_edit');
  const [products, setProducts] = useState([]);
  const [search, setSearch] = useState('');
  const [filter, setFilter] = useState('');
  // Price change with remarks (7.10): one product at a time.
  const [pricing, setPricing] = useState(null);       // { product_id, price, remarks }
  const [history, setHistory] = useState({});         // product_id -> rows (when opened)
  const [saving, setSaving] = useState(false);

  async function savePrice() {
    const price = Number(String(pricing.price).replace(/,/g, ''));
    if (Number.isNaN(price) || price < 0) {
      return notify({ tone: 'danger', text: 'Enter the new price as a number.' });
    }
    if (!pricing.remarks.trim()) {
      return notify({ tone: 'danger', text: 'Remarks are mandatory for a price change.' });
    }
    const sure = await confirm({
      title: 'Change the selling price?',
      message: `${pricing.name}: ${npr(pricing.old)} \u2192 ${npr(price)}.\n\nSales already recorded keep the price the passenger paid. The change and your remarks go to the audit log.`,
      confirmText: 'Change price',
    });
    if (!sure) return;
    setSaving(true);
    try {
      await api(`/products/${pricing.product_id}/price`, { method: 'PUT', body: { selling_price: price, remarks: pricing.remarks.trim() } });
      notify({ tone: 'success', text: `${pricing.name} now sells at ${npr(price)}.` });
      setPricing(null);
      setHistory((h) => ({ ...h, [pricing.product_id]: undefined }));
      load();
    } catch (error) {
      notify({ tone: 'danger', text: error.message });
    }
    setSaving(false);
  }

  async function toggleHistory(productId) {
    if (history[productId]) { setHistory((h) => ({ ...h, [productId]: undefined })); return; }
    try {
      const rows = await api(`/products/${productId}/price-history`);
      setHistory((h) => ({ ...h, [productId]: rows }));
    } catch (error) {
      notify({ tone: 'danger', text: error.message });
    }
  }

  const load = useCallback(async () => {
    try {
      setProducts(await api('/main-inventory'));
    } catch (error) {
      notify({ tone: 'danger', text: error.message });
    }
  }, [notify]);

  useEffect(() => { load(); }, [load]);

  const categories = [...new Set(products.map((p) => p.category))].sort();
  const term = search.trim().toLowerCase();
  const shown = products
    .filter((p) => !filter || p.category === filter)
    .filter((p) => !term || p.product_name.toLowerCase().includes(term)
      || p.product_code.toLowerCase().includes(term));

  return (
    <>
      <Banner
        tone="info"
        message="Products come from the warehouse. To add one, raise an order request in Warehouse and choose “New product” — it is created once the Inventory approves it."
      />
      <Card>
        <SectionTitle
          title={`Catalogue (${products.length})`}
          description="Stock figures are live from main inventory."
        />
        <SearchBar value={search} onChangeText={setSearch} placeholder="Search product or code…" />
        <View style={[styles.wrap, { marginBottom: 10 }]}>
          <Chip label="All" active={!filter} onPress={() => setFilter('')} />
          {categories.map((category) => (
            <Chip
              key={category}
              label={category}
              active={filter === category}
              onPress={() => setFilter(filter === category ? '' : category)}
            />
          ))}
        </View>
        {shown.map((product) => (
          <View key={product.product_id} style={styles.listRow}>
            <View style={styles.rowBetween}>
              <Text style={{ fontSize: 14, fontWeight: '600', flex: 1 }}>{product.product_name}</Text>
              <Pill
                label={product.quantity === 0 ? 'OUT' : product.low_stock ? 'LOW' : `${product.quantity}`}
                tone={product.quantity === 0 ? 'danger' : product.low_stock ? 'warning' : 'success'}
              />
            </View>
            <Text style={styles.mono}>
              {product.product_code} · {product.category} · {npr(product.selling_price)} ·
              {' '}{product.quantity} {product.unit} in warehouse · {product.on_aircraft} on aircraft
            </Text>
            <View style={[styles.row, styles.gap8, { marginTop: 6 }]}>
              {canEditPrice && pricing?.product_id !== product.product_id && (
                <Button title="Edit price" tone="ghost" small
                  onPress={() => setPricing({ product_id: product.product_id, name: product.product_name, old: product.selling_price, price: String(product.selling_price), remarks: '' })} />
              )}
              <Button title={history[product.product_id] ? 'Hide price history' : 'Price history'} tone="ghost" small
                onPress={() => toggleHistory(product.product_id)} />
            </View>
            {pricing?.product_id === product.product_id && (
              <View style={{ marginTop: 8, padding: 10, borderRadius: 8, backgroundColor: COLORS.surfaceAlt }}>
                <Field label={`New selling price (NPR) \u00b7 now ${npr(product.selling_price)}`} value={pricing.price}
                  onChangeText={(v) => setPricing({ ...pricing, price: v.replace(/[^0-9.]/g, '') })} keyboardType="decimal-pad" />
                <Field label="Remarks (mandatory)" value={pricing.remarks} multiline
                  onChangeText={(v) => setPricing({ ...pricing, remarks: v })} placeholder="e.g. new supplier price from 1 December" />
                <View style={[styles.row, styles.gap8]}>
                  <Button title="Cancel" tone="ghost" style={styles.flex1} onPress={() => setPricing(null)} disabled={saving} />
                  <Button title={saving ? 'Saving\u2026' : 'Save price'} style={styles.flex1} onPress={savePrice}
                    disabled={saving || !pricing.remarks.trim() || pricing.price === ''} />
                </View>
              </View>
            )}
            {!!history[product.product_id] && (
              <View style={{ marginTop: 6 }}>
                {!history[product.product_id].length && <Text style={styles.mono}>No price change recorded.</Text>}
                {history[product.product_id].map((h) => (
                  <View key={h.id}>
                    <Text style={styles.mono}>
                      {String(h.changed_at || '').replace('T', ' ').slice(0, 16)} · {npr(h.old_price)} → {npr(h.new_price)} · by {h.changed_by}
                    </Text>
                    <RemarkLine text={h.remarks} style={{ marginTop: 2, marginBottom: 4 }} />
                  </View>
                ))}
              </View>
            )}
          </View>
        ))}
        {!shown.length && <Text style={styles.empty}>No product matches that search.</Text>}
      </Card>
    </>
  );
}

/* --------------------------- daily register ---------------------------- */
function RegisterTab({ notify, user }) {
  const canEdit = user.permissions?.includes('reconcile_approve');
  const [month, setMonth] = useState(todayString().slice(0, 7));
  const [data, setData] = useState(null);
  const [calendar, setCalendar] = useState(false);
  const [search, setSearch] = useState('');
  const [scope, setScope] = useState('month');
  const [day, setDay] = useState(todayString());
  const [editing, setEditing] = useState(null);
  const [edit, setEdit] = useState({ received_qty: '', sales_qty: '', remarks: '' });
  const [exporting, setExporting] = useState(false);
  const [importing, setImporting] = useState(false);
  const [importResult, setImportResult] = useState(null);
  const fileInput = React.useRef(null);

  const load = useCallback(async () => {
    try {
      setData(await api(`/obs-register?month=${month}`));
    } catch (error) {
      setData(null);
      notify({ tone: 'danger', text: `Register unavailable: ${error.message}` });
    }
  }, [month, notify]);

  useEffect(() => { load(); }, [load]);

  function openCell(row, cell) {
    if (!canEdit) return;
    setEditing({ row, cell });
    setEdit({
      received_qty: String(cell.received_qty),
      sales_qty: String(cell.sales_qty),
      remarks: '',
    });
  }

  async function saveEdit() {
    try {
      await api('/obs-register/adjust', {
        method: 'POST',
        body: {
          stock_date: editing.cell.date,
          product_id: editing.row.product_id,
          received_qty: edit.received_qty === '' ? null : Number(edit.received_qty),
          sales_qty: edit.sales_qty === '' ? null : Number(edit.sales_qty),
          remarks: edit.remarks,
        },
      });
      notify({ tone: 'success', text: 'Register updated. The edit and its remarks are in the audit log.' });
      setEditing(null);
      load();
    } catch (error) {
      notify({ tone: 'danger', text: error.message });
    }
  }

  async function revert() {
    try {
      await api(
        `/obs-register/adjust?stock_date=${editing.cell.date}&product_id=${editing.row.product_id}`,
        { method: 'DELETE' },
      );
      notify({ tone: 'info', text: 'Reverted to the system figure.' });
      setEditing(null);
      load();
    } catch (error) {
      notify({ tone: 'danger', text: error.message });
    }
  }

  async function runImport(file) {
    if (!file) return;
    setImporting(true);
    setImportResult(null);
    try {
      const result = await uploadFile('/obs-register/import', file, { month });
      setImportResult(result);
      notify({
        tone: result.unmatched_products.length ? 'warning' : 'success',
        text: `Imported ${result.products_imported} product(s) across ${result.days_written} day(s) for ${result.month}.`
          + (result.unmatched_products.length
            ? ` ${result.unmatched_products.length} product name(s) did not match the catalogue.`
            : ''),
      });
      load();
    } catch (error) {
      notify({ tone: 'danger', text: `Import failed: ${error.message}` });
    }
    setImporting(false);
  }

  function pickFile() {
    if (Platform.OS === 'web') {
      fileInput.current?.click();
      return;
    }
    notify({
      tone: 'info',
      text: 'Open the app in a browser to import a spreadsheet, then reopen it here.',
    });
  }

  async function exportRegister() {
    setExporting(true);
    try {
      await downloadReport(`month=${month}`, FileSystem, Sharing, '/reports/obs-register.xlsx');
      notify({ tone: 'success', text: 'Register exported.' });
    } catch (error) {
      notify({ tone: 'danger', text: `Export failed: ${error.message}` });
    }
    setExporting(false);
  }

  if (!data) {
    return (
      <Card>
        <SectionTitle title="OBS stock register" />
        <Text style={styles.empty}>
          Could not load the register. Check that the backend is running the current build.
        </Text>
        <Button title="Retry" tone="secondary" onPress={load} />
      </Card>
    );
  }

  const rows = data.rows.filter((r) =>
    r.product_name.toLowerCase().includes(search.trim().toLowerCase()));
  const dates = scope === 'month' ? data.dates : data.dates.filter((d) => d === day);

  // Header spans three sub-columns per date, exactly as the workbook does.
  const groupHeader = [{ label: 'Opening', width: 66 }];
  const columns = [{ label: 'Opening balance_Qty', width: 66, align: 'right' }];
  dates.forEach((date) => {
    groupHeader.push({ label: date.slice(5), width: 56 * 3 });
    columns.push(
      { label: 'Received Qty.', width: 56, align: 'right' },
      { label: 'Sales', width: 56, align: 'right' },
      { label: 'Closing balance_Qty', width: 56, align: 'right' },
    );
  });

  const tableRows = rows.map((row) => {
    const cells = [{ text: String(row.opening_qty), faint: true }];
    dates.forEach((date) => {
      const cell = row.days.find((c) => c.date === date);
      if (!cell) {
        cells.push({ text: '' }, { text: '' }, { text: '' });
        return;
      }
      cells.push(
        {
          text: cell.received_qty ? String(cell.received_qty) : '',
          tone: COLORS.success,
          highlight: cell.adjusted,
          onPress: () => openCell(row, cell),
        },
        {
          text: String(cell.sales_qty),
          highlight: cell.adjusted,
          onPress: () => openCell(row, cell),
        },
        {
          text: String(cell.closing_qty),
          bold: true,
          highlight: cell.adjusted,
          onPress: () => openCell(row, cell),
        },
      );
    });
    return { key: String(row.product_id), cells };
  });

  return (
    <>
      <Card>
        <SectionTitle
          title="OBS stock register"
          description="Opening + received − sales = closing, carried day to day. Received and sales come from real trolley loads and real sales."
          right={<Pill label={canEdit ? 'EDITABLE' : 'READ ONLY'} tone={canEdit ? 'info' : 'muted'} />}
        />
        <View style={[styles.wrap, { marginBottom: 10 }]}>
          <Chip label="Whole month" active={scope === 'month'} onPress={() => setScope('month')} />
          <Chip label="Single day" active={scope === 'day'} onPress={() => setScope('day')} />
        </View>
        <Select
          label={scope === 'month' ? 'Month' : 'Date'}
          valueLabel={scope === 'month' ? month : day}
          onPress={() => setCalendar(true)}
        />
        <SearchBar value={search} onChangeText={setSearch} placeholder="Search product…" />
        <View style={[styles.row, styles.gap8]}>
          <Button
            title={exporting ? 'Preparing…' : 'Download (Excel)'}
            tone="secondary"
            style={styles.flex1}
            onPress={exportRegister}
            disabled={exporting}
          />
          {canEdit && (
            <Button
              title={importing ? 'Importing…' : 'Import previous data'}
              tone="secondary"
              style={styles.flex1}
              onPress={pickFile}
              disabled={importing}
            />
          )}
        </View>
        {Platform.OS === 'web' && canEdit && (
          <input
            ref={fileInput}
            type="file"
            accept=".xlsx,.xlsm"
            style={{ display: 'none' }}
            onChange={(event) => {
              const file = event.target.files?.[0];
              event.target.value = '';
              runImport(file);
            }}
          />
        )}
        {!!importResult && (
          <Banner
            tone={importResult.unmatched_products.length ? 'warning' : 'success'}
            message={`${importResult.month}: ${importResult.products_imported} products, `
              + `${importResult.days_written} day entries, ${importResult.dates_found} dates found.`
              + (importResult.unmatched_products.length
                ? ` Not matched to the catalogue: ${importResult.unmatched_products.join(', ')}.`
                : '')}
          />
        )}
        {canEdit && (
          <Text style={[styles.mono, { marginTop: 8 }]}>
            Tap any figure to correct it. Remarks are mandatory and the system value is kept alongside.
            Importing a workbook fills the opening balances and daily figures for that month.
          </Text>
        )}
      </Card>

      <Card tight>
        {rows.length ? (
          <FrozenTable
            frozen={{
              width: 132,
              header: ['SNO.', 'Product'],
              cells: rows.map((row) => `${row.sno}. ${row.product_name}`),
            }}
            groupHeader={groupHeader}
            columns={columns}
            rows={tableRows}
          />
        ) : (
          <Text style={styles.empty}>No product matches that search.</Text>
        )}
        <Text style={[styles.mono, { marginTop: 8 }]}>
          Scroll sideways for the rest of the month. Shaded cells were corrected by hand.
        </Text>
      </Card>

      {!!editing && (
        <Card>
          <SectionTitle
            title={`${editing.row.product_name} · ${editing.cell.date}`}
            description={`System figures: ${editing.cell.computed_received} received, ${editing.cell.computed_sales} sold.`}
          />
          <View style={[styles.row, styles.gap8]}>
            <Field
              label="Received"
              value={edit.received_qty}
              onChangeText={(v) => setEdit({ ...edit, received_qty: v.replace(/[^0-9]/g, '') })}
              keyboardType="number-pad"
              style={{ flex: 1 }}
            />
            <Field
              label="Sales"
              value={edit.sales_qty}
              onChangeText={(v) => setEdit({ ...edit, sales_qty: v.replace(/[^0-9]/g, '') })}
              keyboardType="number-pad"
              style={{ flex: 1 }}
            />
          </View>
          <Field
            label="Remarks (mandatory)"
            value={edit.remarks}
            onChangeText={(v) => setEdit({ ...edit, remarks: v })}
            multiline
            placeholder="Why does this differ from the system figure?"
          />
          <View style={[styles.row, styles.gap8]}>
            <Button title="Save" style={styles.flex1} onPress={saveEdit} disabled={!edit.remarks.trim()} />
            {editing.cell.adjusted && (
              <Button title="Revert" tone="warning" style={styles.flex1} onPress={revert} />
            )}
            <Button title="Cancel" tone="ghost" style={styles.flex1} onPress={() => setEditing(null)} />
          </View>
        </Card>
      )}

      <CalendarModal
        visible={calendar}
        title={scope === 'month' ? 'Pick any date in the month' : 'Select date'}
        value={scope === 'month' ? `${month}-01` : day}
        onSelect={(value) => {
          const picked = value || todayString();
          setDay(picked);
          setMonth(picked.slice(0, 7));
        }}
        onClose={() => setCalendar(false)}
      />
    </>
  );
}


/* ------------------------------ seal detail ---------------------------- */
// 7.21: the warehouse seal (Inventory, with the load) and the crew closing
// seal (one crew member, with the stock return), case by case.
function SealTab() {
  const [q, setQ] = useState('');
  const [query, setQuery] = useState('');
  useEffect(() => { const t = setTimeout(() => setQuery(q.trim()), 350); return () => clearTimeout(t); }, [q]);
  const trips = usePaged(`/seals${query ? `?q=${encodeURIComponent(query)}` : ''}`);
  const [open, setOpen] = useState(null);
  const when = (v) => String(v || '').replace('T', ' ').slice(0, 16);
  // 7.24: the warehouse seals entered on their own (FWD, AFT, Pouch, extras).
  const [editSeals, setEditSeals] = useState(null);   // { flight_id, values }
  const [sealMsg, setSealMsg] = useState(null);
  async function saveSeals() {
    try {
      await api(`/seals/${editSeals.flight_id}/warehouse`, { method: 'PUT', body: { seals: editSeals.values.map((v) => String(v || '').trim()) } });
      setSealMsg({ tone: 'success', text: 'Warehouse seals saved.' });
      setEditSeals(null);
      trips.reload();
    } catch (e) { setSealMsg({ tone: 'danger', text: e.message }); }
  }
  return (
    <Card>
      <SectionTitle title="Seal detail" description="Every flight, newest first. Tap a flight to see its seal numbers, or to enter the FWD and AFT warehouse seals." />
      {sealMsg && <Notice message={sealMsg} />}
      <SearchBar value={q} onChangeText={setQ} placeholder="Search flight number, station, date or seal number…" />
      <ListExport title="Seal detail" endpoint={`/seals${query ? `?q=${encodeURIComponent(query)}` : ''}`}
        flatten={(t) => ((t.seals || []).length ? t.seals.map((s) => ({ ...s, trip: t })) : [{ trip: t, place: '' }])}
        columns={[
          { label: 'Date', value: (r) => r.trip.flight_date }, { label: 'Flight', value: (r) => r.trip.flight_number },
          { label: 'Route', value: (r) => r.trip.route }, { label: 'Place', value: (r) => r.place },
          { label: 'Warehouse seal', value: (r) => (r.warehouse_numbers || []).join(', ') },
          { label: 'Crew closing seal', value: (r) => (r.crew_numbers || []).join(', ') },
          { label: 'Found on return', value: (r) => (r.check_numbers || []).join(', ') },
          { label: 'Check', value: (r) => r.check || '' },
        ]} />
      {trips.items.map((t) => {
        const expanded = open === t.flight_id;
        return (
          <View key={t.flight_id} style={styles.listRow}>
            <Pressable onPress={() => setOpen(expanded ? null : t.flight_id)} accessibilityRole="button"
              accessibilityState={{ expanded }}>
              <View style={styles.rowBetween}>
                <Text style={{ fontSize: 14, fontWeight: '700', color: COLORS.text, flex: 1 }}>
                  {expanded ? '\u25BE' : '\u25B8'} {t.flight_number} · {t.route} · {t.flight_date}
                </Text>
                <Pill
                  label={!t.cases ? 'No seal' : `${t.warehouse_count} warehouse · ${t.crew_count} crew seal(s)`}
                  tone={!t.cases ? 'muted' : t.crew_sealed >= t.cases && t.warehouse_sealed >= t.cases ? 'success' : 'warning'}
                />
              </View>
            </Pressable>
            {expanded && (editSeals?.flight_id === t.flight_id ? (
              <View style={{ padding: 12, borderRadius: 10, backgroundColor: COLORS.surfaceAlt, marginTop: 8 }}>
                <Text style={{ fontSize: 14, fontWeight: '700', color: COLORS.text }}>Warehouse seals · {t.flight_number} {t.route}</Text>
                <SealFields values={editSeals.values} onChange={(v) => setEditSeals({ ...editSeals, values: v })} placeholder="e.g. 154636, 154637" labelPrefix="Warehouse seal" />
                <View style={[styles.row, styles.gap8, { marginTop: 8 }]}>
                  <Button title="Save seals" onPress={saveSeals} />
                  <Button title="Cancel" tone="ghost" onPress={() => setEditSeals(null)} />
                </View>
              </View>
            ) : (
              <Button title="Enter / edit warehouse seals" small tone="secondary" style={{ alignSelf: 'flex-start', marginTop: 8 }}
                onPress={() => {
                  const n = Math.max(3, ...t.seals.map((x) => x.case_no));
                  setEditSeals({ flight_id: t.flight_id, values: Array.from({ length: n }, (_, i) => t.seals.find((x) => x.case_no === i + 1)?.warehouse_seal || '') });
                }} />
            ))}
            {expanded && (
              <ScrollView horizontal showsHorizontalScrollIndicator contentContainerStyle={{ flexGrow: 1 }}>
                <View style={[sealStyles.table, { minWidth: 560, flexGrow: 1, marginTop: 8 }]}>
                  <View style={[sealStyles.tr, { backgroundColor: COLORS.surfaceAlt }]}>
                    {['Seal', 'Warehouse seal no', 'Crew closing seal number', 'Flight details'].map((h, i) => (
                      <Text key={h} style={[sealStyles.cell, sealStyles.th, i === 0 && { flex: 0.6 }, i === 3 && { flex: 1.4 }]}>{h}</Text>
                    ))}
                  </View>
                  {(t.seals.filter((x) => x.warehouse_seal || x.crew_seal).length ? t.seals.filter((x) => x.warehouse_seal || x.crew_seal)
                    : [{ case_no: 1, place: 'FWD' }, { case_no: 2, place: 'AFT' }, { case_no: 3, place: 'Pouch' }]).map((x) => (
                    <View key={x.case_no} style={sealStyles.tr}>
                      <Text style={[sealStyles.cell, { flex: 0.6 }]}>{x.place || placeLabel(x.case_no)}</Text>
                      <View style={sealStyles.cellBox}>
                        <Text style={sealStyles.value}>{x.warehouse_seal || '\u2014'}</Text>
                        {!!x.warehouse_by && <Text style={styles.mono}>{x.warehouse_by} · {when(x.warehouse_at)}</Text>}
                      </View>
                      <View style={sealStyles.cellBox}>
                        <Text style={sealStyles.value}>{x.crew_seal || '\u2014'}</Text>
                        {(x.crew_numbers || []).length > 0 && (x.warehouse_numbers || []).length > 0
                          && (x.crew_numbers || []).length !== (x.warehouse_numbers || []).length && (
                          <Text style={[styles.mono, { color: COLORS.warning }]}>{x.crew_numbers.length} crew seal(s) against {x.warehouse_numbers.length} from the warehouse</Text>
                        )}
                        {!!x.crew_by && <Text style={styles.mono}>{x.crew_by} · {when(x.crew_at)}</Text>}
                      </View>
                      <View style={[sealStyles.cellBox, { flex: 1.4 }]}>
                        <Text style={sealStyles.value}>{t.route}</Text>
                        <Text style={styles.mono}>{t.flight_number} · {t.flight_date}</Text>
                      </View>
                    </View>
                  ))}
                </View>
              </ScrollView>
            )}
          </View>
        );
      })}
      {!trips.items.length && !trips.loading && <Text style={styles.empty}>No flight found.</Text>}
      <Pagination pager={trips} label="flights" />
    </Card>
  );
}

const sealStyles = {
  table: { borderWidth: 1, borderColor: COLORS.border, borderRadius: 6, overflow: 'hidden' },
  tr: { flexDirection: 'row', borderBottomWidth: 1, borderBottomColor: COLORS.border },
  cell: { flex: 1, paddingHorizontal: 8, paddingVertical: 8, fontSize: 14, color: COLORS.text, borderRightWidth: 1, borderRightColor: COLORS.border },
  th: { fontWeight: '700' },
  cellBox: { flex: 1, paddingHorizontal: 8, paddingVertical: 6, borderRightWidth: 1, borderRightColor: COLORS.border },
  value: { fontSize: 15, color: COLORS.text, fontWeight: '600' },
};
