import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Modal, Platform, Pressable, ScrollView, View } from 'react-native';
import * as FileSystem from 'expo-file-system/legacy';
import * as Sharing from 'expo-sharing';
import { Text } from '../text';

import { api, openDocument, uploadFile } from '../api';
import { confirm } from '../dialog';
import { COLORS, SPACE, styles } from '../theme';
import { Banner, Button, Card, Chip, Field, Pill, SearchBar, SectionTitle } from '../ui';

/*
 * 7.21: the form library (administrator).
 *
 * Every form the crew may fill: the four built-in cabin forms, the appendices
 * of the Cabin Crew Manual (Section 13) and the administrator's own. Each can
 * be switched on or off for the crew, made optional or needed for every
 * sector, given a new document (PDF), have its fields edited, or be removed.
 */
const PREFILLS = ['', 'flight_number', 'flight_date', 'sector', 'origin', 'destination', 'aircraft_type', 'aircraft', 'staff_name', 'staff_no'];
const TYPES = [
  ['text', 'Text'], ['textarea', 'Long text'], ['date', 'Date'], ['time', 'Time'], ['choice', 'One choice'],
  ['checks', 'Tick boxes'], ['checklist', 'Checklist'], ['grid', 'Items × columns'], ['rows', 'Table rows'], ['note', 'Note'],
];

function pickFile(onFile) {
  if (Platform.OS !== 'web') return false;
  const input = document.createElement('input');
  input.type = 'file';
  input.accept = 'application/pdf,.pdf';
  input.onchange = () => { const f = input.files?.[0]; if (f) onFile(f); };
  input.click();
  return true;
}

export default function FormLibraryCard({ online }) {
  const [lib, setLib] = useState(null);
  const [error, setError] = useState(null);
  const [message, setMessage] = useState(null);
  const [busy, setBusy] = useState(false);
  const [search, setSearch] = useState('');
  const [category, setCategory] = useState('');
  const [state, setState] = useState('');
  const [editing, setEditing] = useState(null);
  const [newTitle, setNewTitle] = useState('');
  const [newCategory, setNewCategory] = useState('Flight operations');
  const [open, setOpen] = useState(false);

  const load = useCallback(() => {
    api('/report-forms/library').then((r) => { setLib(r); setError(null); }).catch((e) => setError(e.message));
  }, []);
  useEffect(() => { load(); }, [load]);

  async function run(fn, success) {
    setBusy(true);
    try {
      const r = await fn();
      if (r?.forms) setLib(r);
      if (success) setMessage({ tone: 'success', text: success });
      setError(null);
    } catch (e) {
      setMessage({ tone: 'danger', text: e.message });
    }
    setBusy(false);
  }

  const put = (form, body, success) => run(() => api(`/report-forms/library/${form.type}`, { method: 'PUT', body }), success);

  async function toggle(form) {
    if (form.enabled) {
      const sure = await confirm({
        title: `Switch ${form.title} off for the crew?`,
        message: 'It disappears from every crew login and no longer counts for the sector. Forms already filed stay with Management.',
        confirmText: 'Switch off', tone: 'danger',
      });
      if (!sure) return;
    }
    put(form, { enabled: !form.enabled }, `${form.title} is ${form.enabled ? 'off' : 'on'} for the crew.`);
  }

  async function replacePdf(form) {
    if (!pickFile(async (file) => {
      const rebuild = await confirm({
        title: `New document for ${form.title}`,
        message: `${file.name} becomes the form's document. Also make a new set of fields from this PDF? (Your edited fields are then replaced.)`,
        confirmText: 'Yes, new fields', cancelText: 'No, keep the fields',
      });
      run(() => uploadFile(`/report-forms/library/${form.type}/pdf`, file, { rebuild_fields: rebuild ? 'true' : 'false' }),
        `${form.title}: document replaced${rebuild ? ' and fields made from it — check them with Edit fields' : ''}.`);
    })) setMessage({ tone: 'info', text: 'Open OBS in a browser to upload a PDF.' });
  }

  async function remove(form) {
    const kept = form.filed || form.builtin || form.appendix_no;
    const sure = await confirm({
      title: `Remove ${form.title}?`,
      message: kept
        ? 'It is taken out of use and off for the crew. Reports already filed still open, and it can be restored.'
        : 'It is deleted with its document. This cannot be undone.',
      confirmText: 'Remove', tone: 'danger',
    });
    if (sure) run(() => api(`/report-forms/library/${form.type}`, { method: 'DELETE' }), `${form.title} removed.`);
  }

  function addForm(withPdf) {
    const title = newTitle.trim();
    if (!title) { setMessage({ tone: 'danger', text: 'Give the new form a title.' }); return; }
    const done = (r) => {
      setNewTitle('');
      const added = r.forms.find((f) => f.type === r.added);
      if (added) setEditing(added);
      return r;
    };
    if (withPdf) {
      if (!pickFile((file) => run(() => uploadFile('/report-forms/library', file, { title, category: newCategory }).then(done),
        `${title} added from ${file.name}. Check its fields, then switch it on.`))) {
        setMessage({ tone: 'info', text: 'Open OBS in a browser to upload a PDF.' });
      }
      return;
    }
    run(() => uploadFile('/report-forms/library', null, { title, category: newCategory }).then(done), `${title} added. Add its fields, then switch it on.`);
  }

  const forms = lib?.forms || [];
  const shown = useMemo(() => {
    const needle = search.trim().toLowerCase();
    return forms.filter((f) => (!category || f.category === category)
      && (!state || (state === 'on' && f.enabled && !f.archived) || (state === 'off' && !f.enabled && !f.archived) || (state === 'removed' && f.archived))
      && (!needle || `${f.title} ${f.form_code} ${f.appendix}`.toLowerCase().includes(needle))
      && (state === 'removed' || !f.archived));
  }, [forms, search, category, state]);
  const onCount = forms.filter((f) => f.enabled && !f.archived).length;

  return (
    <Card>
      <Pressable onPress={() => setOpen((o) => !o)} accessibilityRole="button" accessibilityState={{ expanded: open }}>
        <View style={styles.rowBetween}>
          <View style={{ flex: 1 }}>
            <SectionTitle title="Form library"
              description={`Every form and document the crew may see: ${forms.filter((f) => !f.archived).length} in the library, ${onCount} switched on for the crew. Switch forms on or off, make them optional, replace the PDF, edit fields, add or remove forms.`} />
          </View>
          <Text style={{ fontSize: 18, color: COLORS.muted, paddingLeft: 8 }}>{open ? '▾' : '▸'}</Text>
        </View>
      </Pressable>
      {!!error && <Banner tone="danger" message={error} />}
      {open && (
        <>
          {message && <Banner tone={message.tone} message={message.text} />}
          <View style={[styles.wrap, { alignItems: 'center', marginBottom: 6 }]}>
            <View style={{ flex: 1, minWidth: 200 }}><SearchBar value={search} onChangeText={setSearch} placeholder="Find a form…" /></View>
            {[['', 'All'], ['on', 'On for crew'], ['off', 'Off'], ['removed', 'Removed']].map(([v, l]) => (
              <Chip key={l} label={l} active={state === v} onPress={() => setState(v)} />
            ))}
          </View>
          <View style={[styles.wrap, { marginBottom: 8 }]}>
            <Chip label="Every category" active={!category} onPress={() => setCategory('')} />
            {(lib?.categories || []).map((c) => <Chip key={c} label={c} active={category === c} onPress={() => setCategory(c)} />)}
          </View>

          {shown.map((f) => (
            <View key={f.type} style={[styles.listRow, { paddingVertical: 10 }]}>
              <View style={[styles.rowBetween, { flexWrap: 'wrap', gap: 6 }]}>
                <View style={{ flex: 1, minWidth: 220 }}>
                  <Text style={{ fontSize: 14, fontWeight: '600', color: COLORS.text }}>
                    {f.appendix_no ? `${f.appendix_no}. ` : ''}{f.title}
                  </Text>
                  <Text style={styles.mono}>
                    {[f.form_code, f.category, f.reference ? 'document only' : `${f.fields} field(s)`, f.filed ? `${f.filed} filed` : null,
                      f.has_pdf ? 'PDF' : 'no PDF'].filter(Boolean).join(' · ')}
                  </Text>
                </View>
                <View style={[styles.row, { gap: 6, flexWrap: 'wrap' }]}>
                  {f.archived && <Pill label="REMOVED" tone="danger" />}
                  {!f.archived && <Pill label={f.enabled ? 'ON FOR CREW' : 'OFF'} tone={f.enabled ? 'success' : 'muted'} />}
                  {!f.archived && !f.reference && f.enabled && <Pill label={f.required ? 'EVERY SECTOR' : 'OPTIONAL'} tone={f.required ? 'info' : 'muted'} />}
                </View>
              </View>
              <View style={[styles.wrap, { marginTop: 6 }]}>
                {f.archived ? (
                  <Button title="Restore" small tone="secondary" disabled={busy || !online}
                    onPress={() => run(() => api(`/report-forms/library/${f.type}/restore`, { method: 'POST' }), `${f.title} restored (off for the crew).`)} />
                ) : (
                  <>
                    <Button title={f.enabled ? 'Switch off' : 'Switch on'} small tone={f.enabled ? 'ghost' : 'secondary'} disabled={busy || !online} onPress={() => toggle(f)} />
                    {!f.reference && (
                      <Button title={f.required ? 'Make optional' : 'Needed every sector'} small tone="ghost" disabled={busy || !online}
                        onPress={() => put(f, { required: !f.required }, f.required ? `${f.title} is optional: it no longer holds a sector up.` : `${f.title} is now needed on every sector.`)} />
                    )}
                    {f.has_pdf && (
                      <Button title="Open PDF" small tone="ghost" disabled={!online}
                        onPress={() => openDocument(`/report-forms/${f.type}/pdf`, FileSystem, Sharing).catch((e) => setMessage({ tone: 'danger', text: e.message }))} />
                    )}
                    <Button title={f.has_pdf ? 'Replace PDF' : 'Upload PDF'} small tone="ghost" disabled={busy || !online} onPress={() => replacePdf(f)} />
                    <Button title="Edit fields" small tone="ghost" disabled={busy || !online} onPress={() => setEditing(f)} />
                    <Button title="Remove" small tone="ghost" disabled={busy || !online} onPress={() => remove(f)} />
                  </>
                )}
              </View>
            </View>
          ))}
          {!shown.length && <Text style={styles.empty}>{lib ? 'No form matches.' : 'Loading…'}</Text>}

          <View style={{ marginTop: 14, paddingTop: 10, borderTopWidth: 1, borderTopColor: COLORS.border }}>
            <Text style={[styles.label, { marginBottom: 6 }]}>Add a form</Text>
            <Field label="Title" value={newTitle} onChangeText={setNewTitle} placeholder="e.g. Galley Check Form" />
            <View style={[styles.wrap, { marginBottom: 8 }]}>
              {(lib?.categories || []).map((c) => <Chip key={c} label={c} active={newCategory === c} onPress={() => setNewCategory(c)} />)}
            </View>
            <View style={styles.wrap}>
              <Button title="Upload its PDF and add" disabled={busy || !online} onPress={() => addForm(true)} />
              <Button title="Add without PDF" tone="secondary" disabled={busy || !online} onPress={() => addForm(false)} />
            </View>
            <Text style={[styles.mono, { marginTop: 6 }]}>
              From a PDF, every “Label:” or “Label ____” becomes a field to start from; check and complete them with Edit fields.
              A new form starts switched off for the crew.
            </Text>
          </View>
        </>
      )}
      {!!editing && (
        <FormEditor form={editing} categories={lib?.categories || []} busy={busy}
          onClose={() => setEditing(null)}
          onSave={(body) => run(() => api(`/report-forms/library/${editing.type}`, { method: 'PUT', body }), `${body.title || editing.title} saved.`)
            .then(() => setEditing(null))} />
      )}
    </Card>
  );
}

/* ------------------------------------------------------------------ */
/* Editing a form's fields                                             */
/* ------------------------------------------------------------------ */
const groupsToText = (groups) => (groups || []).map((g) => [g.title ? `# ${g.title}` : null, ...(g.items || [])].filter((x) => x !== null).join('\n')).join('\n');
function textToGroups(text) {
  const groups = [];
  let cur = null;
  String(text || '').split('\n').forEach((line) => {
    const t = line.trim();
    if (!t) return;
    if (t.startsWith('#')) { cur = { title: t.replace(/^#+\s*/, ''), items: [] }; groups.push(cur); return; }
    if (!cur) { cur = { title: '', items: [] }; groups.push(cur); }
    cur.items.push(t);
  });
  return groups.length ? groups : [{ title: '', items: [] }];
}
const columnsToText = (cols) => (cols || []).map((c) => (c.options?.length ? `${c.label} | ${c.options.join(', ')}` : c.label)).join('\n');
function textToColumns(text) {
  return String(text || '').split('\n').map((l) => l.trim()).filter(Boolean).map((l) => {
    const [label, opts] = l.split('|');
    const col = { label: label.trim() };
    if (opts && opts.trim()) col.options = opts.split(',').map((o) => o.trim()).filter(Boolean);
    return col;
  });
}
// The editable shape: list fields kept as text while typing.
function toEditable(sections) {
  return (sections || []).map((s) => ({
    title: s.title || '', description: s.description || '',
    fields: (s.fields || []).map((f) => ({
      ...f,
      optionsText: (f.options || []).join('\n'),
      groupsText: groupsToText(f.groups),
      columnsText: columnsToText(f.columns),
    })),
  }));
}
function fromEditable(sections) {
  return sections.map((s) => ({
    title: s.title, ...(s.description ? { description: s.description } : {}),
    fields: s.fields.map((f) => {
      const out = { type: f.type };
      if (f.type === 'note') return { ...out, text: f.text || '' };
      Object.assign(out, { key: f.key, label: f.label || 'Field' });
      if (f.prefill) out.prefill = f.prefill;
      if (f.type === 'textarea') out.lines = Number(f.lines) || 4;
      if (f.type === 'choice' || f.type === 'checks') out.options = String(f.optionsText || '').split('\n').map((o) => o.trim()).filter(Boolean);
      if (f.type === 'checklist' || f.type === 'grid') out.groups = textToGroups(f.groupsText);
      if (f.type === 'grid' || f.type === 'rows') out.columns = textToColumns(f.columnsText);
      if (f.type === 'rows') out.count = Number(f.count) || 5;
      return out;
    }),
  }));
}

function FormEditor({ form, categories, busy, onClose, onSave }) {
  const [title, setTitle] = useState(form.title || '');
  const [code, setCode] = useState(form.form_code || '');
  const [appendix, setAppendix] = useState(form.appendix || '');
  const [category, setCategory] = useState(form.category || 'Other');
  const [reference, setReference] = useState(!!form.reference);
  const [sections, setSections] = useState(() => toEditable(form.sections));
  const [touched, setTouched] = useState(false);
  const scroll = useRef(null);

  const edit = (fn) => { setSections((cur) => { const next = JSON.parse(JSON.stringify(cur)); fn(next); return next; }); setTouched(true); };
  const move = (arr, i, d) => { const j = i + d; if (j < 0 || j >= arr.length) return; [arr[i], arr[j]] = [arr[j], arr[i]]; };

  function save() {
    const body = { title, form_code: code, appendix, category, reference };
    if (touched) body.sections = fromEditable(sections);
    onSave(body);
  }

  return (
    <Modal visible transparent animationType="fade" onRequestClose={onClose}>
      <View style={{ flex: 1, backgroundColor: COLORS.overlay, padding: SPACE.lg, justifyContent: 'center' }}>
        <View style={{ backgroundColor: COLORS.background, borderRadius: 12, maxWidth: 900, width: '100%', alignSelf: 'center', maxHeight: '94%', overflow: 'hidden' }}>
          <View style={[styles.rowBetween, { padding: SPACE.md, backgroundColor: COLORS.surface, borderBottomWidth: 1, borderBottomColor: COLORS.border }]}>
            <Text style={[styles.sectionTitle, { flex: 1 }]} numberOfLines={1}>Edit · {form.title}</Text>
            <View style={styles.row}>
              <Button title="Cancel" tone="ghost" small onPress={onClose} />
              <View style={{ width: 8 }} />
              <Button title={busy ? 'Saving…' : 'Save form'} small onPress={save} disabled={busy || !title.trim()} />
            </View>
          </View>
          <ScrollView ref={scroll} contentContainerStyle={{ padding: SPACE.md }}>
            <Card>
              <Field label="Title" value={title} onChangeText={setTitle} />
              <View style={[styles.row, styles.gap8]}>
                <View style={styles.flex1}><Field label="Form code" value={code} onChangeText={setCode} /></View>
                <View style={styles.flex1}><Field label="Manual reference" value={appendix} onChangeText={setAppendix} /></View>
              </View>
              <Text style={styles.label}>Category</Text>
              <View style={[styles.wrap, { marginBottom: 8 }]}>
                {categories.map((c) => <Chip key={c} label={c} active={category === c} onPress={() => setCategory(c)} />)}
              </View>
              <View style={styles.wrap}>
                <Chip label="A form the crew fill in" active={!reference} onPress={() => setReference(false)} />
                <Chip label="A document only (opened, not filled)" active={reference} onPress={() => setReference(true)} />
              </View>
              {form.filed > 0 && touched && (
                <Banner tone="warning" message={`${form.filed} report(s) are filed with this form. They keep their answers; a field you remove is no longer shown for them.`} />
              )}
            </Card>

            {sections.map((s, si) => (
              <Card key={si}>
                <View style={[styles.rowBetween, { gap: 6 }]}>
                  <View style={{ flex: 1 }}><Field label={`Section ${si + 1}`} value={s.title} onChangeText={(v) => edit((d) => { d[si].title = v; })} /></View>
                  <Button title="↑" tone="ghost" small onPress={() => edit((d) => move(d, si, -1))} />
                  <Button title="↓" tone="ghost" small onPress={() => edit((d) => move(d, si, 1))} />
                  <Button title="Remove section" tone="ghost" small onPress={() => edit((d) => { d.splice(si, 1); })} />
                </View>
                <Field label="Description (optional)" value={s.description} onChangeText={(v) => edit((d) => { d[si].description = v; })} />
                {s.fields.map((f, fi) => (
                  <View key={fi} style={{ borderWidth: 1, borderColor: COLORS.border, borderRadius: 8, padding: SPACE.sm, marginBottom: SPACE.sm, backgroundColor: COLORS.surface }}>
                    <View style={[styles.wrap, { alignItems: 'center', marginBottom: 6 }]}>
                      {TYPES.map(([t, l]) => (
                        <Chip key={t} label={l} active={f.type === t} onPress={() => edit((d) => { d[si].fields[fi].type = t; })} />
                      ))}
                    </View>
                    {f.type === 'note' ? (
                      <Field label="Text shown on the form" value={f.text || ''} multiline onChangeText={(v) => edit((d) => { d[si].fields[fi].text = v; })} />
                    ) : (
                      <Field label="Label" value={f.label || ''} onChangeText={(v) => edit((d) => { d[si].fields[fi].label = v; })} />
                    )}
                    {(f.type === 'text' || f.type === 'date') && (
                      <View style={[styles.wrap, { marginBottom: 6, alignItems: 'center' }]}>
                        <Text style={styles.mono}>Filled in from the flight:</Text>
                        {PREFILLS.map((p) => (
                          <Chip key={p || 'none'} label={p || 'nothing'} active={(f.prefill || '') === p}
                            onPress={() => edit((d) => { d[si].fields[fi].prefill = p || undefined; })} />
                        ))}
                      </View>
                    )}
                    {f.type === 'textarea' && (
                      <Field label="Lines" value={String(f.lines || 4)} keyboardType="number-pad" onChangeText={(v) => edit((d) => { d[si].fields[fi].lines = v.replace(/\D/g, ''); })} />
                    )}
                    {(f.type === 'choice' || f.type === 'checks') && (
                      <Field label="Options (one per line)" value={f.optionsText} multiline onChangeText={(v) => edit((d) => { d[si].fields[fi].optionsText = v; })} />
                    )}
                    {(f.type === 'checklist' || f.type === 'grid') && (
                      <Field label="Items (one per line; a line starting with # is a group heading)" value={f.groupsText} multiline
                        style={{ minHeight: 120 }} onChangeText={(v) => edit((d) => { d[si].fields[fi].groupsText = v; })} />
                    )}
                    {(f.type === 'grid' || f.type === 'rows') && (
                      <Field label="Columns (one per line; “Result | SAT, UNSAT” gives choices)" value={f.columnsText} multiline
                        onChangeText={(v) => edit((d) => { d[si].fields[fi].columnsText = v; })} />
                    )}
                    {f.type === 'rows' && (
                      <Field label="Number of rows" value={String(f.count || 5)} keyboardType="number-pad" onChangeText={(v) => edit((d) => { d[si].fields[fi].count = v.replace(/\D/g, ''); })} />
                    )}
                    <View style={styles.wrap}>
                      <Button title="↑" tone="ghost" small onPress={() => edit((d) => move(d[si].fields, fi, -1))} />
                      <Button title="↓" tone="ghost" small onPress={() => edit((d) => move(d[si].fields, fi, 1))} />
                      <Button title="Remove field" tone="ghost" small onPress={() => edit((d) => { d[si].fields.splice(fi, 1); })} />
                    </View>
                  </View>
                ))}
                <Button title="Add a field" tone="secondary" small style={{ alignSelf: 'flex-start' }}
                  onPress={() => edit((d) => { d[si].fields.push({ type: 'text', label: 'New field', optionsText: '', groupsText: '', columnsText: '' }); })} />
              </Card>
            ))}
            <Button title="Add a section" tone="secondary" style={{ alignSelf: 'flex-start' }}
              onPress={() => edit((d) => { d.push({ title: 'New section', description: '', fields: [] }); })} />
          </ScrollView>
        </View>
      </View>
    </Modal>
  );
}
