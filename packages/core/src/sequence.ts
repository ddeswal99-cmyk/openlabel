/** Serialization helpers: persistent counters and custom sequence patterns. */

export interface CounterStoreOptions {
  /** Called whenever a counter changes, so a host can persist it. */
  onChange?: (name: string, value: number) => void;
  initial?: Record<string, number>;
  /** Re-read the persisted counters (another process may have advanced them): called at the
   *  start of every reserve, inside the lock below, and merged per key in the host. */
  reload?: () => Record<string, number>;
  /** Optional cross-process lock spanning reload+reserve+persist. */
  lock?: { acquire: () => void; release: () => void };
}

export class CounterStore {
  // A Map: counter names are document-controlled, so prototype keys ("toString",
  // "__proto__") must behave like any other name, never inherited members.
  private values = new Map<string, number>();
  private onChange?: (name: string, value: number) => void;
  private reloadFn?: () => Record<string, number>;
  private lock?: { acquire: () => void; release: () => void };

  constructor(options: CounterStoreOptions = {}) {
    for (const [k, v] of Object.entries(options.initial ?? {})) {
      if (Number.isFinite(v)) this.values.set(k, v);
    }
    this.onChange = options.onChange;
    this.reloadFn = options.reload;
    this.lock = options.lock;
  }

  /** Merge a freshly read snapshot: counters only ever move forwards across processes. */
  mergeReloaded(fresh: Record<string, number>): void {
    for (const [k, v] of Object.entries(fresh)) {
      if (!Number.isFinite(v)) continue;
      const cur = this.values.get(k);
      if (cur === undefined || v > cur) this.values.set(k, v);
    }
  }

  get(name: string): number | undefined {
    return this.values.get(name);
  }

  set(name: string, value: number): void {
    if (!Number.isFinite(value)) throw new Error(`Counter "${name}" must be a finite number`);
    this.values.set(name, value);
    this.onChange?.(name, value);
  }

  /** Reserve `count` values for a key, returning the starting value. */
  reserve(key: string, start: number, step: number, count: number): number {
    if (!Number.isFinite(start)) throw new Error(`Counter "${key}" start must be a finite number`);
    if (!Number.isFinite(step)) throw new Error(`Counter "${key}" step must be a finite number`);
    if (!Number.isInteger(count) || count < 0) throw new Error(`Counter "${key}" count must be a whole number from 0`);
    this.lock?.acquire();
    try {
      if (this.reloadFn) this.mergeReloaded(this.reloadFn());
      const current = this.values.get(key) ?? start;
      const next = current + step * count;
      if (!Number.isFinite(next)) throw new Error(`Counter "${key}" would overflow`);
      this.set(key, next);
      return current;
    } finally { this.lock?.release(); }
  }

  snapshot(): Record<string, number> {
    return Object.fromEntries(this.values);
  }
}

/** Generate a sequence value in a given base with optional pattern. */
export function sequenceValue(n: number, opts: { base?: number; pad?: number; padchar?: string; prefix?: string; suffix?: string } = {}): string {
  const base = opts.base ?? 10;
  if (!Number.isInteger(base) || base < 2 || base > 36) throw new Error(`Sequence base must be a whole number from 2 to 36 (got ${opts.base})`);
  if (!Number.isFinite(n)) throw new Error('Sequence value must be a finite number');
  const raw = base === 10 ? String(n) : n.toString(base).toUpperCase();
  const padded = opts.pad ? raw.padStart(opts.pad, opts.padchar ?? '0') : raw;
  return `${opts.prefix ?? ''}${padded}${opts.suffix ?? ''}`;
}

/** Expand a pattern like `SN-@@@-####` per record index. `@` = base36, `#` = digits. */
export function patternSequence(pattern: string, n: number): string {
  return pattern.replace(/[#@]+/g, (run) => sequenceValue(n, { base: run[0] === '@' ? 36 : 10, pad: run.length }));
}
