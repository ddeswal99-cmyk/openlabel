/** Printer diagnostics: reachability and Zebra host-status (`~HS`) parsing. */
import { connect } from 'node:net';

export interface PrinterStatus {
  reachable: boolean;
  latencyMs?: number;
  error?: string;
  /** Present when the printer answered `~HS` (ZPL printers). */
  zebra?: {
    ready: boolean;
    paperOut: boolean;
    paused: boolean;
    headUp: boolean;
    ribbonOut: boolean;
    overTemperature: boolean;
    underTemperature: boolean;
    bufferFull: boolean;
    labelsRemaining: number;
    formatsInBuffer: number;
    problems: string[];
  };
}

/** Parse the three-line `~HS` response (STX/ETX framed, comma separated). */
export function parseZebraHostStatus(text: string): NonNullable<PrinterStatus['zebra']> | undefined {
  const lines = [...text.matchAll(/\x02([^\x03]*)\x03/g)].map((m) => m[1]!.split(','));
  if (lines.length < 2 || lines[0]!.length < 12 || lines[1]!.length < 9) return undefined;
  const [l1, l2] = lines as [string[], string[]];
  const flag = (v: string | undefined) => v?.trim() === '1';
  const paperOut = flag(l1[1]), paused = flag(l1[2]), bufferFull = flag(l1[5]);
  const underTemperature = flag(l1[10]), overTemperature = flag(l1[11]);
  const headUp = flag(l2[2]), ribbonOut = flag(l2[3]);
  const problems = [
    paperOut && 'Out of media', paused && 'Paused', headUp && 'Print head open', ribbonOut && 'Out of ribbon',
    overTemperature && 'Print head too hot', underTemperature && 'Print head too cold', bufferFull && 'Buffer full',
  ].filter(Boolean) as string[];
  return {
    ready: problems.length === 0, paperOut, paused, headUp, ribbonOut, overTemperature, underTemperature, bufferFull,
    labelsRemaining: Number(l2[8]) || 0, formatsInBuffer: Number(l1[4]) || 0, problems,
  };
}

/** Connect (and, for ZPL, ask for host status). Always resolves. */
export function probePrinter(host: string, port = 9100, language: 'zpl' | 'other' = 'zpl', timeoutMs = 4000): Promise<PrinterStatus> {
  if (typeof host !== 'string' || !host || !Number.isInteger(port) || port < 1 || port > 65535) {
    return Promise.resolve({ reachable: false, error: 'A valid host and port (1–65535) are required' });
  }
  return new Promise((resolve) => {
    const started = Date.now();
    let buf = '';
    let connected = false;
    let done = false;
    const socket = connect({ host, port });
    const finish = (s: PrinterStatus) => { if (!done) { done = true; socket.destroy(); resolve(s); } };
    const latencyMs = () => Date.now() - started;
    socket.setTimeout(timeoutMs, () => {
      if (!connected) return finish({ reachable: false, error: `Connection to ${host}:${port} timed out` });
      const zebra = parseZebraHostStatus(buf);
      finish({ reachable: true, latencyMs: latencyMs(), zebra, error: zebra ? undefined : 'Connected, but the printer did not answer ~HS' });
    });
    socket.once('error', (e) => finish({ reachable: false, error: e.message }));
    socket.once('connect', () => {
      connected = true;
      if (language !== 'zpl') return finish({ reachable: true, latencyMs: latencyMs() });
      socket.write('~HS');
    });
    socket.on('data', (d) => {
      buf += d.toString('latin1');
      if ((buf.match(/\x03/g)?.length ?? 0) >= 3) finish({ reachable: true, latencyMs: latencyMs(), zebra: parseZebraHostStatus(buf) });
    });
  });
}
