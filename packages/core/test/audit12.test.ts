/** TSPL framing: CRLF line endings + terminated PRINT (LF-only jobs can be silently
 * ignored by TSC firmware — the spooler accepts them, the printer prints nothing).
 * Observed against a real TSC TE244 via QZ Tray: LF-only output produced a completed
 * spooler job and no label; the Flask app's CRLF output on the same printer works. */
import { describe, expect, it } from 'vitest';
import { sampleLabel, toTSPL, toTSPL2, toZPL } from '../src/index.js';

describe('TSPL CRLF framing', () => {
  it('toTSPL and toTSPL2 end every line with CRLF, including the final PRINT', () => {
    for (const out of [toTSPL(sampleLabel()), toTSPL2(sampleLabel())]) {
      expect(out).toContain('\r\n');
      expect(out.endsWith('\r\n')).toBe(true);
      expect(out).toMatch(/PRINT 1,1\r\n$/);
      expect(out).not.toMatch(/(?<!\r)\n/); // no bare LF
      expect(out).not.toMatch(/\r(?!\n)/); // no bare CR
      expect(out).toContain('DIRECTION 1,0');
    }
  });
  it('copies are reflected in the terminated PRINT line', () => {
    expect(toTSPL(sampleLabel(), { copies: 3 })).toMatch(/PRINT 1,3\r\n$/);
  });
  it('ZPL framing is unchanged (LF joins, \\^XZ terminator)', () => {
    const z = toZPL(sampleLabel());
    expect(z).toContain('^XZ');
    expect(z).not.toContain('\r\n');
  });
});
