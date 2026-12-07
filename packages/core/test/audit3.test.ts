/** Core regressions from the third bug audit (forms and numeric output options). */
import { describe, expect, it } from 'vitest';
import { recordFromForm, renderSVG, sampleLabel, toZPL, validateForm } from '../src/index.js';

const doc = sampleLabel();

describe('form values', () => {
  it('a cleared optional number is empty, not zero', () => {
    const form = { fields: [{ name: 'qty', type: 'number' as const }] };
    expect(recordFromForm({ ...doc, form }, { qty: '' }).qty).toBeUndefined();
    expect(validateForm(form, { qty: '' })).toEqual([]);
  });

  it('a field default satisfies required, as it does when the record is built', () => {
    const form = { fields: [{ name: 'lot', type: 'text' as const, required: true, default: 'L1' }] };
    expect(validateForm(form, {})).toEqual([]);
    expect(recordFromForm({ ...doc, form }, {}).lot).toBe('L1');
  });

  it('an invalid pattern is a validation error, not an exception', () => {
    const form = { fields: [{ name: 'code', type: 'text' as const, pattern: '[' }] };
    expect(() => validateForm(form, { code: 'x' })).not.toThrow();
    expect(validateForm(form, { code: 'x' })[0]?.message).toMatch(/invalid validation pattern/);
  });
});

describe('numeric output options', () => {
  it('an unusable dpi falls back instead of producing NaN geometry', () => {
    const svg = renderSVG(doc, { dpi: Number.NaN });
    expect(svg).not.toContain('NaN');
    expect(svg).toContain('viewBox="0 0 ');
  });

  it('an unusable copy count prints one copy, not NaN', () => {
    expect(toZPL(doc, { copies: Number.NaN })).not.toContain('^PQNaN');
    expect(toZPL(doc, { copies: 0 })).not.toContain('^PQ');
    expect(toZPL(doc, { copies: 3 })).toContain('^PQ3');
  });
});
describe('more form validation', () => {
  it('a required checkbox must be ticked', () => {
    const form = { fields: [{ name: 'terms', type: 'checkbox' as const, required: true }] };
    expect(validateForm(form, { terms: false })[0]?.message).toMatch(/required/);
    expect(validateForm(form, { terms: true })).toEqual([]);
  });
});

describe('malformed object fields that used to throw in the renderer', () => {
  it('are rejected by validation', async () => {
    const { validateDocument } = await import('../src/index.js');
    const base = sampleLabel().objects[0]!;
    const cases = [
      { ...base, id: 'a', type: 'text', text: 'x', fontFamily: 5 },
      { ...base, id: 'b', type: 'barcode', symbology: 5, data: '1' },
      { ...base, id: 'c', type: 'image', src: 5 },
      { ...base, id: 'd', type: 'table', columns: 2, rows: 2, cells: [[1, 2], [3, 4]] },
      { ...base, id: 'e', type: 'text', text: 'x', rules: [{ when: 'true', set: { text: 5 } }] },
      { ...base, id: 'f', type: 'text', text: 'x', rules: [{ when: 5, set: {} }] },
      { ...base, id: 'g', type: 'text', text: 'x', rules: [{ when: 'true', set: 5 }] },
    ];
    for (const o of cases) expect(validateDocument({ ...sampleLabel(), objects: [o] } as never).length, JSON.stringify(o)).toBeGreaterThan(0);
  });
});

describe('object size sanity', () => {
  it('an object larger than the page limit is rejected', async () => {
    const { validateDocument } = await import('../src/index.js');
    const big = sampleLabel();
    big.objects = [{ ...big.objects[0]!, width: 1e9, unit: 'mm' }];
    expect(validateDocument(big).join()).toMatch(/larger than the 2000 mm limit/);
  });
});

describe('structural validation of forms, templates and data maps', () => {
  it('rejects shapes that used to crash rendering', async () => {
    const { validateDocument } = await import('../src/index.js');
    const bad: Record<string, unknown>[] = [
      { form: {} },
      { form: { fields: 'x' } },
      { form: { fields: [null] } },
      { form: { fields: [{ name: 'a', type: 'text', options: 5 }] } },
      { templates: [{ id: 't', when: 1, objects: [] }] },
      { defaults: 5 },
      { phrases: 5 },
      { id: '' },
      { name: 5 },
      { security: 5 },
      { security: { printPassword: 5 } },
      { phrases: { k: { en: 5 } } },
    ];
    for (const patch of bad) expect(validateDocument({ ...sampleLabel(), ...patch } as never).length, JSON.stringify(patch)).toBeGreaterThan(0);
    expect(validateDocument({ ...sampleLabel(), form: { fields: [{ name: 'a', type: 'text' }] } })).toEqual([]);
  });
});

describe('automation action types', () => {
  it('rejects non-string action fields and coerces a numeric set value at run time', async () => {
    const { validateDocument, runBeforePrint } = await import('../src/index.js');
    const bad = { ...sampleLabel(), automations: [{ on: 'beforePrint', actions: [{ type: 'set', field: 'x', value: 5 }] }] } as never;
    expect(validateDocument(bad).join()).toMatch(/value must be a string/);
    const doc = { ...sampleLabel(), automations: [{ on: 'beforePrint', actions: [{ type: 'set', field: 'x', value: 5 }] }] } as never;
    expect(() => runBeforePrint(doc, {})).not.toThrow();
    expect(runBeforePrint(doc, {}).x).toBe('5');
  });
});

describe('raster size limit', () => {
  it('an absurd dpi is refused before allocating the image', async () => {
    const { renderPNG, MAX_RASTER_PIXELS } = await import('../src/node.js');
    expect(MAX_RASTER_PIXELS).toBeGreaterThan(1_000_000);
    await expect(renderPNG(doc, { dpi: 1_000_000_000 })).rejects.toThrow(/pixels \(limit/);
  });
});

describe('TMX export with hand-authored values', () => {
  it('coerces a non-string phrase instead of throwing', async () => {
    const { toTMX } = await import('../src/index.js');
    expect(() => toTMX({ k: { en: 5 } } as never)).not.toThrow();
    expect(toTMX({ k: { en: 5 } } as never)).toContain('<seg>5</seg>');
  });
});
