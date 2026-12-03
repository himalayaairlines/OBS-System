import React, { useEffect, useState } from 'react';
import { View } from 'react-native';
import { Text, TextInput } from '../text';

import { confirm } from '../dialog';
import { COLORS, styles } from '../theme';
import { journalTrip, readJournal, tripAction } from '../tripLocal';
import { Banner, Button, Field, Pill } from '../ui';

/*
 * 7.24: the end-of-flight stock return, one count per cart. Whichever crew
 * member counts a cart submits it (online or saved on the phone); a phone
 * that did not use a cart, or whose colleague counted it, says "entered on
 * another device". Once every cart is accounted for on this phone it moves on
 * to "Finish whole flight". The server adds the carts up.
 */
export default function CartReturns({ trip, online, user, extra, onChanged, onMessage }) {
  const carts = trip.carts || [];
  const [local, setLocal] = useState({});         // { cart: 'mine' | 'other' }
  const [counts, setCounts] = useState({});       // { cart: { productId: '12' } }
  const [remarks, setRemarks] = useState({});
  const [busy, setBusy] = useState(null);
  useEffect(() => {
    readJournal().then((j) => setLocal(j[trip.flight_id]?.cart_returns || {})).catch(() => {});
  }, [trip.flight_id]);

  const server = (c) => trip.cart_status?.[String(c)] || {};
  const stateOf = (c) => (server(c).submitted ? (server(c).by === user.employee_id ? 'mine' : 'server') : local[c] || null);
  const cell = (item, c) => item.carts?.[String(c)] || { loaded: 0, sold: 0, remaining: 0 };

  async function settle(next) {
    // Every cart accounted for: mine all -> the return is complete on the server;
    // any cart from another device -> this phone has done its part.
    const all = carts.every((c) => server(c).submitted || next[c]);
    if (!all) return;
    if (carts.some((c) => (next[c] || (server(c).submitted ? 'server' : null)) !== 'mine')) {
      await tripAction({ endpoint: `/flights/${trip.flight_id}/stock-return-by-other`,
        label: `Stock return ${trip.flight_number}: rest by another device`, flightId: trip.flight_id });
      await journalTrip(trip.flight_id, { return_by_other_at: new Date().toISOString() });
    } else {
      await journalTrip(trip.flight_id, { stock_return_at: new Date().toISOString() });
    }
  }

  async function submit(c) {
    const items = trip.items.filter((i) => cell(i, c).loaded > 0);
    const typed = counts[c] || {};
    const lines = items.map((i) => {
      const v = typed[i.product_id];
      return { product_id: i.product_id, declared_remaining: v === undefined || v === '' ? Math.max(0, cell(i, c).remaining) : Number(v) };
    });
    if (lines.some((l) => Number.isNaN(l.declared_remaining) || l.declared_remaining < 0)) {
      return onMessage?.({ tone: 'danger', text: 'Counts must be whole numbers, zero or more.' });
    }
    const left = lines.reduce((t, l) => t + l.declared_remaining, 0);
    const sure = await confirm({
      title: `Submit the Cart ${c} return?`,
      message: `${left} unit(s) left in Cart ${c}. The other cart is counted separately; the two are added together.`,
      confirmText: `Submit Cart ${c}`,
    });
    if (!sure) return;
    setBusy(c);
    try {
      const { result, queued } = await tripAction({
        endpoint: '/reconciliations',
        body: { flight_id: trip.flight_id, cart: c, lines, remarks: (remarks[c] || '').trim() || null, ...(extra ? extra() : {}) },
        label: `Cart ${c} stock return ${trip.flight_number}`, flightId: trip.flight_id,
      });
      const next = { ...local, [c]: 'mine' };
      setLocal(next);
      await journalTrip(trip.flight_id, { cart_returns: next });
      await settle(next);
      onMessage?.({
        tone: result?.conflict ? 'warning' : queued ? 'info' : 'success',
        text: result?.conflict
          ? `Cart ${c} had already been counted by another crew member; theirs stands and yours is shown to Management as a difference.`
          : queued ? `Cart ${c} saved on this phone. It uploads on Wi-Fi.` : `Cart ${c} submitted.`,
      });
      onChanged?.();
    } catch (error) {
      onMessage?.({ tone: 'danger', text: error.message });
    }
    setBusy(null);
  }

  async function byOther(c) {
    const sure = await confirm({
      title: `Cart ${c} entered on another device?`,
      message: `Choose this if you did not use Cart ${c}, or a colleague counts it on their phone.`,
      confirmText: 'Yes',
    });
    if (!sure) return;
    const next = { ...local, [c]: 'other' };
    setLocal(next);
    await journalTrip(trip.flight_id, { cart_returns: next });
    try { await settle(next); } catch (error) { onMessage?.({ tone: 'danger', text: error.message }); }
    onChanged?.();
  }

  async function undo(c) {
    const next = { ...local };
    delete next[c];
    setLocal(next);
    await journalTrip(trip.flight_id, { cart_returns: next });
    onChanged?.();
  }

  return (
    <View>
      {carts.map((c) => {
        const st = stateOf(c);
        const items = trip.items.filter((i) => cell(i, c).loaded > 0);
        const done = !!st;
        return (
          <View key={c} style={{ marginTop: 10, padding: 12, borderRadius: 10, borderWidth: 1, borderColor: done ? COLORS.border : COLORS.primary }}>
            <View style={styles.rowBetween}>
              <Text style={{ fontSize: 15, fontWeight: '800', color: COLORS.text }}>Cart {c}</Text>
              <Pill
                label={st === 'mine' ? 'SUBMITTED BY YOU' : st === 'server' ? `SUBMITTED BY ${server(c).by}` : st === 'other' ? 'ON ANOTHER DEVICE' : 'TO COUNT'}
                tone={st ? 'success' : 'warning'}
              />
            </View>
            <View style={[styles.rowBetween, { marginTop: 6, marginBottom: 2 }]}>
              <Text style={[styles.label, { flex: 2, marginBottom: 0 }]}>Product</Text>
              <Text style={[styles.label, { width: 48, textAlign: 'right', marginBottom: 0 }]}>Loaded</Text>
              <Text style={[styles.label, { width: 44, textAlign: 'right', marginBottom: 0 }]}>Sold</Text>
              <Text style={[styles.label, { width: 58, textAlign: 'right', marginBottom: 0 }]}>Expected</Text>
              <Text style={[styles.label, { width: 72, textAlign: 'right', marginBottom: 0 }]}>Counted</Text>
            </View>
            {items.map((i) => {
              const k = cell(i, c);
              const expected = Math.max(0, k.remaining);
              const typed = (counts[c] || {})[i.product_id];
              const saved = i.by_device?.[`CART${c}`];
              const value = done ? String(saved ?? (typed ?? expected)) : typed === undefined ? String(expected) : typed;
              return (
                <View key={i.product_id} style={[styles.rowBetween, { paddingVertical: 4 }]}>
                  <Text style={{ flex: 2, fontSize: 13 }} numberOfLines={1}>{i.product_name}</Text>
                  <Text style={{ width: 48, fontSize: 13, textAlign: 'right' }}>{k.loaded}</Text>
                  <Text style={{ width: 44, fontSize: 13, textAlign: 'right' }}>{k.sold}</Text>
                  <Text style={{ width: 58, fontSize: 13, textAlign: 'right' }}>{expected}</Text>
                  <TextInput
                    value={value}
                    editable={!done}
                    onChangeText={(t) => setCounts((cur) => ({ ...cur, [c]: { ...(cur[c] || {}), [i.product_id]: t.replace(/[^0-9]/g, '') } }))}
                    keyboardType="number-pad"
                    accessibilityLabel={`Cart ${c} ${i.product_name} counted`}
                    style={[styles.input, { width: 72, paddingVertical: 4, textAlign: 'right', marginBottom: 0,
                      borderColor: Number(value || 0) === expected ? COLORS.border : COLORS.warning }]}
                  />
                </View>
              );
            })}
            {!items.length && <Text style={styles.mono}>Nothing was loaded in Cart {c}.</Text>}
            {!done && (
              <>
                <Field label={`Remarks for Cart ${c} (optional)`} value={remarks[c] || ''} onChangeText={(t) => setRemarks({ ...remarks, [c]: t })}
                  multiline placeholder="e.g. one can dented" style={{ marginTop: 8 }} />
                <Button title={busy === c ? 'Saving…' : online ? `Submit Cart ${c} return` : `SUBMIT CART ${c} (uploads on Wi-Fi)`}
                  tone={online ? 'primary' : 'warning'} onPress={() => submit(c)} disabled={!!busy} />
                <Button title={`Cart ${c} entered on another device`} tone="ghost" small style={{ marginTop: 8 }} onPress={() => byOther(c)} disabled={!!busy} />
              </>
            )}
            {st === 'other' && (
              <Button title="Undo: I will count this cart here" tone="ghost" small style={{ marginTop: 6, alignSelf: 'flex-start' }} onPress={() => undo(c)} />
            )}
          </View>
        );
      })}
      {carts.every((c) => stateOf(c)) && (
        <Banner tone="success" message="Both carts are accounted for on this phone. The carts are added together on the server. Next: “Finish whole flight” on the Sales page." />
      )}
      <Text style={[styles.mono, { marginTop: 6 }]}>
        Expected = what was loaded in the cart less every sale made from it (all phones once they have synced). Type what is actually in each cart.
      </Text>
    </View>
  );
}
