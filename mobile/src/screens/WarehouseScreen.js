import React, { useCallback, useEffect, useRef, useState } from 'react';
import { ScrollView, View } from 'react-native';
import { Text, TextInput } from '../text';

import * as FileSystem from 'expo-file-system/legacy';
import * as Sharing from 'expo-sharing';

import { api, downloadReport } from '../api';
import { confirm } from '../dialog';
import { usePaged } from '../paging';
import { BarChart } from '../charts';
import SuppliersTab, { ReorderSuggestions } from './SuppliersTab';
import ListExport from './ListExport';
import { COLORS, compact, npr, styles, todayString } from '../theme';
import {
  Banner, Button, CalendarModal, Card, Chip, DataTable, Field, FrozenTable, Metric, Notice,
  OptionModal, PageHeader, Pagination, Pill, SearchBar, SectionTitle, Select, StockPill,
  RemarkLine,
} from '../ui';

export default function WarehouseScreen({ user }) {
  const canApprove = user.permissions?.includes('warehouse_approve');
  const [tab, setTab] = useState('stock');
  const [dashboard, setDashboard] = useState(null);
  const [orders, setOrders] = useState([]);
  const [recons, setRecons] = useState([]);
  const [message, setMessage] = useState(null);

  const [request, setRequest] = useState({});
  const [remarks, setRemarks] = useState('');
  const [productPicker, setProductPicker] = useState(false);
  const [adjust, setAdjust] = useState({ product_id: null, quantity: '', remarks: '' });
  const [adjustPicker, setAdjustPicker] = useState(false);
  // 7.22: edit a product's stock on hand to the counted figure, with remarks.
  const [edit, setEdit] = useState(null);
  const [editBusy, setEditBusy] = useState(false);
  const scrollRef = useRef(null);
  const stockCardY = useRef(0);
  const [receipt, setReceipt] = useState({ product_id: null, quantity: '', remarks: '', batch_no: '', expiry_date: '' });
  // 7.24: batch number and expiry date per order line being received.
  const [receiveBatch, setReceiveBatch] = useState({});
  const [receiptPicker, setReceiptPicker] = useState(false);
  const [orderMode, setOrderMode] = useState('existing');
  // 7.24: the supplier of the order being raised, and the suppliers to choose from.
  const [orderSupplier, setOrderSupplier] = useState(null);
  const [supplierList, setSupplierList] = useState([]);
  const [supplierPicker, setSupplierPicker] = useState(false);
  const [receiveExtra, setReceiveExtra] = useState({ invoice_no: '', damaged: {} });
  const [stockSearch, setStockSearch] = useState('');
  const [orderForm, setOrderForm] = useState({
    po_code: 'ANC', supply_type: 'OBS',
    order_placement_date: todayString(), delivery_date: '',
  });
  const [orderCalendar, setOrderCalendar] = useState(null);
  const [newLines, setNewLines] = useState([]);
  // 7.24: an existing product is added through the same box as a new one.
  const EMPTY_EXISTING = { product_id: null, quantity: '', unit_cost: '' };
  const [existing, setExisting] = useState(EMPTY_EXISTING);
  const [newProduct, setNewProduct] = useState({
    new_product_code: '', new_product_name: '', new_product_category: 'Beverage',
    new_product_unit: 'pcs', new_selling_price: '', unit_cost: '', quantity: '',
    new_reorder_level: '20',
  });
  const [poFilter, setPoFilter] = useState({
    status: '', supply_type: '', delivery_from: '', delivery_to: '',
  });
  const [poCalendar, setPoCalendar] = useState(null);
  const [poPicker, setPoPicker] = useState(null);
  const [receiveFor, setReceiveFor] = useState(null);
  const [receiveLines, setReceiveLines] = useState({});
  const [receiveMeta, setReceiveMeta] = useState({ received_date: todayString(), received_location: 'SGG' });
  const [receiveCalendar, setReceiveCalendar] = useState(false);
  const [exporting, setExporting] = useState(false);

  // The PO register and the movement ledger grow for ever, so they are paged
  // on the server with every filter applied there, not on the device.
  const poQuery = ['status', 'supply_type', 'delivery_from', 'delivery_to']
    .filter((key) => poFilter[key]).map((key) => `${key}=${encodeURIComponent(poFilter[key])}`).join('&');
  const po = usePaged(`/orders${poQuery ? `?${poQuery}` : ''}`, { enabled: tab === 'po' });
  const moves = usePaged('/main-inventory/movements', { enabled: tab === 'ledger' });
  // A post-flight return opened from the ledger (7.15).
  const [openReturn, setOpenReturn] = useState(null);

  const load = useCallback(async () => {
    try {
      const [d, o] = await Promise.all([
        api('/warehouse/dashboard'),
        // Only pending requests are acted on in Approvals; that list stays short.
        api('/orders?status=PENDING'),
      ]);
      setDashboard(d);
      setOrders(o);
      if (canApprove) setRecons(await api('/reconciliations?status=PENDING'));
    } catch (error) {
      setMessage({ tone: 'danger', text: error.message });
    }
  }, [canApprove]);

  useEffect(() => { load(); }, [load]);
  useEffect(() => {
    if (tab === 'order') api('/suppliers').then(setSupplierList).catch(() => setSupplierList([]));
  }, [tab]);

  // 7.24: reorder suggestions onto the order being raised (existing products), with the supplier and its price.
  function applySuggestions(rows) {
    setRequest((previous) => {
      const next = { ...previous };
      rows.forEach((r) => { next[r.product_id] = { quantity: String(r.suggested), unit_cost: String(r.unit_cost ?? '') }; });
      return next;
    });
    const sups = [...new Set(rows.map((r) => r.supplier_id).filter(Boolean))];
    if (sups.length === 1 && !orderSupplier) setOrderSupplier(sups[0]);
    setOrderMode('existing');
    setMessage({ tone: 'info', text: `${rows.length} product(s) put on the order below. Check the quantities, then submit.` });
  }

  // After any change: summary, pending lists and whichever paged list is open.
  const refresh = () => { load(); po.reload(); moves.reload(); };

  async function addStock() {
    try {
      await api('/main-inventory/receive', {
        method: 'POST',
        body: {
          product_id: receipt.product_id,
          quantity: Number(receipt.quantity),
          remarks: receipt.remarks,
          batch_no: receipt.batch_no.trim() || null,
          expiry_date: receipt.expiry_date.trim() || null,
        },
      });
      setMessage({ tone: 'success', text: 'Stock added to main inventory.' });
      setReceipt({ product_id: null, quantity: '', remarks: '', batch_no: '', expiry_date: '' });
      refresh();
    } catch (error) {
      setMessage({ tone: 'danger', text: error.message });
    }
  }

  async function exportPoRegister() {
    setExporting(true);
    try {
      const parts = [];
      if (poFilter.status) parts.push(`status=${poFilter.status}`);
      if (poFilter.supply_type) parts.push(`supply_type=${poFilter.supply_type}`);
      if (poFilter.delivery_from) parts.push(`delivery_from=${poFilter.delivery_from}`);
      if (poFilter.delivery_to) parts.push(`delivery_to=${poFilter.delivery_to}`);
      await downloadReport(parts.join('&'), FileSystem, Sharing, '/reports/po-register.xlsx');
      setMessage({ tone: 'success', text: 'PO register exported.' });
    } catch (error) {
      setMessage({ tone: 'danger', text: `Export failed: ${error.message}` });
    }
    setExporting(false);
  }

  async function submitReceipt() {
    try {
      const updated = await api(`/orders/${receiveFor.id}/receive`, {
        method: 'PUT',
        body: {
          items: receiveFor.items.map((item) => ({
            product_id: item.product_id,
            received_quantity: Number(receiveLines[item.product_id] ?? item.received_quantity),
            damaged_quantity: Number(receiveExtra.damaged[item.product_id] ?? item.damaged_quantity ?? 0),
            batch_no: (receiveBatch[item.product_id]?.batch_no || '').trim() || null,
            expiry_date: (receiveBatch[item.product_id]?.expiry_date || '').trim() || null,
          })),
          received_date: receiveMeta.received_date,
          received_location: receiveMeta.received_location,
          invoice_no: receiveExtra.invoice_no.trim() || null,
        },
      });
      setMessage({
        tone: 'success',
        text: `${updated.order_no} marked ${updated.status.toLowerCase()}. Received pieces have been added to the warehouse.`,
      });
      setReceiveFor(null);
      refresh();
    } catch (error) {
      setMessage({ tone: 'danger', text: error.message });
    }
  }

  function addExistingLine() {
    const quantity = Number(existing.quantity || 0);
    if (!existing.product_id || quantity <= 0) {
      return setMessage({ tone: 'warning', text: 'Choose a product and type the quantity.' });
    }
    if (request[existing.product_id]) {
      return setMessage({ tone: 'warning', text: 'This product is already on the order. Change its line below instead.' });
    }
    setRequest((previous) => ({ ...previous, [existing.product_id]: { quantity: String(quantity), unit_cost: existing.unit_cost } }));
    setExisting(EMPTY_EXISTING);
    setMessage(null);
  }

  function addNewLine() {
    const line = {
      quantity: Number(newProduct.quantity || 0),
      unit_cost: Number(newProduct.unit_cost || 0),
      new_product_code: newProduct.new_product_code.trim().toUpperCase(),
      new_product_name: newProduct.new_product_name.trim(),
      new_product_category: newProduct.new_product_category.trim() || 'General',
      new_product_unit: newProduct.new_product_unit.trim() || 'pcs',
      new_selling_price: Number(newProduct.new_selling_price || 0),
      new_reorder_level: Number(newProduct.new_reorder_level || 20),
    };
    if (!line.new_product_code || !line.new_product_name || line.quantity <= 0) {
      return setMessage({ tone: 'warning', text: 'A new product needs a code, a name and a quantity.' });
    }
    setNewLines((previous) => [...previous, line]);
    setNewProduct({
      new_product_code: '', new_product_name: '', new_product_category: 'Beverage',
      new_product_unit: 'pcs', new_selling_price: '', unit_cost: '', quantity: '',
      new_reorder_level: '20',
    });
    setMessage(null);
  }

  async function submitOrder() {
    const items = [
      ...Object.entries(request)
        .filter(([, line]) => Number(line.quantity) > 0)
        .map(([id, line]) => ({ product_id: Number(id), quantity: Number(line.quantity), unit_cost: Number(line.unit_cost || 0) })),
      ...newLines,
    ];
    if (!items.length) return setMessage({ tone: 'warning', text: 'Add at least one product to the order.' });
    try {
      const order = await api('/orders', {
        method: 'POST',
        body: {
          items,
          remarks,
          supplier_id: orderSupplier,
          po_code: orderForm.po_code,
          supply_type: orderForm.supply_type,
          order_placement_date: orderForm.order_placement_date,
          expected_delivery_date: orderForm.delivery_date || null,
        },
      });
      setMessage({
        tone: 'success',
        text: `Order ${order.order_no} raised and sent for approval.`
          + (order.notified ? ` ${order.notified} inventory user(s) notified.` : '')
          + (order.has_new_products
            ? ' The new product(s) will be created once the Inventory approves it.'
            : ''),
      });
      setRequest({}); setRemarks(''); setNewLines([]); setExisting(EMPTY_EXISTING); setOrderSupplier(null);
      refresh();
    } catch (error) {
      setMessage({ tone: 'danger', text: error.message });
    }
  }

  async function reviewOrder(order, approve) {
    try {
      const done = await api(`/orders/${order.id}/review`, {
        method: 'PUT',
        body: { approve, review_remarks: approve ? 'Approved' : 'Rejected on review' },
      });
      setMessage({
        tone: approve ? 'success' : 'info',
        text: approve
          ? `Order ${order.order_no} approved. Stock is added when it is received.`
            + (done.email_job ? ` The PO was e-mailed to ${done.supplier_name} (${done.emailed_to}).` : done.supplier_name ? ' The PO was not e-mailed (no supplier e-mail or SMTP not set up); download the PDF from the PO register.' : '')
          : `Order ${order.order_no} rejected.`,
      });
      refresh();
    } catch (error) {
      setMessage({ tone: 'danger', text: error.message });
    }
  }

  async function reviewRecon(recon, approve) {
    try {
      await api(`/reconciliations/${recon.id}/review`, {
        method: 'PUT',
        body: { approve, review_remarks: approve ? 'Counted and accepted' : 'Recount required' },
      });
      setMessage({
        tone: approve ? 'success' : 'info',
        text: approve
          ? 'Approved — leftover stock has returned to main inventory and the flight is closed.'
          : 'Sent back to the crew for a recount.',
      });
      refresh();
    } catch (error) {
      setMessage({ tone: 'danger', text: error.message });
    }
  }

  function startEdit(item) {
    setEdit({ product_id: item.product_id, name: item.product_name, unit: item.unit, current: item.quantity,
      currentReorder: item.reorder_level, quantity: String(item.quantity), reorder: String(item.reorder_level), remarks: '' });
    setTimeout(() => scrollRef.current?.scrollTo?.({ y: Math.max(0, stockCardY.current - 10), animated: true }), 50);
  }

  async function saveEdit() {
    const quantity = Number(edit.quantity);
    const reorder = edit.reorder === '' ? null : Number(edit.reorder);
    if (!edit.remarks.trim()) return setMessage({ tone: 'danger', text: 'Remarks are required to edit the stock.' });
    const sure = await confirm({
      title: `Save ${edit.name}?`,
      message: `Warehouse stock ${edit.current} \u2192 ${quantity} ${edit.unit} (${quantity - edit.current >= 0 ? '+' : ''}${quantity - edit.current})`
        + (reorder !== null && reorder !== edit.currentReorder ? `, reorder level ${edit.currentReorder} \u2192 ${reorder}` : '')
        + `. Remarks: ${edit.remarks.trim()}`,
      confirmText: 'Save stock',
    });
    if (!sure) return;
    setEditBusy(true);
    try {
      const result = await api('/main-inventory/stock', {
        method: 'PUT',
        body: { product_id: edit.product_id, quantity, reorder_level: reorder, remarks: edit.remarks.trim() },
      });
      setMessage({ tone: 'success', text: `${edit.name}: ${result.balance} ${edit.unit} in the warehouse. Recorded in the movements and the audit log.` });
      setEdit(null);
      refresh();
    } catch (error) {
      setMessage({ tone: 'danger', text: error.message });
    }
    setEditBusy(false);
  }

  async function submitAdjust() {
    try {
      await api('/main-inventory/adjust', {
        method: 'POST',
        body: {
          product_id: adjust.product_id,
          quantity: Number(adjust.quantity),
          remarks: adjust.remarks,
        },
      });
      setMessage({ tone: 'success', text: 'Stock adjusted.' });
      setAdjust({ product_id: null, quantity: '', remarks: '' });
      refresh();
    } catch (error) {
      setMessage({ tone: 'danger', text: error.message });
    }
  }

  if (!dashboard) {
    return (
      <ScrollView style={styles.screen} contentContainerStyle={styles.scroll}>
        <PageHeader title="Main Inventory" />
        {message && <Notice message={message} />}
        <Text style={styles.empty}>Loading warehouse data…</Text>
      </ScrollView>
    );
  }

  const filteredOrders = po.items;

  const tabs = [
    { key: 'stock', label: 'Stock' },
    ...(canApprove ? [{ key: 'add', label: 'Add stock' }] : []),
    { key: 'order', label: 'Request order' },
    { key: 'po', label: 'PO register' },
    { key: 'suppliers', label: 'Suppliers' },
    { key: 'approvals', label: `Approvals${(dashboard.pending_orders + dashboard.pending_reconciliations) ? ` (${dashboard.pending_orders + dashboard.pending_reconciliations})` : ''}` },
    { key: 'ledger', label: 'Movements' },
  ];

  return (
    <ScrollView ref={scrollRef} style={styles.screen} contentContainerStyle={styles.scroll}>
      <PageHeader
        title="Main Inventory"
        description="Central warehouse feeding the OBS trolleys. Stock moves automatically on load and return."
      />
      <View style={[styles.wrap, { marginBottom: 14 }]}>
        {tabs.map((item) => (
          <Chip key={item.key} label={item.label} active={tab === item.key} onPress={() => setTab(item.key)} />
        ))}
      </View>
      {message && <Notice message={message} />}

      {!!dashboard.low_stock_count && (
        <Banner
          tone={dashboard.out_of_stock_count ? 'danger' : 'warning'}
          message={`${dashboard.low_stock_count} product(s) at or below the reorder level`
            + (dashboard.out_of_stock_count ? `, and ${dashboard.out_of_stock_count} completely out of stock.` : '.')
            + ' Raise an order request from the tab above.'}
        />
      )}

      {tab === 'stock' && (
        <>
          <Card>
            <View style={styles.wrap}>
              <Metric label="Products" value={String(dashboard.total_products)} />
              <Metric label="Units in warehouse" value={compact(dashboard.total_units)} tone="primary" />
              <Metric label="Units on aircraft" value={compact(dashboard.units_on_aircraft)} />
              <Metric label="Stock value" value={npr(dashboard.stock_value)} />
              <Metric
                label="Low stock"
                value={String(dashboard.low_stock_count)}
                tone={dashboard.low_stock_count ? 'danger' : 'success'}
              />
              <Metric label="Pending approvals" value={String(dashboard.pending_orders + dashboard.pending_reconciliations)} />
            </View>
          </Card>

          {!!(dashboard.expiring || []).length && (
            <Card style={{ borderColor: COLORS.warning, borderWidth: 1 }}>
              <SectionTitle title={`Expiring within 30 days (${dashboard.expiring.length})`}
                description="Load these first (first expiry, first out). Expired stock should be taken out of the warehouse." />
              <ListExport title="Expiring stock" rows={dashboard.expiring} columns={[
                { label: 'Product', value: (b) => b.product_name }, { label: 'Batch', value: (b) => b.batch_no },
                { label: 'Expiry', value: (b) => b.expiry_date }, { label: 'Days left', value: (b) => b.days_left },
                { label: 'Pieces', value: (b) => b.remaining_qty }, { label: 'Status', value: (b) => b.status },
              ]} />
              {dashboard.expiring.map((b) => (
                <View key={b.id} style={[styles.rowBetween, styles.listRow]}>
                  <View style={styles.flex1}>
                    <Text style={{ fontSize: 14, fontWeight: '600', color: COLORS.text }}>{b.product_name}</Text>
                    <Text style={styles.mono}>Batch {b.batch_no || '(no number)'} · {b.remaining_qty} pcs left</Text>
                  </View>
                  <Pill label={b.status === 'EXPIRED' ? `EXPIRED ${b.expiry_date}` : `${b.days_left} DAYS · ${b.expiry_date}`}
                    tone={b.status === 'EXPIRED' ? 'danger' : 'warning'} />
                </View>
              ))}
            </Card>
          )}
          <View onLayout={(e) => { stockCardY.current = e.nativeEvent.layout.y; }} />
          <Card>
            <SectionTitle title="Stock on hand" description={canApprove ? 'Tap Edit on a product to set the stock to what is actually there; remarks are required.' : undefined} />
            <BarChart
              data={dashboard.items.slice(0, 8).map((i) => ({
                label: i.product_name.split(' ')[0],
                value: i.quantity,
                color: i.low_stock ? COLORS.danger : COLORS.primary,
              }))}
              format={compact}
            />
            {!!edit && (
              <View style={{ padding: 12, borderRadius: 10, backgroundColor: COLORS.primarySoft, marginVertical: 8 }}>
                <Text style={{ fontSize: 15, fontWeight: '700', color: COLORS.text }}>Edit stock · {edit.name}</Text>
                <Text style={[styles.mono, { marginBottom: 6 }]}>Now {edit.current} {edit.unit} in the warehouse · reorder at {edit.currentReorder}</Text>
                <View style={[styles.row, styles.gap8, { flexWrap: 'wrap' }]}>
                  <Field
                    label={`Stock in warehouse (${edit.unit})`}
                    value={edit.quantity}
                    onChangeText={(v) => setEdit({ ...edit, quantity: v.replace(/[^0-9]/g, '').slice(0, 8) })}
                    keyboardType="number-pad"
                    hint={edit.quantity !== '' && Number(edit.quantity) !== edit.current
                      ? `${Number(edit.quantity) > edit.current ? '+' : ''}${Number(edit.quantity) - edit.current} against now`
                      : 'Type what is actually in the warehouse.'}
                    style={{ flex: 1, minWidth: 160 }}
                  />
                  <Field
                    label="Reorder at"
                    value={edit.reorder}
                    onChangeText={(v) => setEdit({ ...edit, reorder: v.replace(/[^0-9]/g, '').slice(0, 8) })}
                    keyboardType="number-pad"
                    hint="Low stock is flagged at or below this."
                    style={{ flex: 1, minWidth: 120 }}
                  />
                </View>
                <Field
                  label="Remarks (required)"
                  value={edit.remarks}
                  onChangeText={(v) => setEdit({ ...edit, remarks: v })}
                  multiline
                  placeholder="e.g. Physical count 2 Dec: 3 bottles broken"
                />
                <View style={[styles.row, styles.gap8]}>
                  <Button title={editBusy ? 'Saving…' : 'Save stock'} onPress={saveEdit}
                    disabled={editBusy || edit.quantity === '' || !edit.remarks.trim()
                      || (Number(edit.quantity) === edit.current && Number(edit.reorder) === edit.currentReorder)} />
                  <Button title="Cancel" tone="ghost" onPress={() => setEdit(null)} />
                </View>
              </View>
            )}
            <SearchBar value={stockSearch} onChangeText={setStockSearch} placeholder="Search product…" />
            <DataTable
              rows={dashboard.items.filter((i) => i.product_name.toLowerCase().includes(stockSearch.trim().toLowerCase()))}
              rowKey={(item) => item.product_id}
              emptyText={stockSearch ? `No product matches “${stockSearch}”.` : 'No products yet.'}
              columns={[
                { key: 'product_name', label: 'Product', flex: 2.4 },
                { key: 'quantity', label: 'In warehouse', align: 'right', render: (i) => `${i.quantity} ${i.unit}` },
                { key: 'on_aircraft', label: 'On aircraft', align: 'right', render: (i) => String(i.on_aircraft) },
                { key: 'reorder_level', label: 'Reorder at', align: 'right', render: (i) => String(i.reorder_level) },
                { key: 'next_expiry', label: 'Next expiry', align: 'right', render: (i) => (i.next_expiry
                  ? <Text style={{ fontSize: 13, color: i.expiring_qty ? COLORS.warning : COLORS.text }}>{i.next_expiry}</Text> : '—') },
                { key: 'status', label: 'Status', flex: 1.2, align: 'right', render: (i) => <StockPill quantity={i.quantity} low={i.low_stock} /> },
                ...(canApprove ? [{ key: 'edit', label: '', flex: 0.8, align: 'right', render: (i) => <Button title="Edit" small tone="ghost" onPress={() => startEdit(i)} /> }] : []),
              ]}
              renderStacked={(item) => (
                <>
                  <View style={styles.rowBetween}>
                    <Text style={{ fontSize: 14, fontWeight: '600', flex: 1 }}>{item.product_name}</Text>
                    <StockPill quantity={item.quantity} low={item.low_stock} />
                  </View>
                  <Text style={[styles.mono, styles.numeric]}>
                    {item.quantity} {item.unit} in warehouse · {item.on_aircraft} on aircraft · reorder at {item.reorder_level}
                  </Text>
                  {!!item.next_expiry && (
                    <Text style={[styles.mono, { color: item.expiring_qty ? COLORS.warning : COLORS.muted }]}>
                      Next expiry {item.next_expiry}{item.batches?.[0]?.batch_no ? ` (batch ${item.batches[0].batch_no})` : ''}
                    </Text>
                  )}
                  {canApprove && <Button title="Edit stock" small tone="ghost" style={{ alignSelf: 'flex-start', marginTop: 4 }} onPress={() => startEdit(item)} />}
                </>
              )}
            />
          </Card>

          {canApprove && (
            <Card>
              <SectionTitle title="Manual stock adjustment" description="Remarks are mandatory and recorded in the audit log." />
              <Button
                title={adjust.product_id
                  ? dashboard.items.find((i) => i.product_id === adjust.product_id)?.product_name
                  : 'Choose product'}
                tone="secondary"
                onPress={() => setAdjustPicker(true)}
              />
              <Field
                label="Quantity change (use a minus sign to reduce)"
                value={adjust.quantity}
                onChangeText={(v) => setAdjust({ ...adjust, quantity: v.replace(/[^0-9-]/g, '') })}
                keyboardType="numbers-and-punctuation"
                placeholder="-12"
                style={{ marginTop: 12 }}
              />
              <Field
                label="Remarks"
                value={adjust.remarks}
                onChangeText={(v) => setAdjust({ ...adjust, remarks: v })}
                multiline
                placeholder="Damaged in transit"
              />
              <Button
                title="Apply adjustment"
                onPress={submitAdjust}
                disabled={!adjust.product_id || !adjust.quantity || !adjust.remarks}
              />
            </Card>
          )}
        </>
      )}

      {tab === 'add' && canApprove && (
        <Card>
          <SectionTitle
            title="Add stock to main inventory"
            description="Use this for stock arriving outside the PO process. Everything is recorded in the movement ledger."
          />
          <Select
            label="Product"
            valueLabel={dashboard.items.find((i) => i.product_id === receipt.product_id)?.product_name}
            placeholder="Choose product"
            onPress={() => setReceiptPicker(true)}
          />
          <Field
            label="Quantity (pieces)"
            value={receipt.quantity}
            onChangeText={(v) => setReceipt({ ...receipt, quantity: v.replace(/[^0-9]/g, '') })}
            keyboardType="number-pad"
            placeholder="250"
            hint={receipt.product_id
              ? `Currently ${dashboard.items.find((i) => i.product_id === receipt.product_id)?.quantity} in stock`
              : 'Quantities are always in pieces so they post directly to stock.'}
          />
          <View style={[styles.row, styles.gap8, { flexWrap: 'wrap' }]}>
            <Field label="Batch / lot number (optional)" value={receipt.batch_no}
              onChangeText={(v) => setReceipt({ ...receipt, batch_no: v.slice(0, 40) })} placeholder="e.g. L2611-07"
              style={{ flex: 1, minWidth: 180 }} />
            <Field label="Expiry date (YYYY-MM-DD, optional)" value={receipt.expiry_date}
              onChangeText={(v) => setReceipt({ ...receipt, expiry_date: v.replace(/[^0-9-]/g, '').slice(0, 10) })} placeholder="2027-06-30"
              hint="Stock is loaded first-expiry-first-out; Inventory is alerted 30 days before."
              style={{ flex: 1, minWidth: 180 }} />
          </View>
          <Field
            label="Remarks"
            value={receipt.remarks}
            onChangeText={(v) => setReceipt({ ...receipt, remarks: v })}
            multiline
            placeholder="Delivery received at SGG"
          />
          <Button
            title="Add to warehouse"
            onPress={addStock}
            disabled={!receipt.product_id || !receipt.quantity || !receipt.remarks.trim()}
          />
        </Card>
      )}

      {tab === 'order' && <ReorderSuggestions onUse={applySuggestions} />}
      {tab === 'order' && (
        <Card>
          <SectionTitle
            title="Request a purchase order"
            description="Goes to the Inventory. Quantities are in pieces and post to stock when received."
          />
          <View style={[styles.row, styles.gap8]}>
            <Field
              label="PO code"
              value={orderForm.po_code}
              onChangeText={(v) => setOrderForm({ ...orderForm, po_code: v })}
              autoCapitalize="characters"
              style={{ flex: 1 }}
            />
            <View style={{ flex: 1.4 }}>
              <Text style={styles.label}>Inflight / OBS</Text>
              <View style={[styles.wrap, { marginBottom: 12 }]}>
                <Chip label="OBS" active={orderForm.supply_type === 'OBS'}
                  onPress={() => setOrderForm({ ...orderForm, supply_type: 'OBS' })} />
                <Chip label="Inflight" active={orderForm.supply_type === 'Inflight'}
                  onPress={() => setOrderForm({ ...orderForm, supply_type: 'Inflight' })} />
              </View>
            </View>
          </View>
          <View style={[styles.row, styles.gap8]}>
            <Select
              label="Order placement date"
              valueLabel={orderForm.order_placement_date}
              onPress={() => setOrderCalendar('order_placement_date')}
              style={{ flex: 1 }}
            />
            <Select
              label="Delivery date"
              valueLabel={orderForm.delivery_date || 'Not set'}
              onPress={() => setOrderCalendar('delivery_date')}
              style={{ flex: 1 }}
            />
          </View>
          <Select
            label="Supplier (optional)"
            valueLabel={supplierList.find((x) => x.id === orderSupplier)?.name || null}
            placeholder={supplierList.length ? 'Choose the supplier' : 'No suppliers yet (Suppliers tab)'}
            onPress={() => setSupplierPicker(true)}
            hint="Once approved, the PO is e-mailed to the supplier as a PDF."
          />
          <Text style={styles.label}>What are you ordering?</Text>
          <View style={[styles.wrap, { marginBottom: 12 }]}>
            <Chip label="Existing product" active={orderMode === 'existing'} onPress={() => setOrderMode('existing')} />
            <Chip label="New product" active={orderMode === 'new'} onPress={() => setOrderMode('new')} />
          </View>

          {orderMode === 'existing' ? (() => {
            const item = dashboard.items.find((i) => i.product_id === existing.product_id);
            return (
              <View style={{ backgroundColor: COLORS.surfaceAlt, padding: 12, borderRadius: 10 }}>
                <Select
                  label="Product"
                  valueLabel={item ? `${item.product_code} · ${item.product_name}` : 'Choose a product from the warehouse'}
                  onPress={() => setProductPicker(true)}
                />
                {!!item && (
                  <>
                    <Text style={[styles.mono, { marginBottom: 10 }]}>
                      Currently {item.quantity} {item.unit || 'pcs'} in the warehouse · reorder at {item.reorder_level}
                    </Text>
                    <View style={[styles.row, styles.gap8]}>
                      <Field label="Code" value={item.product_code || ''} editable={false} style={{ flex: 1 }} />
                      <Field label="Product name" value={item.product_name || ''} editable={false} style={{ flex: 2 }} />
                    </View>
                    <View style={[styles.row, styles.gap8]}>
                      <Field label="Category" value={item.category || ''} editable={false} style={{ flex: 1 }} />
                      <Field label="Unit" value={item.unit || 'pcs'} editable={false} style={{ flex: 1 }} />
                    </View>
                  </>
                )}
                <View style={[styles.row, styles.gap8]}>
                  <Field
                    label="Quantity (pcs)"
                    value={existing.quantity}
                    onChangeText={(v) => setExisting({ ...existing, quantity: v.replace(/[^0-9]/g, '') })}
                    keyboardType="number-pad"
                    style={{ flex: 1 }}
                  />
                  <Field
                    label="Cost each"
                    value={existing.unit_cost}
                    onChangeText={(v) => setExisting({ ...existing, unit_cost: v.replace(/[^0-9.]/g, '') })}
                    keyboardType="decimal-pad"
                    style={{ flex: 1 }}
                  />
                  <Field
                    label="Selling price"
                    value={item ? String(item.selling_price ?? '') : ''}
                    editable={false}
                    style={{ flex: 1 }}
                  />
                </View>
                <Button title="Add this line" tone="secondary" small onPress={addExistingLine} />
              </View>
            );
          })() : (
            <View style={{ backgroundColor: COLORS.surfaceAlt, padding: 12, borderRadius: 10 }}>
              <Text style={[styles.mono, { marginBottom: 10 }]}>
                The product is created only once the Inventory approves this order.
              </Text>
              <View style={[styles.row, styles.gap8]}>
                <Field
                  label="Code"
                  value={newProduct.new_product_code}
                  onChangeText={(v) => setNewProduct({ ...newProduct, new_product_code: v })}
                  autoCapitalize="characters"
                  placeholder="P024"
                  style={{ flex: 1 }}
                />
                <Field
                  label="Product name"
                  value={newProduct.new_product_name}
                  onChangeText={(v) => setNewProduct({ ...newProduct, new_product_name: v })}
                  placeholder="Himalayan Herbal Tea"
                  style={{ flex: 2 }}
                />
              </View>
              <View style={[styles.row, styles.gap8]}>
                <Field
                  label="Category"
                  value={newProduct.new_product_category}
                  onChangeText={(v) => setNewProduct({ ...newProduct, new_product_category: v })}
                  style={{ flex: 1 }}
                />
                <Field
                  label="Unit"
                  value={newProduct.new_product_unit}
                  onChangeText={(v) => setNewProduct({ ...newProduct, new_product_unit: v })}
                  style={{ flex: 1 }}
                />
              </View>
              <View style={[styles.row, styles.gap8]}>
                <Field
                  label="Quantity (pcs)"
                  value={newProduct.quantity}
                  onChangeText={(v) => setNewProduct({ ...newProduct, quantity: v.replace(/[^0-9]/g, '') })}
                  keyboardType="number-pad"
                  style={{ flex: 1 }}
                />
                <Field
                  label="Cost each"
                  value={newProduct.unit_cost}
                  onChangeText={(v) => setNewProduct({ ...newProduct, unit_cost: v.replace(/[^0-9.]/g, '') })}
                  keyboardType="decimal-pad"
                  style={{ flex: 1 }}
                />
                <Field
                  label="Selling price"
                  value={newProduct.new_selling_price}
                  onChangeText={(v) => setNewProduct({ ...newProduct, new_selling_price: v.replace(/[^0-9.]/g, '') })}
                  keyboardType="decimal-pad"
                  style={{ flex: 1 }}
                />
              </View>
              <Button title="Add this line" tone="secondary" small onPress={addNewLine} />
            </View>
          )}
          <View style={{ height: 12 }} />

          {newLines.map((line, index) => (
            <View key={`${line.new_product_code}-${index}`} style={[styles.rowBetween, styles.listRow]}>
              <View style={styles.flex1}>
                <View style={[styles.row, styles.gap8]}>
                  <Text style={{ fontSize: 14, fontWeight: '600' }}>{line.new_product_name}</Text>
                  <Pill label="NEW" tone="warning" />
                </View>
                <Text style={styles.mono}>
                  {line.new_product_code} · {line.quantity} pcs · cost {npr(line.unit_cost)} · sells {npr(line.new_selling_price)}
                </Text>
              </View>
              <Button
                title="Remove"
                tone="ghost"
                small
                onPress={() => setNewLines((previous) => previous.filter((_, i) => i !== index))}
              />
            </View>
          ))}
          {Object.entries(request).map(([id, line]) => {
            const item = dashboard.items.find((i) => i.product_id === Number(id));
            return (
              <View key={id} style={[styles.rowBetween, styles.listRow]}>
                <View style={styles.flex1}>
                  <View style={[styles.row, styles.gap8]}>
                    <Text style={{ fontSize: 14, fontWeight: '600' }}>{item?.product_name}</Text>
                    <Pill label="IN STOCK" tone="info" />
                  </View>
                  <Text style={styles.mono}>
                    {item?.product_code} · {line.quantity} pcs · cost {npr(Number(line.unit_cost || item?.cost || 0))} · sells {npr(item?.selling_price)} · now {item?.quantity} in warehouse
                  </Text>
                </View>
                <TextInput
                  value={String(line.quantity)}
                  onChangeText={(text) =>
                    setRequest((previous) => ({ ...previous, [id]: { ...previous[id], quantity: text.replace(/[^0-9]/g, '') } }))}
                  keyboardType="number-pad"
                  accessibilityLabel={`Quantity of ${item?.product_name}`}
                  style={[styles.input, { width: 78, textAlign: 'center', paddingVertical: 7 }]}
                />
                <Button
                  title="Remove"
                  tone="ghost"
                  small
                  onPress={() => setRequest((previous) => { const next = { ...previous }; delete next[id]; return next; })}
                />
              </View>
            );
          })}
          <Field
            label="Remarks"
            value={remarks}
            onChangeText={setRemarks}
            multiline
            placeholder="Stock running low before the festival season"
            style={{ marginTop: 12 }}
          />
          <Button title="Submit order request" onPress={submitOrder} />
        </Card>
      )}

      {tab === 'po' && (
        <>
          <Card>
            <SectionTitle
              title="PO register"
              description="Every purchase order, in the same columns as the register workbook. Received pieces post to the warehouse."
            />
            <View style={[styles.row, styles.gap8]}>
              <Select
                label="Status"
                valueLabel={poFilter.status || 'All'}
                onPress={() => setPoPicker('status')}
                style={{ flex: 1 }}
              />
              <Select
                label="Inflight / OBS"
                valueLabel={poFilter.supply_type || 'All'}
                onPress={() => setPoPicker('supply_type')}
                style={{ flex: 1 }}
              />
            </View>
            <View style={[styles.row, styles.gap8]}>
              <Select
                label="Delivery from"
                valueLabel={poFilter.delivery_from || 'Any'}
                onPress={() => setPoCalendar('delivery_from')}
                style={{ flex: 1 }}
              />
              <Select
                label="Delivery to"
                valueLabel={poFilter.delivery_to || 'Any'}
                onPress={() => setPoCalendar('delivery_to')}
                style={{ flex: 1 }}
              />
            </View>
            <Button
              title={exporting ? 'Preparing…' : 'Download PO register (Excel)'}
              tone="secondary"
              onPress={exportPoRegister}
              disabled={exporting}
            />
          </Card>

          <Card tight>
            {filteredOrders.length ? (
              <>
                <FrozenTable
                  frozen={{
                    width: 96,
                    header: ['PO No.'],
                    cells: filteredOrders.map((order) => order.order_no),
                  }}
                  columns={[
                    { label: 'PO code', width: 64 },
                    { label: 'PO Number', width: 72 },
                    { label: 'FY', width: 54 },
                    { label: 'Purchase Items', width: 170 },
                    { label: 'QTY', width: 110, align: 'right' },
                    { label: 'ORDER PLACEMENT DATE', width: 92 },
                    { label: 'Delivery Date (expected)', width: 92 },
                    { label: 'Delivery Date (actual)', width: 92 },
                    { label: 'Order Received QTY', width: 110, align: 'right' },
                    { label: 'Order Received Date', width: 92 },
                    { label: 'Order Received Location', width: 100 },
                    { label: 'Inflight/OBS', width: 80 },
                    { label: 'Status', width: 80 },
                    { label: 'Remarks', width: 150 },
                  ]}
                  rows={filteredOrders.map((order) => ({
                    key: String(order.id),
                    cells: [
                      { text: order.po_code },
                      { text: order.po_number },
                      { text: order.fiscal_year || '' },
                      { text: order.purchase_items },
                      { text: order.qty_text, align: 'right' },
                      { text: order.order_placement_date || '' },
                      { text: order.expected_delivery_date || '', faint: true },
                      { text: order.delivery_date || '', bold: !!order.delivery_date },
                      {
                        text: order.received_qty_text,
                        tone: order.outstanding ? COLORS.warning : COLORS.success,
                      },
                      { text: order.received_date || '' },
                      { text: order.received_location || '' },
                      { text: order.supply_type },
                      {
                        text: order.status,
                        bold: true,
                        tone: order.status === 'RECEIVED' ? COLORS.success
                          : order.status === 'REJECTED' ? COLORS.danger
                            : order.status === 'PARTIAL' ? COLORS.warning : COLORS.info,
                      },
                      { text: order.remarks || '', faint: true },
                    ],
                  }))}
                />
                <Text style={[styles.mono, { marginTop: 8 }]}>
                  Scroll sideways for the remaining columns. Quantities are in pieces so they post to stock.
                </Text>
                <Pagination pager={po} label="purchase orders" />
              </>
            ) : (
              <Text style={styles.empty}>
                {po.loading ? 'Loading…' : po.error || 'No purchase orders match that filter.'}
              </Text>
            )}
          </Card>

          {filteredOrders.map((order) => (
            <Card key={order.id}>
              <View style={styles.rowBetween}>
                <Text style={{ fontSize: 15, fontWeight: '700', color: COLORS.primary }}>
                  {order.order_no}
                </Text>
                <View style={[styles.row, styles.gap8]}>
                  <Pill label={order.supply_type} tone="muted" />
                  <Pill
                    label={order.status}
                    tone={order.status === 'RECEIVED' ? 'success'
                      : order.status === 'PARTIAL' ? 'warning'
                        : order.status === 'REJECTED' ? 'danger' : 'info'}
                  />
                </View>
              </View>

              {order.items.map((item) => (
                <View key={item.id} style={[styles.rowBetween, { paddingVertical: 4 }]}>
                  <Text style={{ flex: 1, fontSize: 13 }} numberOfLines={1}>{item.product_name}</Text>
                  <Text style={{ width: 84, fontSize: 13, textAlign: 'right' }}>
                    {item.quantity} pcs
                  </Text>
                  <Text style={{
                    width: 84, fontSize: 13, textAlign: 'right', fontWeight: '600',
                    color: item.received_quantity >= item.quantity ? COLORS.success : COLORS.warning,
                  }}>
                    {item.received_quantity} recd
                  </Text>
                </View>
              ))}
              {!!order.outstanding && !order.total_damaged && (
                <Text style={{ fontSize: 12, color: COLORS.warning, marginTop: 4 }}>
                  {order.outstanding} pcs still outstanding.
                </Text>
              )}
              {(!!order.supplier_name || !!order.invoice_no || !!order.total_damaged || !!order.total_short) && (
                <Text style={[styles.mono, { marginTop: 4 }]}>
                  {[order.supplier_name && `Supplier ${order.supplier_name}`, order.invoice_no && `invoice ${order.invoice_no}`,
                    order.total_damaged && `${order.total_damaged} damaged`, order.total_short && `${order.total_short} short`,
                    order.emailed_at && `PO e-mailed ${String(order.emailed_at).slice(0, 10)}`].filter(Boolean).join(' · ')}
                </Text>
              )}
              {order.status !== 'REJECTED' && (
                <View style={[styles.row, styles.gap8, { marginTop: 6, flexWrap: 'wrap' }]}>
                  <Button title="PO PDF" small tone="ghost"
                    onPress={() => downloadReport('', FileSystem, Sharing, `/orders/${order.id}/pdf`).catch((e) => setMessage({ tone: 'danger', text: e.message }))} />
                  {canApprove && !!order.supplier?.email && ['APPROVED', 'PARTIAL', 'RECEIVED'].includes(order.status) && (
                    <Button title={order.emailed_at ? 'E-mail the PO again' : 'E-mail the PO to the supplier'} small tone="ghost"
                      onPress={() => api(`/orders/${order.id}/email`, { method: 'POST' })
                        .then((r) => { setMessage({ tone: 'success', text: `PO queued for ${r.to}.` }); po.reload(); })
                        .catch((e) => setMessage({ tone: 'danger', text: e.message }))} />
                  )}
                </View>
              )}
              {!!order.edited_by && (
                <RemarkLine label={`Edited by ${order.edited_by}`} text={order.edit_remarks} />
              )}

              {canApprove && order.status === 'PENDING' && (
                <View style={[styles.row, styles.gap8, { marginTop: 10 }]}>
                  <Button title="Approve" tone="success" small style={styles.flex1}
                    onPress={() => reviewOrder(order, true)} />
                  <Button title="Reject" tone="danger" small style={styles.flex1}
                    onPress={() => reviewOrder(order, false)} />
                </View>
              )}

              {canApprove && ['APPROVED', 'PARTIAL'].includes(order.status) && (
                <Button
                  title={receiveFor?.id === order.id ? 'Cancel' : 'Record what arrived'}
                  tone="secondary"
                  small
                  style={{ marginTop: 10, alignSelf: 'flex-start' }}
                  onPress={() => {
                    if (receiveFor?.id === order.id) return setReceiveFor(null);
                    setReceiveFor(order);
                    const lines = {};
                    order.items.forEach((item) => { lines[item.product_id] = String(item.received_quantity); });
                    setReceiveLines(lines);
                    setReceiveExtra({ invoice_no: order.invoice_no || '', damaged: Object.fromEntries(order.items.map((i) => [i.product_id, String(i.damaged_quantity || 0)])) });
                  }}
                />
              )}

              {receiveFor?.id === order.id && (
                <View style={{ marginTop: 10, backgroundColor: COLORS.surfaceAlt, padding: 12, borderRadius: 10 }}>
                  {order.items.map((item) => (
                    <View key={item.id} style={{ paddingVertical: 5, borderBottomWidth: 1, borderBottomColor: COLORS.border }}>
                      <View style={styles.rowBetween}>
                        <View style={styles.flex1}>
                          <Text style={{ fontSize: 13, fontWeight: '600' }}>{item.product_name}</Text>
                          <Text style={styles.mono}>Ordered {item.quantity} pcs</Text>
                        </View>
                        <TextInput
                          value={String(receiveLines[item.product_id] ?? item.received_quantity)}
                          onChangeText={(text) => setReceiveLines((previous) => ({
                            ...previous, [item.product_id]: text.replace(/[^0-9]/g, ''),
                          }))}
                          keyboardType="number-pad"
                          accessibilityLabel={`Received ${item.product_name}`}
                          style={[styles.input, { width: 82, textAlign: 'center', paddingVertical: 7 }]}
                        />
                      </View>
                      <View style={[styles.row, styles.gap8, { alignItems: 'center' }]}>
                        <Text style={[styles.mono, { width: 120 }]}>Arrived damaged</Text>
                        <TextInput value={receiveExtra.damaged[item.product_id] ?? '0'} keyboardType="number-pad"
                          accessibilityLabel={`Damaged ${item.product_name}`}
                          onChangeText={(v) => setReceiveExtra((x) => ({ ...x, damaged: { ...x.damaged, [item.product_id]: v.replace(/[^0-9]/g, '') } }))}
                          style={[styles.input, { width: 82, textAlign: 'center', paddingVertical: 6 }]} />
                        <Text style={[styles.mono, { flex: 1 }]}>
                          {(() => {
                            const short = item.quantity - Number(receiveLines[item.product_id] ?? item.received_quantity) - Number(receiveExtra.damaged[item.product_id] ?? 0);
                            return short > 0 ? `${short} short` : '';
                          })()}
                        </Text>
                      </View>
                      <View style={[styles.row, styles.gap8]}>
                        <TextInput value={receiveBatch[item.product_id]?.batch_no || ''} placeholder="Batch no. (optional)"
                          placeholderTextColor={COLORS.faint} accessibilityLabel={`Batch of ${item.product_name}`}
                          onChangeText={(v) => setReceiveBatch((b) => ({ ...b, [item.product_id]: { ...(b[item.product_id] || {}), batch_no: v.slice(0, 40) } }))}
                          style={[styles.input, { flex: 1, paddingVertical: 6 }]} />
                        <TextInput value={receiveBatch[item.product_id]?.expiry_date || ''} placeholder="Expiry YYYY-MM-DD"
                          placeholderTextColor={COLORS.faint} accessibilityLabel={`Expiry of ${item.product_name}`}
                          onChangeText={(v) => setReceiveBatch((b) => ({ ...b, [item.product_id]: { ...(b[item.product_id] || {}), expiry_date: v.replace(/[^0-9-]/g, '').slice(0, 10) } }))}
                          style={[styles.input, { flex: 1, paddingVertical: 6 }]} />
                      </View>
                    </View>
                  ))}
                  <Select
                    label="Order received date"
                    valueLabel={receiveMeta.received_date}
                    onPress={() => setReceiveCalendar(true)}
                    style={{ marginTop: 10 }}
                  />
                  <Field
                    label="Supplier invoice number"
                    value={receiveExtra.invoice_no}
                    onChangeText={(v) => setReceiveExtra({ ...receiveExtra, invoice_no: v.slice(0, 60) })}
                    placeholder="e.g. INV-2026-0418"
                  />
                  <Text style={[styles.mono, { marginBottom: 6 }]}>Good pieces go into stock; damaged pieces are recorded for the claim and do not.</Text>
                  <Field
                    label="Order received location"
                    value={receiveMeta.received_location}
                    onChangeText={(v) => setReceiveMeta({ ...receiveMeta, received_location: v })}
                    placeholder="SGG"
                  />
                  <Button title="Post receipt to warehouse" onPress={submitReceipt} />
                </View>
              )}
            </Card>
          ))}
        </>
      )}

      {tab === 'suppliers' && <SuppliersTab products={dashboard.items} canEdit={canApprove} />}

      {tab === 'approvals' && (
        <>
          <Card>
            <SectionTitle title="Order requests" />
            <ListExport title="Pending order requests" rows={orders.filter((o) => o.status === 'PENDING')} columns={[
              { label: 'Order', value: (o) => o.order_no }, { label: 'Raised by', value: (o) => o.requested_by },
              { label: 'Supplier', value: (o) => o.supplier_name }, { label: 'Items', value: (o) => o.items.map((i) => `${i.quantity}x ${i.product_name}`).join('; ') },
              { label: 'Units', value: (o) => o.total_units }, { label: 'Cost (NPR)', value: (o) => o.total_cost },
            ]} />
            {orders.filter((o) => o.status === 'PENDING').map((order) => (
              <View key={order.id} style={styles.listRow}>
                <View style={styles.rowBetween}>
                  <Text style={{ fontSize: 14, fontWeight: '600' }}>{order.order_no}</Text>
                  <Pill label={order.status} tone="warning" />
                </View>
                <Text style={styles.mono}>
                  Raised by {order.requested_by} · {order.total_units} units · {npr(order.total_cost)}
                </Text>
                {order.items.map((item) => (
                  <Text key={item.id} style={styles.mono}>  {item.quantity}× {item.product_name}</Text>
                ))}
                {!!order.remarks && <RemarkLine label="Request remarks" text={order.remarks} />}
                {canApprove && (
                  <View style={[styles.row, styles.gap8, { marginTop: 8 }]}>
                    <Button title="Approve" tone="success" small style={styles.flex1} onPress={() => reviewOrder(order, true)} />
                    <Button title="Reject" tone="danger" small style={styles.flex1} onPress={() => reviewOrder(order, false)} />
                  </View>
                )}
              </View>
            ))}
            {!orders.some((o) => o.status === 'PENDING') && <Text style={styles.empty}>No pending orders.</Text>}
          </Card>

          <Card>
            <SectionTitle
              title="Stock returns from crew"
              description="Approving returns the declared leftovers to main inventory and closes the flight."
            />
            {recons.map((recon) => (
              <View key={recon.id} style={styles.listRow}>
                <View style={styles.rowBetween}>
                  <Text style={{ fontSize: 14, fontWeight: '600' }}>
                    {recon.flight_number} · {recon.flight_date}
                  </Text>
                  <Pill
                    label={recon.has_variance ? `VARIANCE ${recon.total_variance}` : 'MATCHES'}
                    tone={recon.has_variance ? 'danger' : 'success'}
                  />
                </View>
                <Text style={styles.mono}>Submitted by {recon.submitted_by}</Text>
                {recon.items.map((item) => (
                  <Text key={item.id} style={styles.mono}>
                    {'  '}{item.product_name}: declared {item.declared_remaining}, expected {item.expected_remaining}
                    {item.variance !== 0 ? `  (${item.variance > 0 ? '+' : ''}${item.variance})` : ''}
                  </Text>
                ))}
                {canApprove && (
                  <View style={[styles.row, styles.gap8, { marginTop: 8 }]}>
                    <Button title="Approve" tone="success" small style={styles.flex1} onPress={() => reviewRecon(recon, true)} />
                    <Button title="Send back" tone="danger" small style={styles.flex1} onPress={() => reviewRecon(recon, false)} />
                  </View>
                )}
              </View>
            ))}
            {!recons.length && <Text style={styles.empty}>No stock returns waiting.</Text>}
          </Card>
        </>
      )}

      {tab === 'ledger' && (
        <Card>
          <SectionTitle title="Stock movements" description="Every automatic and manual change to main inventory, newest first." />
          <ListExport title="Stock movements" endpoint="/main-inventory/movements" columns={[
            { label: 'Date', value: (m) => m.stock_date || String(m.created_at || '').slice(0, 10) },
            { label: 'Product', value: (m) => m.product_name },
            { label: 'Change', value: (m) => m.change_qty },
            { label: 'Balance', value: (m) => m.balance_after },
            { label: 'Reason', value: (m) => m.reason },
            { label: 'Reference', value: (m) => m.reference },
            { label: 'By', value: (m) => m.created_by },
          ]} />
          {!!moves.error && <Banner tone="danger" message={moves.error} />}
          {moves.items.map((move) => (
            <View key={move.id} style={[styles.listRow, move.line_variance ? { backgroundColor: COLORS.warningSoft, borderRadius: 8, paddingHorizontal: 8 } : null]}>
              <View style={styles.rowBetween}>
                <Text style={{ fontSize: 14, fontWeight: '600', flex: 1 }}>{move.product_name}</Text>
                {!!move.line_variance && <Pill label={`DIFFERENCE ${move.line_variance > 0 ? '+' : ''}${move.line_variance}`} tone="warning" />}
                <Text style={{
                  fontWeight: '600',
                  color: move.change_qty > 0 ? COLORS.success : COLORS.danger,
                }}>
                  {move.change_qty > 0 ? '+' : ''}{move.change_qty}
                </Text>
              </View>
              <Text style={styles.mono}>
                {move.reason} · balance {move.balance_after} · {move.created_by} · {move.created_at?.slice(0, 16).replace('T', ' ')}
              </Text>
              {!!move.reference && <Text style={styles.mono}>{move.reference}</Text>}
              {!!move.reconciliation_id && (
                <Button
                  title={openReturn?.id === move.reconciliation_id ? 'Hide the return' : `Open the stock return${move.variance_lines ? ` (${move.variance_lines} line(s) differ)` : ''}`}
                  tone="ghost" small style={{ marginTop: 4, alignSelf: 'flex-start' }}
                  onPress={async () => {
                    if (openReturn?.id === move.reconciliation_id) return setOpenReturn(null);
                    try { setOpenReturn(await api(`/reconciliations/${move.reconciliation_id}`)); } catch (e) { setMessage({ tone: 'danger', text: e.message }); }
                  }}
                />
              )}
              {openReturn?.id === move.reconciliation_id && (
                <ReturnDetail recon={openReturn} canAdjust={canApprove} onChanged={async () => { setOpenReturn(await api(`/reconciliations/${move.reconciliation_id}`)); moves.reload(); }} onMessage={setMessage} />
              )}
            </View>
          ))}
          {!moves.items.length && !moves.loading && <Text style={styles.empty}>No movements recorded.</Text>}
          <Pagination pager={moves} label="movements" />
        </Card>
      )}

      <OptionModal
        visible={supplierPicker}
        title="Supplier"
        options={[{ value: null, label: 'No supplier' }, ...supplierList.map((x) => ({ value: x.id, label: x.name, sub: x.email || x.phone || '' }))]}
        selectedValue={orderSupplier}
        onSelect={(value) => { setOrderSupplier(value); setSupplierPicker(false); }}
        onClose={() => setSupplierPicker(false)}
      />
      <OptionModal
        visible={productPicker}
        searchable
        title="Select the product to order"
        options={dashboard.items.map((i) => ({
          value: i.product_id,
          label: i.product_name,
          sub: `${i.quantity} in stock · reorder at ${i.reorder_level}`,
        }))}
        selectedValue={existing.product_id}
        onSelect={(value) => {
          const item = dashboard.items.find((i) => i.product_id === value);
          setExisting({ product_id: value, quantity: existing.quantity, unit_cost: item?.cost != null ? String(item.cost) : '' });
          setProductPicker(false);
        }}
        onClose={() => setProductPicker(false)}
      />
      <OptionModal
        visible={receiptPicker}
        title="Select product"
        options={dashboard.items.map((i) => ({
          value: i.product_id, label: i.product_name, sub: `${i.quantity} ${i.unit} in stock`,
        }))}
        selectedValue={receipt.product_id}
        onSelect={(value) => { setReceipt({ ...receipt, product_id: value }); setReceiptPicker(false); }}
        onClose={() => setReceiptPicker(false)}
      />
      <OptionModal
        visible={poPicker === 'status'}
        title="Status"
        options={[{ value: '', label: 'All' },
          ...['PENDING', 'APPROVED', 'PARTIAL', 'RECEIVED', 'REJECTED'].map((v) => ({ value: v, label: v }))]}
        selectedValue={poFilter.status}
        onSelect={(value) => { setPoFilter({ ...poFilter, status: value }); setPoPicker(null); }}
        onClose={() => setPoPicker(null)}
      />
      <OptionModal
        visible={poPicker === 'supply_type'}
        title="Inflight / OBS"
        options={[{ value: '', label: 'All' }, { value: 'OBS', label: 'OBS' }, { value: 'Inflight', label: 'Inflight' }]}
        selectedValue={poFilter.supply_type}
        onSelect={(value) => { setPoFilter({ ...poFilter, supply_type: value }); setPoPicker(null); }}
        onClose={() => setPoPicker(null)}
      />
      <CalendarModal
        visible={!!orderCalendar}
        title={orderCalendar === 'delivery_date' ? 'Delivery date' : 'Order placement date'}
        value={orderForm[orderCalendar] || todayString()}
        allowClear={orderCalendar === 'delivery_date'}
        onSelect={(value) => setOrderForm({ ...orderForm, [orderCalendar]: value || '' })}
        onClose={() => setOrderCalendar(null)}
      />
      <CalendarModal
        visible={!!poCalendar}
        title={poCalendar === 'delivery_to' ? 'Delivery to' : 'Delivery from'}
        value={poFilter[poCalendar] || todayString()}
        allowClear
        onSelect={(value) => setPoFilter({ ...poFilter, [poCalendar]: value || '' })}
        onClose={() => setPoCalendar(null)}
      />
      <CalendarModal
        visible={receiveCalendar}
        title="Order received date"
        value={receiveMeta.received_date}
        onSelect={(value) => setReceiveMeta({ ...receiveMeta, received_date: value || todayString() })}
        onClose={() => setReceiveCalendar(false)}
      />
      <OptionModal
        visible={adjustPicker}
        title="Select product"
        options={dashboard.items.map((i) => ({ value: i.product_id, label: i.product_name, sub: `${i.quantity} in stock` }))}
        selectedValue={adjust.product_id}
        onSelect={(value) => { setAdjust({ ...adjust, product_id: value }); setAdjustPicker(false); }}
        onClose={() => setAdjustPicker(false)}
      />
    </ScrollView>
  );
}


/* ------------------------------------------------------------------ */
/* A post-flight stock return opened from the ledger (7.15)            */
/* ------------------------------------------------------------------ */
function ReturnDetail({ recon, canAdjust, onChanged, onMessage }) {
  const [editing, setEditing] = useState(null);     // product_id
  const [value, setValue] = useState('');
  const [remarks, setRemarks] = useState('');
  // 7.24: a trip loaded per cart is counted per cart (CART1, CART2) and added up.
  const devices = (recon.carts || []).length ? recon.carts.map((c) => `CART${c}`) : (recon.devices || []);

  async function save(item) {
    if (!remarks.trim()) return onMessage({ tone: 'danger', text: 'Remarks are mandatory when correcting a return.' });
    try {
      await api(`/reconciliations/${recon.id}/adjust`, { method: 'PUT', body: { product_id: item.product_id, declared_remaining: Number(value || 0), remarks: remarks.trim() } });
      setEditing(null); setRemarks(''); setValue('');
      onMessage({ tone: 'success', text: recon.status === 'APPROVED'
        ? 'Return corrected. The difference has been moved in main inventory and recorded with your remarks.'
        : 'Return corrected and recorded with your remarks.' });
      onChanged?.();
    } catch (e) {
      onMessage({ tone: 'danger', text: e.message });
    }
  }

  return (
    <View style={{ marginTop: 8, backgroundColor: COLORS.surfaceAlt, padding: 12, borderRadius: 10 }}>
      <Text style={{ fontSize: 14, fontWeight: '700', color: COLORS.text }}>
        Stock return · {recon.flight_number} · {recon.flight_date} · {recon.status}
      </Text>
      <Text style={[styles.mono, { marginTop: 2 }]}>
        {(recon.legs || []).map((l) => `${l.flight_number} ${l.origin}\u2192${l.destination}`).join('  |  ')}
      </Text>
      {(recon.carts || []).map((c) => {
        const st = recon.cart_status?.[String(c)] || {};
        return (
          <Text key={`cart${c}`} style={styles.mono}>
            Cart {c}: {st.submitted ? `counted by ${st.by}` : 'not counted yet'}{st.remarks ? ` \u00b7 remarks: ${st.remarks}` : ''}
          </Text>
        );
      })}
      {Object.entries(recon.device_sectors || {}).map(([device, sectors]) => (
        <Text key={device} style={styles.mono}>
          iPad {device}: {sectors.join(', ')}{(recon.submitted_devices || []).includes(device) ? ' \u00b7 declared' : ' \u00b7 not declared'}
          {recon.device_remarks?.[device] ? ` \u00b7 remarks: ${recon.device_remarks[device]}` : ''}
        </Text>
      ))}
      <View style={[styles.rowBetween, { paddingVertical: 6, marginTop: 6, borderBottomWidth: 1, borderBottomColor: COLORS.border }]}>
        <Text style={[styles.mono, { flex: 2 }]}>Product</Text>
        <Text style={[styles.mono, { width: 60, textAlign: 'right' }]}>Expected</Text>
        {devices.map((d) => <Text key={d} style={[styles.mono, { width: 64, textAlign: 'right' }]} numberOfLines={1}>{d.startsWith('CART') ? `Cart ${d.slice(4)}` : d}</Text>)}
        <Text style={[styles.mono, { width: 56, textAlign: 'right' }]}>Total</Text>
        <Text style={[styles.mono, { width: 56, textAlign: 'right' }]}>Diff</Text>
      </View>
      {(recon.items || []).map((item) => (
        <View key={item.product_id}>
          <View style={[styles.rowBetween, { paddingVertical: 5, backgroundColor: item.variance ? COLORS.warningSoft : 'transparent' }]}>
            <View style={{ flex: 2 }}>
              <Text style={{ fontSize: 13, color: COLORS.text, fontWeight: item.variance ? '700' : '500' }}>{item.product_name}</Text>
              {item.overridden && <Text style={styles.mono}>corrected by {item.override_by}: {item.override_remarks}</Text>}
            </View>
            <Text style={[styles.value, { width: 60, textAlign: 'right' }]}>{item.expected_remaining}</Text>
            {devices.map((d) => <Text key={d} style={[styles.value, { width: 64, textAlign: 'right' }]}>{item.by_device?.[d] ?? '\u2014'}</Text>)}
            <Text style={[styles.value, { width: 56, textAlign: 'right', fontWeight: '600' }]}>{item.declared_remaining}</Text>
            <Text style={[styles.value, { width: 56, textAlign: 'right', color: item.variance ? COLORS.warning : COLORS.muted, fontWeight: '700' }]}>
              {item.variance > 0 ? '+' : ''}{item.variance}
            </Text>
          </View>
          {canAdjust && editing !== item.product_id && !!item.variance && (
            <Button title="Correct this line" tone="ghost" small style={{ alignSelf: 'flex-start' }}
              onPress={() => { setEditing(item.product_id); setValue(String(item.declared_remaining)); setRemarks(''); }} />
          )}
          {editing === item.product_id && (
            <View style={{ padding: 10, backgroundColor: COLORS.surface, borderRadius: 8, marginBottom: 6 }}>
              <View style={[styles.row, styles.gap8]}>
                <View style={styles.flex1}><Field label="Returned (total for the trip)" value={value} onChangeText={(v) => setValue(v.replace(/[^0-9]/g, ''))} keyboardType="number-pad" /></View>
              </View>
              <Field label="Remarks (mandatory)" value={remarks} onChangeText={setRemarks} multiline placeholder="e.g. one more found in the trolley on unloading" />
              <View style={[styles.row, styles.gap8]}>
                <Button title="Save correction" small style={styles.flex1} onPress={() => save(item)} disabled={!remarks.trim()} />
                <Button title="Cancel" tone="ghost" small style={styles.flex1} onPress={() => setEditing(null)} />
              </View>
            </View>
          )}
        </View>
      ))}
      {canAdjust && <Text style={[styles.mono, { marginTop: 6 }]}>Lines that differ are highlighted. A correction needs remarks; after approval it also moves the difference in main inventory.</Text>}
    </View>
  );
}
