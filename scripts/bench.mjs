// Usage (Linux): node scripts/bench.mjs <label> <port> <command> [args...]
//   e.g. node scripts/bench.mjs binary 3600 release/openlabel serve   (SKIP_PNG=1 to skip raster)
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';

const [label, port, cmd, ...args] = process.argv.slice(2);
const child = spawn(cmd, args, { stdio: 'ignore', env: { ...process.env, PORT: port } });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rssMB = () => {
  const s = readFileSync(`/proc/${child.pid}/status`, 'utf8');
  return +(Number(/VmRSS:\s+(\d+)/.exec(s)[1]) / 1024).toFixed(1);
};
const cpuS = () => {
  const f = readFileSync(`/proc/${child.pid}/stat`, 'utf8').split(') ')[1].split(' ');
  return (Number(f[11]) + Number(f[12])) / 100; // utime+stime in clock ticks
};
const base = `http://127.0.0.1:${port}`;
for (let i = 0; i < 100; i++) { try { await fetch(`${base}/health`); break; } catch { await sleep(50); } }
const t0 = Date.now();
await sleep(1500);
const idle = rssMB(), cpuStart = cpuS();

const doc = JSON.parse((await (await fetch(`${base}/api/templates/sscc-pallet`)).text()));
doc.page.columns = 2; doc.page.rows = 3;
const record = { sscc: '123456789012345675', gtin: '95011015300038', batch: 'B1', expiry: '261231', expiry_label: '2026-12-31' };
const run = async (format, n) => {
  const t = performance.now();
  for (let i = 0; i < n; i++) {
    const res = await fetch(`${base}/api/render`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ document: doc, format, record: { ...record, batch: `B${i % 20}` } }) });
    await res.arrayBuffer();
    if (!res.ok) throw new Error(`${format} ${res.status}`);
  }
  return +((performance.now() - t) / n).toFixed(2);
};
const svgMs = await run('svg', 300);
const zplMs = await run('zpl', 300);
const pngMs = process.env.SKIP_PNG ? 0 : await run('png', 60);
const peak = rssMB();
const cpu = +(cpuS() - cpuStart).toFixed(2);
await sleep(3000);
const settled = rssMB();
console.log(JSON.stringify({ label, startupMs: t0, idleMB: idle, peakMB: peak, settledMB: settled, svgMs, zplMs, pngMs, cpuSeconds: cpu }));
child.kill();
