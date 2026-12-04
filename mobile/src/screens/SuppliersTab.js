import React, { useCallback, useEffect, useState } from 'react';
import { View } from 'react-native';
import { Text, TextInput } from '../text';

import { api } from '../api';
import { COLORS, npr, styles } from '../theme';
import { Banner, Button, Card, Chip, Field, Notice, OptionModal, Pill, SectionTitle, Select } from '../ui';
import ListExport from './ListExport';

/*
 * 7.24: suppliers — contact details, the products each supplies with price and
 * lead time, performance from their orders, and the cost history of a product.
 */
const EMPTY = { name: '', contact_person: '', phone: '', email: '', address: '', notes: '', active: true };
const pct = (v) => (v == null ? '—' : `${v}%`);

export default function SuppliersTab({ products, canEdit }) {
  const [list, setList] = useState([]);
  const [message, setMessage] = useState(null);
  const [form, setForm] = useState(null);           // { id?, ...fields }
  const [prices, setPrices] = useState(null);       // { supplier, rows: [{product_id, price, lead, preferred}] }
  const [picker, setPicker] = useState(false);
  const [historyFor, setHistoryFor] = useState(null);
  const [history, setHistory] = useState(null);
  const [historyPicker, setHistoryPicker] = useState(false);

  const load = useCallback(async () => {
    try { setList(await api('/suppliers?include_inactive=true')); } catch (e) { setMessage({ tone: 'danger', text: e.message }); }
  }, []);
  useEffect(() => { load(); }, [load]);
  useEffect(() => {
    if (!historyFor) return;
    api(`/products/${historyFor}/cost-history`).then(setHistory).catch((e) => setMessage({ tone: 'danger', text: e.message }));
  }, [historyFor]);

  async function saveSupplier() {
    try {
      const body = { ...form };
      delete body.id;
      const saved = await api(form.id ? `/suppliers/${form.id}` : '/suppliers', { method: form.id ? 'PUT' : 'POST', body });
      setMessage({ tone: 'success', text: `${saved.name} saved.` });
      setForm(null);
      load();
    } catch (e) { setMessage({ tone: 'danger', text: e.message }); }
  }

  async function savePrices() {
    try {
      const body = { products: prices.rows.map((r) => ({
        product_id: r.product_id, price: r.price === '' ? null : Number(r.price),
        lead_time_days: r.lead === '' ? null : Number(r.lead), preferred: !!r.preferred,
      })) };
      await api(`/suppliers/${prices.supplier.id}/products`, { method: 'PUT', body });
      setMessage({ tone: 'success', text: `Products and prices of ${prices.supplier.name} saved. Price changes are kept in the cost history.` });
      setPrices(null);
      load();
    } catch (e) { setMessage({ tone: 'danger', text: e.message }); }
  }

  const name = (id) => products.find((p) => p.product_id === id)?.product_name || `#${id}`;
  const setRow = (i, patch) => setPrices((p) => ({ ...p, rows: p.rows.map((r, j) => (j === i ? { ...r, ...patch } : r)) }));

  return (
    <>
      {message && <Notice message={message} />}
      <Card>
        <SectionTitle title="Suppliers" description="Who supplies what, at what price, and how reliably (from their orders)."
          right={canEdit && !form ? <Button title="+ Supplier" small onPress={() => setForm({ ...EMPTY })} /> : null} />
        {!list.length && <Text style={styles.empty}>No suppliers yet.</Text>}
        {!!list.length && (
          <ListExport title="Suppliers" rows={list} columns={[
            { label: 'Supplier', value: (s) => s.name }, { label: 'Contact', value: (s) => s.contact_person },
            { label: 'Phone', value: (s) => s.phone }, { label: 'E-mail', value: (s) => s.email },
            { label: 'Orders', value: (s) => s.performance.orders }, { label: 'On time %', value: (s) => s.performance.on_time_pct },
            { label: 'Delivered %', value: (s) => s.performance.fill_rate_pct }, { label: 'Short pcs', value: (s) => s.performance.short_units },
            { label: 'Damaged pcs', value: (s) => s.performance.damaged_units },
            { label: 'Products', value: (s) => s.products.map((p) => `${p.product_name}${p.price != null ? ` ${p.price}` : ''}`).join('; ') },
            { label: 'Active', value: (s) => (s.active ? 'Yes' : 'No') },
          ]} />
        )}
        {list.map((s) => (
          <View key={s.id} style={[styles.listRow, { paddingVertical: 12 }]}>
            <View style={styles.rowBetween}>
              <Text style={{ fontSize: 15, fontWeight: '700', color: COLORS.text, flex: 1 }}>{s.name}</Text>
              {!s.active && <Pill label="INACTIVE" tone="muted" />}
            </View>
            <Text style={styles.mono}>{[s.contact_person, s.phone, s.email].filter(Boolean).join(' · ') || 'No contact details'}</Text>
            <View style={[styles.wrap, { marginTop: 6 }]}>
              <Pill label={`${s.performance.orders} order(s)`} tone="info" />
              <Pill label={`On time ${pct(s.performance.on_time_pct)}`} tone={s.performance.on_time_pct == null ? 'muted' : s.performance.on_time_pct >= 90 ? 'success' : 'warning'} />
              <Pill label={`Delivered ${pct(s.performance.fill_rate_pct)}`} tone={s.performance.fill_rate_pct == null ? 'muted' : s.performance.fill_rate_pct >= 98 ? 'success' : 'warning'} />
              {!!s.performance.short_units && <Pill label={`${s.performance.short_units} short`} tone="warning" />}
              {!!s.performance.damaged_units && <Pill label={`${s.performance.damaged_units} damaged`} tone="danger" />}
            </View>
            {!!s.products.length && (
              <Text style={[styles.mono, { marginTop: 4 }]}>
                {s.products.map((p) => `${p.product_name}${p.price != null ? ` ${npr(p.price)}` : ''}${p.lead_time_days != null ? ` (${p.lead_time_days} d)` : ''}${p.preferred ? ' ★' : ''}`).join(' · ')}
              </Text>
            )}
            {canEdit && (
              <View style={[styles.row, styles.gap8, { marginTop: 6 }]}>
                <Button title="Edit" small tone="ghost" onPress={() => setForm({ ...EMPTY, ...s, contact_person: s.contact_person || '', phone: s.phone || '', email: s.email || '', address: s.address || '', notes: s.notes || '', active: !!s.active })} />
                <Button title="Products & prices" small tone="secondary" onPress={() => setPrices({
                  supplier: s,
                  rows: s.products.map((p) => ({ product_id: p.product_id, price: p.price == null ? '' : String(p.price), lead: p.lead_time_days == null ? '' : String(p.lead_time_days), preferred: !!p.preferred })),
                })} />
              </View>
            )}
          </View>
        ))}
      </Card>

      {!!form && (
        <Card style={{ borderColor: COLORS.primary, borderWidth: 1 }}>
          <SectionTitle title={form.id ? `Edit ${form.name}` : 'New supplier'} />
          <Field label="Name" value={form.name} onChangeText={(v) => setForm({ ...form, name: v })} />
          <View style={[styles.row, styles.gap8, { flexWrap: 'wrap' }]}>
            <Field label="Contact person" value={form.contact_person} onChangeText={(v) => setForm({ ...form, contact_person: v })} style={{ flex: 1, minWidth: 180 }} />
            <Field label="Phone" value={form.phone} onChangeText={(v) => setForm({ ...form, phone: v })} style={{ flex: 1, minWidth: 140 }} />
            <Field label="E-mail (purchase orders are sent here)" value={form.email} autoCapitalize="none" keyboardType="email-address"
              onChangeText={(v) => setForm({ ...form, email: v.trim() })} style={{ flex: 1.4, minWidth: 220 }} />
          </View>
          <Field label="Address" value={form.address} onChangeText={(v) => setForm({ ...form, address: v })} />
          <Field label="Notes" value={form.notes} onChangeText={(v) => setForm({ ...form, notes: v })} multiline />
          {!!form.id && (
            <View style={[styles.wrap, { marginBottom: 8 }]}>
              <Chip label="Active" active={form.active} onPress={() => setForm({ ...form, active: true })} />
              <Chip label="Inactive" active={!form.active} onPress={() => setForm({ ...form, active: false })} />
            </View>
          )}
          <View style={[styles.row, styles.gap8]}>
            <Button title="Save supplier" onPress={saveSupplier} disabled={form.name.trim().length < 2} />
            <Button title="Cancel" tone="ghost" onPress={() => setForm(null)} />
          </View>
        </Card>
      )}

      {!!prices && (
        <Card style={{ borderColor: COLORS.primary, borderWidth: 1 }}>
          <SectionTitle title={`Products & prices · ${prices.supplier.name}`}
            description="Price per piece and lead time in days. ★ Preferred = the supplier suggested for reorders of that product." />
          {prices.rows.map((r, i) => (
            <View key={r.product_id} style={[styles.row, { gap: 8, alignItems: 'center', paddingVertical: 4, flexWrap: 'wrap' }]}>
              <Text style={{ flex: 2, minWidth: 140, fontSize: 13, fontWeight: '600' }}>{name(r.product_id)}</Text>
              <TextInput value={r.price} placeholder="Price" placeholderTextColor={COLORS.faint} keyboardType="decimal-pad"
                accessibilityLabel={`Price of ${name(r.product_id)}`} onChangeText={(v) => setRow(i, { price: v.replace(/[^0-9.]/g, '') })}
                style={[styles.input, { width: 96, paddingVertical: 6, marginBottom: 0 }]} />
              <TextInput value={r.lead} placeholder="Days" placeholderTextColor={COLORS.faint} keyboardType="number-pad"
                accessibilityLabel={`Lead time of ${name(r.product_id)}`} onChangeText={(v) => setRow(i, { lead: v.replace(/[^0-9]/g, '') })}
                style={[styles.input, { width: 70, paddingVertical: 6, marginBottom: 0 }]} />
              <Chip label={r.preferred ? '★ Preferred' : 'Preferred?'} active={r.preferred} onPress={() => setRow(i, { preferred: !r.preferred })} />
              <Button title="×" small tone="ghost" onPress={() => setPrices((p) => ({ ...p, rows: p.rows.filter((_, j) => j !== i) }))} />
            </View>
          ))}
          <Button title="+ Add products" small tone="ghost" style={{ alignSelf: 'flex-start', marginTop: 6 }} onPress={() => setPicker(true)} />
          <View style={[styles.row, styles.gap8, { marginTop: 8 }]}>
            <Button title="Save products & prices" onPress={savePrices} />
            <Button title="Cancel" tone="ghost" onPress={() => setPrices(null)} />
          </View>
        </Card>
      )}

      <Card>
        <SectionTitle title="Cost history" description="What a product has cost over time, by supplier: price lists and approved orders." />
        <Select label="Product" valueLabel={historyFor ? name(historyFor) : null} placeholder="Choose a product" onPress={() => setHistoryPicker(true)} />
        {!!history && (
          <>
            {history.change_pct != null && (
              <Banner tone={history.change_pct > 0 ? 'warning' : 'success'}
                message={`${history.product.product_name}: ${npr(history.first)} → ${npr(history.latest)} (${history.change_pct > 0 ? '+' : ''}${history.change_pct}%).`} />
            )}
            {history.history.slice().reverse().map((h) => (
              <View key={h.id} style={[styles.rowBetween, styles.listRow]}>
                <View style={styles.flex1}>
                  <Text style={{ fontSize: 13, fontWeight: '600' }}>{npr(h.price)}{h.change_pct != null ? `  (${h.change_pct > 0 ? '+' : ''}${h.change_pct}%)` : ''}</Text>
                  <Text style={styles.mono}>{String(h.recorded_at).slice(0, 10)} · {h.supplier_name || 'no supplier'} · {h.source === 'PO' ? `order ${h.reference}` : 'price list'}</Text>
                </View>
              </View>
            ))}
            {!history.history.length && <Text style={styles.empty}>No cost recorded yet for this product.</Text>}
          </>
        )}
      </Card>

      <OptionModal
        visible={picker} multi searchable title="Products this supplier supplies"
        options={products.map((p) => ({ value: p.product_id, label: p.product_name, sub: p.product_code }))}
        selectedValue={(prices?.rows || []).map((r) => r.product_id)}
        onSelect={(value) => setPrices((p) => (p.rows.some((r) => r.product_id === value)
          ? { ...p, rows: p.rows.filter((r) => r.product_id !== value) }
          : { ...p, rows: [...p.rows, { product_id: value, price: '', lead: '', preferred: false }] }))}
        onClose={() => setPicker(false)}
      />
      <OptionModal
        visible={historyPicker} searchable title="Cost history of"
        options={products.map((p) => ({ value: p.product_id, label: p.product_name, sub: p.product_code }))}
        selectedValue={historyFor}
        onSelect={(value) => { setHistoryFor(value); setHistoryPicker(false); }}
        onClose={() => setHistoryPicker(false)}
      />
    </>
  );
}

/** 7.24: products at or below their reorder level, ready to put on an order. */
export function ReorderSuggestions({ onUse }) {
  const [rows, setRows] = useState(null);
  useEffect(() => { api('/orders/reorder-suggestions').then(setRows).catch(() => setRows([])); }, []);
  if (!rows || !rows.length) return null;
  return (
    <Card style={{ borderColor: COLORS.warning, borderWidth: 1 }}>
      <SectionTitle title={`Reorder suggestions (${rows.length})`}
        description="At or below the reorder level. Suggested = two reorder levels or 30 days of loading, whichever is more, less stock and what is already on order."
        right={<Button title="Put all on the order" small onPress={() => onUse(rows)} />} />
      {rows.map((r) => (
        <View key={r.product_id} style={[styles.rowBetween, styles.listRow]}>
          <View style={styles.flex1}>
            <Text style={{ fontSize: 14, fontWeight: '600', color: COLORS.text }}>{r.product_name}</Text>
            <Text style={styles.mono}>
              {r.quantity} in stock · reorder at {r.reorder_level} · {r.used_30_days} loaded in 30 days{r.on_order ? ` · ${r.on_order} on order` : ''}
              {r.supplier_name ? ` · ${r.supplier_name} ${npr(r.unit_cost)}${r.lead_time_days != null ? `, ${r.lead_time_days} days` : ''}` : ''}
            </Text>
          </View>
          <Button title={`Order ${r.suggested}`} small tone="secondary" onPress={() => onUse([r])} />
        </View>
      ))}
    </Card>
  );
}
