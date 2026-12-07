/**
 * GS1 Application Identifier helpers. Encodes GS1-128 / GS1 DataMatrix data
 * strings with the FNC1 separator (ASCII 29) required between variable-length AIs,
 * and validates GTIN/SSCC check digits.
 */

export interface AiDef {
  ai: string;
  name: string;
  /** Fixed content length, or undefined when variable. */
  length?: number;
  max?: number;
  numeric?: boolean;
}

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
];

const AI_MAP = new Map(GS1_AIS.map((a) => [a.ai, a]));
export const FNC1 = '\x1d';

function listToAi(s: string): AiDef[] {
  const out: AiDef[] = [];
  for (let len = Math.min(4, s.length); len >= 2; len--) {
    const def = AI_MAP.get(s.slice(0, len));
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
    const def = AI_MAP.get(ai);
    const value = String(values[ai]);
    const variable = def && def.length === undefined;
    const last = i === ais.length - 1;
    return `${ai}${value}${variable && !last ? FNC1 : ''}`;
  }).join('');
}

/** Parse a GS1 data string into AI/value pairs. */
export function parseGS1(data: string): Record<string, string> {
  const out: Record<string, string> = {};
  let i = 0;
  while (i < data.length) {
    const candidates = listToAi(data.slice(i));
    if (!candidates.length) { i++; continue; }
    const def = candidates[0]!;
    const at = i + def.ai.length;
    let end: number;
    if (def.length !== undefined) end = at + def.length;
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
  const body = body13.padStart(13, '0').slice(-13);
  return body + String(gtinCheckDigit(body));
}

/** Build an 18-digit SSCC from a 17-digit body. */
export function makeSscc(body17: string): string {
  const body = body17.padStart(17, '0').slice(-17);
  return body + String(checkDigit(body));
}
