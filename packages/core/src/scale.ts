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
  const m = new RegExp(`([+-]?\\s*\\d+(?:[.,]\\d+)?)\\s*${UNITS}\\b`, 'i').exec(raw);
  if (!m) return undefined;
  const value = Number(m[1]!.replace(/\s+/g, '').replace(',', '.'));
  if (!Number.isFinite(value)) return undefined;
  const unstable = /^(US|S\s*D|\?)|\bUS\b|\bMOTION\b/i.test(raw) || /\?/.test(raw);
  return { value, unit: m[2]!.toLowerCase().replace('lbs', 'lb'), stable: !unstable, raw };
}

/** Pick the last stable reading from a chunk of serial output. */
export function lastStableReading(text: string): ScaleReading | undefined {
  const readings = text.split(/\r?\n|\r/).map(parseScaleReading).filter((r): r is ScaleReading => !!r);
  return [...readings].reverse().find((r) => r.stable) ?? readings.at(-1);
}
