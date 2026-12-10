/**
 * Client-side QZ signing with WebCrypto — the modern equivalent of the jsrsasign-based
 * sign-message.js sample (SHA512withRSA over the data QZ Tray hands us). No third-party
 * crypto library needed: RSASSA-PKCS1-v1_5 signing is built into every browser.
 * NOTE: signing with a private key held in the browser is demo/dev only; production
 * setups should sign on the server (see the signing-server mode in qz.ts).
 */

export type QzSignAlgorithm = 'SHA512' | 'SHA256' | 'SHA1';

const HASH: Record<QzSignAlgorithm, string> = { SHA512: 'SHA-512', SHA256: 'SHA-256', SHA1: 'SHA-1' };

export function bytesToBase64(bytes: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

/** PEM block (any label) → DER bytes. */
export function pemToDer(pem: string): Uint8Array {
  const body = pem.split(/\r?\n/).filter((l) => l.trim() && !l.includes('-----')).join('').trim();
  if (!body || !pem.includes('-----BEGIN')) throw new Error('No PEM block found (expected a -----BEGIN … KEY----- block)');
  const bin = atob(body);
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

const keyCache = new Map<string, Map<string, CryptoKey>>();

async function importPrivateKey(pem: string, algorithm: QzSignAlgorithm): Promise<CryptoKey> {
  if (!globalThis.crypto?.subtle) throw new Error('WebCrypto is unavailable in this browser context (needs HTTPS or localhost) — use signing-server mode instead');
  let byAlg = keyCache.get(pem);
  if (!byAlg) { byAlg = new Map(); keyCache.set(pem, byAlg); }
  const cached = byAlg.get(algorithm);
  if (cached) return cached;
  const der = pemToDer(pem);
  const formats = pem.includes('BEGIN RSA PRIVATE KEY') ? ['pkcs1', 'pkcs8'] : ['pkcs8', 'pkcs1'];
  let lastError: unknown;
  for (const format of formats) {
    try {
      const key = await crypto.subtle.importKey(format as 'pkcs8', der as BufferSource, { name: 'RSASSA-PKCS1-v1_5', hash: HASH[algorithm] }, false, ['sign']);
      byAlg.set(algorithm, key);
      return key;
    } catch (e) { lastError = e; }
  }
  throw new Error(`Could not import the private key (expected an RSA PKCS#8 PEM — "BEGIN PRIVATE KEY"): ${lastError instanceof Error ? lastError.message : String(lastError)}`);
}

/** Sign `toSign` (the hex digest string QZ Tray provides) → base64 signature. */
export async function signWithPrivateKeyPem(pem: string, toSign: string, algorithm: QzSignAlgorithm = 'SHA512'): Promise<string> {
  const key = await importPrivateKey(pem, algorithm);
  const sig = await crypto.subtle.sign({ name: 'RSASSA-PKCS1-v1_5', hash: HASH[algorithm] }, key, new TextEncoder().encode(toSign));
  return bytesToBase64(new Uint8Array(sig));
}
