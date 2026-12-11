import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { defaultValues, validateDocument, validateForm, type DataSource, type FormField, type FormValues } from '@openlabel/core';
import { api, useStore } from '../store';
import { Field, Icon, IconButton, Select, TextField } from '../ui';
import { FormFields } from './FormFields';

/** Editor drafts survive tab switches (the panels unmount when another tab is shown). */
let draftPhrases: string | undefined;
let draftAutomations: string | undefined;
let draftFormValues: { docId: string; values: FormValues } | undefined;

/** Whether the editor text already means `value` (so it is not overwritten while typing). */
function sameJson(text: string, value: unknown): boolean {
  try {
    const parsed: unknown = JSON.parse(text || (Array.isArray(value) ? '[]' : '{}'));
    const norm = (v: unknown) => JSON.stringify(Array.isArray(v) && !v.length && Array.isArray(value) ? [] : v);
    return norm(parsed) === norm(value);
  } catch { return false; }
}

/** Template field names used anywhere in the document, without serialising the whole doc
 * (embedded images make JSON.stringify(doc.objects) a multi-megabyte job on every keystroke). */
function collectFields(objects: unknown[]): string[] {
  const keys = new Set<string>();
  const TOKEN = /\{([A-Za-z_][\w.-]*)(?:\|[^}]*)?\}/g;
  const walk = (v: unknown, depth: number): void => {
    if (depth > 5) return;
    if (typeof v === 'string') {
      if (v.length > 100_000 || !v.includes('{')) return;
      for (const m of v.matchAll(TOKEN)) keys.add(m[1]!);
    } else if (Array.isArray(v)) {
      for (const x of v) walk(x, depth + 1);
    } else if (v && typeof v === 'object') {
      for (const [k, x] of Object.entries(v)) {
        if (k === 'src' && typeof x === 'string' && x.startsWith('data:')) continue; // embedded picture, not a template
        walk(x, depth + 1);
      }
    }
  };
  walk(objects, 0);
  return [...keys];
}

function parseCsv(text: string): Record<string, unknown>[] {  const rows: string[][] = [];
  let row: string[] = [], cur = '', q = false;
  const delim = (text.split('\n')[0]!.match(/;/g)?.length ?? 0) > (text.split('\n')[0]!.match(/,/g)?.length ?? 0) ? ';' : ',';
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (q) {
      if (c === '"' && text[i + 1] === '"') { cur += '"'; i++; } else if (c === '"') q = false; else cur += c;
    } else if (c === '"') q = true;
    else if (c === delim) { row.push(cur); cur = ''; }
    else if (c === '\n' || c === '\r') { if (c === '\r' && text[i + 1] === '\n') i++; row.push(cur); rows.push(row); row = []; cur = ''; }
    else cur += c;
  }
  if (cur || row.length) { row.push(cur); rows.push(row); }
  const [head, ...body] = rows.filter((r) => r.some((c) => c.trim()));
  if (!head) return [];
  return body.map((r) => Object.fromEntries(head.map((h, i) => [h.replace(/^﻿/, '').trim(), r[i] ?? ''])));
}

export function DataTab() {
  const loadRef = useRef<HTMLInputElement>(null);
  const doc = useStore((s) => s.doc);
  const records = useStore((s) => s.records);
  const active = useStore((s) => s.activeRecord);
  const s = useStore.getState;
  const record = records[active] ?? {};
  const tokenFields = useMemo(() => collectFields(doc.objects), [doc.objects]);
  const fields = useMemo(() => [...new Set([...Object.keys(record), ...tokenFields])], [record, tokenFields]);

  return (
    <>
      <section>
        <div class="section-head">
          <h3>Record {active + 1} of {records.length}</h3>
          <div class="btn-row tight">
            <IconButton icon="chevL" label="Previous record" disabled={active === 0} onClick={() => s().setActiveRecord(active - 1)} />
            <IconButton icon="chevR" label="Next record" disabled={active >= records.length - 1} onClick={() => s().setActiveRecord(active + 1)} />
            <IconButton icon="plus" label="Add record" onClick={() => { s().setRecords([...records, { ...record }]); s().setActiveRecord(records.length); }} />
            <IconButton icon="trash" label="Delete this record" kind="danger" disabled={records.length <= 1} onClick={() => {
              const next = records.filter((_, i) => i !== active);
              s().setRecords(next);
              s().setActiveRecord(Math.min(active, next.length - 1));
            }} />
          </div>
        </div>
        {fields.length ? (
          <div class="kv">
            {fields.map((k) => (
              <label key={k}><span>{k}</span><input value={String(record[k] ?? '')} onInput={(e) => s().patchRecord({ [k]: (e.target as HTMLInputElement).value })} /></label>
            ))}
          </div>
        ) : <p class="hint">Type <code>{'{field}'}</code> into any text or barcode and the field appears here.</p>}
        <button type="button" class="btn file-btn" onClick={() => loadRef.current?.click()}>
          <Icon name="upload" size={15} /> Load CSV / JSON…
        </button>
        <input ref={loadRef} type="file" accept=".csv,.txt,.json" hidden onChange={async (e) => {
            const input = e.target as HTMLInputElement;
            const file = input.files?.[0];
            // Reset so choosing the same file again fires a change event.
            input.value = '';
            if (!file) return;
            const docIdAtStart = s().doc.id;
            const recordsAtStart = s().recordsVersion;
            try {
              const text = (await file.text()).replace(/^\uFEFF/, '');
              let rows: Record<string, unknown>[];
              if (file.name.toLowerCase().endsWith('.json')) {
                const parsed: unknown = JSON.parse(text);
                const list = Array.isArray(parsed) ? parsed : [parsed];
                if (!list.length || !list.every((r) => !!r && typeof r === 'object' && !Array.isArray(r))) {
                  throw new Error('JSON must be an object or a list of objects');
                }
                rows = list as Record<string, unknown>[];
              } else rows = parseCsv(text);
              if (!rows.length) { s().toast(`${file.name} contains no records`, 'error'); return; }
              if (s().doc.id !== docIdAtStart) { s().toast(`Load of ${file.name} discarded: the label changed while it was being read.`, 'error'); return; }
              if (s().recordsVersion !== recordsAtStart) { s().toast(`Load of ${file.name} discarded: the records changed while the file was being read.`, 'error'); return; }
              // Patch the doc first with the same array, then setRecords: the store recognises
              // the identical array and does not spend a second undo step re-applying it.
              s().patchDoc({ data: { kind: 'inline', name: file.name, records: rows } }, 'data');
              s().setRecords(rows);
              s().toast(`Loaded ${rows.length} record(s) from ${file.name}`, 'success');
            } catch (err) { s().toast(`Could not read ${file.name}: ${String(err)}`, 'error'); }
          }} />
      </section>
      <DataSourcePanel source={doc.data} />
      <FormPanel />
      <PhrasesPanel />
      <AutomationsPanel />
    </>
  );
}

function DataSourcePanel({ source }: { source?: DataSource }) {
  const s = useStore.getState;
  const ds: DataSource = source ?? { kind: 'inline' };
  const up = (p: Partial<DataSource>) => s().patchDoc({ data: { ...ds, ...p } }, 'data');
  return (
    <section>
      <h3>Data source</h3>
      <div class="grid2">
        <Select label="Type" value={ds.kind} options={[['inline', 'Embedded records'], ['csv', 'CSV file'], ['json', 'JSON file'], ['xml', 'XML file'], ['xlsx', 'Excel (.xlsx)'], ['sqlite', 'SQLite file'], ['sql', 'Database connection (Postgres, MySQL, SQLite)'], ['rest', 'REST API']]} onChange={(v) => {
          // Keep only the fields this kind actually uses: a stale path/url/query from the
          // previous kind must not ride along (and confuse the server) after switching.
          const kind = v as DataSource['kind'];
          const fileKind = ['csv', 'json', 'xml', 'xlsx', 'sqlite'].includes(kind);
          const next: DataSource = {
            kind,
            ...(ds.filter ? { filter: ds.filter } : {}),
            ...(ds.records ? { records: ds.records } : {}),
            ...(fileKind && ds.path ? { path: ds.path } : {}),
            ...(kind === 'xlsx' && ds.sheet ? { sheet: ds.sheet } : {}),
            ...((kind === 'sqlite' || kind === 'sql') && ds.query ? { query: ds.query } : {}),
            ...(kind === 'sql' && ds.connection ? { connection: ds.connection } : {}),
          };
          s().patchDoc({ data: next }, 'data');
        }} />
        {ds.kind === 'xlsx' && <TextField label="Sheet" value={ds.sheet ?? ''} onChange={(v) => up({ sheet: v || undefined })} />}
      </div>
      {['csv', 'json', 'xml', 'xlsx', 'sqlite'].includes(ds.kind) && <TextField label="Path (inside the server data folder)" value={ds.path ?? ''} onChange={(v) => up({ path: v })} mono wide />}
      {ds.kind === 'sql' && <TextField label="Connection name (set by OPENLABEL_DB_<NAME> on the server)" value={ds.connection ?? ''} onChange={(v) => up({ connection: v })} mono wide />}
      {(ds.kind === 'sqlite' || ds.kind === 'sql') && <TextField label="Query" value={ds.query ?? ''} onChange={(v) => up({ query: v })} mono wide placeholder="SELECT * FROM items" />}
      {ds.kind === 'rest' && <TextField label="URL" value={ds.url ?? ''} onChange={(v) => up({ url: v })} mono wide />}
      <TextField label="Filter (e.g. {qty} > 0 && {country} == US)" value={ds.filter ?? ''} onChange={(v) => up({ filter: v || undefined })} mono wide />
      {ds.kind !== 'inline' && (
        <button class="btn" onClick={async () => {
          const docAtStart = s().doc;
          const recordsAtStart = s().records;
          try {
            const res = await api<{ count: number; records: Record<string, unknown>[] }>('/api/data/query', { document: docAtStart });
            if (s().doc !== docAtStart) { s().toast('Load discarded: the label changed while the query was running.', 'error'); return; }
            if (s().records !== recordsAtStart) { s().toast('Records changed while loading; the load was discarded — click Load again to replace them.', 'error'); return; }
            s().setRecords(res.records);
            s().toast(`Loaded ${res.count} record(s)`, 'success');
          } catch (e) { s().toast(`Data source failed: ${(e as Error).message}`, 'error'); }
        }}><Icon name="data" size={15} /> Load records from server</button>
      )}
    </section>
  );
}

function FormPanel() {
  const doc = useStore((s) => s.doc);
  const s = useStore.getState;
  const form = doc.form && Array.isArray(doc.form.fields)
    ? { ...doc.form, fields: doc.form.fields.filter((f) => !!f && typeof f === 'object') }
    : undefined;
  const formFields = form?.fields ?? [];
  const [values, setValues] = useState<FormValues>(() => (draftFormValues?.docId === doc.id ? draftFormValues.values : form && Array.isArray(form.fields) ? defaultValues(form) : {}));
  const [errors, setErrors] = useState<Record<string, string>>({});
  useEffect(() => {
    setValues(draftFormValues?.docId === doc.id ? draftFormValues.values : form && Array.isArray(form.fields) ? defaultValues(form) : {});
    setErrors({});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [doc.id]);
  const setFields = (fields: FormField[]) => s().patchDoc({ form: fields.length ? { ...(form ?? {}), fields } : undefined }, 'form');
  const nextFieldName = () => {
    const used = new Set(formFields.map((f) => f.name));
    let n = formFields.length + 1;
    while (used.has(`field${n}`)) n++;
    return `field${n}`;
  };

  return (
    <section>
      <div class="section-head">
        <h3>Print-time form</h3>
        <IconButton icon="plus" label="Add form field" onClick={() => setFields([...formFields, { name: nextFieldName(), type: 'text', label: 'New field' }])} />
      </div>
      {!formFields.length && <p class="hint">Add fields that operators fill in before printing; they become record values.</p>}
      {formFields.map((f, i) => (
        <details key={i} class="form-field">
          <summary>
            <span>{f.label ?? f.name}{f.required ? ' *' : ''}</span>
            <em>{f.type}</em>
          </summary>
          <div class="grid2">
            <TextField label="Field name" value={f.name} onChange={(v) => { if (formFields.some((x, j) => j !== i && x.name === v)) return; setFields(formFields.map((x, j) => (j === i ? { ...x, name: v } : x))); }} mono />
            <TextField label="Label" value={f.label ?? ''} onChange={(v) => setFields(formFields.map((x, j) => (j === i ? { ...x, label: v } : x)))} />
            <Select label="Type" value={f.type} options={[['text', 'Text'], ['number', 'Number'], ['date', 'Date'], ['select', 'Choice list'], ['checkbox', 'Checkbox'], ['barcode', 'Scanned barcode'], ['scale', 'Weighing scale (serial)'], ['image', 'Photo (camera)']]} onChange={(v) => setFields(formFields.map((x, j) => (j === i ? { ...x, type: v as FormField['type'] } : x)))} />
            <TextField label="Pattern (regex)" value={f.pattern ?? ''} onChange={(v) => setFields(formFields.map((x, j) => (j === i ? { ...x, pattern: v || undefined } : x)))} mono />
          </div>
          {f.type === 'select' && <TextField label="Options (comma separated)" value={(f.options ?? []).join(', ')} onChange={(v) => setFields(formFields.map((x, j) => (j === i ? { ...x, options: v.split(',').map((o) => o.trim()).filter(Boolean) } : x)))} wide />}
          <div class="btn-row">
            <label class="check"><input type="checkbox" checked={!!f.required} onChange={(e) => setFields(formFields.map((x, j) => (j === i ? { ...x, required: (e.target as HTMLInputElement).checked } : x)))} /> Required</label>
            <button class="btn danger small" onClick={() => setFields(formFields.filter((_, j) => j !== i))}>Remove</button>
          </div>
        </details>
      ))}
      {!!formFields.length && (
        <div class="form-run">
          <FormFields form={{ ...(form ?? {}), fields: formFields }} values={values} errors={errors} onChange={(name, v) => { setValues((prev) => { const next = { ...prev, [name]: v }; draftFormValues = { docId: doc.id, values: next }; return next; }); setErrors((prev) => { if (!(name in prev)) return prev; const next = { ...prev }; delete next[name]; return next; }); }} />
          <button class="btn primary" onClick={() => {
            const errs = validateForm(form!, values);
            setErrors(Object.fromEntries(errs.map((e) => [e.field, e.message])));
            if (!errs.length) { s().patchRecord(values); s().toast('Form applied to the current record', 'success'); }
          }}>Apply to record</button>
          <p class="hint">Operators can use this form on its own page: <code>{`${location.origin}/#/form/${doc.id}`}</code> (save the label to the library first).</p>
        </div>
      )}
    </section>
  );
}

function PhrasesPanel() {
  const doc = useStore((s) => s.doc);
  const s = useStore.getState;
  const [text, setText] = useState(() => draftPhrases ?? JSON.stringify(doc.phrases ?? {}, null, 2));
  const [error, setError] = useState('');
  // Follow outside changes (undo/redo, opening a label); keep the user's own text while it matches.
  useEffect(() => setText((cur) => {
    if (sameJson(cur, doc.phrases ?? {})) return cur;
    draftPhrases = undefined; // an outside change supersedes the preserved draft
    return JSON.stringify(doc.phrases ?? {}, null, 2);
  }), [doc.phrases]);
  const locales = useMemo(() => [...new Set(Object.values(doc.phrases ?? {}).flatMap((p) => (p && typeof p === 'object' ? Object.keys(p) : [])))], [doc.phrases]);
  return (
    <section>
      <h3>Phrase library</h3>
      <p class="hint">Use <code>{'{$t:key}'}</code> in text. Switch the language below.</p>
      {locales.length > 0 && <Select label="Language" value={doc.locale ?? locales[0]!} options={locales} onChange={(v) => s().patchDoc({ locale: v }, 'locale')} />}
      <textarea class="mono" rows={5} value={text} onInput={(e) => {
        const v = (e.target as HTMLTextAreaElement).value;
        draftPhrases = v;
        setText(v);
        try {
          const parsed: unknown = JSON.parse(v || '{}');
          const isObj = (x: unknown): x is Record<string, unknown> => !!x && typeof x === 'object' && !Array.isArray(x);
          if (!isObj(parsed) || !Object.values(parsed).every((p) => isObj(p) && Object.values(p).every((t) => typeof t === 'string'))) {
            throw new Error('Must look like { "key": { "en": "text", "de": "Text" } }');
          }
          s().patchDoc({ phrases: parsed as Record<string, Record<string, string>> }, 'phrases'); setError('');
        } catch (err) { setError((err as Error).message); }
      }} placeholder={'{ "warning": { "en": "Keep dry", "de": "Trocken lagern" } }'} />
      {error && <small class="warn">{error}</small>}
    </section>
  );
}

function AutomationsPanel() {
  const doc = useStore((s) => s.doc);
  const s = useStore.getState;
  const [text, setText] = useState(() => draftAutomations ?? JSON.stringify(doc.automations ?? [], null, 2));
  const [error, setError] = useState('');
  const [actions, setActions] = useState<{ type: string; phase: string[]; description: string }[]>([]);
  useEffect(() => setText((cur) => {
    if (sameJson(cur, doc.automations ?? [])) return cur;
    draftAutomations = undefined;
    return JSON.stringify(doc.automations ?? [], null, 2);
  }), [doc.automations]);
  useEffect(() => { api<typeof actions>('/api/actions').then(setActions).catch(() => undefined); }, []);
  return (
    <section>
      <h3>Automations</h3>
      <p class="hint">Run when printing. <code>beforePrint</code> can compute fields or block a print; <code>afterPrint</code> can write back to a database, call a webhook or send email.</p>
      <textarea class="mono" rows={8} value={text} spellcheck={false} placeholder={'[{ "on": "beforePrint", "when": "{qty} > 100", "actions": [{ "type": "require", "condition": "{approved} == yes", "message": "Needs approval" }] }]'}
        onInput={(e) => {
          const v = (e.target as HTMLTextAreaElement).value;
          draftAutomations = v;
          setText(v);
          try {
            const parsed = JSON.parse(v || '[]');
            if (!Array.isArray(parsed)) throw new Error('Must be a list of automations');
            // Only apply what the document format accepts; an invalid label could not be saved or reopened.
            const next = { ...s().doc, automations: parsed.length ? parsed : undefined };
            const problem = validateDocument(next).find((m) => m.startsWith('automations'));
            if (problem) throw new Error(problem);
            s().patchDoc({ automations: next.automations }, 'automations');
            setError('');
          } catch (err) { setError((err as Error).message); }
        }} />
      {error && <small class="warn">{error}</small>}
      {actions.length > 0 && (
        <details>
          <summary>Available actions ({actions.length})</summary>
          <ul class="hint">{actions.map((a) => <li key={a.type}><code>{a.type}</code> ({a.phase.join(', ')}): {a.description}</li>)}</ul>
        </details>
      )}
    </section>
  );
}
