import { createServer, type Server } from 'node:net';
import { describe, expect, it } from 'vitest';
import {
  AutomationError, SHAPE_PRESETS, STOCK_PRESETS, SYMBOL_LIBRARY, TEMPLATE_LIBRARY, applyRules,
  bitmapToZplGF, documentFromStock, encodeBMP, encodePBM, encodeTIFF, lastStableReading, needsBitmap,
  parseScaleReading, renderSVG, runBeforePrint, sampleLabel, sheetSizeMM, toBitmap1, toZPL, evaluateCondition,
  type LabelDocument, type LabelObject,
} from '../src/index.js';
import {
  AuditLog, buildBitmaps, fontFamilyOf, hashPassword, listSystemPrinters, parseZebraHostStatus, probePrinter, render,
  renderBatch, renderPNG, renderRaster, verifyPassword, windowsPrintCommand, labelFontFiles, hasPermission,
} from '../src/node.js';
import { readFileSync } from 'node:fs';

const base = (o: Partial<LabelObject>) => ({ id: 'x', x: 2, y: 2, width: 20, height: 20, unit: 'mm', ...o }) as LabelObject;
const docWith = (...objects: LabelObject[]): LabelDocument => ({ ...sampleLabel(), objects });

describe('shape presets & symbols', () => {
  it('every preset is a closed polygon inside the unit box', () => {
    for (const [name, pts] of Object.entries(SHAPE_PRESETS)) {
      expect(pts!.length, name).toBeGreaterThanOrEqual(4);
      for (const [x, y] of pts!) { expect(x).toBeGreaterThanOrEqual(-0.001); expect(x).toBeLessThanOrEqual(1.001); expect(y).toBeGreaterThanOrEqual(-0.001); expect(y).toBeLessThanOrEqual(1.001); }
    }
  });
  it('renders each preset shape and each symbol', () => {
    for (const shape of Object.keys(SHAPE_PRESETS)) {
      expect(renderSVG(docWith(base({ type: 'shape', shape, fill: '#000' } as never)))).toContain('<polygon');
    }
    for (const s of SYMBOL_LIBRARY) {
      const svg = renderSVG(docWith(base({ type: 'symbol', symbol: s.id } as never)));
      expect(svg, s.id).toContain(s.d);
    }
  });
  it('flags an unknown symbol visibly instead of crashing', () => {
    expect(renderSVG(docWith(base({ type: 'symbol', symbol: 'nope' } as never)))).toContain('stroke-dasharray');
  });
});

describe('object rules ("scriptable" modifications)', () => {
  const o = base({ type: 'text', text: 'x', fontSize: 10, color: '#000000', rules: [
    { when: '{qty} > 100', set: { color: '#ff0000', bold: true } },
    { when: '{qty} > 1000', set: { color: '#00aa00' } },
  ] } as never);
  it('applies matching rules in order', () => {
    expect((applyRules(o, { record: { qty: 5 } }) as { color: string }).color).toBe('#000000');
    expect((applyRules(o, { record: { qty: 500 } }) as { color: string }).color).toBe('#ff0000');
    expect((applyRules(o, { record: { qty: 5000 } }) as { color: string }).color).toBe('#00aa00');
  });
  it('rules take effect in the rendered output and ignore invalid conditions', () => {
    const d = docWith(o);
    expect(renderSVG(d, { record: { qty: 500 } })).toContain('fill="#ff0000"');
    const bad = base({ type: 'text', text: 'x', rules: [{ when: '{a} ==', set: { bold: true } }] } as never);
    expect(() => renderSVG(docWith(bad))).not.toThrow();
  });
  it('cannot pollute prototypes through set', () => {
    const evil = base({ type: 'text', text: 'x', rules: [{ when: '1 == 1', set: JSON.parse('{"__proto__":{"polluted":1}}') }] } as never);
    applyRules(evil, {});
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });
});

describe('repeating (database-sourced) tables', () => {
  const table = base({
    type: 'table', width: 60, height: 12, columns: 2, rows: 2, header: true, repeat: 'records',
    cells: [['SKU', 'Qty'], ['{sku}', '{qty}']],
  } as never);
  it('draws one row per record under the header', () => {
    const records = [{ sku: 'A', qty: 1 }, { sku: 'B', qty: 2 }, { sku: 'C', qty: 3 }];
    const svg = renderSVG(docWith(table), { record: records[0], records });
    for (const v of ['SKU', 'A', 'B', 'C']) expect(svg).toContain(`>${v}</tspan>`);
    expect(svg.match(/<rect /g)!.length).toBeGreaterThanOrEqual(1 + 4 * 2); // background + (1 header + 3 rows) × 2 cols
  });
  it('is emitted per record in ZPL too', () => {
    const records = [{ sku: 'A', qty: 1 }, { sku: 'B', qty: 2 }];
    const zpl = toZPL(docWith(table), { record: records[0], records });
    expect(zpl).toContain('^FDA^FS');
    expect(zpl).toContain('^FDB^FS');
  });
});

describe('sheet margins', () => {
  it('Avery-type A4 stock adds up to the paper size', () => {
    const stock = STOCK_PRESETS.find((s) => s.id === 'a4-3x7')!;
    const size = sheetSizeMM(documentFromStock(stock));
    expect(size.width).toBeCloseTo(210, 1);
    expect(size.height).toBeCloseTo(297, 1);
  });
  it('rendering offsets the grid by the margin', () => {
    const d = documentFromStock(STOCK_PRESETS.find((s) => s.id === 'a4-3x7')!);
    const svg = renderSVG(d, { dpi: 96 });
    const mm = (v: number) => +(v * 96 / 25.4).toFixed(3);
    expect(svg).toContain(`width="${mm(210)}"`.slice(0, 12));
    expect(svg).toContain('<use href="#ol-cell"');
    expect(svg).toContain(`x="${+(7.21 * 96 / 25.4).toFixed(3)}"`);
  });
});

describe('image export formats', () => {
  const doc = sampleLabel();
  it('JPEG, BMP, TIFF and PBM have valid headers and dimensions', async () => {
    const [jpg, bmp, tiff, pbm] = await Promise.all((['jpg', 'bmp', 'tiff', 'pbm'] as const).map((f) => render(doc, f, { dpi: 150 }) as Promise<Buffer>));
    expect([jpg![0], jpg![1]]).toEqual([0xff, 0xd8]);
    expect(bmp!.subarray(0, 2).toString()).toBe('BM');
    expect(bmp!.readUInt32LE(18)).toBe(591); // 100 mm @150 dpi = 590.55 → 591
    expect(tiff!.subarray(0, 4)).toEqual(Buffer.from([0x49, 0x49, 42, 0]));
    expect(pbm!.subarray(0, 2).toString()).toBe('P4');
  });
  it('BMP decodes to the same pixels as the source raster', async () => {
    const raster = await renderRaster(doc, { dpi: 96 });
    const bmp = Buffer.from(encodeBMP(raster));
    const w = raster.width, h = raster.height, row = Math.ceil((w * 3) / 4) * 4;
    const px = (x: number, y: number) => { const o = 54 + (h - 1 - y) * row + x * 3; return [bmp[o + 2], bmp[o + 1], bmp[o]]; };
    // Sample 20 positions across the label.
    for (let i = 0; i < 20; i++) {
      const x = Math.floor((i * 37) % w), y = Math.floor((i * 53) % h), k = (y * w + x) * 4;
      const a = raster.rgba[k + 3]! / 255;
      const expected = [0, 1, 2].map((c) => Math.round(raster.rgba[k + c]! * a + 255 * (1 - a)));
      expect(px(x, y)).toEqual(expected);
    }
    expect(encodeTIFF(raster).length).toBeGreaterThan(w * h * 3);
    expect(encodePBM(raster).length).toBeGreaterThan(10);
  });
});

describe('ZPL bitmaps for images, symbols and preset shapes', () => {
  it('compresses a known bitmap exactly', () => {
    // 16×2: row0 all black (FFFF), row1 identical (':'), then 16×1 all white (',')
    const bm = { width: 16, height: 3, bytes: new Uint8Array([0xff, 0xff, 0xff, 0xff, 0, 0]) };
    expect(bitmapToZplGF(bm)).toBe('^GFA,6,6,2,!:,');
    const mixed = { width: 32, height: 1, bytes: new Uint8Array([0x00, 0x00, 0x00, 0xf0]) };
    expect(bitmapToZplGF(mixed)).toBe('^GFA,4,4,4,L0F0'); // six 0 nibbles = 'L0', then F, 0
  });
  it('round-trips run-length encoding through a decoder', () => {
    const decode = (gf: string, rowBytes: number, total: number) => {
      const data = gf.split(',').slice(4).join(',');
      const small = 'GHIJKLMNOPQRSTUVWXY', big = 'ghijklmnopqrstuvwxyz';
      const rows: string[] = []; let row = ''; let count = 0;
      for (const ch of data) {
        if (small.includes(ch)) count += small.indexOf(ch) + 1;
        else if (big.includes(ch)) count += (big.indexOf(ch) + 1) * 20;
        else if (ch === ',') { row = row.padEnd(rowBytes * 2, '0'); rows.push(row); row = ''; }
        else if (ch === '!') { rows.push('F'.repeat(rowBytes * 2)); row = ''; }
        else if (ch === ':') { rows.push(rows.at(-1)!); }
        else { row += ch.repeat(count || 1); count = 0; if (row.length >= rowBytes * 2) { rows.push(row); row = ''; } }
      }
      return rows.join('').slice(0, total * 2);
    };
    const w = 200, h = 12, rowBytes = 25;
    const bytes = new Uint8Array(rowBytes * h);
    for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 31 + (i % 7 === 0 ? 0xff : 0)) & 0xff;
    for (let i = 60; i < 140; i++) bytes[i] = 0xaa; // long run
    const gf = bitmapToZplGF({ width: w, height: h, bytes });
    const hex = [...bytes].map((b) => b.toString(16).toUpperCase().padStart(2, '0')).join('');
    expect(decode(gf, rowBytes, bytes.length)).toBe(hex);
  });
  it('rasterises a symbol and prints it as ^GFA at printer resolution', async () => {
    const d = docWith(base({ type: 'symbol', symbol: 'warning', width: 10, height: 10 } as never));
    expect(needsBitmap(d.objects[0]!)).toBe(true);
    const bitmaps = await buildBitmaps(d, { dpi: 203 });
    expect(bitmaps.x!.width).toBe(86); // 10 mm @ 203 dpi = 80 dots + 3-dot stroke pad each side
    const dark = [...bitmaps.x!.bytes].reduce((n, b) => n + b.toString(2).split('1').length - 1, 0);
    expect(dark).toBeGreaterThan(50);
    const zpl = await render(d, 'zpl') as string;
    expect(zpl).toMatch(/\^FO13,13\^GFA,\d+,\d+,11,/); // placed at box origin minus the pad
  });
  it('prints an embedded PNG image natively', async () => {
    const png = (await renderPNG(sampleLabel(), { dpi: 60 })).toString('base64');
    const d = docWith(base({ type: 'image', src: `data:image/png;base64,${png}`, width: 30, height: 15 } as never));
    const zpl = await renderBatch(d, 'zpl', [{}]);
    expect(String(zpl)).toContain('^GFA,');
  });
  it('toBitmap1 thresholds black and white', () => {
    const rgba = new Uint8Array([0, 0, 0, 255, 255, 255, 255, 255, 0, 0, 0, 0, 10, 10, 10, 255]);
    expect(toBitmap1({ width: 4, height: 1, rgba }, false).bytes[0]).toBe(0b10010000); // black, white, transparent→white, dark grey
  });
});

describe('fonts', () => {
  it('reads the real family name from installed fonts', () => {
    const file = labelFontFiles().find((f) => /LiberationSans-Regular/i.test(f)) ?? labelFontFiles()[0];
    if (!file) return; // headless CI without fonts
    expect(fontFamilyOf(readFileSync(file))).toBeTruthy();
  });
  it('returns undefined for non-fonts', () => {
    expect(fontFamilyOf(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]))).toBeUndefined();
  });
});

describe('stock presets and templates', () => {
  it('stock ids are unique and positive', () => {
    expect(new Set(STOCK_PRESETS.map((s) => s.id)).size).toBe(STOCK_PRESETS.length);
    for (const s of STOCK_PRESETS) { expect(s.width).toBeGreaterThan(0); expect(s.height).toBeGreaterThan(0); }
  });
  it(`has ${TEMPLATE_LIBRARY.length} templates and every one renders without error markers`, () => {
    expect(TEMPLATE_LIBRARY.length).toBeGreaterThanOrEqual(19);
    const record = {
      from_name: 'ACME', from_street: '1 Rd', from_city: 'Town', to_name: 'Ada', to_street: '2 St', to_city: 'City', to_zip: '98008', to_country: 'US',
      tracking: '1Z999AA10123456784', order: 'A1', ean: '590123412345', gtin: '09501101530003', lot: 'L1', expiry: '261231', patient: 'P', drug: 'D', strength: '5mg',
      directions: 'Take one', qty: '1', rx: '9', sample_id: 'S-1', specimen: 'Blood', first_name: 'A', last_name: 'B', company: 'C', role: 'Dev', badge_id: 'b1',
      location: 'A-01-02', model: 'M1', voltage: '230V', power: '50W', serial: 'S1', origin: 'EU', temp: '2-8°C', signal_word: 'Danger', product: 'P', hazard_statements: 'H',
      name: 'N', street: 'S', zip: 'Z', city: 'C', brand: 'B', style: 'S', size: 'M', colour: 'Red', currency: '€', price: '9.99', vintage: '2020', region: 'R', description: 'D', abv: '12', volume: '750',
      owner: 'Me', asset_id: 'A-1', asset_url: 'https://x', ingredients: 'water', sscc: '123456789012345675', batch: 'b', expiry_label: 'e', pictogram: '', asset: 'a',
    };
    for (const t of TEMPLATE_LIBRARY) {
      const svg = renderSVG(t.build(), { record });
      expect(svg, t.id).not.toMatch(/bwipp\./);
      expect(svg.startsWith('<svg'), t.id).toBe(true);
    }
  });
});

describe('scale parsing', () => {
  it.each([
    ['ST,GS,  +001.234 kg', 1.234, 'kg', true],
    ['US,GS,  +000.100 kg', 0.1, 'kg', false],
    ['S S    12.34 g', 12.34, 'g', true],
    ['S D    12.30 g', 12.3, 'g', false],
    ['  1,500 kg', 1.5, 'kg', true],
    ['N 1.2 lb', 1.2, 'lb', true],
    ['-0.050 oz', -0.05, 'oz', true],
  ])('%j', (line, value, unit, stable) => {
    expect(parseScaleReading(line as string)).toMatchObject({ value, unit, stable });
  });
  it('ignores garbage and picks the last stable line', () => {
    expect(parseScaleReading('hello')).toBeUndefined();
    expect(lastStableReading('ST,GS, 1.0 kg\r\nUS,GS, 1.5 kg\r\nST,GS, 2.0 kg\r\nUS,GS, 2.1 kg\r\n')?.value).toBe(2);
  });
});

describe('automations (pure part)', () => {
  const doc = (): LabelDocument => ({ ...sampleLabel(), automations: [
    { on: 'beforePrint', actions: [{ type: 'set', field: 'code', value: '{sku|upper}-{$serial[start=10;pad=4]}' }] },
    { on: 'beforePrint', when: '{qty} > 100', actions: [{ type: 'require', condition: '{approved} == yes', message: 'Qty {qty} needs approval' }] },
  ] });
  it('computes fields', () => {
    expect(runBeforePrint(doc(), { sku: 'ab' }, 2).code).toBe('AB-0012');
  });
  it('blocks printing with the message', () => {
    expect(() => runBeforePrint(doc(), { sku: 'a', qty: 500 })).toThrow(AutomationError);
    expect(() => runBeforePrint(doc(), { sku: 'a', qty: 500 })).toThrow('Qty 500 needs approval');
    expect(runBeforePrint(doc(), { sku: 'a', qty: 500, approved: 'yes' }).code).toBe('A-0010');
  });
});

describe('passwords, audit chain, permissions', () => {
  it('hashes and verifies print passwords', () => {
    const h = hashPassword('s3cret');
    expect(h.startsWith('scrypt$')).toBe(true);
    expect(verifyPassword('s3cret', h)).toBe(true);
    expect(verifyPassword('wrong', h)).toBe(false);
    expect(verifyPassword('s3cret', 'garbage')).toBe(false);
    expect(hashPassword('s3cret')).not.toBe(h); // salted
  });
  it('audit log chain detects tampering', () => {
    const log = new AuditLog(100);
    for (let i = 0; i < 5; i++) log.record({ action: 'print', detail: `job ${i}` });
    expect(log.verify()).toEqual({ ok: true, entries: 5 });
    // Mutating a listed copy cannot rewrite history (list hands out copies)…
    const entries = log.list(10);
    (entries.find((e) => e.seq === 3) as { detail: string }).detail = 'edited';
    expect(log.verify()).toEqual({ ok: true, entries: 5 });
    // …but editing the persisted entries is detected when they are reloaded.
    const tampered = log.list(10).reverse();
    (tampered.find((e) => e.seq === 3) as { detail: string }).detail = 'edited';
    expect(new AuditLog(100, tampered).verify()).toMatchObject({ ok: false, brokenAt: 3 });
  });
  it('audit log resumes a persisted chain', () => {
    const first = new AuditLog(100); first.record({ action: 'a' }); first.record({ action: 'b' });
    const second = new AuditLog(100, first.list(10).reverse());
    second.record({ action: 'c' });
    expect(second.verify().ok).toBe(true);
    expect(second.list(1)[0]!.seq).toBe(3);
  });
  it('role ranking', () => {
    expect(hasPermission('operator', 'viewer')).toBe(true);
    expect(hasPermission('operator', 'designer')).toBe(false);
  });
});

describe('printer diagnostics', () => {
  const STX = '\x02', ETX = '\x03';
  const hs = (opts: { paperOut?: number; paused?: number; headUp?: number; over?: number } = {}) =>
    `${STX}030,${opts.paperOut ?? 0},${opts.paused ?? 0},0100,000,0,0,0,000,0,0,${opts.over ?? 0}${ETX}\r\n` +
    `${STX}000,0,${opts.headUp ?? 0},0,0,2,6,0,00000000,1,000${ETX}\r\n${STX}1234,0${ETX}\r\n`;
  it('parses healthy and faulty host status', () => {
    expect(parseZebraHostStatus(hs())).toMatchObject({ ready: true, problems: [] });
    expect(parseZebraHostStatus(hs({ paperOut: 1, headUp: 1 }))).toMatchObject({ ready: false, problems: ['Out of media', 'Print head open'] });
    expect(parseZebraHostStatus('junk')).toBeUndefined();
  });
  const fake = (reply?: string) => new Promise<{ server: Server; port: number }>((res) => {
    const server = createServer((s) => { s.on('data', (d) => { if (reply !== undefined && String(d).includes('~HS')) s.write(reply); }); });
    server.listen(0, '127.0.0.1', () => res({ server, port: (server.address() as { port: number }).port }));
  });
  it('queries a (fake) Zebra printer over TCP', async () => {
    const { server, port } = await fake(hs({ paused: 1 }));
    const st = await probePrinter('127.0.0.1', port, 'zpl', 2000);
    server.close();
    expect(st.reachable).toBe(true);
    expect(st.zebra?.problems).toEqual(['Paused']);
  });
  it('reports connected-but-silent and unreachable printers', async () => {
    const { server, port } = await fake(undefined);
    const silent = await probePrinter('127.0.0.1', port, 'zpl', 400);
    server.close();
    expect(silent).toMatchObject({ reachable: true });
    expect(silent.error).toMatch(/did not answer/);
    const dead = await probePrinter('127.0.0.1', 1, 'zpl', 1000);
    expect(dead.reachable).toBe(false);
  });
});

describe('Windows spooler transport (command construction)', () => {
  it('raw jobs use the winspool script with quoted arguments', () => {
    const c = windowsPrintCommand('Zebra ZT410', 'C:\\tmp\\job.prn', true, 'C:\\tmp\\raw.ps1');
    expect(c.command).toBe('powershell.exe');
    expect(c.args).toEqual(expect.arrayContaining(['-File', 'C:\\tmp\\raw.ps1', '-Printer', 'Zebra ZT410', '-Path', 'C:\\tmp\\job.prn']));
    expect(c.script).toContain('WritePrinter');
    expect(c.script).toContain('"RAW"');
  });
  it('PDF jobs use PrintTo and escape single quotes', () => {
    const c = windowsPrintCommand("O'Brien's printer", "C:\\a'b.pdf", false);
    const cmd = c.args.at(-1)!;
    expect(cmd).toContain("-FilePath 'C:\\a''b.pdf'");
    expect(cmd).toContain("'O''Brien''s printer'");
    expect(c.script).toBeUndefined();
  });
  it('lists printers without throwing', async () => {
    expect(Array.isArray(await listSystemPrinters())).toBe(true);
  });
});

describe('conditions used by the new features', () => {
  it('still evaluates', () => expect(evaluateCondition('{a} contains x', { record: { a: 'xyz' } })).toBe(true));
});
