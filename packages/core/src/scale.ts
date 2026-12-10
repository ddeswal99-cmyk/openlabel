/** Parse a line from a serial weighing scale into a value, unit and stability flag. */
export interface ScaleReading { value: number; unit: string; stable: boolean; raw: string }

const UNITS = '(kg|g|mg|lb|lbs|oz|t)';

/**
 * Handles the common continuous-output formats:
 *   "ST,GS,  +001.234 kg"   (Ohaus / A&D style; ST = stable, US = unstable)
 *   "S S    12.34 g"        (Mettler SICS: "S S" stable, "S D" dynamic)
 *   "  1.234 kg" / "+0012.34g" / "W 0.500 kg" / "N 1.2 lb"
 * Returns undefined when the line contains no weight.
 */
export function parseScaleReading(line: string): ScaleReading | undefined {
  const raw = line.replace(/[\x00-\x08\x0b-\x1f]/g, '').trim();
  // A thousands-grouped number ("1,234.56", "1.234,56", "1 234,56") before a plain one.
  const m = new RegExp(`([+-]?\\s*(?:\\d{1,3}(?:[ ,.]\\d{3})+(?:[.,]\\d+)?|\\d+(?:[.,]\\d+)?))\\s*${UNITS}\\b`, 'i').exec(raw);
  if (!m) return undefined;
  let num = m[1]!.replace(/\s+/g, '');
  const lastDot = num.lastIndexOf('.'), lastComma = num.lastIndexOf(',');
  if (lastDot >= 0 && lastComma >= 0) {
    // Both present: the later one is the decimal mark, the other groups thousands.
    num = lastDot > lastComma ? num.replace(/,/g, '') : num.replace(/\./g, '').replace(',', '.');
  } else if (lastComma >= 0) {
    // One comma is a decimal mark ("1,5"); several are thousands grouping ("1,234,567").
    num = num.indexOf(',') === lastComma ? num.replace(',', '.') : num.replace(/,/g, '');
  } else if (lastDot >= 0 && num.indexOf('.') !== lastDot) {
    // Several dots can only be thousands grouping ("1.234.567" = 1234567).
    num = num.replace(/\./g, '');
  }
  const value = Number(num);
  if (!Number.isFinite(value)) return undefined;
  const unstable = /^(US|S\s*D|\?)|\bUS\b|\bMOTION\b/i.test(raw) || /\?/.test(raw);
  return { value, unit: m[2]!.toLowerCase().replace('lbs', 'lb'), stable: !unstable, raw };
}

/** Pick the last stable reading from a chunk of serial output. */
export function lastStableReading(text: string): ScaleReading | undefined {
  const readings = text.split(/\r?\n|\r/).map(parseScaleReading).filter((r): r is ScaleReading => !!r);
  return [...readings].reverse().find((r) => r.stable) ?? readings.at(-1);
}
