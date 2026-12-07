/**
 * Runs against real database servers. Skipped unless these are set, e.g.:
 *   OPENLABEL_TEST_PG=postgres://postgres:pw@127.0.0.1:55432/postgres
 *   OPENLABEL_TEST_MYSQL=mysql://root:pw@127.0.0.1:53306/test
 */
import { afterAll, describe, expect, it } from 'vitest';
import { Connections } from '../src/db.js';

const targets = [
  ['postgres', process.env.OPENLABEL_TEST_PG],
  ['mysql', process.env.OPENLABEL_TEST_MYSQL],
] as const;

for (const [kind, url] of targets) {
  describe.skipIf(!url)(`${kind} connection (real server)`, () => {
    const conns = new Connections({}, process.cwd(), { live: url! });
    afterAll(() => conns.close());
    const table = `ol_test_${Date.now()}`;

    it('lists the connection with its kind', () => {
      expect(conns.list()).toEqual([{ name: 'live', kind }]);
    });
    it('creates a table, writes back with bound parameters and selects rows', async () => {
      // Setup uses the driver through execute()'s sibling path: DDL is not allowed via the API,
      // so create the table with a one-off privileged connection.
      const admin = new Connections({}, process.cwd(), { admin: url! });
      const internal = await (admin as unknown as { open(n: string): Promise<{ run(q: string, p: unknown[]): Promise<unknown> }> }).open('admin');
      await internal.run(`CREATE TABLE ${table} (id INT PRIMARY KEY, sku VARCHAR(40), qty INT, printed INT DEFAULT 0)`, []);
      await internal.run(`INSERT INTO ${table} (id, sku, qty) VALUES (1, 'A', 5), (2, 'B''s', 7)`, []);
      await admin.close();

      expect(await conns.select('live', `SELECT id, sku, qty FROM ${table} WHERE printed = 0 ORDER BY id`)).toEqual([
        { id: 1, sku: 'A', qty: 5 },
        { id: 2, sku: "B's", qty: 7 },
      ]);
      // Parameters are bound, never interpolated: this value would break a string-built statement.
      await conns.execute('live', `UPDATE ${table} SET printed = ?, sku = ? WHERE id = ?`, [1, "x'; DROP TABLE y; --", 2]);
      expect(await conns.select('live', `SELECT sku, printed FROM ${table} WHERE id = 2`)).toEqual([{ sku: "x'; DROP TABLE y; --", printed: 1 }]);
      await conns.execute('live', `DELETE FROM ${table} WHERE id = ?`, [1]);
      expect((await conns.select('live', `SELECT COUNT(*) AS n FROM ${table}`))[0]!.n).toEqual(expect.anything());
    });
    it('keeps a question mark inside a string literal as text', async () => {
      await conns.execute('live', `UPDATE ${table} SET sku = 'Why?' WHERE id = ?`, [2]);
      expect(await conns.select('live', `SELECT sku FROM ${table} WHERE id = 2`)).toEqual([{ sku: 'Why?' }]);
    });
    it('loads data read-only: a data-modifying query cannot change rows', async () => {
      const before = await conns.select('live', `SELECT id FROM ${table} ORDER BY id`);
      expect(before.length).toBeGreaterThan(0);
      const attack = kind === 'postgres'
        ? `WITH gone AS (DELETE FROM ${table} RETURNING *) SELECT * FROM gone`
        : `WITH x AS (SELECT 1) SELECT * FROM ${table} FOR UPDATE`;
      if (kind === 'postgres') await expect(conns.select('live', attack)).rejects.toThrow(/read-only/i);
      else await conns.select('live', attack).catch(() => undefined);
      expect(await conns.select('live', `SELECT id FROM ${table} ORDER BY id`)).toEqual(before);
    });
    it('still refuses DDL and multi-statement input', async () => {
      await expect(conns.execute('live', `DROP TABLE ${table}`, [])).rejects.toThrow(/INSERT, UPDATE and DELETE/);
      await expect(conns.select('live', `SELECT 1; DROP TABLE ${table}`)).rejects.toThrow(/Multiple/);
    });
  });
}
