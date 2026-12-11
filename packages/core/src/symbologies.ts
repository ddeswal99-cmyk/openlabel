/** Symbology registry mapping OpenLabel ids to BWIPP (bwip-js) encoder names. Every `bwip` id is verified by a test. */

export interface Symbology {
  id: string;
  bwip: string;
  label: string;
  family: 'linear' | '2d' | 'stacked' | 'postal';
  gs1?: boolean;
  numericOnly?: boolean;
  /** Sample payload that encodes successfully (used by tests and the UI). */
  sample: string;
}

const S = (id: string, bwip: string, label: string, family: Symbology['family'], sample: string, extra: Partial<Symbology> = {}): Symbology => ({
  id, bwip, label, family, sample, ...extra,
});

export const SYMBOLOGIES: Symbology[] = [
  // Linear
  S('code128', 'code128', 'Code 128', 'linear', 'ABC-123'),
  S('gs1-128', 'gs1-128', 'GS1-128 (UCC/EAN-128)', 'linear', '(01)09501101530003(10)LOT1', { gs1: true }),
  S('code39', 'code39', 'Code 39', 'linear', 'ABC123'),
  S('code39ext', 'code39ext', 'Code 39 Extended', 'linear', 'Abc123'),
  S('code32', 'code32', 'Code 32 (Italian Pharmacode)', 'linear', '01234567', { numericOnly: true }),
  S('code93', 'code93', 'Code 93', 'linear', 'ABC123'),
  S('code11', 'code11', 'Code 11', 'linear', '0123-4567'),
  S('codabar', 'rationalizedCodabar', 'Codabar', 'linear', 'A0123456B'),
  S('ean13', 'ean13', 'EAN-13', 'linear', '590123412345', { numericOnly: true }),
  S('ean8', 'ean8', 'EAN-8', 'linear', '9638507', { numericOnly: true }),
  S('ean14', 'ean14', 'EAN-14', 'linear', '(01)0950110153000', { gs1: true }),
  S('upca', 'upca', 'UPC-A', 'linear', '01234567890', { numericOnly: true }),
  S('upce', 'upce', 'UPC-E', 'linear', '0123456', { numericOnly: true }),
  S('isbn', 'isbn', 'ISBN', 'linear', '978-1-56581-231-4'),
  S('issn', 'issn', 'ISSN', 'linear', '0311-175X'),
  S('itf14', 'itf14', 'ITF-14', 'linear', '0950110153000', { numericOnly: true }),
  S('sscc18', 'sscc18', 'SSCC-18', 'linear', '(00)09501101530000001', { gs1: true }),
  S('interleaved2of5', 'interleaved2of5', 'Interleaved 2 of 5', 'linear', '0123456789', { numericOnly: true }),
  S('industrial2of5', 'industrial2of5', 'Industrial 2 of 5', 'linear', '0123456789', { numericOnly: true }),
  S('matrix2of5', 'matrix2of5', 'Matrix 2 of 5', 'linear', '0123456789', { numericOnly: true }),
  S('msi', 'msi', 'MSI/Plessey', 'linear', '0123456789', { numericOnly: true }),
  S('plessey', 'plessey', 'Plessey UK', 'linear', '01234ABCD'),
  S('telepen', 'telepen', 'Telepen', 'linear', 'ABC123'),
  S('pharmacode', 'pharmacode', 'Pharmacode', 'linear', '117480', { numericOnly: true }),
  S('pzn', 'pzn', 'PZN (Pharmazentralnummer)', 'linear', '123456', { numericOnly: true }),
  S('hibccode128', 'hibccode128', 'HIBC Code 128', 'linear', 'A123BJC5D6E71'),
  S('gs1-databar', 'databaromni', 'GS1 DataBar Omnidirectional', 'linear', '(01)09501101530003', { gs1: true }),
  S('gs1-databar-limited', 'databarlimited', 'GS1 DataBar Limited', 'linear', '(01)09501101530003', { gs1: true }),
  S('gs1-databar-expanded', 'databarexpanded', 'GS1 DataBar Expanded', 'linear', '(01)09501101530003(3103)000123', { gs1: true }),
  // Stacked
  S('pdf417', 'pdf417', 'PDF417', 'stacked', 'PDF417 sample'),
  S('pdf417compact', 'pdf417compact', 'PDF417 Compact', 'stacked', 'PDF417 compact'),
  S('micropdf417', 'micropdf417', 'MicroPDF417', 'stacked', 'MicroPDF'),
  S('code49', 'code49', 'Code 49', 'stacked', 'CODE 49'),
  S('codablockf', 'codablockf', 'Codablock F', 'stacked', 'CODABLOCK F'),
  S('gs1-databar-stacked', 'databarstacked', 'GS1 DataBar Stacked', 'stacked', '(01)09501101530003', { gs1: true }),
  // 2D
  S('qr', 'qrcode', 'QR Code', '2d', 'https://example.com'),
  S('microqr', 'microqrcode', 'Micro QR', '2d', '12345'),
  S('gs1-qr', 'gs1qrcode', 'GS1 QR Code', '2d', '(01)09501101530003', { gs1: true }),
  S('swissqr', 'swissqrcode', 'Swiss QR Code', '2d', 'SPC'),
  S('datamatrix', 'datamatrix', 'Data Matrix', '2d', 'DataMatrix 123'),
  S('datamatrix-rect', 'datamatrixrectangular', 'Data Matrix (rectangular)', '2d', 'DM rect'),
  S('gs1-datamatrix', 'gs1datamatrix', 'GS1 Data Matrix', '2d', '(01)09501101530003(17)261231(10)LOT1', { gs1: true }),
  S('hibc-datamatrix', 'hibcdatamatrix', 'HIBC Data Matrix', '2d', 'A123BJC5D6E71'),
  S('azteccode', 'azteccode', 'Aztec Code', '2d', 'Aztec 123'),
  S('maxicode', 'maxicode', 'MaxiCode', '2d', 'MaxiCode sample'),
  S('codeone', 'codeone', 'Code One', '2d', 'Code One'),
  S('dotcode', 'dotcode', 'DotCode', '2d', 'DotCode 1'),
  S('hanxin', 'hanxin', 'Han Xin', '2d', 'Han Xin'),
  S('ultracode', 'ultracode', 'Ultracode', '2d', 'Ultracode'),
  // Postal
  S('royalmail', 'royalmail', 'Royal Mail 4-State', 'postal', 'LE28HS9Z'),
  S('kix', 'kix', 'KIX (Dutch postal)', 'postal', '1231FZ13XHS'),
  S('japanpost', 'japanpost', 'Japan Post', 'postal', '6540123789-A-K-Z'),
  S('postnet', 'postnet', 'USPS POSTNET', 'postal', '01234', { numericOnly: true }),
  S('onecode', 'onecode', 'USPS Intelligent Mail', 'postal', '0123456709498765432101234567891'),
  S('auspost', 'auspost', 'Australia Post', 'postal', '5956439111ABA 9'),
];

export const SYMBOLOGY_MAP = new Map(SYMBOLOGIES.map((s) => [s.id, s]));
const BY_BWIP = new Map(SYMBOLOGIES.map((s) => [s.bwip.toLowerCase(), s]));

/** Resolve an OpenLabel id; any other BWIPP encoder name is passed through. */
export function resolveSymbology(id: string): Symbology {
  const key = typeof id === 'string' ? id.toLowerCase() : '';
  return SYMBOLOGY_MAP.get(key) ?? BY_BWIP.get(key) ?? S(key || 'unknown', key || 'unknown', key || 'unknown', 'linear', '');
}

/** Whether `id` names a symbology this app knows (by app id or bwip encoder name), as opposed to resolveSymbology's identity fallback. */
export function isKnownSymbology(id: unknown): boolean {
  if (typeof id !== 'string') return false;
  const key = id.toLowerCase();
  return SYMBOLOGY_MAP.has(key) || BY_BWIP.has(key);
}

/** Validate data for a symbology. Returns an error string or null. */
export function isbnToEan13(data: string): string | null {
  const digits = data.replace(/[\s-]/g, '');
  if (/^\d{13}$/.test(digits)) return digits;
  if (/^\d{9}[\dXx]$/.test(digits)) {
    const base = `978${digits.slice(0, 9)}`;
    let sum = 0;
    for (let i = 0; i < 12; i++) sum += Number(base[i]) * (i % 2 === 0 ? 1 : 3);
    return base + String((10 - (sum % 10)) % 10);
  }
  return null;
}

export function validateBarcodeData(symbology: string, data: string): string | null {
  if (typeof symbology !== 'string' || typeof data !== 'string') return 'Unknown symbology or data';
  const s = resolveSymbology(symbology);
  if (!data) return 'Barcode data is empty';
  if (s.numericOnly && !/^\d+$/.test(data)) return `${s.label} accepts digits only`;
  if (s.gs1 && !data.startsWith('(')) return `${s.label} data must start with an AI in brackets, e.g. (01)`;
  return null;
}
