/** Multi-lingual phrase library with TMX import/export. */

export type Phrases = Record<string, Record<string, string>>;

export interface TmxOptions { sourceLang?: string; targetLangs?: string[] }

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export function toTMX(phrases: Phrases, options: TmxOptions = {}): string {
  const source = String(options.sourceLang ?? 'en');
  const lines = ['<?xml version="1.0" encoding="UTF-8"?>', '<tmx version="1.4">', '  <header srclang="' + esc(source) + '" segtype="phrase"/>', '  <body>'];
  for (const [key, langs] of Object.entries(phrases ?? {})) {
    if (!langs || typeof langs !== 'object') continue;
    lines.push(`    <tu tuid="${esc(key)}">`);
    for (const [lang, value] of Object.entries(langs)) {
      // Hand-authored/imported JSON may hold a number: export its text instead of throwing.
      lines.push(`      <tuv xml:lang="${esc(lang)}"><seg>${esc(typeof value === 'string' ? value : String(value ?? ''))}</seg></tuv>`);
    }
    lines.push('    </tu>');
  }
  lines.push('  </body>', '</tmx>');
  return lines.join('\n');
}

/** Parse a TMX file. Uses the native DOMParser when available. */
export function parseTMX(xml: string): Phrases {
  const out: Phrases = {};
  const native = (globalThis as { DOMParser?: typeof DOMParser }).DOMParser;
  if (native) {
    const doc = new native().parseFromString(xml, 'application/xml');
    for (const tu of Array.from(doc.getElementsByTagName('tu'))) {
      const key = tu.getAttribute('tuid') ?? `phrase-${Object.keys(out).length}`;
      const langs: Record<string, string> = {};
      for (const tuv of Array.from(tu.getElementsByTagName('tuv'))) {
        const lang = tuv.getAttribute('xml:lang') ?? tuv.getAttribute('lang') ?? 'en';
        const seg = tuv.getElementsByTagName('seg')[0];
        if (seg) langs[lang] = seg.textContent ?? '';
      }
      out[key] = langs;
    }
    return out;
  }
  // Dependency-free fallback for environments without DOMParser (e.g. some Node setups).
  const attr = (tag: string, name: string): string | undefined => {
    const m = new RegExp(`${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`).exec(tag);
    return m?.[1] ?? m?.[2];
  };
  for (const tu of xml.matchAll(/<tu\b([^>]*)>([\s\S]*?)<\/tu>/g)) {
    const key = attr(tu[1]!, 'tuid') ?? `phrase-${Object.keys(out).length}`;
    const langs: Record<string, string> = {};
    for (const tuv of tu[2]!.matchAll(/<tuv\b([^>]*)>\s*<seg>([\s\S]*?)<\/seg>\s*<\/tuv>/g)) {
      const lang = attr(tuv[1]!, 'xml:lang') ?? 'en';
      langs[lang] = tuv[2]!.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
    }
    out[key] = langs;
  }
  return out;
}

export function translate(phrases: Phrases | undefined, key: string, locale = 'en'): string {
  const entry = phrases && Object.prototype.hasOwnProperty.call(phrases, key) ? phrases[key] : undefined;
  if (!entry) return key;
  return entry[locale] ?? entry[locale.split(/[-_]/)[0]!] ?? entry.en ?? entry[Object.keys(entry)[0]!] ?? key;
}
