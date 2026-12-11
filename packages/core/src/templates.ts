/** Built-in template library and Intelligent Template selection. */

import type { LabelDocument, LabelObject, RenderOptions, Side, TemplateDef } from './types.js';
import { emptyDocument } from './types.js';
import { interpolate, type InterpolateContext } from './interpolate.js';
import { evaluateConditionSafe } from './expr.js';
import { resolveSymbology } from './symbologies.js';
import { toMm } from './units.js';

export interface TemplateEntry {
  id: string;
  name: string;
  description: string;
  build: () => LabelDocument;
}

function doc(name: string, width: number, height: number, objects: LabelObject[]): LabelDocument {
  const d = emptyDocument(name);
  d.page.width = width;
  d.page.height = height;
  d.objects = objects;
  return d;
}

const t = (id: string, name: string, description: string, build: () => LabelDocument): TemplateEntry => ({ id, name, description, build });

export const TEMPLATE_LIBRARY: TemplateEntry[] = [
  t('blank', 'Blank label', 'Empty 100 × 50 mm label', () => doc('Blank', 100, 50, [])),
  t('address', 'Address label', 'Shipping address with postal barcode', () => doc('Address', 100, 50, [
    { id: 'name', type: 'text', name: 'Name', x: 5, y: 5, width: 90, height: 8, unit: 'mm', text: '{name}', fontSize: 13, bold: true },
    { id: 'street', type: 'text', name: 'Street', x: 5, y: 14, width: 90, height: 8, unit: 'mm', text: '{street}', fontSize: 11 },
    { id: 'city', type: 'text', name: 'City', x: 5, y: 23, width: 90, height: 8, unit: 'mm', text: '{postcode} {city}', fontSize: 11 },
    { id: 'bc', type: 'barcode', name: 'Postal barcode', x: 5, y: 34, width: 80, height: 12, unit: 'mm', symbology: 'code128', data: '{postcode}', humanReadable: false },
  ])),
  t('price', 'Price tag', 'Retail price tag with EAN-13 and price', () => doc('Price tag', 60, 40, [
    { id: 'product', type: 'text', name: 'Product', x: 3, y: 3, width: 54, height: 7, unit: 'mm', text: '{product}', fontSize: 11 },
    { id: 'ean', type: 'barcode', name: 'EAN-13', x: 3, y: 12, width: 40, height: 16, unit: 'mm', symbology: 'ean13', data: '{ean}', humanReadable: true, fontSize: 7 },
    { id: 'price', type: 'text', name: 'Price', x: 3, y: 30, width: 54, height: 8, unit: 'mm', text: '{currency}{price}', fontSize: 16, bold: true, align: 'right' },
  ])),
  t('sscc-pallet', 'GS1 SSCC pallet label', 'GS1-128 SSCC plus GTIN, batch and expiry', () => doc('SSCC pallet', 150, 100, [
    { id: 'sscc', type: 'barcode', name: 'SSCC-18', x: 8, y: 10, width: 100, height: 22, unit: 'mm', symbology: 'gs1-128', data: '(00){sscc}', humanReadable: true, fontSize: 8 },
    { id: 'gtin', type: 'barcode', name: 'GTIN', x: 8, y: 40, width: 90, height: 20, unit: 'mm', symbology: 'gs1-128', data: '(01){gtin}(10){batch}(17){expiry}', humanReadable: true, fontSize: 8 },
    { id: 'text', type: 'text', name: 'Details', x: 8, y: 66, width: 130, height: 24, unit: 'mm', text: 'GTIN  {gtin}\nBatch {batch}\nExpiry {expiry_label}', fontSize: 10, lineHeight: 1.6 },
  ])),
  t('udi', 'UDI medical device label', 'GS1 DataMatrix UDI (01)(17)(10)(21)', () => doc('UDI', 60, 40, [
    { id: 'dm', type: 'barcode', name: 'UDI DataMatrix', x: 3, y: 3, width: 22, height: 22, unit: 'mm', symbology: 'gs1-datamatrix', data: '(01){gtin}(17){expiry}(10){batch}(21){serial}' },
    { id: 'text', type: 'text', name: 'UDI text', x: 27, y: 4, width: 30, height: 24, unit: 'mm', text: '(01){gtin}\n(17){expiry}\n(10){batch}\n(21){serial}', fontSize: 6.5, lineHeight: 1.5 },
  ])),
  t('ghs', 'GHS hazard label', 'Chemical hazard label with signal word and pictogram space', () => doc('GHS hazard', 100, 100, [
    { id: 'frame', type: 'shape', shape: 'rect', x: 2, y: 2, width: 96, height: 96, unit: 'mm', fill: 'none', stroke: '#000000', strokeWidth: 0.6 },
    { id: 'signal', type: 'text', name: 'Signal word', x: 5, y: 5, width: 60, height: 12, unit: 'mm', text: '{signal_word}', fontSize: 20, bold: true },
    { id: 'picto', type: 'image', name: 'Pictogram', x: 70, y: 5, width: 25, height: 25, unit: 'mm', src: '{pictogram}', fit: 'contain' },
    { id: 'hazard', type: 'text', name: 'Hazard statements', x: 5, y: 35, width: 90, height: 60, unit: 'mm', text: '{hazard_statements}', fontSize: 10, wrap: true, lineHeight: 1.4 },
  ])),
  t('asset-tag', 'Asset tag', 'QR asset tag with name and serial', () => doc('Asset tag', 50, 30, [
    { id: 'qr', type: 'barcode', name: 'QR', x: 3, y: 3, width: 20, height: 20, unit: 'mm', symbology: 'qr', data: '{asset_url}' },
    { id: 'name', type: 'text', name: 'Asset', x: 26, y: 5, width: 22, height: 6, unit: 'mm', text: '{asset}', fontSize: 9, bold: true },
    { id: 'sn', type: 'text', name: 'Serial', x: 26, y: 13, width: 22, height: 6, unit: 'mm', text: 'S/N {serial}', fontSize: 8 },
  ])),
];

// --- compact builders for the library below ------------------------------------------
type Obj = LabelObject;
const tx = (id: string, x: number, y: number, w: number, h: number, text: string, o: Partial<Extract<Obj, { type: 'text' }>> = {}): Obj =>
  ({ id, type: 'text', name: id, x, y, width: w, height: h, unit: 'mm', text, fontSize: 10, ...o }) as Obj;
const bc = (id: string, x: number, y: number, w: number, h: number, symbology: string, data: string, human = false): Obj =>
  ({ id, type: 'barcode', name: id, x, y, width: w, height: h, unit: 'mm', symbology, data, humanReadable: human, fontSize: 8 }) as Obj;
const sym = (id: string, x: number, y: number, size: number, symbol: string): Obj =>
  ({ id, type: 'symbol', name: id, x, y, width: size, height: size, unit: 'mm', symbol, strokeWidth: 0.5 }) as Obj;
const rule = (id: string, x: number, y: number, w: number): Obj =>
  ({ id, type: 'shape', shape: 'line', name: id, x, y, width: w, height: 0.4, unit: 'mm', stroke: '#000000', strokeWidth: 0.3 }) as Obj;
const frame = (w: number, h: number): Obj =>
  ({ id: 'frame', type: 'shape', shape: 'rect', name: 'Frame', x: 1.5, y: 1.5, width: w - 3, height: h - 3, unit: 'mm', fill: 'none', stroke: '#000000', strokeWidth: 0.4, radius: 1 }) as Obj;

const MORE_TEMPLATES: TemplateEntry[] = [
  t('shipping-4x6', 'Shipping label 4×6 in', 'Ship-to block, return address, tracking Code 128 and routing code', () => {
    const d = doc('Shipping 4x6', 101.6, 152.4, [
      tx('from', 6, 6, 90, 12, 'FROM: {from_name}\n{from_street}, {from_city}', { fontSize: 8, wrap: true }),
      rule('r1', 6, 20, 90),
      tx('to_label', 6, 23, 30, 6, 'SHIP TO', { fontSize: 8, bold: true }),
      tx('to', 6, 30, 90, 36, '{to_name}\n{to_street}\n{to_city} {to_zip}\n{to_country}', { fontSize: 16, bold: true, wrap: true, verticalAlign: 'top' }),
      rule('r2', 6, 70, 90),
      tx('service', 6, 73, 90, 14, '{service|upper}', { fontSize: 28, bold: true, align: 'center' }),
      bc('track', 10, 92, 82, 36, 'code128', '{tracking}', true),
      tx('weight', 6, 134, 45, 10, 'Wt: {weight} kg', { fontSize: 11 }),
      tx('order', 52, 134, 44, 10, 'Order {order}', { fontSize: 11, align: 'right' }),
    ]);
    d.defaults = { service: 'Priority', weight: '1.2' };
    return d;
  }),
  t('food', 'Food product label', 'Name, ingredients, best-before date, weight and EAN-13', () => {
    const d = doc('Food product', 80, 60, [
      tx('name', 4, 3, 72, 8, '{product}', { fontSize: 14, bold: true, shrinkToFit: true }),
      tx('ingr', 4, 12, 72, 18, 'Ingredients: {ingredients}', { fontSize: 7, wrap: true, verticalAlign: 'top' }),
      tx('bb', 4, 31, 40, 6, 'Best before: {$date[format=DD.MM.YYYY;offset=30]}', { fontSize: 8, bold: true }),
      tx('net', 4, 38, 40, 6, 'Net wt. {net} g', { fontSize: 8 }),
      bc('ean', 40, 32, 36, 24, 'ean13', '{ean}', true),
      tx('lot', 4, 46, 34, 6, 'Lot {lot}', { fontSize: 7 }),
    ]);
    d.defaults = { net: '250', ean: '590123412345' };
    return d;
  }),
  t('pharmacy', 'Pharmacy dispensing label', 'Patient, drug, directions and a GS1 DataMatrix', () => doc('Pharmacy', 70, 40, [
    tx('patient', 3, 2, 45, 5, '{patient}', { fontSize: 10, bold: true }),
    tx('drug', 3, 8, 45, 5, '{drug} {strength}', { fontSize: 9, bold: true }),
    tx('dir', 3, 14, 45, 16, '{directions}', { fontSize: 8, wrap: true, verticalAlign: 'top' }),
    tx('meta', 3, 32, 45, 5, 'Qty {qty} · Rx {rx} · {$date[format=DD/MM/YY]}', { fontSize: 6.5 }),
    bc('dm', 50, 3, 17, 17, 'gs1-datamatrix', '(01){gtin}(10){lot}(17){expiry}'),
    sym('warn', 52, 23, 12, 'warning'),
  ])),
  t('lab-sample', 'Lab sample tube', 'Small DataMatrix + id for specimen tubes', () => doc('Lab sample', 40, 20, [
    bc('dm', 2, 2, 16, 16, 'datamatrix', '{sample_id}'),
    tx('id', 20, 3, 18, 5, '{sample_id}', { fontSize: 8, bold: true }),
    tx('type', 20, 9, 18, 4, '{specimen}', { fontSize: 6.5 }),
    tx('date', 20, 14, 18, 4, '{$date[format=DD/MM/YY]}', { fontSize: 6.5 }),
  ])),
  t('badge', 'Event badge', 'Name, company and QR for check-in', () => doc('Badge', 100, 70, [
    frame(100, 70),
    tx('first', 6, 8, 60, 14, '{first_name}', { fontSize: 28, bold: true, shrinkToFit: true }),
    tx('last', 6, 24, 60, 8, '{last_name}', { fontSize: 16 }),
    tx('company', 6, 36, 60, 7, '{company}', { fontSize: 11, transform: 'upper' }),
    tx('role', 6, 50, 60, 8, '{role}', { fontSize: 12, bold: true, visible: '{role}' }),
    bc('qr', 70, 10, 24, 24, 'qr', '{badge_id}'),
  ])),
  t('inventory-bin', 'Inventory bin / shelf', 'Large location code with Code 39', () => doc('Bin label', 100, 40, [
    tx('loc', 4, 3, 92, 18, '{location}', { fontSize: 40, bold: true, align: 'center', shrinkToFit: true }),
    bc('bc', 12, 22, 76, 15, 'code39', '{location}'),
  ])),
  t('rating-plate', 'Electrical rating plate', 'Specs table with CE-style, WEEE and warning symbols', () => doc('Rating plate', 90, 45, [
    frame(90, 45),
    tx('model', 5, 3, 55, 7, '{model}', { fontSize: 13, bold: true }),
    { id: 'spec', type: 'table', name: 'Specs', x: 5, y: 12, width: 58, height: 24, unit: 'mm', columns: 2, rows: 4, fontSize: 7, border: '#000000', borderWidth: 0.15, cells: [['Voltage', '{voltage}'], ['Power', '{power}'], ['Serial', '{serial}'], ['Made in', '{origin}']] } as Obj,
    sym('weee', 68, 4, 14, 'weee'),
    sym('warn', 68, 22, 14, 'warning'),
  ])),
  t('cold-chain', 'Cold-chain / fragile', 'Handling symbols and storage temperature', () => doc('Cold chain', 100, 60, [
    frame(100, 60),
    sym('cold', 6, 6, 22, 'snowflake'),
    sym('fragile', 34, 6, 22, 'fragile'),
    sym('up', 62, 6, 22, 'this-way-up'),
    tx('temp', 6, 32, 88, 12, 'Store at {temp}', { fontSize: 20, bold: true, align: 'center' }),
    tx('lot', 6, 46, 88, 8, 'Lot {lot} · {$date[format=YYYY-MM-DD]}', { fontSize: 10, align: 'center' }),
  ])),
  t('ghs-symbols', 'Hazard label with symbols', 'Signal word, hazard statements and symbols', () => doc('Hazard', 100, 70, [
    frame(100, 70),
    tx('signal', 6, 4, 60, 12, '{signal_word|upper}', { fontSize: 22, bold: true }),
    sym('fire', 70, 5, 12, 'fire'),
    sym('corrosive', 84, 5, 12, 'corrosive'),
    tx('prod', 6, 18, 88, 8, '{product}', { fontSize: 13, bold: true }),
    tx('haz', 6, 28, 88, 36, '{hazard_statements}', { fontSize: 8.5, wrap: true, verticalAlign: 'top' }),
  ])),
  t('packing-list', 'Packing list (repeating table)', 'One table row per record: a database-sourced table', () => {
    const d = doc('Packing list', 100, 80, [
      tx('title', 4, 3, 92, 8, 'Packing list {order}', { fontSize: 13, bold: true }),
      { id: 'items', type: 'table', name: 'Items', x: 4, y: 13, width: 92, height: 15, unit: 'mm', columns: 3, rows: 2, header: true, headerFill: '#1f2937', repeat: 'records', maxRows: 12, fontSize: 8, border: '#000000', borderWidth: 0.15, cells: [['SKU', 'Description', 'Qty'], ['{sku}', '{description}', '{qty}']] } as Obj,
    ]);
    d.data = { kind: 'inline', records: [{ order: 'A-1001', sku: 'SKU-1', description: 'Widget', qty: '4' }, { sku: 'SKU-2', description: 'Gadget', qty: '2' }, { sku: 'SKU-3', description: 'Gizmo', qty: '9' }] };
    return d;
  }),
  t('a4-address-sheet', 'A4 address sheet (21-up)', 'Avery L7160-type sheet with address text', () => {
    const d = doc('Address sheet', 63.5, 38.1, [
      tx('a', 4, 4, 55.5, 30, '{name}\n{street}\n{zip} {city}', { fontSize: 10, wrap: true, verticalAlign: 'top' }),
    ]);
    d.page = { ...d.page, columns: 3, rows: 7, gap: { horizontal: 2.54, vertical: 0 }, margin: { top: 15.15, right: 7.22, bottom: 15.15, left: 7.21 } };
    return d;
  }),
  t('hang-tag', 'Apparel hang tag', 'Style, size/colour, price and EAN', () => doc('Hang tag', 40, 80, [
    tx('brand', 3, 4, 34, 7, '{brand|upper}', { fontSize: 12, bold: true, align: 'center' }),
    tx('style', 3, 14, 34, 5, '{style}', { fontSize: 9, align: 'center' }),
    tx('sc', 3, 22, 34, 5, '{size} / {colour}', { fontSize: 9, align: 'center' }),
    tx('price', 3, 30, 34, 10, '{currency}{price}', { fontSize: 20, bold: true, align: 'center' }),
    bc('ean', 5, 44, 30, 28, 'ean13', '{ean}', true),
  ])),
  t('wine', 'Bottle back label', 'Producer, vintage, alcohol statement and recycle symbols', () => doc('Bottle', 80, 90, [
    tx('name', 5, 5, 70, 10, '{name}', { fontSize: 16, bold: true, align: 'center' }),
    tx('vint', 5, 17, 70, 6, '{vintage} · {region}', { fontSize: 10, align: 'center' }),
    tx('desc', 5, 26, 70, 30, '{description}', { fontSize: 8, wrap: true, verticalAlign: 'top' }),
    tx('abv', 5, 60, 34, 6, '{abv}% vol · {volume} ml', { fontSize: 8 }),
    sym('rec', 52, 58, 9, 'recycle'),
    sym('preg', 63, 58, 9, 'prohibited'),
    bc('ean', 22, 68, 36, 18, 'ean13', '{ean}', true),
  ])),
  t('asset-barcode', 'Asset tag (Code 128 + QR)', 'Property label with owner and both code types', () => doc('Asset', 60, 30, [
    frame(60, 30),
    tx('owner', 4, 3, 36, 5, '{owner|upper}', { fontSize: 8, bold: true }),
    bc('c128', 4, 10, 36, 14, 'code128', '{asset_id}', true),
    bc('qr', 43, 4, 14, 14, 'qr', '{asset_url}'),
    tx('tag', 43, 20, 14, 5, '{asset_id}', { fontSize: 5, align: 'center' }),
  ])),
];
TEMPLATE_LIBRARY.push(...MORE_TEMPLATES);

/** Templates supplied at run time (e.g. JSON files in the server's templates folder). */
export function userTemplate(id: string, document: LabelDocument): TemplateEntry {
  return { id, name: document.name, description: 'Custom template', build: () => structuredClone(document) };
}

/** Pick the first template whose `when` condition holds for the record. */
export function selectTemplate(
  templates: TemplateDef[] | undefined,
  record: Record<string, unknown>,
  ctx: InterpolateContext = {},
  side?: string,
): TemplateDef | undefined {
  if (!templates?.length) return undefined;
  for (const tpl of templates) {
    if (side && tpl.objects.length && tpl.objects.every((o) => o.side && o.side !== side)) continue;
    if (!tpl.when || tpl.when.trim() === '') return tpl;
    if (evaluateConditionSafe(tpl.when, { ...ctx, record })) return tpl;
  }
  return undefined;
}

export function mergeTemplateObjects(doc: LabelDocument, tpl: TemplateDef | undefined): LabelObject[] {
  if (!tpl) return doc.objects;
  return [...doc.objects, ...tpl.objects.map((o) => ({ ...o, layer: o.layer ?? `template:${tpl.id}` }))];
}

/** Apply an object's `rules`: later matching rules override earlier ones. */
export function applyRules(o: LabelObject, ctx: InterpolateContext): LabelObject {
  if (!o.rules?.length) return o;
  let out = o;
  for (const rule of o.rules) {
    if (evaluateConditionSafe(rule.when, ctx)) out = { ...out, ...(rule.set as Partial<LabelObject>) } as LabelObject;
  }
  return out;
}

/** Id suffix of the caption text object a 2D barcode's human-readable text expands into. */
export const CAPTION_SUFFIX = '~hr';

/**
 * A 2D code with `humanReadable` draws its data as a caption under the symbol. No 2D
 * printer command has a caption, so the object is expanded here — once, for the canvas,
 * the exporters and every printer language alike — into the symbol (in the box above the
 * caption band) and a plain centred text object (which prints like any text: natively in
 * a printer font, else as a bitmap of the canvas rendering). Both keep the object's
 * rotation about its original centre.
 */
export function expandBarcodeCaption(o: LabelObject): LabelObject[] {
  const fam = o.type === 'barcode' ? resolveSymbology(o.symbology).family : undefined;
  if (o.type !== 'barcode' || !o.humanReadable || (fam !== '2d' && fam !== 'stacked')) return [o];
  const perUnit = toMm(1, o.unit) || 1;
  const sizePt = o.fontSize ?? 8;
  // Band: one line at the caption size plus a small gap above it (mm -> object units).
  const bandMm = (sizePt * 25.4) / 72 * 1.25 + 0.6;
  const band = Math.min(bandMm / perUnit, o.height * 0.5);
  const symH = o.height - band;
  if (!(symH > 0) || !(band > 0)) return [o];
  const th = ((o.rotation ?? 0) * Math.PI) / 180;
  const cos = Math.cos(th), sin = Math.sin(th);
  const cx = o.x + o.width / 2, cy = o.y + o.height / 2;
  // Local (unrotated) centre offsets, rotated clockwise like the canvas transform.
  const at = (dy: number, w: number, h: number) => ({ x: cx - dy * sin - w / 2, y: cy + dy * cos - h / 2 });
  const sym = { ...o, humanReadable: false, ...at(-band / 2, o.width, symH), height: symH } as LabelObject;
  const cap = {
    id: `${o.id}${CAPTION_SUFFIX}`, type: 'text', name: `${o.name ?? 'Barcode'} (text)`,
    ...at((o.height - band) / 2, o.width, band), width: o.width, height: band, unit: o.unit,
    rotation: o.rotation, visible: o.visible, side: o.side, layer: o.layer, hideIfEmpty: o.hideIfEmpty,
    invert: o.invert, conditions: o.conditions,
    text: o.data, fontFamily: o.fontFamily ?? 'Arial', fontSize: sizePt, color: o.color,
    align: 'center', verticalAlign: 'bottom', shrinkToFit: true, minFontSize: 3,
  } as LabelObject;
  return [sym, cap];
}

/** Objects to draw for one record: base objects + selected template, rules applied, filtered by side. */
export function effectiveObjects(doc: LabelDocument, ctx: InterpolateContext, side?: Side): LabelObject[] {
  const tpl = selectTemplate(doc.templates, ctx.record ?? {}, ctx, side);
  const objects = mergeTemplateObjects(doc, tpl).map((o) => applyRules(o, ctx)).flatMap(expandBarcodeCaption);
  // An explicit side always filters, even on a page not flagged two-sided: objects
  // assigned to the other side must never leak into this side's render.
  if (!side) return objects;
  return objects.filter((o) => !o.side || o.side === side);
}

/** Interpolation context shared by every renderer. */
export function contextFor(doc: LabelDocument, options: RenderOptions = {}): InterpolateContext {
  return {
    record: options.record ?? doc.defaults ?? {},
    records: options.records,
    defaults: doc.defaults,
    variables: doc.variables,
    phrases: doc.phrases,
    locale: options.locale ?? doc.locale,
    index: options.index ?? 0,
    count: options.count,
    counters: options.counters,
    now: options.now,
  };
}

/** Whether an object should be drawn for the current record. */
export function isObjectVisible(o: LabelObject, ctx: InterpolateContext): boolean {
  if (o.hideIfEmpty) {
    let value: string;
    if (o.type === 'symbol') {
      value = interpolate(o.symbol ?? '', ctx);
    } else if (o.type === 'table') {
      value = interpolate((o.cells ?? []).flat().join(' '), ctx);
      if (!value.trim() && o.repeat === 'records' && ctx.records?.length) value = 'x';
    } else if (o.type === 'shape') {
      const parts = [o.fill, o.stroke].filter((v) => typeof v === 'string' && v && v !== 'none');
      value = parts.length ? interpolate(parts.join(' '), ctx) : '';
    } else {
      const source = o.type === 'text' ? o.text : o.type === 'barcode' ? o.data : o.type === 'image' ? o.src : 'x';
      value = interpolate(source ?? '', ctx);
    }
    if (!value.trim()) return false;
  }
  if (o.visible === undefined) return true;
  if (typeof o.visible === 'boolean') return o.visible;
  return evaluateConditionSafe(o.visible, ctx);
}
