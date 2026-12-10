import { afterEach, describe, expect, it } from 'vitest';
import {
  defineObjectType, emptyDocument, encodeGS1, ensurePluginsFor, getSymbol, lintDocument, listSymbols, markPluginLoaded,
  missingPlugins, needsBitmapFor, parseGS1, printerLanguageGaps, registerGs1Ais, registerSymbols, renderSVG,
  resetRegistries, setObjectTypeRenderer, setPluginLoader, syncRequires, unknownObjectTypes, validateDocument, bitmapCacheKey,
  type LabelDocument, type LabelObject, type ObjectTypeDescriptor,
} from '../src/index.js';
import { printLabel, render } from '../src/node.js';

const SEAL: ObjectTypeDescriptor = {
  type: 'acme.seal:seal', pluginId: 'acme.seal', pluginVersion: '1.2.0', pluginName: 'Acme Seal', label: 'Seal',
  width: 20, height: 20,
  properties: { caption: { type: 'string', default: 'OK', maxLength: 12 }, rings: { type: 'integer', default: 2, minimum: 1, maximum: 5 } },
  print: { tspl: 'bitmap', zpl: 'bitmap', epl: 'refuse' },
};

const sealRenderer = {
  render: (o: Record<string, unknown>, env: { box: { x: number; y: number; w: number; h: number }; num(n: number): string; esc(v: unknown): string; text(v: unknown): string; ink(c?: string): string }) => {
    const { x, y, w, h } = env.box;
    const r = Math.min(w, h) / 2;
    return `<circle cx="${env.num(x + w / 2)}" cy="${env.num(y + h / 2)}" r="${env.num(r)}" fill="${env.ink('#000')}"/>`
      + `<text class="seal-caption">${env.esc(env.text(o.caption))}</text>`;
  },
};

function load(): void {
  markPluginLoaded('acme.seal', '1.2.0', 'Acme Seal');
  defineObjectType(SEAL);
  setObjectTypeRenderer(SEAL.type, sealRenderer);
}

function docWithSeal(): LabelDocument {
  const d = emptyDocument('Seal test');
  d.page = { ...d.page, width: 40, height: 30, unit: 'mm' };
  d.objects = [{ id: 's1', name: 'Seal 1', type: 'acme.seal:seal', x: 5, y: 5, width: 20, height: 20, unit: 'mm', caption: 'Lot {lot}', rings: 2 } as unknown as LabelObject];
  d.defaults = { lot: 'A7' };
  return d;
}

afterEach(() => { resetRegistries(); setPluginLoader(undefined); });

describe('plugin object types', () => {
  it('renders through the registered renderer with record interpolation and escaping', () => {
    load();
    const svg = renderSVG(docWithSeal(), { record: { lot: '<B9>' } });
    expect(svg).toContain('<circle');
    expect(svg).toContain('Lot &lt;B9&gt;');
  });

  it('without the plugin: blank in output, placeholder naming the plugin in the designer, print refused', async () => {
    const d = syncRequiresLoaded(docWithSeal());
    resetRegistries();
    expect(renderSVG(d)).not.toContain('<circle');
    const { renderObjectMarkup, contextFor } = await import('../src/index.js');
    const ph = renderObjectMarkup(d, d.objects[0]!, contextFor(d, {}));
    expect(ph).toContain('>Needs plugin</text>');
    expect(ph).toContain('>acme.seal</text>');
    expect(unknownObjectTypes(d)).toEqual(["Seal 1 (object type 'acme.seal:seal') needs plugin acme.seal ^1.2.0, which is not installed or enabled"]);
    await expect(printLabel(d, 'pdf', { transport: 'file', path: '/dev/null' })).rejects.toThrow(/needs plugin acme\.seal \^1\.2\.0/);
    expect(lintDocument(d).warnings.some((i) => /Needs plugin acme\.seal/.test(i.message))).toBe(true);
    expect(missingPlugins(d)).toEqual([{ id: 'acme.seal', range: '^1.2.0', reason: 'needs plugin acme.seal ^1.2.0, which is not installed or enabled' }]);
  });

  it('a plugin whose code failed to register is reported as loaded-but-missing, and a throwing renderer shows an error box', () => {
    markPluginLoaded('acme.seal', '1.2.0', 'Acme Seal');
    defineObjectType(SEAL);
    expect(unknownObjectTypes(docWithSeal())[0]).toMatch(/plugin Acme Seal 1\.2\.0 is loaded but did not provide it/);
    setObjectTypeRenderer(SEAL.type, { render: () => { throw new Error('boom'); } });
    const svg = renderSVG(docWithSeal());
    expect(svg).toContain('Seal: render failed');
    expect(svg).toContain('boom');
    expect(svg).toContain('#e5484d');
  });

  it('prints per the declared mode: bitmap for TSPL/ZPL, refused for EPL', async () => {
    load();
    const d = docWithSeal();
    expect(needsBitmapFor(d.objects[0]!, 'tspl')).toBe(true);
    expect(needsBitmapFor(d.objects[0]!, 'epl')).toBe(false);
    expect(printerLanguageGaps(d, 'tspl')).toEqual([]);
    expect(printerLanguageGaps(d, 'epl')[0]).toMatch(/Seal from Acme Seal\) cannot be printed as EPL/);
    expect(printerLanguageGaps(d, 'tspl2')[0]).toMatch(/cannot be printed as TSPL2/); // unspecified → refuse
    const tspl = (await render(d, 'tspl')) as Buffer;
    expect(tspl.toString('latin1')).toMatch(/BITMAP \d+,\d+,\d+,\d+,0,/);
    const pdf = (await render(d, 'pdf')) as Buffer;
    expect(pdf.subarray(0, 5).toString()).toBe('%PDF-');
    await expect(printLabel(d, 'epl', { transport: 'file', path: '/dev/null' })).rejects.toThrow(/cannot be printed as EPL/);
  });

  it('plugin object bitmaps are never cached across records (a renderer may read record fields)', () => {
    load();
    const o = { ...docWithSeal().objects[0]!, caption: 'Fixed' } as LabelObject;
    expect(bitmapCacheKey(o, 203, 'tspl')).toBeUndefined();
    resetRegistries();
    markPluginLoaded('acme.seal', '1.3.0');
    expect(bitmapCacheKey(o, 203, 'tspl')).toBeUndefined();
  });

  it('validates plugin object properties against the declared schema', () => {
    load();
    const d = docWithSeal();
    (d.objects[0] as unknown as Record<string, unknown>).rings = 9;
    (d.objects[0] as unknown as Record<string, unknown>).caption = 'x'.repeat(20);
    expect(validateDocument(d)).toEqual(['Object s1: caption must be at most 12 characters', 'Object s1: rings must be at most 5']);
    resetRegistries();
    expect(validateDocument(d)).toEqual([]); // unknown plugin objects are kept as-is (refused at print)
  });

  it('refuses unqualified or built-in type names and clashes between plugins', () => {
    expect(() => defineObjectType({ ...SEAL, type: 'seal' })).toThrow(/qualified/);
    expect(() => defineObjectType({ ...SEAL, type: 'text' })).toThrow(/qualified/);
    defineObjectType(SEAL);
    expect(() => defineObjectType({ ...SEAL, pluginId: 'other.plugin' })).toThrow(/already defined by acme\.seal/);
    expect(() => setObjectTypeRenderer('acme.seal:nope', sealRenderer)).toThrow(/not declared/);
  });

  it('disposing a registration removes it', () => {
    const d1 = markPluginLoaded('acme.seal', '1.2.0');
    const d2 = defineObjectType(SEAL);
    const d3 = setObjectTypeRenderer(SEAL.type, sealRenderer);
    expect(unknownObjectTypes(docWithSeal())).toEqual([]);
    d3.dispose(); d2.dispose(); d1.dispose();
    expect(unknownObjectTypes(docWithSeal())).toHaveLength(1);
  });
});

function syncRequiresLoaded(d: LabelDocument): LabelDocument {
  load();
  return syncRequires(d);
}

describe('doc.requires', () => {
  it('is written from the content, kept when the plugin is absent, dropped when no longer used', () => {
    load();
    const d = syncRequires(docWithSeal());
    expect(d.requires).toEqual({ 'acme.seal': '^1.2.0' });
    expect(syncRequires(d)).toBe(d); // unchanged → same object (no spurious undo step)
    resetRegistries();
    expect(syncRequires(d)).toBe(d); // plugin absent: keep what was recorded
    load();
    const empty = syncRequires({ ...d, objects: [] });
    expect(empty.requires).toBeUndefined();
  });

  it('keeps a recorded range the loaded version satisfies, rewrites one it does not', () => {
    load();
    const d = { ...docWithSeal(), requires: { 'acme.seal': '>=1.0.0' } };
    expect(syncRequires(d).requires).toEqual({ 'acme.seal': '>=1.0.0' });
    expect(syncRequires({ ...d, requires: { 'acme.seal': '^2.0.0' } }).requires).toEqual({ 'acme.seal': '^1.2.0' });
  });

  it('reports an installed version outside the recorded range', () => {
    load();
    expect(missingPlugins({ ...docWithSeal(), requires: { 'acme.seal': '^2.0.0' } })[0]!.reason).toBe('needs plugin acme.seal ^2.0.0, but 1.2.0 is installed');
  });

  it('validates requires and extensions', () => {
    const d = emptyDocument('x');
    expect(validateDocument({ ...d, requires: { 'acme.seal': '^1.0.0' }, extensions: { 'acme.seal': { schemaVersion: 1, a: 1 } } })).toEqual([]);
    expect(validateDocument({ ...d, requires: { nope: 'x' } })).toEqual(['requires must map plugin ids (publisher.name) to version ranges']);
    expect(validateDocument({ ...d, extensions: { 'acme.seal': { schemaVersion: 0 } } })).toHaveLength(1);
  });

  it('ensurePluginsFor asks the runtime loader for what is missing', async () => {
    const asked: string[][] = [];
    setPluginLoader(async (ids) => { asked.push(ids); load(); });
    const d = { ...docWithSeal(), requires: { 'acme.seal': '^1.0.0' } };
    expect(await ensurePluginsFor(d)).toEqual([]);
    expect(asked).toEqual([['acme.seal']]);
    expect(await ensurePluginsFor(d)).toEqual([]);
    expect(asked).toHaveLength(1);
  });
});

describe('plugin symbols and GS1 AIs', () => {
  it('symbols are qualified, listed after the built-ins, rendered, and required', () => {
    markPluginLoaded('acme.icons', '1.0.0');
    registerSymbols('acme.icons', [{ id: 'drop', label: 'Drop', d: 'M12 3L5 14a7 7 0 0014 0z' }]);
    expect(getSymbol('acme.icons:drop')?.label).toBe('Drop');
    expect(listSymbols().at(-1)?.id).toBe('acme.icons:drop');
    const d = emptyDocument('s');
    d.objects = [{ id: 'y', type: 'symbol', symbol: 'acme.icons:drop', x: 1, y: 1, width: 10, height: 10, unit: 'mm' } as LabelObject];
    expect(renderSVG(d)).toContain('M12 3L5 14a7 7 0 0014 0z');
    const synced = syncRequires(d);
    expect(synced.requires).toEqual({ 'acme.icons': '^1.0.0' });
    resetRegistries();
    expect(unknownObjectTypes(synced)[0]).toMatch(/symbol 'acme\.icons:drop'\) needs plugin acme\.icons \^1\.0\.0/);
  });

  it('a plugin AI changes parsing/encoding and is recorded in requires; built-in AIs cannot be overridden', () => {
    expect(() => registerGs1Ais('acme.gs1', [{ ai: '01', name: 'x', length: 14 }])).toThrow(/already built in/);
    markPluginLoaded('acme.gs1', '2.0.0');
    registerGs1Ais('acme.gs1', [{ ai: '7040', name: 'UIC with extension 1', length: 4 }]);
    // Fixed length → no FNC1 after it; the next AI parses correctly.
    expect(encodeGS1({ '7040': '1ABC', '10': 'L1' })).toBe('10L1\x1d70401ABC');
    expect(parseGS1('70401ABC10L1')).toEqual({ '7040': '1ABC', '10': 'L1' });
    const d = emptyDocument('g');
    d.objects = [{ id: 'b', type: 'barcode', symbology: 'gs1-128', data: '(01)09506000134352(7040)1ABC', x: 1, y: 1, width: 40, height: 15, unit: 'mm' } as LabelObject];
    expect(syncRequires(d).requires).toEqual({ 'acme.gs1': '^2.0.0' });
    expect(() => registerGs1Ais('other.gs1', [{ ai: '7040', name: 'y' }])).toThrow(/already defined by acme\.gs1/);
  });
});
