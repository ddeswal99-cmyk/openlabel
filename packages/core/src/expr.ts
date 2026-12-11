/**
 * Safe condition language for `visible`, template `when` and data `filter`.
 * No eval(). Grammar:
 *   or      := and ('||' and)*
 *   and     := not ('&&' not)*
 *   not     := '!' not | cmp
 *   cmp     := value (('=='|'!='|'>='|'<='|'>'|'<'|'contains'|'startsWith'|'endsWith') value)?
 *   value   := '{token}' | "str" | 'str' | number | word… | '(' or ')'   (adjacent words join: Demo product)
 * `{token}` is resolved through interpolate(); its result is always a literal and is
 * never re-parsed, so record data cannot inject operators.
 */
import { interpolate, type InterpolateContext } from './interpolate.js';

type Tok = { t: 'v'; v: string; bare?: boolean } | { t: 'op'; v: string };

const OPS = ['==', '!=', '>=', '<=', '&&', '||', '>', '<', '!', '(', ')', '='];
const WORD_OPS = new Map<string, string>([
  ['contains', 'contains'], ['startswith', 'startsWith'], ['endswith', 'endsWith'],
  ['in', 'in'], ['and', '&&'], ['or', '||'], ['not', '!'],
]);
/** Bare words in operator position that look like operators but are not implemented: refuse
 *  them instead of silently merging them into a truthy literal value. */
const SUSPECT_OPS = new Set(['is', 'eq', 'ne', 'gt', 'lt', 'ge', 'le', 'equals', 'equal', 'notcontains', 'not-contains', 'like', 'matches', 'between']);
const UNSUPPORTED_SYMBOL_OPS = new Set(['+', '*', '/', '%']);

function tokenize(src: string, ctx: InterpolateContext): Tok[] {
  const out: Tok[] = [];
  let i = 0;
  while (i < src.length) {
    const c = src[i]!;
    if (/\s/.test(c)) { i++; continue; }
    if (c === '{') {
      const end = src.indexOf('}', i);
      if (end < 0) throw new Error(`Unclosed { in expression: ${src}`);
      out.push({ t: 'v', v: interpolate(src.slice(i, end + 1), ctx) });
      i = end + 1;
      continue;
    }
    if (c === '\'' || c === '\"') {
      const end = src.indexOf(c, i + 1);
      if (end < 0) throw new Error(`Unclosed quote in expression: ${src}`);
      out.push({ t: 'v', v: src.slice(i + 1, end) });
      i = end + 1;
      continue;
    }
    const op = OPS.find((o) => src.startsWith(o, i));
    if (op) { out.push({ t: 'op', v: op === '=' ? '==' : op }); i += op.length; continue; }
    let j = i;
    while (j < src.length && !/[\s{}'"()=!<>&|]/.test(src[j]!)) j++;
    // A character that starts nothing (a lone '&', '|' or '}') would otherwise never be consumed.
    if (j === i) throw new Error(`Unexpected '${c}' in expression: ${src}`);
    const word = src.slice(i, j);
    const canonical = WORD_OPS.get(word.toLowerCase());
    if (canonical !== undefined) {
      out.push({ t: 'op', v: canonical });
    } else out.push({ t: 'v', v: word, bare: true });
    i = j;
  }
  // Unquoted multi-word values ("Demo product", "{first} {last}") are one value: join neighbours.
  const merged: Tok[] = [];
  for (const tok of out) {
    const prev = merged[merged.length - 1];
    if (tok.t === 'v' && prev?.t === 'v') {
      if (tok.bare && (SUSPECT_OPS.has(tok.v.toLowerCase()) || UNSUPPORTED_SYMBOL_OPS.has(tok.v))) throw new Error(`Unknown operator '${tok.v}' in expression: ${src}`);
      prev.v = `${prev.v} ${tok.v}`;
    } else merged.push({ ...tok });
  }
  return merged;
}

export function truthy(v: string): boolean {
  const s = v.trim().toLowerCase();
  if (/^-?\d+(\.\d+)?$/.test(s)) return Number(s) !== 0;
  return s !== '' && s !== 'false' && s !== 'no';
}

function compare(a: string, op: string, b: string): boolean {
  const na = Number(a), nb = Number(b);
  const numeric = a.trim() !== '' && b.trim() !== '' && !Number.isNaN(na) && !Number.isNaN(nb);
  switch (op) {
    case '==': return numeric ? na === nb : a === b;
    case '!=': return numeric ? na !== nb : a !== b;
    case '>': return numeric ? na > nb : a > b;
    case '<': return numeric ? na < nb : a < b;
    case '>=': return numeric ? na >= nb : a >= b;
    case '<=': return numeric ? na <= nb : a <= b;
    case 'contains': return a.includes(b);
    case 'startsWith': return a.startsWith(b);
    case 'endsWith': return a.endsWith(b);
    case 'in': {
      const parts = b.split(',').map((x) => x.trim());
      return parts.length > 1 ? parts.some((x) => (numeric && !Number.isNaN(Number(x)) ? Number(x) === na : x === a)) : b.includes(a);
    }
    default: return false;
  }
}

/** Evaluate a condition. Plain text without operators is tested for truthiness. */
export function evaluateCondition(expr: string, ctx: InterpolateContext = {}): boolean {
  const toks = tokenize(expr, ctx);
  if (!toks.length) return false;
  if (toks.every((t) => t.t === 'v')) return truthy(toks.map((t) => t.v).join(' '));
  let p = 0;
  let depth = 0;
  const peek = () => toks[p];
  const isOp = (v: string) => { const t = peek(); return t?.t === 'op' && t.v === v; };

  const value = (): string | boolean => {
    const t = toks[p++];
    if (!t) throw new Error(`Unexpected end of expression: ${expr}`);
    if (t.t === 'op' && t.v === '(') {
      if (++depth > 200) throw new Error(`Expression is nested too deeply: ${expr.slice(0, 60)}…`);
      try {
        const r = or();
        if (!isOp(')')) throw new Error(`Missing ) in expression: ${expr}`);
        p++;
        return r;
      } finally { depth--; }
    }
    if (t.t === 'op') throw new Error(`Unexpected '${t.v}' in expression: ${expr}`);
    return t.v;
  };
  const cmp = (): boolean => {
    const a = value();
    const t = peek();
    if (t?.t === 'op' && ['==', '!=', '>', '<', '>=', '<=', 'contains', 'startsWith', 'endsWith', 'in'].includes(t.v)) {
      p++;
      const b = value();
      return compare(String(a), t.v, String(b));
    }
    return typeof a === 'boolean' ? a : truthy(a);
  };
  const not = (): boolean => {
    if (isOp('!')) {
      p++;
      if (++depth > 200) throw new Error(`Expression is nested too deeply: ${expr.slice(0, 60)}…`);
      try { return !not(); } finally { depth--; }
    }
    return cmp();
  };
  const and = (): boolean => { let r = not(); while (isOp('&&')) { p++; const n = not(); r = r && n; } return r; };
  const or = (): boolean => { let r = and(); while (isOp('||')) { p++; const n = and(); r = r || n; } return r; };

  const result = or();
  if (p < toks.length) throw new Error(`Unexpected trailing input in expression: ${expr}`);
  return result;
}

/**
 * Like `evaluateCondition`, but a malformed expression returns `fallback` instead of throwing.
 * Used for per-object conditions (`visible`), where one typo must not break the whole label;
 * the problem is still reported by `lintDocument`/`/api/validate`.
 */
export function evaluateConditionSafe(expr: string, ctx: InterpolateContext = {}, fallback = false): boolean {
  try { return evaluateCondition(expr, ctx); } catch { return fallback; }
}

/** Validate an expression's syntax; returns an error message or null. */
export function conditionError(expr: string, ctx: InterpolateContext = {}): string | null {
  try { evaluateCondition(expr, ctx); return null; }
  catch (e) { return e instanceof Error ? e.message : String(e); }
}
