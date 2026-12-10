import { getObjectType, objectTypeDefaults, type LabelObject } from '@openlabel/core';
import { useStore } from '../store';

export type BuiltinToolId = 'select' | 'text' | 'barcode' | 'qr' | 'rect' | 'ellipse' | 'line' | 'symbol' | 'image' | 'table';
/** Built-in tools, or `plugin:<qualified object type>` for an object type contributed by a plugin. */
export type ToolId = BuiltinToolId | `plugin:${string}`;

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
  { id: 'barcode', label: 'Barcode', key: 'b', icon: 'barcode', create: (id) => ({ ...base(id, 50, 18), type: 'barcode', name: 'Barcode', symbology: 'code128', data: '123456789', humanReadable: true, stretch: true }) },
  { id: 'qr', label: '2D code', key: 'q', icon: 'qr', create: (id) => ({ ...base(id, 20, 20), type: 'barcode', name: 'QR code', symbology: 'qr', data: 'https://example.com' }) },
  { id: 'rect', label: 'Rectangle', key: 'r', icon: 'rect', create: (id) => ({ ...base(id, 30, 15), type: 'shape', shape: 'rect', name: 'Box', fill: 'none', stroke: '#000000', strokeWidth: 0.3 }) },
  { id: 'ellipse', label: 'Ellipse', key: 'e', icon: 'ellipse', create: (id) => ({ ...base(id, 20, 20), type: 'shape', shape: 'ellipse', name: 'Ellipse', fill: 'none', stroke: '#000000', strokeWidth: 0.3 }) },
  { id: 'line', label: 'Line', key: 'l', icon: 'line', create: (id) => ({ ...base(id, 40, 0.5), type: 'shape', shape: 'line', name: 'Line', stroke: '#000000', strokeWidth: 0.3 }) },
  { id: 'symbol', label: 'Symbol', key: 'y', icon: 'warningSym', create: (id) => ({ ...base(id, 15, 15), type: 'symbol', name: 'Symbol', symbol: 'warning', strokeWidth: 0.5 }) },
  { id: 'image', label: 'Image', key: 'i', icon: 'image', create: (id) => ({ ...base(id, 25, 20), type: 'image', name: 'Image', src: '', fit: 'contain' }) },
  { id: 'table', label: 'Table', key: 'g', icon: 'table', create: (id) => ({ ...base(id, 60, 24), type: 'table', name: 'Table', columns: 3, rows: 3, header: true, headerFill: '#1f2937', cells: [['Item', 'Qty', 'Lot'], ['{item}', '{qty}', '{lot}'], ['', '', '']] }) },
];

export const pluginToolId = (type: string): ToolId => `plugin:${type}`;

/**
 * The tool for an id: a built-in one, or a plugin object type's tool. A plugin object starts
 * with its declared default size and property defaults (from plugin.json, so this works even
 * before the plugin's code has loaded).
 */
export function findTool(id: ToolId): ToolDef | undefined {
  if (!id.startsWith('plugin:')) return tools.find((t) => t.id === id);
  const type = id.slice('plugin:'.length);
  const pt = useStore.getState().plugins.objectTypes.find((o) => o.type === type);
  if (!pt) return undefined;
  return {
    id, label: pt.label, key: '', icon: '',
    create: (oid) => {
      const props = getObjectType(type) ? objectTypeDefaults(type)
        : Object.fromEntries(Object.entries(pt.properties).filter(([, p]) => p.default !== undefined).map(([k, p]) => [k, p.default]));
      return { ...base(oid, pt.width, pt.height), type, name: pt.label, ...props } as unknown as LabelObject;
    },
  };
}
