import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import {
  MAX_DIMENSION_MM, MAX_GRID, SHAPE_KINDS, SYMBOLOGIES, getObjectType, getSymbol, isBuiltinObjectType, listSymbols, mediaSensing, pluginIdOf, toMm, validateBarcodeData, validateDocument,
  columnSpans, columnWeights, resolveTableCell, rowSpans, rowWeights,
  type Align, type BarcodeObject, type ImageObject, type LabelDocument, type LabelObject, type PropertySchema, type TableCellStyle,
  type MediaType, type ObjectRule, type ShapeKind, type ShapeObject, type SymbolObject, type TableObject, type TextObject, type Unit, type VAlign,
} from '@openlabel/core';
import { api, useStore, type Tab } from '../store';
import { COMMON_FONTS, fetchServerFonts, loadLocalFont, uploadFont, type ServerFont } from '../fonts';
import { useT } from '../i18n';
import { useRegistryVersion } from '../pluginHooks';
import { pluginLoadErrors, retryPluginLoad } from '../plugins';
import { ColorField, CommitTextField, ContextMenu, Field, Icon, IconButton, NumberField, Select, TextField, Toggle, type CtxMenuItem } from '../ui';

const FAMILIES: Record<string, string> = { linear: 'Linear', stacked: 'Stacked', '2d': '2D', postal: 'Postal' };

type DataTabComponent = import('preact').FunctionComponent;

/** Downscale an oversized picture before embedding it as a data URL. */
async function embeddableDataUrl(file: File): Promise<string> {
  if (file.size > 20 * 1024 * 1024) throw new Error('Image is larger than 20 MB');
  if (file.type === 'image/gif' || file.type === 'image/webp') {
    // Resizing would flatten animation to one frame: keep the original (size-capped above).
    return new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.onerror = () => reject(new Error(`Could not read ${file.name}`));
      reader.readAsDataURL(file);
    });
  }
  const readOriginal = () => new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new Error(`Could not read ${file.name}`));
    reader.readAsDataURL(file);
  });
  let bmp: ImageBitmap;
  let resized = false;
  try {
    // Decode at a bounded size when the browser supports it, so a small file claiming
    // enormous dimensions cannot force a gigapixel allocation before the downscale below.
    bmp = await createImageBitmap(file, { resizeWidth: 1600, resizeQuality: 'high' } as ImageBitmapOptions);
    resized = true;
  } catch {
    try { bmp = await createImageBitmap(file); } catch { return readOriginal(); }
  }
  if (!resized && Math.max(bmp.width, bmp.height) <= 1600) { bmp.close(); return readOriginal(); }
  const k = 1600 / Math.max(bmp.width, bmp.height);
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(bmp.width * k));
  canvas.height = Math.max(1, Math.round(bmp.height * k));
  const ctx = canvas.getContext('2d')!;
  const type = file.type === 'image/png' ? 'image/png' : 'image/jpeg';
  if (type === 'image/jpeg') { ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, canvas.width, canvas.height); }
  ctx.drawImage(bmp, 0, 0, canvas.width, canvas.height);
  bmp.close();
  return canvas.toDataURL(type, 0.87);
}

export function Inspector() {
  const tab = useStore((s) => s.tab);
  const set = useStore((s) => s.set);
  const t = useT();
  const [DataTab, setDataTab] = useState<DataTabComponent | null>(null);
  useEffect(() => {
    if (tab !== 'data' || DataTab) return;
    let live = true;
    import('./DataTab').then((m) => { if (live) setDataTab(() => m.DataTab); }).catch(() => { if (live) useStore.getState().toast('Failed to load the Data tab — reload the page.', 'error'); });
    return () => { live = false; };
  }, [tab, DataTab]);
  const tabs: [Tab, string, string][] = [['design', t('Design'), 'design'], ['data', t('Data'), 'data'], ['layers', t('Layers'), 'layers']];
  return (
    <aside class="inspector">
      <nav class="tabs" role="tablist" aria-label="Inspector">
        {tabs.map(([id, label, icon]) => (
          <button key={id} id={`tab-${id}`} role="tab" aria-selected={tab === id} aria-controls={`panel-${id}`} class={tab === id ? 'active' : ''} onClick={() => set({ tab: id })}>
            <Icon name={icon} size={15} /> {label}
          </button>
        ))}
      </nav>
      <div class="inspector-body" id={`panel-${tab}`} role="tabpanel" aria-labelledby={`tab-${tab}`}>
        {tab === 'design' && <DesignTab />}
        {tab === 'data' && (DataTab ? <DataTab /> : <p class="hint">Loading…</p>)}
        {tab === 'layers' && <LayersTab />}
      </div>
    </aside>
  );
}

function DesignTab() {
  const doc = useStore((s) => s.doc);
  const selected = useStore((s) => s.selected);
  const selectedSet = useMemo(() => new Set(selected), [selected]);
  const objects = useMemo(() => doc.objects.filter((o) => selectedSet.has(o.id)), [doc.objects, selectedSet]);
  if (objects.length === 1) return <ObjectPanel o={objects[0]!} />;
  if (objects.length > 1) return <MultiPanel count={objects.length} />;
  return <PagePanel />;
}

function AlignBar() {
  const align = useStore((s) => s.align);
  return (
    <div class="btn-row">
      <IconButton icon="alignL" label="Align left" onClick={() => align('left')} />
      <IconButton icon="alignC" label="Centre horizontally" onClick={() => align('hcenter')} />
      <IconButton icon="alignR" label="Align right" onClick={() => align('right')} />
      <IconButton icon="alignT" label="Align top" onClick={() => align('top')} />
      <IconButton icon="alignM" label="Centre vertically" onClick={() => align('vcenter')} />
      <IconButton icon="alignB" label="Align bottom" onClick={() => align('bottom')} />
    </div>
  );
}

function MultiPanel({ count }: { count: number }) {
  const s = useStore.getState;
  return (
    <section>
      <h3>{count} objects selected</h3>
      <AlignBar />
      <div class="btn-row">
        <button class="btn" onClick={() => s().duplicateSelected()}><Icon name="copy" size={15} /> Duplicate</button>
        <button class="btn danger" onClick={() => s().removeSelected()}><Icon name="trash" size={15} /> Delete</button>
      </div>
    </section>
  );
}

function PagePanel() {
  const doc = useStore((s) => s.doc);
  const { patchPage, patchDoc } = useStore.getState();
  const t = useT();
  const p = doc.page;
  const margin = { top: p.margin?.top ?? 0, right: p.margin?.right ?? 0, bottom: p.margin?.bottom ?? 0, left: p.margin?.left ?? 0 };
  const gap = { horizontal: p.gap?.horizontal ?? 0, vertical: p.gap?.vertical ?? 0 };
  const columns = p.columns ?? 1, rows = p.rows ?? 1;
  // The designer must not create a page the server's validator rejects (lost on reload/save).
  const maxDim = MAX_DIMENSION_MM / toMm(1, p.unit);
  const minDim = 1 / toMm(1, p.unit); // one millimetre, expressed in the page's unit
  const [pw, setPw] = useState('');
  const [pwBusy, setPwBusy] = useState(false);
  const media = mediaSensing(p);
  const mediaGap = p.media?.gap ?? +(media.gapMm / toMm(1, p.unit)).toFixed(4);
  // Printer setup (page.printer): unset = keep the printer's own setting (BarTender driver style).
  const patchPrinter = (patch: Partial<NonNullable<typeof p.printer>>) => {
    const next = { ...p.printer, ...patch };
    for (const k of Object.keys(next) as (keyof typeof next)[]) if (next[k] === undefined) delete next[k];
    patchPage({ printer: Object.keys(next).length ? next : undefined });
  };
  const triState = (label: string, key: 'tear' | 'peel' | 'cutter' | 'partialCut' | 'reprint') => (
    <Select<string> label={label} value={p.printer?.[key] === undefined ? 'printer' : p.printer[key] ? 'on' : 'off'}
      options={[['printer', 'Printer setting'], ['on', 'On'], ['off', 'Off']]}
      onChange={(v) => patchPrinter({ [key]: v === 'printer' ? undefined : v === 'on' })} />
  );
  return (
    <>
      <section>
        <h3>{t('Document')}</h3>
        <CommitTextField label={t('Name')} value={doc.name} allowEmpty={false} onChange={(v) => patchDoc({ name: v }, 'name')} wide />
      </section>
      <section>
        <h3>{t('Label size')}</h3>
        <div class="grid2">
          <NumberField label={t('Width')} suffix={p.unit} value={p.width} min={minDim} max={maxDim} onChange={(v) => patchPage({ width: v })} />
          <NumberField label={t('Height')} suffix={p.unit} value={p.height} min={minDim} max={maxDim} onChange={(v) => patchPage({ height: v })} />
          <Select<Unit> label={t('Units')} value={p.unit} options={[['mm', 'Millimetres'], ['in', 'Inches'], ['pt', 'Points'], ['px', 'Pixels (96 dpi)']]} onChange={(v) => {
            // Same physical label, new unit: convert every page measurement.
            const k = toMm(1, p.unit) / toMm(1, v);
            const c = (n: number) => +(n * k).toFixed(6);
            patchPage({
              unit: v, width: c(p.width), height: c(p.height),
              margin: { top: c(margin.top), right: c(margin.right), bottom: c(margin.bottom), left: c(margin.left) },
              gap: { horizontal: c(gap.horizontal), vertical: c(gap.vertical) },
              ...(p.media ? { media: { ...p.media, ...(p.media.gap !== undefined ? { gap: c(p.media.gap) } : {}), ...(p.media.offset !== undefined ? { offset: c(p.media.offset) } : {}) } } : {}),
            });
          }} />
          <ColorField label={t('Background')} value={p.background} onChange={(v) => patchPage({ background: v })} />
        </div>
      </section>
      <section>
        <h3>{t('Sheet layout')}</h3>
        <div class="grid2">
          <NumberField label={t('Columns')} value={columns} step={1} min={1} max={MAX_GRID} onChange={(v) => patchPage({ columns: Math.round(v) })} />
          <NumberField label={t('Rows')} value={rows} step={1} min={1} max={MAX_GRID} onChange={(v) => patchPage({ rows: Math.round(v) })} />
          <NumberField label={t('Gap across')} suffix={p.unit} value={gap.horizontal} min={0} max={maxDim} onChange={(v) => patchPage({ gap: { ...gap, horizontal: v } })} />
          <NumberField label={t('Gap down')} suffix={p.unit} value={gap.vertical} min={0} max={maxDim} onChange={(v) => patchPage({ gap: { ...gap, vertical: v } })} />
        </div>
        <h3 style="margin-top:12px">{t('Margins')}</h3>
        <div class="grid2">
          {(['top', 'right', 'bottom', 'left'] as const).map((side) => (
            <NumberField key={side} label={side[0]!.toUpperCase() + side.slice(1)} suffix={p.unit} value={margin[side]} min={0} max={maxDim} onChange={(v) => patchPage({ margin: { ...margin, [side]: v } })} />
          ))}
        </div>
        <p class="hint">On single-label pages the margins are inside the page size — the design area is the label size minus margins (sheet size stays the page size); new labels default to 1.3 mm left/right. On multi-label sheets, margins are the sheet edges. The canvas shows the design area — the corner arrow marks its origin.</p>
      </section>
      <section>
        <h3>{t('Printing')}</h3>
        <Toggle label={t('Two-sided (front and back)')} checked={p.sides === 2} onChange={(v) => { patchPage({ sides: v ? 2 : 1 }); if (!v) useStore.getState().set({ side: 'front' }); }} />
        <Toggle label={t('White on black')} checked={!!p.invert} onChange={(v) => patchPage({ invert: v })} />
        {/* Like BarTender's driver Stock → Media type: tells thermal printers how to find each label. */}
        <div class="grid2">
          <Select<MediaType> label={t('Media type')} value={media.type} options={[
            ['gap', 'Labels with gaps'], ['mark', 'Labels with black marks'], ['continuous', 'Continuous'], ['printer', 'Use printer setting'],
          ]} onChange={(v) => patchPage({ media: { ...p.media, type: v } })} />
          {(media.type === 'gap' || media.type === 'mark') && (
            <NumberField label={t(media.type === 'mark' ? 'Mark height' : 'Gap height')} suffix={p.unit} value={mediaGap} min={0} max={maxDim}
              onChange={(v) => patchPage({ media: { ...p.media, type: media.type, gap: v } })} />
          )}
          {(media.type === 'gap' || media.type === 'mark') && (
            <NumberField label={t('Feed offset')} suffix={p.unit} value={p.media?.offset ?? 0} min={0} max={maxDim}
              onChange={(v) => patchPage({ media: { ...p.media, type: media.type, offset: v } })} />
          )}
        </div>
        {media.type === 'continuous' && <p class="hint">Only for continuous rolls: on die-cut labels the printer ignores the gaps and each label drifts into the next.</p>}
        {/* Printer setup sent with ZPL/TSPL jobs (like BarTender's driver settings); empty = printer's own setting. */}
        <div class="grid2">
          <NumberField label={t('Print speed')} suffix="in/s" value={p.printer?.speed} min={0.1} max={14} step={1}
            onChange={(v) => patchPrinter({ speed: v })} />
          <NumberField label={t('Darkness')} value={p.printer?.darkness} min={0} max={30} step={1}
            onChange={(v) => patchPrinter({ darkness: Math.round(v) })} />
          {triState(t('Tear-off'), 'tear')}
          {triState(t('Peel-off'), 'peel')}
          {triState(t('Cutter'), 'cutter')}
          {triState(t('Partial cut'), 'partialCut')}
          {triState(t('Reprint on error'), 'reprint')}
        </div>
        <p class="hint">Speed/darkness/mode sent to ZPL and TSPL printers when set; EPL ignores them. Darkness is 0–30 (TSPL uses 0–15).</p>
        <div class="grid2">
          <Select label={t('Printer resolution')} value={String(p.printer?.dpi ?? 203)} options={[['203', '203 dpi (8 dots/mm)'], ['300', '300 dpi (12 dots/mm)'], ['600', '600 dpi (24 dots/mm)']]}
            onChange={(v) => patchPrinter({ dpi: Number(v) === 203 ? undefined : Number(v) })} />
        </div>
        <Toggle label={t('Use printer fonts for TrueType text (faster, not exact)')} checked={!!p.printer?.nativeText} onChange={(v) => patchPrinter({ nativeText: v || undefined })} />
        <p class="hint">{p.printer?.nativeText
          ? 'Text in TrueType fonts is printed with the printer\'s built-in font: smaller jobs, but size and shape differ from the designer.'
          : 'Text in TrueType fonts prints as a graphic exactly as drawn here. Pick a printer font (Zebra/TSC/EPL) for native printer text.'}</p>
        {p.printer && Object.keys(p.printer).length > 0 && (
          <button class="btn small" onClick={() => patchPage({ printer: undefined })}>Reset printer options</button>
        )}
      </section>
      <section>
        <h3>Print protection</h3>
        <p class="hint">{doc.security?.printPassword ? 'Operators must enter a password to print this label.' : 'Anyone who can print may print this label.'}</p>
        <div class="grid2">
          <Field label="Print password"><input type="password" autoComplete="new-password" value={pw} onInput={(e) => setPw((e.target as HTMLInputElement).value)} /></Field>
          <div class="btn-row" style="align-self:end;margin:0 0 8px">
            <button class="btn small" disabled={!pw || pwBusy} onClick={async () => {
              if (pwBusy) return;
              setPwBusy(true);
              const docIdAtStart = doc.id;
              const hadPassword = !!doc.security?.printPassword;
              try {
                const r = await api<{ hash: string }>('/api/security/hash', { password: pw });
                const live = useStore.getState().doc;
                if (live.id !== docIdAtStart) { useStore.getState().toast('Password discarded: the label changed while it was being hashed.', 'error'); return; }
                if (hadPassword && !live.security?.printPassword) { useStore.getState().toast('Password discarded: it was removed while being hashed.', 'error'); return; }
                patchDoc({ security: { ...live.security, printPassword: r.hash } }, 'security'); setPw(''); useStore.getState().toast('Print password set (stored as a hash)', 'success');
              }
              catch (e) { useStore.getState().toast(`Could not set password: ${(e as Error).message}`, 'error'); }
              finally { setPwBusy(false); }
            }}>Set</button>
            {doc.security?.printPassword && <button class="btn small danger" onClick={() => patchDoc({ security: undefined }, 'security')}>Remove</button>}
          </div>
        </div>
      </section>
      <p class="hint">Tip: pick a tool on the left, then click or drag on the label to place it. Hold <kbd>Alt</kbd> to move without snapping, <kbd>Shift</kbd> to keep proportions while resizing.</p>
    </>
  );
}

export function ObjectPanel({ o }: { o: LabelObject }) {
  const doc = useStore((s) => s.doc);
  const s = useStore.getState;
  const up = (patch: Partial<LabelObject>) => s().updateObject(o.id, patch);
  // Plugin types show their declared label, not the qualified id.
  const typeLabel = useStore((st) => (isBuiltinObjectType(o.type) ? o.type : st.plugins.objectTypes.find((x) => x.type === o.type)?.label ?? 'Plugin object'));
  return (
    <>
      <section>
        <div class="section-head">
          <h3 title={o.type}>{typeLabel}</h3>
          <div class="btn-row tight">
            <IconButton icon={o.locked ? 'lock' : 'unlock'} label={o.locked ? 'Unlock' : 'Lock'} active={o.locked} onClick={() => up({ locked: !o.locked })} />
            <IconButton icon="copy" label="Duplicate (Ctrl+D)" onClick={() => { s().select(o.id); s().duplicateSelected(); }} />
            <IconButton icon="trash" label="Delete (Del)" kind="danger" onClick={() => { s().select(o.id); s().removeSelected(); }} />
          </div>
        </div>
        <TextField label="Name" value={o.name ?? ''} onChange={(v) => up({ name: v })} wide />
        <div class="grid2">
          <NumberField label="X" suffix={o.unit} min={-10000} max={10000} value={o.x} onChange={(v) => {
            // Moving a line's start moves its absolute end by the same delta.
            const patch: Partial<LabelObject> & { x2?: number; y2?: number } = { x: v };
            if (o.type === 'shape' && o.shape === 'line' && o.x2 !== undefined) patch.x2 = +(o.x2 + v - o.x).toFixed(4);
            up(patch);
          }} />
          <NumberField label="Y" suffix={o.unit} min={-10000} max={10000} value={o.y} onChange={(v) => {
            const patch: Partial<LabelObject> & { x2?: number; y2?: number } = { y: v };
            if (o.type === 'shape' && o.shape === 'line' && o.y2 !== undefined) patch.y2 = +(o.y2 + v - o.y).toFixed(4);
            up(patch);
          }} />
          <NumberField label="Width" suffix={o.unit} value={o.width} min={0.1} max={MAX_DIMENSION_MM / toMm(1, o.unit)} onChange={(v) => up({ width: v })} />
          <NumberField label="Height" suffix={o.unit} value={o.height} min={0.1} max={MAX_DIMENSION_MM / toMm(1, o.unit)} onChange={(v) => up({ height: v })} />
          <NumberField label="Rotation" suffix="°" value={o.rotation ?? 0} step={15} onChange={(v) => up({ rotation: ((v % 360) + 360) % 360 })} />
          <div class="btn-row tight" style="align-self:end;margin:0 0 8px">
            {[0, 90, 180, 270].map((d) => (
              <button key={d} class={`chip${(o.rotation ?? 0) % 360 === d ? ' active' : ''}`} onClick={() => up({ rotation: d })}>{d}°</button>
            ))}
            <button class="chip" title="Rotate left 15° ([)" onClick={() => up({ rotation: (((o.rotation ?? 0) - 15) % 360 + 360) % 360 })}>−15°</button>
            <button class="chip" title="Rotate right 15° (])" onClick={() => up({ rotation: ((o.rotation ?? 0) + 15) % 360 })}>+15°</button>
          </div>
          {doc.page.sides === 2
            ? <Select label="Side" value={o.side ?? 'front'} options={[['front', 'Front'], ['back', 'Back']]} onChange={(v) => up({ side: v as 'front' | 'back' })} />
            : <TextField label="Layer" value={o.layer ?? ''} onChange={(v) => up({ layer: v || undefined })} />}
        </div>
        <Select<Unit> label="Units" value={o.unit} options={[['mm', 'Millimetres'], ['in', 'Inches'], ['pt', 'Points'], ['px', 'Pixels (96 dpi)']]} onChange={(v) => {
          // Same physical object, new unit: convert its geometry (the <Select> is wide below).
          const k = toMm(1, o.unit) / toMm(1, v);
          const c = (n: number) => +(n * k).toFixed(6);
          const line = o.type === 'shape' && o.shape === 'line' ? o : null;
          up({
            unit: v, x: c(o.x), y: c(o.y), width: c(o.width), height: c(o.height),
            ...(line?.x2 !== undefined ? { x2: c(line.x2) } : {}),
            ...(line?.y2 !== undefined ? { y2: c(line.y2) } : {}),
          });
        }} />
        <AlignBar />
      </section>
      <section>
        {o.type === 'text' && <TextProps o={o} />}
        {o.type === 'barcode' && <BarcodeProps o={o} />}
        {o.type === 'shape' && <ShapeProps o={o} />}
        {o.type === 'image' && <ImageProps o={o} />}
        {o.type === 'table' && <TableProps o={o} />}
        {o.type === 'symbol' && <SymbolProps o={o} />}
        {!isBuiltinObjectType(o.type) && <PluginProps o={o} />}
      </section>
      <section>
        <h3>Behaviour</h3>
        <TextField label="Show when (e.g. {country} == US)" value={typeof o.visible === 'string' ? o.visible : ''} onChange={(v) => up({ visible: v.trim() ? v : undefined })} mono wide />
        <Toggle label="Hide when data is empty" checked={!!o.hideIfEmpty} onChange={(v) => up({ hideIfEmpty: v })} />
        <Toggle label="Invert (white on black)" checked={!!o.invert} onChange={(v) => up({ invert: v })} />
      </section>
      <section>
        <RulesEditor o={o} />
      </section>
    </>
  );
}

function TextProps({ o }: { o: TextObject }) {
  const up = (p: Partial<TextObject>) => useStore.getState().updateObject(o.id, p);
  return (
    <>
      <h3>Text</h3>
      <TextField label="Content — use {field}, {$date[format=YYYY-MM-DD]}, {$serial[start=1;pad=5]}" value={o.text} onChange={(v) => up({ text: v })} multiline wide />
      <div class="grid2">
        <FontPicker value={o.fontFamily ?? 'Arial'} onChange={(v) => up({ fontFamily: v })} />
        <NumberField label="Size" suffix="pt" value={o.fontSize ?? 10} min={2} step={1} onChange={(v) => up({ fontSize: v })} />
        <ColorField label="Colour" value={o.color ?? '#000000'} onChange={(v) => up({ color: v })} />
        <NumberField label="Line height" value={o.lineHeight ?? 1.2} step={0.1} min={0.5} max={10} onChange={(v) => up({ lineHeight: v })} />
      </div>
      <div class="seg" role="group" aria-label="Style">
        <button class={o.bold ? 'active' : ''} aria-label="Bold" aria-pressed={!!o.bold} onClick={() => up({ bold: !o.bold })}><b>B</b></button>
        <button class={o.italic ? 'active' : ''} aria-label="Italic" aria-pressed={!!o.italic} onClick={() => up({ italic: !o.italic })}><i>I</i></button>
        <button class={o.underline ? 'active' : ''} aria-label="Underline" aria-pressed={!!o.underline} onClick={() => up({ underline: !o.underline })}><u>U</u></button>
        <span class="sep" />
        {(['left', 'center', 'right'] as const).map((a) => (
          <button key={a} class={(o.align ?? 'left') === a ? 'active' : ''} title={`Align ${a}`} aria-label={`Align ${a}`} aria-pressed={(o.align ?? 'left') === a} onClick={() => up({ align: a })}>
            <Icon name={a === 'left' ? 'alignL' : a === 'center' ? 'alignC' : 'alignR'} size={15} />
          </button>
        ))}
        <span class="sep" />
        {(['top', 'middle', 'bottom'] as const).map((a) => (
          <button key={a} class={(o.verticalAlign ?? 'middle') === a ? 'active' : ''} title={`Vertical ${a}`} aria-label={`Vertical align ${a}`} aria-pressed={(o.verticalAlign ?? 'middle') === a} onClick={() => up({ verticalAlign: a })}>
            <Icon name={a === 'top' ? 'alignT' : a === 'middle' ? 'alignM' : 'alignB'} size={15} />
          </button>
        ))}
      </div>
      <Select label="Case" value={o.transform ?? 'none'} options={[['none', 'As typed'], ['upper', 'UPPERCASE'], ['lower', 'lowercase'], ['title', 'Title Case'], ['sentence', 'Sentence case']]} onChange={(v) => up({ transform: v as TextObject['transform'] })} />
      <Toggle label="Wrap inside box" checked={!!o.wrap} onChange={(v) => up({ wrap: v })} />
      <Toggle label="Shrink to fit" checked={!!o.shrinkToFit} onChange={(v) => up({ shrinkToFit: v })} />
    </>
  );
}

function BarcodeProps({ o }: { o: BarcodeObject }) {
  const up = (p: Partial<BarcodeObject>) => useStore.getState().updateObject(o.id, p);
  const grouped = useMemo(() => Object.entries(FAMILIES).map(([f, label]) => [label, SYMBOLOGIES.filter((s) => s.family === f)] as const), []);
  const sym = SYMBOLOGIES.find((s) => s.id === o.symbology);
  const pageDpi = useStore((s) => s.doc.page.printer?.dpi ?? 203);
  const data = o.data ?? '';
  const warning = data.includes('{') ? null : validateBarcodeData(o.symbology, data);
  return (
    <>
      <h3>Barcode</h3>
      <Field label="Symbology" wide>
        <select value={o.symbology} onChange={(e) => {
          const id = (e.target as HTMLSelectElement).value;
          const next = SYMBOLOGIES.find((s) => s.id === id);
          up({ symbology: id, ...(next && validateBarcodeData(id, data) && !data.includes('{') ? { data: next.sample } : {}) });
        }}>
          {!sym && <option value={o.symbology}>{`Unknown symbology (${o.symbology}) — printing will refuse this`}</option>}
          {grouped.map(([label, list]) => (
            <optgroup key={label} label={label}>{list.map((s) => <option key={s.id} value={s.id}>{s.label}</option>)}</optgroup>
          ))}
        </select>
      </Field>
      <TextField label="Data" value={data} onChange={(v) => up({ data: v })} mono wide placeholder={sym?.sample} />
      {warning && <p class="warn">{warning}</p>}
      <div class="grid2">
        <ColorField label="Bars" value={o.color ?? '#000000'} onChange={(v) => up({ color: v })} />
        <ColorField label="Background" value={o.backgroundColor} allowNone onChange={(v) => up({ backgroundColor: v === 'none' ? undefined : v })} />
        {sym?.family === '2d' && <Select label="Error correction" value={o.errorCorrection ?? 'M'} options={[['L', 'L · 7%'], ['M', 'M · 15%'], ['Q', 'Q · 25%'], ['H', 'H · 30%']]} onChange={(v) => up({ errorCorrection: v })} />}
        {(o.humanReadable || sym?.family === 'linear') && <NumberField label="Text size" suffix="pt" value={o.fontSize ?? 8} step={1} min={4} onChange={(v) => up({ fontSize: v })} />}
      </div>
      <Toggle label={sym?.family === '2d' || sym?.family === 'stacked' ? 'Human-readable text (data under the code)' : 'Human-readable text'} checked={!!o.humanReadable} onChange={(v) => up({ humanReadable: v })} />
      {o.humanReadable && (sym?.family === '2d' || sym?.family === 'stacked' || o.stretch) && (
        <FontPicker value={o.fontFamily ?? 'Arial'} onChange={(v) => up({ fontFamily: v })} />
      )}
      {sym?.family === 'linear' && (
        <>
          <Toggle label="Stretch to width (widen bars and spaces)" checked={!!o.stretch} onChange={(v) => up({ stretch: v })} />
          {o.stretch && <p class="hint">Bars and spaces widen together in whole printer dots (X dimension) as you resize the barcode, like BarTender; the height follows the box. Preview sizes at the page's printer resolution ({pageDpi} dpi).</p>}
        </>
      )}
    </>
  );
}

function ShapeProps({ o }: { o: ShapeObject }) {
  const up = (p: Partial<ShapeObject>) => useStore.getState().updateObject(o.id, p);
  return (
    <>
      <h3>Shape</h3>
      <div class="grid2">
        <Select<ShapeKind> label="Shape" value={o.shape} options={SHAPE_KINDS.map((k) => [k, k[0]!.toUpperCase() + k.slice(1)] as [ShapeKind, string])} onChange={(v) => up({ shape: v })} />
        <Select label="Line style" value={o.lineStyle ?? 'solid'} options={[['solid', 'Solid'], ['dash', 'Dashed'], ['dot', 'Dotted'], ['dashdot', 'Dash-dot']]} onChange={(v) => up({ lineStyle: v as ShapeObject['lineStyle'] })} />
        {o.shape !== 'line' && <ColorField label="Fill" value={o.fill} allowNone onChange={(v) => up({ fill: v })} />}
        <ColorField label="Stroke" value={o.stroke ?? '#000000'} allowNone onChange={(v) => up({ stroke: v })} />
        <NumberField label="Stroke width" suffix="mm" value={o.strokeWidth ?? 0.3} step={0.1} min={0} max={100} onChange={(v) => up({ strokeWidth: v })} />
        {o.shape === 'rect' && <NumberField label="Corner radius" suffix="mm" value={o.radius ?? 0} step={0.5} min={0} onChange={(v) => up({ radius: v })} />}
      </div>
      {o.shape === 'line' && (
        <>
          <div class="grid2">
            <NumberField label="End X" suffix={o.unit} value={o.x2 ?? o.x + o.width} onChange={(v) => up({ x2: v, width: Math.abs(v - o.x) })} />
            <NumberField label="End Y" suffix={o.unit} value={o.y2 ?? o.y + o.height} onChange={(v) => up({ y2: v, height: Math.abs(v - o.y) })} />
          </div>
          <p class="hint">
            {(() => {
              const dx = toMm((o.x2 ?? o.x + o.width) - o.x, o.unit), dy = toMm((o.y2 ?? o.y + o.height) - o.y, o.unit);
              const len = Math.hypot(dx, dy);
              const ang = ((Math.atan2(dy, dx) * 180) / Math.PI + 360) % 360;
              return `Length ${+len.toFixed(2)} mm · angle ${+ang.toFixed(1)}° from horizontal. Drag the end handles on the canvas to redraw.`;
            })()}
          </p>
          {(o.x2 !== undefined || o.y2 !== undefined) && (
            <button class="btn small" onClick={() => up({ x2: undefined, y2: undefined })}>Reset to box corners</button>
          )}
        </>
      )}
    </>
  );
}

function ImageProps({ o }: { o: ImageObject }) {
  const embedRef = useRef<HTMLInputElement>(null);
  const up = (p: Partial<ImageObject>) => useStore.getState().updateObject(o.id, p);
  const src = o.src ?? '';
  const f = o.filters ?? {};
  const setF = (p: Partial<NonNullable<ImageObject['filters']>>) => up({ filters: { ...f, ...p } });
  return (
    <>
      <h3>Image</h3>
      {/* An embedded image shows a placeholder, not a fake value: typing into "(embedded image)" used to overwrite the picture. */}
      <TextField label="Source — URL, data URI or {field}" value={src.startsWith('data:') ? '' : src} placeholder={src.startsWith('data:') ? '(embedded image — type a URL or {field} to replace it)' : undefined} onChange={(v) => up({ src: v })} mono wide />
      <button type="button" class="btn file-btn" onClick={() => embedRef.current?.click()}>
        <Icon name="upload" size={15} /> Embed image…
      </button>
      <input ref={embedRef} type="file" accept="image/*" hidden onChange={async (e) => {
        const input = e.target as HTMLInputElement;
        const file = input.files?.[0];
        input.value = '';
        if (!file) return;
        try {
          const src = await embeddableDataUrl(file);
          await new Promise<void>((resolve, reject) => {
            const img = new Image();
            img.onload = () => resolve();
            img.onerror = () => reject(new Error('not a readable image'));
            img.src = src;
          });
          up({ src });
        }
        catch (err) { useStore.getState().toast(`Could not embed ${file.name}: ${(err as Error).message}`, 'error'); }
      }} />
      <div class="grid2">
        <Select label="Fit" value={o.fit ?? 'contain'} options={[['contain', 'Contain'], ['cover', 'Cover'], ['fill', 'Stretch']]} onChange={(v) => up({ fit: v as ImageObject['fit'] })} />
        <NumberField label="Opacity" value={o.opacity ?? 1} step={0.1} min={0} max={1} onChange={(v) => up({ opacity: v })} />
        <NumberField label="Brightness" value={f.brightness ?? 0} step={0.05} min={-1} max={1} onChange={(v) => setF({ brightness: v })} />
        <NumberField label="Contrast" value={f.contrast ?? 1} step={0.1} min={0} max={4} onChange={(v) => setF({ contrast: v })} />
        <NumberField label="Saturation" value={f.saturation ?? 1} step={0.1} min={0} max={4} onChange={(v) => setF({ saturation: v })} />
        <NumberField label="Hue" suffix="°" value={f.hue ?? 0} step={5} onChange={(v) => setF({ hue: v })} />
        <NumberField label="Blur" value={f.blur ?? 0} step={0.5} min={0} onChange={(v) => setF({ blur: v })} />
      </div>
      <Toggle label="Greyscale" checked={!!f.grayscale} onChange={(v) => setF({ grayscale: v })} />
    </>
  );
}

const alignSeg = (value: Align, set: (a: Align) => void, label: string) => (
  <div class="seg" role="group" aria-label={label}>
    {(['left', 'center', 'right'] as const).map((a) => (
      <button key={a} class={value === a ? 'active' : ''} title={`Align ${a}`} onClick={() => set(a)}>
        <Icon name={a === 'left' ? 'alignL' : a === 'center' ? 'alignC' : 'alignR'} size={15} />
      </button>
    ))}
  </div>
);
const valignSeg = (value: VAlign, set: (a: VAlign) => void, label: string) => (
  <div class="seg" role="group" aria-label={label}>
    {(['top', 'middle', 'bottom'] as const).map((a) => (
      <button key={a} class={value === a ? 'active' : ''} title={`Vertical ${a}`} onClick={() => set(a)}>
        <Icon name={a === 'top' ? 'alignT' : a === 'middle' ? 'alignM' : 'alignB'} size={15} />
      </button>
    ))}
  </div>
);

/** Write one cell's text, padding the row so no sparse holes serialise to null. */
function writeCellText(o: TableObject, r: number, c: number, value: string) {
  const cells = (o.cells ?? []).map((row) => (Array.isArray(row) ? [...row] : []));
  const target = (cells[r] ??= []);
  while (target.length < c) target.push('');
  target[c] = value;
  useStore.getState().updateObject(o.id, { cells } as never, `cell:${o.id}:${r}:${c}`);
}

/**
 * Per-cell formatting for one table cell, shown in its own floating "Cell format" window
 * (not mixed into the table's properties). Overrides live in `cellStyles["r,c"]`.
 */
export function CellFormatPanel({ o, r, c }: { o: TableObject; r: number; c: number }) {
  const up = (p: Partial<TableObject>) => useStore.getState().updateObject(o.id, p);
  const key = `${r},${c}`;
  const own = o.cellStyles?.[key] ?? {};
  const patchCell = (patch: Partial<TableCellStyle>) => {
    const next: Record<string, TableCellStyle> = { ...(o.cellStyles ?? {}) };
    const cur: TableCellStyle = { ...(next[key] ?? {}) };
    for (const [k, v] of Object.entries(patch)) {
      if (v === undefined) delete (cur as Record<string, unknown>)[k]; else (cur as Record<string, unknown>)[k] = v;
    }
    if (Object.keys(cur).length) next[key] = cur; else delete next[key];
    up({ cellStyles: Object.keys(next).length ? next : undefined });
  };
  const applyCellStyle = (targets: [number, number][]) => {
    const style = { ...own };
    const next: Record<string, TableCellStyle> = { ...(o.cellStyles ?? {}) };
    for (const [tr, tc] of targets) {
      if (Object.keys(style).length) next[`${tr},${tc}`] = { ...style }; else delete next[`${tr},${tc}`];
    }
    up({ cellStyles: Object.keys(next).length ? next : undefined });
  };
  const resolved = resolveTableCell(o, r, c);
  const styled = Object.keys(own).length > 0;
  return (
    <>
      <TextField label="Text" value={o.cells?.[r]?.[c] ?? ''} onChange={(v) => writeCellText(o, r, c, v)} wide />
      <div class="grid2">
        <div>
          <span class="seg-label">Alignment</span>
          {alignSeg(resolved.align, (a) => patchCell({ align: a }), 'Cell alignment')}
        </div>
        <div>
          <span class="seg-label">Vertical</span>
          {valignSeg(resolved.verticalAlign, (a) => patchCell({ verticalAlign: a }), 'Cell vertical alignment')}
        </div>
      </div>
      <div class="grid2">
        <NumberField label="Font size" suffix="pt" value={resolved.fontSize} step={1} min={3} max={1000} onChange={(v) => patchCell({ fontSize: v })} />
        <NumberField label="Padding" suffix="mm" value={own.padding ?? o.padding ?? 1} step={0.25} min={0} onChange={(v) => patchCell({ padding: v })} />
        <ColorField label="Text colour" value={resolved.color ?? '#000000'} onChange={(v) => patchCell({ color: v })} />
        <ColorField label="Cell fill" value={resolved.fill} allowNone onChange={(v) => patchCell({ fill: v === 'none' ? undefined : v })} />
      </div>
      <FontPicker value={resolved.fontFamily} onChange={(v) => patchCell({ fontFamily: v })} />
      <div class="btn-row tight">
        <button class={`chip${resolved.bold ? ' active' : ''}`} aria-pressed={resolved.bold} onClick={() => patchCell({ bold: !resolved.bold })}><b>B</b>&nbsp;bold</button>
        <button class={`chip${resolved.italic ? ' active' : ''}`} aria-pressed={resolved.italic} onClick={() => patchCell({ italic: !resolved.italic })}><i>I</i>&nbsp;italic</button>
      </div>
      <div class="cell-format-actions">
        <button class="btn small" disabled={!styled} title="Copy this cell's formatting to every cell in its row" onClick={() => applyCellStyle(Array.from({ length: o.columns }, (_, cc) => [r, cc] as [number, number]))}>Apply to row</button>
        <button class="btn small" disabled={!styled} title="Copy this cell's formatting to every cell in its column" onClick={() => applyCellStyle(Array.from({ length: o.rows }, (_, rr) => [rr, c] as [number, number]))}>Apply to column</button>
        <button class="btn small danger" disabled={!styled} onClick={() => patchCell({ align: undefined, verticalAlign: undefined, fontSize: undefined, fontFamily: undefined, bold: undefined, italic: undefined, color: undefined, fill: undefined, padding: undefined })}>Clear formatting</button>
      </div>
      <p class="hint">{styled ? 'This cell overrides the table defaults.' : 'This cell uses the table defaults; any change here applies to this cell only.'}</p>
    </>
  );
}

function TableProps({ o }: { o: TableObject }) {
  const up = (p: Partial<TableObject>) => useStore.getState().updateObject(o.id, p);
  const cellGrid = o.cells ?? [];
  const selRaw = useStore((s) => s.tableCell);
  const sel = selRaw?.id === o.id && selRaw.r < o.rows && selRaw.c < o.columns ? selRaw : null;
  const resize = (rows: number, columns: number) => up({
    rows, columns,
    cells: Array.from({ length: rows }, (_, r) => Array.from({ length: columns }, (_, c) => cellGrid[r]?.[c] ?? '')),
    columnWidths: columnWeights(o).slice(0, columns),
    rowHeights: rowWeights(o).slice(0, rows),
  });
  /** Set one column width / row height (shown in the object's units): weights are relative,
   *  so the edited slot's weight scales to the requested share of the box. */
  const setSpan = (axis: 'col' | 'row', i: number, v: number) => {
    if (!(v > 0)) return;
    const spans = axis === 'col' ? columnSpans(o) : rowSpans(o);
    const boxDim = axis === 'col' ? o.width : o.height;
    const curMm = (spans[i]![1] - spans[i]![0]) * boxDim;
    if (!(curMm > 0)) return;
    const ws = [...(axis === 'col' ? columnWeights(o) : rowWeights(o))];
    ws[i] = +(ws[i]! * (v / curMm)).toFixed(4);
    up(axis === 'col' ? { columnWidths: ws } : { rowHeights: ws });
  };
  const setCellText = (r: number, c: number, value: string) => writeCellText(o, r, c, value);
  const colSpansNow = columnSpans(o);
  const rowSpansNow = rowSpans(o);
  return (
    <>
      <h3>Table</h3>
      <div class="grid2">
        <NumberField label="Rows" value={o.rows} step={1} min={1} max={50} onChange={(v) => resize(Math.round(v), o.columns)} />
        <NumberField label="Columns" value={o.columns} step={1} min={1} max={20} onChange={(v) => resize(o.rows, Math.round(v))} />
        <NumberField label="Font size" suffix="pt" value={o.fontSize ?? 8} step={1} min={3} max={1000} onChange={(v) => up({ fontSize: v })} />
        <NumberField label="Border" suffix="mm" value={o.borderWidth ?? 0.2} step={0.1} min={0} onChange={(v) => up({ borderWidth: v })} />
        <ColorField label="Text" value={o.color ?? '#000000'} onChange={(v) => up({ color: v })} />
        <ColorField label="Border colour" value={o.border} allowNone onChange={(v) => up({ border: v === 'none' ? undefined : v })} />
        <ColorField label="Header fill" value={o.headerFill} allowNone onChange={(v) => up({ headerFill: v === 'none' ? undefined : v })} />
        <ColorField label="Header text" value={o.headerColor} allowNone onChange={(v) => up({ headerColor: v === 'none' ? undefined : v })} />
        <NumberField label="Padding" suffix="mm" value={o.padding ?? 1} step={0.25} min={0} onChange={(v) => up({ padding: v })} />
        <FontPicker value={o.fontFamily ?? 'Arial'} onChange={(v) => up({ fontFamily: v })} />
      </div>
      <div class="grid2">
        <div>
          <span class="seg-label">Text alignment</span>
          {alignSeg(o.align ?? 'left', (a) => up({ align: a }), 'Table text alignment')}
        </div>
        <div>
          <span class="seg-label">Vertical alignment</span>
          {valignSeg(o.verticalAlign ?? 'middle', (a) => up({ verticalAlign: a }), 'Table vertical alignment')}
        </div>
      </div>
      <div class="btn-row tight">
        <button class={`chip${o.bold ? ' active' : ''}`} onClick={() => up({ bold: !o.bold })}><b>B</b>&nbsp;bold</button>
        <button class={`chip${o.italic ? ' active' : ''}`} onClick={() => up({ italic: !o.italic })}><i>I</i>&nbsp;italic</button>
      </div>
      <Toggle label="First row is a header" checked={!!o.header} onChange={(v) => up({ header: v })} />
      <Toggle label="One row per record (last row repeats)" checked={o.repeat === 'records'} onChange={(v) => up({ repeat: v ? 'records' : undefined })} />
      {o.repeat === 'records' && <NumberField label="Maximum rows" value={o.maxRows ?? 200} step={1} min={1} max={500} onChange={(v) => up({ maxRows: Math.round(v) })} />}

      <h3 style="margin-top:12px">Column widths ({o.unit})</h3>
      <div class="grid2">
        {colSpansNow.map(([a, b], c) => (
          <NumberField key={`col-${c}`} label={`Column ${c + 1}`} suffix={o.unit} value={+(((b - a) * o.width)).toFixed(3)} step={1} min={0.5} onChange={(v) => setSpan('col', c, v)} />
        ))}
      </div>
      <div class="btn-row tight">
        <button class="btn small" onClick={() => up({ columnWidths: Array.from({ length: o.columns }, () => 1) })}>Equal widths</button>
      </div>
      <h3 style="margin-top:12px">Row heights ({o.unit})</h3>
      <div class="grid2">
        {rowSpansNow.map(([a, b], r) => (
          <NumberField key={`row-${r}`} label={`Row ${r + 1}`} suffix={o.unit} value={+(((b - a) * o.height)).toFixed(3)} step={1} min={0.5} onChange={(v) => setSpan('row', r, v)} />
        ))}
      </div>
      <div class="btn-row tight">
        <button class="btn small" onClick={() => up({ rowHeights: Array.from({ length: o.rows }, () => 1) })}>Equal heights</button>
      </div>

      <h3 style="margin-top:12px">Cells</h3>
      <div class="cell-select-row">
        <span class="hint">{sel ? <>Selected: <b>row {sel.r + 1}, column {sel.c + 1}</b>{o.cellStyles?.[`${sel.r},${sel.c}`] ? ' · custom format' : ''}</> : 'Click a cell on the canvas (or below) to select it; double-click a canvas cell to type in it.'}</span>
        <button class="btn small" disabled={!sel} onClick={() => useStore.getState().set({ cellFormatOpen: true })}>Format cell…</button>
      </div>
      <div class="cells" style={{ gridTemplateColumns: `repeat(${o.columns}, minmax(0, 1fr))` }}>
        {Array.from({ length: o.rows }, (_, r) => Array.from({ length: o.columns }, (_, c) => (
          <input
            key={`${r}-${c}`} value={cellGrid[r]?.[c] ?? ''} aria-label={`Row ${r + 1} column ${c + 1}`}
            class={sel?.r === r && sel?.c === c ? 'cell-input-active' : ''}
            onFocus={() => useStore.getState().set({ tableCell: { id: o.id, r, c } })}
            onInput={(e) => setCellText(r, c, (e.target as HTMLInputElement).value)}
          />
        )))}
      </div>
    </>
  );
}

function LayersTab() {
  const doc = useStore((s) => s.doc);
  const selected = useStore((s) => s.selected);
  const s = useStore.getState;
  const [ctxMenu, setCtxMenu] = useState<{ x: number; y: number; items: CtxMenuItem[] } | null>(null);
  const list = [...doc.objects].reverse();
  const selectedSet = new Set(selected);
  if (!list.length) return <p class="hint">No objects yet. Pick a tool on the left and click the label.</p>;
  const openMenu = (e: MouseEvent, o: LabelObject) => {
    e.preventDefault();
    if (!selectedSet.has(o.id)) s().select(o.id);
    const st = s();
    const menuIds = st.selected; // captured at right-click: menu actions must not follow later selection changes
    const items: CtxMenuItem[] = [
      { label: 'Edit properties', icon: 'design', onClick: () => st.set({ editorFor: o.id }) },
      { separator: true },
      { label: 'Duplicate', icon: 'copy', shortcut: 'Ctrl+D', onClick: () => { st.select(menuIds); st.duplicateSelected(); } },
      { label: 'Copy', shortcut: 'Ctrl+C', onClick: () => { st.select(menuIds); st.copy(); } },
      { separator: true },
      { label: 'Bring forward', icon: 'up', onClick: () => st.reorder(o.id, 'up') },
      { label: 'Send backward', icon: 'down', onClick: () => st.reorder(o.id, 'down') },
      { label: 'Bring to front', onClick: () => st.reorder(o.id, 'top') },
      { label: 'Send to back', onClick: () => st.reorder(o.id, 'bottom') },
      { separator: true },
      {
        label: typeof o.visible === 'string' ? 'Visibility from “Show when” rule' : o.visible === false ? 'Show' : 'Hide',
        icon: o.visible === false ? 'eye' : 'eyeOff', disabled: typeof o.visible === 'string',
        onClick: () => st.updateObject(o.id, { visible: o.visible === false ? undefined : false }),
      },
      { label: o.locked ? 'Unlock' : 'Lock', icon: o.locked ? 'unlock' : 'lock', onClick: () => st.updateObject(o.id, { locked: !o.locked }) },
      { separator: true },
      { label: 'Delete', icon: 'trash', shortcut: 'Del', danger: true, disabled: o.locked, onClick: () => { st.select(menuIds); st.removeSelected(); } },
    ];
    setCtxMenu({ x: e.clientX, y: e.clientY, items });
  };
  return (
    <>
      <ul class="layers">
        {list.map((o) => (
          <li key={o.id} class={selectedSet.has(o.id) ? 'active' : ''} onContextMenu={(e) => openMenu(e as unknown as MouseEvent, o)}>
          <button class="layer-name" onClick={(e) => s().select(o.id, e.shiftKey)}>
            <Icon name={o.type === 'shape' ? (o.shape === 'ellipse' ? 'ellipse' : o.shape === 'line' ? 'line' : 'rect') : o.type === 'barcode' ? 'barcode' : (['text', 'image', 'table', 'symbol'].includes(o.type) ? o.type : 'file')} size={15} />
            <span>{o.name ?? o.type}</span>
            {o.layer && <em>{o.layer}</em>}
          </button>
          <IconButton icon="up" label="Bring forward" onClick={() => s().reorder(o.id, 'up')} />
          <IconButton icon="down" label="Send backward" onClick={() => s().reorder(o.id, 'down')} />
          <IconButton
            icon={o.visible === false ? 'eyeOff' : 'eye'}
            label={typeof o.visible === 'string' ? 'Visibility is controlled by the “Show when” condition' : o.visible === false ? 'Show' : 'Hide'}
            disabled={typeof o.visible === 'string'}
            onClick={() => s().updateObject(o.id, { visible: o.visible === false ? undefined : false })}
          />
          <IconButton icon={o.locked ? 'lock' : 'unlock'} label={o.locked ? 'Unlock' : 'Lock'} active={o.locked} onClick={() => s().updateObject(o.id, { locked: !o.locked })} />
          <IconButton icon="copy" label="Duplicate this layer" onClick={() => { s().select(o.id); s().duplicateSelected(); }} />
          <IconButton icon="trash" label="Delete this layer" kind="danger" disabled={o.locked} onClick={() => { s().select(o.id); s().removeSelected(); }} />
        </li>
        ))}
      </ul>
      {ctxMenu && <ContextMenu x={ctxMenu.x} y={ctxMenu.y} items={ctxMenu.items} onClose={() => setCtxMenu(null)} />}
    </>
  );
}

function SymbolProps({ o }: { o: SymbolObject }) {
  const up = (p: Partial<SymbolObject>) => useStore.getState().updateObject(o.id, p);
  // Built-in symbols plus those from loaded plugins (qualified ids, title says which plugin).
  const reg = useRegistryVersion();
  const symbols = useMemo(() => listSymbols(), [reg]);
  const missing = !getSymbol(o.symbol) ? pluginIdOf(o.symbol) : undefined;
  return (
    <>
      <h3>Symbol</h3>
      {missing && <p class="warn">Symbol {o.symbol} needs plugin {missing}, which is not installed or enabled. It is not printed without it.</p>}
      <div class="symbols" role="listbox" aria-label="Symbols">
        {symbols.map((sym) => (
          <button key={sym.id} type="button" role="option" aria-selected={o.symbol === sym.id} aria-label={sym.pluginId ? `${sym.label} (${sym.pluginId})` : sym.label} class={o.symbol === sym.id ? 'active' : ''} title={sym.pluginId ? `${sym.label} (${sym.pluginId})` : sym.label} onClick={() => up({ symbol: sym.id })}>
            <svg viewBox="0 0 24 24" width="22" height="22" fill={sym.solid ? 'currentColor' : 'none'} stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d={sym.d} /></svg>
          </button>
        ))}
      </div>
      <div class="grid2">
        <ColorField label="Colour" value={o.color ?? '#000000'} onChange={(v) => up({ color: v })} />
        <NumberField label="Line weight" suffix="mm" value={o.strokeWidth ?? 0.4} step={0.1} min={0.05} onChange={(v) => up({ strokeWidth: v })} />
      </div>
      <Toggle label="Solid fill" checked={!!o.fill} onChange={(v) => up({ fill: v })} />
    </>
  );
}

/** Font name input with suggestions from the server and an upload button for brand fonts. */
let fontListSeq = 0;
function FontPicker({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  // Unique datalist id per mounted picker (inspector + floating windows can coexist).
  const [listId] = useState(() => `ol-fonts-${++fontListSeq}`);
  const fontUploadRef = useRef<HTMLInputElement>(null);
  const fontLocalRef = useRef<HTMLInputElement>(null);
  const [fonts, setFonts] = useState<ServerFont[]>(COMMON_FONTS.map((family) => ({ family, custom: false })));
  useEffect(() => {
    let live = true;
    void fetchServerFonts().then((f) => { if (live && f.length) setFonts(f); });
    return () => { live = false; };
  }, []);
  const names = useMemo(() => [...new Set([...fonts.map((f) => f.family), ...COMMON_FONTS])], [fonts]);
  return (
    <Field label="Font">
      <div class="color">
        <input list={listId} value={value} onInput={(e) => onChange((e.target as HTMLInputElement).value)} />
        <button type="button" class="icon-btn" title="Upload a .ttf / .otf font to the server (shared with everyone)" aria-label="Upload font to server" onClick={() => fontUploadRef.current?.click()}>
          <Icon name="upload" size={16} />
        </button>
        <input ref={fontUploadRef} type="file" accept=".ttf,.otf,.ttc" hidden onChange={async (e) => {
          const f = (e.target as HTMLInputElement).files?.[0];
          (e.target as HTMLInputElement).value = '';
          if (!f) return;
          try { onChange(await uploadFont(f)); setFonts(await fetchServerFonts(true)); }
          catch (err) { useStore.getState().toast(`Font upload failed: ${(err as Error).message}`, 'error'); }
        }} />
        <button type="button" class="icon-btn" title="Load a font from your computer into this browser only (TTF/OTF/WOFF/WOFF2/TTC)" aria-label="Load local font" onClick={() => fontLocalRef.current?.click()}>
          <Icon name="text" size={16} />
        </button>
        <input ref={fontLocalRef} type="file" accept=".ttf,.otf,.ttc,.woff,.woff2,font/*" hidden onChange={async (e) => {
          const f = (e.target as HTMLInputElement).files?.[0];
          (e.target as HTMLInputElement).value = '';
          if (!f) return;
          try { onChange(await loadLocalFont(f)); }
          catch (err) { useStore.getState().toast(`Could not load ${f.name}: ${(err as Error).message}`, 'error'); }
        }} />
      </div>
      <datalist id={listId}>{names.map((n) => <option key={n} value={n} />)}</datalist>
    </Field>
  );
}

/** The typed text while it is still being edited (invalid, or meaning the same as the rule); otherwise the rule's JSON. */
function shownDraft(draft: string | undefined, set: unknown): string {
  const current = JSON.stringify(set ?? {});
  if (draft === undefined) return current;
  try { return JSON.stringify(JSON.parse(draft)) === current ? draft : current; } catch { return draft; }
}

/** "When this condition holds, change these properties" — the no-script replacement for VB object scripting. */
function RulesEditor({ o }: { o: LabelObject }) {
  const up = (rules: ObjectRule[] | undefined) => useStore.getState().updateObject(o.id, { rules } as never, `rules:${o.id}`);
  const rules = Array.isArray(o.rules) ? o.rules.filter((r) => !!r && typeof r === 'object') : [];
  const [errors, setErrors] = useState<Record<number, string>>({});
  // Only text that does not parse yet is kept as a draft; everything else is shown from the rule itself,
  // so undo/redo and removing a rule can never leave the wrong JSON next to a rule.
  const [drafts, setDrafts] = useState<Record<number, string>>({});
  useEffect(() => { setDrafts({}); setErrors({}); }, [o.id, rules.length]);
  const without = <T,>(m: Record<number, T>, i: number) => Object.fromEntries(Object.entries(m).filter(([k]) => Number(k) !== i)) as Record<number, T>;
  return (
    <>
      <div class="section-head">
        <h3>Rules</h3>
        <IconButton icon="plus" label="Add rule" onClick={() => up([...rules, { when: '{field} == value', set: { color: '#d00000' } }])} />
      </div>
      {!rules.length && <p class="hint">Change colour, size or content when data matches, e.g. <code>{'{qty} > 100'}</code> → <code>{'{"color":"#d00000","bold":true}'}</code>.</p>}
      {rules.map((r, i) => (
        <div key={i} class="rule">
          <TextField label="When" value={r.when} mono wide onChange={(v) => up(rules.map((x, j) => (j === i ? { ...x, when: v } : x)))} />
          <Field label="Set properties (JSON)" wide>
            <input class="mono" value={shownDraft(drafts[i], r.set)} onInput={(e) => {
              const v = (e.target as HTMLInputElement).value;
              try {
                const parsed = JSON.parse(v);
                if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Must be an object');
                up(rules.map((x, j) => (j === i ? { ...x, set: parsed } : x)));
                setDrafts({ ...drafts, [i]: v });
                setErrors(without(errors, i));
              } catch (err) {
                setDrafts({ ...drafts, [i]: v });
                setErrors({ ...errors, [i]: (err as Error).message });
              }
            }} />
            {errors[i] && <small class="warn">{errors[i]}</small>}
          </Field>
          <button class="btn small danger" onClick={() => up(rules.filter((_, j) => j !== i).length ? rules.filter((_, j) => j !== i) : undefined)}>Remove rule</button>
        </div>
      ))}
    </>
  );
}

/**
 * Inspector fields for a plugin object, generated from the property schema its plugin declares
 * in plugin.json (so they work before the plugin's code loads). No plugin code runs here.
 */
function PluginProps({ o }: { o: LabelObject }) {
  const desc = useStore((s) => s.plugins.objectTypes.find((x) => x.type === o.type));
  const reg = useRegistryVersion();
  const values = o as unknown as Record<string, unknown>;
  const up = (patch: Record<string, unknown>) => useStore.getState().updateObject(o.id, patch as Partial<LabelObject>);
  const problems = useMemo(() => (getObjectType(o.type) ? validateDocument({ ...EMPTY_DOC, objects: [o] }).map((m) => m.replace(/^Object [^:]+: /, '')) : []), [o, reg]);
  const plugin = pluginIdOf(o.type);
  if (!desc) {
    return (
      <>
        <h3>{o.type}</h3>
        <p class="warn">This object needs plugin {plugin ?? '(unknown)'}, which is not installed or enabled on this server. It is kept in the label but is not drawn or printed.</p>
      </>
    );
  }
  const loaded = !!getObjectType(o.type)?.renderer;
  return (
    <>
      <h3>{desc.label} <span class="muted plugin-from">· {desc.pluginName}</span></h3>
      {!loaded && plugin && pluginLoadErrors.has(plugin) && (
        <p class="warn">This plugin could not be loaded: {pluginLoadErrors.get(plugin)}{' '}
          <button type="button" class="btn small" onClick={() => void retryPluginLoad(plugin)}>Retry</button>
        </p>
      )}
      {!loaded && !(plugin && pluginLoadErrors.has(plugin)) && <p class="hint">Loading the plugin's renderer…</p>}
      <div class="grid2">
        {Object.entries(desc.properties as Record<string, PropertySchema>).map(([key, p]) => {
          const label = p.label ?? key;
          const v = values[key] ?? p.default;
          if (p.type === 'boolean') return <Toggle key={key} label={label} checked={!!v} onChange={(x) => up({ [key]: x })} />;
          if (p.enum) {
            return <Select key={key} label={label} value={String(v ?? '')} options={p.enum.map((e) => [String(e), String(e)] as [string, string])}
              onChange={(x) => up({ [key]: p.type === 'string' ? x : Number(x) })} />;
          }
          if (p.type === 'number' || p.type === 'integer') {
            return <NumberField key={key} label={label} value={typeof v === 'number' ? v : 0} step={p.type === 'integer' ? 1 : 0.5} min={p.minimum} max={p.maximum}
              onChange={(x) => up({ [key]: p.type === 'integer' ? Math.round(x) : x })} />;
          }
          if (p.format === 'color') return <ColorField key={key} label={label} value={String(v ?? '#000000')} onChange={(x) => up({ [key]: x })} />;
          return <TextField key={key} label={label} value={String(v ?? '')} multiline={p.format === 'multiline'} wide onChange={(x) => up({ [key]: x })} />;
        })}
      </div>
      {problems.map((m) => <p key={m} class="warn">{m}</p>)}
    </>
  );
}

const EMPTY_DOC = { schema: 'openlabel/1', id: 'x', name: 'x', page: { width: 2000, height: 2000, unit: 'mm' }, objects: [] } as unknown as LabelDocument;
