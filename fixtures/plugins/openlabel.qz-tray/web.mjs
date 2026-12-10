// Browser entry (main.core) of the QZ Tray plugin: registers the "qz" print transport
// with the designer. Runs only in the browser (the same file is activated by the server
// and CLI core hosts, where it must do nothing). Settings live in this browser's
// localStorage under the same key the built-in QZ integration used, so existing
// configurations carry over; the old core URLs /api/qz/cert|sign are migrated to this
// plugin's routes. The qz-tray.js connector library (LGPL-2.1, QZ Industries) ships
// alongside this file and is imported lazily on first use.
const SETTINGS_KEY = 'openlabel:qz';
const CERT_URL = '/api/plugins/openlabel.qz-tray/cert';
const SIGN_URL = '/api/plugins/openlabel.qz-tray/sign';
const HASH = { SHA512: 'SHA-512', SHA256: 'SHA-256', SHA1: 'SHA-1' };

const DEMO_CHAIN_PEM = "-----BEGIN CERTIFICATE-----\nMIIE9TCCAt2gAwIBAgIQNzkyMDI0MTIyMDE5MDI0NDANBgkqhkiG9w0BAQsFADCB\nmDELMAkGA1UEBhMCVVMxCzAJBgNVBAgMAk5ZMRswGQYDVQQKDBJRWiBJbmR1c3Ry\naWVzLCBMTEMxGzAZBgNVBAsMElFaIEluZHVzdHJpZXMsIExMQzEZMBcGA1UEAwwQ\ncXppbmR1c3RyaWVzLmNvbTEnMCUGCSqGSIb3DQEJARYYc3VwcG9ydEBxemluZHVz\ndHJpZXMuY29tMB4XDTI0MTIyMDE5MDI0NFoXDTI5MTIyMDE4NTMxOVowga4xFjAU\nBgNVBAYMDVVuaXRlZCBTdGF0ZXMxCzAJBgNVBAgMAk5ZMRIwEAYDVQQHDAlDYW5h\nc3RvdGExGzAZBgNVBAoMElFaIEluZHVzdHJpZXMsIExMQzEbMBkGA1UECwwSUVog\nSW5kdXN0cmllcywgTExDMRswGQYDVQQDDBJRWiBJbmR1c3RyaWVzLCBMTEMxHDAa\nBgkqhkiG9w0BCQEMDXN1cHBvcnRAcXouaW8wggEiMA0GCSqGSIb3DQEBAQUAA4IB\nDwAwggEKAoIBAQC+j6ewVhtLHbY3uBNgqNB5DSz+QX9Pz5Dm46bI9vt/Q1Q6BL8I\ndhaxT2PA1AY0fqQgkzlSrwqNCjWZcrNZRw/e54FGM8zf3azbHrQif6d7Wo1JK5oN\nkI3jdB54YVwHIAt6i3BcLIvyOHsPnrKjlpROz72Kx1kK5g0gLDuH5RYVM9KFK+HR\nfBc3JSfeg8nUkTqYJVzlT5AGRWPXeDWloqQqSyuB1t8DihNBReWyJHQ7a4yerLOI\nJ6N0jAlLDx9yt9UznAxnoO+7tKBfxCbNJerGfePMOwRKq0gx+r8M/FTrAoj+yc+T\nSOYtuY/VZ79HCTP/vLgm1pGyrta1we24fVezAgMBAAGjIzAhMB8GA1UdIwQYMBaA\nFJCmULeE1LnqX/IFhBN4ReipdVRcMA0GCSqGSIb3DQEBCwUAA4ICAQAMvfp931Zt\nPgfqGXSrsM+GAVBxcRVm14MyldWfRr+MVaFZ6cH7c+fSs8hUt2qNPwHrnpK9eev5\nMPUL27hjfiTPwv1ojLJ180aMO0ZAfPfnKeLO8uTzY7GiPQeGK7Qh39kX9XxEOidG\nrMwfllZ6jJReS0ZGaX8LUXhh9RHGSYJhxgyUV7clB/dJch8Bbcd+DOxwc1POUHx1\nwWExKkoWzHCCYNvqxLC9p1eO2Elz9J9ynDjXtCBl7lssnoSUKtahBCKgN5tYmZZK\nNErKPQpbYk5yTEK1gybxhup8i2sGEJXZ9HRJLAl0UxB+eCu1ExWv7eGbcbIZJbeh\nbwRf03fatsqzCQbGboLWtMQfcxHrEu+5MdZwOFx8i+c0c2WYad2MkkzGYHBVHPtY\no+PR61uIwJC2mNkPpX94CIFxSHyZumttyVKF4AhIPm9IMGTHaIr5M39zesQpVc7N\nVIgxmMuePBrLyh6vKvuqD7W3S2HWA/8IUX703tdhoXhv5lNo1j0oywSrrUkCvUvJ\nFjPS8+VUtVZNl7SVetQTexdcUwoADj6c1UwL9QWItskJ5Myesco3ZY0O+3QbgCuQ\nSRqN5D0qdaLNMdEwh1YekUp4i1jm0jzPzia+WvJrW1k1ZafV6ep+YkMBkC1SFYFw\n1Mdy+fYGyXlSn/Mvou//SSb0fUMIpXE9NA==\n-----END CERTIFICATE-----\n--START INTERMEDIATE CERT--\n-----BEGIN CERTIFICATE-----\nMIIFEjCCA/qgAwIBAgICEAAwDQYJKoZIhvcNAQELBQAwgawxCzAJBgNVBAYTAlVT\nMQswCQYDVQQIDAJOWTESMBAGA1UEBwwJQ2FuYXN0b3RhMRswGQYDVQQKDBJRWiBJ\nbmR1c3RyaWVzLCBMTEMxGzAZBgNVBAsMElFaIEluZHVzdHJpZXMsIExMQzEZMBcG\nA1UEAwwQcXppbmR1c3RyaWVzLmNvbTEnMCUGCSqGSIb3DQEJARYYc3VwcG9ydEBx\nemluZHVzdHJpZXMuY29tMB4XDTE1MDMwMjAwNTAxOFoXDTM1MDMwMjAwNTAxOFow\ngZgxCzAJBgNVBAYTAlVTMQswCQYDVQQIDAJOWTEbMBkGA1UECgwSUVogSW5kdXN0\ncmllcywgTExDMRswGQYDVQQLDBJRWiBJbmR1c3RyaWVzLCBMTEMxGTAXBgNVBAMM\nEHF6aW5kdXN0cmllcy5jb20xJzAlBgkqhkiG9w0BCQEWGHN1cHBvcnRAcXppbmR1\nc3RyaWVzLmNvbTCCAiIwDQYJKoZIhvcNAQEBBQADggIPADCCAgoCggIBANTDgNLU\niohl/rQoZ2bTMHVEk1mA020LYhgfWjO0+GsLlbg5SvWVFWkv4ZgffuVRXLHrwz1H\nYpMyo+Zh8ksJF9ssJWCwQGO5ciM6dmoryyB0VZHGY1blewdMuxieXP7Kr6XD3GRM\nGAhEwTxjUzI3ksuRunX4IcnRXKYkg5pjs4nLEhXtIZWDLiXPUsyUAEq1U1qdL1AH\nEtdK/L3zLATnhPB6ZiM+HzNG4aAPynSA38fpeeZ4R0tINMpFThwNgGUsxYKsP9kh\n0gxGl8YHL6ZzC7BC8FXIB/0Wteng0+XLAVto56Pyxt7BdxtNVuVNNXgkCi9tMqVX\nxOk3oIvODDt0UoQUZ/umUuoMuOLekYUpZVk4utCqXXlB4mVfS5/zWB6nVxFX8Io1\n9FOiDLTwZVtBmzmeikzb6o1QLp9F2TAvlf8+DIGDOo0DpPQUtOUyLPCh5hBaDGFE\nZhE56qPCBiQIc4T2klWX/80C5NZnd/tJNxjyUyk7bjdDzhzT10CGRAsqxAnsjvMD\n2KcMf3oXN4PNgyfpbfq2ipxJ1u777Gpbzyf0xoKwH9FYigmqfRH2N2pEdiYawKrX\n6pyXzGM4cvQ5X1Yxf2x/+xdTLdVaLnZgwrdqwFYmDejGAldXlYDl3jbBHVM1v+uY\n5ItGTjk+3vLrxmvGy5XFVG+8fF/xaVfo5TW5AgMBAAGjUDBOMB0GA1UdDgQWBBSQ\nplC3hNS56l/yBYQTeEXoqXVUXDAfBgNVHSMEGDAWgBQDRcZNwPqOqQvagw9BpW0S\nBkOpXjAMBgNVHRMEBTADAQH/MA0GCSqGSIb3DQEBCwUAA4IBAQAJIO8SiNr9jpLQ\neUsFUmbueoxyI5L+P5eV92ceVOJ2tAlBA13vzF1NWlpSlrMmQcVUE/K4D01qtr0k\ngDs6LUHvj2XXLpyEogitbBgipkQpwCTJVfC9bWYBwEotC7Y8mVjjEV7uXAT71GKT\nx8XlB9maf+BTZGgyoulA5pTYJ++7s/xX9gzSWCa+eXGcjguBtYYXaAjjAqFGRAvu\npz1yrDWcA6H94HeErJKUXBakS0Jm/V33JDuVXY+aZ8EQi2kV82aZbNdXll/R6iGw\n2ur4rDErnHsiphBgZB71C5FD4cdfSONTsYxmPmyUb5T+KLUouxZ9B0Wh28ucc1Lp\nrbO7BnjW\n-----END CERTIFICATE-----";
const DEMO_CERT_PEM = "-----BEGIN CERTIFICATE-----\nMIIECzCCAvOgAwIBAgIGAZfQaBiqMA0GCSqGSIb3DQEBCwUAMIGiMQswCQYDVQQG\nEwJVUzELMAkGA1UECAwCTlkxEjAQBgNVBAcMCUNhbmFzdG90YTEbMBkGA1UECgwS\nUVogSW5kdXN0cmllcywgTExDMRswGQYDVQQLDBJRWiBJbmR1c3RyaWVzLCBMTEMx\nHDAaBgkqhkiG9w0BCQEWDXN1cHBvcnRAcXouaW8xGjAYBgNVBAMMEVFaIFRyYXkg\nRGVtbyBDZXJ0MB4XDTI1MDcwMjEzMDkzMloXDTQ1MDcwMjEzMDkzMlowgaIxCzAJ\nBgNVBAYTAlVTMQswCQYDVQQIDAJOWTESMBAGA1UEBwwJQ2FuYXN0b3RhMRswGQYD\nVQQKDBJRWiBJbmR1c3RyaWVzLCBMTEMxGzAZBgNVBAsMElFaIEluZHVzdHJpZXMs\nIExMQzEcMBoGCSqGSIb3DQEJARYNc3VwcG9ydEBxei5pbzEaMBgGA1UEAwwRUVog\nVHJheSBEZW1vIENlcnQwggEiMA0GCSqGSIb3DQEBAQUAA4IBDwAwggEKAoIBAQCl\nQTTmnskZ6/mu6CgcQMPzgUAAF1lPZcG9QmUc8th3HEjq5tII3KXmFtbya1QtDIb5\n/RnqYyD29f0xrx9MKpzmUpuXidn3x12R+exrtYck8iqYBX0HEA9Bm2ZcutXVV7+Y\nvHRTVxk/O7P1FQgK+W/EWUiQwfEtDd9TYYUtfezliPioL/pt4oH3sf8U5sXyQ0wH\ngok17n8rXeS8HfQhjGmez7d0nwQc4SEXYaET7Ya4JmxOir1XM+NkHsxMT6szZ2OR\nxgP8glg3rwp+ljsmqWyuKLtIjTgXxhv8vnUcY5rzIFxarzHYDO+IJ7KnsMrf7Kw2\nwx/xnn3sbUhlMD4gKItHAgMBAAGjRTBDMBIGA1UdEwEB/wQIMAYBAf8CAQEwDgYD\nVR0PAQH/BAQDAgEGMB0GA1UdDgQWBBS2CsA8/d76UX5795pf7QA95AglCjANBgkq\nhkiG9w0BAQsFAAOCAQEARjWdJhEzeHY3Km0J5EkC7orvbA7dIE4lIu+vTOr0GP0B\nlFY2016fCE0ydNYWzyIZRXM8BwJpkA1vtYMtjMnVSb7xcd6NmrRn1E+iaV0sGPL1\nUUI6oL8YBrbigJ0cTMtffiyPsHghWbiVXuV+kfKAmGLoK5XN1Qb7QWwD0QJMg3bu\no7Nfct5zpRW7TLXi35IqdKnt9sRedeuvYuLVCUJm2h5aFkDXWO4XJXiEpdZdqBjc\nGDDuXrC2uaDN+O8sHD9fl7ozOn1jyZGsTWBeo5sjxAe0Jg+XuwV4MyK9wlcYvhGg\ncUGlHNkvoNcjUrVxFkNnu4CViq985UTbQpaPF/2GAQ==\n-----END CERTIFICATE-----";
const DEMO_KEY_PEM = "-----BEGIN PRIVATE KEY-----\nMIIEvAIBADANBgkqhkiG9w0BAQEFAASCBKYwggSiAgEAAoIBAQClQTTmnskZ6/mu\n6CgcQMPzgUAAF1lPZcG9QmUc8th3HEjq5tII3KXmFtbya1QtDIb5/RnqYyD29f0x\nrx9MKpzmUpuXidn3x12R+exrtYck8iqYBX0HEA9Bm2ZcutXVV7+YvHRTVxk/O7P1\nFQgK+W/EWUiQwfEtDd9TYYUtfezliPioL/pt4oH3sf8U5sXyQ0wHgok17n8rXeS8\nHfQhjGmez7d0nwQc4SEXYaET7Ya4JmxOir1XM+NkHsxMT6szZ2ORxgP8glg3rwp+\nljsmqWyuKLtIjTgXxhv8vnUcY5rzIFxarzHYDO+IJ7KnsMrf7Kw2wx/xnn3sbUhl\nMD4gKItHAgMBAAECggEAAp07rgpHX/yQsiZNljVshVF4MDxUP24uvDHLpxixjpt6\nwSc1ncCkj80sGefc5jcrCRXOI3FyJ1AOEjYZzt6AEtVFyIrgGCPx6REcjAqc4eAl\nziARlTohcLDYfpYmpU5hUFtOZURMWfI/Ponf0akRr2nHM4CpxRSwbrDx325b3vGE\n6vhISfcXYsiaUpHVrgY1ZTQ+GcLnYK9D6xYBbg9brU6dJ4O03mEPGUQoVpoV4D15\nBhSgkVmu9GF4iLO0eycc9ZOWRMc7iZPTkiX91bjblykNEERhFYk+nTguYQsG2L4f\nu7TA+9qHD8cJ3rYkmExXibMqZEgrQitX91987OLdQQKBgQDk0Nex5gEBBpNKfv3K\nsw4HF8pH8Iw8F/U/aimao0BEnGoLIz3AX8qyzJBkIXFGeuukSEIzo6mT9eog2prh\n3AE3y4Pi0VQaSoUNUvRrJ006RsJKX+Z08tCP8g9ltD81QE1wLit+RGOhAJLgUF0e\ncgkOmS4jiuvpBCb0Izb97QgTpQKBgQC44zrx3K8y/5vx2FcteNokDEnENwPkZM8u\npzo0DcvmCLV46C1oGSCQngFZdUn6q+eAZdR31i0Y9mefM5FW1Fpv5wwQLXr8ZCOY\noaAPiat5lngOCB8TXv0CXGmd/kr7VromG095oJ9Li8gkQTproBFPcrLsg8UPLAD0\nZp36ffO/ewKBgE4pdPTlH8Ss7VWOSb2bKpiLrOKkLhM9D96osiuLxqFpWOQTFr4H\nOuOW81/w+JPd227T7CFdr8jGQUMVycCLebMIhzXM0dDlUcv6YVnVJBFbKHVliwC6\nDTqOsmnIh6r2Gz3N17ebPvk5i/KqIRUMWUGuW89yXiHL9E6DVP6qoI6tAoGAMzNS\nLoqDxia9I+NaeRA/sL3qa7kkjcpRCcVru+CaN7DvuHTrpilXOFVZYFG31ABpEsig\nZzNbt8788TyRoi8agGTGlXBS37RHm0wfDE5+uyQtSQ18tZuXi2DWKteyIhppYIYt\noywVERG7sjaSHB3uzUahQBhZqRLxjL0iQK1CpCMCgYBJt+2JqhB7FCUZ68c72nhR\nQQTywL98NiCCBFD1G+KslM1/OXrfDeJssZBra5cVhLqdhB4XicuvJ37Pgua/EQRa\nDUXrn1ZGDj99Szgi/eaitHnYcW4drBNRMT4Mc6kh4zHdKONw0a7jsuiCV7J2dM48\n9K35eG6/L05j0bhzO/uEqQ==\n-----END PRIVATE KEY-----";

const DEFAULTS = {
  certMode: 'pem', certPem: DEMO_CHAIN_PEM, certUrl: CERT_URL,
  signMode: 'none', privateKeyPem: '', signUrl: SIGN_URL,
  algorithm: 'SHA512', host: 'localhost', backupPrinter: '', forceRaw: false, spool: false,
};

function loadSettings() {
  try {
    const parsed = JSON.parse(localStorage.getItem(SETTINGS_KEY) ?? '{}');
    const str = (v, fb) => (typeof v === 'string' ? v : fb);
    const s = {
      ...DEFAULTS,
      certMode: ['pem', 'url', 'none'].includes(parsed.certMode) ? parsed.certMode : DEFAULTS.certMode,
      certPem: str(parsed.certPem, DEMO_CHAIN_PEM),
      certUrl: str(parsed.certUrl, CERT_URL),
      signMode: ['local', 'server', 'none'].includes(parsed.signMode) ? parsed.signMode : 'none',
      privateKeyPem: str(parsed.privateKeyPem, ''),
      signUrl: str(parsed.signUrl, SIGN_URL),
      algorithm: ['SHA256', 'SHA1'].includes(parsed.algorithm) ? parsed.algorithm : 'SHA512',
      host: str(parsed.host, 'localhost'),
      backupPrinter: str(parsed.backupPrinter, ''),
      forceRaw: parsed.forceRaw === true,
      spool: parsed.spool === true,
    };
    // Migrate the pre-plugin core defaults to this plugin's own routes.
    if (s.certUrl === '/api/qz/cert') s.certUrl = CERT_URL;
    if (s.signUrl === '/api/qz/sign') s.signUrl = SIGN_URL;
    return s;
  } catch { return { ...DEFAULTS }; }
}

function saveSettings(s) {
  try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(s)); } catch { /* storage unavailable */ }
}

function bytesToBase64(bytes) {
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

function pemToDer(pem) {
  const body = pem.split(/\r?\n/).filter((l) => l.trim() && !l.includes('-----')).join('').trim();
  if (!body || !pem.includes('-----BEGIN')) throw new Error('No PEM block found (expected a -----BEGIN … KEY----- block)');
  const bin = atob(body);
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

const keyCache = new Map();
async function signWithPrivateKeyPem(pem, toSign, algorithm = 'SHA512') {
  if (!globalThis.crypto?.subtle) throw new Error('WebCrypto is unavailable in this browser context (needs HTTPS or localhost) — use signing-server mode instead');
  let byAlg = keyCache.get(pem);
  if (!byAlg) { byAlg = new Map(); keyCache.set(pem, byAlg); }
  let key = byAlg.get(algorithm);
  if (!key) {
    const der = pemToDer(pem);
    const formats = pem.includes('BEGIN RSA PRIVATE KEY') ? ['pkcs1', 'pkcs8'] : ['pkcs8', 'pkcs1'];
    let lastError;
    for (const format of formats) {
      try { key = await crypto.subtle.importKey(format, der, { name: 'RSASSA-PKCS1-v1_5', hash: HASH[algorithm] }, false, ['sign']); break; }
      catch (e) { lastError = e; }
    }
    if (!key) throw new Error(`Could not import the private key (expected an RSA PKCS#8 PEM — "BEGIN PRIVATE KEY"): ${lastError instanceof Error ? lastError.message : String(lastError)}`);
    byAlg.set(algorithm, key);
  }
  const sig = await crypto.subtle.sign({ name: 'RSASSA-PKCS1-v1_5', hash: HASH[algorithm] }, key, new TextEncoder().encode(toSign));
  return bytesToBase64(new Uint8Array(sig));
}

let qzPromise;
async function loadQz() {
  if (!qzPromise) {
    qzPromise = import(new URL('./qz-tray.js', import.meta.url).href).then(() => {
      const api = globalThis.qz;
      if (!api) throw new Error('QZ Tray library failed to initialise');
      return api;
    }).catch((e) => { qzPromise = undefined; throw e; });
  }
  return qzPromise;
}

function authHeadersFor(url) {
  let token = null;
  try { token = url.origin === location.origin ? localStorage.getItem('openlabel:token')?.trim() : null; } catch { /* storage unavailable */ }
  return token ? { authorization: `Bearer ${token}` } : {};
}

function timeoutSignal(ms) {
  return typeof AbortSignal !== 'undefined' && 'timeout' in AbortSignal ? AbortSignal.timeout(ms) : undefined;
}

async function signViaServer(signUrl, toSign, algorithm) {
  let url;
  try { url = new URL(signUrl, location.origin); }
  catch { throw new Error(`Invalid signing server URL: ${signUrl}`); }
  url.searchParams.set('request', toSign);
  url.searchParams.set('alg', algorithm);
  const res = await fetch(url, { cache: 'no-store', credentials: 'same-origin', headers: { accept: 'text/plain', ...authHeadersFor(url) }, signal: timeoutSignal(30_000) });
  const text = (await res.text()).trim();
  if (!res.ok) throw new Error(`Signing server HTTP ${res.status}${text ? `: ${text.slice(0, 160)}` : ''}`);
  let sig = text;
  if (sig.startsWith('{')) {
    try { sig = String(JSON.parse(sig).signature ?? sig); } catch { /* keep raw text */ }
  }
  sig = sig.replace(/\s+/g, '');
  if (!/^[A-Za-z0-9+/=]+$/.test(sig)) throw new Error('Signing server did not return a base64 signature');
  return sig;
}

function applySecurity(qz, s) {
  if (s.certMode === 'pem' && s.certPem.trim()) {
    const pem = s.certPem.trim();
    qz.security.setCertificatePromise(async () => pem);
  } else if (s.certMode === 'url' && s.certUrl.trim()) {
    const certUrl = s.certUrl.trim();
    qz.security.setCertificatePromise(async () => {
      const url = new URL(certUrl, location.origin);
      const res = await fetch(url, { cache: 'no-store', credentials: 'same-origin', headers: { accept: 'text/plain', ...authHeadersFor(url) }, signal: timeoutSignal(30_000) });
      if (!res.ok) throw new Error(`Certificate HTTP ${res.status}`);
      return res.text();
    });
  } else {
    qz.security.setCertificatePromise(async () => { throw new Error('No QZ certificate configured'); });
  }
  if (s.signMode === 'local') {
    if (!s.privateKeyPem.trim()) throw new Error('QZ signing mode is "local" but no private key is configured (certificate & signing settings above)');
    const pem = s.privateKeyPem;
    qz.security.setSignatureAlgorithm(s.algorithm);
    qz.security.setSignaturePromise(async (toSign) => signWithPrivateKeyPem(pem, toSign, s.algorithm));
  } else if (s.signMode === 'server') {
    if (!s.signUrl.trim()) throw new Error('QZ signing mode is "server" but no sign URL is configured');
    const { signUrl, algorithm } = s;
    qz.security.setSignatureAlgorithm(algorithm);
    qz.security.setSignaturePromise(async (toSign) => signViaServer(signUrl, toSign, algorithm));
  } else {
    qz.security.setSignaturePromise(async () => '');
  }
}

let connectPromise;
let connectKey = '';
let connectGen = 0;
let appliedSecurityKey = '';
const securityKey = (s) => JSON.stringify([s.certMode, s.certPem, s.certUrl, s.signMode, s.privateKeyPem, s.signUrl, s.algorithm, s.host]);

function withTimeout(p, ms, message) {
  return Promise.race([p, new Promise((_, reject) => setTimeout(() => reject(new Error(message)), ms))]);
}

async function ensureConnected(s) {
  const qz = await loadQz();
  const key = securityKey(s);
  const gen0 = connectGen;
  for (;;) {
    if (connectGen !== gen0) throw new Error('QZ connection cancelled (disconnected)');
    const cur = connectPromise;
    if (cur && connectKey === key) {
      const joinedGen = connectGen;
      const joinedQz = await cur;
      if (joinedGen !== connectGen) throw new Error('QZ connection cancelled (disconnected)');
      return joinedQz;
    }
    if (cur) { await cur.catch(() => undefined); continue; }
    break;
  }
  if (qz.websocket.isActive() && key === appliedSecurityKey) return qz;
  connectKey = key;
  const gen = ++connectGen;
  const attempt = (async () => {
    if (qz.websocket.isActive()) {
      await qz.websocket.disconnect().catch(() => undefined);
      appliedSecurityKey = '';
    }
    applySecurity(qz, s);
    appliedSecurityKey = key;
    try {
      const rawHost = s.host.trim() || 'localhost';
      let host = rawHost.replace(/\/.*$/, '');
      let usingSecure;
      if (/^(https|wss):\/\//i.test(rawHost)) { usingSecure = true; host = rawHost.replace(/^(?:\w+:)?\/\/([^/]+).*/i, '$1'); }
      else if (/^(ws|http):\/\//i.test(rawHost)) { usingSecure = false; host = rawHost.replace(/^(?:\w+:)?\/\/([^/]+).*/i, '$1'); }
      host = host.replace(/:\d+$/, '');
      await withTimeout(
        qz.websocket.connect({ host, retries: 1, delay: 1, ...(usingSecure !== undefined ? { usingSecure } : {}) }),
        15_000,
        'Connection timed out — click Allow in QZ Tray if prompted, then Connect again',
      );
    } catch (e) {
      appliedSecurityKey = '';
      const raw = e instanceof Error ? e.message : String(e);
      const hint = /blocked|closed|timed out/i.test(raw)
        ? ' QZ Tray may be waiting for you to Allow this site/certificate in its window (or it rejected the certificate) — approve it there, or configure your own certificate in Settings, then Connect again.'
        : '';
      throw new Error(`Could not connect to QZ Tray at ${s.host || 'localhost'} — is QZ Tray running on this computer? (https://qz.io/download) ${raw}.${hint}`);
    }
    return qz;
  })();
  connectPromise = attempt;
  try {
    const conn = await attempt;
    if (gen !== connectGen) {
      if (connectPromise === attempt) {
        await conn.websocket.disconnect().catch(() => undefined);
        appliedSecurityKey = '';
      }
      throw new Error('QZ connection cancelled (disconnected)');
    }
    return conn;
  } finally {
    if (connectPromise === attempt) { connectPromise = undefined; connectKey = ''; }
  }
}

const settingsNow = () => loadSettings();

async function disconnect() {
  connectGen++;
  connectPromise = undefined;
  connectKey = '';
  const qz = await loadQz().catch(() => undefined);
  appliedSecurityKey = '';
  if (qz) await qz.websocket.disconnect().catch(() => undefined);
}

function launchTray() {
  try { window.location.assign('qz:launch'); } catch { /* browser refused the protocol jump */ }
}

async function listPrinters(s) {
  const qz = await ensureConnected(s);
  const found = await withTimeout(qz.printers.find(), 20_000, 'Printer list timed out — click Allow in QZ Tray if prompted, then Connect again');
  const names = [...new Set(
    (Array.isArray(found) ? found : [found])
      .map((n) => (typeof n === 'string' ? n : n?.name ?? n?.printerName))
      .filter((n) => typeof n === 'string' && !!n),
  )];
  let defaultPrinter;
  try {
    const d = await withTimeout(qz.printers.getDefault(), 3000, 'getDefault timed out');
    if (typeof d === 'string' && d) defaultPrinter = d;
  } catch { /* optional */ }
  if (!names.length) {
    try {
      const details = await withTimeout(qz.printers.details(), 5000, 'details timed out');
      for (const d of Array.isArray(details) ? details : []) if (typeof d?.name === 'string') names.push(d.name);
    } catch { /* keep whatever find() gave us */ }
  }
  if (defaultPrinter && !names.includes(defaultPrinter)) names.push(defaultPrinter);
  return { names, defaultPrinter };
}

let statusChain = Promise.resolve();
function getStatus(s, printer) {
  const run = statusChain.then(() => getStatusOnce(s, printer), () => getStatusOnce(s, printer));
  statusChain = run.catch(() => undefined);
  return run;
}

async function getStatusOnce(s, printer) {
  const qz = await ensureConnected(s);
  return await new Promise((resolve) => {
    let settled = false;
    const finish = (text, printerName) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { qz.printers.setPrinterCallbacks([]); } catch { /* older tray builds */ }
      void qz.printers.stopListening().catch(() => undefined);
      resolve({ text, printerName });
    };
    const timer = setTimeout(() => finish('Connected — no status event reported (this printer may not report status)'), 4000);
    qz.printers.setPrinterCallbacks((evt) => {
      const status = String(evt.statusText ?? evt.status ?? evt.eventType ?? 'status');
      const message = evt.message ? `: ${String(evt.message)}` : '';
      const name = evt.printerName ? `${String(evt.printerName)} · ` : '';
      finish(`${name}${status}${message}`, typeof evt.printerName === 'string' ? evt.printerName : undefined);
    });
    (async () => {
      try {
        await qz.printers.startListening(printer?.trim() || null);
        await qz.printers.getStatus();
      } catch (e) {
        finish(`Status unavailable: ${e instanceof Error ? e.message : String(e)}`);
      }
    })();
  });
}

async function testPrint(s, printer) {
  const qz = await ensureConnected(s);
  const name = printer.trim() || await qz.printers.getDefault().catch(() => '');
  if (!name) throw new Error('No QZ printer selected');
  const config = qz.configs.create(name, { jobName: 'OpenLabel QZ test' });
  const zpl = '^XA^FO20,20^A0N,28,28^FDQZ TRAY TEST^FS^XZ';
  await qz.print(config, [{ type: 'raw', format: 'command', flavor: 'base64', data: bytesToBase64(new TextEncoder().encode(zpl)) }]);
  return name;
}

function sheetSizeMM(page) {
  const toMm = (v, u) => { const n = Number(v); if (!Number.isFinite(n) || n <= 0) return 0; return u === 'in' ? n * 25.4 : u === 'pt' ? n * 25.4 / 72 : u === 'px' ? n * 25.4 / 96 : n; };
  const len = (v, u) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? toMm(v, u) : 0);
  const count = (v) => (typeof v === 'number' && Number.isFinite(v) ? Math.max(1, Math.floor(v)) : 1);
  const unit = page.unit;
  const pageW = toMm(page.width, unit), pageH = toMm(page.height, unit);
  const cols = count(page.columns), rows = count(page.rows);
  const left = len(page.margin?.left, unit), top = len(page.margin?.top, unit);
  const right = len(page.margin?.right, unit), bottom = len(page.margin?.bottom, unit);
  if (cols === 1 && rows === 1) return { width: pageW, height: pageH };
  const gapX = len(page.gap?.horizontal, unit), gapY = len(page.gap?.vertical, unit);
  return { width: left + right + cols * pageW + (cols - 1) * gapX, height: top + bottom + rows * pageH + (rows - 1) * gapY };
}

function concatBytes(parts) {
  const sep = new Uint8Array([0x0a]);
  const total = parts.reduce((n, p) => n + p.length, 0) + Math.max(0, parts.length - 1);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) { out.set(p, off); off += p.length; if (off < total) out.set(sep, off++); }
  return out;
}

async function printToPrinter(qz, job, printerName, list, s, fromIndex = 0) {
  const { doc, format, copies, dpi, render } = job;
  const jobName = doc.name || 'OpenLabel label';
  if (format === 'pdf' || format === 'png') {
    const sheet = sheetSizeMM(doc.page);
    const config = qz.configs.create(printerName, {
      copies, jobName, colorType: 'grayscale', density: String(dpi),
      size: { width: sheet.width / 25.4, height: sheet.height / 25.4 }, units: 'in',
      interpolation: 'nearest-neighbor',
      ...(s.forceRaw ? { forceRaw: true } : {}),
    });
    for (let i = fromIndex; i < list.length; i++) {
      const record = list[i];
      const bytes = format === 'pdf' ? await render.pdfBytes(doc, record, list, dpi) : await render.pngBytes(doc, record, list, dpi);
      const data = [{ type: 'pixel', format, flavor: 'base64', data: bytesToBase64(bytes) }];
      try {
        await qz.print(config, data);
      } catch (e) {
        throw Object.assign(e instanceof Error ? e : new Error(String(e)), { printedRecords: i });
      }
    }
    return list.length * copies;
  }
  const parts = [];
  for (let i = fromIndex; i < list.length; i++) parts.push(await render.printerBytes(doc, format, list[i], list, dpi, copies));
  const configOpts = { jobName };
  if (s.forceRaw) configOpts.forceRaw = true;
  if (s.spool && format !== 'epl') configOpts.spool = { end: format === 'zpl' ? '^XZ' : 'PRINT 1,', size: 1 };
  const config = qz.configs.create(printerName, configOpts);
  const data = [{ type: 'raw', format: 'command', flavor: 'base64', data: bytesToBase64(concatBytes(parts)) }];
  await qz.print(config, data);
  return list.length * copies;
}

async function printViaTransport(job) {
  const { doc } = job;
  if (doc.security?.printPassword) {
    throw new Error('This label is protected by a print password, which only the server print path can check. Print it via network/system/file instead of QZ Tray.');
  }
  const s = settingsNow();
  const qz = await ensureConnected(s);
  const list = job.records.map((r) => ({ ...(doc.defaults ?? {}), ...r }));
  const candidates = [job.printer.trim(), s.backupPrinter.trim()].filter(Boolean);
  const unique = [...new Set(candidates)];
  if (!unique.length) {
    try { unique.push(await qz.printers.getDefault()); } catch { /* fall through to the error below */ }
  }
  if (!unique.length) throw new Error('No QZ printer selected (connect to QZ Tray and pick a printer, or leave the name empty to use the system default)');
  const errors = [];
  let resumeAt = 0;
  for (const printerName of unique) {
    try {
      await printToPrinter(qz, job, printerName, list, s, resumeAt);
      return { labels: list.length * job.copies, printer: printerName };
    } catch (e) {
      const done = e?.printedRecords;
      if (typeof done === 'number') resumeAt = Math.max(resumeAt, done);
      errors.push(`${printerName}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  throw new Error(`QZ Tray printing failed — ${errors.join(' · ')}`);
}

let scaleChain = Promise.resolve();
function readScale(baudRate, collectMs = 2500) {
  const run = scaleChain.then(() => readScaleOnce(baudRate, collectMs), () => readScaleOnce(baudRate, collectMs));
  scaleChain = run.catch(() => undefined);
  return run;
}

async function readScaleOnce(baudRate, collectMs) {
  const s = settingsNow();
  const qz = await ensureConnected(s);
  const ports = await qz.serial.findPorts();
  if (!ports?.length) throw new Error('QZ Tray found no serial ports (is the scale connected? On Linux the user needs the dialout group)');
  const port = ports[0];
  let text = '';
  qz.serial.setSerialCallbacks((evt) => { if (evt.type !== 'ERROR' && evt.output) text += evt.output; });
  try {
    await qz.serial.openPort(port, { baudRate, dataBits: 8, stopBits: 1, parity: 'NONE', flowControl: 'NONE', rx: { start: '\x02', end: '\r', width: null } });
    await new Promise((r) => setTimeout(r, collectMs));
  } finally {
    try { await qz.serial.closePort(port); } catch { /* already closed */ }
    qz.serial.setSerialCallbacks(() => undefined);
  }
  return { port, text };
}

// ------------------------------------------------------------------ settings panel ----

function h(tag, attrs = {}, children = []) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'text') el.textContent = v;
    else if (k === 'class') el.className = v;
    else if (k === 'style') Object.assign(el.style, v);
    else if (k.startsWith('on')) el.addEventListener(k.slice(2).toLowerCase(), v);
    else if (v === true) el.setAttribute(k, '');
    else if (v !== false && v != null) el.setAttribute(k, String(v));
  }
  for (const c of [].concat(children)) if (c != null) el.append(c.nodeType ? c : document.createTextNode(String(c)));
  return el;
}

function field(label, control, wide = false) {
  return h('label', { class: 'field' + (wide ? ' wide' : '') }, [h('span', { text: label }), control]);
}

function select(options, value, onChange, aria) {
  const sel = h('select', aria ? { 'aria-label': aria } : {}, options.map(([v, l]) => {
    const opt = h('option', { value: v }, [l]);
    if (v === value) opt.selected = true;
    return opt;
  }));
  sel.addEventListener('change', () => onChange(sel.value));
  return sel;
}

function mountSettings(el, host) {
  let settings = loadSettings();
  let printers = [];
  let busy = false;
  let checkSeq = 0;
  let launchTimer;
  const root = h('div', {});
  el.append(root);

  const statusEl = h('span', { class: 'hint', role: 'status', text: 'Not connected', style: { flex: '1 1 100%', overflowWrap: 'anywhere', marginTop: '2px' } });
  const printerSel = h('select', { 'aria-label': 'QZ printer' });
  const backupSel = h('select', { 'aria-label': 'QZ backup printer' });
  const buttons = [];

  const setStatus = (text, ok) => {
    statusEl.textContent = text;
    statusEl.className = ok ? 'ok-text' : 'hint';
  };
  const setBusy = (b) => { busy = b; for (const btn of buttons) btn.disabled = b; host.setBusy?.(b); };
  const upd = (patch) => {
    checkSeq++;
    settings = { ...settings, ...patch };
    saveSettings(settings);
  };
  const mergePrinter = (name) => {
    if (name && !printers.includes(name)) printers = [...printers, name];
  };
  let printerValue = host.printer;
  const setDefaultPrinter = (name) => {
    if (name && !printerValue) { printerValue = name; host.setPrinter(name); }
  };

  function renderPrinterOptions() {
    const fill = (sel, value, firstLabel) => {
      sel.replaceChildren(h('option', { value: '', text: firstLabel }));
      if (value && !printers.includes(value)) sel.append(h('option', { value, text: `${value} (custom)` }));
      for (const p of printers) sel.append(h('option', { value: p, text: p }));
      sel.value = value;
    };
    fill(printerSel, printerValue, printers.length ? 'System default' : 'System default — connect to list printers');
    fill(backupSel, settings.backupPrinter, '(none)');
  }

  const connect = async () => {
    if (busy) return;
    setBusy(true);
    setStatus('Connecting… (click Allow in QZ Tray if prompted)');
    try {
      let version;
      try {
        const qz = await ensureConnected(settings);
        version = await qz.api.getVersion();
      } catch (e) {
        setStatus(`Error: ${e instanceof Error ? e.message : String(e)}`);
        return;
      }
      try {
        const list = await listPrinters(settings);
        printers = list.names;
        setDefaultPrinter(list.defaultPrinter);
        renderPrinterOptions();
        setStatus(`Connected · QZ Tray ${version}${list.names.length ? ` · ${list.names.length} printer(s)` : ' · no printers found'}`, true);
      } catch (e) {
        setStatus(`Connected · QZ Tray ${version} — printer list failed (${e instanceof Error ? e.message : String(e)}). Click Allow in QZ Tray if prompted, then Connect again.`);
      }
    } finally { setBusy(false); }
  };

  const refreshList = () => {
    void listPrinters(settings).then((l) => {
      printers = l.names;
      setDefaultPrinter(l.defaultPrinter);
      renderPrinterOptions();
    }).catch(() => undefined);
  };

  const btn = (label, fn, title) => {
    const b = h('button', { class: 'btn small', type: 'button', ...(title ? { title } : {}), text: label, onclick: () => void fn() });
    buttons.push(b);
    return b;
  };

  const connectBtn = btn('Connect to QZ Tray', connect);
  const launchBtn = btn('Launch QZ Tray', () => {
    launchTray();
    setStatus('Launching QZ Tray…');
    if (launchTimer) clearTimeout(launchTimer);
    launchTimer = setTimeout(() => void connect(), 1500);
  });
  const disconnectBtn = btn('Disconnect', async () => {
    if (busy) return;
    if (launchTimer) { clearTimeout(launchTimer); launchTimer = undefined; }
    setBusy(true);
    try { await disconnect(); printers = []; renderPrinterOptions(); setStatus('Disconnected'); }
    finally { setBusy(false); }
  });
  const testBtn = btn('Print test label', async () => {
    if (busy) return;
    setBusy(true);
    try {
      const name = await testPrint(settings, host.printer);
      mergePrinter(name);
      setDefaultPrinter(name);
      renderPrinterOptions();
      refreshList();
      host.toast(`Test label sent → ${name}`, 'success');
    } catch (e) { host.toast(`Test failed: ${e instanceof Error ? e.message : String(e)}`, 'error'); }
    finally { setBusy(false); }
  });
  const statusBtn = btn('Check printer status', async () => {
    if (busy) return;
    const seq = ++checkSeq;
    setBusy(true);
    try {
      const res = await getStatus(settings, host.printer);
      if (checkSeq !== seq) return;
      setStatus(res.text, !/unavailable/i.test(res.text));
      if (res.printerName) {
        mergePrinter(res.printerName);
        setDefaultPrinter(res.printerName);
        renderPrinterOptions();
      }
      refreshList();
    } catch (e) {
      if (checkSeq === seq) setStatus(e instanceof Error ? e.message : String(e));
    } finally { setBusy(false); }
  });

  printerSel.addEventListener('change', () => { printerValue = printerSel.value; host.setPrinter(printerSel.value); });
  backupSel.addEventListener('change', () => { upd({ backupPrinter: backupSel.value }); });

  renderPrinterOptions();

  const toggle = (label, key) => {
    const input = h('input', { type: 'checkbox', ...(settings[key] ? { checked: true } : {}) });
    input.addEventListener('change', () => upd({ [key]: input.checked }));
    return h('label', { class: 'toggle' }, [input, h('span', { class: 'track' }), label]);
  };

  const detailControls = h('div', {});
  const renderDetails = (focusKey) => {
    // Rebuilding the controls must not strand keyboard users on <body> (the modal trap
    // would then fling focus to the dialog's first element): remember, then restore.
    const activeEl = document.activeElement;
    const key = focusKey ?? (activeEl instanceof HTMLElement ? activeEl.dataset.fkey : undefined);
    detailControls.replaceChildren();
    const certModeSel = select([['none', 'None — QZ Tray prompts'], ['pem', 'Paste certificate (PEM)'], ['url', 'Fetch certificate URL']], settings.certMode, (v) => { upd({ certMode: v }); renderDetails('certMode'); });
    certModeSel.dataset.fkey = 'certMode';
    const signModeSel = select([['none', 'None — prompt each print'], ['local', 'Private key in this browser (dev)'], ['server', 'Signing server (recommended)']], settings.signMode, (v) => { upd({ signMode: v }); renderDetails('signMode'); });
    signModeSel.dataset.fkey = 'signMode';
    const algSel = select([['SHA512', 'SHA-512'], ['SHA256', 'SHA-256'], ['SHA1', 'SHA-1 (QZ 2.0)']], settings.algorithm, (v) => upd({ algorithm: v }));
    const hostInput = h('input', { value: settings.host, placeholder: 'localhost', spellcheck: 'false' });
    hostInput.addEventListener('change', () => upd({ host: hostInput.value }));
    const grid = h('div', { class: 'grid2 stack-narrow' }, [
      field('Certificate', certModeSel),
      field('Signing', signModeSel),
      field('Signature algorithm', algSel),
      field('QZ Tray host', hostInput),
    ]);
    detailControls.append(grid);
    if (settings.certMode === 'pem') {
      const ta = h('textarea', { class: 'mono', rows: '5', placeholder: '-----BEGIN CERTIFICATE-----' });
      ta.value = settings.certPem;
      ta.addEventListener('input', () => upd({ certPem: ta.value }));
      detailControls.append(field('Certificate PEM (public)', ta, true));
    }
    if (settings.certMode === 'url') {
      const input = h('input', { value: settings.certUrl, placeholder: CERT_URL, spellcheck: 'false', class: 'mono' });
      input.addEventListener('change', () => upd({ certUrl: input.value }));
      detailControls.append(field('Certificate URL (digital-certificate.txt)', input, true));
    }
    if (settings.signMode === 'local') {
      const ta = h('textarea', { class: 'mono', rows: '5', placeholder: '-----BEGIN PRIVATE KEY-----' });
      ta.value = settings.privateKeyPem;
      ta.addEventListener('input', () => upd({ privateKeyPem: ta.value }));
      detailControls.append(field('Private key PEM — stored only in this browser', ta, true));
      detailControls.append(h('p', { class: 'warn', text: 'Dev/demo only: a private key in the browser can be copied by anyone who opens this page. For production use signing-server mode and keep the key on the server (this plugin\u2019s settings).' }));
    }
    if (settings.signMode === 'server') {
      const input = h('input', { value: settings.signUrl, placeholder: SIGN_URL, spellcheck: 'false', class: 'mono' });
      input.addEventListener('change', () => upd({ signUrl: input.value }));
      detailControls.append(field('Sign URL (?request=…&alg=… → base64 signature)', input, true));
    }
    const demoChainBtn = h('button', { class: 'btn small', type: 'button', text: 'Use QZ demo certificate chain', 'data-fkey': 'demoChain', onclick: () => { upd({ certMode: 'pem', certPem: DEMO_CHAIN_PEM, signMode: 'none' }); renderDetails('demoChain'); host.toast('QZ demo certificate chain loaded (same as demo.qz.io)', 'info'); } });
    const flaskBtn = h('button', { class: 'btn small', type: 'button', text: 'Use Flask-app demo cert + key', 'data-fkey': 'flaskDemo', onclick: () => { upd({ certMode: 'pem', certPem: DEMO_CERT_PEM, signMode: 'local', privateKeyPem: DEMO_KEY_PEM, algorithm: 'SHA512' }); renderDetails('flaskDemo'); host.toast('Flask-app demo certificate + key loaded (dev only — the pair is public)', 'info'); } });
    const downloadBtn = h('button', {
      class: 'btn small', type: 'button', text: 'Download certificate (.txt)',
      onclick: () => {
        const pem = settings.certMode === 'pem' && settings.certPem.trim() ? settings.certPem.trim() : DEMO_CHAIN_PEM;
        const url = URL.createObjectURL(new Blob([pem], { type: 'text/plain' }));
        const a = h('a', { href: url, download: 'digital-certificate.txt' });
        document.body.append(a); a.click(); a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 10_000);
      },
    });
    const row = [demoChainBtn, flaskBtn, downloadBtn];
    if (settings.signMode === 'server') {
      row.push(h('button', { class: 'btn small', type: 'button', text: 'Use this plugin\u2019s signing server', 'data-fkey': 'signServer', onclick: () => { upd({ signUrl: SIGN_URL }); renderDetails('signServer'); } }));
    }
    detailControls.append(h('div', { class: 'btn-row' }, row));
    detailControls.append(h('p', { class: 'hint', text: 'QZ printing happens in this browser: server automations and print-password checks do not run. For silent (prompt-free) printing QZ Tray must trust your certificate — install it in QZ Tray (Site Manager / override.crt) or use QZ\u2019s demo certificate, which it trusts on the machine where it was issued.' }));
    if (key) detailControls.querySelector(`[data-fkey="${key}"]`)?.focus();
  };
  renderDetails();

  root.append(
    h('div', { class: 'grid2 stack-narrow' }, [
      field('Printer (QZ Tray)', printerSel),
      field('Backup printer (optional)', backupSel),
    ]),
    h('div', { class: 'btn-row' }, [connectBtn, launchBtn, disconnectBtn, testBtn, statusBtn, statusEl]),
    h('div', { class: 'btn-row', style: { marginTop: '2px', gap: '14px' } }, [
      toggle('Spool each label (ZPL/TSPL)', 'spool'),
      toggle('Force raw (bypass driver, Linux/macOS)', 'forceRaw'),
    ]),
    h('details', { class: 'settings' }, [
      h('summary', { text: 'QZ Tray certificate & signing' }),
      detailControls,
    ]),
  );

  void connect();
  return () => {
    if (launchTimer) clearTimeout(launchTimer);
    root.remove();
  };
}

export function activate(ctx) {
  if (ctx.host.runtime !== 'browser') return; // server/CLI core hosts load this file too
  ctx.transports.register('qz', {
    label: 'QZ Tray',
    print: (job) => printViaTransport(job),
    mountSettings,
    readScale: (baudRate, collectMs) => readScale(baudRate, collectMs),
  });
  ctx.logger.info('QZ Tray transport registered');
}
