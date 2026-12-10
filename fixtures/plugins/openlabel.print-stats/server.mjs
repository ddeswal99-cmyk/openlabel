// Server entry of the Print stats example plugin. Uses only ctx and node: built-ins.
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export function activate(ctx) {
  const file = join(ctx.dataDir, 'stats.json');
  let stats = { total: 0, byDocument: {}, failures: 0, since: new Date().toISOString() };
  try { stats = { ...stats, ...JSON.parse(readFileSync(file, 'utf8')) }; } catch { /* first run */ }
  const save = () => writeFileSync(file, JSON.stringify(stats, null, 2));

  ctx.events.on('print:after', (e) => {
    if (e.reprint && !ctx.config.get('countReprints')) return;
    stats.total += e.labels;
    stats.byDocument[e.documentId] = (stats.byDocument[e.documentId] ?? 0) + e.labels;
    save();
  });
  ctx.events.on('print:failed', () => { stats.failures += 1; save(); });

  const summary = () => {
    const top = Object.entries(stats.byDocument).sort((a, b) => b[1] - a[1]).slice(0, ctx.config.get('topN'));
    return { title: ctx.config.get('title'), total: stats.total, failures: stats.failures, since: stats.since, top };
  };

  ctx.routes.register([
    { method: 'GET', path: '/summary', handler: () => summary() },
    { method: 'GET', path: '/documents/:id', handler: (req) => ({ id: req.params.id, labels: stats.byDocument[req.params.id] ?? 0 }) },
    {
      method: 'GET', path: '/export', role: 'operator',
      handler: (req, reply) => {
        const key = ctx.config.get('exportKey');
        if (!key) throw ctx.error(409, 'Set exportKey in the plugin settings first');
        if (req.query.key !== key) throw ctx.error(403, 'Wrong key');
        reply.type('text/csv; charset=utf-8');
        return ['document,labels', ...Object.entries(stats.byDocument).map(([d, n]) => `${d},${n}`)].join('\n');
      },
    },
    {
      method: 'POST', path: '/reset', role: 'admin',
      handler: (req) => {
        stats = { total: 0, byDocument: {}, failures: 0, since: new Date().toISOString() };
        save();
        ctx.audit.record('reset', `by ${req.user ?? 'unknown'}`);
        return { reset: true };
      },
    },
  ]);

  // Other plugins can read the numbers without HTTP.
  ctx.services.register('print-stats', { summary });
  ctx.config.onChange((key) => ctx.logger.info(`setting ${key} changed`));
  ctx.logger.info(`counting prints (stored in ${file})`);
}
