// Core entry of the Inspection seal example plugin. Runs in the server and in the designer
// (browser): it must be plain, synchronous, dependency-free ESM and reach the host only via ctx.

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

/** Draw the seal into the object's box. All lengths are output pixels (env.box, env.mm). */
function renderSeal(o, env) {
  const { x, y, w, h } = env.box;
  const n = env.num;
  const cx = x + w / 2, cy = y + h / 2;
  const r = Math.min(w, h) / 2;
  const ink = env.ink(o.color || '#000000');
  const paper = env.ink('#ffffff', '#ffffff');
  const solid = o.style === 'solid';
  const rings = clamp(Math.round(Number(o.rings) || 2), 1, 4);
  const sw = Math.max(1, r * 0.05);
  const out = [];
  if (solid) out.push(`<circle cx="${n(cx)}" cy="${n(cy)}" r="${n(r)}" fill="${ink}"/>`);
  const fg = solid ? paper : ink;
  for (let i = 0; i < rings; i++) {
    const rr = r - sw / 2 - i * sw * 2.2;
    if (rr <= sw) break;
    out.push(`<circle cx="${n(cx)}" cy="${n(cy)}" r="${n(rr)}" fill="none" stroke="${fg}" stroke-width="${n(sw)}"/>`);
  }
  const inner = r - rings * sw * 2.2;
  const caption = env.text(o.caption ?? '');
  const sub = env.text(o.subcaption ?? '');
  // Fit the caption to the inner circle's width (0.58 em per glyph, bold sans).
  const fit = (s, max) => Math.min(max, (inner * 1.6) / Math.max(1, s.length * 0.62));
  const fs = fit(caption, inner * 0.36);
  const fs2 = fit(sub, inner * 0.26);
  const check = o.check !== false;
  const top = cy - (check ? inner * 0.1 : inner * 0.2);
  if (check) {
    const s = inner * 0.32;
    out.push(`<path d="M${n(cx - s)} ${n(top - s * 0.9)}l${n(s * 0.7)} ${n(s * 0.7)} ${n(s * 1.3)}-${n(s * 1.4)}" fill="none" stroke="${fg}" stroke-width="${n(sw * 1.6)}" stroke-linecap="round" stroke-linejoin="round"/>`);
  }
  if (caption) out.push(`<text x="${n(cx)}" y="${n(top + fs * 0.9)}" font-family="Arial" font-weight="700" font-size="${n(fs)}" text-anchor="middle" fill="${fg}">${env.esc(caption)}</text>`);
  if (sub) out.push(`<text x="${n(cx)}" y="${n(top + fs * 0.9 + fs2 * 1.3)}" font-family="Arial" font-size="${n(fs2)}" text-anchor="middle" fill="${fg}">${env.esc(sub)}</text>`);
  return out.join('');
}

export function activate(ctx) {
  ctx.objectTypes.register('seal', {
    render: renderSeal,
    validate: (o) => (typeof o.caption === 'string' && !o.caption.trim() && !(o.subcaption ?? '').trim() ? ['Seal needs a caption or a second line'] : []),
  });
  ctx.logger.info(`seal renderer registered (${ctx.host.runtime})`);
}
