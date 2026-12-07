/** Serialization helpers: persistent counters and custom sequence patterns. */

export interface CounterStoreOptions {
  /** Called whenever a counter changes, so a host can persist it. */
  onChange?: (name: string, value: number) => void;
  initial?: Record<string, number>;
}

export class CounterStore {
  private values: Record<string, number>;
  private onChange?: (name: string, value: number) => void;

  constructor(options: CounterStoreOptions = {}) {
    this.values = { ...(options.initial ?? {}) };
    this.onChange = options.onChange;
  }

  get(name: string): number | undefined {
    return this.values[name];
  }

  set(name: string, value: number): void {
    this.values[name] = value;
    this.onChange?.(name, value);
  }

  /** Reserve `steps` values for a key, returning the starting value. */
  reserve(key: string, start: number, step: number, count: number): number {
    const current = this.values[key] ?? start;
    this.set(key, current + step * count);
    return current;
  }

  snapshot(): Record<string, number> {
    return { ...this.values };
  }
}

/** Generate a sequence value in a given base with optional pattern. */
export function sequenceValue(n: number, opts: { base?: number; pad?: number; padchar?: string; prefix?: string; suffix?: string } = {}): string {
  const base = opts.base ?? 10;
  const raw = base === 10 ? String(n) : n.toString(base).toUpperCase();
  const padded = opts.pad ? raw.padStart(opts.pad, opts.padchar ?? '0') : raw;
  return `${opts.prefix ?? ''}${padded}${opts.suffix ?? ''}`;
}

/** Expand a pattern like `SN-@@@-####` per record index. `@` = base36, `#` = digits. */
export function patternSequence(pattern: string, n: number): string {
  return pattern.replace(/[#@]+/g, (run) => sequenceValue(n, { base: run[0] === '@' ? 36 : 10, pad: run.length }));
}
