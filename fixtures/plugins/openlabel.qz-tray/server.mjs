// Server entry of the QZ Tray plugin: serves the public certificate and RSA-signs the
// digests QZ Tray hands out (the same contract as QZ's sample signing servers). The
// private key lives in this plugin's settings (secret, stored 0600, never returned by
// the API) — set certificate + privateKey under Plugins → QZ Tray printing → Settings.
import { createPrivateKey, createSign } from 'node:crypto';
import { readFileSync } from 'node:fs';

// Upgrade shim: deployments that pointed the old built-in integration at env files keep
// working — plugin settings win, the OPENLABEL_QZ_* file env vars are the fallback.
const envPem = (path) => {
  if (!path) return undefined;
  try { return readFileSync(path, 'utf8'); } catch { return undefined; }
};
const configuredCert = (ctx) => {
  const v = ctx.config.get('certificate');
  return (typeof v === 'string' && v.trim()) ? v : envPem(process.env.OPENLABEL_QZ_CERTIFICATE_PATH);
};

const DIGEST_HEX = { SHA1: 40, SHA256: 64, SHA512: 128 };

export function activate(ctx) {
  let key;
  let keyPem;
  const currentKey = () => {
    const configured = ctx.config.get('privateKey');
    const pem = (typeof configured === 'string' && configured.trim()) ? configured : envPem(process.env.OPENLABEL_QZ_PRIVATE_KEY_PATH);
    if (typeof pem !== 'string' || !pem.trim()) return undefined;
    if (pem !== keyPem) {
      keyPem = pem;
      try { key = createPrivateKey(pem); }
      catch { key = undefined; }
    }
    return key;
  };
  ctx.config.onChange(() => { key = undefined; keyPem = undefined; });

  // (Plugin route requests carry no HTTP method, so GET and POST get separate handlers.)
  const sign = (fromQuery) => (req, reply) => {
    const k = currentKey();
    if (!k) throw ctx.error(503, 'QZ signing is not configured (set the plugin\u2019s privateKey in Plugins \u2192 Settings)');
    const source = (fromQuery ? req.query : req.body) ?? {};
    const request = typeof source.request === 'string' ? source.request : typeof source.data === 'string' ? source.data : '';
    const alg = typeof source.alg === 'string' ? source.alg.toUpperCase() : 'SHA512';
    const expected = DIGEST_HEX[alg];
    if (!expected) throw ctx.error(400, `Unsupported alg '${alg}' (use SHA1, SHA256 or SHA512)`);
    if (!new RegExp(`^[0-9a-fA-F]{${expected}}$`).test(request)) {
      throw ctx.error(400, `request must be a ${expected}-character hex ${alg} digest`);
    }
    const signer = createSign(`RSA-${alg}`);
    signer.update(request);
    reply.type('text/plain; charset=utf-8');
    return signer.sign(k, 'base64');
  };

  ctx.routes.register([
    {
      method: 'GET', path: '/cert', role: 'operator',
      handler: (req, reply) => {
        const cert = configuredCert(ctx);
        if (!cert) throw ctx.error(404, 'No QZ certificate configured (set the plugin\u2019s certificate in Plugins \u2192 Settings)');
        reply.type('text/plain; charset=utf-8');
        return cert;
      },
    },
    { method: 'GET', path: '/sign', role: 'operator', handler: sign(true) },
    { method: 'POST', path: '/sign', role: 'operator', handler: sign(false) },
  ]);
  ctx.logger.info('QZ Tray signing routes registered (/cert, /sign)');
}
