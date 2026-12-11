/** Tiny, safe template evaluator for label fields. No eval(), no code execution. */

export interface InterpolateContext {
  record?: Record<string, unknown>;
  /** Whole batch, for repeating tables. */
  records?: Record<string, unknown>[];
  defaults?: Record<string, unknown>;
  variables?: Record<string, string>;
  phrases?: Record<string, Record<string, string>>;
  locale?: string;
  index?: number;
  count?: number;
  now?: Date;
  /** Persistent sequence counters, keyed by name. */
  counters?: Record<string, number>;
}

/** User-authored token arguments are untrusted: bound them so a typo cannot throw or allocate a huge string. */
const MAX_PAD = 1024;
const clampInt = (value: unknown, min: number, max: number, fallback: number): number => {
  const n = Number(value);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.trunc(n))) : fallback;
};

const hasOwn = (o: unknown, k: string): boolean => !!o && typeof o === 'object' && Object.prototype.hasOwnProperty.call(o, k);
const ownValue = (o: unknown, k: string): unknown => (hasOwn(o, k) ? (o as Record<string, unknown>)[k] : undefined);

function toStringValue(v: unknown): string {
  if (v === null || v === undefined) return '';
  if (v instanceof Date) return v.toISOString();
  // SQL BLOBs arrive as Uint8Array: decode as UTF-8 text rather than JSON-stringifying
  // the byte-index object ('{"0":104,"1":105}') onto the label.
  if (v instanceof Uint8Array) return new TextDecoder().decode(v);
  if (typeof v === 'object') {
    try { return JSON.stringify(v) ?? ''; } catch { return ''; }
  }
  return String(v);
}

function parseArgs(raw: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of raw.split(';')) {
    const i = part.indexOf('=');
    if (i < 0) {
      if (part.trim()) out._ = part.trim();
    } else {
      out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
    }
  }
  return out;
}

function pad(value: string, len: number, char = '0', dir = 'left'): string {
  const width = clampInt(len, 0, MAX_PAD, 0);
  const cps = [...value];
  if (cps.length >= width) return value;
  const fillChar = [...String(char || '0')][0] ?? '0';
  const fill = fillChar.repeat(width - cps.length);
  if (dir === 'right') return value + fill;
  // Zero-padding a negative number keeps the sign first: -5 pad 3 -> -05, not 0-5.
  if (fillChar === '0' && value.startsWith('-')) return `-${fill}${value.slice(1)}`;
  return fill + value;
}
const cpSlice = (value: string, a: number, b?: number): string => [...value].slice(a, b).join('');

const DATE_TOKENS = ['YYYY', 'yyyy', 'MMMM', 'dddd', 'SSS', 'MMM', 'ddd', 'yy', 'dd', 'YY', 'MM', 'DD', 'HH', 'hh', 'mm', 'ss', 'M', 'D', 'd', 'A'];

export function formatDate(date: Date, format: string): string {
  if (Number.isNaN(date.getTime())) return '';
  const p2 = (n: number) => String(n).padStart(2, '0');
  const p3 = (n: number) => String(n).padStart(3, '0');
  const map: Record<string, string> = {
    YYYY: String(date.getFullYear()),
    yyyy: String(date.getFullYear()),
    yy: p2(date.getFullYear() % 100),
    dd: p2(date.getDate()),
    d: String(date.getDate()),
    YY: p2(date.getFullYear() % 100),
    MMMM: date.toLocaleString('en', { month: 'long' }),
    MMM: date.toLocaleString('en', { month: 'short' }),
    MM: p2(date.getMonth() + 1),
    M: String(date.getMonth() + 1),
    DD: p2(date.getDate()),
    D: String(date.getDate()),
    dddd: date.toLocaleString('en', { weekday: 'long' }),
    ddd: date.toLocaleString('en', { weekday: 'short' }),
    HH: p2(date.getHours()),
    hh: p2(date.getHours() % 12 || 12),
    mm: p2(date.getMinutes()),
    ss: p2(date.getSeconds()),
    SSS: p3(date.getMilliseconds()),
    A: date.getHours() < 12 ? 'AM' : 'PM',
  };
  // `[literal]` escapes text. A run of letters is only treated as tokens when it can be
  // fully decomposed into them, so ordinary words ("Date", "March") are left untouched.
  return format.replace(/\[([^\]]*)\]|[A-Za-z]+/g, (run, lit: string | undefined) => {
    if (lit !== undefined) return lit;
    const parts: string[] = [];
    for (let i = 0; i < run.length;) {
      const token = DATE_TOKENS.find((t) => run.startsWith(t, i));
      if (!token) return run; // not fully decomposable: literal text
      parts.push(map[token]!);
      i += token.length;
    }
    return parts.join('');
  });
}

function toBase(n: number, base: number): string {
  const b = clampInt(base, 2, 36, 10);
  if (b === 10) return String(n);
  return n.toString(b).toUpperCase();
}

export function titleCase(s: string): string {
  return s.replace(/[\p{L}\p{N}][^\s]*/gu, (w) => {
    const cps = [...w];
    return `${(cps[0] ?? '').toUpperCase()}${cps.slice(1).join('').toLowerCase()}`;
  });
}

function evalToken(token: string, ctx: InterpolateContext): string {
  const t = token.trim();

  // --- functions -------------------------------------------------------------
  if (t.startsWith('$date[') && t.endsWith(']')) {
    const a = parseArgs(t.slice(6, -1));
    const d = new Date((ctx.now ?? new Date()).getTime());
    const offset = clampInt(Number(a.offset ?? 0), -1_000_000, 1_000_000, 0);
    if (offset) d.setDate(d.getDate() + offset);
    const months = clampInt(Number(a.months ?? 0), -100_000, 100_000, 0);
    if (months) d.setMonth(d.getMonth() + months);
    return formatDate(d, a.format ?? 'YYYY-MM-DD');
  }
  if (t.startsWith('$time[') && t.endsWith(']')) {
    const a = parseArgs(t.slice(6, -1));
    return formatDate(ctx.now ?? new Date(), a.format ?? 'HH:mm:ss');
  }
  if (t.startsWith('$serial[') && t.endsWith(']')) {
    const a = parseArgs(t.slice(8, -1));
    const index = ctx.index ?? 0;
    const counterValue = a.key !== undefined ? ownValue(ctx.counters, a.key) : undefined;
    const numOr = (v: string | undefined, fb: number): number => { const n = Number(v ?? fb); return Number.isFinite(n) ? Math.trunc(n) : fb; };
    const counterNum = counterValue !== undefined ? Number(counterValue) : NaN;
    const start = Number.isFinite(counterNum) ? Math.trunc(counterNum) : numOr(a.start, 1);
    const step = numOr(a.step, 1);
    const base = Number(a.base ?? 10);
    const n = Math.max(-Number.MAX_SAFE_INTEGER, Math.min(Number.MAX_SAFE_INTEGER, Math.trunc(start + index * step)));
    let value = pad(toBase(n, base), Number(a.pad ?? 0), a.padchar ?? '0');
    value = `${a.prefix ?? ''}${value}${a.suffix ?? ''}`;
    return value;
  }
  if (t.startsWith('$seq[') && t.endsWith(']')) {
    const a = t.slice(5, -1);
    return evalToken(`$serial[${a}]`, ctx);
  }
  if (t.startsWith('$var:') || t.startsWith('$var[')) {
    const name = t.startsWith('$var:') ? t.slice(5) : parseArgs(t.slice(5, -1))._;
    return name ? String(ownValue(ctx.variables, name) ?? '') : '';
  }
  if (t.startsWith('$t:') || t.startsWith('$t[')) {
    const key = t.startsWith('$t:') ? t.slice(3) : parseArgs(t.slice(3, -1))._;
    if (!key) return '';
    const entry = ownValue(ctx.phrases, key) as Record<string, string> | undefined;
    if (!entry) return key;
    const loc = ctx.locale ?? 'en';
    const text = entry[loc] ?? entry[loc.split(/[-_]/)[0]!] ?? entry.en ?? entry[Object.keys(entry)[0]!] ?? key;
    // Phrases may contain field tokens but not other phrase lookups (prevents recursion).
    return interpolate(text, { ...ctx, phrases: undefined });
  }
  if (t === '$index') return String(ctx.index ?? 0);
  if (t === '$record') return String((ctx.index ?? 0) + 1);
  if (t === '$count') return String(ctx.count ?? 1);
  if (t === '$guid' || t === '$uuid') return newIdValue();
  if (t === '$now') return formatDate(ctx.now ?? new Date(), 'YYYY-MM-DD HH:mm:ss');

  // --- fields & modifiers ----------------------------------------------------
  const parts = t.split('|').map((p) => p.trim());
  const name = parts[0]!;
  const source = hasOwn(ctx.record, name)
    ? ctx.record![name]
    : (ownValue(ctx.defaults, name) ?? ownValue(ctx.variables, name));
  let value = toStringValue(source);

  for (const mod of parts.slice(1)) {
    const ci = mod.indexOf(':');
    const fn = ci < 0 ? mod : mod.slice(0, ci);
    const arg = ci < 0 ? '' : mod.slice(ci + 1);
    switch (fn) {
      case 'upper': value = value.toUpperCase(); break;
      case 'lower': value = value.toLowerCase(); break;
      case 'trim': value = value.trim(); break;
      case 'reverse': value = [...value].reverse().join(''); break;
      case 'title': value = titleCase(value); break;
      case 'pad': {
        const [len, ch, dir] = arg.split(',');
        value = pad(value, Number(len), ch ?? '0', dir === 'right' ? 'right' : 'left');
        break;
      }
      case 'slice': {
        const [aS, bS] = arg.split(',');
        value = cpSlice(value, Number(aS), bS === undefined || bS.trim() === '' ? undefined : Number(bS));
        break;
      }
      case 'left': { const n = Number(arg); value = n > 0 ? cpSlice(value, 0, n) : ''; break; }
      case 'right': { const n = Number(arg); value = n > 0 ? cpSlice(value, -n) : ''; break; }
      case 'mid': {
        const [a, l] = arg.split(',').map(Number);
        value = cpSlice(value, a, Number.isFinite(l) ? a + l : undefined);
        break;
      }
      case 'default': if (!value) value = arg; break;
      case 'replace': {
        const [from, to] = arg.split(',');
        value = value.split(from ?? '').join(to ?? '');
        break;
      }
      case 'format': {
        const n = Number(value);
        if (!Number.isNaN(n)) value = n.toFixed(clampInt(arg || 2, 0, 20, 2));
        break;
      }
      case 'json': { try { value = JSON.stringify(source) ?? ''; } catch { value = ''; } break; }
      default: break;
    }
  }
  return value;
}

function newIdValue(): string {
  const g = globalThis as { crypto?: { randomUUID?: () => string } };
  return g.crypto?.randomUUID?.() ?? `id-${Math.random().toString(36).slice(2)}`;
}

const TOKEN_OR_ESCAPE = /\{\{|\}\}|\{([^{}]+)\}/g;

/** `{{` and `}}` are literal braces (so resolved documents can be re-rendered safely). */
export function interpolate(template: string, ctx: InterpolateContext = {}): string {
  return template.replace(TOKEN_OR_ESCAPE, (m, token?: string) => {
    if (m === '{{') return '{';
    if (m === '}}') return '}';
    return evalToken(token!, ctx);
  });
}

export function interpolateDeep<T>(value: T, ctx: InterpolateContext = {}, seen: Set<object> = new Set()): T {
  if (typeof value === 'string') return interpolate(value, ctx) as T;
  if (Array.isArray(value)) {
    if (seen.has(value)) return value; // cyclic/programmatic values pass through untouched
    seen.add(value);
    const out = value.map((v) => interpolateDeep(v, ctx, seen));
    seen.delete(value);
    return out as T;
  }
  if (value && typeof value === 'object') {
    // Non-plain objects (Date, Uint8Array, class instances) are not record-shaped: pass through.
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) return value;
    if (seen.has(value)) return value;
    seen.add(value);
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      const resolved = interpolateDeep(v, ctx, seen);
      if (k === '__proto__') Object.defineProperty(out, k, { value: resolved, enumerable: true, writable: true, configurable: true });
      else out[k] = resolved;
    }
    seen.delete(value);
    return out as T;
  }
  return value;
}
