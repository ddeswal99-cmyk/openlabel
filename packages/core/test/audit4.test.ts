/** Core regressions from the systematic QA pass: untrusted token arguments, list limits, REST timeouts. */
import { createServer } from 'node:http';
import { describe, expect, it } from 'vitest';
import { assertDocument, DocumentError, interpolate, renderSVG, sampleLabel } from '../src/index.js';
import { loadRecordsAsync } from '../src/node.js';
import { AuditLog, PrintHistory, type PrintJobRecord } from '../src/node.js';

describe('untrusted interpolation arguments', () => {
  const ctx = { record: { v: 'x', price: 12.5 } };
  it('invalid format digits and radix fall back instead of throwing', () => {
    expect(() => interpolate('{price|format:1000}', ctx)).not.toThrow();
    expect(interpolate('{price|format:-1}', ctx)).toBe('13');
    expect(() => interpolate('{$serial[base=100]}', ctx)).not.toThrow();
    expect(interpolate('{$serial[base=16]}', { ...ctx, index: 10 })).toBe('B');
  });
  it('padding is bounded', () => {
    expect(interpolate('{v|pad:1000000}', ctx).length).toBeLessThanOrEqual(1024);
    expect(interpolate('{$serial[pad=1e9]}', ctx).length).toBeLessThanOrEqual(1024);
    expect(interpolate('{v|pad:5}', ctx)).toBe('0000x');
  });
});

describe('list limits', () => {
  it('zero, negative and non-numeric limits return no rows instead of all rows', () => {
    const audit = new AuditLog(100);
    for (let i = 0; i < 5; i++) audit.record({ user: 'u', action: 'a' });
    expect(audit.list(0)).toEqual([]);
    expect(audit.list(-1)).toEqual([]);
    expect(audit.list(Number.NaN)).toEqual([]);
    expect(audit.list(2)).toHaveLength(2);

    const history = new PrintHistory(100);
    const job = { id: 'j', at: '', documentId: '', documentName: '', format: 'zpl', transport: 'file', copies: 1, labels: 1 } as PrintJobRecord;
    for (let i = 0; i < 3; i++) history.add(job);
    expect(history.list(0)).toEqual([]);
    expect(history.list(-1)).toEqual([]);
    expect(history.list(Number.NaN)).toEqual([]);
    expect(history.list(1)).toHaveLength(1);
  });
});

describe('REST data source', () => {
  it('times out instead of hanging forever', async () => {
    const server = createServer(() => { /* never responds */ });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/slow`;
    try {
      await expect(loadRecordsAsync({ kind: 'rest', url }, { allowHosts: ['127.0.0.1'] }))
        .rejects.toThrow(/timed out/);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  }, 20_000);
});

describe('documents that used to crash the renderer', () => {
  const withObj = (o: unknown) => { const d = sampleLabel(); d.objects = [o as never]; return d; };

  it('a table with no cells draws an empty grid', () => {
    const svg = renderSVG(withObj({ id: 't', type: 'table', x: 1, y: 1, width: 40, height: 20, unit: 'mm', columns: 2, rows: 2 }));
    expect(svg).toContain('<svg');
    expect(svg).not.toContain('NaN');
  });

  it('a polygon needs [x, y] pairs', () => {
    const bad = { id: 'p', type: 'shape', shape: 'polygon', x: 1, y: 1, width: 10, height: 10, unit: 'mm', points: [null] };
    expect(() => assertDocument(withObj(bad))).toThrow(DocumentError);
    expect(() => assertDocument(withObj({ ...bad, points: ['abc'] }))).toThrow(DocumentError);
    expect(() => assertDocument(withObj({ ...bad, points: [[0, 0], [1, 1]] }))).not.toThrow();
  });

  it('an RFID bank must be a string', () => {
    expect(() => assertDocument(withObj({ id: 'r', type: 'rfid', x: 1, y: 1, width: 10, height: 5, unit: 'mm', data: '123', bank: {} }))).toThrow(DocumentError);
    expect(() => renderSVG(withObj({ id: 'r', type: 'rfid', x: 1, y: 1, width: 10, height: 5, unit: 'mm', data: '123', bank: {} }))).not.toThrow();
  });

  it('a text object must carry text', () => {
    expect(() => assertDocument(withObj({ id: 't', type: 'text', x: 1, y: 1, width: 10, height: 5, unit: 'mm' }))).toThrow(DocumentError);
    expect(() => renderSVG(withObj({ id: 't', type: 'text', x: 1, y: 1, width: 10, height: 5, unit: 'mm', hideIfEmpty: true }))).not.toThrow();
  });

  it('a non-string colour falls back instead of throwing', () => {
    const d = withObj({ id: 'x', type: 'text', x: 1, y: 1, width: 10, height: 5, unit: 'mm', text: 'x', color: {} });
    (d.page as Record<string, unknown>).invert = true;
    expect(() => renderSVG(d)).not.toThrow();
    expect(renderSVG(d)).toContain('<svg');
    const table = withObj({ id: 't', type: 'table', x: 1, y: 1, width: 40, height: 20, unit: 'mm', columns: 1, rows: 1, cells: [['a']], header: true, headerFill: {} });
    expect(() => renderSVG(table)).not.toThrow();
  });

  it('an object id must be a non-empty string', () => {
    for (const id of [5, true, [], {}]) {
      expect(() => assertDocument(withObj({ id, type: 'text', x: 1, y: 1, width: 10, height: 5, unit: 'mm', text: 'x' })), String(id)).toThrow(DocumentError);
    }
    expect(() => renderSVG(withObj({ id: 5, type: 'text', x: 1, y: 1, width: 10, height: 5, unit: 'mm', text: 'x' }))).not.toThrow();
  });
});
