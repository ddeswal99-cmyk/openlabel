/** QZ Tray signing endpoints: cert serving and RSA signatures over QZ digests. */
import { createHash, createVerify, generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildServer } from '../src/index.js';

const dirs: string[] = [];
const tmp = () => { const d = mkdtempSync(join(tmpdir(), 'openlabel-qz-')); dirs.push(d); return d; };
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

const local = { remoteAddress: '127.0.0.1' };
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const keyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const CERT = '-----BEGIN CERTIFICATE-----\nZm9v\n-----END CERTIFICATE-----\n';

const sha512hex = createHash('sha512').update('payload').digest('hex');
const sha1hex = createHash('sha1').update('payload').digest('hex');

const configured = () => buildServer({ dataDir: tmp(), qzPrivateKey: keyPem, qzCertificate: CERT });

describe('QZ signing endpoints', () => {
  it('serves the configured certificate as text/plain', async () => {
    const app = configured();
    const res = await app.inject({ url: '/api/qz/cert', ...local });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('text/plain');
    expect(res.body).toBe(CERT);
    await app.close();
  });
  it('signs a SHA-512 digest (POST) that verifies with the public key', async () => {
    const app = configured();
    const res = await app.inject({ method: 'POST', url: '/api/qz/sign', payload: { request: sha512hex }, ...local });
    expect(res.statusCode).toBe(200);
    const v = createVerify('RSA-SHA512');
    v.update(sha512hex);
    expect(v.verify(publicKey, res.body.trim(), 'base64')).toBe(true);
    await app.close();
  });
  it('signs via GET with alg=SHA1', async () => {
    const app = configured();
    const res = await app.inject({ url: `/api/qz/sign?request=${sha1hex}&alg=SHA1`, ...local });
    expect(res.statusCode).toBe(200);
    const v = createVerify('RSA-SHA1');
    v.update(sha1hex);
    expect(v.verify(publicKey, res.body.trim(), 'base64')).toBe(true);
    await app.close();
  });
  it('refuses malformed digests and algorithms', async () => {
    const app = configured();
    expect((await app.inject({ method: 'POST', url: '/api/qz/sign', payload: { request: 'xyz' }, ...local })).statusCode).toBe(400);
    expect((await app.inject({ method: 'POST', url: '/api/qz/sign', payload: { request: sha512hex, alg: 'MD5' }, ...local })).statusCode).toBe(400);
    await app.close();
  });
  it('reports 404/503 cleanly when not configured', async () => {
    const app = buildServer({ dataDir: tmp() });
    expect((await app.inject({ url: '/api/qz/cert', ...local })).statusCode).toBe(404);
    expect((await app.inject({ method: 'POST', url: '/api/qz/sign', payload: { request: sha512hex }, ...local })).statusCode).toBe(503);
    await app.close();
  });
});
