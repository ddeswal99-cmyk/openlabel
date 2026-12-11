/** Serialization helpers: persistent counters and custom sequence patterns. */

export interface CounterStoreOptions {
  /** Called whenever a counter changes, so a host can persist it. */
  onChange?: (name: string, value: number) => void;
  initial?: Record<string, number>;
  /** Re-read the persisted counters (another process may have advanced them): called at the
   *  start of every reserve, inside the lock below. Return undefined to keep local state
   *  (file missing/unreadable); a returned snapshot replaces local state wholesale. */
  reload?: () => Record<string, number> | undefined;
  /** Optional cross-process lock spanning reload+reserve+persist. */
  lock?: { acquire: () => void; release: () => void };
}

export class CounterStore {
  // A Map: counter names are document-controlled, so prototype keys ("toString",
  // "__proto__") must behave like any other name, never inherited members.
  private values = new Map<string, number>();
  private onChange?: (name: string, value: number) => void;
  private reloadFn?: () => Record<string, number> | undefined;
  private lock?: { acquire: () => void; release: () => void };

  constructor(options: CounterStoreOptions = {}) {
    for (const [k, v] of Object.entries(options.initial ?? {})) {
      if (Number.isFinite(v)) this.values.set(k, v);
    }
    this.onChange = options.onChange;
    this.reloadFn = options.reload;
    this.lock = options.lock;
  }

  /**
   * Replace local state with a freshly read snapshot. Callers invoke this under a
   * cross-process lock (see `lock`), so the snapshot is authoritative: external resets
   * and descending counters are honoured instead of being overridden by stale memory.
   */
  mergeReloaded(fresh: Record<string, number>): void {
    this.values.clear();
    for (const [k, v] of Object.entries(fresh)) {
      if (Number.isFinite(v)) this.values.set(k, v);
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
      if (this.reloadFn) { const fresh = this.reloadFn(); if (fresh !== undefined) this.mergeReloaded(fresh); }
      const current = this.values.get(key) ?? start;
      if (count === 0) return current; // a peek: do not create/advance the counter
      const next = current + step * count;
      if (!Number.isFinite(next) || next === current) throw new Error(`Counter "${key}" would overflow`);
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
  if (!Number.isSafeInteger(n)) throw new Error(`Sequence value must be a safe whole number (got ${n})`);
  const negative = n < 0;
  const digits = Math.abs(n).toString(base).toUpperCase();
  const width = Math.max(0, (opts.pad ?? 0) - (negative ? 1 : 0));
  const body = negative ? `-${digits.padStart(width, opts.padchar ?? '0')}` : digits.padStart(width, opts.padchar ?? '0');
  return `${opts.prefix ?? ''}${body}${opts.suffix ?? ''}`;
}

/** Expand a pattern like `SN-@@@-####` per record index. `@` = base36, `#` = digits. */
export function patternSequence(pattern: string, n: number): string {
  return pattern.replace(/[#@]+/g, (run) => sequenceValue(n, { base: run[0] === '@' ? 36 : 10, pad: run.length }));
}
