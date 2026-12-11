import type { LabelDocument, LabelObject, RenderOptions, Side, Unit } from './types.js';
import { isValidRange } from '@openlabel/plugin-api';
import { isBuiltinObjectType, pluginIdOf, pluginObjectErrors } from './registry.js';
import { emptyDocument } from './types.js';
import { interpolateDeep } from './interpolate.js';
import { sheetGrid, toMm } from './units.js';
import { newId } from './id.js';

/** Largest printable label we accept. */
export const MAX_DIMENSION_MM = 2000;
import { mergeTemplateObjects, selectTemplate } from './templates.js';
import { SHAPE_KINDS } from './shapes.js';
import { defaultValues, valuesToRecord, type FormValues } from './forms.js';

export class DocumentError extends Error {
  constructor(public readonly errors: string[]) {
    super(`Invalid document: ${errors.join('; ')}`);
  }
}

/** Parse and validate; throws DocumentError listing every problem. */
export function parseDocument(text: string): LabelDocument {
  let doc: LabelDocument;
  try { doc = JSON.parse(text.replace(/^\uFEFF/, '')) as LabelDocument; }
  catch (e) { throw new DocumentError([`Not valid JSON: ${e instanceof Error ? e.message : String(e)}`]); }
  return assertDocument(doc);
}

export function assertDocument(doc: unknown): LabelDocument {
  const errors = validateDocument(doc as LabelDocument);
  if (errors.length) throw new DocumentError(errors);
  return doc as LabelDocument;
}

/** Most cells per axis of a multi-up sheet, and rows/columns of a table. */
export const MAX_GRID = 200;

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const gridCount = (v: unknown) => v === undefined || (Number.isInteger(v) && (v as number) >= 1 && (v as number) <= MAX_GRID);

function checkObjects(list: unknown[], errors: string[], where: string): void {
  const ids = new Set<string>();
  const push = (m: string) => errors.push(where + m);

  /** The type rules shared by an object and by the object a rule produces (its `set` merged in). */
  const fields = (o: Record<string, unknown>, id: string, depth = 0): void => {
    if (!finite(o.width) || !finite(o.height) || !(o.width >= 0) || !(o.height >= 0)) push(`Object ${id} has invalid size`);
    else {
      // An unbounded object would rasterise (or build a printer bitmap) into gigabytes.
      const mmW = toMm(o.width, (o.unit ?? 'mm') as Unit), mmH = toMm(o.height, (o.unit ?? 'mm') as Unit);
      if (Math.max(mmW, mmH) > MAX_DIMENSION_MM) push(`Object ${id} is larger than the ${MAX_DIMENSION_MM} mm limit`);
    }
    if (!finite(o.x) || !finite(o.y)) push(`Object ${id} has an invalid position: x and y must be finite numbers`);
    else if (Math.abs(o.x as number) > 10_000 || Math.abs(o.y as number) > 10_000) push(`Object ${id} has an invalid position: x and y are out of range`);
    if (o.unit !== undefined && !['mm', 'in', 'pt', 'px'].includes(o.unit as string)) push(`Object ${id}: unit must be mm, in, pt or px`);
    if (o.fontSize !== undefined && !(finite(o.fontSize) && o.fontSize > 0)) push(`Object ${id}: fontSize must be a positive number`);
    if (o.opacity !== undefined && !finite(o.opacity)) push(`Object ${id}: opacity must be a number`);
    for (const k of ['rotation', 'strokeWidth', 'radius', 'lineHeight', 'charSpacing', 'x2', 'y2'] as const) {
      if (o[k] !== undefined && !finite(o[k])) push(`Object ${id}: ${k} must be a number`);
    }
    for (const k of ['strokeWidth', 'radius', 'lineHeight'] as const) {
      if (finite(o[k]) && (o[k] as number) < 0) push(`Object ${id}: ${k} must not be negative`);
    }
    if (o.type === 'text' && typeof o.text !== 'string') push(`Object ${id}: text must be a string`);
    if (o.type === 'text' && o.fontFamily !== undefined && typeof o.fontFamily !== 'string') push(`Object ${id}: fontFamily must be a string`);
    if (o.type === 'barcode' && typeof o.data !== 'string') push(`Object ${id}: data must be a string`);
    if (o.type === 'barcode' && typeof o.symbology !== 'string') push(`Object ${id}: symbology must be a string`);
    if (o.type === 'barcode' && o.stretch !== undefined && typeof o.stretch !== 'boolean') push(`Object ${id}: stretch must be a boolean`);
    if (o.type === 'image' && typeof o.src !== 'string') push(`Object ${id}: image src must be a string`);
    if (o.type === 'symbol' && typeof o.symbol !== 'string') push(`Object ${id}: symbol must be a string`);
    if (o.type === 'shape' && o.shape === undefined) push(`Object ${id}: shape kind is required`);
    if (o.type === 'shape' && o.shape !== undefined && !(SHAPE_KINDS as readonly string[]).includes(o.shape as string)) {
      push(`Object ${id}: unknown shape kind ${String(o.shape)}`);
    }
    if (o.type === 'shape' && o.shape === 'polygon' && o.points !== undefined) {
      // Destructuring a non-pair while drawing crashes the renderer, so a polygon must be pairs.
      if (!Array.isArray(o.points) || !o.points.every((p) => Array.isArray(p) && p.length >= 2 && finite(p[0]) && finite(p[1]))) {
        push(`Object ${id}: points must be a list of [x, y] pairs`);
      }
    }
    if (o.type === 'text' && o.shrinkToFit && finite(o.minFontSize) && finite(o.fontSize) && (o.minFontSize as number) > (o.fontSize as number)) {
      push(`Object ${id}: minFontSize must not exceed fontSize when shrinkToFit is on`);
    }
    if (o.type === 'table') {
      if (!gridCount(o.columns) || !gridCount(o.rows) || o.columns === undefined || o.rows === undefined) push(`Object ${id}: table columns and rows must be whole numbers from 1 to ${MAX_GRID}`);
      if (o.maxRows !== undefined && !(Number.isInteger(o.maxRows) && (o.maxRows as number) >= 0 && (o.maxRows as number) <= 10000)) push(`Object ${id}: maxRows must be a whole number from 0 to 10000`);
      if (o.cells !== undefined && !(Array.isArray(o.cells) && o.cells.every((r) => Array.isArray(r) && r.every((c) => typeof c === 'string')))) {
        push(`Object ${id}: cells must be an array of rows of strings`);
      }
      for (const k of ['columnWidths', 'rowHeights'] as const) {
        if (o[k] !== undefined && !(Array.isArray(o[k]) && (o[k] as unknown[]).length <= MAX_GRID && (o[k] as unknown[]).every((v) => finite(v) && (v as number) > 0))) {
          push(`Object ${id}: ${k} must be positive numbers (relative weights)`);
        }
      }
      if (o.align !== undefined && !['left', 'center', 'right', 'justify'].includes(o.align as string)) push(`Object ${id}: table align must be left, center, right or justify`);
      if (o.verticalAlign !== undefined && !['top', 'middle', 'bottom'].includes(o.verticalAlign as string)) push(`Object ${id}: table verticalAlign must be top, middle or bottom`);
      if (o.cellStyles !== undefined) {
        if (!isObj(o.cellStyles)) push(`Object ${id}: cellStyles must be an object keyed "row,column"`);
        else for (const [key, style] of Object.entries(o.cellStyles)) {
          const m = /^(\d+),(\d+)$/.exec(key);
          if (!m || Number(m[1]) >= MAX_GRID || Number(m[2]) >= MAX_GRID) { push(`Object ${id}: cellStyles key "${key}" must be "row,column"`); continue; }
          if (!isObj(style)) { push(`Object ${id}: cellStyles["${key}"] must be an object`); continue; }
          if (style.align !== undefined && !['left', 'center', 'right', 'justify'].includes(style.align as string)) push(`Object ${id}: cellStyles["${key}"].align is invalid`);
          if (style.verticalAlign !== undefined && !['top', 'middle', 'bottom'].includes(style.verticalAlign as string)) push(`Object ${id}: cellStyles["${key}"].verticalAlign is invalid`);
          if (style.fontSize !== undefined && !(finite(style.fontSize) && (style.fontSize as number) > 0)) push(`Object ${id}: cellStyles["${key}"].fontSize must be a positive number`);
          if (style.padding !== undefined && !(finite(style.padding) && (style.padding as number) >= 0)) push(`Object ${id}: cellStyles["${key}"].padding must be a non-negative number`);
          for (const k of ['bold', 'italic'] as const) if (style[k] !== undefined && typeof style[k] !== 'boolean') push(`Object ${id}: cellStyles["${key}"].${k} must be a boolean`);
          for (const k of ['color', 'fill', 'fontFamily'] as const) if (style[k] !== undefined && typeof style[k] !== 'string') push(`Object ${id}: cellStyles["${key}"].${k} must be a string`);
        }
      }
    }
    // A plugin object is checked against its plugin's property schema (when the plugin is loaded;
    // otherwise it is kept as-is and refused at print).
    if (typeof o.type === 'string' && !isBuiltinObjectType(o.type)) for (const m of pluginObjectErrors(o)) push(`Object ${id}: ${m}`);
    if (o.rules !== undefined) {
      if (!Array.isArray(o.rules) || !o.rules.every(isObj)) push(`Object ${id}: rules must be an array of objects`);
      else if (depth < 2) {
        for (const [i, rule] of o.rules.entries()) {
          if (rule.when !== undefined && typeof rule.when !== 'string') push(`Object ${id}: rules[${i}].when must be a string`);
          if (rule.set !== undefined && !isObj(rule.set)) push(`Object ${id}: rules[${i}].set must be an object`);
          // A rule may change any property; the merged result must still be renderable.
          else if (isObj(rule.set)) fields({ ...o, ...rule.set, rules: undefined }, id, depth + 1);
        }
      }
    }
  };

  for (const o of list) {
    if (!isObj(o)) { push('Object must be an object'); continue; }
    const id = typeof o.id === 'string' ? o.id : String(o.id ?? '');
    // The id becomes an XML attribute, so it must be a non-empty string (not5, [] or {}).
    if (typeof o.id !== 'string' || !o.id) push('Object id must be a non-empty string');
    if (ids.has(id)) push(`Duplicate object id: ${id}`);
    ids.add(id);
    fields(o, id);
  }
}

export function validateDocument(doc: LabelDocument): string[] {
  const errors: string[] = [];
  if (!isObj(doc)) return ['Document must be an object'];
  {
    // Bound nesting before any recursive walk/hash below: metadata/extensions are
    // free-form JSON and a 5000-deep nest otherwise overflows the stack (500, not 400).
    const stack: [unknown, number][] = [[doc, 0]];
    let tooDeep = false;
    while (stack.length && !tooDeep) {
      const [v, d] = stack.pop()!;
      if (d > 64) { tooDeep = true; break; }
      if (Array.isArray(v)) for (const x of v) stack.push([x, d + 1]);
      else if (v && typeof v === 'object') for (const x of Object.values(v)) stack.push([x, d + 1]);
    }
    if (tooDeep) errors.push('Document is nested too deeply (max 64 levels)');
  }
  if (doc.schema !== 'openlabel/1') errors.push(`Unsupported schema: ${String(doc.schema)}`);
  if (typeof doc.id !== 'string' || !doc.id) errors.push('id must be a non-empty string');
  if (typeof doc.name !== 'string') errors.push('name must be a string');
  const page = doc.page as unknown;
  if (!isObj(page) || !finite(page.width) || !finite(page.height) || !(page.width > 0) || !(page.height > 0)) errors.push('Invalid page size');
  else {
    if (page.unit !== undefined && !['mm', 'in', 'pt', 'px'].includes(page.unit as string)) errors.push('page.unit must be mm, in, pt or px');
    if (page.rotation !== undefined && page.rotation !== 0) errors.push('page.rotation is not supported (it was silently ignored); rotate objects instead');
    if (page.orientation !== undefined && page.orientation !== 'portrait') errors.push('page.orientation landscape is not supported (it was silently ignored); swap page width/height instead');
    if (!gridCount(page.columns) || !gridCount(page.rows)) errors.push(`page.columns and page.rows must be whole numbers from 1 to ${MAX_GRID}`);
    for (const [key, fields] of [['margin', ['top', 'right', 'bottom', 'left']], ['gap', ['horizontal', 'vertical']]] as const) {
      const v = page[key];
      if (v === undefined) continue;
      if (!isObj(v) || !fields.every((f) => v[f] === undefined || (finite(v[f]) && (v[f] as number) >= 0))) errors.push(`page.${key} must hold non-negative numbers`);
    }
    const media = page.media;
    if (media !== undefined) {
      if (!isObj(media) || !['gap', 'mark', 'continuous', 'printer'].includes(media.type as string)) errors.push('page.media.type must be gap, mark, continuous or printer');
      else if (!(['gap', 'offset'] as const).every((f) => media[f] === undefined || (finite(media[f]) && (media[f] as number) >= 0 && (media[f] as number) <= 1000))) errors.push('page.media gap and offset must be numbers from 0 to 1000');
    }
    const printer = page.printer;
    if (printer !== undefined) {
      if (!isObj(printer)) errors.push('page.printer must be an object');
      else {
        if (printer.speed !== undefined && !(finite(printer.speed) && (printer.speed as number) > 0 && (printer.speed as number) <= 14)) errors.push('page.printer.speed must be a number from 0 (exclusive) to 14');
        if (printer.darkness !== undefined && !(finite(printer.darkness) && (printer.darkness as number) >= 0 && (printer.darkness as number) <= 30)) errors.push('page.printer.darkness must be a number from 0 to 30');
        if (!(['tear', 'peel', 'cutter', 'partialCut', 'reprint', 'nativeText'] as const).every((f) => printer[f] === undefined || typeof printer[f] === 'boolean')) errors.push('page.printer tear/peel/cutter/partialCut/reprint/nativeText must be booleans');
        if (printer.dpi !== undefined && !(finite(printer.dpi) && (printer.dpi as number) >= 100 && (printer.dpi as number) <= 1200)) errors.push('page.printer.dpi must be a number from 100 to 1200');
      }
    }
    // Single-label pages: margins are inside the page size, so they must leave a design area.
    {
      const cols1 = !finite(page.columns) || Math.floor(page.columns as number) <= 1;
      const rows1 = !finite(page.rows) || Math.floor(page.rows as number) <= 1;
      if (cols1 && rows1 && isObj(page.margin)) {
        const margin = page.margin as Record<string, unknown>;
        const mv = (k: string) => (finite(margin[k]) ? (margin[k] as number) : 0);
        if (mv('left') + mv('right') >= (page.width as number)) errors.push('page margins must be smaller than the page width');
        if (mv('top') + mv('bottom') >= (page.height as number)) errors.push('page margins must be smaller than the page height');
      }
    }
    if (!errors.length) {
      // Sanity limit: an unbounded page or sheet would rasterise to gigabytes.
      const sheet = sheetGrid(doc.page);
      if (Math.max(sheet.cellW, sheet.cellH) > MAX_DIMENSION_MM) errors.push(`Page is larger than the ${MAX_DIMENSION_MM} mm limit`);
      else if (Math.max(sheet.width, sheet.height) > MAX_DIMENSION_MM) errors.push(`Sheet (all columns, rows, gaps and margins) is larger than the ${MAX_DIMENSION_MM} mm limit`);
    }
  }
  if (doc.requires !== undefined) {
    if (!isObj(doc.requires) || !Object.entries(doc.requires).every(([k, v]) => !!pluginIdOf(`${k}:x`) && typeof v === 'string' && (v === '*' || isValidRange(v)))) {
      errors.push('requires must map plugin ids (publisher.name) to version ranges');
    }
  }
  if (doc.extensions !== undefined) {
    if (!isObj(doc.extensions) || !Object.entries(doc.extensions).every(([k, v]) => !!pluginIdOf(`${k}:x`) && isObj(v) && Number.isInteger(v.schemaVersion) && (v.schemaVersion as number) >= 1)) {
      errors.push('extensions must map plugin ids to objects with a whole-number schemaVersion');
    }
  }
  if (!Array.isArray(doc.objects)) return [...errors, 'objects must be an array'];
  checkObjects(doc.objects, errors, '');
  if (doc.templates !== undefined && !(Array.isArray(doc.templates) && doc.templates.every((t) => isObj(t) && Array.isArray(t.objects)))) {
    errors.push('templates must be an array of objects, each with an objects array');
  } else (doc.templates ?? []).forEach((t, i) => {
    if (t.when !== undefined && typeof t.when !== 'string') errors.push(`templates[${i}].when must be a string`);
    checkObjects(t.objects, errors, `templates[${i}]: `);
    // Template objects merge into the page: an id already used by a base object collides
    // (duplicate DOM ids, bitmap/barcode maps keyed by id) whenever this template applies.
    const baseIds = new Set((doc.objects as { id?: unknown }[]).map((o) => o.id));
    for (const o of t.objects as { id?: unknown }[]) {
      if (typeof o.id === 'string' && baseIds.has(o.id)) errors.push(`templates[${i}]: Duplicate object id: ${o.id} (also used by a base object)`);
    }
  });
  if (doc.form !== undefined) {
    if (!isObj(doc.form) || !Array.isArray(doc.form.fields)) errors.push('form.fields must be an array');
    else {
      doc.form.fields.forEach((f, i) => {
        if (!isObj(f)) { errors.push(`form.fields[${i}] must be an object`); return; }
        // Names may be empty while being edited; only the shapes that would crash rendering are rejected.
        if (typeof f.name !== 'string') errors.push(`form.fields[${i}].name must be a string`);
        if (typeof f.type !== 'string') errors.push(`form.fields[${i}].type must be a string`);
        if (typeof f.name === 'string' && (doc.form!.fields as unknown[]).slice(0, i).some((x) => isObj(x) && x.name === f.name)) errors.push(`form.fields[${i}].name '${f.name}' is duplicated`);
        if (f.options !== undefined && !(Array.isArray(f.options) && f.options.every((o) => typeof o === 'string'))) errors.push(`form.fields[${i}].options must be a list of strings`);
        for (const key of ['label', 'default', 'pattern', 'help'] as const) {
          if (f[key] !== undefined && typeof f[key] !== 'string') errors.push(`form.fields[${i}].${key} must be a string`);
        }
      });
    }
  }
  if (doc.defaults !== undefined && !isObj(doc.defaults)) errors.push('defaults must be an object');
  if (doc.variables !== undefined && !isObj(doc.variables)) errors.push('variables must be an object');
  if (doc.phrases !== undefined && (!isObj(doc.phrases) || Object.values(doc.phrases).some((p) => !isObj(p) || Object.values(p).some((t) => typeof t !== 'string')))) {
    errors.push('phrases must map keys to { locale: text } objects with string text');
  }
  if (doc.security !== undefined) {
    if (!isObj(doc.security)) errors.push('security must be an object');
    else if (doc.security.printPassword !== undefined && typeof doc.security.printPassword !== 'string') errors.push('security.printPassword must be a string');
  }
  if (doc.automations !== undefined) {
    if (!Array.isArray(doc.automations) || !doc.automations.every(isObj)) errors.push('automations must be an array of objects');
    else doc.automations.forEach((a, i) => {
      if (typeof a.on !== 'string') errors.push(`automations[${i}].on must be a string`);
      if (a.when !== undefined && typeof a.when !== 'string') errors.push(`automations[${i}].when must be a string`);
      if (!Array.isArray(a.actions) || !a.actions.every(isObj)) errors.push(`automations[${i}].actions must be an array of objects`);
      else a.actions.forEach((act, j) => {
        const at = `automations[${i}].actions[${j}]`;
        if (typeof act.type !== 'string') { errors.push(`${at}.type must be a string`); return; }
        const fields = act as unknown as Record<string, unknown>;
        for (const key of ['field', 'value', 'condition', 'message', 'url', 'method', 'body', 'to', 'subject', 'connection', 'statement']) {
          if (fields[key] !== undefined && typeof fields[key] !== 'string') errors.push(`${at}.${key} must be a string`);
        }
        if (fields.params !== undefined && !(Array.isArray(fields.params) && fields.params.every((p) => typeof p === 'string'))) errors.push(`${at}.params must be a list of strings`);
      });
    });
  }
  if (doc.metadata?.revisions !== undefined && !Array.isArray(doc.metadata.revisions)) errors.push('metadata.revisions must be an array');
  if (doc.data !== undefined) {
    if (!isObj(doc.data)) errors.push('data must be an object');
    else {
      const kinds = ['inline', 'csv', 'json', 'xml', 'xlsx', 'sqlite', 'sql', 'rest'];
      if (doc.data.kind !== undefined && !kinds.includes(doc.data.kind as string)) errors.push(`data.kind must be one of ${kinds.join(', ')}`);
      for (const k of ['path', 'url', 'query', 'connection', 'filter', 'sheet', 'delimiter', 'method'] as const) {
        if (doc.data[k] !== undefined && typeof doc.data[k] !== 'string') errors.push(`data.${k} must be a string`);
      }
      if (doc.data.records !== undefined && !(Array.isArray(doc.data.records) && doc.data.records.every(isObj))) errors.push('data.records must be a list of objects');
      if (doc.data.delimiter !== undefined && typeof doc.data.delimiter === 'string' && doc.data.delimiter.length !== 1) errors.push('data.delimiter must be a single character');
      // data.body may be any JSON value (the loader stringifies it) — no shape check here.
    }
  }
  return errors;
}

export function cloneDocument(doc: LabelDocument): LabelDocument {
  return structuredClone(doc);
}

/** Produce one resolved document per data record (applying templates, side and bindings). */
export function resolveDocuments(doc: LabelDocument, records: Record<string, unknown>[], options: RenderOptions = {}): LabelDocument[] {
  return records.map((record, index) => resolveRecord(doc, record, index, { ...options, count: options.count ?? records.length }));
}

/**
 * Escape braces in already-resolved text so re-rendering a resolved doc cannot interpolate
 * record values twice. Identifier/enum fields are left alone: they are never interpolated
 * at render, and doubling their braces would mangle the resolved document as a result.
 */
const NON_TEXT_KEYS = new Set(['id', 'type', 'symbology', 'name', 'unit', 'side', 'layer', 'shape', 'align', 'verticalAlign', 'transform', 'lineStyle', 'repeat', 'fontFamily', 'when']);
function escapeBracesDeep<T>(value: T, seen: Set<object> = new Set()): T {
  if (typeof value === 'string') return value.replace(/\{/g, '{{').replace(/\}/g, '}}') as T;
  if (Array.isArray(value)) {
    if (seen.has(value)) return value;
    seen.add(value);
    const out = value.map((v) => escapeBracesDeep(v, seen));
    seen.delete(value);
    return out as T;
  }
  if (value && typeof value === 'object') {
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) return value;
    if (seen.has(value)) return value;
    seen.add(value);
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = NON_TEXT_KEYS.has(k) ? v : escapeBracesDeep(v, seen);
    seen.delete(value);
    return out as T;
  }
  return value;
}

export function resolveRecord(doc: LabelDocument, record: Record<string, unknown>, index = 0, options: RenderOptions = {}): LabelDocument {
  const copy = cloneDocument(doc);
  const tpl = selectTemplate(doc.templates, record, { record, defaults: doc.defaults, variables: doc.variables });
  const objects = mergeTemplateObjects(copy, tpl);
  const ctx = {
    record,
    defaults: doc.defaults,
    variables: doc.variables,
    phrases: doc.phrases,
    locale: options.locale ?? doc.locale,
    index: options.index ?? index,
    count: options.count,
    counters: options.counters,
    now: options.now,
  };
  copy.objects = objects
    .filter((o) => !options.side || !o.side || o.side === options.side)
    .map((o) => escapeBracesDeep(interpolateDeep(o, ctx)) as LabelObject);
  // Templates are already merged into `objects`; keeping them would merge them AGAIN on render.
  copy.templates = undefined;
  return copy;
}

/** Build a data record from submitted form values. */
export function recordFromForm(doc: LabelDocument, values: FormValues): Record<string, unknown> {
  if (!doc.form) return values as Record<string, unknown>;
  // Defaults first, then the submitted values coerced once: an explicitly cleared field
  // stays cleared (validation is what refuses a cleared REQUIRED field, consistently).
  return valuesToRecord(doc.form, { ...defaultValues(doc.form), ...values });
}

export function documentSides(doc: LabelDocument): Side[] {
  return doc.page.sides === 2 ? ['front', 'back'] : ['front'];
}

export function pageMM(doc: LabelDocument): { width: number; height: number } {
  return {
    width: toMm(doc.page.width, doc.page.unit),
    height: toMm(doc.page.height, doc.page.unit),
  };
}

/** A small, useful starter label. */
export function sampleLabel(): LabelDocument {
  const doc = emptyDocument('Sample shipping label');
  doc.page = {
    width: 100, height: 50, unit: 'mm',
    margin: { top: 0, right: 0, bottom: 0, left: 0 },
    gap: { horizontal: 0, vertical: 0 },
    columns: 1, rows: 1,
    background: '#ffffff',
  };
  doc.defaults = { product: 'Demo product', sku: 'SKU-12345', price: '19.99' };
  doc.objects = [
    {
      id: 'title', name: 'Title', type: 'text',
      x: 5, y: 4, width: 90, height: 9, unit: 'mm',
      text: '{product}', fontFamily: 'Arial', fontSize: 18, bold: true,
    },
    {
      id: 'barcode', name: 'Barcode', type: 'barcode',
      x: 5, y: 15, width: 60, height: 25, unit: 'mm',
      symbology: 'code128', data: '{sku}', humanReadable: true, fontSize: 9,
    },
    {
      id: 'price', name: 'Price', type: 'text',
      x: 70, y: 20, width: 25, height: 10, unit: 'mm',
      text: '${price}', fontFamily: 'Arial', fontSize: 14, bold: true, align: 'right',
    },
    {
      id: 'frame', name: 'Frame', type: 'shape', shape: 'rect',
      x: 2, y: 2, width: 96, height: 46, unit: 'mm',
      fill: 'none', stroke: '#000000', strokeWidth: 0.4,
    },
  ];
  return doc;
}
