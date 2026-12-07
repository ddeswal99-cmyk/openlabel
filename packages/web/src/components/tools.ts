import type { LabelObject } from '@openlabel/core';

export type ToolId = 'select' | 'text' | 'barcode' | 'qr' | 'rect' | 'ellipse' | 'line' | 'symbol' | 'image' | 'table' | 'rfid';

export interface ToolDef {
  id: ToolId;
  label: string;
  key: string;
  icon: string;
  create?: (id: string) => LabelObject;
}

const base = (id: string, w: number, h: number) => ({ id, x: 0, y: 0, width: w, height: h, unit: 'mm' as const });

export const tools: ToolDef[] = [
  { id: 'select', label: 'Select', key: 'v', icon: 'select' },
  { id: 'text', label: 'Text', key: 't', icon: 'text', create: (id) => ({ ...base(id, 40, 8), type: 'text', name: 'Text', text: 'Text', fontSize: 12 }) },
  { id: 'barcode', label: 'Barcode', key: 'b', icon: 'barcode', create: (id) => ({ ...base(id, 50, 18), type: 'barcode', name: 'Barcode', symbology: 'code128', data: '123456789', humanReadable: true }) },
  { id: 'qr', label: '2D code', key: 'q', icon: 'qr', create: (id) => ({ ...base(id, 20, 20), type: 'barcode', name: 'QR code', symbology: 'qr', data: 'https://example.com' }) },
  { id: 'rect', label: 'Rectangle', key: 'r', icon: 'rect', create: (id) => ({ ...base(id, 30, 15), type: 'shape', shape: 'rect', name: 'Box', fill: 'none', stroke: '#000000', strokeWidth: 0.3 }) },
  { id: 'ellipse', label: 'Ellipse', key: 'e', icon: 'ellipse', create: (id) => ({ ...base(id, 20, 20), type: 'shape', shape: 'ellipse', name: 'Ellipse', fill: 'none', stroke: '#000000', strokeWidth: 0.3 }) },
  { id: 'line', label: 'Line', key: 'l', icon: 'line', create: (id) => ({ ...base(id, 40, 0.5), type: 'shape', shape: 'line', name: 'Line', stroke: '#000000', strokeWidth: 0.3 }) },
  { id: 'symbol', label: 'Symbol', key: 'y', icon: 'warningSym', create: (id) => ({ ...base(id, 15, 15), type: 'symbol', name: 'Symbol', symbol: 'warning', strokeWidth: 0.5 }) },
  { id: 'image', label: 'Image', key: 'i', icon: 'image', create: (id) => ({ ...base(id, 25, 20), type: 'image', name: 'Image', src: '', fit: 'contain' }) },
  { id: 'table', label: 'Table', key: 'g', icon: 'table', create: (id) => ({ ...base(id, 60, 24), type: 'table', name: 'Table', columns: 3, rows: 3, header: true, headerFill: '#1f2937', cells: [['Item', 'Qty', 'Lot'], ['{item}', '{qty}', '{lot}'], ['', '', '']] }) },
  { id: 'rfid', label: 'RFID', key: 'f', icon: 'rfid', create: (id) => ({ ...base(id, 40, 6), type: 'rfid', name: 'RFID', data: '{epc}', bank: 'epc' }) },
];
