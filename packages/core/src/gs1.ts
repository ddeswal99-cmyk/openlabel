/**
 * GS1 Application Identifier helpers. Encodes GS1-128 / GS1 DataMatrix data
 * strings with the FNC1 separator (ASCII 29) required between variable-length AIs,
 * and validates GTIN/SSCC check digits.
 */
import { onRegistryReset, registryChanged, setGs1OwnerLookup, type Disposable } from './registry.js';

export interface AiDef {
  ai: string;
  name: string;
  /** Fixed content length, or undefined when variable. */
  length?: number;
  max?: number;
  numeric?: boolean;
}

/** Trade/logistic measures 310n–369n: six digits, n is the decimal position. */
const MEASURE_NAMES: Record<string, string> = {
  '310': 'Net weight (kg)', '311': 'Length (m)', '312': 'Width (m)', '313': 'Height (m)', '314': 'Area (m²)', '315': 'Net volume (l)', '316': 'Net volume (m³)',
  '320': 'Net weight (lb)', '321': 'Length (in)', '322': 'Length (ft)', '323': 'Length (yd)', '324': 'Width (in)', '325': 'Width (ft)', '326': 'Width (yd)', '327': 'Height (in)', '328': 'Height (ft)', '329': 'Height (yd)',
  '330': 'Gross weight (kg)', '331': 'Length (m), logistic', '332': 'Width (m), logistic', '333': 'Height (m), logistic', '334': 'Area (m²), logistic', '335': 'Gross volume (l)', '336': 'Gross volume (m³)',
  '340': 'Gross weight (lb)', '350': 'Area (in²)', '351': 'Area (ft²)', '352': 'Area (yd²)', '360': 'Net volume (qt)', '361': 'Net volume (gal)', '364': 'Net volume (in³)', '365': 'Net volume (ft³)', '366': 'Net volume (yd³)',
};
const MEASURE_AIS: AiDef[] = Object.entries(MEASURE_NAMES).flatMap(([base, name]) =>
  Array.from({ length: 10 }, (_, n) => ({ ai: `${base}${n}`, name, length: 6, numeric: true })));

export const GS1_AIS: AiDef[] = [
  { ai: '00', name: 'SSCC', length: 18, numeric: true },
  { ai: '01', name: 'GTIN', length: 14, numeric: true },
  { ai: '02', name: 'GTIN of contained trade items', length: 14, numeric: true },
  { ai: '10', name: 'Batch / lot', max: 20 },
  { ai: '11', name: 'Production date', length: 6, numeric: true },
  { ai: '17', name: 'Expiration date', length: 6, numeric: true },
  { ai: '20', name: 'Product variant', length: 2, numeric: true },
  { ai: '21', name: 'Serial number', max: 20 },
  { ai: '22', name: 'Consumer product variant', max: 20 },
  { ai: '30', name: 'Variable count', max: 8, numeric: true },
  { ai: '37', name: 'Count of contained items', max: 8, numeric: true },
  { ai: '240', name: 'Additional product id', max: 30 },
  { ai: '241', name: 'Customer part number', max: 30 },
  { ai: '242', name: 'Made-to-order variation', max: 6 },
  { ai: '250', name: 'Secondary serial number', max: 30 },
  { ai: '400', name: 'Customer purchase order number', max: 30 },
  { ai: '410', name: 'Ship to GLN', length: 13, numeric: true },
  { ai: '414', name: 'Location GLN', length: 13, numeric: true },
  { ai: '420', name: 'Ship to postal code', max: 20 },
  { ai: '710', name: 'NHRN — national drug code', max: 20 },
  { ai: '711', name: 'NHRN — CIP', max: 20 },
  { ai: '712', name: 'NHRN — CN', max: 20 },
  { ai: '713', name: 'NHRN — DRN', max: 20 },
  { ai: '90', name: 'Internal', max: 30 },
  { ai: '12', name: 'Due date', length: 6, numeric: true },
  { ai: '13', name: 'Packaging date', length: 6, numeric: true },
  { ai: '15', name: 'Best before date', length: 6, numeric: true },
  { ai: '16', name: 'Sell by date', length: 6, numeric: true },
  { ai: '91', name: 'Company internal 91', max: 90 },
  { ai: '92', name: 'Company internal 92', max: 90 },
  { ai: '93', name: 'Company internal 93', max: 90 },
  { ai: '94', name: 'Company internal 94', max: 90 },
  { ai: '95', name: 'Company internal 95', max: 90 },
  { ai: '96', name: 'Company internal 96', max: 90 },
  { ai: '97', name: 'Company internal 97', max: 90 },
  { ai: '98', name: 'Company internal 98', max: 90 },
  { ai: '99', name: 'Company internal 99', max: 90 },
  ...MEASURE_AIS,
];

const AI_MAP = new Map(GS1_AIS.map((a) => [a.ai, a]));
export const FNC1 = '\x1d';

const pluginAis = new Map<string, AiDef & { pluginId: string }>();
onRegistryReset(() => pluginAis.clear());
setGs1OwnerLookup((ai) => pluginAis.get(ai)?.pluginId);

/** A GS1 Application Identifier from the built-in table or a loaded plugin. */
export const getAi = (ai: string): AiDef | undefined => AI_MAP.get(ai) ?? pluginAis.get(ai);
/** AIs contributed by loaded plugins. */
export const listPluginAis = (): (AiDef & { pluginId: string })[] => [...pluginAis.values()].sort((a, b) => a.ai.localeCompare(b.ai));

/**
 * Register a plugin's Application Identifiers (e.g. ones newer than the built-in table). An AI
 * the built-in table or another plugin already defines is refused: two definitions of one AI
 * would parse the same data differently.
 */
export function registerGs1Ais(pluginId: string, defs: AiDef[]): Disposable {
  for (const d of defs) {
    if (!/^\d{2,4}$/.test(d.ai)) throw new Error(`"${d.ai}" is not a GS1 application identifier (2 to 4 digits)`);
    if (AI_MAP.has(d.ai)) throw new Error(`AI (${d.ai}) is already built in`);
    const owner = pluginAis.get(d.ai);
    if (owner && owner.pluginId !== pluginId) throw new Error(`AI (${d.ai}) is already defined by ${owner.pluginId}`);
    // Parsing matches the longest AI first, so a prefix-overlapping pair (e.g. plugin
    // "010" next to built-in "01") would steal data from the other AI. Refuse both ways.
    const conflicts = [...AI_MAP.keys(), ...pluginAis.keys(), ...defs.map((x) => x.ai)];
    const other = conflicts.find((ai) => ai !== d.ai && (ai.startsWith(d.ai) || d.ai.startsWith(ai)));
    if (other) throw new Error(`AI (${d.ai}) conflicts with AI (${other}): one is a prefix of the other`);
  }
  const entries = defs.map((d) => ({ ai: d.ai, name: d.name, length: d.length, max: d.max, numeric: d.numeric, pluginId }));
  for (const e of entries) pluginAis.set(e.ai, e);
  registryChanged();
  let done = false;
  return {
    dispose: () => {
      if (done) return;
      done = true;
      // Identity-scoped: disposing an older registration must not delete a newer one.
      for (const e of entries) if (pluginAis.get(e.ai) === e) pluginAis.delete(e.ai);
      registryChanged();
    },
  };
}

function listToAi(s: string): AiDef[] {
  const out: AiDef[] = [];
  for (let len = Math.min(4, s.length); len >= 2; len--) {
    const def = getAi(s.slice(0, len));
    if (def) out.push(def);
  }
  return out;
}

export function checkDigit(digits: string): number {
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    const d = Number(digits[digits.length - 1 - i]);
    sum += i % 2 === 0 ? d * 3 : d;
  }
  return (10 - (sum % 10)) % 10;
}

export function gtinCheckDigit(body13: string): number {
  let sum = 0;
  for (let i = 0; i < body13.length; i++) {
    const d = Number(body13[body13.length - 1 - i]);
    sum += i % 2 === 0 ? d * 3 : d;
  }
  return (10 - (sum % 10)) % 10;
}

export function validateGtin(gtin: string): boolean {
  const digits = gtin.replace(/\D/g, '');
  if (digits.length < 8 || digits.length > 14) return false;
  const body = digits.slice(0, -1).padStart(13, '0');
  return gtinCheckDigit(body) === Number(digits[digits.length - 1]);
}

/** Encode a `{ ai: value }` map into a GS1 data string with FNC1 separators. */
export function encodeGS1(values: Record<string, string>): string {
  // Order by AI so primary identifiers (01/00) come first, as required by GS1.
  const ais = Object.keys(values).sort((a, b) => {
    const ai = parseInt(a, 10), bi = parseInt(b, 10);
    return Number.isNaN(ai) || Number.isNaN(bi) ? a.localeCompare(b) : ai - bi;
  });
  return ais.map((ai, i) => {
    const def = getAi(ai);
    const raw: unknown = values[ai];
    if (raw === undefined || raw === null || raw === '') throw new Error(`AI (${ai}) has no value`);
    const value = String(raw);
    if (!/^\d{2,4}$/.test(ai)) throw new Error(`Invalid GS1 application identifier '${ai}'`);
    if (!value) throw new Error(`AI (${ai}) has no value`);
    if (value.includes(FNC1)) throw new Error(`AI (${ai}) must not contain the FNC1 separator`);
    if (def?.numeric && !/^\d+$/.test(value)) throw new Error(`AI (${ai}) ${def.name} must be numeric`);
    if (def?.length !== undefined && value.length !== def.length) throw new Error(`AI (${ai}) ${def.name} must be exactly ${def.length} characters`);
    if (def?.max !== undefined && value.length > def.max) throw new Error(`AI (${ai}) ${def.name} must be at most ${def.max} characters`);
    // Unknown AIs have no known fixed length: encode them as variable-length (FNC1-terminated).
    const variable = !def || def.length === undefined;
    const last = i === ais.length - 1;
    return `${ai}${value}${variable && !last ? FNC1 : ''}`;
  }).join('');
}

/** Parse a GS1 data string into AI/value pairs. */
export function parseGS1(data: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (typeof data !== 'string') return out;
  let i = 0;
  while (i < data.length) {
    if (data[i] === '(') {
      // Bracket form — the form every GS1 barcode object in the app carries:
      // "(01)09506000134352(10)LOT123". The value runs to the next "(AI)" or FNC1.
      const close = data.indexOf(')', i);
      if (close < 0) throw new Error(`GS1 data has an unbalanced "(AI)" at position ${i}: "${data.slice(i, i + 12)}"`);
      const ai = data.slice(i + 1, close);
      if (!/^\d{2,4}$/.test(ai)) throw new Error(`Invalid GS1 application identifier '${ai}' at position ${i}`);
      let end = close + 1;
      while (end < data.length && data[end] !== '(' && data[end] !== FNC1) end++;
      out[ai] = data.slice(close + 1, end);
      i = data[end] === FNC1 ? end + 1 : end;
      continue;
    }
    const candidates = listToAi(data.slice(i));
    if (!candidates.length) throw new Error(`GS1 data does not start a known application identifier at position ${i}: "${data.slice(i, i + 12)}"`);
    const def = candidates[0]!;
    const at = i + def.ai.length;
    let end: number;
    if (def.length !== undefined) {
      if (data.length - at < def.length) throw new Error(`Truncated GS1 data for AI (${def.ai}): expected ${def.length} characters`);
      end = at + def.length;
    }
    else {
      const sep = data.indexOf(FNC1, at);
      end = sep < 0 ? data.length : sep;
    }
    out[def.ai] = data.slice(at, end);
    i = data[end] === FNC1 ? end + 1 : end;
  }
  return out;
}

export function gtinBody(gtin: string): { gtin: string; check: number } {
  const digits = gtin.replace(/\D/g, '');
  const body = digits.slice(0, -1).padStart(13, '0');
  return { gtin: body, check: gtinCheckDigit(body) };
}

/** Build a full 14-digit GTIN from a 13-digit body. */
export function makeGtin(body13: string): string {
  if (!/^\d{1,13}$/.test(body13)) throw new Error('GTIN body must be 1 to 13 digits');
  const body = body13.padStart(13, '0').slice(-13);
  return body + String(gtinCheckDigit(body));
}

/** Build an 18-digit SSCC from a 17-digit body. */
export function makeSscc(body17: string): string {
  if (!/^\d{1,17}$/.test(body17)) throw new Error('SSCC body must be 1 to 17 digits');
  const body = body17.padStart(17, '0').slice(-17);
  return body + String(checkDigit(body));
}
