/**
 * Minimal, dependency-free semver for plugin compatibility checks (`engines.openlabel`,
 * `dependencies`, `doc.requires`). Supports exact versions, `=`, `>`, `>=`, `<`, `<=`,
 * caret `^`, tilde `~`, partial versions (`1`, `1.2`, `1.x`), `*`, space-separated AND and
 * `||` OR. Pre-release versions sort before their release and only satisfy a comparator set
 * that names a pre-release of the same major.minor.patch (npm semantics, simplified).
 * Hyphen ranges (`1.0.0 - 2.0.0`) are deliberately not supported: they are rejected, never
 * misread.
 */

export interface SemVer { major: number; minor: number; patch: number; prerelease: string[] }

const VERSION_RE = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-.]+)?$/;

export function parseVersion(v: string): SemVer | null {
  const m = typeof v === 'string' ? VERSION_RE.exec(v.trim()) : null;
  if (!m) return null;
  return { major: +m[1]!, minor: +m[2]!, patch: +m[3]!, prerelease: m[4] ? m[4].split('.') : [] };
}

export function isValidVersion(v: string): boolean { return parseVersion(v) !== null; }

function cmpIds(a: string, b: string): number {
  const na = /^\d+$/.test(a), nb = /^\d+$/.test(b);
  if (na && nb) return Math.sign(+a - +b);
  if (na) return -1;
  if (nb) return 1;
  return a < b ? -1 : a > b ? 1 : 0;
}

export function compareVersions(a: SemVer, b: SemVer): number {
  for (const k of ['major', 'minor', 'patch'] as const) if (a[k] !== b[k]) return Math.sign(a[k] - b[k]);
  if (!a.prerelease.length && !b.prerelease.length) return 0;
  if (!a.prerelease.length) return 1;
  if (!b.prerelease.length) return -1;
  for (let i = 0; i < Math.max(a.prerelease.length, b.prerelease.length); i++) {
    if (a.prerelease[i] === undefined) return -1;
    if (b.prerelease[i] === undefined) return 1;
    const c = cmpIds(a.prerelease[i]!, b.prerelease[i]!);
    if (c) return c;
  }
  return 0;
}

type Op = '>' | '>=' | '<' | '<=' | '=';
interface Comparator { op: Op; v: SemVer }

const PARTIAL_RE = /^(<=|>=|<|>|=|\^|~)?v?(\*|x|X|0|[1-9]\d*)(?:\.(\*|x|X|0|[1-9]\d*))?(?:\.(\*|x|X|0|[1-9]\d*))?(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;
const isWild = (s: string | undefined) => s === undefined || s === '*' || s === 'x' || s === 'X';
const ver = (major: number, minor: number, patch: number, prerelease: string[] = []): SemVer => ({ major, minor, patch, prerelease });

/** One token (`^1.2`, `>=0.3.0`, `1.x`) → comparators, or null when malformed. */
function token(t: string): Comparator[] | null {
  const m = PARTIAL_RE.exec(t);
  if (!m) return null;
  const op = m[1] ?? '';
  const pre = m[5] ? m[5].split('.') : [];
  if (isWild(m[2])) return op === '<' || op === '>' ? [{ op: '<', v: ver(0, 0, 0, ['0']) }] : [];
  const M = +m[2]!;
  const mWild = isWild(m[3]), pWild = isWild(m[4]);
  const mi = mWild ? 0 : +m[3]!, pa = pWild ? 0 : +m[4]!;
  if (pre.length && (mWild || pWild)) return null;
  const lo = ver(M, mi, pa, pre);
  // Exclusive upper bound for a partial version (`1` → <2.0.0-0, `1.2` → <1.3.0-0).
  const partialHi = mWild ? ver(M + 1, 0, 0, ['0']) : pWild ? ver(M, mi + 1, 0, ['0']) : null;
  switch (op) {
    case '^': {
      const hi = M > 0 || mWild ? ver(M + 1, 0, 0, ['0'])
        : mi > 0 || pWild ? ver(0, mi + 1, 0, ['0'])
          : ver(0, 0, pa + 1, ['0']);
      return [{ op: '>=', v: lo }, { op: '<', v: hi }];
    }
    case '~':
      return [{ op: '>=', v: lo }, { op: '<', v: mWild ? ver(M + 1, 0, 0, ['0']) : ver(M, mi + 1, 0, ['0']) }];
    case '>':
      return [{ op: partialHi ? '>=' : '>', v: partialHi ?? lo }];
    case '<=':
      return partialHi ? [{ op: '<', v: partialHi }] : [{ op: '<=', v: lo }];
    case '>=': case '<':
      return [{ op, v: lo }];
    default: // '' or '='
      return partialHi ? [{ op: '>=', v: lo }, { op: '<', v: partialHi }] : [{ op: '=', v: lo }];
  }
}

/** Parse a range into OR-ed comparator sets; null when any part is malformed. */
export function parseRange(range: string): Comparator[][] | null {
  if (typeof range !== 'string' || range.length > 256) return null;
  const sets: Comparator[][] = [];
  for (const alt of range.split('||')) {
    // An empty alternative ('' overall, or a trailing '||') is malformed, not '*':
    // accepting it would make a blank required range match every version.
    if (!alt.trim()) return null;
    const parts = alt.trim().replace(/(<=|>=|<|>|=|\^|~)\s+/g, '$1').split(/\s+/).filter(Boolean);
    if (parts.includes('-')) return null; // hyphen ranges unsupported
    const set: Comparator[] = [];
    for (const p of parts.length ? parts : ['*']) {
      const cs = token(p);
      if (!cs) return null;
      set.push(...cs);
    }
    sets.push(set);
  }
  return sets;
}

export function isValidRange(range: string): boolean { return parseRange(range) !== null; }

function test(c: Comparator, v: SemVer): boolean {
  const r = compareVersions(v, c.v);
  switch (c.op) {
    case '>': return r > 0;
    case '>=': return r >= 0;
    case '<': return r < 0;
    case '<=': return r <= 0;
    default: return r === 0;
  }
}

/** Whether `version` satisfies `range`. Malformed input never satisfies. */
export function satisfies(version: string, range: string): boolean {
  const v = parseVersion(version);
  const sets = parseRange(range);
  if (!v || !sets) return false;
  return sets.some((set) => {
    if (!set.every((c) => test(c, v))) return false;
    if (!v.prerelease.length) return true;
    // A pre-release only matches when the set explicitly names a pre-release of the same tuple
    // (the synthetic `-0` upper bounds do not count).
    return set.some((c) => c.v.prerelease.length && !(c.op === '<' && c.v.prerelease.length === 1 && c.v.prerelease[0] === '0')
      && c.v.major === v.major && c.v.minor === v.minor && c.v.patch === v.patch);
  });
}
