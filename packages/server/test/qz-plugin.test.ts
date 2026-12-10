/** QZ Tray as a plugin: signing routes, secret config, declarative transport, assets. */
import { createHash, generateKeyPairSync, verify as cryptoVerify } from 'node:crypto';
import { cpSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { PLUGIN_API_VERSION } from '@openlabel/plugin-api';
import { OPENLABEL_VERSION, buildServer, doctorPlugin } from '../src/index.js';

const dirs: string[] = [];
const tmp = () => { const d = mkdtempSync(join(tmpdir(), 'openlabel-qzp-')); dirs.push(d); return d; };
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

const FIXTURE = new URL('../../../fixtures/plugins/openlabel.qz-tray/', import.meta.url);
const TOKENS = { v: { role: 'viewer', name: 'vera' }, o: { role: 'operator', name: 'otto' }, a: { role: 'admin', name: 'ada' } } as const;

function serverWithPlugin() {
  const dataDir = tmp();
  cpSync(FIXTURE, join(dataDir, 'plugins', 'openlabel.qz-tray'), { recursive: true });
  const app = buildServer({ dataDir, tokens: TOKENS as never });
  const call = (method: 'GET' | 'POST', url: string, token = 'a', payload?: unknown) =>
    app.inject({ method, url, payload: payload as never, headers: { authorization: `Bearer ${token}` } });
  return { app, call };
}

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const KEY_PEM = privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;
const CERT_PEM = '-----BEGIN CERTIFICATE-----\nFAKE-CERT-FOR-TEST\n-----END CERTIFICATE-----';
const sha512hex = createHash('sha512').update('to-sign').digest('hex');
const sha1hex = createHash('sha1').update('to-sign').digest('hex');

describe('QZ Tray plugin', () => {
  it('the fixture manifest is clean and declares a print transport', async () => {
    const report = await doctorPlugin(new URL('.', FIXTURE).pathname, { version: OPENLABEL_VERSION, apiVersion: PLUGIN_API_VERSION }, { run: false });
    expect(report.errors, report.errors.join('; ')).toEqual([]);
    const { app, call } = serverWithPlugin();
    const contrib = (await call('GET', '/api/plugins/contributions', 'v')).json();
    expect(contrib.printTransports).toEqual([{ id: 'openlabel.qz-tray:qz', label: 'QZ Tray', pluginId: 'openlabel.qz-tray', pluginVersion: '1.0.0' }]);
    // Browser asset is served; the server entry never is.
    const web = await app.inject({ url: '/plugin-assets/openlabel.qz-tray/web.mjs' });
    expect(web.statusCode).toBe(200);
    expect(web.body).toContain('QZ Tray transport registered');
    expect((await app.inject({ url: '/plugin-assets/openlabel.qz-tray/server.mjs' })).statusCode).toBe(404);
    await app.close();
  });

  it('cert/sign refuse until configured, then sign verifiably; the key stays write-only', async () => {
    const { app, call } = serverWithPlugin();
    expect((await call('GET', '/api/plugins/openlabel.qz-tray/cert', 'o')).statusCode).toBe(404);
    expect((await call('POST', '/api/plugins/openlabel.qz-tray/sign', 'o', { request: sha512hex })).statusCode).toBe(503);

    const saved = await call('POST', '/api/plugins/config', 'a', { id: 'openlabel.qz-tray', values: { certificate: CERT_PEM, privateKey: KEY_PEM } });
    expect(saved.json()).toMatchObject({ secretsSet: ['privateKey'] });
    expect(JSON.stringify(saved.json())).not.toContain('PRIVATE KEY');
    const view = (await call('GET', '/api/plugins/config?id=openlabel.qz-tray', 'a')).json();
    expect(view.values.certificate).toBe(CERT_PEM);
    expect(view.values).not.toHaveProperty('privateKey');
    expect(view.secretsSet).toEqual(['privateKey']);

    const cert = await call('GET', '/api/plugins/openlabel.qz-tray/cert', 'o');
    expect(cert.statusCode).toBe(200);
    expect(cert.body).toBe(CERT_PEM);
    expect(cert.headers['content-type']).toContain('text/plain');
    // Operator+ only, like the old core endpoints.
    expect((await call('GET', '/api/plugins/openlabel.qz-tray/cert', 'v')).statusCode).toBe(403);
    expect((await call('POST', '/api/plugins/openlabel.qz-tray/sign', 'v', { request: sha512hex })).statusCode).toBe(403);

    const signed = await call('POST', '/api/plugins/openlabel.qz-tray/sign', 'o', { request: sha512hex });
    expect(signed.statusCode, signed.body).toBe(200);
    expect(cryptoVerify('RSA-SHA512', Buffer.from(sha512hex), publicKey, Buffer.from(signed.body.trim(), 'base64'))).toBe(true);

    const signedGet = await call('GET', `/api/plugins/openlabel.qz-tray/sign?request=${sha1hex}&alg=SHA1`, 'o');
    expect(signedGet.statusCode, signedGet.body).toBe(200);
    expect(cryptoVerify('RSA-SHA1', Buffer.from(sha1hex), publicKey, Buffer.from(signedGet.body.trim(), 'base64'))).toBe(true);

    expect((await call('POST', '/api/plugins/openlabel.qz-tray/sign', 'o', { request: 'xyz' })).statusCode).toBe(400);
    expect((await call('POST', '/api/plugins/openlabel.qz-tray/sign', 'o', { request: sha512hex, alg: 'MD5' })).statusCode).toBe(400);
    // The old core endpoints are gone.
    expect((await app.inject({ url: '/api/qz/cert', headers: { authorization: 'Bearer o' } })).statusCode).toBe(404);
    await app.close();
  });

  it('falls back to OPENLABEL_QZ_* env files when plugin settings are empty (upgrade shim)', async () => {
    const dir = tmp();
    const certFile = join(dir, 'override.crt');
    const keyFile = join(dir, 'qz-key.pem');
    writeFileSync(certFile, CERT_PEM);
    writeFileSync(keyFile, KEY_PEM);
    process.env.OPENLABEL_QZ_CERTIFICATE_PATH = certFile;
    process.env.OPENLABEL_QZ_PRIVATE_KEY_PATH = keyFile;
    try {
      const { app, call } = serverWithPlugin();
      expect((await call('GET', '/api/plugins/openlabel.qz-tray/cert', 'o')).body).toBe(CERT_PEM);
      const signed = await call('POST', '/api/plugins/openlabel.qz-tray/sign', 'o', { request: sha512hex });
      expect(signed.statusCode, signed.body).toBe(200);
      expect(cryptoVerify('RSA-SHA512', Buffer.from(sha512hex), publicKey, Buffer.from(signed.body.trim(), 'base64'))).toBe(true);
      await app.close();
    } finally {
      delete process.env.OPENLABEL_QZ_CERTIFICATE_PATH;
      delete process.env.OPENLABEL_QZ_PRIVATE_KEY_PATH;
    }
  });
});
