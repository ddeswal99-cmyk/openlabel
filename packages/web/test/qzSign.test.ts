/** QZ client-side signing (WebCrypto): signatures must verify as SHA512withRSA/SHA1withRSA. */
import { createVerify, generateKeyPairSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { bytesToBase64, pemToDer, signWithPrivateKeyPem } from '../src/qzSign.js';

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const keyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const toSign = 'a'.repeat(128); // a SHA-512 hex digest, as QZ Tray hands out

const verify = (alg: string, data: string, sig: string) => {
  const v = createVerify(`RSA-${alg}`);
  v.update(data);
  return v.verify(publicKey, sig, 'base64');
};

describe('QZ WebCrypto signing', () => {
  it('signs SHA512withRSA verifiable with the public key', async () => {
    const sig = await signWithPrivateKeyPem(keyPem, toSign, 'SHA512');
    expect(sig).toMatch(/^[A-Za-z0-9+/=]+$/);
    expect(verify('SHA512', toSign, sig)).toBe(true);
    expect(verify('SHA512', toSign + 'x', sig)).toBe(false);
  });
  it('signs SHA1withRSA for QZ Tray 2.0 compatibility', async () => {
    const sig = await signWithPrivateKeyPem(keyPem, 'b'.repeat(40), 'SHA1');
    expect(verify('SHA1', 'b'.repeat(40), sig)).toBe(true);
  });
  it('rejects garbage PEMs instead of returning a bogus signature', async () => {
    await expect(signWithPrivateKeyPem('not a pem', toSign)).rejects.toThrow(/PEM|import/i);
    expect(() => pemToDer('-----BEGIN PRIVATE KEY-----\n!!!\n-----END PRIVATE KEY-----')).toThrow();
  });
  it('bytesToBase64 matches Buffer', () => {
    const bytes = Uint8Array.from({ length: 5000 }, (_, i) => i % 251);
    expect(bytesToBase64(bytes)).toBe(Buffer.from(bytes).toString('base64'));
  });
});
